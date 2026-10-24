'use strict';

// One bounded retry timer for the active project, never one per file or pending edit.
// Recovery only rechecks coordination; it does not replay a user's filesystem write.
function createRecovery({ currentRepo, isOffline, retry, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null, target = null, attempts = 0, generation = 0, disposed = false;
  function reset() {
    if (timer !== null) clearTimer(timer);
    timer = null; target = null; attempts = 0; generation++;
  }
  return {
    schedule(repo, delayMs) {
      if (disposed || !repo || currentRepo() !== repo || isOffline()) return;
      if (target !== repo) { reset(); target = repo; }
      if (timer !== null) return; // a burst of errors must not multiply requests
      const token = generation;
      const delay = Number.isFinite(delayMs) ? Math.max(1000, Math.min(30000, delayMs)) :
        Math.min(30000, 1000 * 2 ** Math.min(attempts, 5));
      attempts++;
      timer = setTimer(() => {
        timer = null;
        if (disposed || token !== generation || currentRepo() !== repo || isOffline()) return;
        retry(repo);
      }, delay);
      timer?.unref?.();
    },
    success(repo) { if (target === repo) reset(); },
    reset,
    dispose() { reset(); disposed = true; },
  };
}
module.exports = { createRecovery };
