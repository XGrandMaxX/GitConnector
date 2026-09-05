'use strict';

/**
 * Author avatars, the ones GitLab shows, fetched here and handed to the interface as
 * data: URIs.
 *
 * Not fetched in the renderer on purpose. Its Content-Security-Policy allows images from
 * 'self' and data: only, and that restriction is worth keeping - a git client renders text
 * written by other people all day. So the network happens in this process and the renderer
 * only ever sees bytes it already has.
 *
 * GitLab's /api/v4/avatar?email= answers with the avatar it would show for that address
 * (its own upload, or the Gravatar it falls back to). The endpoint host is derived from the
 * open repository's remote; commit email is never sent to a hard-coded third-party host.
 *
 * Everything degrades to nothing: no network, a blocked country, an address nobody has
 * registered - the call returns no avatar and the interface keeps its coloured initial.
 * A miss is remembered too, so a hundred commits by someone without a picture cost one
 * request, not a hundred on every redraw.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gitService = require('./git-service');
const { transfer } = require('./bounded-http');
const { LockService } = require('./lock-service');

const MEM = new Map(); // sha256(host\0email) -> { uri: string, at: number }  ('' = miss)
const INFLIGHT = new Map(); // same scoped hash -> Promise, so a burst of rows asks once
const MAX_ENTRIES = 400;
const MISS_TTL_MS = 24 * 60 * 60 * 1000; // re-ask about a missing avatar once a day
const ERROR_TTL_MS = 5 * 60 * 1000;
const HIT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024;
const MAX_CACHE_CHARS = 4 * 1024 * 1024;
const MAX_CACHE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FETCHES = 6;
const MAX_PENDING = 200;
const RASTER_URI = /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon);base64,[A-Za-z0-9+/=]+$/;

let cachePath = null;
let loadJob = null;
let dirty = false;
let memoryChars = 0;
let saveTimer = null;
let saveJob = null;
let activeFetches = 0;
const fetchQueue = [];

function init(userDataDir) {
  cachePath = path.join(userDataDir, 'avatar-cache.json');
}

function remember(key, value) {
  memoryChars -= (MEM.get(key)?.uri || '').length;
  MEM.delete(key);
  MEM.set(key, value);
  memoryChars += value.uri.length;
  // Reserve JSON/hash/timestamp overhead as well, so our own persisted cache fits its cap.
  while (MEM.size > MAX_ENTRIES || memoryChars + MEM.size * 256 > MAX_CACHE_CHARS) {
    const oldest = MEM.keys().next().value;
    memoryChars -= MEM.get(oldest).uri.length;
    MEM.delete(oldest);
  }
}

async function load() {
  if (!cachePath) return;
  if (loadJob) return loadJob;
  const file = cachePath;
  loadJob = (async () => {
    let handle;
    try {
      const regular = (st) => st.isFile() && !st.isSymbolicLink() &&
        Number.isSafeInteger(st.size) && st.size >= 0 && st.size <= MAX_CACHE_FILE_BYTES;
      const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
      const before = await fs.promises.lstat(file);
      if (!regular(before)) return;
      // Open the verified regular file, never a FIFO/device or a followed cache symlink.
      // O_NONBLOCK closes the POSIX replacement-to-FIFO race; Windows opens regular files
      // with its portable zero-valued fallback and checks the resulting descriptor too.
      handle = await fs.promises.open(file, fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const opened = await handle.stat();
      if (!regular(opened) || !same(before, opened)) return;
      const chunks = [];
      let bytes = 0;
      const deadline = Date.now() + 8000;
      while (bytes < opened.size) {
        if (Date.now() > deadline) return;
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, opened.size - bytes));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, bytes);
        if (!bytesRead) return;
        bytes += bytesRead;
        chunks.push(chunk.subarray(0, bytesRead));
      }
      const after = await handle.stat();
      const current = await fs.promises.lstat(file);
      if (!regular(after) || !regular(current) || !same(opened, after) || !same(opened, current)) return;
      const raw = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
      for (const [key, value] of Object.entries(raw || {}).slice(-MAX_ENTRIES)) {
        // Only scoped hashes; old keys exposed raw commit email addresses on disk.
        if (!/^[0-9a-f]{64}$/.test(key) || !value || !Number.isFinite(value.at) ||
            typeof value.uri !== 'string' || value.uri.length > Math.ceil(MAX_BYTES / 3) * 4 + 80 ||
            (value.uri && !RASTER_URI.test(value.uri)) || !fresh(value)) continue;
        remember(key, { uri: value.uri, at: value.at, failed: value.failed === true });
      }
    } catch { /* cache misses never prevent showing the local history */ }
    finally { await handle?.close().catch(() => {}); }
  })();
  return loadJob;
}

function scheduleSave() {
  if (!dirty || saveTimer || !cachePath) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush().catch(() => {});
  }, 200);
  saveTimer.unref?.();
}

async function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (saveJob) { await saveJob; if (dirty) return flush(); return; }
  if (!dirty || !cachePath) return;
  const file = cachePath;
  dirty = false;
  const json = JSON.stringify(Object.fromEntries(MEM));
  const temp = file + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  saveJob = (async () => {
    try {
      await fs.promises.writeFile(temp, json, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      await fs.promises.rename(temp, file);
    } catch { /* a read-only cache remains useful in memory */ }
    finally { await fs.promises.unlink(temp).catch(() => {}); }
  })();
  try { await saveJob; } finally { saveJob = null; }
  if (dirty) scheduleSave();
}

function queuedFetch(run) {
  return new Promise((resolve, reject) => {
    const begin = () => {
      activeFetches++;
      Promise.resolve().then(run).then(resolve, reject).finally(() => {
        activeFetches--;
        const next = fetchQueue.shift();
        if (next) next();
      });
    };
    if (activeFetches < MAX_FETCHES) begin(); else fetchQueue.push(begin);
  });
}

function avatarOrigin(host) {
  try {
    const url = new URL(`https://${host}`);
    if (!url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch {
    return '';
  }
}

/** Metadata and image share one total deadline, including redirects. */
async function fetchOne(origin, email, size, deadline) {
  if (Date.now() >= deadline) return null;
  const get = (url, maxBytes) => transfer(url, {
    maxBytes, timeoutMs: 4000, totalTimeoutMs: Math.max(1, deadline - Date.now()),
    headers: { 'user-agent': 'GitConnector' },
    allowPrivateOrigin: origin,
  });
  const metadata = await get(`${origin}/api/v4/avatar?email=${encodeURIComponent(email)}&size=${size}`, 16384);
  let meta;
  try { meta = JSON.parse(metadata.buffer.toString('utf8')); } catch { return ''; }
  const url = meta && typeof meta.avatar_url === 'string' ? meta.avatar_url : '';
  if (Date.now() >= deadline) return null;
  if (!url) return '';
  const image = await get(new URL(url, origin).toString(), MAX_BYTES);
  if (!image.buffer?.length || !/^image\/(?:png|jpeg|gif|webp|bmp|x-icon)$/.test(image.type)) return '';
  return `data:${image.type};base64,${image.buffer.toString('base64')}`;
}

function fresh(hit) {
  if (!hit) return false;
  const age = Date.now() - hit.at;
  return age >= 0 && (hit.uri ? age < HIT_TTL_MS : age < (hit.failed ? ERROR_TTL_MS : MISS_TTL_MS));
}

function scopedKey(host, email) {
  return crypto.createHash('sha256').update(`${host}\0${email}`).digest('hex');
}

/**
 * @param {string[]} emails
 * @returns {Promise<Object<string,string>>} email -> data: URI, only for the ones that have one
 */
async function forEmails(emails, size = 48, host = '') {
  await load();
  const origin = avatarOrigin(String(host || '').trim().toLowerCase());
  if (!origin || !Array.isArray(emails)) return {};
  const safeSize = Number.isFinite(size) ? Math.max(16, Math.min(128, Math.floor(size))) : 48;
  const want = [...new Set(emails.slice(0, 100)
    .filter((e) => typeof e === 'string' && e.length <= 254)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e)))];
  const out = {};
  const requestDeadline = Date.now() + 8000;

  await Promise.all(want.map(async (email) => {
    const key = scopedKey(origin, email);
    const hit = MEM.get(key);
    if (fresh(hit)) { remember(key, hit); if (hit.uri) out[email] = hit.uri; return; }
    if (INFLIGHT.has(key)) {
      const uri = await INFLIGHT.get(key);
      if (uri) out[email] = uri;
      return;
    }
    if (INFLIGHT.size >= MAX_PENDING) return;
    const p = queuedFetch(() => fetchOne(origin, email, safeSize, requestDeadline))
      .catch(() => null)
      .then((uri) => { remember(key, { uri: uri || '', at: Date.now(), failed: uri === null }); dirty = true; return uri; })
      .finally(() => INFLIGHT.delete(key));
    INFLIGHT.set(key, p);
    const uri = await p;
    if (uri) out[email] = uri;
  }));

  scheduleSave();
  return out;
}

/** Host of an HTTPS/SSH/scp git remote; local/file remotes have no avatar endpoint. */
function remoteHost(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return '';
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      const u = new URL(raw);
      if (!['https:', 'ssh:', 'git:'].includes(u.protocol)) return '';
      return (u.protocol === 'https:' ? u.host : u.hostname).toLowerCase();
    }
  } catch { return ''; }
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):.+$/.exec(raw);
  return scp ? scp[1].toLowerCase() : '';
}

async function forRepository(root, emails, size = 48) {
  const cfg = await LockService.getConfig(root);
  const result = await gitService.runGit(root, ['remote', 'get-url', cfg?.remote || 'origin'], { timeoutMs: 4000, readOnly: true });
  const host = result && result.ok ? remoteHost(result.stdout) : '';
  return host ? forEmails(emails, size, host) : {};
}

module.exports = { init, forEmails, forRepository, remoteHost, flush };
