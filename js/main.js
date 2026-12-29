// App wiring: library, reader, settings, voice picker, backup.

import * as db from './db.js?v=52';
import { getSettings, updateSettings, onSettingsChange, getAzureKey, setAzureKey, hasCredentials, replaceSettings } from './settings.js?v=52';
import { parseFile, resplit, PARSER_VERSION } from './parsers.js?v=52';
import { fetchVoices, previewVoice, SAMPLE_TEXT, langGroup, localeLabel, localeRank } from './azure.js?v=52';
import { normalizeLang, hash, langName, langEnglishName } from './text.js?v=52';
import { Player } from './player.js?v=52';
import * as covers from './covers.js?v=52';
import * as sync from './sync.js?v=52';
import { ReaderView } from './reader.js?v=52';
import { dlog, getLog, clearLog } from './debuglog.js?v=52';

const $ = (id) => document.getElementById(id);
const PREFERRED_DEFAULTS = {
  zh: ['zh-CN-XiaoxiaoMultilingualNeural', 'zh-CN-XiaoxiaoNeural'],
  ja: ['ja-JP-MasaruMultilingualNeural', 'ja-JP-NanamiNeural'],
  en: ['en-US-AvaMultilingualNeural', 'en-US-AndrewMultilingualNeural', 'en-US-JennyNeural'],
};
const VOICES_KEY = 'ads.voices'; // cached voice list (localStorage)

/** Number of sentences in a chapter. */
const sentenceCount = (chapter) => chapter.blocks.reduce((n, b) => n + b.s.length, 0);

// ---------------------------------------------------------------- state

const state = {
  book: null,      // current book meta
  content: null,   // { chapters }
  ch: 0,           // rendered chapter
  pos: { ch: 0, s: 0 },
  voices: loadCachedVoices(),
  wakeLock: null,
};

function loadCachedVoices() {
  try { return JSON.parse(localStorage.getItem(VOICES_KEY) || 'null'); } catch { return null; }
}

// ---------------------------------------------------------------- toast & errors

let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

window.addEventListener('unhandledrejection', (e) => {
  console.error(e.reason);
  if (e.reason?.name !== 'AbortError') toast(`Error: ${e.reason?.message || e.reason}`);
});

// ---------------------------------------------------------------- dialogs

// Two kinds: bottom sheets (Settings, voice picker) whose body scrolls under a
// fixed header, and small popovers (Aa, contents) hanging under their button.

// Opening a dialog focuses its first button (Done, Close...), which then shows
// a focus ring. Focus the dialog itself instead (it has tabindex="-1").
const nativeShowModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function showModal() {
  nativeShowModal.call(this);
  if (this.classList.contains('sheet')) fitSheet(this);
  this.focus({ preventScroll: true });
};

/** Size a sheet's scrolling body to what is left under its fixed header. */
function fitSheet(dlg) {
  const body = dlg.querySelector('.sheet-body');
  if (!body) return;
  body.style.maxHeight = body.style.minHeight = '';
  const cs = getComputedStyle(dlg);
  const top = body.offsetTop;
  const maxH = parseFloat(cs.maxHeight) || window.innerHeight * 0.88;
  const minH = parseFloat(cs.minHeight) || 0;
  body.style.maxHeight = `${Math.max(120, maxH - top)}px`;
  body.style.minHeight = `${Math.max(0, minH - top)}px`;
}

// Small popovers (Aa, contents) hanging under their header button.
const POPOVERS = new Map(); // dialog -> [button, width]
function placePopover(dlg, btn, width) {
  POPOVERS.set(dlg, [btn, width]);
  const r = btn.getBoundingClientRect();
  const w = Math.min(width, window.innerWidth - 16);
  const left = Math.max(8, Math.min(r.right - w / 2 - r.width / 2, window.innerWidth - w - 8));
  dlg.style.width = `${w}px`;
  dlg.style.left = `${left}px`;
  dlg.style.top = `${r.bottom + 8}px`;
  const maxH = window.innerHeight - r.bottom - 16;
  dlg.style.maxHeight = `${maxH}px`;
  // A long list scrolls inside, so the arrow (outside the box) stays visible.
  const scroller = dlg.querySelector('.pop-scroll');
  if (scroller) scroller.style.maxHeight = `${Math.min(maxH, window.innerHeight * 0.7)}px`;
  // Point the little arrow at the button.
  dlg.style.setProperty('--arrow-x', `${r.left + r.width / 2 - left}px`);
}

// Keep open dialogs fitted to the window (rotation, Split View resizing).
window.addEventListener('resize', () => {
  for (const d of document.querySelectorAll('dialog.sheet[open]')) fitSheet(d);
  for (const [dlg, [btn, w]] of POPOVERS) if (dlg.open) placePopover(dlg, btn, w);
});

// Tap outside closes a popover. A backdrop tap targets the dialog itself, and
// so does a tap on its padding, so check the position too.
for (const dlg of document.querySelectorAll('dialog.pop')) {
  dlg.addEventListener('click', (e) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dlg.close();
  });
}

// ---------------------------------------------------------------- voices

function voiceFor(book) {
  const { primary } = normalizeLang(book?.lang);
  const s = getSettings();
  if (s.langVoices[primary]) return s.langVoices[primary];
  return defaultVoiceFor(primary);
}

function defaultVoiceFor(primary) {
  const list = state.voices || [];
  for (const name of PREFERRED_DEFAULTS[primary] || []) {
    if (!list.length || list.some((v) => v.name === name)) return name;
  }
  // Otherwise: a voice from the language's main locale, multilingual if possible.
  const main = normalizeLang(primary).locale;
  const score = (v) => (v.locale === main ? 2 : 0) + (v.multilingual ? 1 : 0);
  const own = list.filter((v) => v.locale.toLowerCase().startsWith(primary + '-'));
  return own.reduce((best, v) => (!best || score(v) > score(best) ? v : best), null)?.name || '';
}

/** Add a book's language to the reading languages, so it gets a voice row. */
function ensureReadingLang(tag) {
  const p = langGroup(normalizeLang(tag).primary);
  const list = getSettings().readingLangs;
  if (p && !list.includes(p)) updateSettings({ readingLangs: [...list, p] });
}

/** HD voices (e.g. "en-US-Ava:DragonHDLatestNeural") ignore the pitch setting. */
const isHDVoice = (name) => /HD/.test(name || '');

function voiceLabel(name) {
  if (!name) return '(none)';
  const v = state.voices?.find((x) => x.name === name);
  return v ? `${v.display} · ${localeLabel(v.locale, v.locale)}` : name;
}

function getParams(book) {
  const s = getSettings();
  return {
    key: getAzureKey(),
    region: s.region,
    voice: voiceFor(book),
    locale: normalizeLang(book?.lang).locale,
    rate: s.rate,
    // Left out for HD voices, so the stored value never makes a new request.
    pitch: isHDVoice(voiceFor(book)) ? 0 : s.pitch,
    prefetch: s.prefetch,
    segmentSeconds: s.segmentSeconds,
    cacheMB: s.cacheMB,
  };
}

// ---------------------------------------------------------------- player & reader

const player = new Player($('audio'), getParams);
const reader = new ReaderView($('reader-scroll'), $('reader-text'), (s) => {
  player.unlock();
  player.jumpTo(state.ch, s);
});
reader.onFollowChange = (offscreen) => {
  $('follow').hidden = !(offscreen && player.isPlaying);
};
$('follow').onclick = () => {
  if (state.pos.ch !== state.ch) showChapter(state.pos.ch);
  reader.highlight(state.pos.s, { force: true });
};

player.addEventListener('position', (e) => {
  const { ch, s, seek } = e.detail;
  state.pos = { ch, s };
  if (state.book && ch !== state.ch) showChapter(ch);
  reader.highlight(s, { scroll: true, force: seek && !reader.suspended });
  updateProgress();
  saveProgressSoon();
});

player.addEventListener('state', (e) => {
  const { state: st, error } = e.detail;
  const play = $('play');
  const active = st === 'playing' || st === 'loading';
  play.classList.toggle('is-playing', active);
  play.setAttribute('aria-label', active ? 'Pause' : 'Play');
  // Playing / paused is clear from the button; only synthesis needs a label.
  $('player-state').hidden = st !== 'loading';
  if (st === 'error') {
    showStatus(error?.message || 'Something went wrong.', {
      error: true, retry: true, settings: error?.kind === 'auth' || error?.kind === 'bad-request',
    });
  } else if (st === 'playing') {
    hideStatus();
  }
  updateWakeLock();
  if (!active) Promise.resolve(saveProgressNow()).then(() => sync.flush());
});

player.addEventListener('status', (e) => showStatus(e.detail.message, { retry: false }));
player.addEventListener('finished', () => toast('End of book.'));

function showStatus(msg, { error = false, retry = false, settings = false } = {}) {
  $('status').hidden = false;
  $('status').classList.toggle('error', error);
  $('status-text').textContent = msg;
  $('status-retry').hidden = !retry;
  $('status-settings').hidden = !settings;
}
function hideStatus() { $('status').hidden = true; }
$('status-close').onclick = hideStatus;
$('status-retry').onclick = () => { player.unlock(); hideStatus(); player.retry(); };
$('status-settings').onclick = () => openSettings();

// Transport controls. unlock() must run synchronously inside the tap.
$('play').onclick = () => {
  if (!hasCredentials()) { openSettings(); toast('Add your Azure key and region first.'); return; }
  player.unlock();
  if (player.state === 'idle' || player.state === 'error') player.playFrom(state.pos.ch, state.pos.s);
  else player.toggle();
};
$('sent-prev').onclick = () => { player.unlock(); ensurePos(); player.skipSentence(-1); };
$('sent-next').onclick = () => { player.unlock(); ensurePos(); player.skipSentence(1); };
$('ch-prev').onclick = () => { player.unlock(); skipChapter(-1); };
$('ch-next').onclick = () => { player.unlock(); skipChapter(1); };
// Lock screen / headphone previous & next track also switch chapters.
player.addEventListener('skipchapter', (e) => skipChapter(e.detail));
function ensurePos() { if (!player.pos) player.pos = { ...state.pos }; }

// ---------------------------------------------------------------- reader view

function showChapter(ch) {
  const c = state.content.chapters[ch];
  if (!c) return;
  state.ch = ch;
  reader.render(c, ch, normalizeLang(state.book.lang).locale);
  $('reader-chapter').textContent = c.title;
  $('ch-prev').disabled = ch === 0;
  $('ch-next').disabled = ch >= state.content.chapters.length - 1;
}

function goChapter(ch) {
  if (!state.content?.chapters[ch]) return;
  showChapter(ch);
  state.pos = { ch, s: 0 };
  reader.highlight(0, { scroll: false });
  updateProgress();
  saveProgressSoon();
  if (player.isPlaying) player.playFrom(ch, 0);
  else player.pos = { ch, s: 0 };
}
/** Move from the chapter being read (or played) by n chapters. */
function skipChapter(n) {
  if (!state.book) return;
  goChapter((player.isPlaying ? state.pos.ch : state.ch) + n);
}

function bookPercent(book, pos) {
  if (!book?.chapterCounts) return 0;
  let before = 0;
  for (let i = 0; i < pos.ch; i++) before += book.chapterCounts[i] || 0;
  return book.total ? Math.min(100, ((before + pos.s) / book.total) * 100) : 0;
}

function updateProgress() {
  const pct = bookPercent(state.book, state.pos);
  $('progress-fill').style.width = `${pct}%`;
  $('progress-text').textContent = `${pct.toFixed(1)}%`;
}

let saveTimer;
function saveProgressSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveProgressNow, 1500);
}
function saveProgressNow() {
  clearTimeout(saveTimer);
  if (!state.book) return;
  const rec = {
    bookId: state.book.id, ch: state.pos.ch, s: state.pos.s,
    pct: bookPercent(state.book, state.pos), updatedAt: Date.now(),
  };
  return db.put('progress', rec)
    .then(() => sync.markDirty())
    .catch((e) => console.warn('Saving progress failed', e));
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) Promise.resolve(saveProgressNow()).then(() => sync.flush());
  else updateWakeLock();
});
window.addEventListener('pagehide', () => { saveProgressNow(); sync.flush(); });

async function openBook(id) {
  player.stop();
  const [book, content, progress] = await Promise.all([db.get('books', id), db.get('content', id), db.get('progress', id)]);
  if (!book || !content) { toast('This book could not be loaded.'); return renderLibrary(); }
  state.book = book;
  state.content = content;
  let pos = progress ? { ch: progress.ch, s: progress.s } : { ch: 0, s: 0 };
  if (!content.chapters[pos.ch]) pos = { ch: 0, s: 0 };
  const count = sentenceCount(content.chapters[pos.ch]);
  if (pos.s >= count) pos.s = 0;
  state.pos = pos;
  player.load(book, content);
  player.pos = { ...pos };
  player.setArtwork(null);
  covers.getCover(book).then((u) => { if (state.book?.id === book.id) player.setArtwork(u.art); }).catch(() => {});

  book.lastOpened = Date.now();
  db.put('books', book).catch(() => {});

  $('library-view').hidden = true;
  $('reader-view').hidden = false;
  $('reader-book').textContent = book.title;
  hideStatus();
  showChapter(pos.ch);
  reader.highlight(pos.s, { force: true, instant: true });
  updateProgress();
  if (!hasCredentials()) showStatus('Add your Azure key and region in Settings to start listening.', { settings: true });
  history.replaceState(null, '', `#book=${encodeURIComponent(id)}`);
}

$('back').onclick = () => {
  saveProgressNow();
  player.stop();
  state.book = null;
  state.content = null;
  $('reader-view').hidden = true;
  $('library-view').hidden = false;
  history.replaceState(null, '', location.pathname);
  renderLibrary();
};

// ---------------------------------------------------------------- library

async function renderLibrary() {
  const [books, progress] = await Promise.all([db.getAll('books'), db.getAll('progress')]);
  const prog = new Map(progress.map((p) => [p.bookId, p]));
  books.sort((a, b) => (b.lastOpened || b.addedAt) - (a.lastOpened || a.addedAt));
  const list = $('book-list');
  list.replaceChildren();
  for (const b of books) {
    const p = prog.get(b.id);
    const li = document.createElement('li');
    li.className = 'book';
    li.innerHTML = `
      <button class="book-del" type="button" tabindex="-1">Delete</button>
      <div class="book-row">
        <img class="book-cover" alt="" decoding="async">
        <div class="book-main">
          <div class="book-title ellipsis"></div>
          <div class="book-sub ellipsis"><span class="badge"></span><span class="author"></span></div>
          <div class="bar-mini"><div></div></div>
        </div>
      </div>`;
    li.querySelector('.book-title').textContent = b.title;
    li.querySelector('.badge').textContent = `${b.format.toUpperCase()} · ${langName(b.lang)}`;
    li.querySelector('.author').textContent = [b.author, p ? `${p.pct.toFixed(0)}%` : 'Not started'].filter(Boolean).join(' · ');
    li.querySelector('.bar-mini > div').style.width = `${p?.pct || 0}%`;
    const coverImg = li.querySelector('.book-cover');
    covers.getCover(b).then((u) => { coverImg.src = u.thumb; }).catch(() => { coverImg.hidden = true; });
    bindSwipe(li, () => openBook(b.id));
    li.querySelector('.book-del').onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`Delete "${b.title}" and its saved audio?`)) { closeSwipe(); return; }
      await db.deleteBook(b.id);
      covers.forgetCover(b.id);
      sync.markDirty();
      renderLibrary();
    };
    list.appendChild(li);
  }
  $('library-empty').hidden = books.length > 0;
  $('setup-hint').hidden = hasCredentials();
  renderSyncWarning();
}

// Swipe left on a book to reveal Delete. Only one row is open at a time.
const SWIPE_W = 88;
let openRow = null;
function closeSwipe() {
  if (openRow) openRow.style.transform = '';
  openRow = null;
}
function bindSwipe(li, onTap) {
  const row = li.querySelector('.book-row');
  let x0 = 0, y0 = 0, base = 0, dx = 0, mode = null, id = null;
  row.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    id = e.pointerId; x0 = e.clientX; y0 = e.clientY; dx = 0; mode = null;
    base = openRow === row ? -SWIPE_W : 0;
  });
  row.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (!mode) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      mode = Math.abs(mx) > Math.abs(my) ? 'h' : 'v'; // vertical = list scroll
      if (mode === 'h') { row.setPointerCapture(id); row.classList.add('dragging'); if (openRow && openRow !== row) closeSwipe(); }
    }
    if (mode !== 'h') return;
    dx = mx;
    row.style.transform = `translateX(${Math.max(-SWIPE_W - 20, Math.min(0, base + dx))}px)`;
  });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null;
    row.classList.remove('dragging');
    if (mode === 'h') {
      const open = base + dx < -SWIPE_W / 2;
      row.style.transform = open ? `translateX(${-SWIPE_W}px)` : '';
      openRow = open ? row : null;
    }
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
  row.addEventListener('click', () => {
    if (mode === 'h') return;           // end of a swipe, not a tap
    if (openRow) { closeSwipe(); return; } // a tap closes an open row first
    onTap();
  });
}
document.addEventListener('pointerdown', (e) => {
  if (openRow && !openRow.parentElement.contains(e.target)) closeSwipe();
});

$('file-input').onchange = async (e) => {
  const files = Array.from(e.target.files || []);
  e.target.value = '';
  let lastId = null;
  for (const file of files) {
    try {
      toast(`Importing ${file.name}…`, 60000);
      const { meta, chapters } = await parseFile(file);
      const counts = chapters.map(sentenceCount);
      const total = counts.reduce((a, b) => a + b, 0);
      // Stable id from content, so a backup restores progress after re-importing the same file.
      const id = `${meta.format}-${hash(`${meta.title}|${meta.author}|${total}|${chapters[0]?.blocks[0]?.s[0] || ''}`)}`;
      const existing = await db.get('books', id);
      // Re-importing a book after the browser cleared its data: reuse the
      // language choice remembered in the synced gist.
      const prev = existing || sync.rememberedBook(id);
      const book = {
        id, title: meta.title, author: meta.author, format: meta.format,
        lang: prev?.lang || meta.lang, detectedLang: meta.lang, declaredLang: meta.declaredLang,
        chapterCounts: counts, total,
        addedAt: existing?.addedAt || Date.now(), lastOpened: Date.now(), parserVersion: PARSER_VERSION,
      };
      let content = { id, chapters };
      if (book.lang !== meta.lang) {
        content = { id, chapters: resplit(chapters, normalizeLang(book.lang).locale) };
        book.chapterCounts = content.chapters.map(sentenceCount);
        book.total = book.chapterCounts.reduce((a, b) => a + b, 0);
      }
      await db.addBook(book, content, file);
      ensureReadingLang(book.lang);
      covers.forgetCover(id);
      await covers.saveCover(book, meta.cover).catch((e) => console.warn('Cover failed', e));
      sync.markDirty();
      lastId = id;
      toast(existing ? `Updated "${meta.title}".` : `Added "${meta.title}" (${normalizeLang(book.lang).locale}).`);
    } catch (err) {
      console.error(err);
      toast(`Could not import ${file.name}: ${err.message}`, 6000);
    }
  }
  requestPersistence();
  await renderLibrary();
  if (files.length === 1 && lastId) openBook(lastId);
};

async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- settings dialog

function openSettings() {
  const s = getSettings();
  $('set-key').value = getAzureKey();
  $('set-region').value = s.region;
  $('set-rate').value = s.rate;
  $('set-pitch').value = s.pitch;
  $('set-segment').value = String(s.segmentSeconds);
  $('set-prefetch').value = String(s.prefetch);
  $('set-autoscroll').checked = s.autoScroll;
  $('set-wakelock').checked = s.wakeLock;
  renderSyncSettings();
  $('set-cache').value = s.cacheMB;
  $('key-status').textContent = state.voices ? `${state.voices.length} voices loaded.` : '';
  showRateLabels();
  renderLangVoices();
  refreshStorageInfo();
  $('settings-dialog').showModal();
}
$('open-settings').onclick = openSettings;
$('reader-settings').onclick = openSettings;
document.querySelectorAll('[data-action=settings]').forEach((el) => { el.onclick = openSettings; });
$('settings-dialog').addEventListener('close', () => {
  saveKeyFields();
  if (!state.book) renderLibrary();
  else if (hasCredentials()) hideStatus();
});

function saveKeyFields() {
  const key = $('set-key').value.trim();
  const region = $('set-region').value.trim().toLowerCase().replace(/\s+/g, '');
  if (key !== getAzureKey()) setAzureKey(key);
  if (region !== getSettings().region) updateSettings({ region });
}

$('toggle-key').onclick = () => {
  const k = $('set-key');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('toggle-key').textContent = k.type === 'password' ? 'Show' : 'Hide';
};

$('test-key').onclick = async () => {
  saveKeyFields();
  const st = $('key-status');
  st.textContent = 'Checking…';
  st.style.color = '';
  try {
    const voices = await fetchVoices(getAzureKey(), getSettings().region);
    state.voices = voices;
    localStorage.setItem(VOICES_KEY, JSON.stringify(voices));
    st.textContent = `OK — ${voices.length} voices available.`;
    // Fill in sensible defaults for languages that have none yet.
    const lv = { ...getSettings().langVoices };
    for (const p of getSettings().readingLangs) if (!lv[p]) lv[p] = defaultVoiceFor(p);
    updateSettings({ langVoices: lv });
    renderLangVoices();
  } catch (e) {
    st.textContent = e.message;
    st.style.color = 'var(--danger)';
  }
};

/** One row per reading language: its current voice, Change, and remove. */
function renderLangVoices() {
  const box = $('lang-voices');
  box.replaceChildren();
  const { langVoices: lv, readingLangs } = getSettings();
  for (const p of readingLangs) {
    const label = langEnglishName(p);
    const row = document.createElement('div');
    row.className = 'lang-voice';
    row.innerHTML = '<span class="lang"></span><span class="name ellipsis"></span><button class="btn small" type="button">Change</button>'
      + '<button class="btn small remove" type="button">✕</button>';
    row.querySelector('.lang').textContent = label;
    row.querySelector('.name').textContent = voiceLabel(lv[p] || defaultVoiceFor(p));
    const remove = row.querySelector('.remove');
    remove.setAttribute('aria-label', `Remove ${label}`);
    // The chosen voice stays in langVoices, so adding the language back restores it.
    remove.onclick = () => {
      updateSettings({ readingLangs: getSettings().readingLangs.filter((x) => x !== p) });
      renderLangVoices();
    };
    row.querySelector('button').onclick = () => openVoicePicker({
      lang: p,
      selected: lv[p],
      title: `${label} voice`,
      onPick: (name) => {
        updateSettings({ langVoices: { ...getSettings().langVoices, [p]: name } });
        renderLangVoices();
        if (state.book && normalizeLang(state.book.lang).primary === p) player.paramsChanged();
      },
    });
    box.appendChild(row);
  }
  if (!readingLangs.length) box.innerHTML = '<p class="small muted">No languages yet. Add the languages you read.</p>';
  renderAddLang();
  updatePitchControl();
}

/**
 * Grey out Pitch when it would have no effect: the open book's voice is an HD
 * voice, or, from the library, every reading language uses one.
 */
function updatePitchControl() {
  const s = getSettings();
  const off = state.book
    ? isHDVoice(voiceFor(state.book))
    : s.readingLangs.length > 0 && s.readingLangs.every((p) => isHDVoice(s.langVoices[p] || defaultVoiceFor(p)));
  $('set-pitch').disabled = off;
  $('set-pitch').closest('.field').classList.toggle('disabled', off);
}

/** The "Add a language" menu: every language Azure has voices for, minus the list. */
function renderAddLang() {
  const sel = $('add-lang');
  const have = new Set(getSettings().readingLangs);
  const langs = [...new Set((state.voices || []).map((v) => langGroup(v.locale)))]
    .filter((p) => !have.has(p))
    .map((p) => [p, langEnglishName(p)])
    .sort((a, b) => a[1].localeCompare(b[1]));
  sel.replaceChildren(
    new Option(state.voices?.length ? 'Add a language…' : 'Load voices to add languages', ''),
    ...langs.map(([p, name]) => new Option(name, p)),
  );
  sel.disabled = !langs.length;
}
$('add-lang').onchange = () => {
  const p = $('add-lang').value;
  if (!p) return;
  ensureReadingLang(p);
  renderLangVoices();
};

/** "+30%", "0%", "-20%". */
const signedPct = (n) => `${Number(n) > 0 ? '+' : ''}${Number(n)}%`;

function showRateLabels() {
  const s = getSettings();
  $('rate-val').textContent = signedPct(s.rate);
  $('pitch-val').textContent = signedPct(s.pitch);
}

// Rate/pitch: apply on release (change), not on every drag step (each restart costs a request).
$('set-rate').oninput = () => { $('rate-val').textContent = signedPct($('set-rate').value); };
$('set-pitch').oninput = () => { $('pitch-val').textContent = signedPct($('set-pitch').value); };
// Rate: the audio in hand is sped up locally right away; new audio follows (see Player.pacingChanged).
$('set-rate').onchange = () => { updateSettings({ rate: Number($('set-rate').value) }); showRateLabels(); player.pacingChanged(); };
$('set-pitch').onchange = () => { updateSettings({ pitch: Number($('set-pitch').value) }); showRateLabels(); player.paramsChanged(); };
$('set-segment').onchange = () => { updateSettings({ segmentSeconds: Number($('set-segment').value) }); player.pacingChanged(); };
$('set-prefetch').onchange = () => updateSettings({ prefetch: Number($('set-prefetch').value) });
$('set-autoscroll').onchange = () => updateSettings({ autoScroll: $('set-autoscroll').checked });
$('set-wakelock').onchange = () => { updateSettings({ wakeLock: $('set-wakelock').checked }); updateWakeLock(); };
$('set-font').oninput = () => updateSettings({ fontSize: Number($('set-font').value) });
$('set-cache').onchange = () => {
  const mb = Math.max(50, Number($('set-cache').value) || 500);
  updateSettings({ cacheMB: mb });
  db.evictAudio(mb * 1024 * 1024).then(refreshStorageInfo);
};
$('clear-cache').onclick = async () => {
  if (!confirm('Delete all saved audio? Re-listening will need new Azure requests.')) return;
  await db.clearAudio();
  refreshStorageInfo();
  toast('Audio cache cleared.');
};

const darkQuery = matchMedia('(prefers-color-scheme: dark)');
function applyTheme(theme) {
  const t = theme === 'auto' || !theme ? (darkQuery.matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = t;
  // Tint the browser / status bar to match the top bar.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = t === 'dark' ? '#1f1f1f' : '#ffffff';
}
darkQuery.addEventListener?.('change', () => applyTheme(getSettings().theme));
onSettingsChange(() => sync.markDirty());
function applyVisualSettings(s) {
  document.documentElement.style.setProperty('--font-size', `${s.fontSize}px`);
  reader.autoScroll = s.autoScroll;
  applyTheme(s.theme);
}
// One tap in the reader: switch between day and night (overrides "auto").
$('theme-toggle').onclick = () => {
  updateSettings({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
};
$('set-theme').onclick = (e) => { const t = e.target.closest('button')?.dataset.theme; if (t) updateSettings({ theme: t }); };
onSettingsChange(applyVisualSettings);
applyVisualSettings(getSettings());

async function refreshStorageInfo() {
  try {
    const bytes = await db.audioCacheSize();
    $('cache-usage').textContent = `Currently ${(bytes / 1048576).toFixed(1)} MB.`;
  } catch { /* ignore */ }
  try {
    const persisted = await navigator.storage?.persisted?.();
    const est = await navigator.storage?.estimate?.();
    const used = est ? `${(est.usage / 1048576).toFixed(0)} MB used` : '';
    $('storage-status').textContent = `Storage: ${persisted ? 'persistent' : 'best-effort (may be cleared by the browser)'}${used ? ` · ${used}` : ''}.`;
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------- voice picker

let pickerOpts = null;
const previewAudio = new Audio();
let previewToken = 0;
let previewUrl = null;

function openVoicePicker(opts) {
  if (!state.voices?.length) {
    toast('Load voices first: enter key and region, then tap "Save & load voices".');
    if (!$('settings-dialog').open) openSettings();
    return;
  }
  pickerOpts = opts;
  $('voice-title').textContent = opts.title || 'Choose voice';
  const sel = $('voice-lang');
  const prims = [...new Set(state.voices.map((v) => langGroup(v.locale)))]
    .map((p) => [p, `${langEnglishName(p)} (${p})`])
    .sort((a, b) => a[1].localeCompare(b[1]));
  sel.replaceChildren(new Option('All languages', ''), ...prims.map(([p, label]) => new Option(label, p)));
  sel.value = opts.lang || '';
  $('voice-search').value = '';
  renderVoiceList();
  $('voice-dialog').showModal();
}

function renderVoiceList() {
  const lang = $('voice-lang').value;
  const q = $('voice-search').value.trim().toLowerCase();
  const multi = $('voice-multi').checked;
  const list = $('voice-list');
  list.replaceChildren();
  const gender = $('voice-gender').value;
  const native = (v) => !lang || langGroup(v.locale) === lang;
  const favs = new Set(getSettings().favoriteVoices);
  const fav = (v) => favs.has(v.name);
  const sortVoices = (a, b) => (native(b) - native(a)) || (b.multilingual - a.multilingual)
    || (localeRank(a.locale) - localeRank(b.locale)) || a.locale.localeCompare(b.locale) || a.name.localeCompare(b.name);
  const matches = (v) => (!gender || v.gender === gender)
    && (!q || `${v.name} ${v.display} ${v.locale} ${v.localeName} ${localeLabel(v.locale)}`.toLowerCase().includes(q));
  // By default only voices whose own locale is this language. Multilingual
  // voices from other locales are opt-in (there are a lot of them); a search
  // still finds the starred ones, since the Favorites group is hidden then.
  const all = state.voices.filter((v) => (native(v) || (v.multilingual && (multi || (q && fav(v))))) && matches(v)).sort(sortVoices);
  // Favorites get their own group on top (also starred multilingual voices from
  // other languages). They stay in the full list too, so starring never moves a
  // row away from under your finger. While searching, show one flat list.
  const starred = q ? [] : state.voices.filter((v) => fav(v) && (native(v) || v.multilingual) && matches(v)).sort(sortVoices);

  const header = (text) => {
    const h = document.createElement('li');
    h.className = 'v-group';
    h.textContent = text;
    list.appendChild(h);
  };
  if (starred.length) {
    header('Favorites');
    for (const v of starred) list.appendChild(voiceRow(v, fav(v), 'fav'));
    header('All voices');
  }
  for (const v of all.slice(0, 400)) list.appendChild(voiceRow(v, fav(v), 'all'));
  if (!all.length && !starred.length) list.innerHTML = '<li class="muted">No voices match.</li>';
}

function voiceRow(v, isFav, section) {
  const li = document.createElement('li');
  li.dataset.voice = v.name;
  li.dataset.section = section;
  if (v.name === pickerOpts?.selected) li.classList.add('selected');
  li.innerHTML = '<button class="btn small star" type="button"></button><div class="v-main"><div class="v-name"></div><div class="v-sub"></div></div><button class="btn small" type="button">▶︎</button><button class="btn small primary" type="button">Use</button>';
  const star = li.querySelector('.star');
  star.textContent = isFav ? '★' : '☆';
  star.classList.toggle('on', isFav);
  star.setAttribute('aria-label', isFav ? 'Remove from favorites' : 'Add to favorites');
  star.onclick = () => toggleFavorite(v.name, li);
  li.querySelector('.v-name').textContent = v.display;
  li.querySelector('.v-sub').textContent = [localeLabel(v.locale, v.localeName), v.gender,
    v.multilingual ? 'Multilingual' : '', v.name].filter(Boolean).join(' · ');
  const [, playBtn, useBtn] = li.querySelectorAll('button');
  if (v.name === pickerOpts?.selected) {
    // The voice in use: show it as a state, not an action.
    useBtn.textContent = 'Using';
    useBtn.classList.remove('primary');
    useBtn.classList.add('using');
    useBtn.disabled = true;
  }
  playBtn.onclick = () => preview(v, playBtn);
  // Apply and stay in the list, so several voices can be tried in a row.
  useBtn.onclick = () => {
    if (!pickerOpts) return;
    pickerOpts.onPick(v.name);
    pickerOpts.selected = v.name;
    rerenderKeeping(li);
  };
  return li;
}

/** Re-render the voice list so that `row` stays exactly where it was on screen. */
function rerenderKeeping(row) {
  const scroller = scrollParent(row);
  const before = row.getBoundingClientRect().top;
  const { voice, section } = row.dataset;
  renderVoiceList();
  const same = [...$('voice-list').children].find((li) => li.dataset.voice === voice && li.dataset.section === section);
  if (same && scroller) scroller.scrollTop += same.getBoundingClientRect().top - before;
}

function scrollParent(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const o = getComputedStyle(n).overflowY;
    if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement;
}

function toggleFavorite(name, row) {
  const favs = getSettings().favoriteVoices.filter((n) => n !== name);
  if (favs.length === getSettings().favoriteVoices.length) favs.push(name);
  updateSettings({ favoriteVoices: favs });
  // The Favorites group above the row may have grown or shrunk.
  rerenderKeeping(row);
}
$('voice-lang').onchange = renderVoiceList;
$('voice-search').oninput = renderVoiceList;
$('voice-multi').onchange = renderVoiceList;
$('voice-gender').onchange = renderVoiceList;
$('voice-dialog').addEventListener('close', () => { previewToken++; previewAudio.pause(); });

/**
 * With a book open, preview with its current sentence (and the next ones, up
 * to a few seconds of speech), so you hear the voice read your book. Null when
 * no book is open or the voice does not speak the book's language.
 */
function bookPreview(v) {
  if (!state.book || !state.content) return null;
  const { primary, locale } = normalizeLang(state.book.lang);
  const group = langGroup(primary);
  if (langGroup(v.locale) !== group && !v.multilingual) return null;
  const pos = player.pos || state.pos;
  const sents = state.content.chapters[pos.ch]?.blocks.flatMap((b) => b.s) || [];
  const min = ['zh', 'ja', 'ko'].includes(group) ? 25 : 60; // characters
  let text = '';
  for (let i = pos.s; i < sents.length && text.length < min; i++) text += sents[i];
  text = text.replace(/\s+/g, ' ').trim();
  return text ? { text, locale } : null;
}

async function preview(v, btn) {
  const lang = $('voice-lang').value || v.locale.split('-')[0];
  const prim = SAMPLE_TEXT[lang] ? lang : (SAMPLE_TEXT[v.locale.split('-')[0]] ? v.locale.split('-')[0] : 'en');
  const locale = v.multilingual && lang ? (state.voices.find((x) => x.locale.startsWith(lang + '-'))?.locale || v.locale) : v.locale;
  const fromBook = bookPreview(v);
  const token = ++previewToken;
  btn.disabled = true;
  btn.textContent = '…';
  // Stop whatever preview is playing, then unlock the element inside the tap
  // with silence (calling play() on the old src would replay the last voice).
  previewAudio.pause();
  if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  previewAudio.src = player.silentUrl;
  previewAudio.play().catch(() => {});
  try {
    const s = getSettings();
    const blob = await previewVoice({ key: getAzureKey(), region: s.region, voice: v.name, locale: fromBook?.locale || locale, rate: s.rate, pitch: s.pitch, text: fromBook?.text || SAMPLE_TEXT[prim] });
    if (token !== previewToken) return; // a newer preview was requested meanwhile
    previewUrl = URL.createObjectURL(blob);
    previewAudio.src = previewUrl;
    if (player.state === 'playing') player.pause();
    await previewAudio.play();
  } catch (e) {
    if (token === previewToken && e?.name !== 'AbortError') toast(`Preview failed: ${e.message}`, 5000);
  } finally {
    btn.disabled = false;
    btn.textContent = '▶︎';
  }
}

// ---------------------------------------------------------------- TOC

$('open-toc').onclick = () => {
  const list = $('toc-list');
  list.replaceChildren();
  state.content.chapters.forEach((c, i) => {
    const li = document.createElement('li');
    li.textContent = c.title;
    if (i === state.ch) li.className = 'current';
    li.onclick = () => { $('toc-dialog').close(); player.unlock(); goChapter(i); };
    list.appendChild(li);
  });
  const dlg = $('toc-dialog');
  placePopover(dlg, $('open-toc'), 340);
  dlg.showModal();
  // Scroll only the list (scrollIntoView would also move the whole page on iOS).
  const cur = list.querySelector('.current');
  if (cur) list.scrollTop = Math.max(0, cur.offsetTop - list.clientHeight / 2 + cur.offsetHeight / 2);
};

// ---------------------------------------------------------------- book settings

function renderDisplayControls(s = getSettings()) {
  $('set-font').value = s.fontSize;
  for (const btn of $('set-theme').querySelectorAll('button')) {
    btn.setAttribute('aria-checked', String(btn.dataset.theme === (s.theme || 'auto')));
  }
}
// Keep the controls in step with the header theme button and with sync.
onSettingsChange((s) => renderDisplayControls(s));

// Book language choices per reading language (most need just one locale).
const BOOK_LOCALES = { zh: ['zh-CN', 'zh-TW'], en: ['en-US', 'en-GB'] };
const BOOK_LOCALE_NAMES = { 'en-US': 'English (US)', 'en-GB': 'English (UK)' };

/** The book language menu: the reading languages, then every language Azure speaks. */
function renderBookLangOptions(current) {
  const sel = $('book-lang');
  const mine = getSettings().readingLangs.flatMap((p) => BOOK_LOCALES[p] || [normalizeLang(p).locale]);
  if (!mine.includes(current)) mine.unshift(current);
  const options = (locales, name) => locales.map((l) => new Option(name(l), l));
  const all = [...new Set((state.voices || []).map((v) => v.locale))]
    // Plain language-REGION locales; dialect voices (wuu, yue, zh-CN-sichuan…) are Chinese.
    .filter((l) => /^[a-z]{2,3}-[A-Z]{2}$/.test(l) && !/^(wuu|yue)-/.test(l) && !mine.includes(l))
    .sort((a, b) => langEnglishName(a).localeCompare(langEnglishName(b)));
  if (!all.length) {
    sel.replaceChildren(...options(mine, (l) => BOOK_LOCALE_NAMES[l] || langName(l)));
  } else {
    const group = (label, items) => {
      const g = document.createElement('optgroup');
      g.label = label;
      g.append(...items);
      return g;
    };
    sel.replaceChildren(
      group('Your languages', options(mine, (l) => BOOK_LOCALE_NAMES[l] || langName(l))),
      group('All languages', options(all, langEnglishName)),
    );
  }
  sel.value = current;
}

function renderBookDialog() {
  renderDisplayControls();
  const b = state.book;
  renderBookLangOptions(normalizeLang(b.lang).locale);
  const src = b.declaredLang ? `EPUB declares "${b.declaredLang}" (${langName(b.declaredLang)}).` : `Detected from text: ${langName(b.detectedLang)}.`;
  $('book-lang-note').textContent = src;
}
$('open-book-settings').onclick = () => {
  renderBookDialog();
  placePopover($('book-dialog'), $('open-book-settings'), 320);
  $('book-dialog').showModal();
};
$('book-lang').onchange = async () => {
  const b = state.book;
  const locale = $('book-lang').value;
  if (locale === normalizeLang(b.lang).locale) return;
  const wasPlaying = player.isPlaying;
  player.stop();
  ensureReadingLang(locale);
  // Re-split sentences with the new language rules; keep the chapter, restart at its top.
  const chapters = resplit(state.content.chapters, locale);
  b.lang = locale;
  b.chapterCounts = chapters.map(sentenceCount);
  b.total = b.chapterCounts.reduce((x, y) => x + y, 0);
  state.content = { id: b.id, chapters };
  await db.put('content', state.content);
  await db.put('books', b);
  sync.markDirty();
  await db.clearAudio(b.id);
  player.load(b, state.content);
  state.pos = { ch: state.ch, s: 0 };
  player.pos = { ...state.pos };
  showChapter(state.ch);
  reader.highlight(0, { force: true, instant: true });
  saveProgressNow();
  renderBookDialog();
  if (wasPlaying) player.playFrom(state.pos.ch, 0);
};

$('book-clear-cache').onclick = async () => {
  await db.clearAudio(state.book.id);
  toast('Audio cache for this book cleared.');
};

// ---------------------------------------------------------------- wake lock

async function updateWakeLock() {
  const want = getSettings().wakeLock && player.isPlaying && !document.hidden;
  try {
    if (want && !state.wakeLock && navigator.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request('screen');
      state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
    } else if (!want && state.wakeLock) {
      await state.wakeLock.release();
      state.wakeLock = null;
    }
  } catch (e) {
    console.warn('Wake lock failed', e);
  }
}

// ---------------------------------------------------------------- backup

$('export-backup').onclick = async () => {
  const [books, progress] = await Promise.all([db.getAll('books'), db.getAll('progress')]);
  const data = {
    app: 'ads-reader',
    version: 1, exportedAt: new Date().toISOString(),
    settings: getSettings(),
    books: books.map((b) => ({ id: b.id, title: b.title, author: b.author, lang: b.lang, format: b.format })),
    progress,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ads-reader-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

$('import-backup').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'ads-reader') throw new Error("Not an AD's Reader backup file.");
    if (data.settings) replaceSettings({ ...data.settings, region: data.settings.region || getSettings().region });
    const books = await db.getAll('books');
    const byId = new Map(books.map((b) => [b.id, b]));
    const byTitle = new Map(books.map((b) => [`${b.title}|${b.author}`, b]));
    const meta = new Map((data.books || []).map((b) => [b.id, b]));
    let restored = 0;
    for (const p of data.progress || []) {
      const m = meta.get(p.bookId);
      const target = byId.get(p.bookId) || (m && byTitle.get(`${m.title}|${m.author}`));
      if (!target) continue;
      await db.put('progress', { ...p, bookId: target.id });
      restored++;
    }
    toast(`Backup imported. Progress restored for ${restored} book(s).`);
    openSettings();
  } catch (err) {
    toast(`Import failed: ${err.message}`, 6000);
  }
};

// ---------------------------------------------------------------- keep the page pinned

// The document itself must never stay scrolled: if iOS moves it (keyboard,
// focus, rubber-banding), put it back once no text field is being edited.
function isEditing() {
  const el = document.activeElement;
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')
    && !['checkbox', 'range', 'file', 'button'].includes(el.type);
}
function resetPageScroll() {
  if (isEditing()) return;
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  if (document.documentElement.scrollTop) document.documentElement.scrollTop = 0;
  if (document.body.scrollTop) document.body.scrollTop = 0;
}
window.addEventListener('scroll', resetPageScroll, { passive: true });

// iOS rubber-bands the whole page when you drag something that can't scroll
// (top bar, player bar, an empty shelf) — that drags the header off screen.
// Only let a drag through inside real scroll areas, and only if that area can
// actually move in the drag direction; sliders/inputs keep working.
const SCROLLERS = '#reader-scroll, .book-list, .pop-scroll, .sheet-body';
let touchY = 0;
document.addEventListener('touchstart', (e) => { touchY = e.touches[0]?.clientY || 0; }, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1) return; // pinch zoom
  const t = e.target;
  if (t.closest?.('input, select, textarea')) return;
  const box = t.closest?.(SCROLLERS);
  if (!box) { e.preventDefault(); return; }
  const dy = (e.touches[0]?.clientY || 0) - touchY;
  const atTop = box.scrollTop <= 0;
  const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
  const cantScroll = box.scrollHeight <= box.clientHeight + 1;
  if (cantScroll || (atTop && dy > 0) || (atBottom && dy < 0)) {
    // Horizontal swipes on shelf rows must still reach the swipe handler.
    if (t.closest?.('.book-row') && Math.abs(dy) < 10) return;
    e.preventDefault();
  }
}, { passive: false });
document.addEventListener('focusout', () => setTimeout(resetPageScroll, 150));
window.visualViewport?.addEventListener('resize', () => setTimeout(resetPageScroll, 150));
document.addEventListener('visibilitychange', () => { if (!document.hidden) resetPageScroll(); });

// ---------------------------------------------------------------- sync (GitHub gist)

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

function renderSyncSettings() {
  const on = sync.isEnabled();
  $('sync-off').hidden = on;
  $('sync-on').hidden = !on;
  if (!on) return;
  const st = sync.getState();
  const el = $('sync-status');
  if (st.error) {
    el.textContent = `Sync problem: ${st.error}${st.lastOk ? ` Last successful sync ${ago(st.lastOk)}.` : ''}`;
    el.style.color = 'var(--danger)';
  } else {
    el.textContent = st.lastOk ? `Connected. Last synced ${ago(st.lastOk)}.` : 'Connected.';
    el.style.color = '';
  }
}

function renderSyncWarning() {
  const show = sync.isFailingLong();
  $('sync-warning').hidden = !show;
  if (show) {
    const st = sync.getState();
    $('sync-warning-text').textContent = `Sync has not worked for ${ago(st.failingSince).replace(' ago', '')}: ${st.error}`;
  }
}

sync.onStateChange(() => {
  if ($('settings-dialog').open) renderSyncSettings();
  renderSyncWarning();
});

/** After remote data arrived: refresh what is on screen. */
function afterRemoteChange() {
  if (!state.book) renderLibrary();
  if ($('settings-dialog').open) openSettings();
}

$('sync-connect').onclick = async () => {
  const token = $('sync-token').value.trim();
  if (!token) { toast('Paste your GitHub token first.'); return; }
  $('sync-connect').disabled = true;
  try {
    const changed = await sync.connect(token);
    $('sync-token').value = '';
    toast(changed ? 'Connected. Progress and settings restored from GitHub.' : 'Connected. Progress and settings will sync automatically.');
    if (changed) afterRemoteChange();
  } catch (e) {
    sync.disconnect();
    toast(`Could not connect: ${e.message}`, 6000);
  } finally {
    $('sync-connect').disabled = false;
    renderSyncSettings();
  }
};
$('sync-now').onclick = async () => {
  try {
    const changed = await sync.pull();
    await sync.pushNow();
    if (changed) afterRemoteChange();
    toast('Synced.');
  } catch (e) {
    toast(`Sync failed: ${e.message}`, 5000);
  }
  renderSyncSettings();
};
$('sync-disconnect').onclick = () => {
  if (!confirm('Stop syncing on this device? Your data stays in the gist on GitHub.')) return;
  sync.disconnect();
  renderSyncSettings();
  renderSyncWarning();
};

// ---------------------------------------------------------------- updates

// A home-screen app can keep serving a stale index.html from its own cache.
// Ask the server which version is live; if it is newer than this code, load
// it under a new URL (?v=N), which the stale cache cannot answer.
const RUNNING_VERSION = Number(new URL(import.meta.url).searchParams.get('v')) || 0;
let lastUpdateCheck = 0;

async function checkForUpdate() {
  if (!RUNNING_VERSION || Date.now() - lastUpdateCheck < 60_000) return;
  lastUpdateCheck = Date.now();
  try {
    const res = await fetch(`./index.html?check=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const live = Number((await res.text()).match(/js\/main\.js\?v=(\d+)/)?.[1]) || 0;
    if (live > RUNNING_VERSION && !player.isPlaying) {
      location.replace(`./?v=${live}${location.hash}`);
    }
  } catch { /* offline: keep running this version */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });

// ---------------------------------------------------------------- debug log

// Page lifecycle and a heartbeat while hidden: gaps in the heartbeat show when
// iOS froze the page. See debuglog.js.
dlog('start', {
  v: RUNNING_VERSION,
  standalone: navigator.standalone || matchMedia('(display-mode: standalone)').matches ? 1 : 0,
  ua: navigator.userAgent.replace(/^Mozilla\/5\.0 /, ''),
});
document.addEventListener('visibilitychange', () => dlog(document.hidden ? 'page: hidden' : 'page: visible', player._snap()));
for (const type of ['pagehide', 'pageshow', 'freeze', 'resume']) {
  (type === 'freeze' || type === 'resume' ? document : window).addEventListener(type, () => dlog(`page: ${type}`));
}
// A tick every second; only gaps (the page was frozen) and one line every 30 s
// are logged, so hours of listening fit in the log.
let lastTick = Date.now(), ticks = 0;
setInterval(() => {
  const now = Date.now();
  const gap = now - lastTick;
  lastTick = now;
  if (!document.hidden) return;
  if (gap > 3000) dlog('gap', { seconds: (gap / 1000).toFixed(1), ...player._snap() });
  else if (++ticks % 30 === 0) dlog('hb', player._snap());
}, 1000);
player.addEventListener('status', (e) => dlog('status', e.detail.message));

$('copy-log').onclick = async () => {
  const text = getLog();
  const n = text ? text.split('\n').length : 0;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Older WebKit: copy through a temporary text field.
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  $('log-status').textContent = `Copied ${n} lines.`;
};
$('clear-log').onclick = () => {
  clearLog();
  $('log-status').textContent = 'Cleared.';
};

// ---------------------------------------------------------------- startup

async function start() {
  checkForUpdate();
  await renderLibrary();
  // Pull from GitHub first (restores progress/settings after the browser cleared data).
  if (sync.isEnabled()) {
    sync.pull().then((changed) => {
      if (changed) afterRemoteChange();
      sync.markDirty();
    }).catch((e) => console.warn('Sync pull failed', e));
  }
  const m = location.hash.match(/book=([^&]+)/);
  if (m) openBook(decodeURIComponent(m[1])).catch(() => renderLibrary());
}

// Modules run after the deferred vendor scripts, so JSZip and the Speech SDK are ready here.
start().catch((e) => {
  console.error(e);
  toast(`Startup failed: ${e.message}. Private browsing may block storage.`, 8000);
});
