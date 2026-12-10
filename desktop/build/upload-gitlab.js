'use strict';

/**
 * Uploads release artifacts to a GitLab Generic Package Registry.
 *
 * ORDER MATTERS: latest.yml is uploaded LAST, because it is the commit point - it is
 * the file clients read to learn a new version exists. Uploading it first would
 * advertise a version whose installer is still uploading, and every client that
 * checked in that window would fail to download.
 *
 * Also: GitLab returns 403 on a duplicate upload unless "duplicates allowed" is
 * enabled for generic packages. latest.yml is re-uploaded to the SAME path on every
 * release, so with that setting off the second release fails there - and if you only
 * check the exit code of a shell curl, the build looks successful while the feed
 * silently freezes on the old version forever. Hence: every response code is asserted.
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { URL } = require('url');

/**
 * GitLab authenticates different token types with DIFFERENT headers, and sending the
 * wrong one is a flat 401 with no hint about why:
 *   glpat-… / project access token -> PRIVATE-TOKEN
 *   gldt-…  / deploy token         -> DEPLOY-TOKEN
 *   CI job token                   -> JOB-TOKEN
 * Deploy tokens are the ones you can scope to read_package_registry only, so the app's
 * embedded read token is normally a gldt-, and it must not be sent as PRIVATE-TOKEN.
 */
function authHeader(token) {
  const t = String(token || '');
  if (!t) return {};
  if (t.startsWith('gldt-')) return { 'DEPLOY-TOKEN': t };
  if (t.startsWith('glcbt-') || t.startsWith('glcbt_')) return { 'JOB-TOKEN': t };
  return { 'PRIVATE-TOKEN': t };
}

/**
 * Is this actually a token, or did the placeholder text from an instruction get pasted
 * in? Worth checking explicitly: a non-ASCII value crashes the HTTP layer with
 * ERR_INVALID_CHAR, and a plausible-looking wrong value produces a bare 401 - neither
 * of which says "you stored the example instead of the secret".
 */
function tokenProblem(token) {
  const t = String(token || '');
  if (!t) return 'is not set';
  if (!/^[\x21-\x7e]+$/.test(t)) {
    return 'contains characters that cannot appear in a token (spaces, quotes or non-Latin text)' +
      ' - it looks like example text was stored instead of the real value';
  }
  if (t.length < 20) return `is only ${t.length} characters long; GitLab tokens are longer`;
  if (!/^(glpat-|gldt-|glcbt[-_]|glptt-)/.test(t)) {
    return 'does not start with a GitLab token prefix (glpat- for access tokens, gldt- for deploy tokens)';
  }
  return null;
}

/** Embedded client credentials must be read-only deploy tokens, never account/PAT tokens. */
function readTokenProblem(token) {
  const generic = tokenProblem(token);
  if (generic) return generic;
  if (!String(token).startsWith('gldt-')) {
    return 'must be a read-only deploy token beginning with gldt-; access tokens must never be embedded in the app';
  }
  return null;
}


/**
 * Retry a request that failed in transit (reset, hang-up, timeout, DNS). Every call
 * wrapped here is idempotent: a GET, or a PUT of the same bytes to the same name.
 * One dropped connection used to abort a release after its whole build and test run.
 */
const TRANSIENT = /ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|socket hang up|network|TLS/i;
async function withNetworkRetry(label, fn, attempts = 5) {
  let wait = 3000;
  for (let attempt = 1; ; attempt++) {
    try { return await fn(); }
    catch (error) {
      const text = String((error && (error.code || '')) + ' ' + (error && error.message || error));
      if (attempt >= attempts || !TRANSIENT.test(text)) throw error;
      console.log(`  network error during ${label} (${(error && error.code) || 'transient'}); retry ${attempt}/${attempts - 1} in ${wait / 1000}s`);
      await new Promise(resolve => setTimeout(resolve, wait));
      wait = Math.min(30000, wait * 2);
    }
  }
}

function put(urlStr, filePath, token) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const size = fs.statSync(filePath).size;
    const req = https.request(
      {
        method: 'PUT',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: {
          ...authHeader(token),
          'Content-Length': size,
          'Content-Type': 'application/octet-stream',
        },
      },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    fs.createReadStream(filePath).pipe(req);
  });
}

/**
 * @param {object} o
 * @param {string} o.baseUrl  .../packages/generic/gitconnector/latest/
 * @param {string} o.token    write-scoped token
 * @param {string[]} o.files  absolute paths; latest.yml must be LAST
 */
async function uploadAll({ baseUrl, token, files }) {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  for (const file of files) {
    const name = path.basename(file);
    const mb = (fs.statSync(file).size / 1024 / 1024).toFixed(1);
    process.stdout.write(`  uploading ${name} (${mb} MB) ... `);
    const res = await withNetworkRetry('upload of ' + name, () => put(base + encodeURIComponent(name), file, token));
    if (res.status !== 200 && res.status !== 201) {
      process.stdout.write('FAILED\n');
      const kind = Object.keys(authHeader(token))[0];
      const hint =
        res.status === 403
          ? '\n  403 usually means duplicate uploads are DISABLED for generic packages.\n' +
            '  Enable: dist project > Settings > Packages and registries > Generic packages > Allow duplicates.'
          : res.status === 401
          ? `\n  401: sent as ${kind}. Check that GITLAB_DIST_TOKEN belongs to the DIST project and,\n` +
            '  if it is a project access token (glpat-), that it has the "api" scope and Maintainer role.\n' +
            '  A read-only deploy token cannot upload - that one belongs in GITLAB_DIST_READ_TOKEN.'
          : '';
      throw new Error(`upload of ${name} failed: HTTP ${res.status} ${res.body.slice(0, 200)}${hint}`);
    }
    process.stdout.write(`ok (${res.status})\n`);
  }
}

/** Upload a tiny string - used to prove credentials work before a long build. */
function putText(urlStr, text, token) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const body = Buffer.from(text, 'utf8');
    const req = https.request(
      {
        method: 'PUT',
        hostname: url.hostname,
        port: url.port || 443,
        path: url.pathname + url.search,
        headers: { ...authHeader(token), 'Content-Length': body.length, 'Content-Type': 'text/plain' },
      },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** GET with the given headers, following redirects (GitLab redirects to object storage). */
function get(urlStr, headers, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error('too many redirects'));
    const url = new URL(urlStr);
    https
      .get(
        { hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, headers },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            // Do NOT forward our token to the redirect target (object storage).
            const next = new URL(res.headers.location, urlStr).toString();
            const stripped = { ...headers };
            delete stripped['PRIVATE-TOKEN'];
            delete stripped['DEPLOY-TOKEN'];
            delete stripped['JOB-TOKEN'];
            return resolve(get(next, stripped, depth + 1));
          }
          let len = 0;
          res.on('data', (d) => (len += d.length));
          res.on('end', () => resolve({ status: res.statusCode, length: len, headers: res.headers }));
        }
      )
      .on('error', reject);
  });
}

/** Download a small registry metadata file, without forwarding credentials to storage. */
function getText(urlStr, token, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error('too many redirects'));
    const url = new URL(urlStr);
    const headers = depth === 0 ? authHeader(token) : {};
    https
      .get(
        { hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, headers },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return resolve(getText(new URL(res.headers.location, urlStr).toString(), '', depth + 1));
          }
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size <= 2 * 1024 * 1024) chunks.push(chunk);
          });
          res.on('end', () => {
            if (size > 2 * 1024 * 1024) return reject(new Error('metadata response is too large'));
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
          });
        }
      )
      .on('error', reject);
  });
}

/**
 * Stream a package file through SHA-512 using the same read-only credentials clients use.
 * A 200 response alone proves only that *something* is downloadable; release publication
 * needs to prove that the bytes reached through the client path are the bytes just built.
 */
function getSha512(urlStr, token, maxBytes, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 5) return reject(new Error('too many redirects'));
    const url = new URL(urlStr);
    const headers = depth === 0 ? authHeader(token) : {};
    https
      .get(
        { hostname: url.hostname, port: url.port || 443, path: url.pathname + url.search, headers },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            return resolve(getSha512(
              new URL(res.headers.location, urlStr).toString(), '', maxBytes, depth + 1
            ));
          }
          const hash = crypto.createHash('sha512');
          let size = 0;
          let failed = false;
          res.on('data', (chunk) => {
            if (failed) return;
            size += chunk.length;
            if (Number.isSafeInteger(maxBytes) && size > maxBytes) {
              failed = true;
              res.destroy();
              reject(new Error(`download exceeded the expected ${maxBytes} bytes`));
              return;
            }
            hash.update(chunk);
          });
          res.on('end', () => {
            if (failed) return;
            resolve({ status: res.statusCode, size, sha512: hash.digest('base64') });
          });
          res.on('error', (err) => { if (!failed) reject(err); });
        }
      )
      .on('error', reject);
  });
}

/** Is this artifact still on the server? Used to prove diff updates can still work. */
async function exists(urlStr, token) {
  const r = await get(urlStr, authHeader(token));
  return r.status === 200;
}

/**
 * Does the host answer a Range request with a real 206 partial response?
 *
 * This is worth a release-time check because the differential downloader does NOT
 * validate it at runtime: if the server answers 200 with the whole body, that body is
 * written as if it were the requested range, and the corruption only surfaces at the
 * final checksum - after downloading everything twice over.
 */
async function rangeWorks(urlStr, token) {
  const r = await get(urlStr, { ...authHeader(token), Range: 'bytes=0-1023' });
  return { ok: r.status === 206 && r.length <= 1024, status: r.status, length: r.length };
}

module.exports = {
  uploadAll, exists, rangeWorks, authHeader,
  putText: (...args) => withNetworkRetry('upload', () => putText(...args)),
  getText: (...args) => withNetworkRetry('download', () => getText(...args)),
  getSha512: (...args) => withNetworkRetry('download', () => getSha512(...args)),
  withNetworkRetry, tokenProblem, readTokenProblem,
};
