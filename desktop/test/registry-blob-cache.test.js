'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const native = cp.spawnSync; let batches = 0, corrupt = false;
cp.spawnSync = function(command, args, options) {
  const result = native.apply(this, arguments);
  if (command === 'git' && args.includes('cat-file') && args.includes('--batch')) {
    batches++;
    if (corrupt && result.status === 0) result.stdout = result.stdout.subarray(0, result.stdout.length - 3);
  }
  return result;
};
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(base, 'gitstore'));
// Records this process wrote are plain files it can read back itself. These checks are about
// what happens when Git has to answer, as it does once the folder has been packed.
GitStore.prototype._looseObject = () => null;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-blob-cache-'));
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
const git = (cwd, args) => {
  const r = native('git', args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(r.status, 0, 'Synthetic native Git operation'); return r.stdout.trim();
};
try {
  git(root, ['init', '-q', '-b', 'main']);
  const cfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' };
  // One store writes, another reads: what a store wrote itself it already knows.
  const writer = new GitStore(root, cfg), store = new GitStore(root, cfg);
  const rows = Array.from({ length: 80 }, (_, i) => ({ content: JSON.stringify({ index: i, value: 'x'.repeat(240000) }) + '\n' }));
  const shas = writer._writeBlobBatch(rows);
  const first = store._readBlobBatch([shas[0], shas[1]]), afterFirst = batches;
  check(first.get(shas[0]) === rows[0].content && first.get(shas[1]) === rows[1].content, 'native complete bytes are retained exactly');
  store._readBlobBatch([shas[0], shas[1]]);
  check(batches === afterFirst, 'verified immutable blobs avoid repeated native reads');
  const parsed = store._readBlobJsonBatch([shas[0]]); parsed.get(shas[0]).index = -1;
  check(store._readBlobJsonBatch([shas[0]]).get(shas[0]).index === 0, 'mutable parsed records never change the cached immutable bytes');
  const mixed = store._readBlobBatch([shas[0], shas[2]]);
  check(mixed.size === 2 && mixed.get(shas[2]) === rows[2].content && batches === afterFirst + 1,
    'a mixed batch returns both cached and freshly verified objects');
  const other = path.join(root, 'other'); fs.mkdirSync(other); git(other, ['init', '-q']);
  assert.throws(() => new GitStore(other, cfg)._readBlobBatch([shas[0]]), /invalid registry JSON batch object/); checks++;
  const beforeFull = batches; store._readBlobBatch(shas);
  check(batches === beforeFull + 1, 'a large valid registry is read in one batch');
  const beforeEvicted = batches; store._readBlobBatch([shas[0]]);
  check(batches === beforeEvicted + 1, 'the process-wide memory budget evicts older blob bodies');
  const beforeWarm = batches; store._readBlobBatch([shas.at(-1)]);
  check(batches === beforeWarm, 'recent objects remain warm after budget eviction');

  const fresh = writer._writeBlobBatch([{ content: '{"a":1}\n' }, { content: '{"b":2}\n' }]);
  corrupt = true;
  try { assert.throws(() => store._readBlobBatch(fresh), /truncated registry JSON batch/); checks++; }
  finally { corrupt = false; }
  const beforeRecovery = batches;
  check(store._readBlobBatch([fresh[0]]).get(fresh[0]) === '{"a":1}\n' && batches === beforeRecovery + 1,
    'even the complete prefix of a failed batch is never cached');
  const beforeRetry = batches; store._readBlobBatch(fresh);
  check(batches === beforeRetry + 1, 'a failed suffix must be read and verified again');
  const beforeReady = batches; store._readBlobBatch(fresh);
  check(batches === beforeReady, 'a complete recovery can be reused normally');
  console.log('ALL PASS: registry blob cache ' + checks + ' checks');
} finally {
  cp.spawnSync = native;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
