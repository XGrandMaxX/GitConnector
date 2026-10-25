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
cp.spawnSync = (command, args, options) => {
  if (command === 'git') calls.push(args);
  const result = originalSpawnSync(command, args, options);
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch') && corruptBatch) {
    return corruptBatch(result, options);
  }
  if (command === 'git' && args.includes('fast-import') && corruptImport) return corruptImport(result);
  return result;
};
const { GitStore } = require('../../scripts/gitstore');
const config = require('../../scripts/config');
const cache = path.resolve(__dirname, '../../.cache');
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
  assert.strictEqual(calls.length,1,'repeated immutable validation must reuse tree parsing, not reread it');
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
    store._invalidate();
    corruptBatch = transform;
    try { assert.throws(() => store.captureSnapshotTip(), /registry JSON batch/, 'UI/AI snapshot: '+name); }
    finally { corruptBatch = null; store._invalidate(); }
    corruptBatch = transform;
    try { assert.throws(() => store.reconcile(), /registry JSON batch/, name); }
    finally { corruptBatch = null; }
    assert.strictEqual(store.localTip(), a, name + ' must preserve the local ref');
  }
  store.reconcile();
  assert.strictEqual(git(repo, ['rev-parse', `${store.localTip()}^{tree}`]), union);
  const {freshness,maintenanceAllowed}=require('../../scripts/coordination-safety');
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
  git(repo, ['worktree', 'add', '--quiet', '--detach', worktree, 'HEAD']);
  const worktreeStore = new GitStore(worktree, cfg);
  const packDirectory = path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'objects/pack']));
  const worktreePackDirectory = path.resolve(worktree, git(worktree, ['rev-parse', '--git-path', 'objects/pack']));
  assert.strictEqual(fs.realpathSync(packDirectory), fs.realpathSync(worktreePackDirectory), 'linked worktree must count common objects');
  assert.strictEqual(worktreeStore._canPackBlobs(), true);
  let packSeed = 0;
  const packs = () => fs.readdirSync(packDirectory).filter((name) => name.endsWith('.pack'));
  while (packs().length < 32) {
    const body = `real pack fixture ${++packSeed}`;
    const result = originalSpawnSync('git', ['-c', 'fastimport.unpackLimit=0', 'fast-import', '--quiet', '--done'], {
      cwd: repo, windowsHide: true, encoding: 'utf8',
      input: `blob\nmark :1\ndata ${Buffer.byteLength(body)}\n${body}\nget-mark :1\ndone\n`,
    });
    assert.strictEqual(result.status, 0, result.stderr);
    assert(packSeed < 40, 'fixture must create a new real pack each time');
  }
  const packHashes = () => Object.fromEntries(fs.readdirSync(packDirectory).sort().map((name) =>
    [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(packDirectory, name))).digest('hex')]));
  const existingPacks = packHashes();
  assert.strictEqual(store._canPackBlobs(), false);
  assert.strictEqual(worktreeStore._canPackBlobs(), false, 'worktree must honour the common 32-pack ceiling');
  calls = [];
  const fallbackIds = worktreeStore._writeBlobBatch(Array.from({ length: 64 }, (_, i) => ({ content: `at-pack-budget-${i}` })));
  assert.strictEqual(fallbackIds.length, 64);
  assert(!calls.some((args) => args.includes('fast-import')), 'full pack budget must fall back to loose blobs');
  assert.deepStrictEqual(packHashes(), existingPacks, 'pack guard must never repack, remove or change existing objects');
  const readdir = fs.readdirSync;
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
  for (const [key, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!path.resolve(temporary).startsWith(cache + path.sep)) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
