'use strict';

// One budget per IPC request, including its queue, retries and all Git subprocesses.
// Never race a running mutation: its gate stays held until process-tree termination
// and cleanup finish. Only a queued request may return early; it cannot start later.
const { AsyncLocalStorage } = require('async_hooks');
const storage = new AsyncLocalStorage();
const MAX_OPERATION_MS = 5 * 60 * 1000;
function timeoutError(scope) {
  const error = new Error(`${scope.command} exceeded its ${scope.limitMs} ms operation deadline`);
  error.code = 'OPERATION_TIMEOUT';
  error.timedOut = true;
  error.command = scope.command;
  error.timeoutMs = scope.limitMs;
  return error;
}
function check() {
  const scope = storage.getStore();
  if (scope && (scope.signal.aborted || Date.now() >= scope.deadlineAt)) throw timeoutError(scope);
}
function budget(requested = MAX_OPERATION_MS) {
  check();
  const scope = storage.getStore();
  const limit = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : MAX_OPERATION_MS;
  return Math.max(1, Math.min(limit, MAX_OPERATION_MS, scope ? scope.deadlineAt - Date.now() : MAX_OPERATION_MS));
}
function signal(prior) {
  check();
  const scope = storage.getStore();
  return scope ? (prior ? AbortSignal.any([prior, scope.signal]) : scope.signal) : prior;
}
async function run(command, work, limitMs = MAX_OPERATION_MS) {
  const started = Date.now();
  const controller = new AbortController();
  const scope = { command, limitMs: Math.min(MAX_OPERATION_MS, Math.max(1, limitMs)),
    signal: controller.signal, deadlineAt: started + Math.min(MAX_OPERATION_MS, Math.max(1, limitMs)) };
  const timer = setTimeout(() => controller.abort(), scope.limitMs);
  timer.unref?.();
  try {
    return await storage.run(scope, async () => {
      try { const value = await work(); check(); return value; }
      catch (error) { check(); throw error; }
    });
  } finally { clearTimeout(timer); }
}
function waitQueued(promise) {
  const scope = storage.getStore();
  if (!scope) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(timeoutError(scope));
    scope.signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => scope.signal.removeEventListener('abort', abort));
    if (scope.signal.aborted) abort();
  });
}
module.exports = { MAX_OPERATION_MS, run, check, budget, signal, waitQueued,
  deadlineAt: () => storage.getStore()?.deadlineAt || Date.now() + MAX_OPERATION_MS };
