// Long-form player.
//
// Design:
// - Each chapter is cut into deterministic segments of ~N seconds of speech.
//   One segment = one Azure request = one MP3 blob, with a bookmark before every
//   sentence so we know when each sentence starts in the audio.
// - Exactly one <audio> element plays everything. No Web Audio.
// - While a segment plays, the next one(s) are synthesized and cached in
//   IndexedDB, so the switch on 'ended' is synchronous and needs no network.
// - If the next segment is not ready yet, a short silent clip loops on the same
//   element so iOS keeps the page's audio session (and our JS) alive.
// - Pausing also switches to that silent loop for a while ("soft pause"), so
//   the lock screen / Control Center can resume playback from the background.
// - A rate change speeds the audio in hand up or down locally (playbackRate)
//   until audio made at the new rate takes over at the next segment.
// - In the background iOS sometimes stops loading a newly set source until the
//   app comes to the front. A watchdog sets the source again if no data has
//   arrived after a few seconds; button presses meanwhile don't touch it.
// - Every async step is guarded by a "token": starting a new playback makes all
//   older in-flight work harmless. Nothing waits forever (timeouts everywhere).

import * as db from './db.js?v=52';
import { synthesize, buildSsml, TtsError } from './azure.js?v=52';
import { estimateSeconds, hash } from './text.js?v=52';
import { dlog } from './debuglog.js?v=52';

const MAX_SEGMENT_CHARS = 3000;
// A fresh start requests only this much speech first, so it plays sooner;
// the rest of the segment follows in the background.
const OPENING_SECONDS = 15;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Speed factor of a rate setting: +30 -> 1.3. */
const speed = (rate) => 1 + (Number(rate) || 0) / 100;

// Tiny silent WAV used to unlock the <audio> element inside a user gesture and
// to bridge gaps while waiting for the network.
function makeSilentWav(seconds = 1) {
  const rate = 8000;
  const n = Math.floor(rate * seconds);
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true);
  new Uint8Array(buf, 44).fill(128); // 8-bit PCM silence
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

const SOFT_PAUSE_MS = 20 * 60 * 1000; // keep the session alive this long while paused
const LOAD_WATCHDOG_MS = 3000;  // a local clip with no data after this long is stuck
const LOAD_RETRIES = 3;         // set it again this many times (3 s, 6 s, 9 s)
const MEDIA_DEBOUNCE_MS = 1000; // a second play/pause button event this soon is ignored

export class Player extends EventTarget {
  /**
   * @param {HTMLAudioElement} audio
   * @param {(book) => {key, region, voice, locale, rate, pitch, prefetch, segmentSeconds, cacheMB}} getParams
   *   Current synthesis settings for a book; read again before every request.
   */
  constructor(audio, getParams) {
    super();
    this.audio = audio;
    this.getParams = getParams;
    this.silentUrl = makeSilentWav(1);
    this.unlocked = false;

    this.book = null;        // book meta
    this.sentences = [];     // per chapter: flat sentence arrays
    this.chapterTitles = []; // per chapter: title (for the media controls)
    this.bounds = [];        // per chapter: cached segment bounds [{start, end}]
    this.boundsSig = '';     // params signature the bounds were computed with

    this.token = 0;
    this.state = 'idle';     // idle | loading | playing | paused | error
    this.error = null;
    this.current = null;     // { entry, plan, url }
    this.pos = null;         // { ch, s }
    this.bridging = false;   // silent filler is playing
    this.prefetched = new Map(); // key -> { promise, entry?, controller }
    this.waitingNext = null; // plan we are waiting for while bridging
    this.softPaused = false; // paused, with the silent loop keeping the session alive
    this._softTimer = null;  // turns a soft pause into a real one after SOFT_PAUSE_MS
    this._recoverKey = null; // segment already re-synthesized once after a decode error
    this.stuckPaused = false; // paused while the speech clip was stuck loading (see pause())
    this._lastMediaToggle = 0; // time of the last play/pause button event
    this.artwork = null;     // cover (data URL) for the media controls
    this._artShown = null;   // artwork currently set in MediaMetadata

    this._bindAudio();
    this._bindMediaSession();
  }

  // ------------------------------------------------------------ public API

  /** Call synchronously inside a user gesture (tap) before any await. */
  unlock() {
    if (this.unlocked) return;
    const a = this.audio;
    if (a.src && !a.paused) { this.unlocked = true; return; }
    try {
      a.loop = false;
      a.src = this.silentUrl;
      const p = a.play();
      if (p) p.catch(() => {});
      // WebKit lifts the autoplay restriction for this element as soon as play()
      // is called inside a gesture, so treat it as unlocked right away.
      this.unlocked = true;
    } catch { /* ignore */ }
  }

  load(book, content) {
    this.stop();
    this.book = book;
    this.sentences = content.chapters.map((c) => c.blocks.flatMap((b) => b.s));
    this.chapterTitles = content.chapters.map((c) => c.title);
    this.bounds = [];
    this.boundsSig = '';
    this._clearPrefetch();
  }

  stop() {
    this._endSoftPause();
    this.stuckPaused = false;
    this.token++;
    this._clearPrefetch();
    this.waitingNext = null;
    this.bridging = false;
    try { this.audio.pause(); } catch { /* ignore */ }
    this._setCurrent(null);
    this._setState('idle');
  }

  get isPlaying() {
    return this.state === 'playing' || this.state === 'loading';
  }

  async playFrom(ch, s) {
    if (!this.book) return;
    dlog('playFrom', { ch, s, ...this._snap() });
    this._endSoftPause();
    this.stuckPaused = false;
    const token = ++this.token;
    this.waitingNext = null;
    this.error = null;
    this.pos = { ch, s };
    this._emit('position', { ch, s, seek: true });
    // Don't interrupt the silent clip: it may be the gesture-unlock playing right now.
    if (!this._isSilent()) { try { this.audio.pause(); } catch { /* ignore */ } }
    this._setState('loading');
    this._updateMediaMetadata(ch);

    // Keep the session alive while we fetch (only matters if we were already unlocked).
    this._startBridge();

    try {
      const params = this._params();
      const seg = this._segmentAt(ch, s, params);
      const fullKey = this._key(ch, seg.start, seg.end, params);
      let entry = null;
      let plan;
      if (s > seg.start) {
        // Prefer a cached full segment and just seek into it.
        entry = this._readyPrefetch(fullKey) || await db.getAudio(fullKey).catch(() => null);
        if (entry) plan = { ch, start: seg.start, end: seg.end };
      }
      if (!entry) {
        // The rest of the segment, if stored; otherwise just a short opening
        // first (it arrives sooner), the rest is preloaded while it plays.
        const restKey = this._key(ch, s, seg.end, params);
        entry = this._readyPrefetch(restKey) || await db.getAudio(restKey).catch(() => null);
        if (entry) plan = { ch, start: s, end: seg.end };
        else {
          plan = { ch, start: s, end: this._openingEnd(ch, s, seg.end, params) };
          entry = await this._getEntry(plan, params, token, true);
        }
      }
      if (token !== this.token) return;
      this._playEntry(entry, plan, s, token);
    } catch (e) {
      if (token !== this.token) return;
      if (e?.name === 'AbortError') return;
      this._fail(e);
    }
  }

  toggle() {
    dlog('toggle', this._snap());
    if (this.state === 'playing') return this.pause();
    if (this.state === 'paused' && this.current) return this.resume();
    if (this.state === 'loading') return this.pause();
    if (this.pos) return this.playFrom(this.pos.ch, this.pos.s);
  }

  pause() {
    dlog('pause()', this._snap());
    if (this.state === 'playing' && this._speechStuck()) {
      // The clip has no data yet (see the load watchdog). Switching to the
      // silent loop now would only get stuck the same way: leave the element
      // alone, just remember that we're paused. Once data arrives, the
      // 'playing' handler turns this into a normal soft pause.
      dlog('pause: speech stuck loading, mark paused only');
      this.stuckPaused = true;
      this._setState('paused');
      return;
    }
    if (this.state === 'loading') {
      // Cancel the pending start; keep position. The element holds the silent
      // bridge clip now, so drop the old entry: resuming restarts from this.pos.
      this.token++;
      this.waitingNext = null;
      this.bridging = false;
      try { this.audio.pause(); } catch { /* ignore */ }
      this._setCurrent(null);
    }
    this._softPause();
    this._setState('paused');
  }

  resume() {
    const a = this.audio;
    const pos = this.pos;
    if (!this._posInCurrent()) { dlog('resume: pos moved, playFrom'); return pos && this.playFrom(pos.ch, pos.s); }
    if (this.stuckPaused) {
      // Still the same stuck clip: keep waiting for it (the watchdog retries).
      dlog('resume: clip still loading, mark playing');
      this.stuckPaused = false;
      this._setState('playing');
      return;
    }
    if (this.softPaused) {
      // Switch from the silent loop back to the speech, at the current sentence.
      dlog('resume: from soft pause', { s: pos.s });
      this._endSoftPause();
      this._playEntry(this.current.entry, this.current.plan, pos.s, this.token);
      return;
    }
    // After a long pause in the background WebKit may have dropped the media
    // resource. Then play() does nothing useful: rebuild from the position.
    const lost = !this.current || a.error || a.src !== this.current.url
      || (a.readyState === 0 && a.networkState === 3 /* NETWORK_NO_SOURCE */);
    if (lost) { dlog('resume: source lost, playFrom', this._snap()); return pos && this.playFrom(pos.ch, pos.s); }
    dlog('resume: play()', this._snap());
    const token = this.token;
    const t0 = a.currentTime;
    a.play().then(() => {
      dlog('resume: play() ok');
      if (token !== this.token) return;
      this._setState('playing');
      // Watchdog: "playing" but the clock is not moving means a dead element.
      setTimeout(() => {
        if (token === this.token && this.state === 'playing' && !a.paused && !a.ended
          && Math.abs(a.currentTime - t0) < 0.05 && this.pos) {
          dlog('resume: watchdog, clock stuck', this._snap());
          this.playFrom(this.pos.ch, this.pos.s);
        }
      }, 2500);
    }).catch((e) => {
      dlog('resume: play() rejected', { name: e?.name, msg: e?.message });
      if (token !== this.token || e?.name === 'AbortError') return;
      if (e?.name === 'NotAllowedError') return this._playRejected(e);
      // Anything else (e.g. NotSupportedError): the resource is gone, rebuild.
      if (this.pos) this.playFrom(this.pos.ch, this.pos.s);
    });
  }

  retry() {
    if (this.pos) return this.playFrom(this.pos.ch, this.pos.s);
  }

  /** Jump by n sentences (can cross chapters). */
  skipSentence(n) {
    if (!this.pos) return;
    let { ch, s } = this.pos;
    s += n;
    while (s < 0 && ch > 0) { ch--; s += this.sentences[ch].length; }
    while (s >= this.sentences[ch].length && ch < this.sentences.length - 1) { s -= this.sentences[ch].length; ch++; }
    s = Math.max(0, Math.min(s, this.sentences[ch].length - 1));
    // Fast path: same audio entry, just seek.
    const cur = this.current;
    if (cur && cur.plan.ch === ch && s >= cur.plan.start && s < cur.plan.end && this.state !== 'loading') {
      const t = this._timeOf(cur.entry, s);
      if (t != null) {
        this.audio.currentTime = t + 0.01;
        this.pos = { ch, s };
        this._emit('position', { ch, s, seek: true });
        if (this.state === 'paused') this.resume();
        return;
      }
    }
    return this.playFrom(ch, s);
  }

  /** Tap on a sentence: inside the audio in hand just move there, else start fresh. */
  jumpTo(ch, s) {
    const cur = this.current;
    if (cur && this.state !== 'loading' && cur.plan.ch === ch && s >= cur.plan.start && s < cur.plan.end
      && this._timeOf(cur.entry, s) != null) {
      dlog('jumpTo: within held audio', { ch, s });
      this._endSoftPause();
      this._playEntry(cur.entry, cur.plan, s, ++this.token);
      return;
    }
    return this.playFrom(ch, s);
  }

  /**
   * Voice or pitch changed: the audio in hand no longer fits. Restart if
   * playing; if paused, drop it so that resuming makes new audio.
   */
  paramsChanged() {
    this._clearPrefetch();
    this.bounds = [];
    if (this.isPlaying && this.pos) return this.playFrom(this.pos.ch, this.pos.s);
    if (this.state === 'paused') this._setCurrent(null);
  }

  /**
   * Rate or segment length changed: the audio in hand is still right, only
   * faster or slower. Play it at the new speed locally right away, and preload
   * what follows at the new rate; it takes over at the next segment.
   */
  pacingChanged() {
    this._clearPrefetch();
    this.bounds = [];
    const cur = this.current;
    if (!cur || this.state === 'loading') {
      if (this.isPlaying && this.pos) this.playFrom(this.pos.ch, this.pos.s);
      return;
    }
    if (!this.bridging) this._applySpeed(cur.entry);
    dlog('pacingChanged', { speed: this._localSpeed(cur.entry).toFixed(2), ...this._snap() });
    this._prefetchAfter(cur.plan);
  }

  // ------------------------------------------------------------ segments

  _params() {
    return this.getParams(this.book);
  }

  _bounds(ch, params) {
    const sig = `${params.segmentSeconds}|${params.rate}`;
    if (sig !== this.boundsSig) { this.bounds = []; this.boundsSig = sig; }
    if (this.bounds[ch]) return this.bounds[ch];
    const list = [];
    const sents = this.sentences[ch] || [];
    const target = params.segmentSeconds * (1 + params.rate / 100);
    const lang = (params.locale || 'en').split('-')[0];
    let start = 0;
    let secs = 0;
    let chars = 0;
    for (let i = 0; i < sents.length; i++) {
      const len = sents[i].length;
      if (i > start && (secs >= target || chars + len > MAX_SEGMENT_CHARS)) {
        list.push({ start, end: i });
        start = i; secs = 0; chars = 0;
      }
      secs += estimateSeconds(sents[i], lang);
      chars += len;
    }
    if (sents.length) list.push({ start, end: sents.length });
    this.bounds[ch] = list;
    return list;
  }

  _segmentAt(ch, s, params) {
    const list = this._bounds(ch, params);
    let lo = 0, hi = list.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (list[mid].start <= s) lo = mid; else hi = mid - 1;
    }
    return list[lo] || { start: 0, end: (this.sentences[ch] || []).length };
  }

  /** End of a short opening from sentence s (about OPENING_SECONDS of speech). */
  _openingEnd(ch, s, end, params) {
    const sents = this.sentences[ch];
    const lang = (params.locale || 'en').split('-')[0];
    const target = OPENING_SECONDS * speed(params.rate); // estimates are at normal speed
    let i = s, secs = 0;
    while (i < end && secs < target) secs += estimateSeconds(sents[i++], lang);
    // Not worth a second request for a short rest.
    let rest = 0;
    for (let j = i; j < end; j++) rest += estimateSeconds(sents[j], lang);
    return rest < target ? end : i;
  }

  _nextPlan(plan, params) {
    const sents = this.sentences[plan.ch];
    if (plan.end < sents.length) {
      const seg = this._segmentAt(plan.ch, plan.end, params);
      return { ch: plan.ch, start: plan.end, end: seg.end };
    }
    for (let ch = plan.ch + 1; ch < this.sentences.length; ch++) {
      if (this.sentences[ch].length) {
        const seg = this._segmentAt(ch, 0, params);
        return { ch, start: 0, end: seg.end };
      }
    }
    return null;
  }

  _key(ch, start, end, p) {
    const text = this.sentences[ch].slice(start, end).join('');
    return [this.book.id, ch, start, end, p.voice, p.rate, p.pitch, hash(text)].join('|');
  }

  // ------------------------------------------------------------ fetching

  _readyPrefetch(key) {
    return this.prefetched.get(key)?.entry || null;
  }

  /** Get audio for a plan: memory -> IndexedDB -> Azure (with retries). */
  async _getEntry(plan, params, token, foreground) {
    const key = this._key(plan.ch, plan.start, plan.end, params);
    const pf = this.prefetched.get(key);
    if (pf) {
      if (pf.entry) return pf.entry;
      try { return await pf.promise; } catch (e) { if (e?.name !== 'AbortError') throw e; }
    }
    const cached = await db.getAudio(key).catch(() => null);
    if (cached) return cached;
    return this._synthWithRetry(plan, params, key, token, foreground);
  }

  async _synthWithRetry(plan, params, key, token, foreground, signal) {
    if (!params.voice) throw new TtsError('auth', 'No voice selected. Choose a voice in Settings.');
    const sentences = this.sentences[plan.ch].slice(plan.start, plan.end);
    const ssml = buildSsml({
      sentences, startIndex: plan.start, voice: params.voice, locale: params.locale,
      rate: params.rate, pitch: params.pitch,
    });
    const waits = { quota: [15000, 30000, 60000], network: [2000, 5000, 10000], timeout: [2000, 5000], unknown: [3000] };
    let attempt = 0;
    for (;;) {
      if (foreground && token !== this.token) throw new DOMException('Aborted', 'AbortError');
      try {
        const res = await synthesize({ key: params.key, region: params.region, ssml, signal });
        const marks = res.marks.length ? res.marks : this._fakeMarks(sentences, plan.start, res.duration);
        const entry = {
          key, bookId: this.book.id, ch: plan.ch, start: plan.start, end: plan.end,
          rate: params.rate, blob: res.blob, marks, size: res.blob.size,
        };
        // Cache; failures (quota exceeded on disk) must not break playback.
        db.putAudio(entry)
          .then(() => db.evictAudio(params.cacheMB * 1024 * 1024, new Set([key, this.current?.entry?.key])))
          .catch((e) => console.warn('Audio cache write failed', e));
        return entry;
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        const list = e instanceof TtsError && e.retryable ? waits[e.kind] || [] : [];
        if (attempt >= list.length) throw e;
        const wait = list[attempt++];
        if (foreground) this._emit('status', { message: `${e.message} Retrying in ${Math.round(wait / 1000)}s…` });
        await sleep(wait);
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      }
    }
  }

  /** If Azure returned no bookmarks, spread sentences over the duration by length. */
  _fakeMarks(sentences, startIndex, duration) {
    const total = sentences.reduce((n, s) => n + s.length, 0) || 1;
    let acc = 0;
    return sentences.map((s, i) => {
      const t = (acc / total) * (duration || 0);
      acc += s.length;
      return { i: startIndex + i, t };
    });
  }

  _prefetchAfter(plan) {
    const params = this._params();
    // After a short opening the rest of its segment is needed in seconds,
    // so fetch it even with preloading off.
    const partial = plan.end < this._segmentAt(plan.ch, plan.start, params).end;
    const depth = Math.max(partial ? 1 : 0, Math.min(3, params.prefetch | 0));
    const wanted = [];
    let p = plan;
    for (let k = 0; k < depth; k++) {
      p = this._nextPlan(p, params);
      if (!p) break;
      wanted.push({ plan: p, key: this._key(p.ch, p.start, p.end, params) });
    }
    const keep = new Set(wanted.map((w) => w.key));
    for (const [key, pf] of this.prefetched) {
      if (!keep.has(key) && key !== this.current?.entry?.key) {
        pf.controller.abort();
        this.prefetched.delete(key);
      }
    }
    // Fetch sequentially so the free tier is not hit with parallel requests.
    const run = async () => {
      for (const w of wanted) {
        if (this.prefetched.has(w.key)) {
          try { await this.prefetched.get(w.key).promise; } catch { return; }
          continue;
        }
        const controller = new AbortController();
        const rec = { controller, entry: null, promise: null };
        rec.promise = (async () => {
          const cached = await db.getAudio(w.key).catch(() => null);
          const entry = cached || await this._synthWithRetry(w.plan, params, w.key, 0, false, controller.signal);
          rec.entry = entry;
          return entry;
        })();
        rec.promise.catch(() => {});
        this.prefetched.set(w.key, rec);
        try {
          await rec.promise;
        } catch (e) {
          // Leave it out of the map so a later attempt can retry it.
          if (this.prefetched.get(w.key) === rec) this.prefetched.delete(w.key);
          if (e?.name !== 'AbortError') this._emit('status', { message: `Preloading failed: ${e.message}` });
          return;
        }
      }
    };
    run();
  }

  _clearPrefetch() {
    for (const pf of this.prefetched.values()) pf.controller.abort();
    this.prefetched.clear();
  }

  // ------------------------------------------------------------ playback

  /**
   * Pause without stopping the element. iOS (notably home-screen web apps)
   * does not let a page start audio again from the background once it has
   * really paused: the lock-screen Play button would only work after
   * returning to the app. So "pause" switches to a silent loop instead; the
   * element keeps playing and resuming is just a source switch, like moving
   * to the next segment. After a while it really pauses to save battery.
   */
  _softPause() {
    const a = this.audio;
    clearTimeout(this._softTimer);
    if (!this.unlocked) {
      try { a.pause(); } catch { /* ignore */ }
      return;
    }
    this.softPaused = true;
    this.bridging = true;
    a.loop = true;
    dlog('softPause', this._snap());
    if (!this._isSilent()) a.src = this.silentUrl;
    this._applySpeed(null);
    if (a.paused) a.play().catch((e) => dlog('softPause: play() rejected', { name: e?.name }));
    this._softTimer = setTimeout(() => {
      dlog('softPause: timeout, real pause');
      if (this.softPaused) { try { a.pause(); } catch { /* ignore */ } }
    }, SOFT_PAUSE_MS);
  }

  _endSoftPause() {
    clearTimeout(this._softTimer);
    this.softPaused = false;
  }

  /** Is the saved position inside the segment we hold? (It moves when the
   *  user changes chapter or sentence while paused.) */
  _posInCurrent() {
    const c = this.current;
    return !!(c && this.pos && this.pos.ch === c.plan.ch && this.pos.s >= c.plan.start && this.pos.s < c.plan.end);
  }

  /** Rate an entry was made at (older cache entries: read from the key). */
  _entryRate(entry) {
    return entry.rate ?? (Number(entry.key.split('|')[5]) || 0);
  }

  /** Local playback speed that turns an entry's rate into the current one. */
  _localSpeed(entry) {
    return speed(this._params().rate) / speed(this._entryRate(entry));
  }

  /** Set the element's speed for `entry` (1 for the silent clip). */
  _applySpeed(entry) {
    const r = entry ? this._localSpeed(entry) : 1;
    const a = this.audio;
    a.defaultPlaybackRate = r; // a new source resets playbackRate to this
    a.playbackRate = r;
  }

  _setCurrent(cur) {
    if (this.current?.url) URL.revokeObjectURL(this.current.url);
    this.current = cur;
  }

  /** The speech clip is set and meant to play but has no data to play yet. */
  _speechStuck() {
    const a = this.audio;
    return !this.bridging && !!this.current && a.src === this.current.url && a.readyState < 3;
  }

  /**
   * Some time after setting a speech clip: if it still has no data, set it
   * again (fresh object URL, same position). Loading local data never takes
   * seconds, so this only fires when iOS has stalled it in the background.
   */
  _armLoadWatchdog(entry, plan, startSentence, token, url, attempt) {
    setTimeout(() => {
      if (token !== this.token || this.current?.url !== url || this.bridging) return;
      if (this.audio.readyState >= 3) return;
      if (attempt >= LOAD_RETRIES) { dlog('load watchdog: giving up', this._snap()); return; }
      dlog('load watchdog: no data, setting the clip again', { attempt: attempt + 1, hidden: document.hidden, ...this._snap() });
      // Keep the position the listener sees (it may have moved by a skip).
      const s = this._posInCurrent() ? this.pos.s : startSentence;
      const wasPaused = this.stuckPaused;
      this._playEntry(entry, plan, s, token, attempt + 1);
      if (wasPaused) { this.stuckPaused = true; this._setState('paused'); }
    }, LOAD_WATCHDOG_MS);
  }

  _playEntry(entry, plan, startSentence, token, attempt = 0) {
    const a = this.audio;
    this.stuckPaused = false;
    const url = URL.createObjectURL(entry.blob);
    this._setCurrent({ entry, plan, url });
    this.bridging = false;
    this.waitingNext = null;
    a.loop = false;
    a.src = url;
    this._applySpeed(entry);
    const startAt = startSentence > plan.start ? this._timeOf(entry, startSentence) || 0 : 0;
    const begin = () => {
      if (token !== this.token) return;
      if (startAt > 0) {
        try { a.currentTime = startAt; } catch { /* ignore */ }
      }
    };
    if (startAt > 0) {
      if (a.readyState >= 1) begin();
      else a.addEventListener('loadedmetadata', begin, { once: true });
      // Some WebKit builds ignore a seek made at loadedmetadata; try again once playable.
      a.addEventListener('canplay', () => {
        if (token === this.token && this.current?.url === url && a.currentTime < startAt - 0.5) begin();
      }, { once: true });
    }
    this.pos = { ch: plan.ch, s: startSentence };
    this._updateMediaMetadata(plan.ch);
    dlog('playEntry', { ch: plan.ch, seg: `${plan.start}-${plan.end}`, s: startSentence, startAt: startAt.toFixed(2), hidden: document.hidden });
    this._armLoadWatchdog(entry, plan, startSentence, token, url, attempt);
    const p = a.play();
    if (p) {
      // Not when paused meanwhile (the clip may have been stuck for a while).
      p.then(() => { dlog('playEntry: play() ok'); if (token === this.token && this.state !== 'paused') this._setState('playing'); })
        .catch((e) => { dlog('playEntry: play() rejected', { name: e?.name, msg: e?.message }); if (token === this.token) this._playRejected(e); });
    }
    this._setState('playing');
    this._prefetchAfter(plan);
  }

  _playRejected(e) {
    if (e?.name === 'AbortError') return; // src changed while starting; harmless
    // NotAllowedError: iOS wants a tap. Keep everything, ask the user to tap play.
    this.error = new TtsError('unknown', 'Playback was blocked by the browser. Tap Play to continue.');
    dlog('play blocked', { name: e?.name });
    this._setState('paused');
    this._emit('status', { message: this.error.message });
  }

  _isSilent() {
    return this.audio.src === this.silentUrl;
  }

  _startBridge() {
    if (!this.unlocked) return;
    const a = this.audio;
    this.bridging = true;
    a.loop = true;
    dlog('bridge start', this._snap());
    if (!this._isSilent()) a.src = this.silentUrl;
    this._applySpeed(null);
    if (a.paused) a.play().catch((e) => dlog('bridge: play() rejected', { name: e?.name }));
  }

  _onEnded() {
    if (this.bridging || !this.current) return;
    const token = this.token;
    const params = this._params();
    const next = this._nextPlan(this.current.plan, params);
    if (!next) {
      this._setState('idle');
      this._emit('finished', {});
      return;
    }
    const key = this._key(next.ch, next.start, next.end, params);
    const ready = this._readyPrefetch(key);
    dlog('ended', { next: `${next.ch}:${next.start}-${next.end}`, ready: !!ready });
    if (ready) {
      // Synchronous switch inside the 'ended' handler: no network, no await.
      this._playEntry(ready, next, next.start, token);
      return;
    }
    // Not ready: bridge with silence and wait.
    this.pos = { ch: next.ch, s: next.start };
    this._emit('position', { ch: next.ch, s: next.start, seek: false });
    this.waitingNext = next;
    this._setState('loading');
    this._startBridge();
    this._getEntry(next, params, token, true).then((entry) => {
      if (token !== this.token || this.waitingNext !== next) return;
      this._playEntry(entry, next, next.start, token);
    }).catch((e) => {
      if (token !== this.token || e?.name === 'AbortError') return;
      this._fail(e);
    });
  }

  /**
   * The current audio could not be played. Throw this copy away everywhere
   * (memory + IndexedDB), synthesize it again and continue from the same
   * sentence. Only a second failure for the same part is shown to the user.
   */
  async _onDecodeError() {
    const cur = this.current;
    const key = cur.entry.key;
    const code = this.audio.error ? ` (media error ${this.audio.error.code}${this.audio.error.message ? `: ${this.audio.error.message}` : ''})` : '';
    console.warn('Audio decode error', key, code);
    this.prefetched.get(key)?.controller.abort();
    this.prefetched.delete(key);
    this._setCurrent(null);
    await db.del('audio', key).catch(() => {});
    if (this._recoverKey === key) {
      this._recoverKey = null;
      this._fail(new TtsError('unknown', `This part's audio could not be played${code}. Tap Retry to synthesize it again.`));
      return;
    }
    this._recoverKey = key;
    const pos = this.pos || { ch: cur.plan.ch, s: cur.plan.start };
    this._emit('status', { message: 'Audio could not be played; synthesizing it again…' });
    this.playFrom(pos.ch, pos.s);
  }

  _fail(e) {
    this.bridging = false;
    try { this.audio.pause(); } catch { /* ignore */ }
    this.error = e instanceof TtsError ? e : new TtsError('unknown', e?.message || String(e));
    dlog('fail', { msg: this.error.message });
    console.error('Playback error', e);
    this._setState('error');
  }

  _timeOf(entry, s) {
    const m = entry.marks.find((x) => x.i === s);
    return m ? m.t : null;
  }

  _sentenceAt(entry, t) {
    const marks = entry.marks;
    let lo = 0, hi = marks.length - 1, ans = marks.length ? marks[0].i : entry.start;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (marks[mid].t <= t + 0.08) { ans = marks[mid].i; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  /** Compact state for the debug log. */
  _snap() {
    const a = this.audio;
    const src = !a.src ? 'none' : (this._isSilent() ? 'silent' : 'speech');
    return {
      st: this.state, soft: this.softPaused ? 1 : 0, bridge: this.bridging ? 1 : 0, src,
      t: a.currentTime.toFixed(2), paused: a.paused ? 1 : 0, rs: a.readyState, ns: a.networkState,
    };
  }

  _bindAudio() {
    const a = this.audio;
    a.preload = 'auto';
    // Local speed changes keep the voice's pitch.
    a.preservesPitch = true;
    a.webkitPreservesPitch = true;
    // Everything the element reports, for the debug log (not timeupdate: too many).
    for (const type of ['play', 'playing', 'pause', 'ended', 'waiting', 'stalled', 'emptied',
      'abort', 'error', 'seeking', 'seeked', 'loadedmetadata', 'canplay']) {
      a.addEventListener(type, () => {
        // The looping silent clip seeks to 0 every second: not worth a line.
        if ((type === 'seeking' || type === 'seeked') && a.loop && this._isSilent()) return;
        dlog(`audio:${type}`, this._snap());
      });
    }
    a.addEventListener('timeupdate', () => {
      if (this.bridging || !this.current || this.state === 'loading') return;
      if (this._recoverKey && a.currentTime > 2) this._recoverKey = null;
      const s = this._sentenceAt(this.current.entry, a.currentTime);
      if (!this.pos || this.pos.s !== s || this.pos.ch !== this.current.plan.ch) {
        this.pos = { ch: this.current.plan.ch, s };
        this._emit('position', { ch: this.pos.ch, s, seek: false });
      }
      this._updatePositionState();
    });
    a.addEventListener('ended', () => this._onEnded());
    a.addEventListener('play', () => { this.unlocked = true; });
    a.addEventListener('pause', () => {
      // System pause (control center, interruption) while we think we're playing.
      if (!this.bridging && this.state === 'playing' && !a.ended) this._setState('paused');
    });
    a.addEventListener('playing', () => {
      if (this.stuckPaused && !this.bridging) {
        // Data arrived for a clip that was paused while stuck: pause properly now.
        dlog('stuck clip loaded while paused: soft pause');
        this.stuckPaused = false;
        this._softPause();
        return;
      }
      if (!this.bridging && this.state !== 'playing' && this.current) this._setState('playing');
    });
    a.addEventListener('error', () => {
      if (this.bridging || !this.current) return;
      this._onDecodeError();
    });
  }

  // ------------------------------------------------------------ media session

  _bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (action, fn) => {
      const logged = (details) => { dlog(`media action: ${action}`, this._snap()); fn(details); };
      try { ms.setActionHandler(action, logged); } catch { /* unsupported */ }
    };
    // While paused we keep a silent loop playing (see _softPause), so iOS keeps
    // showing a Pause button. Make both buttons flip our real state, whatever
    // icon the system happens to show.
    // Two play/pause events in quick succession (seen from iOS, or a double
    // tap) would undo each other: only the first counts.
    const toggleOnce = () => {
      const now = Date.now();
      if (now - this._lastMediaToggle < MEDIA_DEBOUNCE_MS) { dlog('media action ignored (too soon)'); return; }
      this._lastMediaToggle = now;
      this.toggle();
    };
    set('play', toggleOnce);
    set('pause', toggleOnce);
    set('stop', () => this.pause());
    // Chapter switching needs the reader view, so main.js handles it.
    const chapter = (n) => this._emit('skipchapter', n);
    set('previoustrack', () => chapter(-1));
    set('nexttrack', () => chapter(1));
    set('seekbackward', () => this.skipSentence(-1));
    set('seekforward', () => this.skipSentence(1));
  }

  _updateMediaMetadata(ch) {
    if (!('mediaSession' in navigator) || !this.book || !window.MediaMetadata) return;
    // iOS shows title + artist; album is usually hidden. So: chapter on the
    // first line, "Book — Author" on the second.
    const title = this.chapterTitles?.[ch] || this.book.title;
    const artist = this.book.author ? `${this.book.title} — ${this.book.author}` : this.book.title;
    const md = navigator.mediaSession.metadata;
    const art = this.artwork || '';
    if (md && md.title === title && md.artist === artist && this._artShown === art) return;
    this._artShown = art;
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      album: this.book.title,
      artwork: art
        ? [{ src: art, sizes: '512x512', type: 'image/jpeg' }]
        : [
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        ],
    });
  }

  /** Square cover image (data URL) for the system media controls. */
  setArtwork(url) {
    this.artwork = url || null;
    if (this.pos && navigator.mediaSession?.metadata) this._updateMediaMetadata(this.pos.ch);
  }

  _updatePositionState() {
    const ms = navigator.mediaSession;
    if (!ms?.setPositionState) return;
    const d = this.audio.duration;
    if (!isFinite(d) || d <= 0) return;
    try { ms.setPositionState({ duration: d, position: Math.min(this.audio.currentTime, d), playbackRate: this.audio.playbackRate || 1 }); } catch { /* ignore */ }
  }

  // ------------------------------------------------------------ events

  _setState(state) {
    if (state !== this.state) dlog('state', `${this.state} -> ${state}`);
    if (state === 'playing' || state === 'loading') this.error = null;
    this.state = state;
    if ('mediaSession' in navigator) {
      navigator.mediaSession.playbackState = state === 'playing' || state === 'loading' ? 'playing' : (state === 'paused' ? 'paused' : 'none');
    }
    this._emit('state', { state, error: this.error });
  }

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
