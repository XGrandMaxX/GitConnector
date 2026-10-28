'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { activateBundledGit, gitCommand } = require('../src/main/git-runtime');
const pin = require('../src/main/git-runtime-release.json');
let passed = 0;
function check(fn) { fn(); passed++; }
const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'git-runtime-test-'));
const root = path.join(resources, 'git');
const executableRecords = {};
for (const relative of ['cmd/git.exe', 'ucrt64/bin/git.exe']) {
  const data = Buffer.from('synthetic executable ' + relative);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data);
  executableRecords[relative] = { bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
}
fs.mkdirSync(path.join(root, 'ucrt64', 'libexec', 'git-core'), { recursive: true });
fs.writeFileSync(path.join(root, 'LICENSE.txt'), 'Synthetic licence fixture.');
const expected = { version: '2.56.0.windows.1', architecture: 'x64', executables: executableRecords };
const options = { packaged: true, platform: 'win32', architecture: 'x64', resourcesPath: resources, expected };
try {
  check(() => {
    const env = { PATH: 'original-path', GIT_SSH_COMMAND: '<test-ssh-command>', GIT_CONFIG_GLOBAL: '<test-global-config>' };
    const result = activateBundledGit({ ...options, env });
    assert(result.bundled && result.version === expected.version);
    assert.equal(env.PATH, path.join(root, 'cmd') + path.delimiter + 'original-path');
    assert.equal(env.GIT_EXEC_PATH, path.join(root, 'ucrt64', 'libexec', 'git-core'));
    assert.equal(env.GIT_SSH_COMMAND, '<test-ssh-command>'); assert.equal(env.GIT_CONFIG_GLOBAL, '<test-global-config>');
    assert.equal(gitCommand(env),path.join(root,'cmd','git.exe'));
    env.PATH='missing-path';
    assert.equal(gitCommand(env),path.join(root,'cmd','git.exe'),'validated Git does not depend on later PATH changes');
  });
  check(() => {
    for (const settings of [{ packaged: false }, { platform: 'linux' }, { platform: 'darwin' }]) {
      const env = { PATH: 'original' }; assert.deepEqual(activateBundledGit({ ...options, ...settings, env }), { bundled: false });
      assert.deepEqual(env, { PATH: 'original' });
      assert.equal(gitCommand(env),'git','development keeps the configured system Git');
    }
  });
  check(() => {
    const env = { Path: 'original' }; activateBundledGit({ ...options, env });
    assert(env.Path.startsWith(path.join(root, 'cmd') + path.delimiter)); assert(!Object.hasOwn(env, 'PATH'));
  });
  check(() => {
    const env = {}; activateBundledGit({ ...options, env }); assert(env.PATH.startsWith(path.join(root, 'cmd')));
  });
  check(() => {
    assert.throws(() => activateBundledGit({ ...options, architecture: 'arm64', env: {} }), /architecture/);
    assert.throws(() => activateBundledGit({ ...options, resourcesPath: '', env: {} }), /resources/);
  });
  check(() => {
    const env = { PATH: 'must-not-fall-back' };
    assert.throws(() => activateBundledGit({ ...options, resourcesPath: path.join(resources, 'missing'), env }), /missing or damaged/);
    assert.deepEqual(env, { PATH: 'must-not-fall-back' });
  });
  check(() => {
    const native = path.join(root, 'ucrt64', 'bin', 'git.exe'), data = fs.readFileSync(native);
    fs.writeFileSync(native, Buffer.alloc(data.length, 1));
    const env = { PATH: 'original' };
    assert.throws(() => activateBundledGit({ ...options, env }), error => /missing or damaged/.test(error.message) && !error.message.includes(resources));
    assert.deepEqual(env, { PATH: 'original' }); fs.writeFileSync(native, data);
  });
  check(() => {
    const file = path.join(root, 'cmd', 'git.exe'), data = fs.readFileSync(file); fs.appendFileSync(file, 'tampered');
    assert.throws(() => activateBundledGit({ ...options, env: {} }), /missing or damaged/); fs.writeFileSync(file, data);
  });
  check(() => {
    const file = path.join(root, 'LICENSE.txt'); fs.unlinkSync(file);
    assert.throws(() => activateBundledGit({ ...options, env: {} }), /missing or damaged/); fs.writeFileSync(file, 'Synthetic licence fixture.');
  });
  check(() => {
    const bad = { ...expected, executables: { '../outside.exe': Object.values(executableRecords)[0] } };
    assert.throws(() => activateBundledGit({ ...options, expected: bad, env: {} }), /missing or damaged/);
    assert.throws(() => activateBundledGit({ ...options, expected: { ...expected, executables: {} }, env: {} }), /missing or damaged/);
  });
  check(() => {
    assert.equal(pin.version, '2.56.0.windows.1'); assert.equal(pin.architecture, 'x64');
    assert.equal(pin.url, `https://github.com/git-for-windows/git/releases/download/v${pin.version}/${pin.archive}`);
    assert.match(pin.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(pin.executables).sort(), ['cmd/git.exe', 'ucrt64/bin/git.exe']);
  });
  check(() => {
    const pkg = require('../package.json'); assert(pkg.build.extraResources.some(entry => entry.from === 'build/git-runtime' && entry.to === 'git'));
    const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
    assert(main.indexOf('activateBundledGit({ packaged: app.isPackaged })') < main.indexOf("appSettings.init(app.getPath('userData'))"));
    assert(main.includes("dialog.showErrorBox('GitConnector', String(error.message))"));
  });
  console.log('GIT RUNTIME: ' + passed + ' checks passed');
} finally { fs.rmSync(resources, { recursive: true, force: true }); }
