'use strict';
const assert = require('assert/strict');
const path = require('path');
const main = process.env.GC_TEST_COORDINATION_MAIN_DIR || path.resolve(__dirname, '../src/main');
const { createBackgroundCoordination } = require(path.join(main, 'background-coordination'));
const { coordinateChanges } = require(path.join(main, 'automatic-coordination'));
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function fixture(options = {}) {
  let clock = 0, serial = 0, offline = false, busy = false;
  const timers = new Map(), watchers = new Map(), jobs = [], errors = [], changes = [];
  const worker = createBackgroundCoordination({
    now: () => clock, delayMs: 5, intervalMs: 1000, scanIntervalMs: 3000, retryMs: 500,
    setTimer(fn, delay) { const id = ++serial; timers.set(id, { at: clock + delay, fn }); return id; },
    clearTimer(id) { timers.delete(id); }, isOffline: () => offline, canRun: () => !busy,
    watch(repo, change) { watchers.set(repo, change); return () => watchers.delete(repo); },
    run: async (repo, context) => { jobs.push({ repo, ...context }); },
    onError: (repo, error) => errors.push({ repo, error }), onChange: (repo, paths) => changes.push({ repo, paths }),
    ...options,
  });
  async function advance(ms) {
    const end = clock + ms;
    for (let guard = 0; guard < 10000; guard++) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      clock = next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
      if (guard === 9999) throw Error('Unbounded background timer loop');
    }
    clock = end; await flush();
  }
  return { worker, jobs, watchers, timers, errors, changes, advance,
    offline(value) { offline = value; }, busy(value) { busy = value; } };
}
(async () => {
  const normal = fixture(); normal.worker.setActive('visible'); normal.worker.setRepos(['visible', 'first', 'second', 'first']);
  check(normal.watchers.size === 2 && !normal.watchers.has('visible'), 'only inactive unique saved projects have background watchers');
  await normal.advance(20);
  check(normal.jobs.map(job => job.repo).join() === 'first,second' && normal.jobs.every(job => job.scan), 'every background project joins and scans once in fair serial order');
  check(normal.timers.size === 1, 'many projects use one scheduler timer');
  await normal.advance(1000);
  check(normal.jobs.length === 4 && normal.jobs.slice(2).every(job => !job.scan), 'heartbeat does not repeat status scans on every pass');
  normal.watchers.get('second')('second', ['src/example.cs']); await normal.advance(10);
  check(normal.jobs.at(-1).repo === 'second' && normal.jobs.at(-1).scan && normal.changes.length === 1, 'save in an inactive project triggers a fresh claim scan');
  await normal.advance(3000);
  check(normal.jobs.filter(job => job.repo === 'first' && job.scan).length === 2, 'periodic scan catches files when watching is unavailable or misses an event');
  normal.worker.setActive('second');
  check(normal.watchers.has('visible') && !normal.watchers.has('second'), 'tab switch watches previous project and gives new active project to foreground coordinator');
  normal.worker.setRepos(['second']); check(normal.watchers.size === 0, 'closing saved projects disposes their watchers');
  normal.worker.dispose(); check(normal.timers.size === 0, 'dispose clears the single timer');

  const priority = fixture(); priority.busy(true); priority.worker.setRepos(['first', 'second']); await priority.advance(100);
  check(priority.jobs.length === 0, 'active Git work has priority over background jobs');
  priority.busy(false); await priority.advance(20);
  check(priority.jobs.length === 2, 'background work resumes after active work without starving another project'); priority.worker.dispose();

  const held = gate(), observed = []; let running = 0, maximum = 0;
  const serial = fixture({ run: async (repo, context) => { running++; maximum = Math.max(maximum, running); observed.push({ repo, ...context }); if (observed.length === 1) await held.promise; running--; } });
  serial.worker.setRepos(['first', 'second']); await serial.advance(20);
  check(observed.length === 1 && serial.timers.size === 0, 'running network job cannot overlap another project');
  for (let i = 0; i < 1000; i++) serial.worker.request('first');
  held.resolve(); await flush(); await serial.advance(20);
  check(maximum === 1 && observed[1].repo === 'second' && observed.filter(job => job.repo === 'first').length === 2, 'save bursts coalesce and an older waiting project runs before repeat work');
  serial.worker.dispose();

  const paused = gate(), states = [];
  const offline = fixture({ run: async (repo, context) => { states.push(context); await paused.promise; } });
  offline.worker.setRepos(['first']); await offline.advance(10); offline.offline(true); offline.worker.pause();
  check(states[0].signal.aborted && !states[0].isCurrent() && offline.watchers.size === 0, 'Offline cancels following job stages and closes inactive watchers');
  paused.resolve(); await flush(); await offline.advance(10000); check(states.length === 1 && offline.timers.size === 0, 'Offline does not restart scans or network jobs');
  offline.offline(false); offline.worker.resume(); await offline.advance(10);
  check(states.length === 2 && states[1].scan && offline.watchers.size === 1, 'returning online scans edits made while coordination was paused'); offline.worker.dispose();

  for (const action of ['activate', 'remove', 'dispose']) {
    const pending = gate(), captured = [];
    const stale = fixture({ run: async (repo, context) => { captured.push(context); await pending.promise; throw Error('stale fixture'); } });
    stale.worker.setRepos(['first']); await stale.advance(10);
    if (action === 'activate') stale.worker.setActive('first');
    if (action === 'remove') stale.worker.setRepos([]);
    if (action === 'dispose') stale.worker.dispose();
    check(captured[0].signal.aborted && !captured[0].isCurrent(), action + ' invalidates the old background callback');
    pending.resolve(); await flush(); check(stale.errors.length === 0, action + ' does not surface stale failures'); stale.worker.dispose();
  }
  let attempts = 0;
  const failure = fixture({ run: async () => { attempts++; throw Error('fixture unavailable'); } });
  failure.worker.setRepos(['first']); await failure.advance(499);
  check(attempts === 1 && failure.errors.length === 1, 'a failed background sync does not create a tight retry loop');
  await failure.advance(10); check(attempts === 2, 'failed background job retries after bounded backoff'); failure.worker.dispose();

  const deferredScans = [];
  const deferred = fixture({ run: async (_repo, context) => { deferredScans.push(context.scan); return deferredScans.length === 1 ? false : undefined; } });
  deferred.worker.setRepos(['first']); await deferred.advance(499);
  check(deferredScans.length === 1 && deferred.errors.length === 0, 'deferring to foreground work waits for backoff without reporting an error');
  await deferred.advance(10);
  check(deferredScans.length === 2 && deferredScans.every(Boolean), 'deferred scan keeps its dirty revision and retries the full scan'); deferred.worker.dispose();

  const storm = fixture(); storm.worker.setRepos(['first']);
  for (let i = 0; i < 20; i++) { await storm.advance(1); storm.worker.request('first'); }
  check(storm.jobs.length > 0 && storm.timers.size === 1, 'continuous saves cannot postpone an already scheduled background scan forever'); storm.worker.dispose();

  const acquired = [], claimResults = [];
  await coordinateChanges('background', {
    status: async () => ({ untracked: ['new.cs', 'held.cs'], unpublished: [{ path: 'committed.cs' }], unstaged: [{ path: 'partial.cs' }, { path: 'full.cs' }] }),
    ensure: async () => {}, lockMap: async () => ({ 'held.cs': { state: 'busy' }, 'full.cs': { state: 'self', mergeable: false }, 'partial.cs': { state: 'self', mergeable: true } }),
    claim: async (_repo, paths) => { acquired.push(...paths); return { ok: true }; }, onResult: (_repo, result) => claimResults.push(result),
  });
  check(acquired.includes('new.cs') && acquired.includes('committed.cs') && acquired.includes('partial.cs'), 'shared background scan includes new, committed unpublished and partial-lock changes');
  check(!acquired.includes('held.cs') && !acquired.includes('full.cs') && claimResults.length === 1, 'shared scan retains foreign ownership and existing whole-file protection');
  let valid = true, claimsAfterCancel = 0;
  await coordinateChanges('background', { current: () => valid,
    status: async () => ({ untracked: ['new.cs'] }), ensure: async () => { valid = false; },
    lockMap: async () => { throw Error('Cancelled job reached lock map'); }, claim: async () => { claimsAfterCancel++; },
  });
  check(claimsAfterCancel === 0, 'background cancellation between asynchronous stages cannot acquire a stale file');
  let failedBatches = 0;
  await coordinateChanges('background', { status: async () => ({ untracked: Array.from({length: 100}, (_, i) => 'file-' + i + '.cs') }),
    ensure: async () => {}, lockMap: async () => ({}), claim: async () => { failedBatches++; return { ok: false }; },
  });
  check(failedBatches === 1, 'shared scanner does not claim another batch after an unconfirmed acquisition');
  const continuation = {}, files = Array.from({ length: 1000 }, (_, i) => 'src/file-' + i + '.cs'), seen = [];
  let statusReads = 0, complete = false, quanta = 0;
  while (!complete && quanta < 100) {
    let batches = 0;
    complete = await coordinateChanges('large-background', {
      continuation, maxBatches: 1,
      status: async () => { statusReads++; return { unstaged: files }; }, ensure: async () => {}, lockMap: async () => ({}),
      claim: async (_repo, paths) => { batches++; seen.push(...paths); return { ok: true }; },
    });
    check(batches === 1, 'large-project quantum yields after one bounded acquisition');
    quanta++;
  }
  check(complete && new Set(seen).size === 1000 && seen.length === 1000 && statusReads === 1,
    'resuming a thousand-file scan neither repeats successful acquisitions nor loses remaining files');
  let oldRevisionCalls = 0;
  const lateSave = fixture({ run: async (_repo, context) => {
    oldRevisionCalls++;
    if (oldRevisionCalls === 1) return false;
    return { scannedRevision: oldRevisionCalls === 2 ? context.revision - 1 : context.revision };
  } });
  lateSave.worker.setRepos(['first']); await lateSave.advance(20); lateSave.worker.request('first'); await lateSave.advance(30);
  check(oldRevisionCalls >= 3, 'a newer save remains dirty after completing an older multi-quantum snapshot'); lateSave.worker.dispose();
  console.log('ALL PASS: background coordination ' + checks + ' checks');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
