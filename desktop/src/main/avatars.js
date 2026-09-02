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

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { gitOut } = require('../../../scripts/util');
const { loadConfig } = require('../../../scripts/config');

const MEM = new Map(); // sha256(host\0email) -> { uri: string, at: number }  ('' = miss)
const INFLIGHT = new Map(); // same scoped hash -> Promise, so a burst of rows asks once
const MAX_ENTRIES = 400;
const MISS_TTL_MS = 24 * 60 * 60 * 1000; // re-ask about a missing avatar once a day
const HIT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024;

let cachePath = null;
let loaded = false;
let dirty = false;

function init(userDataDir) {
  cachePath = path.join(userDataDir, 'avatar-cache.json');
}

function load() {
  if (loaded || !cachePath) return;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    for (const [k, v] of Object.entries(raw || {})) {
      // Old cache keys contained raw email addresses and had no host provenance.  Only load
      // scoped hashes; this also stops persisting commit emails in plaintext.
      if (/^[0-9a-f]{64}$/.test(k) && v && typeof v.uri === 'string' && typeof v.at === 'number') MEM.set(k, v);
    }
  } catch { /* no cache yet, or unreadable: start empty */ }
}

function save() {
  if (!dirty || !cachePath) return;
  dirty = false;
  try {
    // Keep the newest; an avatar cache is a convenience, not a record worth growing forever.
    const entries = [...MEM.entries()].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ENTRIES);
    const keep = new Set(entries.map(([email]) => email));
    for (const email of MEM.keys()) {
      if (!keep.has(email)) MEM.delete(email);
    }
    fs.writeFileSync(cachePath, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* a cache that cannot be written is still a working cache in memory */ }
}

function fresh(hit) {
  if (!hit) return false;
  const age = Date.now() - hit.at;
  return hit.uri ? age < HIT_TTL_MS : age < MISS_TTL_MS;
}

/** GET with a short leash: an avatar is never worth making the interface wait. */
function get(urlStr, { json = false, depth = 0 } = {}) {
  return new Promise((resolve) => {
    if (depth > 3) return resolve(null);
    let u;
    try { u = new URL(urlStr); } catch { return resolve(null); }
    if (u.protocol !== 'https:') return resolve(null);
    const req = https.get({
      hostname: u.hostname,
      path: u.pathname + u.search,
      headers: { 'user-agent': 'GitConnector' },
      timeout: 4000,
    }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return resolve(get(new URL(r.headers.location, urlStr).toString(), { json, depth: depth + 1 }));
      }
      if (r.statusCode !== 200) { r.resume(); return resolve(null); }
      const chunks = [];
      let size = 0;
      r.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(); return; }
        chunks.push(c);
      });
      r.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (!json) return resolve({ buf, type: String(r.headers['content-type'] || 'image/png').split(';')[0] });
        try { resolve(JSON.parse(buf.toString('utf8'))); } catch { resolve(null); }
      });
      r.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

async function fetchOne(host, email, size) {
  const meta = await get(`https://${host}/api/v4/avatar?email=${encodeURIComponent(email)}&size=${size}`, { json: true });
  const url = meta && typeof meta.avatar_url === 'string' ? meta.avatar_url : '';
  if (!url) return '';
  const img = await get(url);
  if (!img || !img.buf || !img.buf.length) return '';
  if (!/^image\//.test(img.type)) return '';
  return `data:${img.type};base64,${img.buf.toString('base64')}`;
}

function scopedKey(host, email) {
  return crypto.createHash('sha256').update(`${host}\0${email}`).digest('hex');
}

/**
 * @param {string[]} emails
 * @returns {Promise<Object<string,string>>} email -> data: URI, only for the ones that have one
 */
async function forEmails(emails, size = 48, host = '') {
  load();
  const safeHost = String(host || '').trim().toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)$/.test(safeHost)) return {};
  const want = [...new Set((emails || [])
    .map((e) => String(e || '').trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e)))].slice(0, 60);

  await Promise.all(want.map(async (email) => {
    const key = scopedKey(safeHost, email);
    if (fresh(MEM.get(key))) return;
    if (INFLIGHT.has(key)) return INFLIGHT.get(key);
    const p = fetchOne(safeHost, email, size)
      .catch(() => '')
      .then((uri) => { MEM.set(key, { uri: uri || '', at: Date.now() }); dirty = true; })
      .finally(() => INFLIGHT.delete(key));
    INFLIGHT.set(key, p);
    return p;
  }));

  save();
  const out = {};
  for (const email of want) {
    const hit = MEM.get(scopedKey(safeHost, email));
    if (hit && hit.uri) out[email] = hit.uri;
  }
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
      return u.hostname.toLowerCase();
    }
  } catch { return ''; }
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):.+$/.exec(raw);
  return scp ? scp[1].toLowerCase() : '';
}

async function forRepository(root, emails, size = 48) {
  const cfg = loadConfig(root);
  const url = gitOut(['remote', 'get-url', cfg.remote || 'origin'], { cwd: root });
  const host = remoteHost(url);
  return host ? forEmails(emails, size, host) : {};
}

module.exports = { init, forEmails, forRepository, remoteHost };
