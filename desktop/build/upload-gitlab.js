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
const { URL } = require('url');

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
          'PRIVATE-TOKEN': token,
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
    const res = await put(base + encodeURIComponent(name), file, token);
    if (res.status !== 200 && res.status !== 201) {
      process.stdout.write('FAILED\n');
      const hint =
        res.status === 403
          ? '\n  403 usually means duplicate uploads are DISABLED for generic packages.\n' +
            '  Enable: dist project > Settings > Packages and registries > Generic packages > Allow duplicates.'
          : res.status === 401
          ? '\n  401: the token is wrong, expired, or lacks api scope on the dist project.'
          : '';
      throw new Error(`upload of ${name} failed: HTTP ${res.status} ${res.body.slice(0, 200)}${hint}`);
    }
    process.stdout.write(`ok (${res.status})\n`);
  }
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
            // Do NOT forward the private token to the redirect target host.
            const next = new URL(res.headers.location, urlStr).toString();
            const stripped = { ...headers };
            delete stripped['PRIVATE-TOKEN'];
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

/** Is this artifact still on the server? Used to prove diff updates can still work. */
async function exists(urlStr, token) {
  const r = await get(urlStr, { 'PRIVATE-TOKEN': token });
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
  const r = await get(urlStr, { 'PRIVATE-TOKEN': token, Range: 'bytes=0-1023' });
  return { ok: r.status === 206 && r.length <= 1024, status: r.status, length: r.length };
}

module.exports = { uploadAll, exists, rangeWorks };
