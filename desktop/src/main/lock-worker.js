'use strict';

/**
 * lock-worker - runs the coordination engine (lock-core) on a worker thread so its
 * synchronous / network git calls never block the Electron main (UI) thread.
 */

const { parentPort } = require('worker_threads');
const { core } = require('./lock-core');

parentPort.on('message', (msg) => {
  const { id, op, args } = msg;
  try {
    const fn = core[op];
    if (typeof fn !== 'function') throw new Error(`unknown op: ${op}`);
    const data = fn(...args);
    parentPort.postMessage({ id, ok: true, data });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
  }
});
