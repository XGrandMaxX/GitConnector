'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process'), assert = require('assert/strict');
const { EventEmitter } = require('events');
const { createConnectService } = require('../src/main/repo-connect');
const { safeName } = require('../src/main/repo-connect-review');
const fixture = require('./standalone-project-fixture').standaloneProjectFixture(), root = fixture.root;
const originalEnv = { ...process.env }; let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const git = (cwd, args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (folder, file, text) => { fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); fs.writeFileSync(path.join(folder, file), text); };
const owner = new EventEmitter(), payload = { url: 'ssh://git@example.invalid/team/project.git', id: 'review-test' };
const services = [];
function service(name) {
  const folder = path.join(root, name); fs.mkdirSync(folder);
  const api = createConnectService({ chooseFolder: async () => folder, repoManager: { add: async () => ({ ok: true }) } });
  services.push(api); return { folder, api };
}
const choose = (result, keep = 'local') => ({ id: payload.id, token: result.review.token,
  choices: result.review.files.filter(row => row.kind === 'conflict').map(row => ({ index: row.index, keep })) });
(async () => {
  try {
    process.env.GIT_CONFIG_NOSYSTEM = '1'; process.env.GIT_CONFIG_GLOBAL = path.join(root, 'global-config');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '');
    const remote = path.join(root, 'remote.git'), seed = path.join(root, 'seed');
    git(root, ['init', '--bare', '-q', '-b', 'main', remote]); git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'DemoUser']); git(seed, ['config', 'user.email', 'demo@example.test']);
    git(seed, ['config', 'core.autocrlf', 'false']);
    put(seed, 'README.md', 'server readme\n'); put(seed, 'code.txt', 'server code\n');
    put(seed, 'same.txt', 'identical\n'); put(seed, 'nested/server.txt', 'server-only\n');
    git(seed, ['add', '.']); git(seed, ['commit', '-qm', 'Server fixture']); git(seed, ['push', '-q', 'origin', 'main']);
    const originalTip = git(seed, ['rev-parse', 'HEAD']);
    const shim = path.join(root, 'ssh.cjs');
    fs.writeFileSync(shim, "const cp=require('child_process');const k=(process.argv.at(-1)||'').startsWith('git-receive-pack')?'receive-pack':'upload-pack';const p=cp.spawn('git',[k,process.env.GC_CONNECT_REMOTE],{stdio:'inherit',windowsHide:true});p.on('exit',c=>process.exit(c||0));");
    process.env.GIT_SSH_COMMAND = `"${process.execPath.replace(/\\/g, '/')}" "${shim.replace(/\\/g, '/')}"`;
    process.env.GIT_SSH_VARIANT = 'ssh'; process.env.GC_CONNECT_REMOTE = remote;

    let { folder, api } = service('version-selection');
    put(folder, 'README.md', 'local readme\n'); put(folder, 'code.txt', 'local code\n');
    put(folder, 'same.txt', 'identical\n'); put(folder, 'private-local.txt', 'local-only\n');
    let result = await api.start(owner, payload);
    check(result.review.conflicts === 2 && result.review.additions === 1 && result.review.unchanged === 1, 'comparison distinguishes collisions, additions and identical files');
    check(!fs.existsSync(path.join(folder, '.git')), 'review does not initialize or mutate the chosen project');
    const readme = result.review.files.find(row => row.name === 'README.md');
    const preview = await api.file(owner, { id: payload.id, token: result.review.token, index: readme.index });
    check(preview.data.local === 'local readme\n' && preview.data.remote === 'server readme\n', 'two-sided preview reads the correct local and remote versions');
    check((await api.file(new EventEmitter(), { id: payload.id, token: result.review.token, index: readme.index })).errorCode === 'PLAN_EXPIRED', 'preview capability belongs to its renderer');
    check((await api.apply(owner, { id: payload.id, token: 'forged', choices: [] })).errorCode === 'PLAN_EXPIRED', 'forged plan token cannot apply changes');
    let selections = choose(result);
    if (process.platform === 'win32') selections.choices.find(item => result.review.files[item.index].name === 'code.txt').keep = 'remote';
    const connected = await api.apply(owner, selections);
    check(connected.ok && git(folder, ['rev-parse', 'HEAD']) === originalTip, 'connection is based on existing server history');
    check(git(folder, ['config', '--get', 'remote.origin.fetch']) === '+refs/heads/*:refs/remotes/origin/*', 'ordinary Fetch keeps all server branches available');
    check(fs.readFileSync(path.join(folder, 'README.md'), 'utf8') === 'local readme\n', 'local choice preserves local README');
    check(fs.readFileSync(path.join(folder, 'nested/server.txt'), 'utf8') === 'server-only\n', 'server-only file is added');
    check(fs.readFileSync(path.join(folder, 'private-local.txt'), 'utf8') === 'local-only\n', 'unrelated local file is preserved');
    check(git(folder, ['diff', '--cached', '--name-only']) === '', 'connection does not stage or commit local changes');
    check(git(root, ['--git-dir=' + remote, 'rev-parse', 'main']) === originalTip, 'connection never pushes a change to the server');
    if (process.platform === 'win32') {
      check(fs.readFileSync(path.join(folder, 'code.txt'), 'utf8') === 'server code\n', 'server choice replaces the complete local file');
      const backup = fs.readdirSync(connected.backupPath).find(name => name.endsWith('.local-backup'));
      check(fs.readFileSync(path.join(connected.backupPath, backup), 'utf8') === 'local code\n', 'native replacement preserves the displaced local bytes');
    }
    git(folder, ['config', 'user.name', 'DemoUser']); git(folder, ['config', 'user.email', 'demo@example.test']);
    git(folder, ['add', '.']); git(folder, ['commit', '-qm', 'Project fixture']); git(folder, ['push', '-q', 'origin', 'main']);
    check(git(root, ['--git-dir=' + remote, 'rev-parse', 'main']) === git(folder, ['rev-parse', 'HEAD']), 'first manual commit pushes normally without force or unrelated-history merge');

    ({ folder, api } = service('changed-local')); put(folder, 'README.md', 'before review\n');
    result = await api.start(owner, payload); put(folder, 'README.md', 'newer edit\n');
    const stale = await api.apply(owner, choose(result));
    check(stale.errorCode === 'PLAN_STALE' && !fs.existsSync(path.join(folder, '.git')) && fs.readFileSync(path.join(folder, 'README.md'), 'utf8') === 'newer edit\n', 'a concurrent local save invalidates approval before project initialization');

    ({ folder, api } = service('changed-server')); result = await api.start(owner, payload);
    git(seed, ['pull', '-q', '--ff-only', 'origin', 'main']); put(seed, 'README.md', 'new server revision\n');
    git(seed, ['add', '.']); git(seed, ['commit', '-qm', 'New server fixture']); git(seed, ['push', '-q', 'origin', 'main']);
    const changed = await api.apply(owner, choose(result));
    check(changed.errorCode === 'REMOTE_CHANGED' && !fs.existsSync(path.join(folder, '.git')), 'changed server tip requires a new comparison');

    ({ folder, api } = service('cancelled-review')); result = await api.start(owner, payload);
    check(api.cancel(owner, payload.id).ok && !fs.existsSync(path.join(folder, '.git')), 'cancelling a comparison preserves the project');
    check((await api.apply(owner, choose(result))).errorCode === 'PLAN_EXPIRED', 'cancelled capability cannot be replayed');

    for (let i = 0; i < 51; i++) put(seed, 'many/file-' + i + '.txt', 'server\n');
    put(seed, 'large.txt', 'small server file\n'); git(seed, ['add', '.']); git(seed, ['commit', '-qm', 'Many files fixture']); git(seed, ['push', '-q', 'origin', 'main']);
    ({ folder, api } = service('many-files'));
    for (let i = 0; i < 51; i++) put(folder, 'many/file-' + i + '.txt', 'local\n');
    result = await api.start(owner, payload);
    check(result.review.conflicts === 51, '51 file collisions are reported exactly');
    check((await api.apply(owner, choose(result))).errorCode === 'MANY_CONFIRM' && !fs.existsSync(path.join(folder, '.git')), 'more than 50 conflicts require separate manual confirmation');
    result = await api.start(owner, payload);
    check((await api.apply(owner, { ...choose(result), manualMany: true })).ok && fs.readFileSync(path.join(folder, 'many/file-50.txt'), 'utf8') === 'local\n', 'manual continuation resolves more than 50 files without dropping local content');
    check(git(folder, ['rev-list', '--count', 'HEAD']) === git(seed, ['rev-list', '--count', 'HEAD']), 'complete existing commit history remains visible locally');

    ({ folder, api } = service('bounded-preview')); put(folder, 'large.txt', Buffer.alloc(70000, 65));
    result = await api.start(owner, payload);
    const large = result.review.files.find(row => row.name === 'large.txt');
    check((await api.file(owner, { id: payload.id, token: result.review.token, index: large.index })).data.localUnavailable, 'large file previews remain bounded');
    api.cancel(owner, payload.id);
    ({ folder, api } = service('invalid-selection')); result = await api.start(owner, payload);
    check((await api.apply(owner, { ...choose(result), choices: [{ index: 99999, keep: 'remote' }] })).errorCode === 'INVALID_SELECTION' && !fs.existsSync(path.join(folder, '.git')), 'renderer cannot invent file capabilities');
    check(['../file', '.git/config', 'a:b', 'NUL.txt', '/absolute', 'name.'].every(name => !safeName(name)), 'unsafe and reserved paths are refused');
    check(owner.listenerCount('destroyed') === 0, 'pending plan lifecycle listeners are released');
    console.log('ALL PASS: repo connect review ' + checks + ' checks; real history, choices, backups, stale plans, 51 conflicts and manual Push');
  } finally {
    for (const api of services) api.cancel(owner, payload.id);
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv); fixture.cleanup();
  }
})().catch(e => { console.error(e.stack); process.exitCode = 1; });
