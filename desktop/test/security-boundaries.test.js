#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const security = require('../src/main/ipc-security');
const hidden = require('../src/main/hidden');
const gitSvc = require('../src/main/git-service');
const { registerIpc } = require('../src/main/ipc');

function expectCode(fn, code) {
  assert.throws(fn, (error) => error && error.code === code, `expected ${code}`);
}

async function testPreloadAllowlist() {
  const calls = [];
  const listeners = [];
  let api;
  const ipcRenderer = {
    invoke: async (channel, payload) => { calls.push({ channel, payload }); return { ok: true }; },
    send: (channel, payload) => calls.push({ channel, payload, send: true }),
    on: (channel, listener) => listeners.push({ channel, listener }),
    removeListener: () => {},
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
  vm.runInNewContext(code, {
    require(name) {
      assert.strictEqual(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld(name, value) { assert.strictEqual(name, 'api'); api = value; } },
        ipcRenderer,
      };
    },
    console,
    Promise,
    Set,
    Object,
    Error,
    String,
  }, { filename: 'preload.js' });

  await api.invoke('git:status', { repo: '/saved' });
  assert.strictEqual(calls[0].channel, 'git:status');
  await api.invoke('git:statusAndBranch', { repo: '/saved' });
  assert.strictEqual(calls[1].channel, 'git:statusAndBranch');
  await assert.rejects(api.invoke('electron:arbitrary', {}), /not available/);
  assert.strictEqual(calls.length, 2, 'denied invoke reached ipcRenderer');
  const unsubscribe = api.on('not:an:event', () => {});
  assert.strictEqual(typeof unsubscribe, 'function');
  assert.strictEqual(listeners.length, 0, 'denied subscription reached ipcRenderer');
  api.on('coord:pushRefused', () => {});
  assert.strictEqual(listeners.length, 1);

  // Every literal invoke used by the renderer must remain in the explicit capability list.
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  const channels = [...renderer.matchAll(/\binvoke\(['"]([^'"]+)['"]/g)].map((match) => match[1]);
  for (const channel of new Set(channels)) {
    await api.invoke(channel, {});
  }
}

function testSenderBoundary() {
  const frame = { url: 'file:///app/renderer/index.html' };
  const webContents = { mainFrame: frame, getURL: () => frame.url };
  const window = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: frame };
  assert.strictEqual(security.trustedRendererEvent(event, () => window, frame.url), true);
  assert.strictEqual(security.trustedRendererEvent({ ...event, sender: {} }, () => window, frame.url), false);
  assert.strictEqual(security.trustedRendererEvent(
    { ...event, senderFrame: { url: frame.url } }, () => window, frame.url), false);
  assert.strictEqual(security.trustedRendererEvent(event, () => window, 'https://attacker.invalid/'), false);
}

async function testPaths(tmp) {
  const repo = path.join(tmp, 'repo');
  const outside = path.join(tmp, 'outside.txt');
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repo, 'inside.txt'), 'inside');
  fs.writeFileSync(outside, 'do not delete');
  const repoManager = { repos: [{ path: repo, name: 'fixture' }] };

  assert.strictEqual(security.registeredRepo(repoManager, repo), repo);
  assert.strictEqual(security.registeredRepo(repoManager, tmp), null);
  expectCode(() => security.resolveRepoRelative(repo, '../outside.txt'), 'INVALID_PATH');
  expectCode(() => security.resolveRepoRelative(repo, outside), 'INVALID_PATH');
  expectCode(() => security.resolveRepoRelative(repo, '.git/HEAD'), 'REPOSITORY_INTERNAL');
  expectCode(() => security.resolveRegisteredTarget(repoManager, outside, { mustExist: true }),
    'UNKNOWN_REPOSITORY');
  assert.strictEqual(
    security.resolveRegisteredTarget(repoManager, path.join(repo, 'inside.txt'), {
      mustExist: true, regularFile: true,
    }).path,
    path.join(repo, 'inside.txt'));
  const read = security.readRegisteredFile(repoManager, path.join(repo, 'inside.txt'));
  assert.strictEqual(Buffer.from(read.base64, 'base64').toString('utf8'), 'inside');
  const capped = security.readRegisteredFile(repoManager, path.join(repo, 'inside.txt'), { max: 2 });
  assert.deepStrictEqual(capped, { ok: false, tooBig: true, size: 6 });
  expectCode(() => security.readRegisteredFile(repoManager, outside), 'UNKNOWN_REPOSITORY');

  const out = async (_repo, argv) => {
    if (argv[0] === 'rev-parse' && argv[1] === '--absolute-git-dir') return path.join(repo, '.git');
    return '';
  };
  const traversalRead = hidden.read(repo, '../outside.txt');
  assert.strictEqual(traversalRead.code, 'INVALID_PATH');
  const traversalDelete = await hidden.remove(repo, ['../outside.txt'], out);
  assert.deepStrictEqual(traversalDelete.deleted, []);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'do not delete');

  const unsafeRestore = await gitSvc.stashRestore(
    repo, 'a'.repeat(40), ['../outside.txt'], { drop: false });
  assert.strictEqual(unsafeRestore.ok, false);
  assert.match(unsafeRestore.stderr, /unsafe stash path/);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'do not delete');

  const link = path.join(repo, 'linked.txt');
  try {
    fs.symlinkSync(outside, link, 'file');
    expectCode(() => security.resolveRepoRelative(repo, 'linked.txt', { mustExist: true }), 'SYMLINK');
    expectCode(() => security.readRegisteredFile(repoManager, link), 'SYMLINK');
    const linkedRead = hidden.read(repo, 'linked.txt');
    assert.strictEqual(linkedRead.code, 'SYMLINK');
    const linkedDelete = await hidden.remove(repo, ['linked.txt'], out);
    assert.deepStrictEqual(linkedDelete.deleted, []);
    assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'do not delete');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(error && error.code)) throw error;
    console.log('security boundaries: symlink case skipped (OS privilege unavailable)');
  }
}

async function testGitAndIpcBoundary(tmp) {
  assert.strictEqual(security.validateUserGitArgv(['status', '--short']).ok, true);
  assert.strictEqual(security.validateUserGitArgv(['-c', 'alias.x=!cmd', 'x']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['config', 'alias.x', '!cmd']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['difftool']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['fetch', 'ext::sh -c calc']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['fetch', 'helper://payload']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['fetch', 'https://gitlab.com/group/repo.git']).ok, true);
  assert.strictEqual(security.validateUserGitArgv(['diff', '--output=/tmp/leak']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['apply', '../outside.patch']).ok, false);
  assert.strictEqual(security.validateUserGitArgv(['worktree', 'add', '/tmp/elsewhere']).ok, false);

  const repo = path.join(tmp, 'registered');
  fs.mkdirSync(repo, { recursive: true });
  const handlers = new Map();
  const ipcMain = { handle(channel, fn) { handlers.set(channel, fn); } };
  const repoManager = { repos: [{ path: repo, name: 'fixture' }] };
  registerIpc(ipcMain, { repoManager, isTrustedSender: (event) => event && event.trusted === true });

  const originalRun = gitSvc.runUserGit;
  let calls = 0;
  gitSvc.runUserGit = async () => { calls++; return { ok: true }; };
  try {
    const foreign = await handlers.get('git:run')({ trusted: false }, { repo, argv: ['status'] });
    assert.strictEqual(foreign.ok, false);
    assert.strictEqual(calls, 0);

    const unknownRepo = await handlers.get('git:run')(
      { trusted: true }, { repo: tmp, argv: ['status'] });
    assert.strictEqual(unknownRepo.ok, false);
    assert.strictEqual(calls, 0);

    const alias = await handlers.get('git:run')(
      { trusted: true }, { repo, argv: ['-c', 'alias.x=!cmd', 'x'] });
    assert.strictEqual(alias.ok, true);
    assert.strictEqual(alias.data.ok, false);
    assert.strictEqual(alias.data.code, 'UNSAFE_GIT_COMMAND');
    assert.strictEqual(calls, 0);

    const safe = await handlers.get('git:run')(
      { trusted: true }, { repo, argv: ['status', '--short'] });
    assert.strictEqual(safe.ok, true);
    assert.strictEqual(safe.data.ok, true);
    assert.strictEqual(calls, 1);
  } finally {
    gitSvc.runUserGit = originalRun;
    try { require('../src/main/lock-service').dispose(); } catch { /* no worker was started */ }
  }
}

function testElectronWindowHardening() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
  assert.match(source, /sandbox:\s*true/);
  assert.match(source, /setWindowOpenHandler\(\(\)\s*=>\s*\(\{ action: 'deny' \}\)\)/);
  assert.match(source, /will-navigate/);
  assert.match(source, /will-attach-webview/);
  assert.doesNotMatch(source, /ipcMain\.handle\('(?:app|update):/);
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-security-'));
  try {
    await testPreloadAllowlist();
    testSenderBoundary();
    await testPaths(tmp);
    await testGitAndIpcBoundary(tmp);
    testElectronWindowHardening();
    console.log('security boundaries: ok');
  } finally {
    const resolved = path.resolve(tmp);
    const temp = path.resolve(os.tmpdir());
    if (resolved.startsWith(temp + path.sep)) fs.rmSync(resolved, { recursive: true, force: true });
  }
})().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
