'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os');
const { createCheckpoints } = require('../build/release-checkpoints');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-release-checkpoints-'));
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const rejects = (fn, label) => { assert.throws(fn, undefined, label); checks++; };
try {
  fs.writeFileSync(path.join(root, 'artifact'), 'aaaa');
  fs.writeFileSync(path.join(root, 'fixture'), 'test');
  fs.writeFileSync(path.join(root, 'runtime'), 'node');
  const state = { commit: 'a'.repeat(40), baseline: 'b'.repeat(40) };
  const options = { inputs: ['artifact', 'fixture'], runtime: path.join(root, 'runtime'), report() {} };
  let calls = 0, result = { status: 0 };
  const factory = () => createCheckpoints(root, '1.2.3', { ...options, execute() { calls++; return result; } });
  const ledger = factory();
  rejects(() => ledger.run('core', 'node', []), 'qualification cannot start without frozen inputs');
  ledger.save(state);
  check(ledger.run('core', 'node', ['test'], { env: { TEST: '1' } }).status === 0 && calls === 1, 'first gate runs');
  const resumed = factory();
  check(resumed.restore().commit === state.commit, 'restores exact frozen source identity');
  check(resumed.run('core', 'node', ['test'], { env: { TEST: '1' } }).reused && calls === 1, 'unchanged successful gate survives a process restart');
  resumed.run('core', 'node', ['different'], { env: { TEST: '1' } });
  check(calls === 2, 'changed command arguments require execution');
  resumed.run('core', 'node', ['different'], { env: { TEST: '2' } });
  check(calls === 3, 'changed test environment requires execution');
  result = { status: 1 };
  resumed.run('failed', 'node', []); resumed.run('failed', 'node', []);
  check(calls === 5, 'failed gates are never cached');
  result = { status: 0, error: Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }) };
  resumed.run('timeout', 'node', []); resumed.run('timeout', 'node', []);
  check(calls === 7, 'timeout cannot masquerade as successful completion');
  result = { status: 0, signal: 'SIGTERM' };
  resumed.run('signal', 'node', []); resumed.run('signal', 'node', []);
  check(calls === 9, 'interrupted child is not cached');
  result = { status: 0 };
  const before = fs.statSync(path.join(root, 'artifact'));
  fs.writeFileSync(path.join(root, 'artifact'), 'bbbb');
  fs.utimesSync(path.join(root, 'artifact'), before.atime, before.mtime);
  rejects(() => factory().restore(), 'same-size artifact mutation with restored timestamp invalidates all evidence');
  rejects(() => resumed.verify(), 'mutation during qualification blocks publication');
  fs.writeFileSync(path.join(root, 'artifact'), 'aaaa');
  fs.writeFileSync(path.join(root, 'fixture'), 'evil');
  rejects(() => factory().restore(), 'test fixture mutation invalidates evidence');
  fs.writeFileSync(path.join(root, 'fixture'), 'test');
  fs.writeFileSync(path.join(root, 'runtime'), 'fake');
  rejects(() => factory().restore(), 'changed executable invalidates evidence');
  fs.writeFileSync(path.join(root, 'runtime'), 'node');
  fs.unlinkSync(path.join(root, 'artifact'));
  rejects(() => factory().restore(), 'missing artifact fails closed');
  fs.writeFileSync(path.join(root, 'artifact'), 'aaaa');
  rejects(() => createCheckpoints(root, '../bad', options), 'version cannot escape the cache');
  const malformed = path.join(root, '.cache/release-checkpoints-1.2.3/frozen.json');
  fs.writeFileSync(malformed, '{private invalid value');
  try { factory().restore(); assert.fail('malformed state accepted'); }
  catch (e) { check(e.message === 'Malformed release checkpoint', 'malformed checkpoint does not echo file contents'); }

  // Exercise actual child execution, not just the receipt protocol doubles.
  const real = createCheckpoints(root, '1.2.4', options);
  real.save(state);
  const output = path.join(root, 'child-runs');
  const argv = ['-e', 'require("fs").appendFileSync(process.argv[1],"x")', output];
  check(real.run('actual-child', process.execPath, argv, { windowsHide: true }).status === 0, 'real child completes');
  const realResume = createCheckpoints(root, '1.2.4', options);
  realResume.restore();
  check(realResume.run('actual-child', process.execPath, argv, { windowsHide: true }).reused &&
    fs.readFileSync(output, 'utf8') === 'x', 'real child is not executed twice after resume');
  realResume.verify(); checks++;
  const changedSource = createCheckpoints(root, '1.2.4', options);
  changedSource.save({ ...state, commit: 'c'.repeat(40) });
  check(!changedSource.run('actual-child', process.execPath, argv, { windowsHide: true }).reused &&
    fs.readFileSync(output, 'utf8') === 'xx', 'new source identity cannot reuse old successful checks');
  const outside = path.join(root, 'outside'), alias = path.join(root, 'alias'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'artifact'), 'aaaa');
  fs.symlinkSync(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
  rejects(() => createCheckpoints(root, '1.2.5', { ...options, inputs: ['alias/artifact'] }).save(state),
    'redirected ancestor cannot supply qualification bytes');
  fs.unlinkSync(alias);
  const mutating = createCheckpoints(root, '1.2.6', { ...options, execute() {
    fs.writeFileSync(path.join(root, 'artifact'), 'bbbb'); return { status: 0 };
  } });
  mutating.save(state);
  rejects(() => mutating.run('changed-during-run', 'node', []), 'a passing child cannot certify modified inputs');
  fs.writeFileSync(path.join(root, 'artifact'), 'aaaa');
  const afterMutation = createCheckpoints(root, '1.2.6', { ...options, execute() { return { status: 0 }; } });
  afterMutation.restore();
  check(!afterMutation.run('changed-during-run', 'node', []).reused, 'restoring old bytes cannot reuse an invalid passing run');

  // Suite receipts: a suite is skipped only while everything it reaches stays the same.
  // A receipt that outlives a change would ship untested code.
  const { createReceipts } = require('./suite-receipts');
  const repo = path.join(root, 'repo'), trace = path.join(root, 'reads'), put = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true }); fs.writeFileSync(path.join(repo, file), value);
  };
  put('desktop/package.json', '{"version":"1.2.3"}'); put('desktop/package-lock.json', '{"version":"1.2.3",\r\n"deps":1}');
  put('desktop/test/demo.test.js', "require('../src/main/one')"); put('desktop/src/main/one.js', "if(rare)require('./two');'NOTES.md'"); put('NOTES.md', '1');
  put('desktop/src/main/two.js', '1'); put('desktop/src/main/other.js', '1'); put('desktop/src/main/data.json', '1');
  const suites = (env = {}) => createReceipts(repo, { env, machine: 'test' });
  const reads = { demo: ['R desktop/test/demo.test.js', 'R desktop/src/main/one.js', 'R desktop/src/main/data.json', 'D desktop/src/main'] };
  const pass = (lines = reads.demo, env, during = () => {}) => {
    const r = suites(env), started = r.begin(); during();
    fs.writeFileSync(trace, lines.map(line => line.slice(0, 2) + (path.isAbsolute(line.slice(2)) ? line.slice(2) : path.join(repo, line.slice(2)))).join('\n') + '\n');
    return r.save('demo', started, trace, 'ok');
  };
  const reused = env => !!suites(env).find('demo');
  check(!reused() && pass() && reused(), 'a passed suite is reused while nothing changed');
  put('desktop/package.json', '{"version":"1.2.4"}'); put('desktop/package-lock.json', '{"version":"1.2.4",\n"deps":1}');
  put('desktop/src/main/other.js', '2'); put('NOTES.md', '2');
  check(reused(), 'a version bump, rewritten line endings, new release notes and an unrelated module keep the receipt');
  for (const [file, label] of [['desktop/src/main/two.js', 'a module only another branch loads'], ['desktop/src/main/data.json', 'a file that was read but never named'],
    ['desktop/test/demo.test.js', 'the suite itself'], ['desktop/package-lock.json', 'a dependency change'], ['desktop/src/main/added.js', 'a new file in a listed folder']]) {
    put(file, file.endsWith('demo.test.js') ? "require('../src/main/one');2" : '{"deps":2}');
    check(!reused() && pass() && reused(), label + ' reruns the suite');
  }
  check(!reused({ GC_TEST_COORDINATION_ENGINE: repo }) && !reused({ GC_TEST_FRESH: '1' }),
    'a source pass never stands in for the packaged build, and a fresh run can be forced');
  const build = path.join(root, 'build'), packaged = { GC_TEST_SAFETY_MAIN_DIR: build };
  check(pass(['R desktop/test/demo.test.js', 'R ' + path.join(build, 'other.js')], packaged) && reused(packaged), 'a packaged pass is reused');
  put('desktop/src/main/other.js', '3');
  check(!reused(packaged), 'a packaged copy counts as its source');
  check(!pass(reads.demo, {}, () => put('desktop/src/main/one.js', "require('./two');1")) && !reused(), 'an edit made while a suite runs leaves no receipt');
  check(!pass([]) && !reused(), 'a suite whose reads were not traced leaves no receipt');
  console.log('ALL PASS: release checkpoints ' + checks + ' checks; exact-input reuse, failures, tampering and real child resume');
} finally {
  if (path.dirname(root) !== fs.realpathSync(os.tmpdir()) || !path.basename(root).startsWith('gc-release-checkpoints-')) throw Error('Unsafe checkpoint fixture cleanup');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// Parallel groups: each keeps its own receipt; a failed sibling reruns alone after --resume.
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-release-checkpoints-'));
  try {
    fs.writeFileSync(path.join(dir, 'artifact'), 'aaaa');
    fs.writeFileSync(path.join(dir, 'runtime'), 'node');
    const opts = { inputs: ['artifact'], runtime: path.join(dir, 'runtime'), report() {} };
    const node = process.execPath, ok = ['-e', 'console.log("fine")'], bad = ['-e', 'process.exit(3)'];
    const first = createCheckpoints(dir, '2.0.0', opts); first.save({ commit: 'c'.repeat(40) });
    const one = await first.runParallel([{ id: 'good', command: node, args: ok }, { id: 'bad', command: node, args: bad }]);
    check(one.find(r => r.id === 'good').status === 0 && one.find(r => r.id === 'bad').status === 3, 'parallel checks report their own exit codes');
    const again = createCheckpoints(dir, '2.0.0', opts); again.restore();
    const two = await again.runParallel([{ id: 'good', command: node, args: ok }, { id: 'bad', command: node, args: ok }]);
    check(two.find(r => r.id === 'good').reused && !two.find(r => r.id === 'bad').reused, 'only the failed parallel check runs again');
    console.log('ALL PASS: release checkpoints parallel ' + checks + ' checks');
  } finally {
    if (path.dirname(dir) !== fs.realpathSync(os.tmpdir()) || !path.basename(dir).startsWith('gc-release-checkpoints-')) throw Error('Unsafe checkpoint fixture cleanup');
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
