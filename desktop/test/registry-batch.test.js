#!/usr/bin/env node
'use strict';

// A real 300-record registry proves Sync's validation/union no longer launches Git
// per record. Corrupt transport cases must abort before changing either registry ref.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const originalSpawnSync = cp.spawnSync;
let calls = [];
let corruptBatch = null;
cp.spawnSync = (command, args, options) => {
  if (command === 'git') calls.push(args);
  const result = originalSpawnSync(command, args, options);
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch') && corruptBatch) {
    return corruptBatch(result, options);
  }
  return result;
};
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(engine, 'gitstore'));
const looseObject = GitStore.prototype._looseObject;
const config = require(path.join(engine, 'config'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'registry-batch-'));
const savedEnvironment = {};
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'GIT_CEILING_DIRECTORIES', 'GIT_ALLOW_PROTOCOL']) savedEnvironment[key] = process.env[key];
Object.assign(process.env, { TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  GIT_CEILING_DIRECTORIES: temporary, GIT_ALLOW_PROTOCOL: 'file' });
function git(repo, args) {
  const result = originalSpawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout.trim();
}
try {
  const repo = path.join(temporary, 'repo');
  git(temporary, ['init', '-q', '-b', 'main', repo]);
  git(repo, ['config', 'user.name', 'registry-batch']);
  git(repo, ['config', 'user.email', 'registry-batch@test.invalid']);
  git(repo, ['commit', '--allow-empty', '-qm', 'seed']);
  const cfg = { ...config.defaults(repo, { lazy: true }), owner: 'batch#1', integrationBranch: 'main' };
  const store = new GitStore(repo, cfg);
  store.ensureBranch({ allowFetch: false });
  const refSnapshot = () => git(repo, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const refsBeforeBlobs = refSnapshot();
  const blobInputs = Array.from({ length: 64 }, (_, i) => ({ content: i === 0
    ? Buffer.from([0, 255, 10, 128, 13, 0])
    : `Запись ${i}: 🎮\r\nblob\nmark :999\ndata 0\n\nreset refs/heads/injected\nfrom :999\n\ndone\n` }));
  calls = [];
  const blobIds = store._writeBlobBatch(blobInputs);
  assert.strictEqual(blobIds.length, 64);
  assert(calls.length <= 1, 'records are stored without a Git process each');
  for (const i of [0, 1, 63]) {
    const actual = originalSpawnSync('git', ['cat-file', 'blob', blobIds[i]], { cwd: repo, windowsHide: true });
    assert.strictEqual(actual.status, 0);
    assert.deepStrictEqual(actual.stdout, Buffer.from(blobInputs[i].content), 'raw byte framing must preserve binary/UTF-8/CRLF');
  }
  assert.strictEqual(refSnapshot(), refsBeforeBlobs, 'storing records must not create or modify any ref');
  assert.throws(() => store._writeBlobBatch([{ content: undefined }]), /content must be text or bytes/);
  const dataView = new DataView(Uint8Array.from([1, 0, 255, 2]).buffer, 1, 2);
  const viewIds = store._writeBlobBatch(Array.from({ length: 64 }, () => ({ content: dataView })));
  assert.deepStrictEqual(originalSpawnSync('git', ['cat-file', 'blob', viewIds[0]], { cwd: repo, windowsHide: true }).stdout,
    Buffer.from([0, 255]), 'typed-array view boundaries must survive storing');
  const stamp = Date.now() - 120000;
  const changes = (updatedAt, generation) => Array.from({ length: 300 }, (_, i) => ({
    path: `locks/record-${String(i).padStart(3, '0')}.json`,
    content: JSON.stringify({ path: `Assets/Item-${i}.asset`, owner: 'batch#1', status: 'active',
      generation, updatedAt: new Date(updatedAt).toISOString() }) + '\n',
  }));
  const a = store.write(changes(stamp, 'older'), 'batch A');
  // Everything below is about answers from Git, as after the folder has been packed.
  GitStore.prototype._looseObject = () => null;
  const cold = new GitStore(repo, cfg);
  calls = [];
  const validateStart = performance.now();
  cold._assertNoFutureRecords(a);
  const validateMs = Math.round(performance.now() - validateStart);
  assert(calls.filter(args => !args.includes('rev-parse')).length <= 3, 'validation must use one commit, one ls-tree and one cat-file batch');
  console.log(`Registry validation: 300 records, ${calls.length} Git processes, ${validateMs}ms`);
  calls=[];store._assertNoFutureRecords(a);
  assert.strictEqual(calls.length,0,'repeated immutable validation reuses verified tree and blob contents');
  const copied=store._lsTree(a),firstEntry=copied.values().next().value;
  copied.clear();assert.strictEqual(store._lsTree(a).size,300,'a caller cannot clear the private tree cache');
  assert(Object.isFrozen(firstEntry),'a caller cannot change cached object IDs or modes');
  const treeA=git(repo,['rev-parse',a+'^{tree}']);
  for(let i=0;i<9;i++){
    const immutable=git(repo,['commit-tree',treeA,'-m','immutable tree fixture '+i]);
    store._lsTree(immutable);
    assert(store._treeReads.size<=6&&store._treeReadEntries<=60000,'tree cache eviction is bounded');
  }
  const uncached=new GitStore(repo,cfg);calls=[];uncached._lsTree('HEAD');uncached._lsTree('HEAD');
  assert.strictEqual(calls.filter(args=>args.includes('ls-tree')).length,2,'symbolic refs are always reread');

  const b = store.write(changes(stamp + 1000, 'newer'), 'batch B');
  const fresh = new GitStore(repo, cfg);
  calls = [];
  const unionStart = performance.now();
  const union = fresh._unionTrees(a, b);
  const unionMs = Math.round(performance.now() - unionStart);
  assert(calls.length <= 8, 'union must not create per-record Git processes');
  assert.strictEqual(calls.filter((args) => args.includes('--batch')).length, 1);
  assert.strictEqual(union, git(repo, ['rev-parse', `${b}^{tree}`]), 'newer JSON timestamps win all 300 conflicts');
  assert.strictEqual(store._unionTrees(b, a), union, 'same-owner LWW result is symmetric');
  console.log(`Registry union: 300 conflicts, ${calls.length} Git processes, ${unionMs}ms`);

  // Real application stores attach the native-hook table to every JSON lock write.
  // The table is derived, so a union always rebuilds it from the records it kept.
  const locks = require(path.join(engine, 'locks'));
  const indexedRepo = path.join(temporary, 'indexed');
  git(temporary, ['init', '-q', '-b', 'main', indexedRepo]);
  git(indexedRepo, ['config', 'user.name', 'registry-batch']);
  git(indexedRepo, ['config', 'user.email', 'registry-batch@test.invalid']);
  git(indexedRepo, ['commit', '--allow-empty', '-qm', 'indexed baseline']);
  const indexedCfg = { ...config.defaults(indexedRepo, { lazy: true }), owner: 'batch#1', integrationBranch: 'main' };
  const indexed = locks.attachIndex(new GitStore(indexedRepo, indexedCfg));
  indexed.ensureBranch({ allowFetch: false });
  const indexSeed = indexed.localTip();
  const claim = (name, updatedAt) => ({ path: locks.lockStorePath(name), content: JSON.stringify({
    path: name, owner: indexedCfg.owner, status: 'active', mode: 'file', branch: 'main',
    updatedAt: new Date(updatedAt).toISOString(),
  }) });
  const left = indexed.write([claim('Assets/Left.asset', stamp)], 'indexed left');
  const updated = indexed.write([claim('Assets/Left.asset', stamp + 1000)], 'indexed update');
  calls = [];
  const reusedTree = indexed._unionTrees(left, updated);
  assert.strictEqual(reusedTree, git(indexedRepo, ['rev-parse', updated + '^{tree}']), 'indexed union must retain the newer lock and exact table');
  git(indexedRepo, ['update-ref', indexed.localRef, indexSeed]); indexed._invalidate();
  const right = indexed.write([claim('Assets/Right.asset', stamp)], 'indexed right');
  calls = [];
  const changedTree = indexed._unionTrees(left, right);
  const changedIndex = git(indexedRepo, ['show', changedTree + ':' + locks.INDEX_PATH]);
  assert(changedIndex.includes('Assets/Left.asset\tbatch#1\tfile') && changedIndex.includes('Assets/Right.asset\tbatch#1\tfile'),
    'a changed derived table must contain both independent claims');
  assert.strictEqual(git(indexedRepo, ['ls-tree', '-r', '--name-only', changedTree]).split('\n').length, 3,
    'the rebuilt union retains both JSON records and their derived table');

  // Finished records leave every copy without a tug-of-war between two machines.
  const old = Date.now() - 20 * 24 * 3600000, gone = { ...claim('Assets/Gone.asset', old) };
  gone.content = gone.content.replace('"active"', '"released"');
  const alive = claim('Assets/Alive.asset', old);
  git(indexedRepo, ['update-ref', indexed.localRef, left]); indexed._invalidate(); indexed._prunedAt = Date.now();
  const littered = indexed.write([gone, alive], 'fixture with finished records');
  assert(indexed._lsTree(littered).has(gone.path), 'the fixture carries a release nobody needs any more');
  const onlyLeft = new GitStore(indexedRepo, indexedCfg);
  git(indexedRepo, ['update-ref', indexed.remoteRef, littered]);
  indexed.write([claim('Assets/Next.asset', stamp)], 'unrelated change');
  assert.strictEqual(onlyLeft._treeOf(littered), onlyLeft._unionTrees(littered, littered), 'a server copy that differs only by finished records is accepted as it is');
  const merged = indexed._lsTree(indexed.localTip());
  new GitStore(indexedRepo, indexedCfg).reconcile(); indexed._invalidate();
  const tidy = indexed._lsTree(indexed.localTip());
  assert(!tidy.has(gone.path) && tidy.has(alive.path) && tidy.size === merged.size - 1, 'an old release is dropped; an old active claim never is');
  console.log('Derived registry index: rebuilt from the records of both sides; finished records dropped');

  // A one-sided forged record is not rescued by batch parsing or an adoption fast path.
  const future = store.write([{ path: 'settings/future.json', content: JSON.stringify({
    updatedAt: new Date(Date.now() + 24 * 3600000).toISOString(), poison: true,
  }) }], 'future fixture');
  assert.throws(() => store._assertNoFutureRecords(future), /future-dated/);
  assert.throws(() => store._unionTrees(a, future), /future-dated/);
  git(repo, ['update-ref', store.remoteRef, future]);
  git(repo, ['update-ref', store.localRef, a]);
  assert.throws(() => store.reconcile(), /future-dated/);
  assert.strictEqual(store.localTip(), a, 'future record cannot move the local ref');
  git(repo, ['update-ref', store.localRef, future]);
  assert.throws(() => new GitStore(repo, cfg).reconcile(), /future-dated/,
    'equal-tip optimization must still reject future-dated records');
  assert.strictEqual(store.localTip(), future, 'validation failure preserves even an already matching local ref');
  git(repo, ['update-ref', store.localRef, a]);

  git(repo, ['update-ref', store.remoteRef, b]);
  const tamperings = [
    ['process failure', (r) => ({ ...r, status: 1 })],
    ['truncated payload', (r) => ({ ...r, stdout: r.stdout.subarray(0, r.stdout.length - 1) })],
    ['missing header', (r) => ({ ...r, stdout: Buffer.alloc(0) })],
    ['missing object', (r, options) => ({ ...r, stdout: Buffer.from(String(options.input).split('\n')[0] + ' missing\n') })],
    ['wrong object id', (r) => ({ ...r, stdout: Buffer.concat([Buffer.alloc(40, '0'), r.stdout.subarray(40)]) })],
    ['invalid size', (r) => ({ ...r, stdout: Buffer.from(r.stdout.toString('utf8').replace(/ blob \d+\n/, ' blob -1\n')) })],
    ['extra framing', (r) => ({ ...r, stdout: Buffer.concat([r.stdout, Buffer.from('unexpected\n')]) })],
  ];
  for (const [name, transform] of tamperings) {
    const unread = new GitStore(repo,cfg);
    corruptBatch = transform;
    try { assert.throws(() => unread.captureSnapshotTip(), /registry JSON batch/, 'UI/AI snapshot: '+name); }
    finally { corruptBatch = null; store._invalidate(); }
    corruptBatch = transform;
    try { assert.throws(() => new GitStore(repo,cfg).reconcile(), /registry JSON batch/, name); }
    finally { corruptBatch = null; }
    assert.strictEqual(store.localTip(), a, name + ' must preserve the local ref');
  }
  store.reconcile();
  assert.strictEqual(git(repo, ['rev-parse', `${store.localTip()}^{tree}`]), union);
  const {freshness,maintenanceAllowed}=require(path.join(engine, 'coordination-safety'));
  const advertised=new GitStore(repo,cfg);let networkFetches=0;
  advertised._runRemoteProbe=()=>({ok:true,stdout:b+'\t'+advertised.remotePushRef,stderr:''});
  advertised._runFetch=()=>{networkFetches++;git(repo,['update-ref',advertised.remoteRef,b]);return {ok:true,stdout:'',stderr:''};};
  assert(advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true}));
  assert(advertised.lastFetchResult.registryVerified&&!advertised.lastFetchResult.registryFetched&&networkFetches===0,'fresh unchanged advertisement avoids a full fetch');
  assert(freshness(advertised,true).registry&&!maintenanceAllowed(advertised,true),'tip verification allows preflight, never destructive cleanup');
  git(repo,['update-ref',advertised.remoteRef,a]);
  assert(!freshness(advertised,true).registry,'another process changing the tracking ref invalidates the proof');
  advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true});
  assert(networkFetches===1&&advertised.lastFetchResult.registryFetched,'changed registry still fetches actual records');
  advertised._runRemoteProbe=()=>({ok:true,stdout:b+' refs/heads/claude-connector',stderr:''});
  assert.throws(()=>advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true}),/advertisement/,'a malformed advertisement fails closed');
  assert(!freshness(advertised,true).registry,'a malformed response invalidates previous successful freshness');
  advertised._runRemoteProbe=()=>({ok:true,stdout:b+'\trefs/heads/unrelated',stderr:''});
  advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true});
  assert(!advertised.lastFetchResult.registryFetched&&!advertised.lastFetchResult.registryVerified&&networkFetches===1,'another branch never stands in for the registry');
  advertised._runRemoteProbe=()=>({ok:false,stdout:'',stderr:'fatal: Authentication failed'});
  advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true});
  assert(!freshness(advertised,true).registry&&networkFetches===1,'failed authentication does not fall back or reuse a successful proof');
  GitStore.prototype._looseObject = looseObject;
  // Native transport: a small change arrives as a small change, into the registry's own folder.
  const remote = path.join(temporary, 'registry-server.git'), receiver = path.join(temporary, 'receiver');
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  git(repo, ['remote', 'add', 'origin', require('url').pathToFileURL(remote).href]);
  git(temporary, ['init', '-q', '-b', 'main', receiver]);
  git(receiver, ['remote', 'add', 'origin', require('url').pathToFileURL(remote).href]);
  const sending = new GitStore(repo, { ...cfg, remote: 'origin' }), receiving = new GitStore(receiver, { ...cfg, remote: 'origin', integrationBranch: null });
  git(repo, ['update-ref', '-d', sending.remoteRef]);
  assert(sending.push(15000).ok && receiving.fetch(15000, { hasRemote: true, registryOnly: true }), 'the first exchange carries the whole registry');
  sending.write([{ path: 'presence/next.json', content: '{"owner":"DemoUser#1","active":true}' }], 'Synthetic next registry');
  assert(sending.push(15000).ok);
  const stored = () => { const kept = receiving._objects()._inventory(); return kept.loose.size + kept.packs.size * 1000; }, hadObjects = stored();
  assert(receiving.fetch(15000, { hasRemote: true, registryOnly: true }) && receiving.lastFetchResult.registryFetched);
  assert(stored() - hadObjects > 0 && stored() - hadObjects < 10, 'one changed record does not download the other three hundred again');
  assert.deepStrictEqual(receiving._lsTree(receiving.remoteTip()), sending._lsTree(sending.localTip()), 'every fetched path, mode and object ID matches the server');
  assert(/^0 objects/.test(git(receiver, ['count-objects'])) && git(receiver, ['status', '--porcelain']) === '', 'the project store, working copy and index stay untouched');
  assert(!fs.existsSync(path.join(receiver, '.git/logs/refs/remotes/origin/claude-connector')), 'no journal keeps replaced registries alive');
  console.log('REGISTRY TRANSPORT: 7 checks passed');
  const worktree = path.join(temporary, 'worktree');
  git(repo, ['worktree', 'add', '--quiet', '--detach', worktree, 'HEAD']);
  assert.strictEqual(fs.realpathSync(new GitStore(worktree, cfg)._objects().folder), fs.realpathSync(store._objects().folder), 'a linked worktree shares the registry folder');
  const cacheOnlyStore = new GitStore(repo, cfg);
  cacheOnlyStore._lsTree = () => new Map();
  for (let i = 0; i < 1000; i++) cacheOnlyStore._assertPortableTree('fixture-' + i);
  assert.strictEqual(cacheOnlyStore._portableTrees.size, 256, 'long-lived registry validation cache must stay bounded');
  console.log('REGISTRY BATCH: PASS (300-record validation/union, unchanged LWW, future rejection and 7 fail-closed batch cases)');
} finally {
  corruptBatch = null;
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!path.resolve(temporary).startsWith(cache + path.sep)) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
