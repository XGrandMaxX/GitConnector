'use strict';
// Native Git maintenance in the background: no foreground repacks, no permanent lock.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const {createRepoMaintenance, STALE_LOCK_MS, STALE_TEMP_PACK_MS, WRITE_DELAY_MS, OPEN_DELAY_MS, MIN_INTERVAL_MS} = require('../src/main/repo-maintenance');
const gitService = require('../src/main/git-service');
let passed = 0;
const check = (name, value) => {assert(value, name); passed++;};
function git(repo, args, extra = {}) {
  const r = cp.spawnSync('git', args, {cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024, ...extra});
  assert.strictEqual(r.status, 0, String(r.stderr || r.error).slice(0, 600));
  return r.stdout;
}
function looseCount(repo) {
  const line = git(repo, ['count-objects', '-v']).split(/\r?\n/).find(row => row.startsWith('count:'));
  return Number(line.split(':')[1]);
}
const old = file => {const at = new Date(Date.now() - 2 * 60 * 60 * 1000); fs.utimesSync(file, at, at);};

(async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-maintenance-'));
  try {
    // ---- stale lock recovery -------------------------------------------------
    const objects = path.join(scratch, 'objects'); fs.mkdirSync(path.join(objects, 'pack'), {recursive: true});
    const lock = path.join(objects, 'maintenance.lock');
    const probeWith = value => createRepoMaintenance({runGit: async () => ({ok: false}), processProbe: async () => value, enabled: false});
    fs.writeFileSync(lock, '');
    check('a lock created moments ago is never touched', (await probeWith({ok: true, active: false}).recoverStaleLock(objects)).state === 'held' && fs.existsSync(lock));
    old(lock);
    check('a possible live owner keeps the lock', (await probeWith({ok: true, active: true}).recoverStaleLock(objects)).state === 'held' && fs.existsSync(lock));
    check('an unreadable process list keeps the lock', (await probeWith({ok: false, active: null}).recoverStaleLock(objects)).state === 'held' && fs.existsSync(lock));
    const recovered = await probeWith({ok: true, active: false}).recoverStaleLock(objects);
    check('an old lock without any possible owner is recovered', recovered.state === 'recovered' && !fs.existsSync(lock) && recovered.ageMs >= STALE_LOCK_MS);
    check('a missing lock is simply free', (await probeWith({ok: true, active: false}).recoverStaleLock(objects)).state === 'free');
    fs.mkdirSync(lock); old(lock);
    check('a directory in place of the lock is never removed', (await probeWith({ok: true, active: false}).recoverStaleLock(objects)).state === 'held' && fs.statSync(lock).isDirectory());
    fs.rmdirSync(lock);

    // ---- temporary repack output ---------------------------------------------
    const temp = name => path.join(objects, 'pack', name);
    fs.writeFileSync(temp('.tmp-999999-pack-dead.pack'), 'x'); old(temp('.tmp-999999-pack-dead.pack'));
    fs.writeFileSync(temp('.tmp-999998-pack-young.pack'), 'x');
    fs.writeFileSync(temp('.tmp-' + process.pid + '-pack-alive.pack'), 'x'); old(temp('.tmp-' + process.pid + '-pack-alive.pack'));
    fs.writeFileSync(temp('pack-keep.pack'), 'x'); old(temp('pack-keep.pack'));
    const sweeper = createRepoMaintenance({runGit: async () => ({ok: false}), enabled: false, pidAlive: pid => pid === process.pid});
    check('only old output of a dead repack is removed', await sweeper.removeDeadTemporaryPacks(objects) === 1 &&
      !fs.existsSync(temp('.tmp-999999-pack-dead.pack')) && fs.existsSync(temp('.tmp-999998-pack-young.pack')) &&
      fs.existsSync(temp('.tmp-' + process.pid + '-pack-alive.pack')) && fs.existsSync(temp('pack-keep.pack')));
    check('temporary output must be at least an hour old', STALE_TEMP_PACK_MS >= 60 * 60 * 1000);
    // Git's own tmp_pack_* (no PID in the name) piled up to a gigabyte after killed repacks.
    fs.writeFileSync(temp('tmp_pack_Dead01'), 'x'); old(temp('tmp_pack_Dead01'));
    fs.writeFileSync(temp('tmp_idx_Young1'), 'x');
    const gitTempsWith = value => createRepoMaintenance({runGit: async () => ({ok: false}), enabled: false,
      processProbe: async () => value, pidAlive: () => true});
    check('a possible live Git writer keeps tmp_pack output', await gitTempsWith({ok: true, active: true}).removeDeadTemporaryPacks(objects) === 0 &&
      fs.existsSync(temp('tmp_pack_Dead01')));
    check('old tmp_pack output of dead Git is removed, young output kept',
      await gitTempsWith({ok: true, active: false}).removeDeadTemporaryPacks(objects) === 1 &&
      !fs.existsSync(temp('tmp_pack_Dead01')) && fs.existsSync(temp('tmp_idx_Young1')) && fs.existsSync(temp('pack-keep.pack')));

    // Our own registry downloads used to leave a "keep" mark behind, and a kept pack is never
    // repacked: hundreds piled up. Only a dead download's mark on this computer may go.
    const mark = (name, text) => {fs.writeFileSync(temp(name), text); old(temp(name));};
    mark('pack-01.keep', 'fetch-pack 999999 on DEMO-PC\n'); mark('pack-02.keep', 'fetch-pack ' + process.pid + ' on DEMO-PC\n');
    mark('pack-03.keep', 'fetch-pack 999999 on OTHER-PC\n'); mark('pack-04.keep', ''); mark('pack-05.keep', 'release archive\n');
    fs.writeFileSync(temp('pack-06.keep'), 'fetch-pack 999999 on DEMO-PC\n');
    await createRepoMaintenance({runGit: async () => ({ok: false}), enabled: false, hostname: 'demo-pc', pidAlive: pid => pid === process.pid}).removeDeadTemporaryPacks(objects);
    check('only the mark of a finished download on this computer is removed',
      fs.readdirSync(path.join(objects, 'pack')).filter(name => name.endsWith('.keep')).join() === 'pack-02.keep,pack-03.keep,pack-04.keep,pack-05.keep,pack-06.keep');

    // ---- scheduling ------------------------------------------------------------
    let clock = 1000000; const timers = new Map(); let nextTimer = 1;
    const setTimer = (fn, ms) => {const id = nextTimer++; timers.set(id, {fn, at: clock + ms}); return id;};
    const clearTimer = id => timers.delete(id);
    const advance = async ms => {
      clock += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= clock) {timers.delete(id); timer.fn();}
      // The run performs a few real filesystem reads before it reaches the mocked Git.
      await new Promise(resolve => setTimeout(resolve, 80));
    };
    const runs = []; let busy = false, idleMs = Infinity; let release;
    const scheduled = createRepoMaintenance({enabled: true, now: () => clock, setTimer, clearTimer, isBusy: () => busy, userIdleMs: () => idleMs,
      runGit: async (repo, args) => {
        if (args[0] === 'rev-parse') return {ok: true, stdout: objects};
        if (args.includes('status')) return {ok: true, stdout: ''};
        runs.push(repo); await new Promise(resolve => {release = resolve;}); return {ok: true, code: 0};
      }, processProbe: async () => ({ok: true, active: false})});
    scheduled.notice('A'); scheduled.notice('A');
    check('opening a repository schedules exactly one delayed check', timers.size === 1 && [...timers.values()][0].at === clock + OPEN_DELAY_MS);
    scheduled.schedule('B');
    await advance(WRITE_DELAY_MS);
    check('a write schedules a check after a short delay', runs.join() === 'B');
    await advance(OPEN_DELAY_MS);
    check('only one repository is maintained at a time', runs.join() === 'B');
    release(); await advance(0);
    check('the next repository runs after the previous finishes', runs.join() === 'B,A');
    scheduled.schedule('A');
    release(); await advance(WRITE_DELAY_MS);
    check('a write during maintenance waits for the minimum interval', runs.join() === 'B,A');
    await advance(MIN_INTERVAL_MS);
    check('a repository is not re-checked more often than the minimum interval', runs.join() === 'B,A,A');
    release(); await advance(0);
    busy = true; scheduled.schedule('C'); await advance(WRITE_DELAY_MS);
    check('an index writer postpones maintenance', runs.join() === 'B,A,A');
    busy = false; await advance(30000);
    check('maintenance starts once the writer is done', runs.join() === 'B,A,A,C');
    release(); await advance(0);
    idleMs = 5000; scheduled.schedule('E'); await advance(WRITE_DELAY_MS);
    check('nothing starts while somebody is using the computer', runs.join() === 'B,A,A,C');
    idleMs = Infinity; await advance(60000);
    check('it starts once they step away', runs.join() === 'B,A,A,C,E');
    release(); await advance(0);
    scheduled.schedule('D'); scheduled.stop();
    check('stop cancels pending checks', timers.size === 0 && !scheduled.enabled);
    await advance(WRITE_DELAY_MS * 2);
    check('nothing runs after stop', runs.join() === 'B,A,A,C,E');

    // ---- real Git: commit no longer repacks in the foreground --------------------
    const repo = path.join(scratch, 'repo');
    git(scratch, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.name', 'Maintenance']); git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'gc.auto', '1']); git(repo, ['config', 'core.autocrlf', 'false']);
    // gc.auto=1 means "more than one loose object in objects/17": write three of them.
    const contents = [];
    for (let i = 0; contents.length < 3; i++) {
      const text = 'loose ' + i + '\n';
      if (require('crypto').createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex').startsWith('17')) contents.push(text);
    }
    contents.forEach((text, i) => fs.writeFileSync(path.join(repo, 'f' + i + '.txt'), text));
    git(repo, ['-c', 'maintenance.auto=false', 'add', '-A']);
    const looseBefore = looseCount(repo);
    const committed = await gitService.commit(repo, 'many loose objects');
    check('commit succeeds', committed.ok);
    check('commit does not run a repack/prune in the foreground', looseCount(repo) > looseBefore && !fs.existsSync(path.join(repo, '.git', 'gc.pid')));
    // A killed earlier run left its lock behind: Git would skip maintenance forever.
    const repoLock = path.join(repo, '.git', 'objects', 'maintenance.lock');
    fs.writeFileSync(repoLock, ''); old(repoLock);
    const real = createRepoMaintenance({runGit: gitService.runGit, enabled: false, processProbe: async () => ({ok: true, active: false})});
    const result = await real.runOnce(repo);
    check('background maintenance recovers the orphaned lock and runs native auto maintenance', result.ok && result.recoveredLock && !fs.existsSync(repoLock));
    check('native auto maintenance packed the loose objects', looseCount(repo) < looseBefore);
    git(repo, ['fsck', '--no-reflogs', '--strict']); passed++;
    console.log('REPO MAINTENANCE: ' + passed + ' checks passed');
  } finally {
    assert(path.resolve(scratch).startsWith(path.resolve(os.tmpdir()) + path.sep));
    try {fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});}
    catch (error) {console.error('Fixture cleanup failed: ' + error.code);}
  }
})().catch(error => {console.error(error.stack || error); process.exitCode = 1;});
