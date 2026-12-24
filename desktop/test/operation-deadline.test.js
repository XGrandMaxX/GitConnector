'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const deadline = require('../src/main/operation-deadline');
const git = require('../src/main/git-service');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  assert.strictEqual(deadline.budget(900000), 900000);
  assert.strictEqual(deadline.budget(1800000), 900000);
  assert.strictEqual(deadline.budget(), 300000);
  assert.strictEqual(deadline.limitFor('git:push'), 900000);
  assert.strictEqual(deadline.limitFor('git:prepareLargePush'), 900000);
  for(const channel of ['git:stage','git:commit','git:fetch','git:status','lock:sync','git:run'])
    assert.strictEqual(deadline.limitFor(channel),300000,'ordinary operations retain a five-minute bound');
  assert(await deadline.run('git:push',async()=>deadline.budget(900000)>899000),'Push has fifteen minutes across nested Git steps');
  assert(await deadline.run('git:stage',async()=>deadline.budget(900000)<=300000),'Stage stays capped at five minutes');
  const clock=Date.now;
  try {
    await deadline.run('git:push',async()=>{
      const offset=6*60*1000;Date.now=()=>clock()+offset;
      deadline.check();assert(deadline.budget(900000)>8*60*1000,'LFS can continue after the old five-minute cut-off');
      assert((await git.runGit(__dirname,['--version'],{timeoutMs:900000})).ok,'real Git can run beyond the former shared deadline');
    });
  } finally {Date.now=clock;}
  assert.strictEqual(deadline.budget(100), 100);
  const values = await Promise.all([
    deadline.run('short', async () => { await wait(20); return deadline.budget(100000); }, 500),
    deadline.run('long', async () => { await wait(20); return deadline.budget(100000); }, 1000),
  ]);
  assert(values[0] <= 500 && values[1] > 500, 'concurrent scopes isolated');
  let expiredStarted = false;
  await assert.rejects(deadline.run('queue', async () => {
    const prior = wait(130);
    const current = prior.then(() => { deadline.check(); expiredStarted = true; });
    current.catch(() => {});
    await deadline.waitQueued(prior); return current;
  }, 40), e => e.code === 'OPERATION_TIMEOUT');
  await wait(160);
  assert.strictEqual(expiredStarted, false, 'expired queued operation never starts');
  let cleaned = false;
  await assert.rejects(deadline.run('cleanup', async () => {
    await wait(50); cleaned = true;
  }, 20), e => e.timedOut);
  assert(cleaned, 'a running operation is awaited through cleanup, not raced');
  let stopControl, releaseWrite, enteredWrite=false, laterStep=false;
  const writing=deadline.run('commit',async()=>{
    enteredWrite=true; await new Promise(resolve=>releaseWrite=resolve);
    return {ok:true};
  },1000,{onControl:control=>stopControl=control});
  while(!enteredWrite) await wait(1);
  stopControl.requestStop();
  assert.strictEqual(deadline.budget(100),100,'stop does not affect another request');
  releaseWrite(); assert((await writing).ok,'completed command cannot be reported as cancelled');
  await assert.rejects(deadline.run('steps',async()=>{
    stopControl.requestStop(); deadline.check(); laterStep=true;
  },1000,{onControl:control=>stopControl=control}),e=>e.code==='OPERATION_STOPPED'&&!e.timedOut);
  assert.strictEqual(laterStep,false);
  let queueStarted=false;
  await assert.rejects(deadline.run('queue-stop',()=>deadline.finishSafely(async()=>{
    const before=wait(50);
    const queued=before.then(()=>{deadline.checkQueued();queueStarted=true;}); queued.catch(()=>{});
    stopControl.requestStop(); await deadline.waitQueued(before); return queued;
  }),1000,{onControl:control=>stopControl=control}),e=>e.code==='OPERATION_STOPPED');
  await wait(70); assert(!queueStarted,'stopped queued critical operations must never run later');
  assert(await deadline.run('pull',()=>deadline.finishSafely(async()=>{
    stopControl.requestStop(); deadline.check(); return true;
  }),1000,{onControl:control=>stopControl=control}),'critical stash/merge/reapply sequence finishes safely');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'operation-deadline-'));
  try {
    const started = Date.now();
    await assert.rejects(deadline.run('fetch', () => git.runGit(repo, ['hash-object', '--stdin'], {
      interactive: true, timeoutMs: 900000,
    }), 100), e => e.code === 'OPERATION_TIMEOUT');
    assert(Date.now() - started < 30000, 'real Git process was killed promptly');
    // A cleared scope cannot keep aborting future work in the same process.
    assert((await git.runGit(repo, ['--version'])).ok);
    // The distributed desktop client is Windows-only. Test its taskkill /T
    // descendant cleanup on Windows; portable queue, abort and real-Git timeout
    // assertions above remain active on the headless Linux CI runner.
    if (process.platform === 'win32') {
    const helper = path.join(repo, 'tree.cjs');
    const marker = path.join(repo, 'tree.json');
    fs.writeFileSync(helper, `const fs=require('fs'),cp=require('child_process');
      setTimeout(()=>process.exit(0),90000);
      if(process.argv[2]==='leaf'){setInterval(()=>{},1000);}else{
        const child=cp.spawn(process.execPath,[__filename,'leaf'],{windowsHide:true});
        fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);
      }`);
    const quoted = file => '"' + file.replace(/\\/g, '/') + '"';
    const alias = '!' + quoted(process.execPath) + ' ' + quoted(helper) + ' ' + quoted(marker);
    const treeStarted = Date.now();
    await assert.rejects(deadline.run('process-tree', () => git.runUserGit(repo, ['-c', `alias.deadline-fixture=${alias}`, 'deadline-fixture']), 1500), e => e.code === 'OPERATION_TIMEOUT');
    assert(Date.now() - treeStarted < 30000, 'process tree was actually killed, not merely allowed to exit later');
    assert(fs.existsSync(marker), 'Git child and grandchild started');
    for (const pid of JSON.parse(fs.readFileSync(marker, 'utf8'))) {
      assert.throws(() => process.kill(pid, 0), `orphan process ${pid} survived the deadline`);
    }
    }
    for (let i = 0; i < 1000; i++) await deadline.run('quick', async () => deadline.check());
    assert.strictEqual(deadline.budget(900000), 900000);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  console.log('OPERATION DEADLINE: all pass; queue expiry, shared budget, isolation, real Git timeout and 1000 clean scopes' +
    (process.platform === 'win32' ? '; Windows descendant cleanup verified' : '; Windows descendant cleanup requires the Windows release runner'));
})().catch(error => { console.error(error); process.exitCode = 1; });
