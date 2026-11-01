'use strict';

/**
 * lock-worker - runs the coordination engine (lock-core) on a worker thread so its
 * synchronous / network git calls never block the Electron main (UI) thread.
 */

const { parentPort, workerData } = require('worker_threads');
const eng = require('./engine');
require('./coordination-git-runtime').initialize(eng.util);
const { localReadFailure } = require('./coordination-read-error');

// The read lane is a strict local-only safety boundary.  Its engine is synchronous, so
// cap every git.exe and also the aggregate time spent in git for one request.  The latter
// expires before LockService's 30-second watchdog, allowing this worker to report an
// ordinary operation error instead of being killed with all queued reads behind it.
// A timed-out immutable ls-tree may retry once, but both attempts share that same
// request deadline. No network command or write is replayed by this policy.
const isReadLane = !!workerData && workerData.lane === 'read';
if (isReadLane) {
  eng.util.configureGitExecution({ defaultTimeoutMs: 5000, treeReadRetryTimeoutMs: 10000, throwOnTimeout: true });
}
const { core } = require('./lock-core');

const READ_LANE_OPS = new Set([
  'isInitialized', 'lockMap', 'editGuard', 'summary', 'unpublishedPaths', 'conflictForecast', 'rulesGet',
  'getConfig', 'invalidateContext', 'release', 'enqueue', 'dequeue', 'handoff',
  'incoming', 'undoReceive', 'setConfig', 'setProfile',
]);
const LOCAL_WRITE_OPTIONS_INDEX = {
  release: 2,
  enqueue: 3,
  dequeue: 2,
  handoff: 4,
  undoReceive: 2,
};

function localReadArgs(op, args) {
  if (!Object.prototype.hasOwnProperty.call(LOCAL_WRITE_OPTIONS_INDEX, op)) return args;
  const index = LOCAL_WRITE_OPTIONS_INDEX[op];
  const out = args.slice();
  const prior = out[index] && typeof out[index] === 'object' ? out[index] : {};
  // Defence in depth: even a malformed caller cannot turn a read-worker operation into
  // a fetch/push.  Publication is always scheduled separately on the network worker.
  out[index] = { ...prior, push: false };
  return out;
}

parentPort.on('message', (msg) => {
  const { id, op, args } = msg;
  try {
    // Recheck at dispatch: an older queued request must not start after switching off.
    if (eng.coordinationMode.isOffline()) {
      parentPort.postMessage({ id, ok: true, data: require('./coordination-offline').result(op, args) });
      return;
    }
    if (isReadLane && !READ_LANE_OPS.has(op)) {
      throw new Error(`operation ${op} is not allowed on the local read lane`);
    }
    const fn = core[op];
    if (typeof fn !== 'function') throw new Error(`unknown op: ${op}`);
    const callArgs = isReadLane ? localReadArgs(op, args) : args;
    const remaining = Number.isFinite(msg.deadlineAt) ? msg.deadlineAt - Date.now() : 300000;
    if (remaining <= 0) throw new Error(`${op} operation deadline expired before dispatch`);
    const data = eng.util.withGitDeadline(Math.min(isReadLane ? 20000 : 110000, remaining), () => fn(...callArgs));
    parentPort.postMessage({ id, ok: true, data });
  } catch (err) {
    const failure = localReadFailure(err, isReadLane);
    parentPort.postMessage({ id, ok: false, ...(failure || { error: err && err.message ? err.message : String(err) }) });
  }
});
