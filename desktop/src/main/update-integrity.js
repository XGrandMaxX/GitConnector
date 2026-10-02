'use strict';

const crypto = require('crypto');
const fs = require('fs');

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_INSTALLER_BYTES = 1024 * 1024 * 1024;

function decodeSha512(value) {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(text)) return null;
  const decoded = Buffer.from(text, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== text) return null;
  return decoded;
}

/**
 * Validate one entry from versions.json. The manifest is network input: accepting an
 * arbitrary filename here would turn the historical-build picker into a generic
 * authenticated downloader and executable launcher.
 */
function normalizeBuildEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = String(raw.version || '').trim();
  if (!VERSION_RE.test(version)) return null;
  const file = String(raw.file || '').trim();
  if (file !== `GitConnector-Setup-${version}.exe`) return null;
  const sha512 = String(raw.sha512 || '').trim();
  if (!decodeSha512(sha512)) return null;
  const channel = raw.channel === 'beta' ? 'beta' : raw.channel === 'stable' ? 'stable' : null;
  if (!channel || (channel === 'beta') !== version.includes('-')) return null;
  const sourceCommit = String(raw.sourceCommit || '').trim();
  // schemaVersion 2 is the provenance-bearing manifest. Missing provenance is not a
  // backwards-compatible entry: it is an executable whose source cannot be tied to the
  // immutable release commit/tag. Likewise, do not silently drop a present-but-wrong tag.
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) return null;
  const sourceTag = String(raw.sourceTag || '').trim();
  if (sourceTag !== `v${version}`) return null;
  if (!Number.isSafeInteger(raw.size) || raw.size <= 0 || raw.size > MAX_INSTALLER_BYTES) return null;
  const date = normalizeReleaseDate(raw.date);
  return {
    version,
    file,
    sha512,
    channel,
    size: raw.size,
    sourceCommit,
    sourceTag,
    ...(date ? { date } : {}),
  };
}

/** Optional display metadata never weakens executable integrity checks. */
function normalizeReleaseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T[^\s]{1,40})?$/.test(value)) return '';
  if (value.length > 10 && !Number.isFinite(Date.parse(value))) return '';
  const day = value.slice(0, 10);
  const at = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day ? day : '';
}

function verifiedBuilds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const build = normalizeBuildEntry(item);
    if (!build || seen.has(build.file)) continue;
    seen.add(build.file);
    out.push(build);
  }
  return out;
}

function sha512(buffer) {
  return crypto.createHash('sha512').update(buffer).digest('base64');
}

function verifyBuffer(buffer, expected) {
  const wanted = decodeSha512(expected);
  if (!wanted) return false;
  const actual = crypto.createHash('sha512').update(buffer).digest();
  return crypto.timingSafeEqual(actual, wanted);
}

async function verifyFile(file, expected, expectedSize = 0, { timeoutMs = 30000 } = {}) {
  const wanted = decodeSha512(expected);
  if (!wanted) return false;
  const controller = new AbortController();
  const duration = Number.isFinite(timeoutMs) ? Math.max(1, Math.min(30000, timeoutMs)) : 30000;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Installer verification exceeded its time limit');
      controller.abort(error);
      reject(error);
    }, duration);
  });
  const checkAborted = () => { if (controller.signal.aborted) throw controller.signal.reason; };
  const unchanged = (before, after) => before.dev === after.dev && before.ino === after.ino;
  const valid = (stat) => stat.isFile() && stat.size <= MAX_INSTALLER_BYTES &&
    (!expectedSize || stat.size === expectedSize);
  const verify = async () => {
    let handle;
    let stream;
    try {
      const before = await fs.promises.lstat(file);
      checkAborted();
      if (!valid(before)) return false;
      // NONBLOCK prevents an attacker swapping in a POSIX FIFO after lstat from
      // wedging the filesystem open. Windows lacks these flags and uses the identity
      // checks on both sides of open; no unverified handle is read on either platform.
      handle = await fs.promises.open(file, fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      checkAborted();
      const stat = await handle.stat();
      const current = await fs.promises.lstat(file);
      checkAborted();
      if (!valid(stat) || !valid(current) || !unchanged(before, stat) || !unchanged(current, stat)) return false;
      const hash = crypto.createHash('sha512');
      let size = 0;
      stream = handle.createReadStream({ highWaterMark: 64 * 1024, autoClose: false, signal: controller.signal });
      for await (const chunk of stream) {
        checkAborted();
        size += chunk.length;
        if (size > MAX_INSTALLER_BYTES || size > stat.size) return false;
        hash.update(chunk);
      }
      const after = await handle.stat();
      const final = await fs.promises.lstat(file);
      checkAborted();
      return size === stat.size && valid(final) && unchanged(stat, final) &&
        after.size === stat.size && after.mtimeMs === stat.mtimeMs &&
        crypto.timingSafeEqual(hash.digest(), wanted);
    } finally {
      if (stream) stream.destroy();
      if (handle) await handle.close();
    }
  };
  try {
    // Filesystem opens cannot be cancelled on every OS. The race returns on deadline;
    // verify() still owns and closes any handle whose pending open completes later.
    return await Promise.race([verify(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { normalizeBuildEntry, normalizeReleaseDate, verifiedBuilds, sha512, verifyBuffer, verifyFile };
