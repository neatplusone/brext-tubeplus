// tubeplus background: saves screenshots through the downloads API (works in sandboxed embeds).
'use strict';
const api = globalThis.browser ?? globalThis.chrome;

const PREFIX = 'data:image/png;base64,';
const MAX_LEN = 40 * 1024 * 1024;
// Mirrors the content_scripts matches in the manifests.
function allowedSender(u) {
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (u.hostname === 'www.youtube.com' || u.hostname === 'm.youtube.com') return true;
  return u.hostname === 'www.youtube-nocookie.com' && u.pathname.startsWith('/embed/');
}
const KEYS = ['dataUrl', 't', 'title', 'type'];

function sanitizeTitle(raw) {
  let t = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  // Cap by UTF-8 bytes (filesystems limit names to 255 bytes); leave room for " - hh-mm-ss (n).png".
  const enc = new TextEncoder();
  let out = '';
  for (const ch of t) {
    if (enc.encode(out + ch).length > 180) break;
    out += ch;
  }
  return out.trim() || 'youtube';
}

function stamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h ? `${h}-${p(m)}-${p(r)}` : `${p(m)}-${p(r)}`;
}

function valid(msg, sender) {
  if (sender.id !== api.runtime.id) return false;
  let url;
  try { url = new URL(sender.url); } catch { return false; }
  if (!allowedSender(url)) return false;
  if (!msg || typeof msg !== 'object' || msg.type !== 'tp-screenshot') return false;
  if (Object.keys(msg).sort().join() !== KEYS.join()) return false;
  const { dataUrl } = msg;
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_LEN || !dataUrl.startsWith(PREFIX)) return false;
  return /^[A-Za-z0-9+/]+=*$/.test(dataUrl.slice(PREFIX.length));
}

async function save(msg) {
  const filename = `${sanitizeTitle(msg.title)} - ${stamp(msg.t)}.png`;
  // Chrome service worker: data URLs are accepted directly.
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    await api.downloads.download({ url: msg.dataUrl, filename, conflictAction: 'uniquify' });
    return;
  }
  // Firefox: data: URLs are refused by downloads.download, so decode locally into a blob URL.
  const bin = atob(msg.dataUrl.slice(PREFIX.length));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
  try {
    const id = await api.downloads.download({ url, filename, conflictAction: 'uniquify' });
    const done = (delta) => {
      if (delta.id !== id || !delta.state || delta.state.current === 'in_progress') return;
      api.downloads.onChanged.removeListener(done);
      URL.revokeObjectURL(url);
    };
    api.downloads.onChanged.addListener(done);
    setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.type !== 'tp-screenshot') return false;
  if (!valid(msg, sender)) {
    sendResponse({ ok: false, error: 'rejected' });
    return false;
  }
  save(msg).then(
    () => sendResponse({ ok: true }),
    (err) => sendResponse({ ok: false, error: String(err && err.message || err) }),
  );
  return true;
});
