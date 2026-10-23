'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const mode = require('../../scripts/coordination-mode');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-offline-'));
const home = path.join(temporary, 'home');
const local = mode.createMode(path.join(home, '.gitconnector-desktop'));
const originalIsOffline = mode.isOffline;
const originalSpawn = cp.spawnSync;
let launches = 0, passed = 0;
function check(condition, message) { assert(condition, message); passed++; }

(async () => {
  check(!local.isOffline() && !fs.existsSync(home), 'Online must be the default without creating files');
  local.setOffline(true);
  check(local.isOffline(), 'Offline mode must be persisted');
  check(mode.createMode(path.dirname(local.file)).isOffline(), 'A new process must see the shared preference');
  const before = fs.readFileSync(local.file, 'utf8');
  assert.throws(() => local.setOffline('false')); passed++;
  check(fs.readFileSync(local.file, 'utf8') === before, 'Invalid settings must not change persisted mode');
  fs.writeFileSync(local.file, 'x'.repeat(1025));
  check(!local.isOffline(), 'Oversized mode files must not be read or trusted');
  fs.writeFileSync(local.file, '{broken');
  check(!local.isOffline(), 'Malformed mode files must fail online');
  local.setOffline(true);
  const linked = path.join(temporary, 'linked.json'); fs.linkSync(local.file, linked);
  check(!local.isOffline(), 'Hard-linked preferences must not bypass checks');
  assert.throws(() => local.setOffline(false)); passed++;
  fs.unlinkSync(linked);
  local.setOffline(true);
  mode.isOffline = () => local.isOffline();
  cp.spawnSync = () => { launches++; throw new Error('Offline operation started Git'); };
  const eng = require('../src/main/engine');
  const repo = path.join(temporary, 'repo');
  fs.mkdirSync(path.join(repo, '.claude-connector'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude-connector/config.json'), JSON.stringify({ owner: 'kept', autoClaimLocalChanges: true, publishWorkingCopy: true, lockIgnore: ['*.tmp'] }));
  const { LockService, dispose } = require('../src/main/lock-service');
  const handles = process._getActiveHandles().length;
  check(Object.keys(await LockService.lockMap(repo)).length === 0, 'Offline local Stage must bypass unavailable registry reads explicitly');
  check(!(await LockService.editGuard(repo, 'file.cs')).conflict, 'Offline editor must remain available');
  check((await LockService.summary(repo)).offline === true, 'An empty offline roster must be explicitly marked offline');
  check((await LockService.getConfig(repo)).publishWorkingCopy === true, 'Offline settings must preserve local privacy preferences without Git');
  const offlineProfile = await LockService.setProfile(repo, { displayName: 'Demo offline', installId: '12345678' });
  check(offlineProfile.ok && offlineProfile.owner === 'kept' && launches === 0, 'Offline profile edits never change ownership or launch Git');
  check((await LockService.sync(repo)).errorCode === 'COORDINATION_OFFLINE', 'Manual lock sync must not report false success');
  check((await LockService.claim(repo, ['file.cs'])).ok === false, 'Offline mode must not mint unpublished claims');
  const direct = require('../src/main/lock-core').core.autoClaimChanges(repo, ['new.asset']);
  check(direct.offline === true && direct.claimed.length === 0 && launches === 0,
    'Direct core automatic claims also stop before Git while offline');
  for (let i = 0; i < 1000; i++) await LockService.summary(repo);
  check(process._getActiveHandles().length <= handles && launches === 0, 'Repeated offline reads must not create workers, timers or Git processes');
  for (const args of [['fetch', 'origin'], ['-c', 'foo=bar', 'push', 'origin'], ['ls-remote', 'origin']]) {
    check(eng.util.runGit(args).errorCode === 'COORDINATION_OFFLINE', 'Engine network calls must be blocked before spawning Git');
  }
  check(eng.util.runGitBuffer(['fetch', 'origin']).errorCode === 'COORDINATION_OFFLINE', 'Buffer Git runner must use the same offline gate');
  const H = require('../../scripts/hook-common');
  const originalRoot = H.util.repoRoot;
  H.util.repoRoot = () => { throw new Error('Offline hook resolved repository'); };
  check(H.activeContext({ cwd: repo }) === null, 'AI hooks must stop before repository/config/Git reads');
  H.util.repoRoot = originalRoot;
  dispose();
  cp.spawnSync = originalSpawn;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  for (const hook of ['sessionstart', 'pretooluse', 'posttooluse', 'stop']) {
    const result = originalSpawn(process.execPath, [path.resolve(__dirname, `../../scripts/hook-${hook}.js`)], {
      env, input: JSON.stringify({ cwd: repo }), encoding: 'utf8', timeout: 5000, maxBuffer: 4096, windowsHide: true,
    });
    check(result.status === 0, `Offline ${hook} hook must exit promptly`);
    if (hook === 'sessionstart') check(result.stdout.includes('Offline mode'), 'SessionStart must explain missing team guards');
    if (hook === 'stop') check(JSON.parse(result.stdout) && true, 'Offline Codex Stop must still emit valid JSON');
  }
  const queuedWorker = originalSpawn(process.execPath, ['-e', `
    const {Worker}=require('worker_threads');
    const worker=new Worker(${JSON.stringify(path.resolve(__dirname, '../src/main/lock-worker.js'))},{workerData:{lane:'net'}});
    const replies=[];
    const timer=setTimeout(()=>{console.error('offline worker did not finish');process.exit(1)},5000);
    worker.on('error',error=>{console.error(error.message);process.exit(1)});
    worker.on('message',async message=>{
      replies.push(message);
      if(replies.length!==2)return;
      clearTimeout(timer);await worker.terminate();
      if(!replies.every(reply=>reply.ok && reply.data.offline===true))process.exitCode=1;
      else console.log('queued operations gated');
    });
    worker.postMessage({id:1,op:'sync',args:[${JSON.stringify(repo)}]});
    worker.postMessage({id:2,op:'summary',args:[${JSON.stringify(repo)}]});
  `], { env, encoding: 'utf8', timeout: 10000, maxBuffer: 8192, windowsHide: true });
  check(queuedWorker.status === 0 && queuedWorker.stdout.includes('queued operations gated'), 'The real worker must gate queued operations at dispatch: ' + String(queuedWorker.stderr).slice(0, 500));
  local.setOffline(false);
  check(!local.isOffline(), 'Returning online must be visible immediately');
  console.log(`COORDINATION OFFLINE: ${passed} passed; no Git processes or worker/timer growth in 1000 reads`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  mode.isOffline = originalIsOffline; cp.spawnSync = originalSpawn;
  assert(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(temporary, { recursive: true, force: true });
});
