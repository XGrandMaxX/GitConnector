'use strict';

// The foreground queue and background project scheduler share acquisition rules.
// current() is checked after every await so removed/offline/switched projects
// cannot start another claim from an obsolete snapshot.
async function coordinateChanges(repo, { status, lockMap, claim, ensure, current = () => true,
  onResult = () => {}, batchSize = 32, maxBatchSize = 128,
  targetBatchMs = 8000, now = () => performance.now(), continuation = null, maxBatches = Infinity }) {
  const minimumBatch = Math.max(1, Math.min(128, Math.floor(Number(batchSize)) || 32));
  const maximumBatch = Math.max(minimumBatch, Math.min(128, Math.floor(Number(maxBatchSize)) || 128));
  const targetMs = Math.max(1000, Math.min(15000, Number(targetBatchMs) || 8000));
  if (!current()) return false;
  const state = continuation || {};
  if (!state.candidates) {
    const snapshot = await status(repo);
    if (!current()) return false;
    state.paths = [...new Set([...(snapshot.staged || []), ...(snapshot.unstaged || []), ...(snapshot.untracked || []), ...(snapshot.unpublished || [])]
      .map(row => typeof row === 'string' ? row : row.path).concat(snapshot.conflicted || []))].filter(p => typeof p === 'string' && p);
  }
  await ensure(repo);
  if (!current()) return false;
  if (!state.candidates) {
    if (!state.paths.length) return true;
    const locks = await lockMap(repo);
    if (!current()) return false;
    state.candidates = state.paths.filter(p => !locks[p] || (locks[p].state !== 'busy' &&
      !(locks[p].state === 'self' && (!locks[p].mergeable || locks[p].escalated))));
    delete state.paths;
    state.index = 0; state.size = minimumBatch;
  }
  let batches = 0;
  while (state.index < state.candidates.length && current() && batches < maxBatches) {
    const batch = state.candidates.slice(state.index, state.index + state.size), started = now();
    const result = await claim(repo, batch);
    if (!current()) return false;
    onResult(repo, result);
    if (result?.ok !== true) return false; // an unknown acquisition cannot authorise the next batch
    state.index += batch.length; batches++;
    const elapsed = Math.max(1, now() - started);
    state.size = Math.max(minimumBatch, Math.min(maximumBatch, Math.floor(state.size *
      Math.max(0.5, Math.min(2, targetMs / elapsed)))));
  }
  return current() && state.index >= state.candidates.length;
}

// The main process owns automatic claims, not the currently visible renderer tab.
// One coalesced job, bounded batches and generation checks keep Offline immediate.
function createAutomaticCoordination({ status, lockMap, claim, ensure, isOffline,
  available = () => true, onResult = () => {}, onError = () => {}, delayMs = 80, batchSize = 32,
  maxBatchSize = 128, targetBatchMs = 8000, now = () => performance.now() }) {
  let repo = null, generation = 0, pending = false, running = false, timer = null, disposed = false;
  const current = (target, token) => !disposed && repo === target && generation === token && !isOffline();
  const clear = () => { if (timer) clearTimeout(timer); timer = null; pending = false; generation++; };
  function request(target) {
    if (disposed || !target || target !== repo || isOffline() || !available(target)) return;
    pending = true;
    if (!running && !timer) { timer = setTimeout(run, delayMs); timer.unref?.(); }
  }
  async function run() {
    timer = null;
    if (!pending || !repo || disposed || isOffline()) return;
    const target = repo, token = generation;
    pending = false; running = true;
    try {
      await coordinateChanges(target, { status, lockMap, claim, ensure, onResult,
        current: () => current(target, token), batchSize, maxBatchSize, targetBatchMs, now });
    } catch (error) { if (current(target, token)) onError(target, error); }
    finally { running = false; if (pending) request(repo); }
  }
  return {
    request,
    setRepo(target) { if (repo !== target) { clear(); repo = target || null; } request(repo); },
    pause() { clear(); },
    dispose() { clear(); disposed = true; repo = null; },
  };
}
module.exports = { createAutomaticCoordination, coordinateChanges };
