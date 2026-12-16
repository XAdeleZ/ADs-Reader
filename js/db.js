// IndexedDB wrapper.
// Stores:
//   books    - book metadata (no content)            key: id
//   content  - parsed chapters/blocks/sentences       key: id (same as book id)
//   files    - original uploaded file (Blob)          key: id
//   progress - reading position per book              key: bookId
//   audio    - synthesized audio cache (Blob + marks) key: key; indexes: bookId, lastUsed

const DB_NAME = 'listen-reader';
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('content')) db.createObjectStore('content', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('progress')) db.createObjectStore('progress', { keyPath: 'bookId' });
      if (!db.objectStoreNames.contains('audio')) {
        const s = db.createObjectStore('audio', { keyPath: 'key' });
        s.createIndex('bookId', 'bookId');
        s.createIndex('lastUsed', 'lastUsed');
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // If another tab upgrades the DB, close so we don't block it.
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
    req.onblocked = () => console.warn('IndexedDB open blocked');
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(stores, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}

export async function get(store, key) {
  const db = await open();
  return reqToPromise(db.transaction(store).objectStore(store).get(key));
}

export async function getAll(store) {
  const db = await open();
  return reqToPromise(db.transaction(store).objectStore(store).getAll());
}

export async function put(store, value) {
  return tx([store], 'readwrite', (t) => { t.objectStore(store).put(value); });
}

export async function del(store, key) {
  return tx([store], 'readwrite', (t) => { t.objectStore(store).delete(key); });
}

export async function addBook(meta, content, file) {
  return tx(['books', 'content', 'files'], 'readwrite', (t) => {
    t.objectStore('books').put(meta);
    t.objectStore('content').put(content);
    if (file) t.objectStore('files').put({ id: meta.id, blob: file, name: file.name, type: file.type });
  });
}

export async function deleteBook(id) {
  await tx(['books', 'content', 'files', 'progress'], 'readwrite', (t) => {
    for (const s of ['books', 'content', 'files']) t.objectStore(s).delete(id);
    t.objectStore('progress').delete(id);
  });
  await clearAudio(id);
}

// ---------- audio cache ----------

export async function getAudio(key) {
  const entry = await get('audio', key);
  if (entry) {
    // Touch for LRU; fire and forget.
    entry.lastUsed = Date.now();
    put('audio', entry).catch(() => {});
  }
  return entry;
}

export async function putAudio(entry) {
  entry.lastUsed = Date.now();
  return put('audio', entry);
}

/** Total size of cached audio in bytes. */
export async function audioCacheSize() {
  const db = await open();
  return new Promise((resolve, reject) => {
    let total = 0;
    const req = db.transaction('audio').objectStore('audio').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve(total);
      total += c.value.size || 0;
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

/** Evict least recently used entries until total size <= maxBytes. Skips keys in `keep`. */
export async function evictAudio(maxBytes, keep = new Set()) {
  let total = await audioCacheSize();
  if (total <= maxBytes) return;
  await tx(['audio'], 'readwrite', (t) => new Promise((resolve) => {
    const req = t.objectStore('audio').index('lastUsed').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c || total <= maxBytes) return resolve();
      if (!keep.has(c.value.key)) {
        total -= c.value.size || 0;
        c.delete();
      }
      c.continue();
    };
    req.onerror = () => resolve();
  }));
}

/** Delete cached audio for one book, or all if bookId is omitted. */
export async function clearAudio(bookId) {
  return tx(['audio'], 'readwrite', (t) => new Promise((resolve) => {
    const store = t.objectStore('audio');
    if (bookId == null) { store.clear(); return resolve(); }
    const req = store.index('bookId').openCursor(IDBKeyRange.only(bookId));
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return resolve();
      c.delete();
      c.continue();
    };
    req.onerror = () => resolve();
  }));
}
