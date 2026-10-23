'use strict';

// The main process owns automatic claims, not the currently visible renderer tab.
// One coalesced job, bounded batches and generation checks keep Offline immediate.
function createAutomaticCoordination({ status, lockMap, claim, ensure, isOffline,
  available = () => true, onResult = () => {}, onError = () => {}, delayMs = 80, batchSize = 32 }) {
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
      const paths = [...new Set([...(snapshot.staged || []), ...(snapshot.unstaged || []), ...(snapshot.untracked || [])]
        .map(row => typeof row === 'string' ? row : row.path).concat(snapshot.conflicted || []))].filter(p => typeof p === 'string' && p);
      await ensure(target);
      if (!current(target, token)) return;
      if (!paths.length) return; // an unchanged project still joins online coordination
      const locks = await lockMap(target);
      if (!current(target, token)) return;
      const candidates = paths.filter(p => !locks[p] || (locks[p].state !== 'busy' &&
        !(locks[p].state === 'self' && (!locks[p].mergeable || locks[p].escalated))));
      for (let i = 0; i < candidates.length && current(target, token); i += batchSize) {
        const result = await claim(target, candidates.slice(i, i + batchSize));
        if (!current(target, token)) return;
        onResult(target, result);
        if (result?.ok === false) break; // retry on the next event/poll, never a tight failure loop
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
