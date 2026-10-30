'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const { createRecovery } = require('../src/main/coordination-recovery');
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
function fixture() {
  let active = 'demo', offline = false;
  const pending = new Map(), calls = [], delays = [];
  let sequence = 0;
  const options = { currentRepo: () => active, isOffline: () => offline, retry: repo => calls.push(repo),
    setTimer: (fn, delay) => { const id = ++sequence; pending.set(id, fn); delays.push(delay); return id; },
    clearTimer: id => pending.delete(id) };
  const recovery = createRecovery(options);
  const fire = () => { const [id, callback] = pending.entries().next().value; pending.delete(id); callback(); };
  return { recovery, pending, delays, calls, options, fire, active: value => { active = value; }, offline: value => { offline = value; } };
}
const f = fixture();
for (let i = 0; i < 1000; i++) f.recovery.schedule('demo');
check(f.pending.size === 1 && f.delays.join() === '1000', 'error bursts use one timer and start recovery at one second');
for (let i = 0; i < 7; i++) { f.fire(); f.recovery.schedule('demo'); }
check(f.delays.join() === '1000,2000,4000,8000,16000,30000,30000,30000', 'persistent outages back off without an infinite hot loop');
f.recovery.success('demo'); check(f.pending.size === 0, 'successful synchronization cancels recovery');
f.recovery.schedule('demo'); check(f.delays.at(-1) === 1000, 'a new outage starts a fresh retry sequence');
f.offline(true); f.fire(); check(f.calls.length === 7, 'queued recovery never runs in Offline mode');
f.offline(false); f.recovery.reset(); f.recovery.schedule('demo'); f.active('other'); f.fire();
check(f.calls.length === 7, 'stale timer cannot synchronize a previously selected project');
f.active('demo'); f.recovery.reset(); f.recovery.schedule('demo');
const late = [...f.pending.values()][0]; f.recovery.reset(); late();
check(f.calls.length === 7 && f.pending.size === 0, 'cancelled callback remains inert even if it was already dispatched');
f.recovery.schedule('demo', 1); check(f.delays.at(-1) === 1000, 'retry delay has a safe lower bound');
f.recovery.reset(); f.recovery.schedule('demo', 999999); check(f.delays.at(-1) === 30000, 'retry delay is bounded above');
f.recovery.dispose(); f.recovery.schedule('demo'); check(f.pending.size === 0, 'shutdown retains no retry timer');

const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
const start = main.indexOf('const netHealth = new Map();'), end = main.indexOf('\n/**', main.indexOf('function noteNetResult(', start));
const integration = fixture(); let wall = 1000, calendar = 1000, renewing = false;
const health = vm.runInNewContext(main.slice(start, end) + '\n({noteNetResult,netReady,recovery:coordinationRecovery});', {
  activeRepo: 'demo', Date: { now: () => calendar }, performance: { now: () => wall }, pollActiveRepo: () => integration.calls.push('poll'),
  authenticationNotices: { pending: () => renewing },
  require: name => name === './coordination-recovery' ? { createRecovery: options => createRecovery({ ...options,
    setTimer: integration.options.setTimer, clearTimer: integration.options.clearTimer }) } :
    { coordinationMode: { isOffline: () => false } },
});
health.noteNetResult('demo', { hasRemote: true, synchronized: false });
check(!health.netReady('demo') && integration.delays.at(-1) === 1000, 'real main-process transport failure arms early recovery');
calendar -= 300000; wall += 1000; integration.fire();
check(health.netReady('demo') && integration.calls.length === 1, 'a backwards system-clock jump cannot postpone the monotonic retry');
renewing = true;
check(!health.netReady('demo') && !health.netReady('other'), 'quiet credential renewal pauses competing background helpers across projects');
renewing = false;
check(health.netReady('demo'), 'normal network polling resumes after credential renewal');
health.recovery.schedule('demo');
health.noteNetResult('demo', { hasRemote: true, fetched: true, synchronized: true });
check(integration.pending.size === 1, 'network success alone does not reset an unfinished local recovery');
health.recovery.success('demo');
check(integration.pending.size === 0, 'complete verified recovery clears the main-process retry');
health.noteNetResult('demo', { hasRemote: true, synchronized: false, access: { state: 'denied' } });
check(integration.pending.size === 0, 'authorization failures never enter the fast retry loop');
check(main.includes('coordinationRecovery.reset();') && main.includes('coordinationRecovery.dispose();'), 'offline, project switches and shutdown own recovery cleanup');

// Compare the old and new actual GitStore on a disposable repository. No team remote.
const cp = require('child_process'), originalSpawn = cp.spawnSync;
let calls = [];
cp.spawnSync = (...args) => { if (args[0] === 'git') calls.push(args[1]); return originalSpawn(...args); };
const { GitStore } = require('../../scripts/gitstore');
class EagerSnapshotStore extends GitStore {
  reconcile() {
    this._invalidate();
    // The old-mode baseline must not inherit either new immutable cache.
    this._treeReads.clear(); this._treeReadEntries=0; this._treeReadBytes=0;
    this._blobCacheId = 'eager-baseline-' + (this._baselineGeneration = (this._baselineGeneration || 0) + 1);
    return super.reconcile();
  }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cache-'));
const git = args => { const r = originalSpawn('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 }); assert.equal(r.status, 0, 'fixture Git command succeeds'); return r.stdout.trim(); };
try {
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(root, 'work.txt'), 'keep local bytes\n');
  const cfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' };
  const writer = new GitStore(root, cfg); writer.ensureBranch({ allowFetch: false });
  const record = (owner, age = 0) => JSON.stringify({ path: 'Shared.asset', owner, status: 'active',
    createdAt: new Date(Date.now() - age).toISOString(), updatedAt: new Date(Date.now() - age).toISOString() });
  const first = writer.write([{ path: 'locks/demo.json', content: record('DemoPeer#1') }], 'connector: fixture');
  git(['update-ref', writer.remoteRef, first]);
  const before = new EagerSnapshotStore(root, cfg), after = new GitStore(root, cfg);
  function measure(store) {
    store.reconcile(); store.read('locks/demo.json'); calls = [];
    const started = performance.now();
    for (let n = 0; n < 3; n++) { store.reconcile(); check(!!store.read('locks/demo.json'), 'idle sync retains the actual lock'); }
    return { processes: calls.length, treeReads: calls.filter(argv => argv.includes('ls-tree')).length,
      blobBatches: calls.filter(argv => argv.includes('--batch')).length, ms: Math.round(performance.now() - started) };
  }
  const old = measure(before), current = measure(after);
  check(old.treeReads === 3 && current.treeReads === 0 && current.blobBatches === 0, 'unchanged sync no longer rereads registry trees or blobs');
  check(current.processes <= old.processes - 6, 'three idle polls remove at least six actual Git processes');
  console.log('REGISTRY_CACHE_BENCHMARK ' + JSON.stringify({ polls: 3, before: old, after: current }));
  const second = writer.write([{ path: 'locks/demo.json', content: record('DemoPeer#2') }], 'connector: fixture');
  after._snap.at -= 1000;
  check(JSON.parse(after.read('locks/demo.json')).owner === 'DemoPeer#2', 'a moved local ref invalidates cached ownership');
  check(after.resetLocal(first) && JSON.parse(after.read('locks/demo.json')).owner === 'DemoPeer#1', 'explicit rollback immediately invalidates its snapshot too');
  // A local contender with an earlier filesystem/claim date cannot steal a confirmed
  // remote incumbent. Reconcile ownership by the leased remote record, not wall clocks.
  const contender = writer.write([{ path: 'locks/demo.json', content: record('DemoContender#3', 240000) }], 'connector: fixture');
  git(['update-ref', writer.remoteRef, first]); after.reconcile();
  check(JSON.parse(after.read('locks/demo.json')).owner === 'DemoPeer#1', 'earlier local timestamp cannot override the confirmed remote owner');
  check(fs.readFileSync(path.join(root, 'work.txt'), 'utf8') === 'keep local bytes\n', 'cache, reconciliation and recovery preserve working-tree bytes');
} finally { cp.spawnSync = originalSpawn; fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
console.log('ALL PASS: coordination recovery ' + checks + ' checks');
