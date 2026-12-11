'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const { cloneTarget, runClone, createCloneService, registerCloneIpc } = require('../src/main/repo-clone');
const { RepoManager } = require('../src/main/repo-manager');

let checks = 0;
function check(value, message) { assert.ok(value, message); checks++; }
const root = fs.mkdtempSync(path.join(path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache')), 'clone-workflow-'));
const originalEnv = { ...process.env };
const git = (cwd, args) => execFileSync('git', args, { cwd, windowsHide:true, stdio:['ignore','pipe','pipe'] }).toString().trim();
const wait = () => new Promise(resolve => setImmediate(resolve));

(async () => {
  try {
    check(cloneTarget('https://gitlab.com/team/project').name === 'project', 'plain project links work without .git');
    check(cloneTarget('https://github.com/team/project.git/').name === 'project', 'optional .git and trailing slash');
    check(cloneTarget('git@example.invalid:team/project.git').url === 'ssh://git@example.invalid/team/project.git', 'SCP SSH normalized');
    check(cloneTarget('ssh://git@example.invalid:2222/team/project.git').name === 'project', 'custom SSH port');
    for (const input of [null, {}, '', '--upload-pack=bad', 'ext::bad', 'file:///tmp/repo', 'D:/Projects/DemoGame',
      'http://example.invalid/team/repo', 'https://user:secret@example.invalid/team/repo', 'https://user@example.invalid/team/repo',
      'https://example.invalid/team/repo?token=demo', 'https://example.invalid/team/repo#x',
      'https://example.invalid/team/repo/-/tree/main', 'https://example.invalid/team/../repo',
      'https://example.invalid/team/%2e%2e/repo', 'https://example.invalid/team/con.git',
      'https://example.invalid/team/repo.','ssh://user@example.invalid/team/repo', 'https://example.invalid/team/rep\no']) {
      check(cloneTarget(input) === null, 'unsafe or non-project address rejected');
    }
    const owner = new EventEmitter(), other = new EventEmitter();
    const parent = path.join(root, 'destination with spaces'); fs.mkdirSync(parent);
    const saved = [], progress = [];
    let runs = 0, choice = parent;
    const service = createCloneService({repoManager:{add:async target => {saved.push(target);return {ok:true};}},
      chooseParent:async () => choice, run:async () => {runs++;return {ok:true};}});
    const payload = {url:'https://example.invalid/team/project.git', id:'request-1'};
    let result = await service.start(owner, payload, item => progress.push(item));
    check(result.ok && result.path === path.join(parent,'project') && saved.length === 1, 'successful clone registered once in new child folder');
    check(progress[0].phase === 'choose' && progress.at(-1).phase === 'done', 'folder choice and completion reported');
    fs.writeFileSync(path.join(result.path,'preserve.txt'),'existing data');
    result = await service.start(owner,payload);
    check(result.errorCode === 'EXISTS' && runs === 1 && fs.readFileSync(path.join(parent,'project/preserve.txt'),'utf8') === 'existing data', 'existing folder never reused or overwritten');
    choice = null;
    check((await service.start(owner,payload)).errorCode === 'CANCELLED' && runs === 1, 'native dialog cancellation does not start Git');
    check((await service.start(owner,null)).errorCode === 'URL', 'malformed IPC is structured failure');
    const offline = createCloneService({repoManager:{},chooseParent:async () => {throw Error('must not open');},offline:()=>true});
    check((await offline.start(owner,payload)).errorCode === 'OFFLINE', 'offline starts no network/dialog');
    let release, started = false;
    const pending = createCloneService({repoManager:{add:()=>{throw Error('must not register');}},chooseParent:async()=>parent,
      run:async (_p,_t,_u,signal) => {started=true;await new Promise(resolve=>{release=resolve;signal.addEventListener('abort',resolve,{once:true});});return {ok:false,errorCode:'CANCELLED'};}});
    const inflight = pending.start(owner,{...payload,url:'https://example.invalid/team/cancelled'});
    while (!started) await wait();
    check((await pending.start(owner,payload)).errorCode === 'BUSY', 'duplicate starts coalesced by exclusion');
    check(!pending.cancel(other,payload.id).ok && !pending.cancel(owner,'wrong').ok, 'other sender/request cannot cancel');
    check(pending.cancel(owner,payload.id).ok, 'owner may cancel'); release();
    result = await inflight;
    check(result.errorCode === 'CANCELLED' && result.partial && fs.existsSync(result.path), 'partial destination preserved on cancellation');
    check(owner.listenerCount('destroyed') === 0, 'sender listener released');
    const channels = new Map(); let entered = 0, left = 0, dialogs = 0;
    registerCloneIpc({handle:(name,fn)=>channels.set(name,fn)}, {repoManager:{add:()=>({ok:true})},
      isTrustedSender:event=>event.trusted === true, enter:()=>{entered++;return ()=>left++;},
      chooseParent:async()=>{dialogs++;return null;}});
    check(!(await channels.get('repos:clone')({sender:owner},payload)).ok && entered === 0, 'untrusted IPC cannot create files or open native picker');
    result = await channels.get('repos:clone')({trusted:true,sender:owner},{...payload,parent:root,path:root});
    check(result.data.errorCode === 'CANCELLED' && entered === left && dialogs === 1, 'renderer paths ignored; clone participates in safe quit gate');

    // Real Git protocol and checkout via a test-only SSH transport, without network,
    // credentials or a renderer-supplied local path capability in production.
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    const config = path.join(root,'gitconfig'); fs.writeFileSync(config,''); process.env.GIT_CONFIG_GLOBAL = config;
    process.env.GIT_CEILING_DIRECTORIES = root;
    const source = path.join(root,'source'), remote = path.join(root,'remote.git'); fs.mkdirSync(source);
    git(source,['init','-b','main']); git(source,['config','user.name','DemoUser']); git(source,['config','user.email','demo@example.test']);
    fs.writeFileSync(path.join(source,'readme.txt'),'clone contents\n'); git(source,['add','.']);git(source,['commit','-m','Initial fixture']);
    git(root,['clone','--bare',source,remote]);
    const shim = path.join(root,'ssh.cjs');
    fs.writeFileSync(shim, "const {spawn}=require('child_process'); if(process.env.GC_CLONE_DELAY)setTimeout(()=>{},30000);else {const p=spawn('git',['upload-pack',process.env.GC_CLONE_REMOTE],{stdio:'inherit',windowsHide:true});p.on('exit',c=>process.exit(c||0));}");
    process.env.GIT_SSH_COMMAND = `"${process.execPath.replace(/\\/g,'/')}" "${shim.replace(/\\/g,'/')}"`;
    process.env.GIT_SSH_VARIANT = 'ssh'; process.env.GC_CLONE_REMOTE = remote;
    const manager = new RepoManager(path.join(root,'settings'));
    const actual = createCloneService({repoManager:manager,chooseParent:async()=>parent});
    const actualProgress = [];
    result = await actual.start(owner,{url:'ssh://git@example.invalid/team/actual.git',id:'real'},item=>actualProgress.push(item));
    check(result.ok && manager.list().length === 1 && fs.readFileSync(path.join(result.path,'readme.txt'),'utf8') === 'clone contents\n', 'real Git clone downloads and opens a complete working tree');
    check(git(result.path,['rev-parse','HEAD']) === git(source,['rev-parse','HEAD']), 'cloned HEAD matches original');
    check(git(result.path,['remote','get-url','origin']) === 'ssh://git@example.invalid/team/actual.git', 'canonical origin saved');
    check(actualProgress.some(p=>p.phase === 'receive' && p.percent === 100), 'real Git numerical progress delivered');
    const abortTarget = path.join(parent,'abort-real'); fs.mkdirSync(abortTarget);
    process.env.GC_CLONE_DELAY = '1';
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(),500);
    const cancelResult = await runClone(parent,abortTarget,'ssh://git@example.invalid/team/repo.git',controller.signal,()=>{});
    clearTimeout(timer);
    check(cancelResult.errorCode === 'CANCELLED', 'real Git and SSH helper process tree cancellation completes');
    console.log(`REPO CLONE: ${checks} checks passed`);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env,originalEnv);
    // Only this fixture owns root; no user-chosen clone destination is ever deleted.
    if (path.dirname(root) === path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache')) && path.basename(root).startsWith('clone-workflow-')) fs.rmSync(root,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
