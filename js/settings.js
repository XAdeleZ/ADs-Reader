// App settings, persisted in localStorage.
// The Azure key is stored under its own localStorage item and is never part of
// exported backups or the synced gist.

const SETTINGS_KEY = 'ads.settings';
const AZURE_KEY = 'ads.azureKey';

const DEFAULTS = {
  region: '',
  // Languages the user reads (primary subtags, in display order), each with a
  // row in Settings > Languages & voices. See readingLangsFor() for defaults.
  readingLangs: [],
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

/**
 * Reading languages for settings saved without a list. Settings from earlier
 * versions (which always showed English, Chinese and Japanese) keep those;
 * a new user starts with the browser's languages.
 */
function readingLangsFor(obj, fresh) {
  if (Array.isArray(obj.readingLangs)) return [...obj.readingLangs];
  const langs = fresh
    ? (navigator.languages || [navigator.language || 'en']).map((t) => String(t).split('-')[0].toLowerCase())
    : ['en', 'zh', 'ja', ...Object.keys(obj.langVoices || {})];
  return [...new Set(langs.filter(Boolean))];
}

function normalize(obj, fresh = false) {
  return {
    ...DEFAULTS, ...obj,
    readingLangs: readingLangsFor(obj, fresh),
    langVoices: { ...(obj.langVoices || {}) },
    favoriteVoices: Array.isArray(obj.favoriteVoices) ? [...obj.favoriteVoices] : [],
  };
}

let current = load();
const listeners = new Set();

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return normalize(raw, Object.keys(raw).length === 0);
  } catch {
    return normalize({}, true);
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
