'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const native = cp.spawnSync;
let failure = null, calls = [];
cp.spawnSync = function (command, args, options) {
  calls.push(args);
  const refusal = failure?.(args);
  return refusal || native.apply(this, arguments);
};
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(base, 'gitstore'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-write-failure-'));
const git = args => {
  const r = native('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(r.status, 0, 'synthetic Git setup'); return r.stdout.trim();
};
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
try {
  git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'DemoUser']);
  git(['config', 'user.email', 'demo@example.invalid']); git(['commit', '--allow-empty', '-qm', 'Synthetic baseline']);
  const store = new GitStore(root, { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
  store.ensureBranch({ allowFetch: false });
  store.write([{ path: 'locks/demo.json', content: '{"owner":"DemoUser#1","status":"active"}' }], 'Synthetic claim');
  const tip = store.localTip(), entries = store._lsTree(tip);
  for (const operation of ['write', 'union', 'commit']) {
    const command = operation === 'commit' ? 'commit-tree' : 'write-tree';
    for (const kind of ['timeout', 'io', 'empty', 'invalid']) {
      calls = [];
      failure = args => args.includes(command) ? kind === 'timeout' || kind === 'io'
        ? { status: null, stdout: '', stderr: '', error: Object.assign(new Error('Synthetic process failure'), { code: kind === 'timeout' ? 'ETIMEDOUT' : 'EIO' }) }
        : { status: 0, stdout: kind === 'empty' ? '' : 'invalid\n', stderr: '' } : null;
      try {
        assert.throws(() => operation === 'union' ? store._buildTree(entries)
          : store.write([{ path: 'presence/demo.json', content: '{"owner":"DemoUser#1"}' }], 'Synthetic failed write'),
        { code: kind === 'timeout' ? 'GIT_PROCESS_TIMEOUT' : 'COORDINATION_WRITE_UNVERIFIED', command }); checks++;
      } finally { failure = null; }
      check(!calls.some(args => args.includes('ls-tree') && !args.at(-1)), 'failed write never reads an empty revision');
      check(!calls.some(args => args.includes(operation === 'commit' ? 'update-ref' : 'commit-tree')),
        'failed object never advances to the next publication step');
      check(store.localTip() === tip && store._lsTree(tip).get('locks/demo.json').sha === entries.get('locks/demo.json').sha,
        'failed write preserves the complete previous registry');
      check(!fs.readdirSync(path.join(root, '.git')).some(name => name.startsWith('cc-index-')), 'failed private index is released');
    }
  }
  calls = [];
  failure = args => args.includes('read-tree') ? { status: 1, stdout: '', stderr: 'Synthetic index read failure' } : null;
  try { assert.throws(() => store._buildTree(entries), /read-tree/); checks++; }
  finally { failure = null; }
  check(!calls.some(args => args.includes('write-tree') || args.includes('update-index')), 'a failed base index stops before later writes');
  check(store._buildTree(new Map()).length >= 40, 'a valid empty tree still works');
  check(store.write([{ path: 'presence/demo.json', content: '{"owner":"DemoUser#1"}' }], 'Synthetic recovery') !== tip,
    'a later healthy write recovers without a reset');
  console.log('ALL PASS: registry write failure ' + checks + ' checks');
} finally {
  cp.spawnSync = native;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
