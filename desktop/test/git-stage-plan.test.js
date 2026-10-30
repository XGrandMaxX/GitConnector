'use strict';

const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const { createStagePlan, MAX_BYTES, MAX_PATHS, MAX_STAT_CONCURRENCY } = require('../src/main/git-stage-plan');
let checks = 0;
const check = (condition, label) => { assert(condition, label); checks++; };
const fileInfo = size => ({ size, isFile: () => true });

(async () => {
  const root = path.resolve(os.tmpdir(), 'stage-plan-fixture');
  const names = Array.from({ length: 2500 }, (_, i) => 'file-' + i);
  const sizes = new Map(names.map((name, i) => [name, i < 38 ? 16 * 1024 * 1024 : 512]));
  let active = 0, peak = 0;
  const plan = createStagePlan({ concurrency: 100, maxPaths: 1000, maxBytes: MAX_BYTES * 2,
    stat: async file => {
      active++; peak = Math.max(peak, active);
      try { await new Promise(done => setImmediate(done)); return fileInfo(sizes.get(path.basename(file))); }
      finally { active--; }
    },
  });
  const result = await plan(root, names);
  check(peak === MAX_STAT_CONCURRENCY && active === 0, 'metadata reads are bounded to sixteen and fully drained');
  check(result.groups.flat().length === names.length && new Set(result.groups.flat()).size === names.length, 'every selected path remains exactly once');
  check(result.groups.every(group => group.length <= MAX_PATHS), 'groups never exceed the path limit');
  check(result.groups.every(group => group.reduce((sum, name) => sum + sizes.get(name), 0) <= MAX_BYTES), 'groups never exceed sixty-four MiB');
  check(result.groups.filter(group => group.some(name => sizes.get(name) > 10 * 1024 * 1024)).length === 10, 'clustered textures spread over ten byte-bounded tasks instead of one giant task');
  check(result.totalBytes === [...sizes.values()].reduce((a, b) => a + b, 0) && result.measuredFiles === names.length, 'metadata totals are exact');
  check(result.groups[0].join() === names.slice(0, 4).join(), 'equal-size paths keep stable input order');

  const special = createStagePlan({ maxBytes: 8, maxPaths: 2, stat: async file => {
    const name = path.basename(file);
    if (name === 'missing') throw Object.assign(Error('fixture'), { code: 'ENOENT' });
    if (name === 'denied') throw Object.assign(Error('fixture'), { code: 'EACCES' });
    return name === 'link' ? { size: 9, isFile: () => false } : fileInfo(name === 'large' ? 20 : 4);
  } });
  const other = await special(root, ['small-a', 'large', 'missing', 'denied', 'link', 'small-b']);
  check(other.groups[0].length === 1 && other.groups[0][0] === 'large', 'an oversized file forms its own task');
  check(other.groups.flat().length === 6 && other.missingFiles === 1 && other.unknownFiles === 2, 'missing, denied and symlink paths remain for native Git validation');
  check(other.totalBytes === 28, 'nonregular and unavailable leaves do not inflate byte totals');
  let probes = 0;
  const unsafe = await createStagePlan({ stat: async () => { probes++; return fileInfo(1); } })(root, ['../outside', 'C:/outside', '/outside', 'valid']);
  check(probes === 1 && unsafe.groups.flat().length === 4 && unsafe.unknownFiles === 3, 'malformed paths never trigger metadata reads outside the checkout');
  const empty = await plan(root, []);
  check(empty.groups.length === 0 && empty.totalBytes === 0, 'an empty selection creates no work');

  const stopped = new AbortController(); stopped.abort(); probes = 0;
  await assert.rejects(createStagePlan({ stat: async () => { probes++; return fileInfo(1); } })(root, ['valid'], { signal: stopped.signal }), error => error.name === 'AbortError' && error.code === 'ABORT_ERR');
  check(probes === 0, 'a pre-cancelled plan starts no filesystem operation');
  const controller = new AbortController(); let entered = 0, pending = 0;
  const during = createStagePlan({ stat: async () => {
    entered++; pending++;
    try { if (entered === 3) controller.abort(); await new Promise(done => setTimeout(done, 3)); return fileInfo(1); }
    finally { pending--; }
  } });
  await assert.rejects(during(root, names, { signal: controller.signal }), error => error.aborted === true);
  check(entered <= 3 && pending === 0, 'cancellation starts no later paths and drains every in-flight stat');

  const parent = path.resolve(os.tmpdir()), directory = fs.mkdtempSync(path.join(parent, 'stage-plan-real-'));
  try {
    fs.writeFileSync(path.join(directory, 'demo.txt'), 'demo\n');
    const actual = await createStagePlan()(directory, ['demo.txt', 'deleted.txt']);
    check(actual.totalBytes === 5 && actual.measuredFiles === 1 && actual.missingFiles === 1 && actual.groups.flat().length === 2, 'real lstat reports bytes without requiring or changing an index');
  } finally {
    if (path.dirname(path.resolve(directory)) !== parent || fs.lstatSync(directory).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  console.log('STAGE PLAN: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
