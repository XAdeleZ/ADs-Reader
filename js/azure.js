// Azure Speech: voice list + long-form synthesis with sentence bookmarks.
// Audio is never played by the SDK: we pass a null AudioConfig and take the MP3
// bytes from the result, then hand them to our single <audio> element.

import { escapeXml } from './text.js?v=46';

export class TtsError extends Error {
  /** kind: 'auth' | 'quota' | 'network' | 'timeout' | 'bad-request' | 'unknown' */
  constructor(kind, message, detail = '') {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
  get retryable() {
    return this.kind === 'quota' || this.kind === 'network' || this.kind === 'timeout' || this.kind === 'unknown';
  }
}

function classify(detail) {
  const d = String(detail || '');
  if (/401|403|unauthori[sz]ed|forbidden|authentication|invalid subscription|access denied/i.test(d)) {
    return new TtsError('auth', 'Azure rejected the key or region. Check them in Settings.', d);
  }
  if (/429|too many requests|throttl|quota|4429/i.test(d)) {
    return new TtsError('quota', 'Azure rate limit reached (429). Waiting and retrying…', d);
  }
  if (/1007|400|invalid ssml|bad request|unsupported voice|voice.*not.*(found|supported)/i.test(d)) {
    return new TtsError('bad-request', 'Azure could not synthesize this text (bad request / voice not available in this region).', d);
  }
  if (/websocket|network|connection|1006|failed to fetch|timeout|unable to contact/i.test(d)) {
    return new TtsError('network', 'Network problem while contacting Azure.', d);
  }
  return new TtsError('unknown', 'Speech synthesis failed.', d);
}

// ------------------------------------------------------------------ voices

export async function fetchVoices(key, region) {
  if (!key || !region) throw new TtsError('auth', 'Enter your Azure key and region first.');
  const url = `https://${encodeURIComponent(region)}.tts.speech.microsoft.com/cognitiveservices/voices/list`;
  let res;
  try {
    res = await fetch(url, { headers: { 'Ocp-Apim-Subscription-Key': key } });
  } catch (e) {
    throw new TtsError('network', `Could not reach Azure in region "${region}". Check the region name and your connection.`, String(e));
  }
  if (res.status === 401 || res.status === 403) throw new TtsError('auth', 'Azure rejected the key for this region (401). Check the key and region.');
  if (res.status === 429) throw new TtsError('quota', 'Azure rate limit reached (429). Try again in a minute.');
  if (!res.ok) throw new TtsError('unknown', `Azure voice list failed (HTTP ${res.status}).`);
  const list = await res.json();
  return list.map((v) => ({
    name: v.ShortName,
    // Native name first, e.g. "晓晓 · Xiaoxiao".
    display: v.LocalName && v.LocalName !== v.DisplayName ? `${v.LocalName} · ${v.DisplayName}` : v.DisplayName,
    locale: v.Locale,
    localeName: v.LocaleName,
    gender: v.Gender,
    multilingual: /Multilingual/i.test(v.ShortName) || (v.SecondaryLocaleList || []).length > 0,
  })).sort((a, b) => a.locale.localeCompare(b.locale) || a.name.localeCompare(b.name));
}

/** Language group used by the voice filter: Wu (wuu) and Cantonese (yue) count as Chinese. */
export function langGroup(locale) {
  const p = String(locale || '').split('-')[0].toLowerCase();
  return p === 'wuu' || p === 'yue' ? 'zh' : p;
}

// Readable names for Chinese locales and dialects (Azure's own names are English only).
// Insertion order is also the sort order in the voice list.
const LOCALE_LABELS = {
  'zh-CN': '普通话 · 中国大陆',
  'zh-CN-liaoning': '东北官话 · 辽宁话',
  'zh-CN-shandong': '冀鲁官话 · 山东话',
  'zh-CN-henan': '中原官话 · 河南话',
  'zh-CN-shaanxi': '中原官话 · 陕西话',
  'zh-CN-sichuan': '西南官话 · 四川话',
  'zh-CN-guangxi': '广西口音普通话',
  'zh-TW': '台湾华语',
  'zh-HK': '粤语 · 香港（繁体）',
  'yue-CN': '粤语 · 广东（简体）',
  'wuu-CN': '吴语 · 上海话',
  'ja-JP': '日本語',
};
const LOCALE_ORDER = Object.keys(LOCALE_LABELS);

/** Sort rank of a locale: known Chinese variants in a sensible order, others after. */
export function localeRank(locale) {
  const i = LOCALE_ORDER.indexOf(locale);
  return i < 0 ? LOCALE_ORDER.length : i;
}

export function localeLabel(locale, fallback = '') {
  return LOCALE_LABELS[locale] || fallback || locale;
}

// ------------------------------------------------------------------ SSML

function pct(n) {
  const v = Math.round(Number(n) || 0);
  return `${v >= 0 ? '+' : ''}${v}%`;
}

/**
 * Build SSML for a list of sentences. Each sentence is preceded by a bookmark
 * whose name is its index (as a string) so we can map audio time -> sentence.
 */
export function buildSsml({ sentences, startIndex, voice, locale, rate, pitch }) {
  const body = sentences.map((s, i) => {
    const text = escapeXml(s.replace(/\s+/g, ' ').trim());
    return `<bookmark mark="${startIndex + i}"/>${text}`;
  }).join(' ');
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${escapeXml(locale)}">`
    + `<voice name="${escapeXml(voice)}"><prosody rate="${pct(rate)}" pitch="${pct(pitch)}">${body}</prosody></voice></speak>`;
}

// ------------------------------------------------------------------ synth

const SYNTH_TIMEOUT_MS = 90_000;

/**
 * Synthesize SSML to MP3. Resolves { blob, marks: [{ i, t }], duration }.
 * `t` is seconds from audio start. Always closes the synthesizer, so a failed
 * request never leaves a half-open socket behind.
 */
export function synthesize({ key, region, ssml, signal }) {
  const SDK = window.SpeechSDK;
  if (!SDK) return Promise.reject(new TtsError('unknown', 'Azure Speech SDK failed to load. Reload the page.'));
  if (!key || !region) return Promise.reject(new TtsError('auth', 'Enter your Azure key and region in Settings.'));

  return new Promise((resolve, reject) => {
    let done = false;
    let synth;
    const marks = [];
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { synth?.close(); } catch { /* ignore */ }
      fn(val);
    };
    const onAbort = () => finish(reject, new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => finish(reject, new TtsError('timeout', 'Azure took too long to respond.')), SYNTH_TIMEOUT_MS);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort);

    try {
      const config = SDK.SpeechConfig.fromSubscription(key, region);
      config.speechSynthesisOutputFormat = SDK.SpeechSynthesisOutputFormat.Audio24Khz48KBitRateMonoMp3;
      synth = new SDK.SpeechSynthesizer(config, null); // null = do not play through speakers
      // Must be assigned before speaking: the SDK only requests bookmark events if a handler exists.
      synth.bookmarkReached = (_s, e) => {
        marks.push({ i: Number(e.text), t: e.audioOffset / 1e7 });
      };
      synth.speakSsmlAsync(
        ssml,
        (result) => {
          if (result.reason === SDK.ResultReason.SynthesizingAudioCompleted && result.audioData?.byteLength) {
            const blob = new Blob([result.audioData], { type: 'audio/mpeg' });
            marks.sort((a, b) => a.t - b.t);
            finish(resolve, { blob, marks, duration: (result.audioDuration || 0) / 1e7 });
          } else {
            finish(reject, classify(result.errorDetails || 'Synthesis canceled'));
          }
        },
        (err) => finish(reject, classify(err)),
      );
    } catch (e) {
      finish(reject, classify(e?.message || e));
    }
  });
}

/** Short one-off sample for voice preview. Returns a Blob. */
export async function previewVoice({ key, region, voice, locale, rate, pitch, text }) {
  const ssml = buildSsml({ sentences: [text], startIndex: 0, voice, locale, rate, pitch });
  const { blob } = await synthesize({ key, region, ssml });
  return blob;
}

export const SAMPLE_TEXT = {
  zh: '你好，这是一段试听。今天我们一起读书吧。',
  ja: 'こんにちは。これは試聴用のサンプルです。一緒に本を読みましょう。',
  en: 'Hello, this is a voice preview. Let us read a book together.',
  ko: '안녕하세요, 음성 미리 듣기입니다. 함께 책을 읽어 봐요.',
  fr: 'Bonjour, ceci est un aperçu de la voix. Lisons un livre ensemble.',
  de: 'Hallo, dies ist eine Hörprobe. Lass uns zusammen ein Buch lesen.',
  es: 'Hola, esta es una muestra de voz. Leamos un libro juntos.',
  it: 'Ciao, questa è un’anteprima della voce. Leggiamo un libro insieme.',
  pt: 'Olá, esta é uma prévia da voz. Vamos ler um livro juntos.',
  nl: 'Hallo, dit is een voorbeeld van de stem. Laten we samen een boek lezen.',
  sv: 'Hej, det här är ett röstprov. Låt oss läsa en bok tillsammans.',
  da: 'Hej, dette er en stemmeprøve. Lad os læse en bog sammen.',
  nb: 'Hei, dette er en stemmeprøve. La oss lese en bok sammen.',
  fi: 'Hei, tämä on ääninäyte. Luetaan kirjaa yhdessä.',
  pl: 'Cześć, to jest próbka głosu. Poczytajmy razem książkę.',
  cs: 'Ahoj, toto je ukázka hlasu. Pojďme si spolu přečíst knihu.',
  ru: 'Здравствуйте, это пример голоса. Давайте вместе почитаем книгу.',
  uk: 'Привіт, це зразок голосу. Давайте разом почитаємо книжку.',
  el: 'Γεια σας, αυτό είναι ένα δείγμα φωνής. Ας διαβάσουμε μαζί ένα βιβλίο.',
  tr: 'Merhaba, bu bir ses örneğidir. Birlikte bir kitap okuyalım.',
  id: 'Halo, ini adalah contoh suara. Mari kita membaca buku bersama.',
  vi: 'Xin chào, đây là bản nghe thử giọng đọc. Chúng ta cùng đọc sách nhé.',
  th: 'สวัสดี นี่คือตัวอย่างเสียง มาอ่านหนังสือด้วยกันเถอะ',
  hi: 'नमस्ते, यह आवाज़ का एक नमूना है। आइए साथ में एक किताब पढ़ें।',
  ar: 'مرحبا، هذه عينة من الصوت. لنقرأ كتابا معا.',
  he: 'שלום, זוהי דוגמה של הקול. בואו נקרא ספר יחד.',
};
