'use strict';

// One budget per IPC request, including its queue, retries and all Git subprocesses.
// Never race a running mutation: its gate stays held until process-tree termination
// and cleanup finish. Only a queued request may return early; it cannot start later.
const { AsyncLocalStorage } = require('async_hooks');
const storage = new AsyncLocalStorage();
const DEFAULT_OPERATION_MS = 5 * 60 * 1000;
const MAX_OPERATION_MS = 15 * 60 * 1000;
function limitFor(command) {
  return ['git:push', 'git:prepareLargePush'].includes(command) ? MAX_OPERATION_MS : DEFAULT_OPERATION_MS;
}
function timeoutError(scope) {
  const error = new Error(`${scope.command} exceeded its ${scope.limitMs} ms operation deadline`);
  error.code = 'OPERATION_TIMEOUT';
  error.timedOut = true;
  error.command = scope.command;
  error.timeoutMs = scope.limitMs;
  return error;
}
function stoppedError(scope) {
  const error = new Error(`${scope.command}: stopped before the next Git step; completed steps were kept`);
  error.code = 'OPERATION_STOPPED';
  error.command = scope.command;
  error.stopped = true;
  return error;
}
function checkTimeout(scope = storage.getStore()) {
  if (scope && (scope.signal.aborted || Date.now() >= scope.deadlineAt)) throw timeoutError(scope);
}
function check() {
  const scope = storage.getStore();
  checkTimeout(scope);
  if (scope?.stop.requested && !scope.deferStop) throw stoppedError(scope);
}
function checkQueued() {
  checkTimeout();
  const scope = storage.getStore();
  if (scope?.stop.requested) throw stoppedError(scope);
}
function budget(requested = DEFAULT_OPERATION_MS) {
  check();
  const scope = storage.getStore();
  const limit = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : DEFAULT_OPERATION_MS;
  return Math.max(1, Math.min(limit, MAX_OPERATION_MS, scope ? scope.deadlineAt - Date.now() : MAX_OPERATION_MS));
}
function signal(prior) {
  check();
  const scope = storage.getStore();
  return scope ? (prior ? AbortSignal.any([prior, scope.signal]) : scope.signal) : prior;
}
async function run(command, work, limitMs = limitFor(command), options = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const scope = { command, limitMs: Math.min(MAX_OPERATION_MS, Math.max(1, limitMs)),
    signal: controller.signal, deadlineAt: started + Math.min(MAX_OPERATION_MS, Math.max(1, limitMs)),
    stop: {requested: false, controller: new AbortController()}, step: options.onStep };
  options.onControl?.({requestStop() {
    scope.stop.requested = true;
    scope.stop.controller.abort(); // wakes ONLY a queued waiter, never a running write
  }});
  const timer = setTimeout(() => controller.abort(), scope.limitMs);
  timer.unref?.();
  try {
    return await storage.run(scope, async () => {
      // A command may finish successfully while Stop is being clicked. Never report a
      // completed commit/push as cancelled and invite the user to duplicate it.
      try { check(); const value = await work(); checkTimeout(); return value; }
      catch (error) { checkTimeout(); throw error; }
    });
  } finally { clearTimeout(timer); }
}
function waitQueued(promise) {
  const scope = storage.getStore();
  if (!scope) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(scope.signal.aborted ? timeoutError(scope) : stoppedError(scope));
    scope.signal.addEventListener('abort', abort, { once: true });
    scope.stop.controller.signal.addEventListener('abort', abort, {once: true});
    promise.then(resolve, reject).finally(() => {
      scope.signal.removeEventListener('abort', abort);
      scope.stop.controller.signal.removeEventListener('abort', abort);
    });
    if (scope.signal.aborted || scope.stop.requested) abort();
  });
}
// Pull's stash/merge/reapply sequence must finish together. Cancellation is not a
// hard kill and never performs reset/checkout to pretend a rollback was harmless.
function finishSafely(work) {
  check();
  const scope = storage.getStore();
  return scope ? storage.run({...scope, deferStop: true}, work) : work();
}
// A short local ref/index adoption must be allowed to settle or roll back after a
// deadline, while its mutation gate remains held. Never use this for network work.
// Timeout is still reported by the outer scope after recovery has actually finished.
function settleLocalChange(work) {
  const scope=storage.getStore();
  if(!scope)return work();
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),30000);timer.unref?.();
  return storage.run({...scope,signal:controller.signal,deadlineAt:Date.now()+30000,
    deferStop:true},work).finally(()=>clearTimeout(timer));
}
// Background work scheduled from inside a request must not inherit its deadline,
// cancellation or diagnostics: timers created inside storage.exit carry no scope.
function outside(work) { return storage.exit(work); }
function active() { return !!storage.getStore(); }
function processStep(command, state, detail = {}) {
  try { storage.getStore()?.step?.({command, state, ...detail}); } catch { /* diagnostics cannot fail Git */ }
}
module.exports = { DEFAULT_OPERATION_MS, MAX_OPERATION_MS, limitFor, run, check, checkQueued, budget, signal, waitQueued, finishSafely, settleLocalChange, processStep, outside, active,
  deadlineAt: () => storage.getStore()?.deadlineAt || Date.now() + DEFAULT_OPERATION_MS };
