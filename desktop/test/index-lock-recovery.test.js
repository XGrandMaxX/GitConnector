#!/usr/bin/env node
'use strict';

/** Real-repository coverage for the explicit, fail-closed index.lock recovery path. */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const gitSvc = require('../src/main/git-service');

let PASS = 0;
let FAIL = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) { PASS++; console.log(`  ✓ ${name}`); }
  else {
    FAIL++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  ✗ ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return String(result.stdout || '').trim();
}

function oldLock(lockPath, body = '') {
  fs.writeFileSync(lockPath, body);
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(lockPath, old, old);
}

function samePath(a, b) {
  const left = path.resolve(String(a || ''));
  const right = path.resolve(String(b || ''));
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function observedLock(repo, file) {
  const failure = await gitSvc.stage(repo, [file], { indexLockRetryDelays: [] });
  check('a stale lock is surfaced immediately with an opaque recovery fingerprint',
    failure.ok === false && failure.cleanupEligible === true &&
    failure.attempts === 1 && failure.waitedMs === 0 && /^[a-f0-9]{64}$/.test(failure.lockToken || ''),
    JSON.stringify(failure));
  return failure;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-index-lock-'));
  const repo = path.join(root, 'main repo');
  const linked = path.join(root, 'linked worktree');
  fs.mkdirSync(repo, { recursive: true });
  try {
    git(repo, ['init']);
    git(repo, ['config', 'user.email', 'index-lock@test.invalid']);
    git(repo, ['config', 'user.name', 'Index Lock Test']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    git(repo, ['add', 'base.txt']);
    git(repo, ['commit', '-m', 'base']);

    const gitDir = git(repo, ['rev-parse', '--absolute-git-dir']);
    const lockPath = path.join(gitDir, 'index.lock');
    fs.writeFileSync(path.join(repo, 'change.txt'), 'one\n');

    console.log('\n[index.lock recovery]');
    // Reproduce the full Pull diagnostic from the UI: Fetch succeeds, then the
    // fast-forward cannot create index.lock. No external repository is involved.
    const pullRepo = path.join(root, 'pull repo');
    const pullBranch = git(repo, ['branch', '--show-current']);
    git(root, ['clone', '--no-hardlinks', repo, pullRepo]);
    git(pullRepo, ['config', 'user.email', 'index-lock@test.invalid']);
    git(pullRepo, ['config', 'user.name', 'Index Lock Test']);
    fs.writeFileSync(path.join(repo, 'base.txt'), 'remote update\n');
    git(repo, ['add', '--', 'base.txt']);
    git(repo, ['commit', '-m', 'remote update']);
    const pullLock = path.join(git(pullRepo, ['rev-parse', '--absolute-git-dir']), 'index.lock');
    const beforePullBytes = fs.readFileSync(path.join(pullRepo, 'base.txt'));
    oldLock(pullLock, 'pull-orphan');
    const pullFailure = await gitSvc.pull(pullRepo, { remote: 'origin', branch: pullBranch });
    check('Pull with Fetch progress preserves structured stale-lock recovery data',
      pullFailure.ok === false && pullFailure.errorCode === 'GIT_INDEX_LOCKED' &&
      pullFailure.cleanupEligible === true && /^[a-f0-9]{64}$/.test(pullFailure.lockToken || '') &&
      /FETCH_HEAD/.test(pullFailure.stderr) && /index\.lock/.test(pullFailure.stderr),
      JSON.stringify(pullFailure));
    check('failed Pull leaves the lock and working tree untouched',
      fs.readFileSync(pullLock, 'utf8') === 'pull-orphan' &&
      fs.readFileSync(path.join(pullRepo, 'base.txt')).equals(beforePullBytes));
    const pullRecovered = await gitSvc.recoverIndexLock(pullRepo, pullFailure.lockToken, {
      quietMs: 0, processProbe: () => false,
    });
    const pulled = pullRecovered.ok && await gitSvc.pull(pullRepo, { remote: 'origin', branch: pullBranch });
    check('the captured Pull succeeds after checked lock recovery',
      pulled && pulled.ok && fs.readFileSync(path.join(pullRepo, 'base.txt'), 'utf8').replace(/\r\n/g, '\n') === 'remote update\n',
      JSON.stringify({ recovered: pullRecovered.ok, pulled }));

    // A failed preparatory stash must never pop an older, unrelated stash.
    fs.writeFileSync(path.join(pullRepo, 'keep-stashed.txt'), 'older stash\n');
    git(pullRepo, ['stash', 'push', '-u', '-m', 'keep this existing stash']);
    const oldStash = git(pullRepo, ['rev-parse', 'refs/stash']);
    fs.writeFileSync(path.join(pullRepo, 'base.txt'), 'unsaved local edits\n');
    oldLock(pullLock, 'stash-orphan');
    const stashFailure = await gitSvc.pull(pullRepo, { remote: 'origin', branch: pullBranch, stash: true });
    check('failed pre-Pull stash is reported as failure, never Pull success',
      stashFailure.ok === false && !stashFailure.stashConflict, JSON.stringify(stashFailure));
    check('failed pre-Pull stash preserves the previous stash and local changes',
      git(pullRepo, ['rev-parse', 'refs/stash']) === oldStash &&
      !fs.existsSync(path.join(pullRepo, 'keep-stashed.txt')) &&
      fs.readFileSync(path.join(pullRepo, 'base.txt'), 'utf8') === 'unsaved local edits\n' &&
      fs.readFileSync(pullLock, 'utf8') === 'stash-orphan');

    oldLock(lockPath);
    let failure = await observedLock(repo, 'change.txt');
    const active = await gitSvc.recoverIndexLock(repo, failure.lockToken, {
      quietMs: 0,
      processProbe: () => true,
    });
    check('a live Git process makes recovery fail closed',
      active.ok === false && active.errorCode === 'GIT_INDEX_LOCK_ACTIVE', JSON.stringify(active));
    check('active-process refusal leaves the exact lock in place', fs.existsSync(lockPath));

    oldLock(lockPath, 'old');
    failure = await observedLock(repo, 'change.txt');
    oldLock(lockPath, 'replacement');
    const replaced = await gitSvc.recoverIndexLock(repo, failure.lockToken, {
      quietMs: 0,
      processProbe: () => false,
    });
    check('a replaced fingerprint is refused before recovery',
      replaced.ok === false && replaced.errorCode === 'GIT_INDEX_LOCK_CHANGED', JSON.stringify(replaced));
    check('fingerprint refusal preserves the replacement bytes', fs.readFileSync(lockPath, 'utf8') === 'replacement');

    fs.writeFileSync(lockPath, 'fresh');
    const freshFailure = await gitSvc.stage(repo, ['change.txt'], { indexLockRetryDelays: [] });
    const fresh = await gitSvc.recoverIndexLock(repo, freshFailure.lockToken, {
      quietMs: 0,
      processProbe: () => false,
    });
    check('a fresh lock is never removed',
      fresh.ok === false && fresh.errorCode === 'GIT_INDEX_LOCK_FRESH' && fs.existsSync(lockPath),
      JSON.stringify(fresh));

    oldLock(lockPath, 'quiet-old-lock');
    failure = await observedLock(repo, 'change.txt');
    let probes = 0;
    const raced = await gitSvc.recoverIndexLock(repo, failure.lockToken, {
      quietMs: 1,
      processProbe: () => {
        probes++;
        if (probes === 1) oldLock(lockPath, 'changed-during-check');
        return false;
      },
    });
    check('a lock changed during the quiet window is refused',
      raced.ok === false && raced.errorCode === 'GIT_INDEX_LOCK_CHANGED', JSON.stringify(raced));
    check('quiet-window refusal does not move the changed lock', fs.existsSync(lockPath));

    for (let i = 0; i < 5; i++) {
      const oldQuarantine = path.join(gitDir, `index.lock.gitconnector-stale-old-${i}`);
      fs.writeFileSync(oldQuarantine, `old-${i}`);
      const when = new Date(Date.now() - (i + 1) * 60 * 1000);
      fs.utimesSync(oldQuarantine, when, when);
    }
    oldLock(lockPath, 'orphan');
    failure = await observedLock(repo, 'change.txt');
    const recovered = await gitSvc.recoverIndexLock(repo, failure.lockToken, {
      quietMs: 1,
      processProbe: () => false,
    });
    check('a stable stale orphan is quarantined',
      recovered.ok === true && recovered.removed === true && recovered.state === 'quarantined',
      JSON.stringify(recovered));
    check('recovery never leaves the canonical index.lock behind', !fs.existsSync(lockPath));
    check('the exact old bytes remain in a same-directory quarantine',
      samePath(path.dirname(recovered.quarantinePath), gitDir) &&
      fs.readFileSync(recovered.quarantinePath, 'utf8') === 'orphan');
    check('recovery quarantine history stays bounded',
      fs.readdirSync(gitDir).filter((name) => name.startsWith('index.lock.gitconnector-stale-')).length <= 3);
    const repeated = await gitSvc.recoverIndexLock(repo, failure.lockToken, {
      quietMs: 0,
      processProbe: () => false,
    });
    check('a second recovery is idempotent',
      repeated.ok === true && repeated.removed === false && repeated.state === 'already-cleared',
      JSON.stringify(repeated));
    const staged = await gitSvc.stage(repo, ['change.txt']);
    check('the original Git operation works after recovery', staged.ok === true, staged.stderr);

    // Exercise the real OS process probe once as well. A concurrently running Git process
    // may conservatively refuse recovery, but process enumeration itself must be available
    // and a refusal must preserve the lock.
    oldLock(lockPath, 'os-probe-orphan');
    failure = await observedLock(repo, 'change.txt');
    const osChecked = await gitSvc.recoverIndexLock(repo, failure.lockToken, { quietMs: 1 });
    check('the platform Git-process probe completes or fails closed without weakening safety',
      osChecked.ok === true ||
        osChecked.errorCode === 'GIT_INDEX_LOCK_ACTIVE' ||
        osChecked.errorCode === 'GIT_INDEX_LOCK_CHECK_FAILED',
      JSON.stringify(osChecked));
    if (osChecked.ok === false) {
      check('an OS-probe refusal leaves the lock untouched',
        fs.readFileSync(lockPath, 'utf8') === 'os-probe-orphan');
      fs.rmSync(lockPath, { force: true });
    }

    git(repo, ['worktree', 'add', '-b', 'index-lock-linked-test', linked]);
    const linkedGitDir = git(linked, ['rev-parse', '--absolute-git-dir']);
    const linkedLock = path.join(linkedGitDir, 'index.lock');
    const mainDecoy = path.join(gitDir, 'index.lock');
    fs.writeFileSync(path.join(linked, 'linked.txt'), 'linked\n');
    oldLock(linkedLock, 'linked-orphan');
    oldLock(mainDecoy, 'main-decoy');
    const linkedFailure = await gitSvc.stage(linked, ['linked.txt'], { indexLockRetryDelays: [] });
    const linkedRecovered = await gitSvc.recoverIndexLock(linked, linkedFailure.lockToken, {
      quietMs: 1,
      processProbe: () => false,
    });
    check('linked-worktree recovery uses its private Git directory',
      linkedRecovered.ok === true && samePath(path.dirname(linkedRecovered.quarantinePath), linkedGitDir),
      JSON.stringify(linkedRecovered));
    check('linked-worktree recovery never touches the main checkout lock',
      fs.readFileSync(mainDecoy, 'utf8') === 'main-decoy');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${FAIL ? 'FAIL' : 'ALL PASS'}: ${PASS} passed${FAIL ? `, ${FAIL} failed` : ''}`);
  if (FAIL) {
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
