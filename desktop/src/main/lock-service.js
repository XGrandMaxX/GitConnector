'use strict';

/**
 * LockService - ASYNC proxy to the coordination engine running in a worker thread.
 * Every method returns a Promise and never blocks the main/UI thread, even when the
 * engine does a network fetch/push. Calls are serialised by an id map.
 */

const path = require('path');
const { Worker } = require('worker_threads');

let worker = null;
let seq = 0;
const pending = new Map();

function ensureWorker() {
  if (worker) return;
  worker = new Worker(path.join(__dirname, 'lock-worker.js'));
  worker.on('message', (m) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.data);
    else p.reject(new Error(m.error));
  });
  worker.on('error', (err) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null; // will be recreated on next call
  });
  worker.on('exit', () => {
    worker = null;
  });
}

function call(op, ...args) {
  ensureWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, args });
  });
}

const LockService = {
  isInitialized: (repo) => call('isInitialized', repo),
  init: (repo, opts) => call('init', repo, opts),
  lockMap: (repo) => call('lockMap', repo),
  summary: (repo) => call('summary', repo),
  claim: (repo, files, note) => call('claim', repo, files, note),
  autoClaimChanges: (repo, changedPaths) => call('autoClaimChanges', repo, changedPaths),
  release: (repo, files) => call('release', repo, files),
  enqueue: (repo, files, note) => call('enqueue', repo, files, note),
  dequeue: (repo, files) => call('dequeue', repo, files),
  handoff: (repo, files, toOwner, note) => call('handoff', repo, files, toOwner, note),
  forceRelease: (repo, files) => call('forceRelease', repo, files),
  forceReleaseOwner: (repo, owner) => call('forceReleaseOwner', repo, owner),
  renameOwner: (repo, newOwner) => call('renameOwner', repo, newOwner),
  sync: (repo, timeout) => call('sync', repo, timeout),
  rulesGet: (repo) => call('rulesGet', repo),
  rulesSet: (repo, text) => call('rulesSet', repo, text),
  getConfig: (repo) => call('getConfig', repo),
  setConfig: (repo, key, value) => call('setConfig', repo, key, value),
};

module.exports = { LockService };
