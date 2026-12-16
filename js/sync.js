// Automatic sync of reading progress and settings to a private GitHub Gist.
//
// - One gist, one file, overwritten on every push (no pile of backup files).
// - Never uploads the Azure key or the books themselves.
// - Merge rule: per book, the newest progress wins; settings, the newest wins.
//   Remote-only entries are kept (union), so an empty device never wipes the gist.
// - Pushes are debounced; failures are retried quietly and only reported when
//   sync has been failing for days.

import * as db from './db.js?v=20';
import { getSettings, replaceSettings } from './settings.js?v=20';

const TOKEN_KEY = 'ads.githubToken';
const GIST_KEY = 'ads.gistId';
const STATE_KEY = 'ads.syncState';
const BOOKS_KEY = 'ads.syncBooks';
const FILE = 'ads-reader-sync.json';
const DESCRIPTION = "AD's Reader sync (reading progress & settings)";
const API = 'https://api.github.com';

const PUSH_DELAY = 15_000;   // wait this long after the last change…
const PUSH_MAX_WAIT = 120_000; // …but never longer than this while changes keep coming
export const WARN_AFTER_MS = 3 * 24 * 3600 * 1000;

export class SyncError extends Error {}

let remote = null;       // last known remote payload
let pulled = false;
let pushTimer = null;
let firstDirtyAt = 0;
let busy = Promise.resolve();
const listeners = new Set();

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const isEnabled = () => !!getToken();

export function getState() {
  try { return JSON.parse(localStorage.getItem(STATE_KEY) || '{}'); } catch { return {}; }
}
function setState(patch) {
  const s = { ...getState(), ...patch };
  localStorage.setItem(STATE_KEY, JSON.stringify(s));
  for (const fn of listeners) fn(s);
}
export function onStateChange(fn) { listeners.add(fn); }

/** Book metadata (language / voice choice) remembered from the gist, for re-imports. */
export function rememberedBook(id) {
  try { return (JSON.parse(localStorage.getItem(BOOKS_KEY) || '{}'))[id] || null; } catch { return null; }
}

// ------------------------------------------------------------------ GitHub API

async function gh(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${getToken()}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new SyncError('No connection to GitHub.');
  }
  if (res.status === 401) throw new SyncError('GitHub rejected the token (expired or revoked).');
  if (res.status === 403 || res.status === 404) {
    throw new SyncError('The GitHub token has no access to gists. It needs the "Gists: Read and write" permission.');
  }
  if (!res.ok) throw new SyncError(`GitHub error (HTTP ${res.status}).`);
  return res.status === 204 ? null : res.json();
}

async function findOrCreateGist() {
  const known = localStorage.getItem(GIST_KEY);
  if (known) return known;
  for (let page = 1; page <= 10; page++) {
    const list = await gh(`/gists?per_page=100&page=${page}`);
    const hit = list.find((g) => g.files && g.files[FILE]);
    if (hit) { localStorage.setItem(GIST_KEY, hit.id); return hit.id; }
    if (list.length < 100) break;
  }
  const created = await gh('/gists', {
    method: 'POST',
    body: { description: DESCRIPTION, public: false, files: { [FILE]: { content: JSON.stringify(emptyPayload()) } } },
  });
  localStorage.setItem(GIST_KEY, created.id);
  return created.id;
}

async function readGist(id) {
  const g = await gh(`/gists/${id}`);
  const f = g.files?.[FILE];
  if (!f) return emptyPayload();
  let text = f.content;
  if (f.truncated && f.raw_url) text = await (await fetch(f.raw_url, { cache: 'no-store' })).text();
  try { return JSON.parse(text || '{}'); } catch { return emptyPayload(); }
}

// ------------------------------------------------------------------ payload & merge

function emptyPayload() {
  return { app: 'ads-reader', kind: 'sync', version: 1, updatedAt: 0, settings: null, books: [], progress: [] };
}

async function localPayload() {
  const [books, progress] = await Promise.all([db.getAll('books'), db.getAll('progress')]);
  return {
    settings: getSettings(),
    books: books.map((b) => ({ id: b.id, title: b.title, author: b.author, format: b.format, lang: b.lang, voice: b.voice || null })),
    progress,
  };
}

/** Bring newer remote data into this device. Returns true if anything changed locally. */
async function applyRemote(r) {
  let changed = false;
  const local = getSettings();
  if (r.settings && (r.settings.updatedAt || 0) > (local.updatedAt || 0)) {
    replaceSettings(r.settings);
    changed = true;
  }
  for (const p of r.progress || []) {
    const mine = await db.get('progress', p.bookId);
    if (!mine || (p.updatedAt || 0) > (mine.updatedAt || 0)) {
      await db.put('progress', p);
      changed = true;
    }
  }
  const remembered = {};
  for (const b of r.books || []) remembered[b.id] = b;
  localStorage.setItem(BOOKS_KEY, JSON.stringify(remembered));
  return changed;
}

function merge(r, l) {
  const progress = new Map((r.progress || []).map((p) => [p.bookId, p]));
  for (const p of l.progress) {
    const o = progress.get(p.bookId);
    if (!o || (p.updatedAt || 0) >= (o.updatedAt || 0)) progress.set(p.bookId, p);
  }
  const books = new Map((r.books || []).map((b) => [b.id, b]));
  for (const b of l.books) books.set(b.id, b);
  const rs = r.settings;
  const settings = !rs || (l.settings.updatedAt || 0) >= (rs.updatedAt || 0) ? l.settings : rs;
  return { ...emptyPayload(), updatedAt: Date.now(), settings, books: [...books.values()], progress: [...progress.values()] };
}

// ------------------------------------------------------------------ public operations

function serial(fn) {
  const run = busy.then(fn, fn);
  busy = run.catch(() => {});
  return run;
}

function recordOk() {
  setState({ lastOk: Date.now(), error: '', failingSince: 0 });
}
function recordError(e) {
  const s = getState();
  setState({ error: e.message || String(e), failingSince: s.failingSince || Date.now() });
}

/** Pull and merge. Returns true if local data changed. */
export function pull() {
  if (!isEnabled()) return Promise.resolve(false);
  return serial(async () => {
    try {
      const id = await findOrCreateGist();
      remote = await readGist(id);
      pulled = true;
      const changed = await applyRemote(remote);
      recordOk();
      return changed;
    } catch (e) {
      recordError(e);
      throw e;
    }
  });
}

/** Push now (merging with the remote copy first). */
export function pushNow() {
  clearTimeout(pushTimer);
  pushTimer = null;
  firstDirtyAt = 0;
  if (!isEnabled()) return Promise.resolve();
  return serial(async () => {
    try {
      const id = await findOrCreateGist();
      if (!pulled) {
        remote = await readGist(id);
        pulled = true;
        await applyRemote(remote);
      }
      const payload = merge(remote || emptyPayload(), await localPayload());
      await gh(`/gists/${id}`, { method: 'PATCH', body: { files: { [FILE]: { content: JSON.stringify(payload) } } } });
      remote = payload;
      recordOk();
    } catch (e) {
      recordError(e);
    }
  });
}

/** Something worth syncing changed: push a little later (debounced). */
export function markDirty() {
  if (!isEnabled()) return;
  const now = Date.now();
  if (!firstDirtyAt) firstDirtyAt = now;
  clearTimeout(pushTimer);
  const wait = Math.max(0, Math.min(PUSH_DELAY, firstDirtyAt + PUSH_MAX_WAIT - now));
  pushTimer = setTimeout(() => pushNow(), wait);
}

/** Push soon if there are pending changes (page hidden, playback paused). */
export function flush() {
  if (pushTimer) pushNow();
}

/** Save a token, check it, and do a first pull + push. */
export async function connect(token) {
  localStorage.setItem(TOKEN_KEY, token.trim());
  localStorage.removeItem(GIST_KEY);
  pulled = false;
  remote = null;
  try {
    const changed = await pull();
    await pushNow();
    return changed;
  } catch (e) {
    throw e;
  }
}

/** Forget the token on this device. The gist itself is kept. */
export function disconnect() {
  clearTimeout(pushTimer);
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(GIST_KEY);
  localStorage.removeItem(STATE_KEY);
  pulled = false;
  remote = null;
  for (const fn of listeners) fn({});
}

/** True if sync is on but has not succeeded for a while. */
export function isFailingLong() {
  const s = getState();
  return isEnabled() && !!s.failingSince && Date.now() - s.failingSince > WARN_AFTER_MS;
}
