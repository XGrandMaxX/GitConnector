'use strict';
const assert = require('assert');
const {createBulkWritePolicy} = require('../src/main/git-bulk-write');
(async () => {
  let volume = 'NTFS', method = {code: 1, stderr: ''}, probes = 0, clock = 0;
  const create = overrides => createBulkWritePolicy({platform: 'win32', resolveRepo: async value => value,
    probeVolume: async () => {probes++; return volume;}, readMethod: async () => method, now: () => clock, ...overrides});
  const policy = create();
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 63), []);
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), ['-c', 'core.fsyncMethod=batch']);
  assert.deepStrictEqual(await policy.argsForStage('D:\\another', 525), ['-c', 'core.fsyncMethod=batch']);
  assert.strictEqual(probes, 1);
  method = {code: 0, stdout: 'fsync'};
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), []);
  method = {code: 1, timedOut: true};
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), []);
  method = {code: 1, aborted: true};
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), []);
  method = {code: 1, stderr: 'cannot read config'};
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), []);
  method = {code: 1};
  for (const value of ['FAT32', 'EXFAT', '', 'unknown']) {
    volume = value; clock += 300001;
    assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), []);
  }
  volume = 'REFS'; clock += 300001;
  assert.deepStrictEqual(await policy.argsForStage('D:\\repo', 525), ['-c', 'core.fsyncMethod=batch']);
  assert.deepStrictEqual(await policy.argsForStage('\\\\server\\share\\repo', 525), []);
  assert.deepStrictEqual(await create({platform: 'linux'}).argsForStage('D:\\repo', 525), []);
  assert.deepStrictEqual(await create({probeVolume: async () => {throw new Error('no volume info');}}).argsForStage('D:\\repo', 525), []);
  console.log('bulk write policy: 15 safety checks passed; NTFS/ReFS only, user policy honored, bounded cache');
})().catch(error => {console.error(error); process.exitCode = 1;});
