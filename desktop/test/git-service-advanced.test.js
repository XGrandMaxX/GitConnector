#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const gitService = require('../src/main/git-service');

function git(cwd, args, { buffer = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: buffer ? undefined : 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr || result.stdout)}`);
  }
  return result.stdout;
}

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function ids(diff, wanted) {
  const rows = gitService.selectableDiffLines(diff);
  return wanted.map(({ kind, text }) => {
    const row = rows.find((x) => x.kind === kind && x.text === text);
    assert(row, `missing selectable ${kind} row ${JSON.stringify(text)} in ${JSON.stringify(rows)}`);
    return row.id;
  });
}

async function testSelectedLines(repo) {
  const file = path.join(repo, 'mixed.txt');
  write(file, 'alpha\ndelete-me\nreplace-old\ntail\n');
  git(repo, ['add', '--', 'mixed.txt']);
  git(repo, ['commit', '-qm', 'mixed base']);
  write(file, 'alpha\nreplace-new\nadded\ntail\n');

  let diff = git(repo, ['diff', '--', 'mixed.txt']);
  let chosen = ids(diff, [
    { kind: 'delete', text: 'delete-me' },
    { kind: 'add', text: 'added' },
  ]);
  const built = gitService.buildSelectedLinesPatch(diff, chosen);
  assert.strictEqual(built.ok, true, built.error);
  const staged = await gitService.stageSelectedLines(repo, diff, chosen);
  assert.strictEqual(staged.ok, true, staged.stderr);
  assert.strictEqual(git(repo, ['show', ':mixed.txt']), 'alpha\nreplace-old\nadded\ntail\n');

  // Start again with the complete edit staged, then remove the same two logical rows.
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  write(file, 'alpha\nreplace-new\nadded\ntail\n');
  git(repo, ['add', '--', 'mixed.txt']);
  diff = git(repo, ['diff', '--cached', '--', 'mixed.txt']);
  chosen = ids(diff, [
    { kind: 'delete', text: 'delete-me' },
    { kind: 'add', text: 'added' },
  ]);
  const unstaged = await gitService.unstageSelectedLines(repo, diff, chosen);
  assert.strictEqual(unstaged.ok, true, unstaged.stderr);
  assert.strictEqual(git(repo, ['show', ':mixed.txt']), 'alpha\ndelete-me\nreplace-new\ntail\n');
}

async function testCrlfDeletedFileAndSpaces(repo) {
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  const relative = 'folder/file space.txt';
  const file = path.join(repo, ...relative.split('/'));
  write(file, Buffer.from('one\r\ntwo\r\nthree\r\n'));
  git(repo, ['add', '--', relative]);
  git(repo, ['commit', '-qm', 'crlf file']);
  fs.unlinkSync(file);
  const diff = git(repo, ['diff', '--', relative]);
  const chosen = ids(diff, [{ kind: 'delete', text: 'two' }]);
  const result = await gitService.stageSelectedLines(repo, diff, chosen);
  assert.strictEqual(result.ok, true, result.stderr);
  const blob = git(repo, ['show', `:${relative}`], { buffer: true });
  assert.deepStrictEqual(blob, Buffer.from('one\r\nthree\r\n'));
}

async function testSeparatedHunkCoordinates(repo) {
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  const relative = 'separated.txt';
  const file = path.join(repo, relative);
  const baseLines = Array.from({ length: 45 }, (_, i) => `line-${i}`);
  write(file, baseLines.join('\n') + '\n');
  git(repo, ['add', '--', relative]);
  git(repo, ['commit', '-qm', 'separated base']);
  const edited = baseLines.slice();
  edited.splice(2, 0, 'early-add');
  edited.splice(31, 1); // original line-30 after the insertion
  write(file, edited.join('\n') + '\n');

  let diff = git(repo, ['diff', '--', relative]);
  assert.strictEqual((diff.match(/^@@/gm) || []).length, 2, diff);
  let selected = ids(diff, [{ kind: 'delete', text: 'line-30' }]);
  let result = await gitService.stageSelectedLines(repo, diff, selected);
  assert.strictEqual(result.ok, true, result.stderr);
  assert.strictEqual(git(repo, ['show', `:${relative}`]),
    baseLines.filter((x) => x !== 'line-30').join('\n') + '\n');

  // Reverse from the complete staged edit. The unselected early addition must remain,
  // while the selected later deletion is restored at the coordinate shifted by it.
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  write(file, edited.join('\n') + '\n');
  git(repo, ['add', '--', relative]);
  diff = git(repo, ['diff', '--cached', '--', relative]);
  selected = ids(diff, [{ kind: 'delete', text: 'line-30' }]);
  result = await gitService.unstageSelectedLines(repo, diff, selected);
  assert.strictEqual(result.ok, true, result.stderr);
  const expected = baseLines.slice();
  expected.splice(2, 0, 'early-add');
  assert.strictEqual(git(repo, ['show', `:${relative}`]), expected.join('\n') + '\n');
}

async function testLargeDiffIsCappedBeforeIpc(repo) {
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  const relative = 'large-preview.txt';
  const file = path.join(repo, relative);
  const before = Array.from({ length: 18000 }, (_, i) => `before-${i}-abcdefghijklmnop`).join('\n') + '\n';
  const after = Array.from({ length: 18000 }, (_, i) => `after-${i}-QRSTUVWXYZabcdef`).join('\n') + '\n';
  write(file, before);
  git(repo, ['add', '--', relative]);
  git(repo, ['commit', '-qm', 'large preview base']);
  write(file, after);
  const result = await gitService.diff(repo, relative);
  assert.strictEqual(result.truncated, true, JSON.stringify(result));
  assert.strictEqual(result.text, '');
  assert(result.bytes > 400 * 1024, JSON.stringify(result));
}

async function testDeadlinesAndCancellation(repo) {
  let started = Date.now();
  let result = await gitService.runGit(repo, ['hash-object', '--stdin'], {timeoutMs: 5000});
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  assert.strictEqual(result.stdout, 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', 'headless stdin must deliver EOF');
  // Interactive stdin deliberately remains open; it still must obey its deadline.
  started = Date.now();
  result = await gitService.runGit(repo, ['hash-object', '--stdin'], { timeoutMs: 120, interactive: true });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.timedOut, true, JSON.stringify(result));
  assert(Date.now() - started < 5000, 'runGit timeout did not stop promptly');

  started = Date.now();
  result = await gitService.runGitRaw(repo, ['cat-file', '--batch'], { timeoutMs: 120 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.timedOut, true, JSON.stringify(result));
  assert(Date.now() - started < 5000, 'runGitRaw timeout did not stop promptly');

  result = await gitService.runUserGit(repo, ['hash-object', '--stdin'], 120);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.timedOut, true, JSON.stringify(result));

  const controller = new AbortController();
  const pending = gitService.runGit(repo, ['hash-object', '--stdin'], {
    interactive: true,
    timeoutMs: 5000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  result = await pending;
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.aborted, true, JSON.stringify(result));
  assert.strictEqual(result.timedOut, false, JSON.stringify(result));

  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort();
  result = await gitService.applyPatch(repo, 'not a patch\n', { signal: alreadyCancelled.signal });
  assert.strictEqual(result.aborted, true, JSON.stringify(result));

  // Switching repositories cancels stale reads by repo without touching an index write
  // or an explicitly interactive command.
  const staleRead = gitService.runGit(repo, ['hash-object', '--stdin'], {
    readOnly: true,
    timeoutMs: 5000,
  });
  assert.strictEqual(gitService.cancelRepoReads(repo), 1);
  result = await staleRead;
  assert.strictEqual(result.aborted, true, JSON.stringify(result));
  assert.strictEqual(gitService.cancelRepoReads(repo), 0);

  const staleRaw = gitService.runGitRaw(repo, ['cat-file', '--batch'], { timeoutMs: 5000 });
  assert.strictEqual(gitService.cancelRepoReads(repo), 1);
  result = await staleRaw;
  assert.strictEqual(result.aborted, true, JSON.stringify(result));

  const mutation = gitService.runGit(repo, ['hash-object', '--stdin'], { timeoutMs: 120, interactive: true });
  assert.strictEqual(gitService.cancelRepoReads(repo), 0);
  result = await mutation;
  assert.strictEqual(result.timedOut, true, JSON.stringify(result));

  const interactive = gitService.runGit(repo, ['hash-object', '--stdin'], {
    readOnly: true,
    interactive: true,
    timeoutMs: 120,
  });
  assert.strictEqual(gitService.cancelRepoReads(repo), 0);
  result = await interactive;
  assert.strictEqual(result.timedOut, true, JSON.stringify(result));
}

async function testIndexWriterPreemptsReads(repo) {
  const relative = 'writer-priority.txt';
  write(path.join(repo, relative), 'writer wins\n');

  // A preview that is already waiting in git.exe must be killed and fully reaped before
  // the index mutation starts. This is the real regression: git diff can take index.lock
  // on Windows even when it was launched as a read with GIT_OPTIONAL_LOCKS=0.
  const staleRead = gitService.runGit(repo, ['hash-object', '--stdin'], {
    readOnly: true,
    timeoutMs: 5000,
  });
  const stageResult = await gitService.stage(repo, [relative]);
  const staleResult = await staleRead;
  assert.strictEqual(stageResult.ok, true, stageResult.stderr);
  assert.strictEqual(staleResult.aborted, true, JSON.stringify(staleResult));
  assert.strictEqual(gitService.cancelRepoReads(repo), 0, 'cancelled read remained registered');

  // Reads requested after a writer has priority must fail fast instead of spawning another
  // git.exe during the writer's index-lock retry window.
  const gitDir = String(git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
  const lockPath = path.join(gitDir, 'index.lock');
  write(path.join(repo, relative), 'writer still wins\n');
  fs.writeFileSync(lockPath, '');
  try {
    const waitingWriter = gitService.stage(repo, [relative], {
      indexLockRetryDelays: [40, 80, 120, 200],
    });
    const lateRead = await gitService.runGit(repo, ['hash-object', '--stdin'], {
      readOnly: true,
      timeoutMs: 5000,
    });
    assert.strictEqual(lateRead.aborted, true, JSON.stringify(lateRead));
    fs.rmSync(lockPath, { force: true });
    const retried = await waitingWriter;
    assert.strictEqual(retried.ok, true, retried.stderr);
  } finally {
    fs.rmSync(lockPath, { force: true });
  }

  const readAfterWriter = await gitService.runGitRaw(repo, ['cat-file', '--batch'], {
    timeoutMs: 120,
  });
  assert.strictEqual(readAfterWriter.timedOut, true, JSON.stringify(readAfterWriter));
  assert.strictEqual(readAfterWriter.aborted, false, JSON.stringify(readAfterWriter));
}

async function assertTransientModelRead(promise, label) {
  const started = Date.now();
  await assert.rejects(promise, (error) => {
    assert.strictEqual(error && error.name, 'GitModelReadError', `${label}: ${error && error.stack}`);
    assert.strictEqual(error && error.code, 'GIT_MODEL_READ_TRANSIENT', `${label}: ${error && error.stack}`);
    assert.strictEqual(error && error.transient, true, `${label}: ${error && error.stack}`);
    assert.strictEqual(error && error.aborted, true, `${label}: ${error && error.stack}`);
    assert.strictEqual(error && error.timedOut, false, `${label}: ${error && error.stack}`);
    return true;
  });
  assert(Date.now() - started < 1000, `${label}: model read waited behind its own writer`);
}

async function testModelReadsNeverPublishCancelledEmpties(repo, tempRoot) {
  git(repo, ['reset', '--hard', '-q', 'HEAD']);
  // Reproduce the on-disk shape from the report: maintenance packed every branch/ref just
  // after Commit, so the loose ref directories are empty even though the refs are healthy.
  git(repo, ['remote', 'add', 'origin', 'https://example.invalid/team/repo.git']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(repo, ['branch', '--set-upstream-to=origin/main', 'main']);
  git(repo, ['pack-refs', '--all', '--prune']);
  assert.strictEqual(fs.existsSync(path.join(repo, '.git', 'refs', 'heads', 'main')), false);
  assert.strictEqual(fs.existsSync(path.join(repo, '.git', 'refs', 'remotes', 'origin', 'main')), false);

  const before = await gitService.branches(repo);
  assert(before.local.some((branch) => branch.name === 'main' && branch.current));
  assert(before.remote.some((branch) => branch.name === 'origin/main'));
  assert((await gitService.refsSignature(repo)).includes('refs/heads/main '));
  assert.deepStrictEqual(await gitService.remotes(repo), ['origin']);
  assert.deepStrictEqual(await gitService.remoteBranches(repo, 'origin'), ['main']);

  const relative = 'model-race.txt';
  write(path.join(repo, relative), 'the writer owns this window\n');
  const gitDir = String(git(repo, ['rev-parse', '--absolute-git-dir'])).trim();
  const lockPath = path.join(gitDir, 'index.lock');
  fs.writeFileSync(lockPath, '');
  try {
    // stage() marks the barrier before its first await. The fake external lock keeps that
    // writer alive while every critical read below arrives, without a timing/sleep race.
    const waitingWriter = gitService.stage(repo, [relative], {
      indexLockRetryDelays: [250],
    });
    await assertTransientModelRead(gitService.status(repo), 'status');
    await assertTransientModelRead(gitService.statusAndBranch(repo), 'statusAndBranch');
    await assertTransientModelRead(gitService.branchInfo(repo), 'branchInfo');
    await assertTransientModelRead(gitService.refsSignature(repo), 'refsSignature');
    await assertTransientModelRead(gitService.branches(repo), 'branches');
    await assertTransientModelRead(gitService.log(repo), 'history');
    await assertTransientModelRead(gitService.subjects(repo), 'commit subjects');
    await assertTransientModelRead(gitService.commitCount(repo), 'commit count');
    await assertTransientModelRead(gitService.remotes(repo), 'remotes');
    await assertTransientModelRead(gitService.remoteInfo(repo), 'remoteInfo');
    await assertTransientModelRead(gitService.remoteBranches(repo, 'origin'), 'remoteBranches');
    assert.strictEqual(gitService.cancelRepoReads(repo), 0, 'fail-fast model reads spawned git.exe');

    fs.rmSync(lockPath, { force: true });
    const written = await waitingWriter;
    assert.strictEqual(written.ok, true, written.stderr);
  } finally {
    fs.rmSync(lockPath, { force: true });
  }

  // Once the writer leaves, packed refs remain visible instead of a fabricated empty model.
  const after = await gitService.branches(repo);
  assert(after.local.some((branch) => branch.name === 'main' && branch.current));
  assert(after.remote.some((branch) => branch.name === 'origin/main'));
  const overview = await gitService.statusAndBranch(repo);
  assert.strictEqual(overview.branch.branch, 'main');
  assert(overview.status.staged.some((entry) => entry.path === relative));

  // Empty stdout is still a valid result when Git actually returned it. An unborn repo has
  // no refs or remotes; it must not be confused with the structured cancellation above.
  const empty = path.join(tempRoot, 'genuinely-empty');
  git(tempRoot, ['init', '-q', '-b', 'main', empty]);
  git(empty, ['config', 'user.email', 'test@example.invalid']);
  git(empty, ['config', 'user.name', 'GitConnector Test']);
  const emptyOverview = await gitService.statusAndBranch(empty);
  assert.strictEqual(emptyOverview.branch.branch, 'main');
  assert.strictEqual((await gitService.branchInfo(empty)).branch, 'main');
  assert.deepStrictEqual(emptyOverview.status, {
    staged: [], unstaged: [], untracked: [], conflicted: [],
  });
  assert.deepStrictEqual(await gitService.branches(empty), {
    local: [], remote: [], remoteUrls: {},
  });
  assert.strictEqual(await gitService.refsSignature(empty), '');
  assert.deepStrictEqual(await gitService.log(empty), []);
  assert.deepStrictEqual(await gitService.subjects(empty), []);
  assert.strictEqual(await gitService.commitCount(empty), 0);
  assert.deepStrictEqual(await gitService.remotes(empty), []);
  assert.deepStrictEqual(await gitService.remoteInfo(empty), []);
  assert.deepStrictEqual(await gitService.remoteBranches(empty, 'origin'), []);

  const detached = path.join(tempRoot, 'genuinely-detached');
  git(tempRoot, ['init', '-q', '-b', 'main', detached]);
  git(detached, ['config', 'user.email', 'test@example.invalid']);
  git(detached, ['config', 'user.name', 'GitConnector Test']);
  write(path.join(detached, 'base.txt'), 'detached branch fixture\n');
  git(detached, ['add', '--', 'base.txt']);
  git(detached, ['commit', '-qm', 'detached fixture']);
  git(detached, ['checkout', '-q', '--detach', 'HEAD']);
  assert.deepStrictEqual(await gitService.branchInfo(detached), {
    branch: '(detached)', ahead: 0, behind: 0, upstream: null,
  });
  const firstHead = (await gitService.statusAndBranch(detached)).branch.head;
  assert.strictEqual(firstHead, git(detached, ['rev-parse', 'HEAD']).trim());
  git(detached, ['checkout', '-q', 'main']);
  git(detached, ['commit', '--allow-empty', '-qm', 'Second commit']);
  git(detached, ['checkout', '-q', '--detach', firstHead]);
  const refs = await gitService.refsSignature(detached);
  git(detached, ['checkout', '-q', '--detach', 'main']);
  const secondHead = (await gitService.statusAndBranch(detached)).branch.head;
  assert.notStrictEqual(secondHead, firstHead);
  assert.strictEqual(await gitService.refsSignature(detached), refs);
  assert.strictEqual((await gitService.log(detached)).find(commit => commit.refs.includes('HEAD'))?.sha, secondHead);
  git(detached, ['tag', 'demo-tag']);
  const tagged = await gitService.refsSignature(detached);
  assert.notStrictEqual(tagged, refs);
  git(detached, ['update-ref', 'refs/remotes/origin/claude-connector', firstHead]);
  git(detached, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/claude-connector']);
  assert.strictEqual(await gitService.refsSignature(detached), tagged);
  git(detached, ['remote', 'add', 'origin', 'https://gitlab.example.test/team/upstream.git']);
  git(detached, ['remote', 'set-url', '--push', 'origin', 'https://gitlab.example.test/team/fork.git']);
  const push = await gitService.branches(detached, {includePush:true});
  assert(push.remoteUrls.origin.endsWith('/upstream.git'));
  assert(push.pushRemotes[0].url.endsWith('/fork.git'));
  git(detached, ['update-ref', 'refs/remotes/origin/main', firstHead]);
  assert.strictEqual((await gitService.checkoutRemote(detached, 'origin/main')).code, 'TRACKING_MISMATCH');
  const missing = await gitService.push(detached, {branch:'main',remote:'absent'});
  assert(!missing.ok && missing.code === 'PUSH_UNCONFIRMED');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-git-service-'));
  const repo = path.join(tmp, 'repo');
  try {
    git(tmp, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'user.name', 'GitConnector Test']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    await testSelectedLines(repo);
    await testCrlfDeletedFileAndSpaces(repo);
    await testSeparatedHunkCoordinates(repo);
    await testLargeDiffIsCappedBeforeIpc(repo);
    await testDeadlinesAndCancellation(repo);
    await testIndexWriterPreemptsReads(repo);
    await testModelReadsNeverPublishCancelledEmpties(repo, tmp);
    console.log('git-service advanced: ok');
  } finally {
    const resolved = path.resolve(tmp);
    const tempRoot = path.resolve(os.tmpdir());
    if (resolved.startsWith(tempRoot + path.sep)) fs.rmSync(resolved, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
