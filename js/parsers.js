// Book parsers. Both produce the same structure:
//   {
//     meta:    { title, author, lang (locale), format, declaredLang? (EPUB), cover? (EPUB: Blob or null) },
//     chapters: [{ title, blocks: [{ t: 'h'|'p', s: [sentence, ...] }] }]
//   }
// Sentences keep trailing whitespace so they can be rendered back verbatim.

import { splitSentences, detectLang, normalizeLang } from './text.js?v=52';

// Stored with each book (book.parserVersion): bump when parsing changes in a
// way that makes re-importing worthwhile.
export const PARSER_VERSION = 2; // 2: note reference markers dropped

// ---------------------------------------------------------------- helpers

function sampleText(rawBlocks, n = 4000) {
  let s = '';
  for (const b of rawBlocks) {
    s += b.text;
    if (s.length > n) break;
  }
  return s;
}

/** Turn raw { t, text } blocks into sentence blocks. */
function sentenceBlocks(rawBlocks, locale) {
  const out = [];
  for (const b of rawBlocks) {
    const text = b.text
      .replace(/[ \t\u00a0\u3000]+/g, (m) => (m.includes('\u3000') ? '' : ' '))
      // Source line breaks inside CJK text become spaces above; drop them between CJK characters.
      .replace(/([\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]) (?=[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef])/g, '$1')
      .trim();
    if (!text) continue;
    const s = splitSentences(text, locale);
    if (s.length) out.push({ t: b.t, s });
  }
  return out;
}

function resolveLang(declared, rawChapters) {
  if (declared) return normalizeLang(declared).locale;
  const all = rawChapters.flatMap((c) => c.raw);
  return normalizeLang(detectLang(sampleText(all, 8000))).locale;
}

// ---------------------------------------------------------------- EPUB

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
  'blockquote', 'pre', 'table', 'tr', 'td', 'th', 'caption', 'figure', 'figcaption',
  'hr', 'address', 'center',
]);
const SKIP_TAGS = new Set(['script', 'style', 'head', 'rt', 'rp', 'svg', 'math', 'noscript', 'template', 'iframe', 'object']);

// A note reference's visible text: 1, [12], (3), *, †, ¹², ①, 注1, [注1] ...
const NOTE_MARK = /^[[(（【]?\s*(注\s*)?(\d{1,4}|[*†‡§¶#]{1,3}|[\u00b9\u00b2\u00b3\u2070-\u2079]+|[\u2460-\u2473\u2776-\u277f])\s*[\])）】]?$/;
// Inside a superscript, letters and roman numerals are markers too (a, b, iv).
const SUP_MARK = /^[[(]?\s*([a-z]{1,2}|[ivxlc]{1,5})\s*[\])]?$/i;

const attr = (el, name) => (el.getAttribute?.(name) || '').toLowerCase();
const isSup = (el) => el && (el.localName || el.nodeName).toLowerCase() === 'sup';

/** A link to a place inside the book (a note), not to a website. */
function isInternalLink(el) {
  const href = el.getAttribute('href') || el.getAttributeNS?.('http://www.w3.org/1999/xlink', 'href') || '';
  return href !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(href);
}

/**
 * Footnote / endnote reference markers are dropped (not shown, not read):
 * links marked as note references, and in-book links (or superscripts holding
 * only such a link) whose whole text is a short marker. A superscript that
 * isn't a link (x², 1st) is kept. The notes themselves are kept.
 */
function isNoteRef(el, tag) {
  const type = `${attr(el, 'epub:type')} ${attr(el, 'role')}`;
  if (/\bnoteref\b|\bdoc-noteref\b/.test(type)) return true;
  const text = (el.textContent || '').trim();
  if (!text || text.length > 8) return false;
  const inSup = isSup(el) || isSup(el.parentElement) || !!el.querySelector?.('sup');
  const marker = NOTE_MARK.test(text) || (inSup && SUP_MARK.test(text));
  if (!marker) return false;
  if (tag === 'a') return isInternalLink(el);
  if (tag === 'sup') {
    const link = el.querySelector?.('a');
    return !!link && isInternalLink(link) && (link.textContent || '').trim() === text;
  }
  return false;
}

/** Walk an XHTML body and collect text blocks. Ruby annotations (rt/rp) and note markers are dropped. */
function extractBlocks(body) {
  const blocks = [];
  let buf = '';
  let bufTag = 'p';
  const flush = () => {
    if (buf.trim()) blocks.push({ t: bufTag, text: buf });
    buf = '';
    bufTag = 'p';
  };
  const walk = (node, headingCtx) => {
    for (let n = node.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        // Collapse source whitespace/newlines like HTML would.
        buf += n.nodeValue.replace(/[\r\n\t]+/g, ' ');
        if (headingCtx) bufTag = 'h';
        continue;
      }
      if (n.nodeType !== 1) continue;
      const tag = (n.localName || n.nodeName).toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      if (tag === 'br') { flush(); continue; }
      if (tag === 'img' || tag === 'image') continue;
      if ((tag === 'a' || tag === 'sup' || tag === 'span') && isNoteRef(n, tag)) continue;
      if (BLOCK_TAGS.has(tag)) {
        flush();
        const isHeading = /^h[1-6]$/.test(tag);
        walk(n, headingCtx || isHeading);
        flush();
      } else {
        walk(n, headingCtx);
      }
    }
  };
  walk(body, false);
  flush();
  return blocks;
}

function parseXml(text, type) {
  const doc = new DOMParser().parseFromString(text, type);
  if (doc.getElementsByTagName('parsererror').length) return null;
  return doc;
}

function parseXhtml(text) {
  return parseXml(text, 'application/xhtml+xml') || new DOMParser().parseFromString(text, 'text/html');
}

function byLocalName(root, name) {
  return Array.from(root.getElementsByTagNameNS('*', name));
}

function resolvePath(base, rel) {
  // base: directory path inside zip ('' or 'OEBPS/'); rel may contain ../ and #fragments.
  const clean = decodeURIComponent(rel.split('#')[0]);
  const parts = (base + clean).split('/');
  const out = [];
  for (const p of parts) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

function dirOf(path) {
  const i = path.lastIndexOf('/');
  return i >= 0 ? path.slice(0, i + 1) : '';
}

function zipFile(zip, path) {
  return zip.file(path) || zip.file(Object.keys(zip.files).find((k) => k.toLowerCase() === path.toLowerCase()) || '\0');
}

/** Map of content path -> TOC title, from EPUB3 nav or EPUB2 NCX. */
async function readToc(zip, opfDir, manifest, opf) {
  const titles = new Map();
  const navItem = manifest.find((m) => (m.properties || '').split(/\s+/).includes('nav'));
  if (navItem) {
    const f = zipFile(zip, resolvePath(opfDir, navItem.href));
    if (f) {
      const doc = parseXhtml(await f.async('string'));
      const navDir = dirOf(resolvePath(opfDir, navItem.href));
      const navs = byLocalName(doc, 'nav');
      const toc = navs.find((n) => (n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '').includes('toc')) || navs[0];
      if (toc) {
        for (const a of byLocalName(toc, 'a')) {
          const href = a.getAttribute('href');
          if (!href) continue;
          const p = resolvePath(navDir, href);
          if (!titles.has(p)) titles.set(p, a.textContent.trim().replace(/\s+/g, ' '));
        }
      }
    }
  }
  if (!titles.size) {
    const tocId = opf.getElementsByTagNameNS('*', 'spine')[0]?.getAttribute('toc');
    const ncxItem = manifest.find((m) => m.id === tocId) || manifest.find((m) => m.type === 'application/x-dtbncx+xml');
    if (ncxItem) {
      const f = zipFile(zip, resolvePath(opfDir, ncxItem.href));
      if (f) {
        const doc = parseXml(await f.async('string'), 'application/xml');
        const ncxDir = dirOf(resolvePath(opfDir, ncxItem.href));
        if (doc) {
          for (const np of byLocalName(doc, 'navPoint')) {
            const label = byLocalName(np, 'text')[0]?.textContent.trim();
            const src = byLocalName(np, 'content')[0]?.getAttribute('src');
            if (label && src) {
              const p = resolvePath(ncxDir, src);
              if (!titles.has(p)) titles.set(p, label);
            }
          }
        }
      }
    }
  }
  return titles;
}

const IMG_TYPES = /^image\/(jpeg|png|gif|webp|svg\+xml)$/;

/**
 * Find the cover image of an opened EPUB. Order: EPUB3 "cover-image" item,
 * EPUB2 <meta name="cover">, <guide> cover page, then the first image in the
 * first few spine documents. Returns a Blob or null.
 */
async function findCover(zip, opf, opfDir, manifest, spine) {
  const asBlob = async (path, type) => {
    const f = zipFile(zip, path);
    if (!f) return null;
    const buf = await f.async('arraybuffer');
    return buf.byteLength ? new Blob([buf], { type: type || 'image/jpeg' }) : null;
  };
  const isImg = (m) => m && IMG_TYPES.test(m.type || '');
  let item = manifest.find((m) => (m.properties || '').split(/\s+/).includes('cover-image') && isImg(m));
  if (!item) {
    const metaCover = byLocalName(opf, 'meta').find((m) => m.getAttribute('name') === 'cover')?.getAttribute('content');
    item = manifest.find((m) => m.id === metaCover && isImg(m))
      || manifest.find((m) => isImg(m) && /(^|[\/_-])cover/i.test(m.href));
  }
  if (item) return asBlob(resolvePath(opfDir, item.href), item.type);

  // A cover page (guide) or the first pages: use their first image.
  const pages = [];
  const guideCover = byLocalName(opf, 'reference').find((r) => /cover/i.test(r.getAttribute('type') || ''));
  if (guideCover) pages.push(resolvePath(opfDir, guideCover.getAttribute('href') || ''));
  for (const m of spine.slice(0, 3)) pages.push(resolvePath(opfDir, m.href));
  for (const path of pages) {
    const f = zipFile(zip, path);
    if (!f) continue;
    const doc = parseXhtml(await f.async('string'));
    const img = byLocalName(doc, 'img')[0] || byLocalName(doc, 'image')[0];
    const src = img && (img.getAttribute('src') || img.getAttribute('href') || img.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
    if (!src) continue;
    const imgPath = resolvePath(dirOf(path), src);
    const m = manifest.find((x) => resolvePath(opfDir, x.href) === imgPath);
    const blob = await asBlob(imgPath, m?.type);
    if (blob) return blob;
  }
  return null;
}

/** Locate and parse the package document (OPF) of an opened EPUB. */
async function openPackage(zip) {
  const container = zipFile(zip, 'META-INF/container.xml');
  if (!container) throw new Error('EPUB is missing META-INF/container.xml.');
  const cdoc = parseXml(await container.async('string'), 'application/xml');
  const opfPath = cdoc && byLocalName(cdoc, 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('EPUB container does not point to a package file.');
  const opfFile = zipFile(zip, opfPath);
  if (!opfFile) throw new Error(`EPUB package file not found: ${opfPath}`);
  const opf = parseXml(await opfFile.async('string'), 'application/xml');
  if (!opf) throw new Error('EPUB package file is not valid XML.');
  return { opf, opfDir: dirOf(opfPath) };
}

/** Manifest items of a package document, plus a lookup by id. */
function readManifest(opf) {
  const manifest = byLocalName(opf, 'item').map((el) => ({
    id: el.getAttribute('id'),
    href: el.getAttribute('href'),
    type: el.getAttribute('media-type'),
    properties: el.getAttribute('properties'),
  }));
  return { manifest, byId: new Map(manifest.map((m) => [m.id, m])) };
}

/** Cover of an EPUB file (used to add covers to books imported before covers existed). */
export async function extractEpubCover(file) {
  const zip = await window.JSZip.loadAsync(file);
  const { opf, opfDir } = await openPackage(zip);
  const { manifest, byId } = readManifest(opf);
  const spine = byLocalName(opf, 'itemref').map((el) => byId.get(el.getAttribute('idref'))).filter(Boolean);
  return findCover(zip, opf, opfDir, manifest, spine);
}

export async function parseEpub(file, onProgress = () => {}) {
  if (!window.JSZip) throw new Error('JSZip failed to load.');
  let zip;
  try {
    zip = await window.JSZip.loadAsync(file);
  } catch (e) {
    throw new Error('This file is not a valid EPUB (zip) archive.');
  }
  const { opf, opfDir } = await openPackage(zip);

  const dc = (name) => byLocalName(opf, name)[0]?.textContent.trim() || '';
  const title = dc('title') || file.name.replace(/\.epub$/i, '');
  const author = dc('creator');
  const declaredLang = dc('language');

  const { manifest, byId } = readManifest(opf);
  // Reading order: linear content documents only.
  const spine = byLocalName(opf, 'itemref')
    .filter((el) => el.getAttribute('linear') !== 'no')
    .map((el) => byId.get(el.getAttribute('idref')))
    .filter((m) => m && /html|xml/.test(m.type || 'html'));

  const toc = await readToc(zip, opfDir, manifest, opf);
  const cover = await findCover(zip, opf, opfDir, manifest, spine).catch(() => null);

  const raw = [];
  for (let i = 0; i < spine.length; i++) {
    onProgress(i / spine.length);
    const path = resolvePath(opfDir, spine[i].href);
    const f = zipFile(zip, path);
    if (!f) continue;
    const doc = parseXhtml(await f.async('string'));
    const body = doc.body || doc.getElementsByTagNameNS('*', 'body')[0] || doc.documentElement;
    const blocks = extractBlocks(body);
    if (!blocks.length) continue;
    const heading = blocks.find((b) => b.t === 'h');
    raw.push({ title: toc.get(path) || heading?.text.trim() || '', raw: blocks });
  }
  if (!raw.length) throw new Error('No readable text found in this EPUB (it may be image-only).');

  const lang = resolveLang(declaredLang, raw);
  const chapters = raw.map((c, i) => ({
    title: c.title || `Section ${i + 1}`,
    blocks: sentenceBlocks(c.raw, lang),
  })).filter((c) => c.blocks.length);

  return { meta: { title, author, lang, declaredLang, format: 'epub', cover }, chapters };
}

// ---------------------------------------------------------------- TXT

function decodeText(buf) {
  const bytes = new Uint8Array(buf);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch { /* not UTF-8 */ }
  // Legacy CJK encodings: pick the decoding with the fewest replacement chars
  // and the most common-character hits.
  let best = null;
  for (const enc of ['gb18030', 'shift_jis', 'big5', 'euc-jp', 'euc-kr']) {
    let text;
    try { text = new TextDecoder(enc).decode(bytes); } catch { continue; }
    const bad = (text.match(/\ufffd/g) || []).length;
    const good = (text.match(/[的是了不在人有我这他。，、のはがをにでとた「」]/g) || []).length;
    const score = good - bad * 20;
    if (!best || score > best.score) best = { text, score };
  }
  return best ? best.text : new TextDecoder('utf-8').decode(bytes);
}

const RE_TXT_HEADING = /^\s*(第\s*[0-9０-９一二三四五六七八九十百千零〇两]+\s*[章节節回卷部篇话話幕]|(chapter|part|book)\s+([0-9]+|[ivxlc]+|[a-z]+)\b|序章|序言|序|楔子|前言|引子|尾声|尾聲|后记|後記|终章|終章|番外|プロローグ|エピローグ|あとがき)/i;

export async function parseTxt(file) {
  const text = decodeText(await file.arrayBuffer()).replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  // Find chapter headings: short lines matching the pattern.
  const headingIdx = [];
  lines.forEach((l, i) => {
    const t = l.trim();
    if (t && t.length <= 40 && RE_TXT_HEADING.test(t)) headingIdx.push(i);
  });

  const rawChapters = [];
  const toBlocks = (ls) => ls.map((l) => l.trim()).filter(Boolean).map((l) => ({ t: 'p', text: l }));
  if (headingIdx.length >= 2) {
    const pre = toBlocks(lines.slice(0, headingIdx[0]));
    if (pre.length) rawChapters.push({ title: 'Beginning', raw: pre });
    headingIdx.forEach((start, k) => {
      const end = k + 1 < headingIdx.length ? headingIdx[k + 1] : lines.length;
      const blocks = toBlocks(lines.slice(start + 1, end));
      const title = lines[start].trim();
      rawChapters.push({ title, raw: [{ t: 'h', text: title }, ...blocks] });
    });
  } else {
    // No headings: cut into parts of roughly 15k characters at paragraph boundaries.
    const paras = toBlocks(lines);
    let cur = [];
    let len = 0;
    for (const p of paras) {
      cur.push(p);
      len += p.text.length;
      if (len > 15000) {
        rawChapters.push({ title: `Part ${rawChapters.length + 1}`, raw: cur });
        cur = [];
        len = 0;
      }
    }
    if (cur.length) rawChapters.push({ title: `Part ${rawChapters.length + 1}`, raw: cur });
  }
  if (!rawChapters.length) throw new Error('This text file is empty.');

  const lang = resolveLang('', rawChapters);
  const chapters = rawChapters.map((c) => ({ title: c.title, blocks: sentenceBlocks(c.raw, lang) }))
    .filter((c) => c.blocks.length);
  const title = file.name.replace(/\.txt$/i, '');
  return { meta: { title, author: '', lang, declaredLang: '', format: 'txt' }, chapters };
}

/** Re-split all chapters with a different language (when the user changes it). */
export function resplit(chapters, locale) {
  return chapters.map((c) => ({
    title: c.title,
    blocks: c.blocks.map((b) => ({ t: b.t, s: splitSentences(b.s.join(''), locale) })),
  }));
}

export async function parseFile(file, onProgress) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.epub')) return parseEpub(file, onProgress);
  if (name.endsWith('.txt') || file.type.startsWith('text/')) return parseTxt(file);
  throw new Error('Unsupported file type. Please choose an .epub or .txt file.');
}
