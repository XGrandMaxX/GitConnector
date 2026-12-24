'use strict';

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');

// First check after a repository is opened, after the startup burst of status reads.
const OPEN_DELAY_MS = 2 * 60 * 1000;
// Native Git checks right after commit/fetch/merge; wait briefly so bursts coalesce.
const WRITE_DELAY_MS = 45 * 1000;
const MIN_INTERVAL_MS = 10 * 60 * 1000;
const BUSY_RETRY_MS = 30 * 1000;
// Nobody has touched the keyboard or mouse for this long. Only then does a pass start: it
// needs the disk for minutes, and one that is interrupted has done nothing at all.
const IDLE_MS = 3 * 60 * 1000;
const IDLE_RETRY_MS = 60 * 1000;
// A first repack/prune of a neglected repository on a slow disk can take a long time.
const RUN_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/**
 * Past this, a background pass is the wrong tool.
 *
 * `maintenance run --auto` answers "more than gc.auto loose objects" with a whole-store
 * `repack --cruft`, which must enumerate every loose object before it writes anything and
 * keeps nothing if it is interrupted. Measured on this machine: 1.16M loose objects left
 * by an earlier registry-churn defect, ten minutes elapsed, two seconds of CPU - pure
 * disk, on the same spindle as every other project, for the whole session, every session,
 * and never finished. One repository in that state used to own the single maintenance
 * slot and starve the others too.
 *
 * So the background pass does the one step that is both bounded and resumable (drop loose
 * copies of objects a pack already holds), once, and then reports the size instead of
 * grinding. A store this far gone needs one deliberate cleanup, not an endless background
 * one.
 */
const BACKGROUND_LOOSE_LIMIT = 120000;
const PRUNE_TIMEOUT_MS = 30 * 60 * 1000;
// Eight of the 256 fanout directories: enough to size a store, cheap enough to do often.
const CENSUS_DIRS = ['00', '1f', '3e', '5d', '7c', '9b', 'ba', 'e9'];
// The index/untracked cache warm-up is a cache, not a repair. Once per session is plenty;
// on a Unity tree `status --untracked-files=all` is tens of thousands of directories.
const REFRESH_EVERY_MS = 6 * 60 * 60 * 1000;
// The process check is the real guard; the age only rules out a lock being created now.
const STALE_LOCK_MS = 10 * 60 * 1000;
const STALE_TEMP_PACK_MS = 60 * 60 * 1000;
const TEMP_PACK = /^\.tmp-(\d+)-pack-[0-9A-Za-z_.-]+$/;
// Git's own temporary pack output (index-pack, pack-objects, multi-pack-index). These
// names carry no PID; a dead writer is proven by age plus the start-time process check.
const GIT_TEMP_PACK = /^tmp_(?:pack|idx|rev|mtimes|bitmap)_[0-9A-Za-z]+$/;
// Written beside the packs' folder by a multi-pack-index repack that was killed.
const GIT_TEMP_TIPS = /^bitmap-ref-tips_[0-9A-Za-z]+$/;
// "fetch-pack 1234 on COMPUTER": the note Git leaves while one download is being checked in.
const DOWNLOAD_KEEP = /^fetch-pack (\d+) on (.+)$/;
// A repack the user interrupted is retried later each time, never every ten minutes:
// each interrupted attempt rewrites hundreds of megabytes it then throws away.
const YIELD_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
const yieldBackoff = yields => yields > 0 ? Math.min(YIELD_BACKOFF_MAX_MS, MIN_INTERVAL_MS * 2 ** yields) : 0;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error && error.code === 'EPERM'; }
}

/**
 * Background replacement for Git's foreground auto-maintenance.
 *
 * App-launched Git runs with maintenance.auto=false because Git for Windows cannot detach
 * it: commit/fetch would wait for a whole-repository repack, and a deadline kill leaves
 * objects/maintenance.lock behind, after which Git silently skips maintenance forever.
 * Here the very same `git maintenance run --auto` runs outside any request deadline, one
 * repository at a time, below normal priority, and only Git decides whether work is due.
 * A lock is removed only when it is old, unchanged and no Git process that could have
 * created it is still alive; temporary repack output is removed only for a dead owner.
 */
function createRepoMaintenance({
  runGit, processProbe, isBusy = () => false, enabled = true,
  keyOf = repo => {const key = path.resolve(String(repo || '')); return process.platform === 'win32' ? key.toLowerCase() : key;},
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, outside = work => work(),
  pidAlive = processAlive, onResult = () => {}, userIdleMs = () => Infinity, hostname = os.hostname(),
} = {}) {
  const repos = new Map();
  const waiting = [];
  const controller = new AbortController();
  let running = null, stopped = false, runController = null;
  const drive = value => {
    const match = process.platform === 'win32' ? /^([a-z]):[\\/]/i.exec(String(value || '')) : null;
    return match ? match[1].toUpperCase() + ':' : null;
  };

  const refreshedAt = new Map();
  const overflowPruned = new Set();

  function entry(repo) {
    const key = keyOf(repo);
    let item = repos.get(key);
    if (!item) {
      item = {key, repo, timer: null, queued: false, again: false, noticed: false, lastRun: 0, yields: 0};
      repos.set(key, item);
    }
    return item;
  }
  function later(item, delayMs) {
    item.timer = outside(() => setTimer(() => { item.timer = null; enqueue(item); }, Math.max(0, delayMs)));
    item.timer?.unref?.();
  }
  function arm(item, delayMs) {
    if (stopped || !enabled) return;
    if (running === item) { item.again = true; return; }
    if (item.timer || item.queued) return;
    const at = Math.max(now() + delayMs, item.lastRun ? item.lastRun + Math.max(MIN_INTERVAL_MS, yieldBackoff(item.yields)) : 0);
    later(item, at - now());
  }
  function enqueue(item) {
    if (stopped) return;
    if (!item.queued) { item.queued = true; waiting.push(item); }
    pump();
  }
  function pump() {
    if (running || stopped || !waiting.length) return;
    const item = waiting.shift();
    item.queued = false;
    let busy = false;
    try { busy = !!isBusy(item.repo); } catch { busy = true; }
    let idle = Infinity;
    try { idle = userIdleMs(); } catch { /* unknown: do not wait forever */ }
    if (busy || idle < IDLE_MS) { later(item, busy ? BUSY_RETRY_MS : IDLE_RETRY_MS); pump(); return; }
    running = item;
    runController = new AbortController();
    Promise.resolve().then(() => outside(() => runOnce(item.repo)))
      .then(result => {
        if (result && result.ok && !result.aborted) item.yields = 0;
        try { onResult(result); } catch { /* diagnostics only */ }
      }, () => {})
      .finally(() => {
        item.lastRun = now();
        running = null;
        runController = null;
        if (item.again) { item.again = false; arm(item, WRITE_DELAY_MS); }
        pump();
      });
  }

  async function recoverStaleLock(objects, name = 'maintenance.lock') {
    const lockPath = path.join(objects, name);
    const read = async () => {
      try { return {stat: await fsp.lstat(lockPath, {bigint: true})}; }
      catch (error) { return {missing: error && error.code === 'ENOENT'}; }
    };
    const first = await read();
    if (!first.stat) return {state: first.missing ? 'free' : 'held'};
    if (!first.stat.isFile()) return {state: 'held'};
    const mtimeMs = Number(first.stat.mtimeMs);
    if (!Number.isFinite(mtimeMs) || now() - mtimeMs < STALE_LOCK_MS) return {state: 'held'};
    let probe;
    try { probe = typeof processProbe === 'function' ? await processProbe(mtimeMs) : null; } catch { probe = null; }
    if (!probe || probe.ok === false || probe.active !== false) return {state: 'held'};
    const second = await read();
    if (!second.stat) return {state: second.missing ? 'free' : 'held'};
    if (second.stat.ino !== first.stat.ino || second.stat.size !== first.stat.size ||
        second.stat.mtimeNs !== first.stat.mtimeNs) return {state: 'held'};
    try { await fsp.unlink(lockPath); }
    catch (error) { return {state: error && error.code === 'ENOENT' ? 'free' : 'held'}; }
    return {state: 'recovered', ageMs: Math.max(0, now() - mtimeMs)};
  }

  /**
   * Size the loose object store without walking it.
   *
   * Object names are evenly distributed over the 256 fanout directories, so a handful of
   * readdir calls sizes the whole store within a few percent. Walking all 256 of a store
   * this large is itself minutes of the disk time this check exists to protect.
   */
  async function looseCensus(objects) {
    let sampled = 0, counted = 0;
    for (const name of CENSUS_DIRS) {
      try {
        counted += (await fsp.readdir(path.join(objects, name))).length;
        sampled++;
      } catch (error) {
        // A fanout directory git has never created holds no objects: still a sample.
        if (error && error.code === 'ENOENT') { sampled++; continue; }
        return null;
      }
    }
    return sampled ? Math.round((counted / sampled) * 256) : null;
  }

  async function removeDeadTemporaryPacks(objects) {
    const directory = path.join(objects, 'pack');
    let names;
    try { names = await fsp.readdir(directory); } catch { return 0; }
    let removed = 0;
    // A pack marked "keep" never takes part in a repack. Older versions of this app left the
    // download mark on every registry fetch, so those packs piled up by the hundred. A mark
    // with any other text, or none, is somebody's decision and stays.
    for (const name of names) {
      if (!/^pack-[0-9a-f]+\.keep$/.test(name)) continue;
      const file = path.join(directory, name);
      try {
        const stat = await fsp.lstat(file);
        if (!stat.isFile() || stat.size > 512 || now() - stat.mtimeMs < STALE_TEMP_PACK_MS) continue;
        const mark = DOWNLOAD_KEEP.exec((await fsp.readFile(file, 'utf8')).trim());
        if (!mark || mark[2].toLowerCase() !== String(hostname).toLowerCase() || pidAlive(Number(mark[1]))) continue;
        await fsp.unlink(file);
        removed++;
      } catch { /* in use or already gone: try again next time */ }
    }
    // Git-named leftovers: only when old and no Git process alive since before the newest
    // of them could still be writing one. An unreadable process list keeps them all.
    const gitTemps = [];
    const beside = await fsp.readdir(objects).catch(() => []);
    for (const file of [...names.filter(name => GIT_TEMP_PACK.test(name)).map(name => path.join(directory, name)),
      ...beside.filter(name => GIT_TEMP_TIPS.test(name)).map(name => path.join(objects, name))]) {
      try {
        const stat = await fsp.lstat(file);
        if (stat.isFile() && now() - stat.mtimeMs >= STALE_TEMP_PACK_MS) gitTemps.push({file, mtimeMs: stat.mtimeMs});
      } catch { /* vanished or unreadable: not ours to judge */ }
    }
    if (gitTemps.length && typeof processProbe === 'function') {
      let probe = null;
      try { probe = await processProbe(Math.max(...gitTemps.map(t => t.mtimeMs))); } catch { probe = null; }
      if (probe && probe.ok !== false && probe.active === false) {
        for (const {file, mtimeMs} of gitTemps) {
          try {
            const stat = await fsp.lstat(file);
            if (!stat.isFile() || stat.mtimeMs !== mtimeMs) continue;
            await fsp.unlink(file);
            removed++;
          } catch { /* antivirus or an open handle: try again next time */ }
        }
      }
    }
    for (const name of names) {
      const match = TEMP_PACK.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) continue;
      const file = path.join(directory, name);
      try {
        const stat = await fsp.lstat(file);
        if (!stat.isFile() || now() - stat.mtimeMs < STALE_TEMP_PACK_MS) continue;
        await fsp.unlink(file);
        removed++;
      } catch { /* antivirus or an open handle: try again next time */ }
    }
    return removed;
  }

  /** Lifecycle stop OR a yield to the user; a yield lets a later pass start again. */
  function runSignal() {
    const own = runController ? runController.signal : null;
    return own ? AbortSignal.any([controller.signal, own]) : controller.signal;
  }

  async function runOnce(repo) {
    const started = now();
    const signal = runSignal();
    const located = await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], {
      timeoutMs: 60 * 1000, signal, background: true, maxBuffer: 64 * 1024,
    });
    const objects = located && located.ok ? String(located.stdout || '').trim() : '';
    if (!objects || !path.isAbsolute(objects)) return {ok: false, step: 'locate'};
    const lock = await recoverStaleLock(objects);
    if (lock.state === 'held') return {ok: true, skipped: 'locked'};
    // A multi-pack-index.lock left by a killed repack makes every later midx write fail.
    const midxLock = await recoverStaleLock(path.join(objects, 'pack'), 'multi-pack-index.lock');
    const temporaryPacks = await removeDeadTemporaryPacks(objects);
    if (stopped) return {ok: false, aborted: true};
    const looseEstimate = await looseCensus(objects);
    if (Number.isFinite(looseEstimate) && looseEstimate > BACKGROUND_LOOSE_LIMIT) {
      const key = keyOf(repo);
      if (overflowPruned.has(key)) return {ok: true, skipped: 'loose-overflow', looseEstimate, temporaryPacks,
        elapsedMs: Math.max(0, now() - started)};
      overflowPruned.add(key);
      // Only loose objects a pack already holds, so nothing unique is removed and an
      // interrupted run keeps every deletion it made. Not repeated in this session: if it
      // did not bring the store under the limit, a repeat will not either.
      const pruned = await runGit(repo, ['prune-packed', '--quiet'], {
        timeoutMs: PRUNE_TIMEOUT_MS, signal, background: true, lowPriority: true, maxBuffer: 64 * 1024,
      }).catch(() => null);
      return {ok: true, skipped: 'loose-overflow', looseEstimate, temporaryPacks,
        prunedPacked: !!(pruned && pruned.ok), looseAfter: await looseCensus(objects),
        elapsedMs: Math.max(0, now() - started)};
    }
    // Every status the app runs is read-only (GIT_OPTIONAL_LOCKS=0), so none of them ever
    // saves what it learned: files whose timestamps moved are re-read and compared on each
    // pass, and every directory is walked again for untracked files. In a Unity project
    // that is tens of thousands of directories per status on a disk that may be slow.
    // One status here, allowed to write the index, refreshes the stat cache and stores
    // Git's untracked cache; the read-only passes then reuse both ("keep" is the default).
    // The index lock is optional for status: if anybody holds it, Git just skips saving.
    // Remembered in .git, not only in memory: every restart (and every update is one) used
    // to walk the whole Unity tree again two minutes after launch.
    const refreshKey = keyOf(repo);
    const stampFile = path.join(objects, '..', 'gitconnector-index-refresh');
    if (!refreshedAt.has(refreshKey)) {
      try { refreshedAt.set(refreshKey, Number(await fsp.readFile(stampFile, 'utf8')) || 0); } catch { refreshedAt.set(refreshKey, 0); }
    }
    const last = refreshedAt.get(refreshKey) || 0;
    const refreshDue = now() - last >= REFRESH_EVERY_MS || last > now() + 60000;
    if (refreshDue) {
      refreshedAt.set(refreshKey, now());
      await fsp.writeFile(stampFile, String(now())).catch(() => {});
    }
    const refreshed = refreshDue ? await runGit(repo, ['-c', 'core.untrackedCache=true', 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      timeoutMs: 10 * 60 * 1000, signal, background: true,
      lowPriority: true, maxBuffer: 64 * 1024 * 1024,
    }).catch(() => null) : null;
    if (stopped) return {ok: false, aborted: true};
    // Large packs stay as they are: only the small recent ones are folded together. Without
    // this, Git answered "more than 50 packs" by rewriting the whole history every time.
    // Outside Windows Git would detach the repack and return at once, out of reach of the
    // one-at-a-time queue, the timeout and stop().
    const result = await runGit(repo, ['-c', 'gc.bigPackThreshold=64m', '-c', 'gc.autoDetach=false', 'maintenance', 'run', '--auto', '--quiet'], {
      timeoutMs: RUN_TIMEOUT_MS, signal, background: true,
      autoMaintenance: true, lowPriority: true, maxBuffer: 1024 * 1024,
    });
    return {ok: !!(result && result.ok), code: result && result.code, aborted: !!(result && result.aborted),
      timedOut: !!(result && result.timedOut), recoveredLock: lock.state === 'recovered',
      recoveredMidxLock: midxLock.state === 'recovered', temporaryPacks,
      looseEstimate, indexRefreshed: !!(refreshed && refreshed.ok),
      elapsedMs: Math.max(0, now() - started)};
  }

  return {
    /** A repository became visible: check it once per app session, after startup. */
    notice(repo) {
      if (!repo || stopped || !enabled) return;
      const item = entry(repo);
      if (item.noticed) return;
      item.noticed = true;
      arm(item, OPEN_DELAY_MS);
    },
    /** Commit, fetch, pull or a new Stage pack: where native Git would check maintenance. */
    schedule(repo) {
      if (!repo || stopped || !enabled) return;
      const item = entry(repo);
      item.noticed = true;
      arm(item, WRITE_DELAY_MS);
    },
    /**
     * The user started something: give the disk back.
     *
     * Background maintenance has no deadline, so without this it keeps a slow spindle for
     * as long as it likes while a Sync spends its whole 20-second-per-step network budget
     * waiting for I/O and then reports a timeout. Killing the tree costs only work that
     * was going to be thrown away anyway - a repack publishes nothing until it finishes,
     * and `maintenance.lock` left behind is recovered by the next pass. Matched by volume,
     * not by repository: one spindle is one queue, whatever is checked out on it.
     */
    yieldFor(repo) {
      if (!running || !runController || stopped) return false;
      const mine = drive(running.repo), theirs = drive(repo);
      if (!(mine && theirs ? mine === theirs : keyOf(running.repo) === keyOf(repo))) return false;
      running.again = true;
      running.yields = (running.yields || 0) + 1;
      runController.abort();
      return true;
    },
    /** App shutdown: kill the running tree; a later session recovers its lock safely. */
    stop() {
      if (stopped) return;
      stopped = true;
      for (const item of repos.values()) if (item.timer) { clearTimer(item.timer); item.timer = null; }
      waiting.length = 0;
      controller.abort();
    },
    runOnce,
    recoverStaleLock,
    removeDeadTemporaryPacks,
    get running() { return running ? running.repo : null; },
    get enabled() { return enabled && !stopped; },
  };
}

module.exports = {createRepoMaintenance, IDLE_MS, OPEN_DELAY_MS, WRITE_DELAY_MS, MIN_INTERVAL_MS, STALE_LOCK_MS,
  STALE_TEMP_PACK_MS, RUN_TIMEOUT_MS, BACKGROUND_LOOSE_LIMIT, REFRESH_EVERY_MS};
