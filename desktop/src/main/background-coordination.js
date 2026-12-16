'use strict';

// Saved open projects keep coordinating after their tab loses focus. Background
// work is serial, event driven and deliberately slower than the visible project.
function createBackgroundCoordination({ run, watch, isOffline, canRun = () => true,
  onChange = () => {}, onError = () => {}, now = () => Date.now(),
  setTimer = setTimeout, clearTimer = clearTimeout,
  intervalMs = 30000, scanIntervalMs = 60000, delayMs = 250, retryMs = 5000,
  startupDelayMs = 0, startupStaggerMs = 0 }) {
  // Launch (and the restart after an update) is when the machine is busiest: the window is
  // warming up, the installer just wrote hundreds of megabytes and the antivirus is scanning
  // them. Projects in other tabs wait their turn instead of all scanning in the first second.
  let firstSet = true;
  const interval = Math.max(1000, Number(intervalMs) || 30000);
  const scanInterval = Math.max(interval, Number(scanIntervalMs) || 60000);
  const delay = Math.max(1, Number(delayMs) || 250);
  const retry = Math.max(delay, Number(retryMs) || 5000);
  const entries = new Map();
  let active = null, timer = null, timerAt = null, running = null, paused = false, disposed = false;
  const online = () => !disposed && !paused && !isOffline();
  const eligible = entry => online() && entries.get(entry.repo) === entry && entry.repo !== active;
  function cancelTimer() { if (timer !== null) clearTimer(timer); timer = null; timerAt = null; }
  function stopWatch(entry) { if (entry.unwatch) { try { entry.unwatch(); } catch {} entry.unwatch = null; } }
  function startWatch(entry) {
    if (!eligible(entry) || entry.unwatch || typeof watch !== 'function') return;
    try {
      entry.unwatch = watch(entry.repo, (repo, paths) => {
        if (repo !== entry.repo || !eligible(entry)) return;
        entry.revision++;
        entry.due = Math.min(entry.due, now() + delay);
        onChange(repo, paths);
        schedule();
      }) || (() => {});
    } catch (error) {
      // A disconnected drive/network share still gets the bounded scan fallback.
      if (eligible(entry)) onError(entry.repo, error);
    }
  }
  function nextEntry() {
    return [...entries.values()].filter(eligible).sort((a, b) => a.due - b.due || a.lastStart - b.lastStart)[0];
  }
  function schedule() {
    if (!online() || running) { cancelTimer(); return; }
    const entry = nextEntry();
    if (!entry) { cancelTimer(); return; }
    const wait = canRun() ? Math.max(delay, entry.due - now()) : delay;
    const at = now() + wait;
    // More saves may pull a timer forward, never postpone an already-due scan.
    if (timer !== null && timerAt <= at) return;
    cancelTimer();
    timerAt = at;
    timer = setTimer(tick, wait);
    timer?.unref?.();
  }
  async function tick() {
    timer = null; timerAt = null;
    if (!online() || running) return;
    if (!canRun()) { schedule(); return; }
    const entry = nextEntry();
    if (!entry || entry.due > now()) { schedule(); return; }
    const revision = entry.revision;
    const scan = revision !== entry.scannedRevision || now() >= entry.scanAt;
    const controller = new AbortController();
    const job = { entry, controller };
    running = job;
    entry.lastStart = now();
    const isCurrent = () => running === job && eligible(entry) && !controller.signal.aborted;
    let succeeded = false;
    try {
      const result = await run(entry.repo, { scan, revision, signal: controller.signal, isCurrent });
      succeeded = isCurrent() && result !== false;
      if (succeeded && scan) {
        entry.scannedRevision = Number.isSafeInteger(result?.scannedRevision) ? Math.min(revision, result.scannedRevision) : revision;
        entry.scanAt = now() + scanInterval;
      }
    } catch (error) { if (isCurrent()) onError(entry.repo, error); }
    finally {
      if (entries.get(entry.repo) === entry) {
        const changedDuringRun = entry.revision !== revision || succeeded && entry.scannedRevision !== entry.revision;
        entry.due = now() + (succeeded ? changedDuringRun ? delay : interval : retry);
      }
      running = null;
      schedule();
    }
  }
  function reconcileWatches() {
    for (const entry of entries.values()) {
      if (eligible(entry)) startWatch(entry); else stopWatch(entry);
    }
    if (running && !eligible(running.entry)) running.controller.abort();
    schedule();
  }
  return {
    setRepos(paths) {
      if (disposed) return;
      const wanted = new Set((paths || []).filter(repo => typeof repo === 'string' && repo));
      for (const [repo, entry] of entries) if (!wanted.has(repo)) { stopWatch(entry); entries.delete(repo); }
      let order = 0;
      for (const repo of wanted) if (!entries.has(repo)) entries.set(repo, {
        repo, due: now() + (firstSet ? Math.max(delay, startupDelayMs + startupStaggerMs * order++) : delay),
        lastStart: 0, revision: 1, scannedRevision: 0, scanAt: 0, unwatch: null,
      });
      if (wanted.size) firstSet = false;
      reconcileWatches();
    },
    setActive(repo) { active = repo || null; reconcileWatches(); },
    request(repo, { scan = true } = {}) {
      const entry = entries.get(repo);
      if (!entry || !eligible(entry)) return;
      if (scan) entry.revision++;
      entry.due = Math.min(entry.due, now() + delay);
      schedule();
    },
    pause() { paused = true; reconcileWatches(); },
    resume() {
      if (disposed) return;
      paused = false;
      for (const entry of entries.values()) { entry.revision++; entry.due = now() + delay; }
      reconcileWatches();
    },
    dispose() {
      disposed = true; cancelTimer();
      for (const entry of entries.values()) stopWatch(entry);
      entries.clear(); running?.controller.abort();
    },
  };
}

module.exports = { createBackgroundCoordination };
