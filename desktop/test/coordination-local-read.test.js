'use strict';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm'), cp = require('child_process');
const originalSpawn = cp.spawnSync;
let fakeSpawn = null, checks = 0;
cp.spawnSync = (...args) => fakeSpawn ? fakeSpawn(...args) : originalSpawn(...args);
const util = require('../../scripts/util');
const { CODE, localReadFailure } = require('../src/main/coordination-read-error');
const { createCoordinationPushTracker, coordinationFailureResult } = require('../src/main/coordination-publish-state');
const oid = 'a'.repeat(40), tree = ['ls-tree', '-r', '-z', oid];
const timedOut = encoding => ({ status: null, stdout: encoding ? 'partial' : Buffer.from('partial'), stderr: '', error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) });
const passed = encoding => ({ status: 0, stdout: encoding ? 'complete\0' : Buffer.from('complete\0'), stderr: '' });
function check(value, label) { assert(value, label); checks++; }
function simulate(fn, respond, options = { defaultTimeoutMs: 5000, treeReadRetryTimeoutMs: 10000, throwOnTimeout: true }) {
  const calls = [], restore = util.configureGitExecution(options);
  fakeSpawn = (command, args, opts) => { calls.push({ command, args, opts }); return respond(calls.length, opts); };
  try { return fn(calls); } finally { fakeSpawn = null; restore(); }
}

simulate(calls => {
  const r = util.withGitDeadline(20000, () => util.runGit(tree, { cwd: 'fixture', env: { GIT_TEST_MARKER: 'same' } }));
  check(r.ok && r.stdout === 'complete\0', 'one transient tree timeout recovers without retaining partial output');
  check(calls.length === 2 && calls[0].opts.timeout === 5000 && calls[1].opts.timeout === 10000, 'five-second first attempt and one bounded ten-second retry');
  check(JSON.stringify(calls[0].args) === JSON.stringify(calls[1].args) && calls[0].opts.env === calls[1].opts.env && calls[1].opts.cwd === 'fixture', 'retry uses the identical immutable object, environment and cwd');
}, (attempt, opts) => attempt === 1 ? timedOut(opts.encoding) : passed(opts.encoding));
simulate(calls => {
  const r = util.runGitBuffer(tree);
  check(r.ok && r.stdout.equals(Buffer.from('complete\0')) && calls.length === 2, 'binary path also discards incomplete timed-out bytes');
}, (attempt, opts) => attempt === 1 ? timedOut(opts.encoding) : passed(opts.encoding));
simulate(calls => {
  assert.throws(() => util.runGit(tree), error => error.code === 'GIT_PROCESS_TIMEOUT' && error.command === 'ls-tree' && error.timeoutMs === 10000);
  check(calls.length === 2, 'persistent tree stalls fail closed after exactly two attempts');
}, (_attempt, opts) => timedOut(opts.encoding));
for (const argv of [['push', 'origin'], ['fetch', 'origin'], ['update-ref', 'refs/demo', oid], ['commit', '-m', 'demo'],
  ['hash-object', '-w', '--stdin'], ['ls-tree', '-r', '-z', 'HEAD'], ['ls-tree', '-r', '-z', oid + ';'], ['ls-tree', '-r', '--name-only', oid], ['cat-file', '--batch']]) {
  simulate(calls => {
    assert.throws(() => util.runGit(argv), { code: 'GIT_PROCESS_TIMEOUT' });
    check(calls.length === 1, 'never replay writes/network/ref-based or unsupported commands');
  }, (_attempt, opts) => timedOut(opts.encoding));
}
simulate(calls => {
  const r = util.runGit(tree);
  check(!r.ok && calls.length === 1, 'ordinary Git failures are not retried');
}, (_attempt, opts) => ({ ...passed(opts.encoding), status: 128, stderr: 'missing object' }));
simulate(calls => {
  assert.throws(() => util.runGit(tree), { code: 'GIT_PROCESS_TIMEOUT' });
  check(calls.length === 1 && calls[0].opts.timeout === 4000, 'CLI/hook callers do not inherit desktop retry policy');
}, (_attempt, opts) => timedOut(opts.encoding), { defaultTimeoutMs: 4000, throwOnTimeout: true });

const now = Date.now;
let wall = 1000;
try {
  Date.now = () => wall;
  simulate(calls => {
    util.withGitDeadline(7000, () => util.runGit(tree));
    check(calls.length === 2 && calls[1].opts.timeout === 2000, 'retry cannot extend the shared request deadline');
  }, (attempt, opts) => { if (attempt === 1) { wall += 5000; return timedOut(opts.encoding); } return passed(opts.encoding); });
  simulate(calls => {
    assert.throws(() => util.withGitDeadline(5000, () => util.runGit(tree)), { code: 'GIT_DEADLINE_EXPIRED' });
    check(calls.length === 1, 'exhausted request budget prevents a second launch');
  }, (_attempt, opts) => { wall += 5000; return timedOut(opts.encoding); });
} finally { Date.now = now; }

const lowLevel = Object.assign(new Error('raw diagnostic ' + oid), { code: 'GIT_PROCESS_TIMEOUT', command: 'ls-tree', timeoutMs: 10000 });
check(localReadFailure(lowLevel) === null, 'a network worker timeout is never labelled local');
const safe = localReadFailure(lowLevel, true);
check(safe.errorCode === CODE && safe.command === 'ls-tree' && safe.timeoutMs === 10000 && !JSON.stringify(safe).includes(oid), 'local classification carries safe command/time but never raw argv or object id');
check(!localReadFailure({ code: 'ENOENT' }, true), 'unrelated failures keep their own diagnosis');
const stripped = localReadFailure({ code: CODE, command: 'secret/argument', timeoutMs: Infinity, stderr: 'secret' });
check(!stripped.command && !stripped.timeoutMs && !stripped.stderr, 'malformed and private diagnostic fields are excluded');
const localError = Object.assign(new Error(safe.error), safe, { code: CODE });
const tracker = createCoordinationPushTracker(3);
const failure = coordinationFailureResult(localError);
check(failure.syncIssue === 'local-read-timeout' && failure.synchronized === false, 'failed local read is never a successful synchronization');
check(tracker.note('fixture', failure).localReadTimeout, 'poll shows the local warning instead of a network/auth warning');
check(tracker.note('fixture', failure) === null, 'repeated local failures do not flood notifications');
tracker.note('fixture', { synchronized: true });
check(tracker.note('fixture', failure).localReadTimeout, 'a new failure after verified recovery is visible');
for (let n = 0; n < 9; n++) tracker.note('fixture-' + n, failure);
check(tracker.size === 3, 'diagnostic tracking stays bounded across repositories');

const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
const start = main.indexOf('function noteCoordinationError('), end = main.indexOf('\nlet polling', start);
const net = [], notices = [];
const report = vm.runInNewContext(main.slice(start, end) + '\nnoteCoordinationError;', {
  coordinationFailureResult, noteNetResult: (...args) => net.push(args), notePushRefused: (...args) => notices.push(args),
  coordinationRecovery: { schedule() {} },
});
report('fixture', localError);
check(net.length === 0 && notices.length === 1 && notices[0][1].syncIssue === 'local-read-timeout', 'local failures do not increase network backoff');
report('fixture', new Error('network failure'));
check(net.length === 1 && notices.length === 2 && !notices[1][1].syncIssue, 'real unclassified/network errors keep the previous safe sync-failure path');
const { modelReadError } = require('../src/main/git-model-read');
report('fixture', modelReadError(['status'], { aborted: true, stderr: 'git command cancelled' }));
check(net.length === 1 && notices.length === 2, 'deliberately cancelled status does not warn about locks or increase network backoff');
for (const error of [modelReadError(['status'], { timedOut: true }), Object.assign(new Error('network abort'), { aborted: true })]) {
  check(coordinationFailureResult(error)?.synchronized === false, 'a timeout or unrelated abort is not silently treated as write-barrier cancellation');
}

async function stageReadRoundTrip() {
  const os = require('os'), svc = require('../src/main/git-service');
  const { createAutomaticCoordination } = require('../src/main/automatic-coordination');
  const temporaryRoot = path.resolve(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(temporaryRoot, 'stage-coordination-'));
  let automatic;
  const wait = ms => new Promise(done => setTimeout(done, ms));
  async function until(condition) {
    const deadline = performance.now() + 5000;
    while (!condition()) { if (performance.now() > deadline) throw Error('Stage coordination fixture deadline'); await wait(5); }
  }
  try {
    const initialized = originalSpawn('git', ['init', '-q'], { cwd: directory, windowsHide: true, encoding: 'utf8' });
    assert.equal(initialized.status, 0, 'fixture Git initialization failed');
    fs.writeFileSync(path.join(directory, 'Held.asset'), 'held\n');
    fs.writeFileSync(path.join(directory, 'Free.asset'), 'free\n');
    const errors = [], claims = [], before = { net: net.length, notices: notices.length };
    let ensured = 0;
    automatic = createAutomaticCoordination({
      delayMs: 1, isOffline: () => false, status: repo => svc.status(repo),
      ensure: async () => { ensured++; },
      lockMap: async () => ({ 'Held.asset': { state: 'busy', owner: 'DemoPeer#2' } }),
      claim: async (_repo, paths) => { claims.push(paths); return { ok: true }; },
      onError: (_repo, error) => { errors.push(error); report('fixture', error); },
    });
    await svc.withRepoWriteBarrier(directory, async () => {
      automatic.setRepo(directory);
      await until(() => errors.length === 1);
      check(errors[0].code === 'GIT_MODEL_READ_TRANSIENT' && errors[0].aborted === true, 'real Stage write barrier deliberately cancels the automatic local status read');
      check(ensured === 0 && claims.length === 0, 'cancelled reads cannot turn into empty/free locks or publish claims');
      check(net.length === before.net && notices.length === before.notices, 'real automatic coordination cancellation leaves network health and notices untouched');
    });
    automatic.request(directory);
    await until(() => claims.length === 1);
    check(ensured === 1 && claims[0].length === 1 && claims[0][0] === 'Free.asset', 'after Stage the next request reads fresh status and still excludes the foreign locked file');
  } finally {
    automatic?.dispose();
    if (path.dirname(path.resolve(directory)) !== temporaryRoot || fs.lstatSync(directory).isSymbolicLink()) throw Error('Unsafe Stage fixture cleanup');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function ipcRoundTrip() {
  const { LockService } = require('../src/main/lock-service');
  const saved = LockService.summary;
  const handlers = new Map(), repo = path.resolve('fixture-repo');
  const { registerIpc } = require('../src/main/ipc');
  registerIpc({ handle: (name, fn) => handlers.set(name, fn) }, { repoManager: { repos: [{ path: repo }] }, isTrustedSender: () => true });
  try {
    LockService.summary = () => Promise.reject(localError);
    const result = await handlers.get('lock:summary')({}, { repo });
    check(!result.ok && result.errorCode === CODE && result.transient && result.timedOut && result.command === 'ls-tree', 'real IPC preserves the typed local failure and never substitutes empty/free locks');
    check(result.error === safe.error && !JSON.stringify(result).includes(oid), 'IPC exposes only a safe local timeout message');
  } finally { LockService.summary = saved; }
}
async function workerRoundTrip() {
  const os = require('os'), crypto = require('crypto'), { Worker } = require('worker_threads');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'coordination-read-'));
  const git = args => {
    const result = originalSpawn('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.equal(result.status, 0, 'fixture Git command failed');
    return result.stdout.trim();
  };
  let worker;
  try {
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.name', 'DemoUser']); git(['config', 'user.email', 'demo@example.com']);
    fs.writeFileSync(path.join(directory, 'shared.prefab'), 'base\n');
    git(['add', '.']); git(['commit', '-qm', 'Demo fixture']);
    const eng = require('../src/main/engine');
    const { core } = require('../src/main/lock-core');
    core.init(directory, { owner: 'DemoViewer#1' });
    const cfg = eng.config.loadConfig(directory), store = new eng.gitstore.GitStore(directory, cfg);
    const record = { path: 'shared.prefab', owner: 'DemoPeer#2', status: 'active', mode: 'file',
      escalated: true, branch: 'main', updatedAt: new Date().toISOString() };
    store.write([{ path: eng.locks.lockStorePath(record.path), content: JSON.stringify(record) }], 'Demo lock');
    const before = { registry: git(['rev-parse', 'refs/claude-connector/registry']), head: git(['rev-parse', 'HEAD']),
      index: crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, '.git/index'))).digest('hex') };
    const workerCode = `
      const {parentPort,workerData}=require('worker_threads'),cp=require('child_process');
      const original=cp.spawnSync,send=parentPort.postMessage.bind(parentPort);
      let trees=0, mode=workerData.mode;
      parentPort.postMessage=message=>send({...message,testTrees:trees});
      parentPort.on('message',message=>{if(message.testRecover)mode='healthy';});
      cp.spawnSync=(command,args,options)=>{
        const argv=args.slice(2);
        const readConfig=argv[0]==='config'&&(argv.length===2||['--get','--get-all','--get-regexp','--list'].includes(argv[1]));
        if(command!=='git'||!(['rev-parse','rev-list','cat-file','ls-tree','for-each-ref'].includes(argv[0])||readConfig||(argv[0]==='remote'&&argv[1]==='get-url')||(argv[0]==='symbolic-ref'&&argv.length<=3)))throw Error('Read fixture refused a mutation');
        if(argv[0]==='ls-tree'){
          trees++;
          if(mode==='persistent'||(mode==='once'&&trees===1))return {status:null,stdout:'incomplete',stderr:'',error:Object.assign(Error('fixture timeout'),{code:'ETIMEDOUT'})};
        }
        return original(command,args,options);
      };
      require(workerData.gitstore).GitStore.prototype._looseObject=()=>null; // every read asks Git
      require(workerData.entry);
    `;
    for (const mode of ['once', 'persistent']) {
      worker = new Worker(workerCode, { eval: true, workerData: { mode, lane: 'read', gitstore: path.resolve(__dirname, '../../scripts/gitstore.js'), entry: path.resolve(__dirname, '../src/main/lock-worker.js') } });
      let sequence = 0;
      const call = recover => new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Read worker test deadline exceeded')), 10000);
        const message = reply => { clearTimeout(timer); worker.off('error', error); resolve(reply); };
        const error = err => { clearTimeout(timer); worker.off('message', message); reject(err); };
        worker.once('message', message); worker.once('error', error);
        worker.postMessage({ id: ++sequence, op: 'lockMap', args: [directory], testRecover: recover });
      });
      const first = await call(false);
      if (mode === 'once') {
        check(first.ok && first.testTrees === 2 && first.data['shared.prefab'].state === 'busy', 'actual worker recovers its tree read and preserves foreign Full Lock');
      } else {
        check(!first.ok && first.testTrees === 2 && first.errorCode === CODE && first.command === 'ls-tree' && first.timeoutMs === 10000, 'actual worker bounds a persistent tree failure and preserves structured error');
        const recovered = await call(true);
        check(recovered.ok && recovered.data['shared.prefab'].state === 'busy', 'failed snapshot never caches an empty lock map and the same worker can recover');
      }
      await worker.terminate(); worker = null;
    }
    check(before.registry === git(['rev-parse', 'refs/claude-connector/registry']) && before.head === git(['rev-parse', 'HEAD']) &&
      before.index === crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, '.git/index'))).digest('hex') &&
      fs.readFileSync(path.join(directory, 'shared.prefab'), 'utf8') === 'base\n', 'timeout, retry and recovery never mutate source refs, index, registry or working files');
  } finally {
    if (worker) await worker.terminate();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
async function serviceRoundTrip() {
  const { EventEmitter } = require('events');
  const timers = [], workers = [];
  let hang = false;
  class FakeWorker extends EventEmitter {
    constructor(_entry, options) { super(); this.lane = options.workerData.lane; workers.push(this); }
    unref() {}
    postMessage({ id }) { if (!hang) queueMicrotask(() => this.emit('message', { id, ok: false, ...safe, error: 'raw details must be discarded' })); }
    terminate() { this.terminated = true; queueMicrotask(() => this.emit('exit', 1)); }
  }
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/lock-service.js'), 'utf8'), {
    module, __dirname, require: name => name === 'worker_threads' ? { Worker: FakeWorker } :
      name === './operation-deadline' ? { check() {}, deadlineAt() {} } : name === './repo-access' ? {} :
      name === './engine' ? { coordinationMode: { isOffline: () => false } } :
      name === './coordination-read-error' ? require('../src/main/coordination-read-error') : require(name),
    setTimeout: fn => { const timer = { fn, unref() {} }; timers.push(timer); return timer; }, clearTimeout() {}, queueMicrotask,
  });
  const service = module.exports;
  try {
    const messageError = await service.LockService.lockMap('fixture').catch(error => error);
    check(messageError.code === CODE && messageError.message === safe.error && messageError.command === 'ls-tree' && messageError.transient, 'actual LockService reconstructs a safe typed error instead of losing the worker error code');
    hang = true;
    const first = service.LockService.lockMap('fixture').catch(error => error);
    const second = service.LockService.summary('fixture').catch(error => error);
    timers[1].fn();
    const errors = await Promise.all([first, second]);
    check(errors.every(error => error.code === CODE) && workers[0].terminated, 'read watchdog and every queued request retain the local timeout classification after worker termination');
  } finally { service.dispose(); }
}
stageReadRoundTrip().then(ipcRoundTrip).then(workerRoundTrip).then(serviceRoundTrip).then(() => console.log('ALL PASS: coordination local read ' + checks + ' checks'))
  .catch(error => { console.error(error); process.exitCode = 1; });
