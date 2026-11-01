'use strict';
const assert = require('assert/strict'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const { diagnose, diagnoseSync } = require('../../scripts/git-launch');
const { processFailure } = require('../src/main/git-model-read');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-diagnostic-'));
let checks = 0;
(async () => {
  const missing = path.join(root, 'unavailable');
  const scenarios = [
    { cwd: root, command: missing, expected: 'executable is missing' },
    { cwd: missing, command: process.execPath, expected: 'repository folder is missing' },
  ];
  for (const item of scenarios) {
    const r = cp.spawnSync(item.command, ['--version'], { cwd: item.cwd, windowsHide: true });
    assert.equal(r.error?.code, 'ENOENT'); checks++;
    const text = await diagnose(r.error, item.cwd, item.command);
    assert(text.includes(item.expected)); checks++;
    assert.equal(diagnoseSync(r.error, item.cwd, item.command), text); checks++;
    assert(!text.includes(root)); checks++;
    assert(processFailure(r.error, '', null, 1000, text).stderr.includes(item.expected)); checks++;
  }
  const error = Object.assign(new Error('private arguments'), { code: 'ENOENT' });
  assert((await diagnose(error, root, 'git')).includes('PATH')); checks++;
  assert((await diagnose(error, root, process.execPath)).includes('could not be started')); checks++;
  for (const error of [null, { code: 'EACCES' }, { code: 'ETIMEDOUT' }]) {
    assert.equal(await diagnose(error, root, missing), ''); checks++;
    assert.equal(diagnoseSync(error, root, missing), ''); checks++;
  }
  console.log('GIT LAUNCH DIAGNOSTIC: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('launch-diagnostic-')) throw Error('Fixture boundary');
  fs.rmSync(root, { recursive: true });
});
