'use strict';

/**
 * LockService - ASYNC proxy to the coordination engine running in worker threads.
 *
 * Independent workers keep reads and small verification requests responsive:
 *
 *   'read' - local-only operations (lockMap, summary, config). Never touches the
 *            network, so it always answers in milliseconds.
 *   'net'  - anything that may fetch or push (sync, claim, release, queue, hand-off).
 *   'proof' - only a bounded registry verification for a waiting local agent.
 *
 * With a single worker, a background sync could hold it for the full fetch+push
 * timeout, and every UI read queued behind it. That is what made staging feel
 * instant sometimes and take ten seconds other times: the wait had nothing to do
 * with staging, it was whatever the poller happened to be doing at that moment.
 *
 * The engine's own writes are compare-and-swap on the registry ref and the snapshot
 * cache invalidates from the ref file's mtime, so two workers on the same repo cannot
 * lose each other's updates - a read may briefly predate a write in flight, which the
 * UI already tolerates (it renders optimistically and reconciles on the next poll).
 */

const path = require('path');
const { Worker } = require('worker_threads');
const repoAccess = require('./repo-access');
const operationDeadline = require('./operation-deadline');
const { CODE: LOCAL_READ_TIMEOUT, localReadFailure } = require('./coordination-read-error');

const LANES = { read: null, net: null, proof: null };
const stopReasons = new WeakMap();
const pending = new Map();
const syncRequests = new Map();
let mutationGeneration = 0;
let seq = 0;
let authenticationProvider = null;
let authenticationRevision = 0;
const READ_TIMEOUT_MS = 30000;
const NET_TIMEOUT_MS = 120000;
const PROOF_TIMEOUT_MS = 10000;

function finishPending(id, fn) {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  if (p.timer) clearTimeout(p.timer);
  fn(p);
  return true;
}

function rejectLane(lane, err, worker = null) {
  for (const [id, p] of [...pending]) {
    if (p.lane !== lane || (worker && p.worker !== worker)) continue;
    finishPending(id, (request) => request.reject(err));
  }
}

function ensureWorker(lane) {
  if (LANES[lane]) return LANES[lane];
  const w = new Worker(path.join(__dirname, 'lock-worker.js'), { workerData: { lane } });
  w.on('message', (m) => {
    finishPending(m.id, (p) => {
      if (m.ok) p.resolve(m.data);
      else {
        const failure = localReadFailure(m);
        const error = new Error(failure?.error || m.error);
        if (failure) Object.assign(error, failure, { code: failure.errorCode });
        p.reject(error);
      }
    });
  });
  w.on('error', (err) => {
    // Reject only the calls that belong to THIS lane; the other lane is unaffected.
    rejectLane(lane, stopReasons.get(w) || err, w);
    if (LANES[lane] === w) LANES[lane] = null; // recreated on the next call
  });
  w.on('exit', (code) => {
    // A clean worker exit is still a failure for requests it had accepted. Previously those
    // Promises stayed in `pending` forever, retaining IPC closures and leaving UI actions
    // permanently busy until the whole app restarted.
    rejectLane(lane, stopReasons.get(w) || new Error(`lock worker stopped${code ? ` (${code})` : ''}`), w);
    if (LANES[lane] === w) LANES[lane] = null;
  });
  // A worker is a servant, never a reason for the app to be alive: unref'd, it still takes
  // messages and answers them, but it no longer holds the process open on its own. The app
  // stays running because a window and a tray icon say so, which is the truth.
  try { w.unref(); } catch { /* older runtimes: the quit deadline covers it */ }
  LANES[lane] = w;
  return w;
}

function call(lane, op, ...args) {
  try { operationDeadline.check(); } catch (error) { return Promise.reject(error); }
  if (require('./engine').coordinationMode.isOffline()) {
    try { return Promise.resolve(require('./coordination-offline').result(op, args)); }
    catch (error) { return Promise.reject(error); }
  }
  // A later Sync must still publish a write requested since the running pass
  // started. Ordinary UI reads do not invalidate an otherwise shareable pass.
  if ((lane === 'net' && !['sync', 'verifyRegistry', 'compact'].includes(op)) ||
      ['release', 'enqueue', 'dequeue', 'handoff', 'undoReceive', 'setConfig', 'setProfile'].includes(op)) {
    mutationGeneration++;
  }
  // Something the user asked for should not wait behind a background repack of the same disk.
  // The recurring sync and its helpers must not interrupt one: the lock list is a few small
  // files now, while a repack that is stopped every minute never finishes and only loads the disk.
  if (lane === 'net' && !['sync', 'compact', 'pushNow', 'autoClaimChanges'].includes(op) && typeof args[0] === 'string' && args[0]) {
    try { require('./git-service').yieldMaintenance(args[0]); } catch { /* best effort */ }
  }
  const w = ensureWorker(lane);
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timeoutMs = lane === 'net' ? NET_TIMEOUT_MS : lane === 'proof' ? PROOF_TIMEOUT_MS : READ_TIMEOUT_MS;
    // Waiting in this lane consumes the same worker budget as execution. Leave
    // the existing watchdog margin for reporting/termination instead of giving
    // an old queued request a fresh 110/20 seconds immediately before its timer.
    const deadlineAt = Math.min(operationDeadline.deadlineAt(), Date.now() +
      (lane === 'net' ? 110000 : lane === 'proof' ? 8000 : 20000));
    const timer = setTimeout(() => {
      const failure = lane === 'read' ? localReadFailure({ code: LOCAL_READ_TIMEOUT, timeoutMs }) : null;
      const error = new Error(failure?.error || `${op} timed out after ${timeoutMs} ms`);
      if (failure) Object.assign(error, failure, { code: failure.errorCode });
      if (!finishPending(id, (p) => p.reject(error))) return;
      // A worker that stopped answering must not receive more work. Termination is best
      // effort; the app-wide quit deadline still handles a synchronous native call.
      if (LANES[lane] === w) LANES[lane] = null;
      stopReasons.set(w, error);
      try { w.terminate(); } catch { /* already stopped */ }
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    const request = { resolve, reject, lane, worker: w, timer, dispatched: false };
    pending.set(id, request);
    const dispatch = () => {
      if (pending.get(id) !== request) return;
      const send = authentication => {
        if (pending.get(id) !== request) return;
        if (require('./engine').coordinationMode.isOffline()) {
          finishPending(id, p => p.resolve(require('./coordination-offline').result(op, args)));
          return;
        }
        if (Date.now() >= deadlineAt) {
          finishPending(id, p => p.reject(new Error('GIT_AUTH_DEADLINE_EXPIRED')));
          return;
        }
        request.dispatched = true;
        try {
          w.postMessage({ id, op, args, deadlineAt, ...(authentication ? { authentication } : {}) });
        } catch (err) {
          finishPending(id, (p) => p.reject(err));
          if (LANES[lane] === w) LANES[lane] = null;
          try { w.terminate(); } catch { /* already stopped */ }
        }
      };
      if (!['net', 'proof'].includes(lane) || !authenticationProvider) { send(null); return; }
      const provider = authenticationProvider, revision = authenticationRevision;
      // Main-process only: never renderer arguments, never the local read lane.
      // Credential preparation consumes the original enqueue-based deadline.
      Promise.resolve().then(() => provider(args[0], { deadlineAt })).then(authentication => {
        if (revision !== authenticationRevision) {
          finishPending(id, p => p.reject(new Error('GIT_AUTH_CHANGED'))); return;
        }
        send(authentication);
      }).catch(() => finishPending(id, p => p.reject(new Error('GIT_AUTH_UNAVAILABLE'))));
    };
    // Collapse a burst before dispatch. Once sent, a fresh Sync must run again:
    // an external AI hook can have saved claims without using this service.
    if (op === 'sync') Promise.resolve().then(dispatch);
    else dispatch();
  });
}

const read = (op, ...args) => call('read', op, ...args);
const net = (op, ...args) => call('net', op, ...args);
const proof = (op, ...args) => call('proof', op, ...args);

function configureAuthentication(provider) {
  if (provider !== null && typeof provider !== 'function') throw new Error('Invalid coordination authentication provider.');
  authenticationProvider = provider;
  authenticationRevision++;
}

function sync(repo, timeout, opts = {}) {
  const idle = opts.idle === true;
  try { operationDeadline.check(); } catch (error) { return Promise.reject(error); }
  const key = typeof repo === 'string' ? path.resolve(repo) : repo;
  const normalized = process.platform === 'win32' && typeof key === 'string' ? key.toLowerCase() : key;
  const deadlineAt = Math.min(operationDeadline.deadlineAt(), Date.now() + 110000);
  const prior = syncRequests.get(normalized);
  if (!require('./engine').coordinationMode.isOffline() && prior &&
      prior.job && pending.get(prior.id) === prior.job && !prior.job.dispatched && (idle || !prior.idle) &&
      prior.generation === mutationGeneration && prior.deadlineAt <= deadlineAt) {
    // Share work, never extend its original deadline or enqueue a second full
    // fetch/merge/push behind it. Each caller retains its own IPC deadline.
    return prior.promise.then(result => { operationDeadline.check(); return result; });
  }
  const previousSeq = seq;
  const promise = netThenInvalidate('sync', repo, timeout, { idle }).then(result => {
    repoAccess.note(repo, result);
    return result;
  });
  const request = { promise, idle, generation: mutationGeneration, deadlineAt,
    id: seq, job: seq > previousSeq ? pending.get(seq) : null };
  syncRequests.set(normalized, request);
  const clear = () => { if (syncRequests.get(normalized) === request) syncRequests.delete(normalized); };
  promise.then(clear, clear);
  promise.then(() => tidyLater(normalized, repo), () => {});
  return promise;
}

const TIDY_EVERY_MS = 30 * 60000, TIDY_DELAY_MS = 20000;
const tidied = new Map();
/** Fold the small lock-list folder now and then, after a sync has finished and been shown. */
function tidyLater(key, repo) {
  if (Date.now() - (tidied.get(key) || 0) < TIDY_EVERY_MS) return;
  tidied.set(key, Date.now());
  setTimeout(() => { LockService.compact(repo).catch(() => {}); }, TIDY_DELAY_MS).unref();
}

/** A net worker can move the registry ref, but the read worker owns a separate cfg cache. */
async function netThenInvalidate(op, repo, ...args) {
  try {
    return await net(op, repo, ...args);
  } finally {
    // Cache refresh is bookkeeping, not a reason to report a successful remote write as
    // failed. If the read worker died, its replacement starts with an empty cache anyway.
    await read('invalidateContext', repo).catch(() => {});
  }
}

/**
 * Interactive write: do the LOCAL registry write on the read lane (fast, no network)
 * and publish it on the net lane afterwards without making the caller wait.
 *
 * Clicking Lock / Unlock / Wait for it should feel instant. It still reaches teammates
 * immediately - the push just is not on the path between the click and the UI update.
 * If the push fails, the next poll retries it; nothing is lost, because the write is
 * already committed to the local registry.
 */
function localThenPush(op, repo, ...args) {
  const p = call('read', op, repo, ...args, { push: false });
  // A rejected/no-op local mutation must not start a network worker.  Apart from being
  // needless, that used to turn a harmless "not initialised" result into a fetch/push.
  p.then((result) => {
    if (!result || result.ok !== false) net('pushNow', repo).catch(() => {});
  }).catch(() => {});
  return p;
}

const LockService = {
  // --- local reads: must never wait on the network ---
  isInitialized: (repo) => read('isInitialized', repo),
  lockMap: (repo) => read('lockMap', repo),
  editGuard: (repo, file, range) => read('editGuard', repo, file, range),
  summary: (repo) => read('summary', repo),
  unpublishedPaths: (repo) => read('unpublishedPaths', repo),
  conflictForecast: (repo, options) => read('conflictForecast', repo, options),
  rulesGet: (repo) => read('rulesGet', repo),
  teamHints: repo => read('teamHints', repo),
  shareHint: (repo, id) => net('shareHint', repo, id),
  getConfig: (repo) => read('getConfig', repo),
  invalidateContext: (repo) => read('invalidateContext', repo),

  // --- interactive writes ---
  // Claim is an acquisition: it must fetch before deciding and verify the final remote
  // owner, so it belongs on the network lane. The options argument also carries Full/Lite.
  claim: (repo, files, note, opts) => net('claim', repo, files, note, opts),
  release: (repo, files) => localThenPush('release', repo, files),
  enqueue: (repo, files, note) => localThenPush('enqueue', repo, files, note),
  dequeue: (repo, files) => localThenPush('dequeue', repo, files),
  handoff: (repo, files, toOwner, note) => localThenPush('handoff', repo, files, toOwner, note),
  incoming: (repo) => read('incoming', repo),
  // Undo is a machine-local restore plus a local claim tombstone; publish the latter in
  // the background, like Unlock, so the button never waits on the remote.
  undoReceive: (repo, token, opts = {}) => {
    const p = read('undoReceive', repo, token, { ...opts, push: false });
    p.then((result) => {
      if (!result || result.ok !== false) net('pushNow', repo).catch(() => {});
    }).catch(() => {});
    return p;
  },

  // --- may fetch/push ---
  init: (repo, opts) => net('init', repo, opts),
  autoClaimChanges: (repo, changedPaths) => net('autoClaimChanges', repo, changedPaths),
  pushNow: (repo) => net('pushNow', repo),
  compact: (repo) => net('compact', repo),
  forceRelease: (repo, files, opts) => net('forceRelease', repo, files, opts),
  forceReleaseOwner: (repo, owner) => net('forceReleaseOwner', repo, owner),
  participantSnapshot: (repo, owner, emptyOnly) => net('participantSnapshot', repo, owner, emptyOnly),
  retireParticipant: (repo, plan, emptyOnly) => netThenInvalidate('retireParticipant', repo, plan, emptyOnly),
  renameOwner: (repo, newOwner) => net('renameOwner', repo, newOwner),
  // Every route to Sync (poller and button alike) updates the main-process access verdict.
  // An ordinary network outage returns "unknown" and deliberately leaves the last proven
  // state alone; only an explicit denial or a successful remote operation changes it.
  sync,
  // Ref-based snapshots detect registry movement independently; a proof must not
  // queue behind a local summary solely to invalidate its cache.
  verifyRegistry: (repo, timeout) => proof('verifyRegistry', repo, timeout),
  rulesSet: (repo, text) => net('rulesSet', repo, text),
  // A machine-local file write: it must not queue behind an in-flight fetch or push,
  // which is what made saving Settings sit there for seconds at a time.
  setConfig: (repo, key, value) => read('setConfig', repo, key, value),
  setProfile: (repo, profile) => read('setProfile', repo, profile).then(r => {
    if (r?.changed) net('invalidateContext', repo).catch(() => {});
    return r;
  }),
  // The one setting that belongs to the team: it publishes and pushes.
  setIntegrationBranch: (repo, value) => netThenInvalidate('setIntegrationBranch', repo, value),
  // Announcing / withdrawing a remote move publishes and pushes, like the integration branch.
  announceRemoteMove: (repo, url) => netThenInvalidate('announceRemoteMove', repo, url),
  clearRemoteMove: (repo) => netThenInvalidate('clearRemoteMove', repo),
  handoffSend: (repo, files, toOwner, note) => net('handoffSend', repo, files, toOwner, note),
  // Both fetch the dedicated transfer ref, so neither belongs on the local read lane.
  handoffPreview: (repo, path, blob) => net('handoffPreview', repo, path, blob),
  receive: (repo, path, blob, opts) => net('receive', repo, path, blob, opts),
};

// Which lane each op uses, exported so a test can assert the table stays in sync with
// the engine (a typo here would silently route a read onto the network worker).
const LANE_OF = {
  teamHints: 'read', shareHint: 'net',
  isInitialized: 'read', lockMap: 'read', editGuard: 'read', summary: 'read', unpublishedPaths: 'read', conflictForecast: 'read', rulesGet: 'read', getConfig: 'read', invalidateContext: 'read',
  // Local write now, push after - so these never wait on the network.
  release: 'read', enqueue: 'read', dequeue: 'read', handoff: 'read',
  incoming: 'read', undoReceive: 'read',
  // handoffSend pushes a ref, so it belongs on the network lane.
  handoffSend: 'net', handoffPreview: 'net', receive: 'net',
  init: 'net', claim: 'net', autoClaimChanges: 'net', pushNow: 'net', forceRelease: 'net',
  forceReleaseOwner: 'net', participantSnapshot: 'net', retireParticipant: 'net', renameOwner: 'net', sync: 'net', rulesSet: 'net',
  compact: 'net',
  verifyRegistry: 'proof',
  // Shared with the team: it publishes and pushes.
  setIntegrationBranch: 'net',
  announceRemoteMove: 'net', clearRemoteMove: 'net',
  // Machine-local: one file write, so it must not queue behind the network.
  setConfig: 'read', setProfile: 'read',
};

/**
 * Kill both worker threads.
 *
 * Worker threads keep the Electron process alive. Without this, quitting left the
 * process lingering while a worker finished a git call - and the update installer,
 * finding the app still running, stopped and asked the user to close it by hand.
 */
function dispose() {
  for (const lane of Object.keys(LANES)) {
    const w = LANES[lane];
    LANES[lane] = null;
    if (w) {
      try { w.terminate(); } catch { /* already gone */ }
    }
  }
  for (const [id, p] of pending) {
    finishPending(id, (request) => request.reject(new Error('shutting down')));
  }
}

module.exports = { LockService, LANE_OF, dispose, configureAuthentication };
