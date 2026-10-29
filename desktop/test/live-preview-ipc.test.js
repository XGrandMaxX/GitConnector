'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { registerIpc } = require('../src/main/ipc');
const { LockService } = require('../src/main/lock-service');
const preview = require('../src/main/live-preview');
const coordination = require('../src/main/engine').coordinationMode;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-preview-ipc-'));
const original = { getConfig: LockService.getConfig, read: preview.read, offline: coordination.isOffline };

(async () => {
  const handlers = new Map(), pending = [];
  let offline = false;
  coordination.isOffline = () => offline;
  LockService.getConfig = async () => ({ remote: 'upstream' });
  preview.read = (repo, owner, file, options) => new Promise(resolve => {
    pending.push({ repo, owner, file, options, resolve });
    options.signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled' }), { once: true });
  });
  const repoManager = { repos: [{ path: root }] };
  registerIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    repoManager, isTrustedSender: event => event.trusted === true,
  });
  const sender = new EventEmitter(), other = new EventEmitter();
  const event = { trusted: true, sender }, payload = { repo: root, owner: 'peer', file: 'Example.cs', requestId: 'one' };
  const read = (evt = event, data = payload) => handlers.get('git:wipRead')(evt, data);
  const close = (evt = event, data = { requestId: payload.requestId }) => handlers.get('preview:close')(evt, data);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  assert.equal((await read({ trusted: false, sender })).ok, false);
  assert.equal((await read(event, { ...payload, repo: os.tmpdir() })).ok, false);
  assert.equal((await read(event, { ...payload, requestId: 'invalid/token' })).data.reason, 'invalid-request');
  assert.equal(pending.length, 0);
  const first = read(event, { ...payload, remote: 'untrusted-remote' }); await settle();
  assert.equal(pending[0].options.remote, 'upstream', 'use configured remote, never a renderer-selected destination');
  assert.equal(pending[0].options.mode, 'diff');
  await close({ trusted: true, sender: other });
  assert.equal(pending[0].options.signal.aborted, false, 'another renderer cannot cancel this read');
  await close(event, { ...payload, requestId: 'wrong' });
  assert.equal(pending[0].options.signal.aborted, false, 'stale request ID cannot cancel a new read');
  repoManager.repos = [];
  await close(); assert.equal((await first).data.reason, 'cancelled', 'close remains possible after removing the repository tab');
  repoManager.repos = [{ path: root }];
  assert.equal(sender.listenerCount('destroyed'), 0);

  const second = read(event, { ...payload, requestId: 'two' }); await settle();
  const third = read(event, { ...payload, requestId: 'three', mode: 'full', allowed: 'large' }); await settle();
  assert.equal((await second).data.reason, 'cancelled', 'only one owned read per renderer');
  assert.equal(pending[2].options.mode, 'full');
  sender.emit('destroyed'); assert.equal((await third).data.reason, 'cancelled');
  assert.equal(sender.listenerCount('destroyed'), 0, 'destroy listeners do not accumulate');
  offline = true;
  assert.equal((await read()).data.reason, 'offline');
  assert.equal(pending.length, 3, 'offline never reaches content transport');
  console.log('LIVE PREVIEW IPC: trusted repository, configured remote, cancellation ownership, lifecycle and offline checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  LockService.getConfig = original.getConfig; preview.read = original.read; coordination.isOffline = original.offline;
  fs.rmSync(root, { recursive: true, force: true });
});
