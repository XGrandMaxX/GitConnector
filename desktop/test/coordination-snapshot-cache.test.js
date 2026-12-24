'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const native = cp.spawnSync;
let delay = null, fault = null, validations = 0;
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
cp.spawnSync = function(command, args, options) {
  if (command === 'git' && args.includes('rev-parse') && args.includes('refs/claude-connector/registry')) {
    validations++; if (delay === 'ref') pause();
  }
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch') && delay === 'blob') pause();
  const result = native.apply(this, arguments);
  return fault && command === 'git' ? fault(args, result) : result;
};
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const {GitStore} = require(path.join(engine, 'gitstore')), util = require(path.join(engine, 'util'));
// Records this process wrote are plain files it can read back itself. These checks are about
// what happens when Git has to answer, as it does once the folder has been packed.
GitStore.prototype._looseObject = () => null;
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, {recursive:true});
const root = fs.mkdtempSync(path.join(cache, 'snapshot-cache-'));
let checks = 0;
const check = (ok, label) => {assert(ok, label); checks++;};
const git = args => {
  const result = native('git', args, {cwd:root, encoding:'utf8', windowsHide:true, timeout:15000, stdio:['ignore','pipe','pipe']});
  assert.equal(result.status, 0, 'Synthetic fixture Git command failed: ' + args[0]); return result.stdout.trim();
};
try {
  git(['init','-q','-b','main']); git(['config','user.name','DemoUser']); git(['config','user.email','demo@example.invalid']);
  git(['commit','--allow-empty','-qm','Synthetic registry baseline']);
  const cfg = {owner:'DemoUser#1', remote:'origin', syncBranch:'claude-connector', integrationBranch:'main'};
  const store = new GitStore(root, cfg); store.ensureBranch({allowFetch:false});
  const changes = Array.from({length:1500}, (_, i) => ({path:'locks/record-' + String(i).padStart(4,'0') + '.json',
    content:JSON.stringify({path:'src/File' + i + '.cs', owner:cfg.owner, mode:'file', status:'active', generation:0})}));
  const a = store.write(changes, 'Synthetic 1500-record snapshot');
  const key = changes[0].path, oldOid = store.readVersioned(key).oid;
  const b = store.write([{path:key, content:JSON.stringify({path:'src/File0.cs', owner:cfg.owner, mode:'file', status:'active', generation:1})}], 'Synthetic changed snapshot');
  git(['update-ref', store.localRef, a]);
  git(['pack-refs', '--all']); // a loose reference would be read without a Git process

  const initial = new GitStore(root, cfg), beforeInitial = Date.now();
  delay = 'blob';
  check(initial.listPrefix('locks/').length === 1500, 'a slow native batch still returns a complete 1500-record snapshot');
  delay = null;
  check(initial._snap.at >= beforeInitial + 350, 'initial cache age starts after the slow native blob read completes');
  initial._snap.at = Date.now() - 1000;
  const beforeValidation = Date.now(), count = validations;
  delay = 'ref';
  const started = performance.now(); let read = 0;
  util.withGitDeadline(20000, () => {
    for (const change of changes) if (initial.read(change.path) !== null) read++;
  });
  delay = null;
  check(read === 1500, 'all 1500 records survive slow immutable-tip validation');
  check(initial._snap.at >= beforeValidation + 350, 'same-tip validation is stamped at completion');
  check(validations - count < changes.length, 'slow validation does not respawn Git for every record');
  const readMs = Math.round(performance.now() - started), readCalls = validations - count;
  check(initial.localTip() === a, 'large local reads never move the registry ref');

  const empty = new GitStore(root, {...cfg, syncBranch:'empty-fixture'});
  // A separate missing local ref must also age from completion, not process start.
  empty.localRef = 'refs/claude-connector/registry';
  const actualTip = git(['rev-parse', empty.localRef]); git(['update-ref','-d',empty.localRef,actualTip]);
  const beforeMissing = Date.now(); delay = 'ref';
  check(empty.captureSnapshotTip() === null && empty._snap.map.size === 0, 'a genuinely absent ref remains an empty local snapshot');
  delay = null;
  check(empty._snap.at >= beforeMissing + 350, 'absent-ref cache age also starts at completed validation');
  git(['update-ref',store.localRef,a]);

  const refFile = store._refFile(), fixed = new Date('2026-01-01T00:00:00Z');
  for (const restoreStamp of [false, true]) {
    git(['update-ref',store.localRef,a]); fs.utimesSync(refFile, fixed, fixed);
    const reader = new GitStore(root,cfg); let moved = false;
    fault = (args,result) => {
      if (!moved && args.includes('cat-file') && args.includes('--batch')) {
        moved = true; git(['update-ref',store.localRef,b,a]);
        if (restoreStamp) fs.utimesSync(refFile,fixed,fixed);
      }
      return result;
    };
    const first = reader.read(key); fault = null;
    check(moved && JSON.parse(first).generation === 0, 'a pointer moved during reading never tears the immutable snapshot');
    if (!restoreStamp) check(JSON.parse(reader.read(key)).generation === 1, 'the retained PRE-read stamp immediately detects a concurrent ref move');
    else {
      check(JSON.parse(reader.read(key)).generation === 0, 'same-mtime reads reuse only the bounded immutable snapshot');
      reader._snap.at = Date.now() - 1000;
      check(JSON.parse(reader.read(key)).generation === 1, 'equal-size pointer replacement with restored mtime is revalidated after the bounded TTL');
      const stale = reader.write([{path:key, content:changes[0].content, expectedOid:oldOid}], 'Synthetic stale decision', {details:true});
      check(stale.applied.length === 0 && stale.skipped.includes(key) && reader.localTip() === b, 'same-mtime cached reads cannot bypass the record OID write guard');
    }
  }

  git(['update-ref',store.localRef,a]);
  const incomplete = new GitStore(root,cfg); incomplete.read(key);
  incomplete._snap.at = Date.now() - 1000;
  const oldTime = incomplete._snap.at; git(['update-ref',store.localRef,b,a]);
  fault = (args,result) => args.includes('cat-file') && args.includes('--batch')
    ? {...result, stdout:result.stdout.subarray(0,result.stdout.length-1)} : result;
  assert.throws(() => incomplete.read(key), /registry|truncated/); fault = null; checks++;
  check(incomplete._snap.at === oldTime && incomplete.localTip() === b, 'incomplete validation never refreshes the cache or changes the live ref');
  check(JSON.parse(incomplete.read(key)).generation === 1, 'a complete retry recovers from an incomplete local read');
  console.log('ALL PASS: coordination snapshot cache ' + checks + ' checks; 1500 native records, slow validation ' + readMs + 'ms/' + readCalls + ' Git calls');
} finally {
  delay = null; fault = null; cp.spawnSync = native;
  if (path.dirname(root) !== cache || fs.lstatSync(root).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
  fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100});
}
