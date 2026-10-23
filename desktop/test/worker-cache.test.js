#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { LockService, dispose } = require('../src/main/lock-service');

let pass = 0; let fail = 0;
function check(name, condition, detail = '') {
  if (condition) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ` (${detail})` : '')); }
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return (r.stdout || '').trim();
}

async function main() {
  console.log('\n[cross-worker config invalidation]');
  // Workers are intentionally unref'd in production. Keep this test process alive while
  // awaiting them so the harness cannot exit between request and response.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-cache-'));
    const remote = path.join(tmp, 'remote.git');
    const repo = path.join(tmp, 'work');
    git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(tmp, ['clone', '-q', remote, repo]);
    git(repo, ['config', 'user.email', 'worker@test']);
    git(repo, ['config', 'user.name', 'Worker']);
    fs.writeFileSync(path.join(repo, 'f.txt'), 'base\n');
    git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base']); git(repo, ['push', '-q', 'origin', 'main']);

    await LockService.init(repo);
    await LockService.sync(repo, 20000);
    await LockService.getConfig(repo); // deliberately warm the read worker's short cfg cache

    const ownerBeforeProfile = (await LockService.getConfig(repo)).owner;
    const profile = await LockService.setProfile(repo, { displayName: 'Demo Worker', installId: '77777777' });
    const afterProfile = await LockService.getConfig(repo);
    check('local profile saves preserve ownership and invalidate the read config immediately',
      profile.ok && afterProfile.owner === ownerBeforeProfile && afterProfile.displayName === 'Demo Worker');
    await LockService.sync(repo, 20000);
    check('network worker publishes the selected profile without a stale cached label',
      (await LockService.summary(repo)).members.some(m => m.self && m.owner === ownerBeforeProfile && m.ownerName === 'Demo Worker'));

    const firstUrl = 'https://gitlab.com/team/first.git';
    const first = await LockService.announceRemoteMove(repo, firstUrl);
    const afterFirst = await LockService.getConfig(repo);
    check('announce is visible on the read worker immediately',
      first.ok === true && afterFirst.remoteMove && afterFirst.remoteMove.newUrl === firstUrl,
      JSON.stringify(afterFirst.remoteMove));

    const secondUrl = 'https://gitlab.com/team/second.git';
    const second = await LockService.announceRemoteMove(repo, secondUrl);
    const afterSecond = await LockService.getConfig(repo);
    check('re-announce replaces the read-worker cache without a TTL sleep',
      second.ok === true && afterSecond.remoteMove && afterSecond.remoteMove.newUrl === secondUrl,
      JSON.stringify(afterSecond.remoteMove));

    const cleared = await LockService.clearRemoteMove(repo);
    const afterClear = await LockService.getConfig(repo);
    check('withdrawal is visible on the read worker immediately',
      cleared.ok === true && afterClear.remoteMove === null,
      JSON.stringify(afterClear.remoteMove));
  } finally {
    clearInterval(keepAlive);
    dispose();
  }

  console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'}: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main().catch((err) => { console.error(err); dispose(); process.exitCode = 1; });
