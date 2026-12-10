#!/usr/bin/env node
'use strict';

// A real 300-record registry proves Sync's validation/union no longer launches Git
// per record. Corrupt transport cases must abort before changing either registry ref.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const originalSpawnSync = cp.spawnSync;
let calls = [];
let corruptBatch = null;
let corruptImport = null;
let corruptIndexRead = null;
const indexObjects = new Set();
cp.spawnSync = (command, args, options) => {
  if (command === 'git') calls.push(args);
  const result = originalSpawnSync(command, args, options);
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch') && corruptBatch) {
    return corruptBatch(result, options);
  }
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch') && corruptIndexRead &&
      String(options.input).split('\n').some(sha => indexObjects.has(sha))) {
    return corruptIndexRead(result);
  }
  if (command === 'git' && args.includes('fast-import') && corruptImport) return corruptImport(result);
  return result;
};
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore, PACK_FILE_LIMIT } = require(path.join(engine, 'gitstore'));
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
  assert(calls.some((args) => args.includes('fast-import')), '64 records below pack budget must use bulk import');
  for (const i of [0, 1, 63]) {
    const actual = originalSpawnSync('git', ['cat-file', 'blob', blobIds[i]], { cwd: repo, windowsHide: true });
    assert.strictEqual(actual.status, 0);
    assert.deepStrictEqual(actual.stdout, Buffer.from(blobInputs[i].content), 'raw byte framing must preserve binary/UTF-8/CRLF');
  }
  assert.strictEqual(refSnapshot(), refsBeforeBlobs, 'blob-only import must not create or modify any ref');
  assert.throws(() => store._writeBlobBatch([{ content: undefined }]), /content must be text or bytes/);
  const dataView = new DataView(Uint8Array.from([1, 0, 255, 2]).buffer, 1, 2);
  const viewIds = store._writeBlobBatch(Array.from({ length: 64 }, () => ({ content: dataView })));
  assert.deepStrictEqual(originalSpawnSync('git', ['cat-file', 'blob', viewIds[0]], { cwd: repo, windowsHide: true }).stdout,
    Buffer.from([0, 255]), 'typed-array view boundaries must survive import');
  calls = [];
  const quarterMiB = Buffer.alloc(256 * 1024, 120);
  const largeIds = store._writeBlobBatch(Array.from({ length: 64 }, () => ({ content: quarterMiB })));
  assert.strictEqual(largeIds.length, 64);
  assert.strictEqual(new Set(largeIds).size, 1, 'file fallback must keep exact duplicate bytes');
  assert(!calls.some((args) => args.includes('fast-import')), 'framing must count toward the 16 MiB stream memory cap');

  for (const transform of [
    (r) => ({ ...r, status: 1 }),
    (r) => ({ ...r, stdout: r.stdout.split('\n').slice(1).join('\n') }),
    (r) => ({ ...r, stdout: r.stdout.replace(/[0-9a-f]/, 'x') }),
  ]) {
    corruptImport = transform;
    try {
      assert.throws(() => store.write(Array.from({ length: 64 }, (_, i) => ({
        path: `settings/failed-import-${i}.json`, content: JSON.stringify({ i }),
      })), 'invalid import must not publish'));
    } finally { corruptImport = null; }
    assert.strictEqual(refSnapshot(), refsBeforeBlobs, 'failed/malformed import must preserve every ref');
  }
  const stamp = Date.now() - 120000;
  const changes = (updatedAt, generation) => Array.from({ length: 300 }, (_, i) => ({
    path: `locks/record-${String(i).padStart(3, '0')}.json`,
    content: JSON.stringify({ path: `Assets/Item-${i}.asset`, owner: 'batch#1', status: 'active',
      generation, updatedAt: new Date(updatedAt).toISOString() }) + '\n',
  }));
  const a = store.write(changes(stamp, 'older'), 'batch A');
  store._treeReads.clear(); store._treeReadEntries=0; store._treeReadBytes=0;
  calls = [];
  const validateStart = performance.now();
  store._assertNoFutureRecords(a);
  const validateMs = Math.round(performance.now() - validateStart);
  assert.strictEqual(calls.length, 2, 'validation must use one ls-tree and one cat-file batch');
  console.log(`Registry validation: 300 records, ${calls.length} Git processes, ${validateMs}ms`);
  calls=[];store._assertNoFutureRecords(a);
  assert.strictEqual(calls.length,0,'repeated immutable validation reuses verified tree and blob contents');
  const copied=store._lsTree(a),firstEntry=copied.values().next().value;
  copied.clear();assert.strictEqual(store._lsTree(a).size,300,'a caller cannot clear the private tree cache');
  assert(Object.isFrozen(firstEntry),'a caller cannot change cached object IDs or modes');
  const treeA=git(repo,['rev-parse',a+'^{tree}']);
  for(let i=0;i<6;i++){
    const immutable=git(repo,['commit-tree',treeA,'-m','immutable tree fixture '+i]);
    store._lsTree(immutable);
    assert(store._treeReads.size<=4&&store._treeReadEntries<=20000&&store._treeReadBytes<=2*1024*1024,'tree cache eviction is count and byte bounded');
  }
  const uncached=new GitStore(repo,cfg);calls=[];uncached._lsTree('HEAD');uncached._lsTree('HEAD');
  assert.strictEqual(calls.filter(args=>args.includes('ls-tree')).length,2,'symbolic refs are always reread');

  const b = store.write(changes(stamp + 1000, 'newer'), 'batch B');
  calls = [];
  const unionStart = performance.now();
  const union = store._unionTrees(a, b);
  const unionMs = Math.round(performance.now() - unionStart);
  assert(calls.length <= 6, 'union must not create per-record Git processes');
  assert.strictEqual(calls.filter((args) => args.includes('cat-file')).length, 1);
  assert.strictEqual(union, git(repo, ['rev-parse', `${b}^{tree}`]), 'newer JSON timestamps win all 300 conflicts');
  assert.strictEqual(store._unionTrees(b, a), union, 'same-owner LWW result is symmetric');
  assert(store._treeReads.size<=4&&store._treeReadEntries<=20000,'immutable tree reuse stays memory bounded');
  console.log(`Registry union: 300 conflicts, 6 Git processes, ${unionMs}ms`);

  // Real application stores attach the native-hook table to every JSON lock write.
  // Reusing that exact blob must avoid a redundant object write and filesystem flush.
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
  assert(calls.some(args => args.includes('cat-file') && args.includes('--batch')), 'uncached index bytes are validated in a native batch');
  assert(!calls.some(args => args.includes('hash-object') && args.includes('-w')), 'an existing derived index must not be rewritten');
  assert(!calls.some(args => args.includes('write-tree')), 'an existing complete union tree must not be rebuilt');
  git(indexedRepo, ['update-ref', indexed.localRef, indexSeed]); indexed._invalidate();
  const right = indexed.write([claim('Assets/Right.asset', stamp)], 'indexed right');
  calls = [];
  const changedTree = indexed._unionTrees(left, right);
  assert.strictEqual(calls.filter(args => args.includes('hash-object') && args.includes('-w')).length, 1,
    'a genuinely new combined table retains one durable native object write');
  const changedIndex = git(indexedRepo, ['show', changedTree + ':' + locks.INDEX_PATH]);
  assert(changedIndex.includes('Assets/Left.asset\tbatch#1\tfile') && changedIndex.includes('Assets/Right.asset\tbatch#1\tfile'),
    'a changed derived table must contain both independent claims');
  assert.strictEqual(git(indexedRepo, ['ls-tree', '-r', '--name-only', changedTree]).split('\n').length, 3,
    'the rebuilt union retains both JSON records and their derived table');

  git(indexedRepo, ['update-ref', indexed.localRef, left]);
  git(indexedRepo, ['update-ref', indexed.remoteRef, right]);
  const indexedRefs = () => git(indexedRepo, ['for-each-ref', '--format=%(refname) %(objectname)']);
  const beforeIndexFailure = indexedRefs();
  for (const tip of [left,right]) indexObjects.add(indexed._lsTree(tip).get(locks.INDEX_PATH).sha);
  for (const [label, transform] of [
    ['failed read', result => ({ ...result, status: 1 })],
    ['malformed bytes', result => ({ ...result, stdout: 'not a native byte buffer' })],
  ]) {
    corruptIndexRead = transform;
    try { assert.throws(() => new GitStore(indexedRepo, indexedCfg).reconcile(), /complete derived lock index/, label); }
    finally { corruptIndexRead = null; }
    assert.strictEqual(indexedRefs(), beforeIndexFailure, label + ' cannot move either registry ref');
  }
  for (const [label, oid] of [['missing object', 'f'.repeat(40)], ['wrong object type', left]]) {
    const damaged = new GitStore(indexedRepo, indexedCfg), lsTree = damaged._lsTree.bind(damaged);
    damaged._lsTree = tip => {
      const entries = lsTree(tip), entry = entries.get(locks.INDEX_PATH);
      if (entry) entries.set(locks.INDEX_PATH, { ...entry, sha: oid });
      return entries;
    };
    assert.throws(() => damaged.reconcile(), /complete derived lock index/, label + ' must fail native blob validation');
    assert.strictEqual(indexedRefs(), beforeIndexFailure, label + ' cannot move either registry ref');
  }
  console.log('Derived registry index: exact existing bytes reused, new union written, 4 failed reads preserve refs');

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
  advertised._runRegistryProbe=()=>({ok:true,stdout:b+'\t'+advertised.remotePushRef,stderr:''});
  advertised._runFetch=()=>{networkFetches++;git(repo,['update-ref',advertised.remoteRef,b]);return {ok:true,stdout:'',stderr:''};};
  assert(advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true}));
  assert(advertised.lastFetchResult.registryVerified&&!advertised.lastFetchResult.registryFetched&&networkFetches===0,'fresh unchanged advertisement avoids a full fetch');
  assert(freshness(advertised,true).registry&&!maintenanceAllowed(advertised,true),'tip verification allows preflight, never destructive cleanup');
  git(repo,['update-ref',advertised.remoteRef,a]);
  assert(!freshness(advertised,true).registry,'another process changing the tracking ref invalidates the proof');
  advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true});
  assert(networkFetches===1&&advertised.lastFetchResult.registryFetched,'changed registry still fetches actual records');
  advertised._runRegistryProbe=()=>({ok:true,stdout:b+'\trefs/heads/unrelated',stderr:''});
  assert.throws(()=>advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true}),/advertisement/,'wrong-ref advertisement fails closed');
  assert(!freshness(advertised,true).registry,'a malformed response invalidates previous successful freshness');
  advertised._runRegistryProbe=()=>({ok:false,stdout:'',stderr:'fatal: Authentication failed'});
  advertised.fetch(4000,{hasRemote:true,registryOnly:true,verifyUnchanged:true});
  assert(!freshness(advertised,true).registry&&networkFetches===1,'failed authentication does not fall back or reuse a successful proof');
  calls = [];
  store._writeBlobBatch(Array.from({ length: 30 }, (_, i) => ({ content: `small-batch-${i}` })));
  assert(!calls.some((args) => args.includes('fast-import')), 'small heartbeat-sized batches must not create packs');
  const worktree = path.join(temporary, 'worktree');
  // Native transport: keep a verified small registry pack instead of unpacking it
  // into many loose files, but preserve the existing common-object pack ceiling.
  const remote = path.join(temporary, 'registry-server.git'), receiver = path.join(temporary, 'receiver');
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  git(repo, ['push', '-q', remote, store.localRef + ':refs/heads/registry-test']);
  git(temporary, ['init', '-q', '-b', 'main', receiver]);
  git(receiver, ['remote', 'add', 'origin', require('url').pathToFileURL(remote).href]);
  git(receiver, ['config', 'fetch.unpackLimit', '1000000']);
  const receiving = new GitStore(receiver, { ...cfg, remote: 'origin', syncBranch: 'registry-test', integrationBranch: null });
  calls = [];
  assert(receiving.fetch(15000, { hasRemote: true, registryOnly: true }));
  assert(receiving.lastFetchResult.registryFetched, 'native packed fetch proves a fresh registry');
  assert(calls.some(args => args.includes('fetch') && args.includes('--keep')), 'coordination fetch requests the verified native pack');
  const receivedPacks = () => fs.readdirSync(path.join(receiver, '.git/objects/pack')).filter(name => name.endsWith('.pack')).length;
  assert(receivedPacks() > 0, 'even a registry below the configured unpack limit remains packed');
  assert.deepStrictEqual(receiving._lsTree(receiving.remoteTip()), store._lsTree(store.localTip()), 'every fetched path, mode and object ID matches the server');
  assert.strictEqual(git(receiver, ['config', '--get', 'fetch.unpackLimit']), '1000000', 'no persistent Git policy is rewritten');
  assert.strictEqual(git(receiver, ['status', '--porcelain']), '', 'registry transport leaves the working copy and user index untouched');
  receiving._canPackBlobs = () => false;
  store.write([{ path: 'presence/packed-fetch.json', content: '{"owner":"DemoUser#1","active":true}' }], 'Synthetic next registry');
  git(repo, ['push', '-q', '--force', remote, store.localRef + ':refs/heads/registry-test']);
  const packsBeforeFallback = receivedPacks(); calls = [];
  assert(receiving.fetch(15000, { hasRemote: true, registryOnly: true }));
  assert(!calls.some(args => args.includes('fetch') && args.includes('--keep')), 'a full or unreadable pack budget retains native unpack handling');
  assert.strictEqual(receivedPacks(), packsBeforeFallback, 'the fallback does not add another tiny pack');
  assert.deepStrictEqual(receiving._lsTree(receiving.remoteTip()), store._lsTree(store.localTip()), 'fallback fetch still reads the exact fresh registry');
  console.log('REGISTRY PACKED FETCH: 11 checks passed');
  git(repo, ['worktree', 'add', '--quiet', '--detach', worktree, 'HEAD']);
  const worktreeStore = new GitStore(worktree, cfg);
  const packDirectory = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'objects/pack']));
  const worktreePackDirectory = path.resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'objects/pack']));
  assert.strictEqual(fs.realpathSync(packDirectory), fs.realpathSync(worktreePackDirectory), 'linked worktree must count common objects');
  assert.strictEqual(worktreeStore._canPackBlobs(), true);
  let packSeed = 0;
  const packs = () => fs.readdirSync(packDirectory).filter((name) => name.endsWith('.pack'));
  while (packs().length < 4) {
    const body = `real pack fixture ${++packSeed}`;
    const result = originalSpawnSync('git', ['-c', 'fastimport.unpackLimit=0', 'fast-import', '--quiet', '--done'], {
      cwd: repo, windowsHide: true, encoding: 'utf8',
      input: `blob\nmark :1\ndata ${Buffer.byteLength(body)}\n${body}\nget-mark :1\ndone\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert(packSeed < 12, 'fixture must create a new real pack each time');
  }
  const packHashes = () => Object.fromEntries(fs.readdirSync(packDirectory).sort().map((name) =>
    [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(packDirectory, name))).digest('hex')]));
  const existingPacks = packHashes();
  // Dozens of packs are normal and must keep using the pack path. Refusing it at a few
  // dozen is what left two field stores writing one loose file per record indefinitely,
  // until the object store was too big to maintain at all.
  assert.strictEqual(store._canPackBlobs(), true, 'a few dozen packs must not disable packed writes');
  assert.strictEqual(worktreeStore._canPackBlobs(), true, 'linked worktree reads the same common pack directory');
  const readdir = fs.readdirSync;
  // The ceiling itself is asserted against a reported count, not against thousands of
  // real packs: the guard reads a directory listing, so that is the whole input.
  fs.readdirSync = (directory, ...rest) => (path.resolve(directory) === packDirectory
    ? Array.from({ length: PACK_FILE_LIMIT }, (_, i) => 'pack-fixture-' + i + '.pack')
    : readdir(directory, ...rest));
  calls = [];
  let fallbackIds;
  try {
    assert.strictEqual(store._canPackBlobs(), false, 'the ceiling still guards unbounded pack growth');
    assert.strictEqual(worktreeStore._canPackBlobs(), false, 'worktree must honour the common pack ceiling');
    fallbackIds = worktreeStore._writeBlobBatch(Array.from({ length: 64 }, (_, i) => ({ content: `at-pack-budget-${i}` })));
  } finally { fs.readdirSync = readdir; }
  assert.strictEqual(fallbackIds.length, 64);
  assert(!calls.some((args) => args.includes('fast-import')), 'full pack budget must fall back to loose blobs');
  assert.deepStrictEqual(packHashes(), existingPacks, 'pack guard must never repack, remove or change existing objects');
  fs.readdirSync = (directory, ...rest) => {
    if (path.resolve(directory) === packDirectory) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return readdir(directory, ...rest);
  };
  try { assert.strictEqual(store._canPackBlobs(), false, 'inspection failure must disable packed writes'); }
  finally { fs.readdirSync = readdir; }
  const cacheOnlyStore = new GitStore(repo, cfg);
  cacheOnlyStore._lsTree = () => new Map();
  for (let i = 0; i < 1000; i++) cacheOnlyStore._assertPortableTree('fixture-' + i);
  assert.strictEqual(cacheOnlyStore._portableTrees.size, 256, 'long-lived registry validation cache must stay bounded');
  console.log('REGISTRY BATCH: PASS (300-record validation/union, unchanged LWW, future rejection and 7 fail-closed batch cases)');
} finally {
  corruptBatch = null;
  corruptImport = null;
  corruptIndexRead = null;
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!path.resolve(temporary).startsWith(cache + path.sep)) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
