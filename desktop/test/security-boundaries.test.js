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
  const zooms=[],styles=[];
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
        webFrame: {setZoomFactor(value){zooms.push(value);}},
      };
    },
    console,
    Promise,
    Set,
    Object,
    Error,
    String,
    process: { platform: 'win32' },
    document: {documentElement:{style:{setProperty(key,value){styles.push([key,value]);}}}},
  }, { filename: 'preload.js' });

  await api.invoke('git:status', { repo: '/saved' });
  assert.strictEqual(calls[0].channel, 'git:status');
  await api.invoke('git:statusAndBranch', { repo: '/saved' });
  assert.strictEqual(calls[1].channel, 'git:statusAndBranch');
  await assert.rejects(api.invoke('electron:arbitrary', {}), /not available/);
  assert.strictEqual(calls.length, 2, 'denied invoke reached ipcRenderer');
  assert.strictEqual(api.customWindowControls, true);
  await api.invoke('app:windowState');
  await api.invoke('app:windowAction', {action:'maximize'});
  assert.deepStrictEqual(calls.slice(-2).map(x=>x.channel), ['app:windowState', 'app:windowAction']);
  const unsubscribe = api.on('not:an:event', () => {});
  assert.strictEqual(typeof unsubscribe, 'function');
  assert.strictEqual(listeners.length, 0, 'denied subscription reached ipcRenderer');
  api.on('coord:pushRefused', () => {});
  assert.strictEqual(listeners.length, 1);
  for(const value of [null,undefined,NaN,Infinity,'200',{},true])assert.strictEqual(api.setTextScale(value),false);
  assert.strictEqual(zooms.length,0,'invalid zoom capability payloads must have no effect');
  for(const value of [15,175.5,400,-1])assert.strictEqual(api.setTextScale(value),true);
  assert.deepStrictEqual(zooms,[.25,1.755,2,.25]);
  assert.strictEqual(styles.length,16,'zoom compensation stays limited to four CSS properties');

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
  for (const rel of ['src/.GiT/config', 'git~1/config']) {
    expectCode(() => security.normalizeRepoRelative(rel), 'REPOSITORY_INTERNAL');
  }
  for (const rel of ['.git./config', '.git /config', 'inside.txt:secret', 'src/NUL.txt', 'line\n*.secret']) {
    expectCode(() => security.normalizeRepoRelative(rel), 'INVALID_PATH');
  }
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
  // Atomic replacement of a hardlinked .gitignore must not truncate its other name.
  fs.linkSync(outside, path.join(repo, '.gitignore'));
  const ignore = await hidden.ignore(repo, ['inside.txt'], out, async () => ({ ok: true }));
  assert.strictEqual(ignore.ok, true);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'do not delete');
  assert.match(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), /\/inside\.txt/);

  // A short read used to expose the untouched tail of Buffer.allocUnsafe to the renderer.
  const originalReadSync = fs.readSync;
  let shortReads = 0;
  try {
    fs.readSync = (fd, buffer, offset, length, position) => {
      if (shortReads++ > 0) return 0;
      return originalReadSync(fd, buffer, offset, Math.min(length, 2), position);
    };
    const short = hidden.read(repo, 'inside.txt');
    assert.strictEqual(short.text, 'in', 'only initialized bytes may cross IPC');
  } finally { fs.readSync = originalReadSync; }

  // Simulate the Windows race where O_NOFOLLOW is unavailable: the descriptor must
  // still identify the same inode checked before open, not an attacker replacement.
  const originalOpen = fs.openSync;
  const selected = path.join(repo, 'inside.txt');
  const moved = path.join(repo, 'inside-original.txt');
  let replaced = false;
  try {
    fs.openSync = (file, ...args) => {
      if (file === selected && !replaced) {
        replaced = true;
        fs.renameSync(selected, moved);
        fs.linkSync(outside, selected);
      }
      return originalOpen(file, ...args);
    };
    expectCode(() => security.readRegisteredFile(repoManager, selected), 'FILE_CHANGED');
  } finally {
    fs.openSync = originalOpen;
    if (replaced) { fs.unlinkSync(selected); fs.renameSync(moved, selected); }
  }
  const originalLstat=fs.lstatSync,originalFstat=fs.fstatSync;
  const firstId=1n<<60n,nextId=firstId+1n;
  assert.strictEqual(Number(firstId),Number(nextId),'fixture must reproduce numeric file-ID rounding');
  try {
    fs.lstatSync=(file,options)=>{const st=originalLstat(file,options);if(file===selected)st.ino=options?.bigint?firstId:Number(firstId);return st;};
    fs.fstatSync=(fd,options)=>{const st=originalFstat(fd,options);st.ino=options?.bigint?nextId:Number(nextId);return st;};
    expectCode(()=>security.readRegisteredFile(repoManager,selected),'FILE_CHANGED');
  } finally {fs.lstatSync=originalLstat;fs.fstatSync=originalFstat;}
  const traversalRead = hidden.read(repo, '../outside.txt');
  assert.strictEqual(traversalRead.code, 'INVALID_PATH');
  const traversalDelete = await hidden.remove(repo, ['../outside.txt'], out);
  assert.deepStrictEqual(traversalDelete.deleted, []);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'do not delete');
  await assert.rejects(gitSvc.diff(repo, '../outside.txt'), (error) => error.code === 'INVALID_PATH');

  fs.writeFileSync(path.join(repo, 'large-untracked.txt'), Buffer.alloc(401 * 1024, 0x61));
  const cappedDiff = await gitSvc.diff(repo, 'large-untracked.txt');
  assert.strictEqual(cappedDiff.truncated, true);
  assert.strictEqual(cappedDiff.text, '');
  const fullDiff = await gitSvc.diff(repo, 'large-untracked.txt', { full: true });
  assert.strictEqual(fullDiff.untracked, true);
  assert.strictEqual(fullDiff.text.length, 401 * 1024, 'an explicit full preview stays available');
  fs.writeFileSync(path.join(repo, 'binary-untracked.bin'), Buffer.from([1, 0, 2]));
  const binaryDiff = await gitSvc.diff(repo, 'binary-untracked.bin');
  assert.strictEqual(binaryDiff.binary, true);
  assert.strictEqual(binaryDiff.text, '');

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
    fs.unlinkSync(path.join(repo, '.gitignore'));
    fs.symlinkSync(outside, path.join(repo, '.gitignore'), 'file');
    const refusedIgnore = await hidden.ignore(repo, ['inside.txt'], out, async () => ({ ok: true }));
    assert.strictEqual(refusedIgnore.ok, false);
    assert.strictEqual(refusedIgnore.code, 'SYMLINK');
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
  for (const argv of [
    ['rebase', '-x', 'calc'], ['rebase', '-ixcalc'], ['rebase', '--ex=calc'],
    ['fetch', '--upload-p=calc', 'origin'], ['diff', '--out=outside'],
    ['apply', '--build-fake-a=outside'], ['grep', '-Ocalc', 'needle'],
    ['branch', '--edit-desc'], ['cat-file', '--filt', 'HEAD:file'],
  ]) assert.strictEqual(security.validateUserGitArgv(argv).ok, false, argv.join(' '));

  const repo = path.join(tmp, 'registered');
  fs.mkdirSync(repo, { recursive: true });
  const handlers = new Map();
  const ipcMain = { handle(channel, fn) { handlers.set(channel, fn); } };
  const repoManager = { repos: [{ path: repo, name: 'fixture' }] };
  registerIpc(ipcMain, { repoManager, isTrustedSender: (event) => event && event.trusted === true });
  for (const channel of ['git:authenticate','git:authenticationTarget','git:cancelAuthentication']) {
    assert.equal((await handlers.get(channel)({ trusted: false }, { repo })).ok, false, 'authentication requires a trusted renderer');
    assert.equal((await handlers.get(channel)({ trusted: true }, { repo: tmp })).ok, false, 'authentication requires a saved repository');
  }

  const originalRun = gitSvc.runUserGit;
  const originalTestRemote = gitSvc.testRemote;
  let calls = 0;
  gitSvc.runUserGit = async () => { calls++; return { ok: true }; };
  gitSvc.testRemote = async () => { calls++; return { ok: true }; };
  try {
    const foreign = await handlers.get('git:run')({ trusted: false }, { repo, argv: ['status'] });
    assert.strictEqual(foreign.ok, false);
    assert.strictEqual(calls, 0);

    for (const url of ['--upload-pack=calc', 'ext::calc', 'helper://payload']) {
      const result = await handlers.get('git:testRemote')({ trusted: true }, { repo, url });
      assert.strictEqual(result.ok, false, `unsafe URL reached the dedicated test route: ${url}`);
      assert.strictEqual(calls, 0);
    }
    expectCode(() => security.validateGitPayload('git:checkout', { branch: '--orphan=bad' }), 'UNSAFE_GIT_ARGUMENT');
    assert.doesNotThrow(() => security.validateGitPayload('git:testRemote', { url: 'git@gitlab.com:team/project.git' }));

    const missingRepo = await handlers.get('git:run')({ trusted: true }, { argv: ['status'] });
    assert.strictEqual(missingRepo.ok, false, 'missing repository must not inherit the app cwd');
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
    gitSvc.testRemote = originalTestRemote;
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
