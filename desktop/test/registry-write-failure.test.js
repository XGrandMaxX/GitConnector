'use strict';
// A registry write that cannot be stored completely must leave the previous registry in
// charge: nothing may point at a snapshot whose parts are missing.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(base, 'gitstore'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-write-failure-'));
const git = args => {
  const r = cp.spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(r.status, 0, 'synthetic Git setup'); return r.stdout.trim();
};
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const native = { openSync: fs.openSync, writeSync: fs.writeSync, renameSync: fs.renameSync };
try {
  git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'DemoUser']);
  git(['config', 'user.email', 'demo@example.invalid']); git(['commit', '--allow-empty', '-qm', 'Synthetic baseline']);
  const store = new GitStore(root, { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
  store.ensureBranch({ allowFetch: false });
  store.write([{ path: 'locks/demo.json', content: '{"owner":"DemoUser#1","status":"active"}' }], 'Synthetic claim');
  const tip = store.localTip(), entries = store._lsTree(tip);
  const fault = code => Object.assign(new Error('Synthetic storage failure'), { code });
  let generation = 0;
  for (const [step, code] of [['openSync', 'EROFS'], ['writeSync', 'ENOSPC'], ['renameSync', 'EIO']]) {
    // 1: the record itself, 2: its folder, 3: the root folder, 4: the snapshot that names them.
    for (const failing of [1, 2, 3, 4]) {
      let seen = 0;
      fs[step] = function(...args) {
        const own = step === 'writeSync' || String(args[0]).includes('tmp_obj_');
        if (own && ++seen === failing) throw fault(code);
        return native[step].apply(fs, args);
      };
      try {
        assert.throws(() => store.write([{ path: 'presence/demo.json', content: JSON.stringify({ owner: 'DemoUser#1', generation: ++generation }) }],
          'Synthetic failed write'), { code: 'COORDINATION_WRITE_UNVERIFIED' }, step + ' ' + failing); checks++;
      } finally { fs[step] = native[step]; }
      check(store.localTip() === tip && store._lsTree(tip).get('locks/demo.json').sha === entries.get('locks/demo.json').sha,
        'failed write preserves the complete previous registry: ' + step + ' ' + failing);
    }
  }
  const objects = store._objects().folder;
  check(!fs.readdirSync(objects, { recursive: true }).some(name => name.includes('tmp_obj_')), 'failed writes leave no temporary files behind');
  check(store.write([{ path: 'presence/demo.json', content: '{"owner":"DemoUser#1"}' }], 'Synthetic recovery') !== tip,
    'a later healthy write recovers without a reset');
  check(git(['ls-tree', '-r', '--name-only', store.localRef]) === 'locks/demo.json\npresence/demo.json', 'Git reads the recovered snapshot');
  console.log('ALL PASS: registry write failure ' + checks + ' checks');
} finally {
  Object.assign(fs, native);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
