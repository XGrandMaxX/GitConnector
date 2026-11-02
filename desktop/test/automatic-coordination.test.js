'use strict';
const assert = require('assert/strict');
const { createAutomaticCoordination } = require('../src/main/automatic-coordination');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) { if (Date.now() > deadline) throw Error('Automatic coordination fixture deadline'); await wait(5); }
}
const gate = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
function fixture(overrides = {}) {
  const calls = { status: 0, ensure: 0, map: 0, batches: [], results: [], errors: [] };
  let offline = false;
  const worker = createAutomaticCoordination({
    delayMs: 1, isOffline: () => offline,
    status: async () => { calls.status++; return { untracked: ['New.asset'] }; },
    ensure: async () => { calls.ensure++; }, lockMap: async () => { calls.map++; return {}; },
    claim: async (repo, paths) => { calls.batches.push({ repo, paths }); return { ok: true }; },
    onResult: (repo, result) => calls.results.push({ repo, result }), onError: (_repo, error) => calls.errors.push(error),
    ...overrides,
  });
  return { worker, calls, setOffline(value) { offline = value; } };
}
(async () => {
  const first = fixture();
  first.worker.setRepo('demo');
  for (let i = 0; i < 1000; i++) first.worker.request('demo');
  await until(() => first.calls.results.length === 1);
  check(first.calls.status === 1 && first.calls.ensure === 1, 'event bursts coalesce into one initialisation and snapshot');
  check(first.calls.batches[0].paths[0] === 'New.asset', 'new file is claimed without renderer or opt-in settings');
  first.worker.dispose();

  const unchanged = fixture({ status: async () => ({ untracked: [], staged: [], unstaged: [] }) });
  unchanged.worker.setRepo('demo'); await until(() => unchanged.calls.ensure === 1); await wait(10);
  check(unchanged.calls.map === 0 && unchanged.calls.batches.length === 0, 'unchanged online project is initialised without publishing empty claims');
  unchanged.worker.dispose();

  const all = Array.from({ length: 1001 }, (_, i) => ({ path: 'File-' + i + '.asset' }));
  const bulk = fixture({ now: () => 0, status: async () => ({ staged: all.slice(0, 2), unstaged: all, untracked: all.map(row => row.path), conflicted: ['Conflict.asset'] }),
    lockMap: async () => ({ 'File-0.asset': { state: 'busy' }, 'File-1.asset': { state: 'self', mergeable: false },
      'File-2.asset': { state: 'self', mergeable: true, escalated: true },
      'File-3.asset': { state: 'self', mergeable: true }, 'File-4.asset': { state: 'lines', mergeable: true } }) });
  bulk.worker.setRepo('demo'); await until(() => bulk.calls.batches.flatMap(batch => batch.paths).length === 999);
  const offered = bulk.calls.batches.flatMap(batch => batch.paths);
  check(bulk.calls.batches[0].paths.length === 32 && bulk.calls.batches.every(batch => batch.paths.length <= 128), 'large snapshots start small and use bounded adaptive batches');
  check(bulk.calls.batches.length < 16, 'fast bulk acquisition uses fewer than half the old network batches');
  check(new Set(offered).size === 999 && offered.length === 999, 'duplicate status entries are offered only once');
  check(!offered.includes('File-0.asset') && !offered.includes('File-1.asset') && !offered.includes('File-2.asset'), 'foreign and own Full Locks are not reacquired');
  check(offered.includes('File-3.asset') && offered.includes('File-4.asset'), 'own Lite ranges refresh and foreign Lite ranges reach backend overlap checks');
  check(offered.includes('Conflict.asset'), 'conflicted paths also reach backend coordination checks');
  bulk.worker.dispose();

  let clock = 0, observed = 0;
  const pressure = fixture({ now: () => clock, status: async () => ({ untracked: all }),
    claim: async (repo, paths) => {
      pressure.calls.batches.push({ repo, paths }); observed++;
      clock += observed < 3 ? 1000 : 16000;
      return { ok: true };
    } });
  pressure.worker.setRepo('demo'); await until(() => pressure.calls.batches.flatMap(batch => batch.paths).length === all.length);
  check(pressure.calls.batches.slice(0, 5).map(batch => batch.paths.length).join() === '32,64,128,64,32', 'a slow disk/network shrinks the next batch back to its safe initial size');
  check(new Set(pressure.calls.batches.flatMap(batch => batch.paths)).size === all.length, 'adaptive growth and shrink never duplicate or drop files');
  pressure.worker.dispose();
  console.log('AUTOMATIC_BATCH_BENCHMARK ' + JSON.stringify({ paths: offered.length, fixedBatches: Math.ceil(offered.length / 32), adaptiveBatches: bulk.calls.batches.length }));

  const disabled = fixture(); disabled.setOffline(true); disabled.worker.setRepo('demo'); disabled.worker.request('demo'); await wait(20);
  check(disabled.calls.status === 0, 'Offline starts no automatic repository reads');
  disabled.setOffline(false); disabled.worker.request('demo'); await until(() => disabled.calls.results.length === 1);
  check(disabled.calls.batches.length === 1, 'returning online resumes without additional switches'); disabled.worker.dispose();

  const pausedRead = gate(); let resumeReads = 0;
  const catchup = fixture({ status: async () => {
    const read = ++resumeReads;
    if (read === 1) await pausedRead.promise;
    return { untracked: [read === 1 ? 'BeforeOffline.asset' : 'WhileOffline.asset'] };
  } });
  catchup.worker.setRepo('demo'); await until(() => resumeReads === 1);
  catchup.setOffline(true); catchup.worker.pause();
  catchup.setOffline(false); catchup.worker.request('demo'); pausedRead.resolve();
  await until(() => catchup.calls.results.length === 1);
  check(catchup.calls.batches.length === 1 && catchup.calls.batches[0].paths.join() === 'WhileOffline.asset',
    'returning online behind an old read claims only the fresh offline-created file');
  catchup.worker.dispose();

  for (const boundary of ['status', 'ensure', 'lockMap', 'claim']) {
    const held = gate(); let entered = false;
    const normal = boundary === 'status' ? { untracked: [{ path: 'New.asset' }] } : boundary === 'lockMap' ? {} : { ok: true };
    const f = fixture({ [boundary]: async () => { entered = true; await held.promise; return normal; } });
    f.worker.setRepo('demo'); await until(() => entered); f.setOffline(true); f.worker.pause(); held.resolve(); await wait(25);
    check(f.calls.results.length === 0 && (boundary === 'claim' || f.calls.batches.length === 0), 'Offline invalidates work awaiting ' + boundary);
    f.worker.dispose();
  }

  const pausedBatch = gate(); let batches = 0;
  const pause = fixture({ status: async () => ({ untracked: all }),
    claim: async () => { batches++; await pausedBatch.promise; return { ok: true }; } });
  pause.worker.setRepo('demo'); await until(() => batches === 1); pause.setOffline(true); pause.worker.pause(); pausedBatch.resolve(); await wait(25);
  check(batches === 1, 'Offline prevents all later batches in a large claim'); pause.worker.dispose();

  const oldSnapshot = gate(); let reads = 0;
  const switcher = fixture({ status: async repo => { reads++; if (repo === 'old') await oldSnapshot.promise; return { untracked: [{ path: repo + '.asset' }] }; } });
  switcher.worker.setRepo('old'); await until(() => reads === 1); switcher.worker.setRepo('new'); oldSnapshot.resolve();
  await until(() => switcher.calls.results.length === 1);
  check(switcher.calls.batches.length === 1 && switcher.calls.batches[0].repo === 'new', 'repository switch cannot publish the old snapshot'); switcher.worker.dispose();

  const retry = fixture({ claim: async () => { retry.calls.batches.push({}); return { ok: false }; } });
  retry.worker.setRepo('demo'); await until(() => retry.calls.results.length === 1); await wait(30);
  check(retry.calls.batches.length === 1, 'failed publication never creates a tight retry loop');
  retry.worker.request('demo'); await until(() => retry.calls.results.length === 2);
  check(retry.calls.batches.length === 2, 'next external event can recover a failed publication'); retry.worker.dispose();

  const error = fixture({ status: async () => { throw Error('Fixture read failure'); } });
  error.worker.setRepo('demo'); await until(() => error.calls.errors.length === 1);
  check(error.calls.batches.length === 0, 'read failure cannot publish claims'); error.worker.dispose();
  const closed = fixture(); closed.worker.setRepo('demo'); closed.worker.dispose(); closed.worker.request('demo'); await wait(20);
  check(closed.calls.status === 0, 'dispose removes timers and rejects future events');
  const denied = fixture({ available: () => false }); denied.worker.setRepo('demo'); await wait(20);
  check(denied.calls.status === 0, 'access denial or network backoff does not start automatic work'); denied.worker.dispose();
  console.log('ALL PASS: automatic coordination ' + checks + ' checks');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
