// Debug log for diagnosing background playback on iOS: a ring buffer of
// timestamped lines, kept in localStorage so it survives the page being
// frozen or reloaded. Never uploaded; copied out by hand from Settings.

const KEY = 'ads.debugLog';
const MAX = 3000; // several hours of listening

let lines = [];
try { lines = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { lines = []; }

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** Add one line. `detail` is an object (shown as key=value) or a string. */
export function dlog(tag, detail) {
  let text = '';
  if (typeof detail === 'string') text = detail;
  else if (detail) text = Object.entries(detail).map(([k, v]) => `${k}=${v}`).join(' ');
  lines.push(`${stamp()} ${tag}${text ? ` ${text}` : ''}`);
  if (lines.length > MAX) lines.splice(0, lines.length - MAX);
  try { localStorage.setItem(KEY, JSON.stringify(lines)); } catch { /* storage full: keep in memory */ }
}

export function getLog() {
  return lines.join('\n');
}

export function clearLog() {
  lines = [];
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}
