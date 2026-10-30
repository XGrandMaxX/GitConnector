'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const { Worker } = require('worker_threads');
const native = cp.spawnSync;
let intercept = null;
cp.spawnSync = function (command, args, options) {
  if (intercept) intercept(command, args, options);
  return native.apply(this, arguments);
};
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(base, 'gitstore')), locks = require(path.join(base, 'locks'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'registry-integrity-'));
const remote = path.join(temporary, 'server.git'), repo = path.join(temporary, 'author');
const git = (cwd, args, env) => {
  const result = native('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8',
    windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, 'Synthetic Git operation failed: ' + args[0]);
  return result.stdout.trim();
};
let checks = 0, failed = false, stage = 'setup';
const check = (ok, label) => { assert(ok, label); checks++; };
const allocate = () => new Promise((resolve, reject) => {
  const worker = new Worker(`const { parentPort, workerData: d } = require('worker_threads');
    const { GitStore } = require(d.module);
    const store = new GitStore(d.repo, {remote:'origin',syncBranch:'claude-connector',integrationBranch:'main'});
    store._gitDir = d.gitDir; Date.now = () => d.at;
    parentPort.postMessage({pid:process.pid, paths:Array.from({length:100},()=>store._tempIndexPath())});`,
  { eval: true, workerData: { module: path.join(base, 'gitstore.js'), repo, gitDir: path.join(repo, '.git'), at: 1700000000000 } });
  worker.once('message', resolve); worker.once('error', reject);
});
const claim = (file, owner) => ({ path: locks.lockStorePath(file), content: JSON.stringify({ path: file, owner,
  status: 'active', mode: 'file', branch: 'main', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }) });
(async () => {
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  if (process.platform === 'win32') git(remote, ['config', 'core.longpaths', 'true']);
  git(temporary, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.invalid']);
  git(repo, ['commit', '--allow-empty', '-qm', 'Synthetic baseline']); git(repo, ['push', '-q', 'origin', 'main']);
  stage = 'worker allocation';
  const workers = await Promise.all([allocate(), allocate()]);
  check(workers.every(worker => worker.pid === process.pid), 'the fixture uses actual threads sharing the parent PID');
  const allocated = workers.flatMap(worker => worker.paths);
  check(new Set(allocated).size === 200, 'simultaneous fixed-clock worker allocations never share a private index');
  check(allocated.every(file => path.dirname(file) === path.join(repo, '.git')), 'private indices preserve the repository-directory compatibility fallback');

  const cfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', ttlHours: 72 };
  const store = locks.attachIndex(new GitStore(repo, cfg)); store.ensureBranch({ allowFetch: false });
  const foreign = claim('Assets/Foreign.asset', 'DemoPeer#2');
  store.write([foreign], 'Synthetic old snapshot'); check(store.push(15000).ok, 'old synthetic registry is published');
  const old = store.localTip();
  const owned = [claim('Assets/Owned.asset', 'DemoAuthor#1'),
    { path: 'presence/author.json', content: JSON.stringify({ owner: 'DemoAuthor#1', status: 'active', at: new Date().toISOString() }) },
    { path: 'delivery/author.json', content: JSON.stringify({ owner: 'DemoAuthor#1', path: 'Assets/Published.asset', status: 'active' }) }];
  store.write(owned, 'Synthetic own namespaces'); check(store.push(15000).ok, 'complete namespaces start published');
  const full = store.localTip(), initialEntries = store._lsTree(full);
  const initialForeign = initialEntries.get(foreign.path).sha;
  const alternate = store._writeBlobBatch([{ content: 'Synthetic changed foreign bytes' }])[0];
  const allocateIndex = store._tempIndexPath.bind(store), cas = store._casLocal.bind(store);
  for (const kind of ['old-base', 'same-count-oid', 'same-count-mode']) {
    stage = kind;
    let injected = false, attempts = 0, sameCount = false;
    const collision = allocateIndex(); store._tempIndexPath = () => collision;
    store._casLocal = (...args) => { attempts++; return cas(...args); };
    intercept = (command, args, options) => {
      if (command !== 'git' || !args.includes('write-tree') || injected) return;
      injected = true;
      const env = { GIT_INDEX_FILE: options.env.GIT_INDEX_FILE };
      if (kind === 'old-base') git(repo, ['read-tree', old], env);
      else {
        const mode = kind === 'same-count-mode' ? '100755' : '100644';
        const sha = kind === 'same-count-oid' ? alternate : initialForeign;
        git(repo, ['update-index', '--cacheinfo', mode + ',' + sha + ',' + foreign.path], env);
        sameCount = git(repo, ['ls-files', '--stage'], env).split('\n').length === initialEntries.size;
      }
    };
    try {
      assert.throws(() => store.write([{ path: owned[1].path, content: JSON.stringify({ owner: 'DemoAuthor#1', status: 'active', generation: 2 }) }],
        'Synthetic heartbeat'), /temporary index changed/);
    } finally { intercept = null; store._casLocal = cas; store._tempIndexPath = allocateIndex; }
    check(injected && (kind === 'old-base' || sameCount), 'native private-index interference is exercised: ' + kind);
    check(attempts === 0 && store.localTip() === full, 'incomplete output never becomes a local ref CAS candidate: ' + kind);
    check(git(remote, ['rev-parse', store.remotePushRef]) === full, 'server receipt remains unchanged: ' + kind);
    check(!fs.existsSync(collision), 'failed private index is cleaned up: ' + kind);
  }
  const stale = native('git', ['update-ref', store.localRef, old, old], { cwd: repo, encoding: 'utf8', windowsHide: true });
  check(stale.status !== 0 && store.localTip() === full, 'the delayed old writer also loses its original ref CAS');
  check(store.push(15000).ok && owned.every(record => initialEntries.has(record.path)), 'failed writes leave every published namespace intact');

  // A union must reject equal-cardinality corruption too, not merely count rows.
  stage = 'union integrity';
  let injected = false;
  intercept = (command, args, options) => {
    if (command !== 'git' || !args.includes('write-tree') || injected) return;
    injected = true;
    git(repo, ['update-index', '--cacheinfo', '100644,' + alternate + ',' + foreign.path], { GIT_INDEX_FILE: options.env.GIT_INDEX_FILE });
  };
  try { assert.throws(() => store._buildTree(initialEntries), /temporary index changed/); }
  finally { intercept = null; }
  check(injected && store.localTip() === full, 'a same-sized corrupted union is rejected without moving a ref');

  stage = 'concurrent CAS retry';
  const peer = locks.attachIndex(new GitStore(repo, cfg));
  const concurrent = claim('Assets/Concurrent.asset', 'DemoPeer#2');
  let raced = false;
  store._casLocal = (commit, expected) => {
    if (!raced) { raced = true; peer.write([concurrent], 'Synthetic concurrent claim'); }
    return cas(commit, expected);
  };
  try { store.write([{ path: owned[1].path, remove: true }, { path: 'presence/new.json', content: '{"owner":"DemoAuthor#1","status":"active"}' }], 'Synthetic accepted edits'); }
  finally { store._casLocal = cas; }
  check(raced && store._lsTree(store.localTip()).has(concurrent.path), 'a normal lost CAS retries against and preserves the concurrent claim');
  check(store._lsTree(store.localTip()).get(foreign.path).sha === initialForeign, 'accepted edits never change an untouched foreign record');
  check(!store._lsTree(store.localTip()).has(owned[1].path) && store._lsTree(store.localTip()).has('presence/new.json'),
    'requested removals and accepted additions still work after a CAS retry');
  check(store.push(15000).ok, 'the complete verified candidate remains publishable');
  check(git(remote, ['rev-parse', store.remotePushRef]) === store.localTip(), 'native server receipt confirms the complete final snapshot');
  console.log('ALL PASS: registry integrity ' + checks + ' checks');
})().catch(error => {
  failed = true; process.exitCode = 1;
  console.error('Registry integrity failure at ' + stage + ': ' + (error.code || error.name));
  fs.writeFileSync(path.join(temporary, 'diagnostic.json'), JSON.stringify({ stage, name: error.name, message: error.message }));
}).finally(() => {
  intercept = null; cp.spawnSync = native;
  if (!failed) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  else console.log('Synthetic registry integrity fixture retained for diagnostics.');
});
