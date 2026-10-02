'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const deadline = require('../src/main/operation-deadline');
const git = require('../src/main/git-service');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  assert.strictEqual(deadline.budget(900000), 300000);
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
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'operation-deadline-'));
  try {
    const started = Date.now();
    await assert.rejects(deadline.run('fetch', () => git.runGit(repo, ['hash-object', '--stdin'], {
      interactive: true, timeoutMs: 900000,
    }), 100), e => e.code === 'OPERATION_TIMEOUT');
    assert(Date.now() - started < 5000, 'real Git process was killed promptly');
    // A cleared scope cannot keep aborting future work in the same process.
    assert((await git.runGit(repo, ['--version'])).ok);
    const helper = path.join(repo, 'tree.cjs');
    const marker = path.join(repo, 'tree.json');
    fs.writeFileSync(helper, `const fs=require('fs'),cp=require('child_process');
      setTimeout(()=>process.exit(0),10000);
      if(process.argv[2]==='leaf'){setInterval(()=>{},1000);}else{
        const child=cp.spawn(process.execPath,[__filename,'leaf'],{windowsHide:true});
        fs.writeFileSync(process.argv[2],JSON.stringify([process.pid,child.pid]));setInterval(()=>{},1000);
      }`);
    const quoted = file => '"' + file.replace(/\\/g, '/') + '"';
    const alias = '!' + quoted(process.execPath) + ' ' + quoted(helper) + ' ' + quoted(marker);
    const treeStarted = Date.now();
    await assert.rejects(deadline.run('process-tree', () => git.runUserGit(repo, ['-c', `alias.deadline-fixture=${alias}`, 'deadline-fixture']), 1500), e => e.code === 'OPERATION_TIMEOUT');
    assert(Date.now() - treeStarted < 5000, 'process tree was actually killed, not merely allowed to exit later');
    assert(fs.existsSync(marker), 'Git child and grandchild started');
    for (const pid of JSON.parse(fs.readFileSync(marker, 'utf8'))) {
      assert.throws(() => process.kill(pid, 0), `orphan process ${pid} survived the deadline`);
    }
    for (let i = 0; i < 1000; i++) await deadline.run('quick', async () => deadline.check());
    assert.strictEqual(deadline.budget(900000), 300000);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  console.log('OPERATION DEADLINE: all pass; queue expiry, shared budget, isolation, real Git kill and 1000 clean scopes');
})().catch(error => { console.error(error); process.exitCode = 1; });
