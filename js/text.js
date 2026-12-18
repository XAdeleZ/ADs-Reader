// Text utilities: sentence splitting, language detection, duration estimation.

const RE_KANA = /[぀-ゟ゠-ヿㇰ-ㇿｦ-ﾟ]/g;
const RE_HAN = /[㐀-䶿一-鿿豈-﫿]/g;
const RE_LATIN = /[A-Za-zÀ-ɏ]/g;
const RE_HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/g;
const RE_CJK_CHAR = /[぀-ヿ㐀-䶿一-鿿豈-﫿ｦ-ﾟ]/g;

// Primary punctuation that ends a sentence, used by the regex fallback.
const RE_SENTENCE = /(?:[^。！？!?．…\.\n]|\.(?!\s|$))*(?:[。！？!?．…\.]+|\n|$)[」』”’"'）)\]】》〉]*\s*/y;
// Secondary punctuation where an over-long sentence may be cut.
const RE_SOFT_BREAK = /[，、；：,;:—）)」』]/g;

const LOCALE_DEFAULTS = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };

/** Normalize a language tag to { primary, locale }. Unknown -> as-is. */
export function normalizeLang(tag) {
  const t = String(tag || '').trim().replace('_', '-');
  if (!t) return { primary: 'en', locale: 'en-US' };
  const parts = t.split('-');
  const primary = parts[0].toLowerCase();
  if (primary === 'zh') {
    const rest = parts.slice(1).join('-').toLowerCase();
    if (rest.includes('tw') || rest.includes('hant')) return { primary, locale: 'zh-TW' };
    if (rest.includes('hk')) return { primary, locale: 'zh-HK' };
    return { primary, locale: 'zh-CN' };
  }
  if (parts.length > 1 && /^[a-z]{2}$/i.test(parts[1])) {
    return { primary, locale: `${primary}-${parts[1].toUpperCase()}` };
  }
  return { primary, locale: LOCALE_DEFAULTS[primary] || defaultLocale(primary) };
}

/** Most likely region for a bare language: fr -> fr-FR, pt -> pt-BR, ko -> ko-KR. */
function defaultLocale(primary) {
  try {
    const region = new Intl.Locale(primary).maximize().region;
    if (region) return `${primary}-${region}`;
  } catch { /* unsupported */ }
  return primary;
}

/** A language's name in English: "French", "French (Canada)", "Chinese". */
export function langEnglishName(tag) {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' }).of(tag);
    if (name) return name;
  } catch { /* unsupported */ }
  return tag;
}

const LANG_NAMES = {
  'zh-CN': '简体中文', 'zh-SG': '简体中文', 'zh-TW': '繁體中文', 'zh-HK': '繁體中文（香港）',
  'ja-JP': '日本語', 'en-US': 'English', 'en-GB': 'English', 'en-AU': 'English',
};

/** A language's name written in that language: 简体中文, 日本語, English, 한국어… */
export function langName(tag) {
  const { locale } = normalizeLang(tag);
  if (LANG_NAMES[locale]) return LANG_NAMES[locale];
  try {
    const name = new Intl.DisplayNames([locale], { type: 'language' }).of(locale.split('-')[0]);
    if (name) return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  } catch { /* unsupported */ }
  return locale;
}

// Scripts that (nearly) identify a language on their own. Checked after
// Korean, Japanese and Chinese, which need ratios between scripts.
const SCRIPTS = [
  ['cyrillic', /[\u0400-\u04ff]/g],
  ['arabic', /[\u0600-\u06ff]/g],
  ['hebrew', /[\u0590-\u05ff]/g],
  ['greek', /[\u0370-\u03ff]/g],
  ['thai', /[\u0e00-\u0e7f]/g],
  ['devanagari', /[\u0900-\u097f]/g],
  ['bengali', /[\u0980-\u09ff]/g],
  ['tamil', /[\u0b80-\u0bff]/g],
  ['georgian', /[\u10a0-\u10ff]/g],
  ['armenian', /[\u0530-\u058f]/g],
];
const SCRIPT_LANG = {
  greek: 'el', hebrew: 'he', thai: 'th', devanagari: 'hi', bengali: 'bn', tamil: 'ta', georgian: 'ka', armenian: 'hy',
};

// Very common words of Latin-script languages: the one whose words show up
// most in the sample wins. Crude, but reliable on a few thousand words of prose.
const STOPWORDS = Object.fromEntries(Object.entries({
  en: 'the and of to is was that it with for you he his her she they have had not but this',
  fr: 'de la et le les des est une un dans que qui pas pour sur avec ce il elle je vous nous mais au',
  de: 'der die und das ist nicht ich sie mit sich ein eine auf zu dem es war aber auch',
  es: 'de la y en el los las que del una un por con para como pero más está se lo su al muy no',
  it: 'di e la il che non della per una un in sono con gli anche questo è le si ma mi ho',
  pt: 'de e a o não que uma um com para os do da em você mas está se ao ele ela foi',
  nl: 'de het een van en niet dat ik zijn op met voor maar ook wat er was',
  sv: 'och att det som är inte på med för jag han av till hon vad var kan',
  da: 'og at det som er ikke på med for jeg han af til hun hvad var kan',
  nb: 'og at det som er ikke på med for jeg han av til hun hva var ble',
  pl: 'nie się że jest jak ale co tak już po był od przez mnie',
  cs: 'se že je jsem ale jak by byl není jsme už tak když',
  tr: 'bir ve bu da için ile çok olarak gibi değil daha ama ben',
  id: 'yang dan di ini itu dengan untuk tidak dari dalam akan ada saya',
  vi: 'và của là có không những người một được trong cho với này',
  ro: 'și în este că nu pe cu la din care mai sunt fost',
  fi: 'ja on ei se että hän oli kun mutta niin oli ole',
  hu: 'az és hogy nem egy is van meg csak volt már még',
}).map(([lang, words]) => [lang, new Set(words.split(' '))]));

function guessLatin(sample) {
  const words = sample.toLowerCase().match(/\p{L}+/gu) || [];
  let best = 'en', bestScore = 0;
  for (const [lang, set] of Object.entries(STOPWORDS)) {
    let score = 0;
    for (const w of words) if (set.has(w)) score++;
    if (score > bestScore) { best = lang; bestScore = score; }
  }
  return best;
}

/** Guess the language (primary subtag) of a text sample. English if unsure. */
export function detectLang(sample) {
  const count = (re) => (sample.match(re) || []).length;
  const kana = count(RE_KANA);
  const han = count(RE_HAN);
  const latin = count(RE_LATIN);
  const hangul = count(RE_HANGUL);
  if (hangul >= 10 && hangul > han) return 'ko';
  if (kana >= 5 && kana / (kana + han + 1) > 0.05) return 'ja';
  if (han >= 10 && han > latin * 0.1) return 'zh';
  let script = null, most = 0;
  for (const [name, re] of SCRIPTS) {
    const n = count(re);
    if (n > most) { script = name; most = n; }
  }
  if (script && most >= 10 && most > latin) {
    if (script === 'cyrillic') return /[іїєґ]/i.test(sample) ? 'uk' : 'ru';
    if (script === 'arabic') return /[ٹڈڑںے]/.test(sample) ? 'ur' : (/[پچژگ]/.test(sample) ? 'fa' : 'ar');
    return SCRIPT_LANG[script];
  }
  return guessLatin(sample);
}

function regexSplit(text) {
  const out = [];
  RE_SENTENCE.lastIndex = 0;
  while (RE_SENTENCE.lastIndex < text.length) {
    const start = RE_SENTENCE.lastIndex;
    const m = RE_SENTENCE.exec(text);
    if (!m || m[0].length === 0) {
      // Should not happen, but never loop forever.
      out.push(text.slice(start));
      break;
    }
    out.push(m[0]);
  }
  return out;
}

const segmenterCache = new Map();
function getSegmenter(locale) {
  if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
  if (!segmenterCache.has(locale)) {
    try {
      segmenterCache.set(locale, new Intl.Segmenter(locale, { granularity: 'sentence' }));
    } catch {
      segmenterCache.set(locale, null);
    }
  }
  return segmenterCache.get(locale);
}

function isCjkHeavy(s) {
  const cjk = (s.match(RE_CJK_CHAR) || []).length;
  return cjk > s.length * 0.3;
}

/** Cut a sentence that is too long for comfortable highlighting into pieces. */
function cutLong(s) {
  const max = isCjkHeavy(s) ? 160 : 400;
  if (s.length <= max) return [s];
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = -1;
    RE_SOFT_BREAK.lastIndex = 0;
    let m;
    while ((m = RE_SOFT_BREAK.exec(rest)) && m.index < max) {
      if (m.index >= max * 0.3) cut = m.index + 1;
    }
    if (cut < 0) {
      // Try whitespace, then hard cut.
      const ws = rest.lastIndexOf(' ', max);
      cut = ws > max * 0.3 ? ws + 1 : max;
    }
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Split a paragraph into sentences. Each returned string keeps its trailing
 * whitespace so that joining them reproduces the paragraph.
 */
export function splitSentences(text, locale = 'en') {
  const seg = getSegmenter(locale);
  let parts;
  try {
    parts = seg ? Array.from(seg.segment(text), (x) => x.segment) : regexSplit(text);
  } catch {
    parts = regexSplit(text);
  }
  const out = [];
  for (const p of parts) {
    for (const piece of cutLong(p)) {
      // Merge fragments with no speakable content into the previous sentence.
      const prev = out[out.length - 1];
      const noSpeech = !/[\p{L}\p{N}]/u.test(piece);
      // Japanese: 「…。」と言った — keep the quote and its quotative particle together.
      const quoteTail = prev && /[」』]\s*$/.test(prev) && /^[とっ]/.test(piece);
      if (prev !== undefined && (noSpeech || quoteTail)) out[out.length - 1] += piece;
      else out.push(piece);
    }
  }
  // A leading punctuation-only fragment is merged forward.
  if (out.length > 1 && !/[\p{L}\p{N}]/u.test(out[0])) {
    out[1] = out[0] + out[1];
    out.shift();
  }
  return out.filter((s) => s.length > 0);
}

/** Rough spoken duration of a text in seconds at normal rate. */
export function estimateSeconds(text, primaryLang) {
  const cjk = (text.match(RE_CJK_CHAR) || []).length;
  const hangul = (text.match(RE_HANGUL) || []).length;
  const other = text.length - cjk - hangul;
  const cjkPerSec = primaryLang === 'ja' ? 7 : 4.5;
  return cjk / cjkPerSec + hangul / 6 + other / 14;
}

export function escapeXml(s) {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

/** Small stable string hash (FNV-1a, hex). */
export function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
