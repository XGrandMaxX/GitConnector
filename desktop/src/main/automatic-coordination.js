'use strict';

// The main process owns automatic claims, not the currently visible renderer tab.
// One coalesced job, bounded batches and generation checks keep Offline immediate.
function createAutomaticCoordination({ status, lockMap, claim, ensure, isOffline,
  available = () => true, onResult = () => {}, onError = () => {}, delayMs = 80, batchSize = 32,
  maxBatchSize = 128, targetBatchMs = 8000, now = () => performance.now() }) {
  const minimumBatch = Math.max(1, Math.min(128, Math.floor(Number(batchSize)) || 32));
  const maximumBatch = Math.max(minimumBatch, Math.min(128, Math.floor(Number(maxBatchSize)) || 128));
  const targetMs = Math.max(1000, Math.min(15000, Number(targetBatchMs) || 8000));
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
      const snapshot = await status(target);
      if (!current(target, token)) return;
      const paths = [...new Set([...(snapshot.staged || []), ...(snapshot.unstaged || []), ...(snapshot.untracked || []), ...(snapshot.unpublished || [])]
        .map(row => typeof row === 'string' ? row : row.path).concat(snapshot.conflicted || []))].filter(p => typeof p === 'string' && p);
      await ensure(target);
      if (!current(target, token)) return;
      if (!paths.length) return; // an unchanged project still joins online coordination
      const locks = await lockMap(target);
      if (!current(target, token)) return;
      const candidates = paths.filter(p => !locks[p] || (locks[p].state !== 'busy' &&
        !(locks[p].state === 'self' && (!locks[p].mergeable || locks[p].escalated))));
      let size = minimumBatch;
      for (let i = 0; i < candidates.length && current(target, token);) {
        const batch = candidates.slice(i, i + size), started = now();
        const result = await claim(target, batch);
        if (!current(target, token)) return;
        onResult(target, result);
        if (result?.ok !== true) break; // unknown acquisition is not proof to continue
        i += batch.length;
        // Grow only after a successful, observed batch. A slow disk/network shrinks
        // the next batch; never replay an acquisition whose outcome is unknown.
        const elapsed = Math.max(1, now() - started);
        size = Math.max(minimumBatch, Math.min(maximumBatch, Math.floor(size *
          Math.max(0.5, Math.min(2, targetMs / elapsed)))));
      }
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
module.exports = { createAutomaticCoordination };
