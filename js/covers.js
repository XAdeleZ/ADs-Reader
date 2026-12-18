// Book covers: a small thumbnail for the shelf and a square image for the
// system media controls. Books without a cover get a quiet generated one
// (light background + the first character of the title).
// Stored as raw bytes in IndexedDB (see db.js for why not Blobs).

import * as db from './db.js?v=35';
import { extractEpubCover } from './parsers.js?v=35';

const THUMB_W = 96, THUMB_H = 136;  // 2x of the 48×68 shelf thumbnail
const ART = 512;                     // media session artwork

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Cover image could not be decoded')); };
    img.src = url;
  });
}

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d')];
}

function toBytes(c) {
  return new Promise((resolve, reject) => c.toBlob(
    (b) => (b ? b.arrayBuffer().then(resolve, reject) : reject(new Error('toBlob failed'))),
    'image/jpeg', 0.85,
  ));
}

/** Draw `img` to cover the w×h box (cropping the overflow). */
function drawCover(ctx, img, w, h) {
  const s = Math.max(w / img.width, h / img.height);
  const dw = img.width * s, dh = img.height * s;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

/** First meaningful character of a title: skips brackets/quotes/punctuation. */
function initial(title) {
  const m = String(title || '').match(/[\p{L}\p{N}]/u);
  return m ? m[0].toLocaleUpperCase() : '·';
}

const SERIF = '"Songti SC", "Hiragino Mincho ProN", "Noto Serif CJK SC", Georgia, serif';

function drawGenerated(ctx, w, h, title) {
  ctx.fillStyle = '#efe9dc';
  ctx.fillRect(0, 0, w, h);
  // A thin inset frame, like a cloth-bound book.
  const inset = Math.round(Math.min(w, h) * 0.07);
  ctx.strokeStyle = 'rgba(44, 101, 79, 0.35)';
  ctx.lineWidth = Math.max(1, Math.round(Math.min(w, h) * 0.012));
  ctx.strokeRect(inset, inset, w - inset * 2, h - inset * 2);
  ctx.fillStyle = '#2c654f';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.round(Math.min(w, h) * 0.46)}px ${SERIF}`;
  ctx.fillText(initial(title), w / 2, h / 2 + Math.round(h * 0.02));
}

async function build(book, sourceBlob) {
  let img = null;
  if (sourceBlob) img = await loadImage(sourceBlob).catch(() => null);
  const [tc, tctx] = canvas(THUMB_W, THUMB_H);
  const [ac, actx] = canvas(ART, ART);
  if (img) {
    drawCover(tctx, img, THUMB_W, THUMB_H);
    // Square artwork: the whole cover centered on its own average color
    // (canvas blur filters are not available on older iPadOS).
    const [pc, pctx] = canvas(1, 1);
    pctx.drawImage(img, 0, 0, 1, 1);
    const [r, g, b] = pctx.getImageData(0, 0, 1, 1).data;
    actx.fillStyle = `rgb(${Math.round(r * 0.85)}, ${Math.round(g * 0.85)}, ${Math.round(b * 0.85)})`;
    actx.fillRect(0, 0, ART, ART);
    const s = Math.min(ART / img.width, ART / img.height) * 0.92;
    const dw = img.width * s, dh = img.height * s;
    actx.drawImage(img, (ART - dw) / 2, (ART - dh) / 2, dw, dh);
  } else {
    drawGenerated(tctx, THUMB_W, THUMB_H, book.title);
    drawGenerated(actx, ART, ART, book.title);
  }
  return { id: book.id, thumb: await toBytes(tc), art: await toBytes(ac), generated: !img };
}

/** Create and store covers for a book. `sourceBlob` is the extracted image or null. */
export async function saveCover(book, sourceBlob) {
  const rec = await build(book, sourceBlob);
  await db.put('covers', rec);
  return rec;
}

const urlCache = new Map(); // id -> { thumb, art } object/data URLs

function bytesToDataUrl(buf) {
  let s = '';
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return `data:image/jpeg;base64,${btoa(s)}`;
}

/**
 * Get (creating if needed) the cover URLs for a book:
 * { thumb: object URL for <img>, art: data URL for MediaMetadata }.
 */
export async function getCover(book) {
  if (urlCache.has(book.id)) return urlCache.get(book.id);
  let rec = await db.get('covers', book.id).catch(() => null);
  if (!rec) {
    let source = null;
    if (book.format === 'epub') {
      const file = await db.get('files', book.id).catch(() => null);
      if (file?.blob) source = await extractEpubCover(file.blob).catch(() => null);
    }
    rec = await saveCover(book, source);
  }
  const urls = {
    thumb: URL.createObjectURL(new Blob([rec.thumb], { type: 'image/jpeg' })),
    art: bytesToDataUrl(rec.art),
  };
  urlCache.set(book.id, urls);
  return urls;
}

export function forgetCover(id) {
  const u = urlCache.get(id);
  if (u) URL.revokeObjectURL(u.thumb);
  urlCache.delete(id);
}
