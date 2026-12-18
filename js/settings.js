// App settings, persisted in localStorage.
// The Azure key is stored under its own localStorage item and is never part of
// exported backups unless the user explicitly opts in.

const SETTINGS_KEY = 'ads.settings';
const AZURE_KEY = 'ads.azureKey';

// One-time move from the app's former name: keep key/settings/voice list,
// drop the old database (books need to be imported again).
// TODO: remove once no device has 'lr.*' keys left.
(function migrateFromOldName() {
  try {
    for (const k of ['settings', 'azureKey', 'voices']) {
      const old = localStorage.getItem(`lr.${k}`);
      if (old !== null) {
        if (localStorage.getItem(`ads.${k}`) === null) localStorage.setItem(`ads.${k}`, old);
        localStorage.removeItem(`lr.${k}`);
      }
    }
    if (!localStorage.getItem('ads.oldDbRemoved')) {
      indexedDB.deleteDatabase('listen-reader');
      localStorage.setItem('ads.oldDbRemoved', '1');
    }
  } catch { /* storage unavailable */ }
})();

const DEFAULTS = {
  region: '',
  // Current voice per primary language subtag, e.g. { zh: 'zh-CN-XiaoxiaoMultilingualNeural' }
  langVoices: {},
  favoriteVoices: [], // voice short names starred in the voice picker
  rate: 0,          // percent, -50..+100, written into SSML <prosody rate>
  pitch: 0,         // percent, -50..+50, written into SSML <prosody pitch>
  prefetch: 1,      // how many segments to synthesize ahead
  segmentSeconds: 90, // target length of one synthesized segment
  cacheMB: 500,     // audio cache cap in IndexedDB
  autoScroll: true,
  wakeLock: false,
  fontSize: 19,
  theme: 'auto',    // auto | light | dark
};

function normalize(obj) {
  return {
    ...DEFAULTS, ...obj,
    langVoices: { ...(obj.langVoices || {}) },
    favoriteVoices: Array.isArray(obj.favoriteVoices) ? [...obj.favoriteVoices] : [],
  };
}

let current = load();
const listeners = new Set();

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return normalize(raw);
  } catch {
    return normalize({});
  }
}

export function getSettings() {
  return current;
}

export function updateSettings(patch) {
  // updatedAt lets sync decide which device's settings are newer.
  current = { ...current, ...patch, updatedAt: Date.now() };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
  for (const fn of listeners) fn(current, patch);
}

export function onSettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getAzureKey() {
  return localStorage.getItem(AZURE_KEY) || '';
}

export function setAzureKey(key) {
  if (key) localStorage.setItem(AZURE_KEY, key.trim());
  else localStorage.removeItem(AZURE_KEY);
}

export function hasCredentials() {
  return !!(getAzureKey() && current.region);
}

export function replaceSettings(obj) {
  current = normalize(obj);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(current));
  for (const fn of listeners) fn(current, obj);
}
