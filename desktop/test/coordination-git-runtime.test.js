'use strict';
const assert = require('assert/strict'), path = require('path'), cp = require('child_process');
const original = cp.spawnSync, calls = [];
cp.spawnSync = (command, args, options) => {
  calls.push({ command, args, options });
  return { status: 0, stdout: options.encoding ? 'ok' : Buffer.from('ok'), stderr: '' };
};
const util = require('../../scripts/util');
const { initialize } = require('../src/main/coordination-git-runtime');
let checks = 0;
function check(fn) { fn(); checks++; }
try {
  const resources = path.resolve('runtime-fixture'), executable = path.join(resources, 'git', 'cmd', 'git.exe');
  let activated = 0;
  const options = { resourcesPath: resources, directory: path.join(resources, 'app.asar', 'src', 'main'),
    platform: 'win32', activate: opts => { assert(opts.packaged); activated++; return { bundled: true }; },
    command: () => executable };
  const restore = util.configureGitExecution({ defaultTimeoutMs: 1000 });
  try {
    check(() => { initialize(util, options); assert.equal(activated, 1); });
    check(() => { util.runGit(['version'], { env: { PATH: 'missing-bin' } }); assert.equal(calls.at(-1).command, executable); });
    check(() => { util.runGitBuffer(['version']); assert.equal(calls.at(-1).command, executable); });
    check(() => { const undo = util.configureGitExecution({ defaultTimeoutMs: 2000 });
      undo(); util.runGit(['version']); assert.equal(calls.at(-1).command, executable); });
    check(() => { assert.throws(() => initialize(util, { ...options, activate: () => { throw Error('damaged'); } }), /damaged/); });
    check(() => { assert.throws(() => util.configureGitExecution({ command: 'relative/git.exe' }), /absolute/); });
  } finally { restore(); }
  check(() => { util.runGit(['version']); assert.equal(calls.at(-1).command, 'git'); });
  check(() => { const before = activated; initialize(util, { ...options, directory: __dirname }); assert.equal(activated, before); });
  check(() => { initialize(util, { ...options, resourcesPath: undefined }); assert.equal(activated, 1); });
  check(() => { let configured = false; initialize({ configureGitExecution: () => { configured = true; } },
    { ...options, activate: () => ({ bundled: false }) }); assert(!configured); });
  console.log('COORDINATION GIT RUNTIME: ' + checks + ' checks passed');
} finally { cp.spawnSync = original; }
