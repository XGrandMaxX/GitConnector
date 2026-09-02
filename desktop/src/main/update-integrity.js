'use strict';

const crypto = require('crypto');

const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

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
  return {
    version,
    file,
    sha512,
    channel,
    size: Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : 0,
    sourceCommit,
    sourceTag,
  };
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

module.exports = { normalizeBuildEntry, verifiedBuilds, sha512, verifyBuffer };
