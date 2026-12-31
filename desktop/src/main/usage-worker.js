'use strict';

/**
 * Usage log parsing is deliberately kept off Electron's main thread.
 *
 * Both readers use synchronous filesystem calls because they walk append-only JSONL logs and
 * keep incremental offsets in module state. A persistent worker preserves that state without
 * making window input and painting wait for a large first scan.
 */

const { parentPort } = require('worker_threads');
const { usageAll, CONNECTORS } = require('./connectors');

if (!parentPort) throw new Error('usage-worker must run in a worker thread');

// Warm only the Claude byte offsets. No extra agent checks, IPC payloads or Codex
// directory scans between slices. Switching projects cancels the old job.
let warmup;
function continueClaude(repo, opts, until) {
  if (Date.now() >= until) return;
  warmup = setTimeout(() => {
    try {
      const result = CONNECTORS.find(c => c.id === 'claude').read(repo,opts);
      if (result?.partial) continueClaude(repo,opts,until);
    } catch { /* A foreground refresh can retry. */ }
  }, 40);
  warmup.unref();
}
parentPort.on('message', (message) => {
  clearTimeout(warmup);
  const id = message && message.id;
  try {
    const value = usageAll(message.repo, message.opts || {});
    parentPort.postMessage({ id, ok: true, value });
    if (value.connectors.some(c => c.id === 'claude' && c.partial)) {
      continueClaude(message.repo,message.opts || {},Date.now()+5000);
    }
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
});
