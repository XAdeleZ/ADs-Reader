// Text utilities: sentence splitting, language detection, duration estimation.

const RE_KANA = /[぀-ゟ゠-ヿㇰ-ㇿｦ-ﾟ]/g;
const RE_HAN = /[㐀-䶿一-鿿豈-﫿]/g;
const RE_LATIN = /[A-Za-zÀ-ɏ]/g;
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
  return { primary, locale: LOCALE_DEFAULTS[primary] || primary };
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

/** Guess the language of a text sample: kana -> ja, Han -> zh, else en. */
export function detectLang(sample) {
  const kana = (sample.match(RE_KANA) || []).length;
  const han = (sample.match(RE_HAN) || []).length;
  const latin = (sample.match(RE_LATIN) || []).length;
  if (kana >= 5 && kana / (kana + han + 1) > 0.05) return 'ja';
  if (han >= 10 && han > latin * 0.1) return 'zh';
  return 'en';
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
  const other = text.length - cjk;
  const cjkPerSec = primaryLang === 'ja' ? 7 : 4.5;
  return cjk / cjkPerSec + other / 14;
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
