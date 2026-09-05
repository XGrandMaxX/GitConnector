#!/usr/bin/env node
'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

const root = fs.mkdtempSync(path.join(__dirname, '..', 'build', 'avatar-test-'));
const originalLoad = Module._load;
const calls = [];
let active = 0, peak = 0, requests = 0;
let mime = 'image/png';
let gitCalls = 0;
let gitOk = true;

Module._load = function (request, parent, isMain) {
  if (parent?.filename.endsWith(path.sep + 'avatars.js')) {
    if (request === './bounded-http') return { transfer: async (url, options) => {
      active++; peak = Math.max(peak, active); requests++;
      calls.push({ origin: new URL(url).origin, options });
      await new Promise((resolve) => setTimeout(resolve, 1));
      active--;
      if (url.includes('/api/v4/avatar?')) {
        return { buffer: Buffer.from(JSON.stringify({ avatar_url: '/avatar.png' })) };
      }
      return { buffer: Buffer.alloc(64 * 1024, 1), type: mime };
    } };
    if (request === './git-service') return { runGit: async () => {
      gitCalls++;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { ok: gitOk, stdout: 'https://gitlab.internal:8443/team/repo.git\n' };
    } };
    if (request === './lock-service') return { LockService: { getConfig: async () => ({ remote: 'origin' }) } };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const freshModule = () => {
  delete require.cache[require.resolve('../src/main/avatars')];
  return require('../src/main/avatars');
};
let passed = 0;
function check(name, value) { assert.ok(value, name); passed++; }

(async () => {
  let avatars = freshModule();
  avatars.init(root);
  const emails = Array.from({ length: 100 }, (_, i) => `author${i}@test.invalid`);
  const got = await avatars.forEmails(emails, 48, 'gitlab.internal:8443');
  check('all requested avatars survive bounded persistent-cache eviction', Object.keys(got).length === 100);
  check('network fanout stays at six across metadata and image requests', peak <= 6 && peak > 1);
  check('metadata and image transfers have bounded sizes/deadlines', calls.every(({ options }) =>
    options.maxBytes <= 256 * 1024 && options.totalTimeoutMs <= 8000 && options.timeoutMs <= 4000));
  check('only configured self-host origin may use private addresses', calls.every(({ origin, options }) =>
    origin === 'https://gitlab.internal:8443' && options.allowPrivateOrigin === origin));
  await avatars.flush();
  const cache = JSON.parse(fs.readFileSync(path.join(root, 'avatar-cache.json'), 'utf8'));
  check('cache stays below four MB of image data', Object.values(cache).reduce((n, item) => n + item.uri.length, 0) <= 4 * 1024 * 1024);
  check('only hashes are persisted, never author emails', Object.keys(cache).every((key) => /^[0-9a-f]{64}$/.test(key)));
  const before = requests;
  await avatars.forEmails([emails[99]], 48, 'gitlab.internal:8443');
  check('cached recent avatar incurs no network request', requests === before);
  const shared = await Promise.all(Array.from({ length: 10 }, () => avatars.forEmails(['dedup@test.invalid'], 48, 'gitlab.internal:8443')));
  check('concurrent requests share one metadata/image pair', requests === before + 2 && shared.every((result) => !!result['dedup@test.invalid']));
  mime = 'image/svg+xml';
  const svg = await avatars.forEmails(['svg@test.invalid'], 48, 'gitlab.internal:8443');
  check('active SVG image payloads are rejected', Object.keys(svg).length === 0);
  mime = 'image/png';
  const invalidBefore = requests;
  const invalid = await avatars.forEmails(['x'.repeat(255) + '@host', 'no-at', 'bad\n@host'], 48, 'gitlab.internal:8443');
  check('invalid and oversized email inputs do not contact a provider', Object.keys(invalid).length === 0 && requests === invalidBefore);
  check('credential-bearing or path-injected origins are refused',
    Object.keys(await avatars.forEmails(['a@b'], 48, 'u:p@host')).length === 0 &&
    Object.keys(await avatars.forEmails(['a@b'], 48, 'host/path')).length === 0);
  check('HTTPS self-hosted port preserved; SSH transport port omitted',
    avatars.remoteHost('https://gitlab.internal:8443/team/repo') === 'gitlab.internal:8443' &&
    avatars.remoteHost('ssh://git@gitlab.internal:2222/team/repo') === 'gitlab.internal');
  const repoAvatar = await avatars.forRepository(root, ['repo@test.invalid']);
  check('repository endpoint resolution uses asynchronous Git', gitCalls === 1 && !!repoAvatar['repo@test.invalid']);
  gitOk = false;
  check('failed Git endpoint read does not invent a provider', Object.keys(await avatars.forRepository(root, ['repo@test.invalid'])).length === 0);
  await avatars.flush();

  // A prior version could leave 133 MB of cache. Do not synchronously parse/read it.
  const oversized = path.join(root, 'oversized'); fs.mkdirSync(oversized);
  const fd = fs.openSync(path.join(oversized, 'avatar-cache.json'), 'w'); fs.ftruncateSync(fd, 6 * 1024 * 1024); fs.closeSync(fd);
  avatars = freshModule(); avatars.init(oversized);
  check('oversized legacy cache is skipped and fresh lookup still works', !!(await avatars.forEmails(['fresh@test.invalid'], 48, 'gitlab.example'))['fresh@test.invalid']);
  await avatars.flush();

  const poisoned = path.join(root, 'poisoned'); fs.mkdirSync(poisoned);
  const key = crypto.createHash('sha256').update('https://gitlab.example\0poison@test.invalid').digest('hex');
  fs.writeFileSync(path.join(poisoned, 'avatar-cache.json'), JSON.stringify({
    [key]: { uri: 'data:image/svg+xml;base64,PHN2Zz4=', at: Date.now() },
  }));
  avatars = freshModule(); avatars.init(poisoned);
  check('cache reload rejects non-raster image payloads', (await avatars.forEmails(['poison@test.invalid'], 48, 'gitlab.example'))['poison@test.invalid']?.startsWith('data:image/png;'));
  await avatars.flush();
  avatars = freshModule(); avatars.init(poisoned);
  const reloadRequests = requests;
  check('verified regular cache reload avoids network',
    !!(await avatars.forEmails(['poison@test.invalid'], 48, 'gitlab.example'))['poison@test.invalid'] && requests === reloadRequests);

  const guarded = path.join(root, 'guarded'); fs.mkdirSync(guarded);
  const guardedFile = path.join(guarded, 'avatar-cache.json'); fs.writeFileSync(guardedFile, '{}');
  const realLstat = fs.promises.lstat;
  const realOpen = fs.promises.open;
  let opens = 0, closes = 0;
  try {
    fs.promises.lstat = async (file, ...args) => file === guardedFile ?
      { isFile: () => false, isSymbolicLink: () => false, size: 0 } : realLstat(file, ...args);
    fs.promises.open = async (...args) => { opens++; return realOpen(...args); };
    avatars = freshModule(); avatars.init(guarded);
    const got = await avatars.forEmails(['fifo@test.invalid'], 48, 'gitlab.example');
    check('FIFO/device cache is rejected before any open and lookup still resolves', opens === 0 && !!got['fifo@test.invalid']);
    fs.promises.lstat = realLstat;
    await avatars.flush();
    fs.promises.open = async (file, ...args) => {
      if (file !== guardedFile) return realOpen(file, ...args);
      opens++;
      return { stat: async () => ({ isFile: () => false }), close: async () => { closes++; },
        read: async () => { throw new Error('must not read a replaced non-regular descriptor'); } };
    };
    avatars = freshModule(); avatars.init(guarded);
    const raced = await avatars.forEmails(['race@test.invalid'], 48, 'gitlab.example');
    check('regular-to-device replacement closes the descriptor without reading', opens === 1 && closes === 1 && !!raced['race@test.invalid']);
  } finally { fs.promises.lstat = realLstat; fs.promises.open = realOpen; }
  await avatars.flush();
  console.log(`AVATARS OK: ${passed} checks; peak concurrency ${peak}; cached bytes ${Object.values(cache).reduce((n, item) => n + item.uri.length, 0)}`);
})().catch((error) => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  Module._load = originalLoad;
  fs.rmSync(root, { recursive: true, force: true });
});
