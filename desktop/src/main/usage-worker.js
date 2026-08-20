'use strict';

/**
 * Usage log parsing is deliberately kept off Electron's main thread.
 *
 * Both readers use synchronous filesystem calls because they walk append-only JSONL logs and
 * keep incremental offsets in module state. A persistent worker preserves that state without
 * making window input and painting wait for a large first scan.
 */

const { parentPort } = require('worker_threads');
const { usageAll } = require('./connectors');

if (!parentPort) throw new Error('usage-worker must run in a worker thread');

parentPort.on('message', (message) => {
  const id = message && message.id;
  try {
    const value = usageAll(message.repo, message.opts || {});
    parentPort.postMessage({ id, ok: true, value });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
});
