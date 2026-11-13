'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');
const { createConnectService, registerConnectIpc, runProjectGit } = require('../src/main/repo-connect');
const { RepoManager } = require('../src/main/repo-manager');
const fixture = require('./standalone-project-fixture').standaloneProjectFixture();
const root = fixture.root;
const oldEnv = { ...process.env };
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const git = (folder, args) => cp.execFileSync('git', args, { cwd: folder, windowsHide: true,
  encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function project(name) {
  const folder = path.join(root, name);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'existing.txt'), 'existing project bytes\n');
  return folder;
}
const payload = { url: 'https://example.invalid/team/project', id: 'connect-request' };
const owner = new EventEmitter();
owner.isDestroyed = () => false;
owner.send = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  try {
    let folder = project('cancelled');
    let calls = 0;
    const service = createConnectService({ repoManager: {}, chooseFolder: async () => null,
      run: async () => { calls++; return { ok: true }; } });
    check((await service.start(owner, payload)).errorCode === 'CANCELLED' && calls === 0, 'cancelled picker does not run Git');
    check((await service.start(owner, { ...payload, url: 'ext::bad' })).errorCode === 'URL', 'unsafe repository addresses are rejected');
    check((await service.start(owner, null)).errorCode === 'URL', 'malformed payload fails safely');
    const offline = createConnectService({ repoManager: {}, chooseFolder: () => { throw Error('unexpected picker'); }, offline: () => true });
    check((await offline.start(owner, payload)).errorCode === 'OFFLINE', 'Offline starts no picker or network');

    for (const response of [{ ok: false, errorCode: 'ACCESS' }]) {
      const refused = createConnectService({ repoManager: {}, chooseFolder: async () => folder, run: async () => response });
      const result = await refused.start(owner, payload);
      check(result.errorCode === 'ACCESS', 'inaccessible server refuses setup');
      check(!fs.existsSync(path.join(folder, '.git')) && fs.readFileSync(path.join(folder, 'existing.txt'), 'utf8') === 'existing project bytes\n', 'remote refusal leaves project bytes and metadata untouched');
    }
    fs.mkdirSync(path.join(folder, '.git'));
    fs.writeFileSync(path.join(folder, '.git', 'preserve'), 'original metadata');
    const existing = createConnectService({ repoManager: {}, chooseFolder: async () => folder,
      run: async () => { throw Error('must refuse before Git'); } });
    check((await existing.start(owner, payload)).errorCode === 'EXISTS', 'existing Git metadata is never reinitialized');
    const nested = path.join(folder, 'nested'); fs.mkdirSync(nested);
    const nestedService = createConnectService({ repoManager: {}, chooseFolder: async () => nested,
      run: async () => { throw Error('must refuse before Git'); } });
    check((await nestedService.start(owner, payload)).errorCode === 'NESTED', 'nested folders cannot accidentally initialize another repository');
    check(fs.readFileSync(path.join(folder, '.git', 'preserve'), 'utf8') === 'original metadata', 'existing metadata remains exact');

    folder = project('pending');
    let started = false;
    const pending = createConnectService({ repoManager: {}, chooseFolder: async () => folder,
      run: async (_folder, _args, signal) => { started = true; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); return { ok: false, errorCode: 'CANCELLED' }; } });
    const request = pending.start(owner, payload);
    while (!started) await tick();
    check((await pending.start(owner, payload)).errorCode === 'BUSY', 'duplicate initialization is excluded');
    check(!pending.cancel(new EventEmitter(), payload.id).ok && !pending.cancel(owner, 'other-request').ok, 'cancellation is scoped to owner and request');
    check(pending.cancel(owner, payload.id).ok, 'request owner can cancel verification');
    check((await request).errorCode === 'CANCELLED' && !fs.existsSync(path.join(folder, '.git')), 'cancelled verification creates no Git metadata');
    check(owner.listenerCount('destroyed') === 0, 'renderer lifetime listeners are released');

    folder = project('racing-init');
    const race = createConnectService({ repoManager: {}, chooseFolder: async () => folder, run: async () => {
      fs.mkdirSync(path.join(folder, '.git')); fs.writeFileSync(path.join(folder, '.git', 'preserve'), 'external initializer'); return { ok: true };
    } });
    check((await race.start(owner, payload)).errorCode === 'EXISTS', 'external Git initialization wins the reservation race');
    check(fs.readFileSync(path.join(folder, '.git', 'preserve'), 'utf8') === 'external initializer', 'external metadata is preserved');

    const moved = project('moved-during-verification');
    const retained = path.join(root, 'retained-project');
    const switched = createConnectService({ repoManager: {}, chooseFolder: async () => moved, run: async () => {
      fs.renameSync(moved, retained); fs.mkdirSync(moved); return { ok: true };
    } });
    check((await switched.start(owner, payload)).errorCode === 'FOLDER' && !fs.existsSync(path.join(moved, '.git')),
      'a folder replaced during server verification is not initialized');
    check(fs.readFileSync(path.join(retained, 'existing.txt'), 'utf8') === 'existing project bytes\n', 'folder replacement preserves original project bytes');

    const channels = new Map(); let entered = 0, left = 0, picked = 0;
    registerConnectIpc({ handle: (name, callback) => channels.set(name, callback) }, {
      repoManager: {}, isTrustedSender: event => event.trusted === true,
      enter: () => { entered++; return () => left++; }, chooseFolder: async () => { picked++; return null; },
    });
    check(!(await channels.get('repos:connect')({ sender: owner }, payload)).ok && entered === 0, 'untrusted IPC cannot initialize directories');
    check(!(await channels.get('repos:connectApply')({ sender: owner }, payload)).ok && entered === 0,
      'untrusted IPC cannot approve file replacements');
    check(!(await channels.get('repos:connectFile')({ sender: owner }, payload)).ok && entered === 0,
      'untrusted IPC cannot read comparison contents');
    const cancelled = await channels.get('repos:connect')({ sender: owner, trusted: true }, { ...payload, path: folder, parent: folder });
    check(cancelled.data.errorCode === 'CANCELLED' && picked === 1 && entered === left, 'renderer paths are ignored and safe quit waits for setup');

    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
    const remote = path.join(root, 'server.git');
    git(root, ['init', '--bare', '-q', '-b', 'main', remote]);
    const bare = createConnectService({ repoManager: {}, chooseFolder: async () => remote, run: async () => { throw Error('bare repository must be refused'); } });
    check((await bare.start(owner, payload)).errorCode === 'EXISTS' && !fs.existsSync(path.join(remote, '.git')),
      'existing bare Git metadata cannot become project content');
    const shim = path.join(root, 'ssh.cjs');
    fs.writeFileSync(shim, "const {spawn}=require('child_process');const command=process.argv.at(-1)||'';const kind=command.startsWith('git-receive-pack')?'receive-pack':'upload-pack';const p=spawn('git',[kind,process.env.GC_CONNECT_REMOTE],{stdio:'inherit',windowsHide:true});p.on('exit',c=>process.exit(c||0));");
    process.env.GIT_SSH_COMMAND = `"${process.execPath.replace(/\\/g, '/')}" "${shim.replace(/\\/g, '/')}"`;
    process.env.GIT_SSH_VARIANT = 'ssh'; process.env.GC_CONNECT_REMOTE = remote;
    const address = 'ssh://git@example.invalid/team/project.git';
    folder = project('real project with spaces');
    fs.writeFileSync(path.join(folder, 'binary.bin'), Buffer.from([0, 1, 2, 255]));
    const manager = new RepoManager(path.join(root, 'settings'));
    const progress = [];
    const actual = createConnectService({ repoManager: manager, chooseFolder: async () => folder });
    const connected = await actual.start(owner, { ...payload, url: address }, item => progress.push(item));
    check(connected.ok && manager.listSaved().some(entry => entry.path === folder), 'real Git initialization registers the existing project');
    check(fs.readFileSync(path.join(folder, 'existing.txt'), 'utf8') === 'existing project bytes\n' &&
      fs.readFileSync(path.join(folder, 'binary.bin')).equals(Buffer.from([0, 1, 2, 255])), 'existing text and binary files remain byte-identical');
    check(git(folder, ['remote', 'get-url', 'origin']) === address, 'canonical origin points at the selected repository');
    check(git(folder, ['symbolic-ref', '--short', 'HEAD']) === 'main', 'new project starts on main');
    check(git(folder, ['ls-files', '--stage']) === '', 'setup does not stage project contents');
    const model = await require('../src/main/git-service').statusAndBranch(folder);
    check(model.branch.branch === 'main' && model.status.untracked.includes('existing.txt') &&
      model.status.untracked.includes('binary.bin'), 'newborn repository exposes its existing files through the normal status model');
    check((await require('../src/main/git-service').log(folder)).length === 0, 'newborn repository opens with empty history rather than a read error');
    check(git(root, ['--git-dir=' + remote, 'for-each-ref']) === '', 'setup does not publish commits or create remote refs');
    check(progress.map(item => item.phase).join(',') === 'choose,connect,initialize,done', 'setup progress reports each real phase');
    git(folder, ['config', 'user.name', 'DemoUser']); git(folder, ['config', 'user.email', 'demo@example.test']);
    git(folder, ['add', '.']); git(folder, ['commit', '-qm', 'Existing project fixture']); git(folder, ['push', '-q', 'origin', 'main']);
    check(git(root, ['--git-dir=' + remote, 'rev-parse', 'refs/heads/main']) === git(folder, ['rev-parse', 'HEAD']), 'first manual commit and Push reach the selected server');
    const another = project('nonempty-server');
    const nonempty = createConnectService({ repoManager: manager, chooseFolder: async () => another });
    const proposed = await nonempty.start(owner, { ...payload, url: address });
    check(proposed.review?.additions === 1 && proposed.review.conflicts === 0 && !fs.existsSync(path.join(another, '.git')),
      'nonempty history produces a real comparison before any local initialization');
    check((await nonempty.apply(new EventEmitter(), { id: payload.id, token: proposed.review.token, choices: [] })).errorCode === 'PLAN_EXPIRED',
      'another renderer cannot approve a pending project comparison');
    const imported = await nonempty.apply(owner, { id: payload.id, token: proposed.review.token, choices: [] });
    check(imported.ok && git(another, ['rev-parse', 'HEAD']) === git(root, ['--git-dir=' + remote, 'rev-parse', 'main']),
      'approved connection preserves server history as the local baseline ' + JSON.stringify({ code: imported.errorCode, partial: imported.partial }));
    check(fs.readFileSync(path.join(another, 'binary.bin')).equals(Buffer.from([0, 1, 2, 255])) &&
      fs.readFileSync(path.join(another, 'existing.txt'), 'utf8') === 'existing project bytes\n',
      'server-only files are imported without replacing existing identical files');

    const partialFolder = project('partial-setup');
    const partial = createConnectService({ repoManager: { add: () => { throw Error('must not register'); } },
      chooseFolder: async () => partialFolder,
      run: async (...args) => args[1][0] === 'remote' ? { ok: false, errorCode: 'FAILED' } : runProjectGit(...args),
    });
    process.env.GC_CONNECT_REMOTE = path.join(root, 'empty-again.git');
    git(root, ['init', '--bare', '-q', process.env.GC_CONNECT_REMOTE]);
    const incomplete = await partial.start(owner, { ...payload, url: address });
    check(!incomplete.ok && incomplete.partial && incomplete.path === partialFolder, 'partial local failure is explicit and retains its recovery path');
    check(fs.readFileSync(path.join(partialFolder, 'existing.txt'), 'utf8') === 'existing project bytes\n', 'partial setup never removes or rewrites project files');
    console.log(`ALL PASS: repo connect ${checks} checks`);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
    fixture.cleanup();
  }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
