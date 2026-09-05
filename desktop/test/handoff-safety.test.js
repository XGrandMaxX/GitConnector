#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const transfer = require('../../scripts/transfer');
const { isOutsideRepo } = require('../../scripts/util');
const { core } = require('../src/main/lock-core');
const eng = require('../src/main/engine');

let pass = 0;
function check(name, condition, detail = '') {
  if (!condition) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  pass++;
  console.log('  ✓ ' + name);
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return (r.stdout || '').trim();
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-handoff-safety-'));
  try {
  const remote = path.join(tmp, 'remote.git');
  const sender = path.join(tmp, 'sender');
  const receiver = path.join(tmp, 'receiver');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(tmp, ['clone', '-q', remote, sender]);
  for (const [repo, who] of [[sender, 'sender'], [receiver, 'receiver']]) {
    if (repo === receiver) git(tmp, ['clone', '-q', remote, receiver]);
    git(repo, ['config', 'user.email', `${who}@test.invalid`]);
    git(repo, ['config', 'user.name', who]);
  }
  write(path.join(sender, 'README.md'), 'seed\n');
  git(sender, ['add', '-A']);
  git(sender, ['commit', '-qm', 'seed']);
  git(sender, ['push', '-q', 'origin', 'main']);
  git(receiver, ['pull', '-q', 'origin', 'main']);

  const cfg = { remote: 'origin', hookNetTimeoutMs: 15000 };
  const rel = 'Assets/New.prefab';
  write(path.join(sender, rel), 'incoming prefab\n');
  const sent = transfer.send(sender, cfg, rel, { message: 'safety test' });
  check('an uncommitted file is packaged without a branch commit', sent.ok, JSON.stringify(sent));
  write(path.join(receiver, rel), 'my untracked prefab\n');

  const preview = transfer.preview(receiver, cfg, rel, sent.blob);
  check('preview verifies the transfer ref and returns a diff', preview.ok && preview.verified && preview.diff,
    JSON.stringify(preview));
  check('an untracked destination is an explicit overwrite conflict',
    preview.localState === 'untracked' && preview.needsConfirmation === true, JSON.stringify(preview));
  const refused = transfer.receive(receiver, cfg, rel, sent.blob);
  check('receive refuses to overwrite the untracked file by default', refused.conflict === true);
  check('the refused receive leaves local bytes untouched', fs.readFileSync(path.join(receiver, rel), 'utf8') === 'my untracked prefab\n');

  const applied = transfer.receive(receiver, cfg, rel, sent.blob, {
    force: true,
    expectedLocalBlob: preview.localBlob,
  });
  check('forced receive creates a persistent undo token', applied.ok && /^[0-9a-f]{32}$/.test(applied.undoToken || ''), JSON.stringify(applied));
  check('forced receive applies the incoming bytes', fs.readFileSync(path.join(receiver, rel), 'utf8') === 'incoming prefab\n');
  const undone = transfer.undo(receiver, applied.undoToken);
  check('undo restores the exact untracked bytes', undone.ok && fs.readFileSync(path.join(receiver, rel), 'utf8') === 'my untracked prefab\n');

  const appliedAgain = transfer.receive(receiver, cfg, rel, sent.blob, { force: true });
  write(path.join(receiver, rel), 'edited after receive\n');
  const guardedUndo = transfer.undo(receiver, appliedAgain.undoToken);
  check('undo refuses to erase edits made after receiving', guardedUndo.conflict === true);
  check('post-receive edits remain on disk', fs.readFileSync(path.join(receiver, rel), 'utf8') === 'edited after receive\n');

  const largeRel = 'Assets/Large.asset';
  const largeFile = path.join(receiver, largeRel);
  write(path.join(sender, largeRel), 'small incoming replacement\n');
  const largeSent = transfer.send(sender, cfg, largeRel, { message: 'large Undo safety' });
  const largeFd = fs.openSync(largeFile, 'wx');
  const largeSize = 65 * 1024 * 1024 + 17;
  try {
    fs.ftruncateSync(largeFd, largeSize);
    fs.writeSync(largeFd, Buffer.from('large asset ends here'), 0, 21, largeSize - 21);
  } finally { fs.closeSync(largeFd); }
  const largeHash = git(receiver, ['hash-object', '--', largeFile]);
  const largeApplied = transfer.receive(receiver, cfg, largeRel, largeSent.blob, { force: true });
  check('a small hand-off can safely replace a local asset larger than 64MiB',
    largeApplied.ok && !!largeApplied.undoToken, JSON.stringify(largeApplied));
  const originalRead = fs.readSync;
  const originalAlloc = Buffer.alloc;
  let biggestRead = 0;
  let biggestAllocation = 0;
  let largeUndo;
  try {
    fs.readSync = (fd, buffer, offset, length, position) => {
      biggestRead = Math.max(biggestRead, length || 0);
      return originalRead(fd, buffer, offset, length, position);
    };
    Buffer.alloc = (size, ...args) => {
      biggestAllocation = Math.max(biggestAllocation, size);
      return originalAlloc(size, ...args);
    };
    largeUndo = transfer.undo(receiver, largeApplied.undoToken);
  } finally { fs.readSync = originalRead; Buffer.alloc = originalAlloc; }
  check('Undo restores the entire large asset byte-for-byte',
    largeUndo.ok && fs.statSync(largeFile).size === largeSize &&
    git(receiver, ['hash-object', '--', largeFile]) === largeHash, JSON.stringify(largeUndo));
  check('large Undo uses bounded 64KiB reads and allocations',
    biggestRead <= 64 * 1024 && biggestAllocation <= 64 * 1024,
    JSON.stringify({ biggestRead, biggestAllocation }));

  const changingApplied = transfer.receive(receiver, cfg, largeRel, largeSent.blob, { force: true });
  const changingBackup = path.join(receiver, transfer.UNDO_ROOT, changingApplied.undoToken, 'content.bin');
  let changedDuringRead = false;
  let changingUndo;
  try {
    fs.readSync = (fd, buffer, offset, length, position) => {
      const n = originalRead(fd, buffer, offset, length, position);
      if (!changedDuringRead && fs.fstatSync(fd).size === largeSize) {
        changedDuringRead = true;
        fs.appendFileSync(changingBackup, 'changed');
      }
      return n;
    };
    changingUndo = transfer.undo(receiver, changingApplied.undoToken);
  } finally { fs.readSync = originalRead; }
  check('a backup changed during streaming is refused before destination replacement',
    changedDuringRead && !changingUndo.ok &&
    fs.readFileSync(largeFile, 'utf8') === 'small incoming replacement\n');
  check('a failed streamed Undo retains the backup and removes temporary work files',
    fs.existsSync(changingBackup) && !fs.readdirSync(path.dirname(largeFile))
      .some((name) => /^\.gitconnector-receive-/.test(name)));

  // `null` is the optimistic-concurrency token for a path that did not exist during the
  // preview. It must not be collapsed to "no token": an editor may create that file while
  // the confirmation UI is still open, and even a forced receive must then stop.
  const raceRel = 'Assets/Appeared.prefab';
  write(path.join(sender, raceRel), 'incoming appeared prefab\n');
  const raceSent = transfer.send(sender, cfg, raceRel, { message: 'missing path race' });
  check('a second transfer is available for the missing-path race', raceSent.ok, JSON.stringify(raceSent));
  const absentPreview = transfer.preview(receiver, cfg, raceRel, raceSent.blob);
  check('preview represents an absent destination with a null blob token',
    absentPreview.ok && absentPreview.localState === 'missing' && absentPreview.localBlob === null,
    JSON.stringify(absentPreview));
  write(path.join(receiver, raceRel), 'created while the dialog was open\n');
  const racedReceive = transfer.receive(receiver, cfg, raceRel, raceSent.blob, {
    force: true,
    expectedLocalBlob: absentPreview.localBlob,
  });
  check('a file created after preview is never overwritten, even on the forced route',
    racedReceive.conflict === true && racedReceive.changed === true, JSON.stringify(racedReceive));
  check('the newly-created bytes survive the refused receive',
    fs.readFileSync(path.join(receiver, raceRel), 'utf8') === 'created while the dialog was open\n');

  for (const rel of ['../outside.txt', '..\\outside.txt', 'Assets/../../outside.txt', 'Assets\\..\\..\\outside.txt',
    '.GIT/config', '.git./config', 'Assets/.git/config', 'git~1/config', '.ClAuDe-CoNnEcToR/config.json',
    'Assets/New.prefab:secret', 'Assets/NUL.txt', 'Assets/name\nother']) {
    const unsafe = transfer.inspect(receiver, rel, sent.blob);
    check(`a forged traversal path is rejected before any write (${rel})`,
      unsafe.unsafe === true && unsafe.wouldOverwrite === true);
  }
  check('outside-path checks reject Windows and POSIX traversal without throwing on invalid input',
    [null, undefined, 42, {}, '', '\0', '..', '../outside', '..\\outside', 'a/../../outside',
      '/outside', '\\outside', '\\\\server\\share', 'D:\\outside', 'D:outside'].every(isOutsideRepo));
  check('outside-path checks preserve legitimate file paths on both platforms',
    ['Assets/Hero.prefab', 'Assets\\Hero.prefab', '..hero', 'src/a..b.cs'].every((rel) => !isOutsideRepo(rel)));

  const originalDirname = path.dirname;
  let parentProbes = 0;
  let rootGuard;
  try {
    // Simulate an unexpected parent chain after the lexical check: reaching the
    // filesystem root must refuse the path rather than loop on dirname(root).
    path.dirname = (value) => {
      if (++parentProbes > 3) throw new Error('transfer parent traversal did not terminate');
      return path.parse(value).root;
    };
    rootGuard = transfer.inspect(receiver, 'Assets/Missing.prefab', sent.blob);
  } finally {
    path.dirname = originalDirname;
  }
  check('transfer parent traversal stops safely at the filesystem root',
    rootGuard.unsafe === true && parentProbes === 2);

  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(outsideDir);
  write(path.join(outsideDir, 'Protected.prefab'), 'outside bytes\n');
  const linkedDir = path.join(receiver, 'LinkedAssets');
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    console.log('  - symlink/junction check skipped (OS privilege unavailable)');
  }
  if (linkCreated) {
    const linked = transfer.inspect(receiver, 'LinkedAssets/Protected.prefab', sent.blob);
    check('a symlink or Windows junction parent cannot redirect a transfer outside the repo', linked.unsafe === true);
    check('refusing a linked transfer preserves the outside file',
      fs.readFileSync(path.join(outsideDir, 'Protected.prefab'), 'utf8') === 'outside bytes\n');
  }

  const undoBase = path.join(receiver, transfer.UNDO_ROOT);
  const movedUndo = undoBase + '-original';
  const outsideUndo = path.join(tmp, 'outside-undo');
  fs.mkdirSync(outsideUndo);
  fs.cpSync(path.join(undoBase, appliedAgain.undoToken), path.join(outsideUndo, appliedAgain.undoToken), { recursive: true });
  fs.renameSync(undoBase, movedUndo);
  let linkedUndo = false;
  try {
    fs.symlinkSync(outsideUndo, undoBase, process.platform === 'win32' ? 'junction' : 'dir');
    linkedUndo = true;
    const undoRefused = transfer.undo(receiver, appliedAgain.undoToken, { force: true });
    check('handoff Undo refuses a private backup directory replaced with a junction', undoRefused.ok === false);
    check('rejected handoff Undo preserves the working file',
      fs.readFileSync(path.join(receiver, rel), 'utf8') === 'edited after receive\n');
    const privateReceive = transfer.receive(receiver, cfg, rel, sent.blob, { force: true });
    check('handoff receive refuses to create backups outside the repository', privateReceive.ok === false);
    check('outside backup directory remains unchanged', fs.readdirSync(outsideUndo).length === 1);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    console.log('  - private undo junction check skipped (OS privilege unavailable)');
  } finally {
    if (linkedUndo) fs.unlinkSync(undoBase);
    fs.renameSync(movedUndo, undoBase);
  }

  write(path.join(sender, rel), 'newer unsent edit\n');
  const kept = transfer.clearAfterSend(sender, rel, sent.blob);
  check('sender cleanup preserves bytes changed after the upload', kept.changed === true);
  check('the newer sender edit is still present', fs.readFileSync(path.join(sender, rel), 'utf8') === 'newer unsent edit\n');

  // Coordination-only forecast: line overlaps and Unity asset/.meta coupling are both
  // normalised without asking the caller to understand the registry layout.
  const forecastRepo = receiver;
  core.init(forecastRepo);
  const own = eng.config.loadConfig(forecastRepo);
  const store = eng.locks.attachIndex(new eng.gitstore.GitStore(forecastRepo, own));
  store.ensureBranch({ allowFetch: false });
  const mate = 'mate@host#forecast';
  const prefabClaim = eng.locks.makeClaimRecord(forecastRepo, { ...own, owner: mate }, 'Assets/Hero.prefab', {
    note: 'editing hero', escalated: true,
  });
  prefabClaim.owner = mate;
  const lineClaim = eng.locks.makeRegionRecord(forecastRepo, { ...own, owner: mate }, 'src/Game.cs', [{ s: 10, e: 20 }], {
    note: 'combat logic',
  });
  lineClaim.owner = mate;
  lineClaim.divergedBlob = 'a'.repeat(40);
  store.write([
    { path: eng.locks.lockStorePath(prefabClaim.path), content: JSON.stringify(prefabClaim) + '\n' },
    { path: eng.locks.regionStorePath(lineClaim.path, mate), content: JSON.stringify(lineClaim) + '\n' },
  ], 'inject forecast claims');
  const forecast = core.conflictForecast(forecastRepo, {
    paths: ['Assets/Hero.prefab.meta', 'src/Game.cs'],
    localRanges: { 'src/Game.cs': [{ s: 15, e: 25 }] },
  });
  check('forecast links a claimed Unity asset to its .meta sidecar',
    forecast.risks.some((r) => r.kind === 'unity-related-claim' && r.blocking));
  check('forecast reports the exact claimed-line overlap',
    forecast.risks.some((r) => r.kind === 'overlapping-lines' && r.overlapRegions[0].s === 10));
  check('forecast carries WIP and team-ready normalized claim data',
    forecast.claims.some((c) => c.path === 'src/Game.cs' && c.wip.state === 'advertised'));

  // Receiving acknowledges the exact commit it verified.  The lease means this cannot
  // erase a newer transfer of the same path.
  const resent = transfer.send(sender, cfg, rel, { message: 'newer transfer wins lease' });
  check('a newer transfer can replace the same path ref', resent.ok && resent.blob !== sent.blob, JSON.stringify(resent));
  const staleAck = transfer.acknowledge(receiver, cfg, rel, sent.ref, preview.transferCommit);
  check('a stale acknowledgement cannot delete the newer transfer', staleAck.ok === false && staleAck.changed === true,
    JSON.stringify(staleAck));
  const freshPreview = transfer.preview(receiver, cfg, rel, resent.blob);
  const ack = transfer.acknowledge(receiver, cfg, rel, resent.ref, freshPreview.transferCommit);
  check('a verified receive can acknowledge and delete its transport ref', ack.ok === true, JSON.stringify(ack));
  check('the acknowledged ref is gone from the remote',
    !git(receiver, ['ls-remote', '--refs', 'origin', resent.ref]).trim());

  check('old hand-offs stop being offered after the transfer TTL',
    transfer.isExpired({ transferAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() }, cfg));
  const pruned = transfer.pruneStale(sender, cfg, Date.now() + 8 * 24 * 60 * 60 * 1000);
  check('abandoned refs created by this checkout are pruned after TTL', pruned.ok && pruned.deleted >= 1,
    JSON.stringify(pruned));

  console.log(`\nALL PASS: ${pass} passed`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})()
