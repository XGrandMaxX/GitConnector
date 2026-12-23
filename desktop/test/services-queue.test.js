'use strict';

// Index contention, the queue, hand-off and when a claim is released.
const {
  fs, path, gitSvc, LockService, eng, check, git, write, run,
} = require('./services-fixture');

run(async ({ tmp, remote, repo }) => {
  LockService.init(repo);
  const cfgR = eng.config.loadConfig(repo);
  const storeR = new eng.gitstore.GitStore(repo, cfgR);
  storeR.ensureBranch();

  // ---- index.lock contention + auto-claim convergence --------------------
  console.log('\n[contention]');
  check('index.lock permission failures are not stale-lock contention',
    gitSvc.isIndexLockContention(
      "fatal: Unable to create 'D:/repo/.git/index.lock': File exists."
    ) && !gitSvc.isIndexLockContention(
      "fatal: Unable to create 'D:/repo/.git/index.lock': Permission denied"
    ));
  // Another git process (our own worker, a Claude hook, or Fork) holds .git/index.lock.
  // Staging must ride it out instead of dying with "Unable to create index.lock".
  const lockFile = path.join(repo, '.git', 'index.lock');
  write(path.join(repo, 'retry.asset'), 'v1\n');
  fs.writeFileSync(lockFile, '');
  const releaseAt = Date.now() + 250;
  const timer = setTimeout(() => { try { fs.rmSync(lockFile, { force: true }); } catch {} }, 250);
  const staged = await gitSvc.stage(repo, ['retry.asset']);
  clearTimeout(timer);
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  check('stage retries through a held index.lock', staged.ok === true, staged.stderr);
  check('stage actually waited for the lock', Date.now() >= releaseAt);
  check('retried stage really staged the file', (await gitSvc.status(repo)).staged.some((f) => f.path === 'retry.asset'));

  // A lock that never clears must be a structured, retryable refusal - never a positive
  // file count. Short test-only delays exercise the same real Git failure without adding
  // the production backoff to every test run.
  write(path.join(repo, 'persistent-lock.asset'), 'blocked\n');
  fs.writeFileSync(lockFile, '');
  const blockedStage = await gitSvc.stage(repo, ['persistent-lock.asset'], { indexLockRetryDelays: [1, 2] });
  check('persistent index.lock returns a structured Stage failure',
    blockedStage.ok === false && blockedStage.errorCode === 'GIT_INDEX_LOCKED' && blockedStage.retryable === true,
    JSON.stringify(blockedStage));
  check('a refused Stage does not change the index',
    !(await gitSvc.status(repo)).staged.some((f) => f.path === 'persistent-lock.asset'));
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  const recoveredStage = await gitSvc.stage(repo, ['persistent-lock.asset']);
  check('Stage succeeds after the stale lock is removed', recoveredStage.ok === true, recoveredStage.stderr);

  fs.writeFileSync(lockFile, '');
  const blockedUnstage = await gitSvc.unstage(repo, ['persistent-lock.asset'], { indexLockRetryDelays: [1, 2] });
  check('persistent index.lock returns a structured Unstage failure',
    blockedUnstage.ok === false && blockedUnstage.errorCode === 'GIT_INDEX_LOCKED' && blockedUnstage.retryable === true,
    JSON.stringify(blockedUnstage));
  check('a refused Unstage leaves the file staged',
    (await gitSvc.status(repo)).staged.some((f) => f.path === 'persistent-lock.asset'));
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  const recoveredUnstage = await gitSvc.unstage(repo, ['persistent-lock.asset']);
  check('Unstage succeeds after the stale lock is removed', recoveredUnstage.ok === true, recoveredUnstage.stderr);

  // A held index.lock must not stop reads (this is what keeps the UI alive).
  fs.writeFileSync(lockFile, '');
  const stUnderLock = await gitSvc.status(repo);
  try { fs.rmSync(lockFile, { force: true }); } catch {}
  check('status still works while index.lock is held', Array.isArray(stUnderLock.staged));

  // Auto-claim must CONVERGE: mergeable "lite" files are never whole-file locked, and
  // the engine has to say so, or the caller offers them again forever.
  // A hand-edited .cs must publish LINE RANGES (not a whole-file lock, and not nothing).
  write(path.join(repo, 'src', 'Player.cs'), 'class Player {\n  int hp = 1;\n  void A() {}\n}\n');
  write(path.join(repo, 'src', 'Scene2.asset'), 'demo: new local asset\n');
  const conv = LockService.autoClaimChanges(repo, ['src/Player.cs', 'src/Scene2.asset']);
  check('auto-claim reports skipped paths', Array.isArray(conv.skipped), JSON.stringify(conv));
  check('a hand-edited .cs publishes line regions', (conv.regioned || []).includes('src/Player.cs'), JSON.stringify(conv));
  check('a mergeable .cs is NOT whole-file locked', !conv.claimed.includes('src/Player.cs'), JSON.stringify(conv.claimed));
  const storeCs = new eng.gitstore.GitStore(repo, eng.config.loadConfig(repo));
  const csRec = eng.locks.ownRegionRecord(storeCs, 'src/Player.cs', eng.config.loadConfig(repo).owner);
  check('the region record carries real line ranges', csRec && csRec.mode === 'lite' && csRec.regions.length > 0, JSON.stringify(csRec && csRec.regions));
  check('no whole-file record was written for the .cs', !eng.locks.getLock(storeCs, 'src/Player.cs'));
  check('a non-mergeable asset is still claimed', conv.claimed.includes('src/Scene2.asset'), JSON.stringify(conv.claimed));
  // Unchanged ranges must not be re-published on every pass.
  const conv2 = LockService.autoClaimChanges(repo, ['src/Player.cs']);
  check('re-publishing identical ranges is a no-op', (conv2.regioned || []).length === 0, JSON.stringify(conv2));

  // ---- queue + hand-off (desktop surface) --------------------------------
  console.log('\n[queue + hand-off]');
  // Someone else holds a file; we join the line for it.
  const busyRec = eng.locks.makeClaimRecord(repo, cfgR, 'src/busy.asset', {});
  busyRec.owner = 'mate@host#m1';
  busyRec.everDiverged = true;
  storeR.write([{ path: eng.locks.lockStorePath('src/busy.asset'), content: JSON.stringify(busyRec, null, 2) + '\n' }], 'inject foreign lock');
  const enq = LockService.enqueue(repo, ['src/busy.asset'], 'need it');
  check('enqueue reports a position', enq.queued[0] && enq.queued[0].position === 1, JSON.stringify(enq.queued));
  const sumQ = LockService.summary(repo);
  const myQ = sumQ.queue.find((q) => q.path === 'src/busy.asset');
  check('summary lists what you are waiting for', !!myQ, JSON.stringify(sumQ.queue));
  check('queue entry names the holder', myQ && myQ.holder === 'mate@host#m1', myQ && myQ.holder);
  check('queue entry is not ready while held', myQ && myQ.ready === false);
  const mapQ = LockService.lockMap(repo);
  check('lockMap marks the row as queued', mapQ['src/busy.asset'] && mapQ['src/busy.asset'].queued === true);
  check('lockMap carries the queue position', mapQ['src/busy.asset'] && mapQ['src/busy.asset'].queuePos === 1);

  // Waiters behind OUR lock are surfaced (this is how "you are blocking someone" shows up).
  // NB: renameOwner above changed our identity, so re-read the config - a record minted
  // with the pre-rename owner would not count as ours.
  const cfgNow = eng.config.loadConfig(repo);
  const mineQ = eng.locks.makeClaimRecord(repo, cfgNow, 'src/held.asset', {});
  mineQ.everDiverged = true;
  const waiterRec = eng.queue.makeRecord(repo, { ...cfgNow, owner: 'mate@host#m1' }, 'src/held.asset', {});
  storeR.write(
    [
      { path: eng.locks.lockStorePath('src/held.asset'), content: JSON.stringify(mineQ, null, 2) + '\n' },
      { path: eng.queue.queueStorePath('src/held.asset', 'mate@host#m1'), content: JSON.stringify(waiterRec, null, 2) + '\n' },
    ],
    'inject held lock + foreign waiter'
  );
  const sumW = LockService.summary(repo);
  check('summary exposes who waits behind your lock',
    sumW.waitersByPath['src/held.asset'] && sumW.waitersByPath['src/held.asset'][0].owner === 'mate@host#m1',
    JSON.stringify(sumW.waitersByPath));
  check('members roster includes teammates who only queued', sumW.members.some((m) => m.owner === 'mate@host#m1'));

  // ── "last seen" has to mean last seen ────────────────────────────────────────────────────
  // It was derived from the newest lock or queue record carrying a person's name, which is not
  // presence but "the last time they claimed or released something". A teammate holding nothing
  // writes nothing, so their clock stops - and reported from a real machine, the roster said a
  // colleague had been gone 15 hours while the two of them were talking with his app open.
  // Synchronising could not help: it reads other people's records and writes none of your own.
  //
  // Worse than a wrong label. The same figure sets `away`, and `away` is what suggests a lock
  // has been abandoned and invites a force-unlock - on a file somebody is actively editing.
  {
    const ghost = 'ghost@host#g1';
    // Their only claim, released, and dated well beyond the away threshold.
    const oldRec = eng.locks.makeClaimRecord(repo, { ...cfgNow, owner: ghost }, 'src/ghost.asset', {});
    oldRec.status = 'released';
    oldRec.updatedAt = new Date(Date.now() - 15 * 3600 * 1000).toISOString();
    storeR.write(
      [{ path: eng.locks.lockStorePath('src/ghost.asset'), content: JSON.stringify(oldRec, null, 2) + '\n' }],
      'inject a stale released claim'
    );
    const before = LockService.summary(repo).members.find((m) => m.owner === ghost);
    check('a historical tombstone alone is not a team member', !before, JSON.stringify(before));

    // Their app is running and says so, though they hold nothing.
    storeR.write(
      [{
        path: eng.presence.presenceStorePath(ghost),
        content: JSON.stringify({ owner: ghost, at: new Date().toISOString(), integrationBranch: cfgNow.integrationBranch }, null, 2) + '\n',
      }],
      'inject a heartbeat'
    );
    const after = LockService.summary(repo).members.find((m) => m.owner === ghost);
    check('...and is present again once their machine says so', !!after && after.away === false,
      JSON.stringify(after));
    check('...dated by the heartbeat, not by the old claim',
      !!after && Date.now() - after.lastSeen < 5 * 60000,
      after ? Math.round((Date.now() - after.lastSeen) / 1000) + 's' : 'no member');
    check('...and they still hold nothing, which is the case that used to have no clock',
      !!after && !Object.values(LockService.summary(repo).byPath || {}).some((v) => v && v.owner === ghost),
      'holds something');
  }

  // ── Repository-access leases ─────────────────────────────────────────────────────────────
  // Git itself cannot list host members, so a successful remote sync renews a separate
  // verifiedAt lease. Short offline/VPN gaps must keep live work; only the conservative
  // stale-lock window (ttlHours, 72h by default) retires an absent owner automatically.
  {
    const nap = 'nap@host#n1';
    const hooked = 'hooked@host#h1';
    const gone = 'gone@host#g1';
    const now = Date.now();
    const napAt = new Date(now - 60 * 60000).toISOString();
    const goneAt = new Date(now - 73 * 3600 * 1000).toISOString();
    const napLock = eng.locks.makeClaimRecord(repo, { ...cfgNow, owner: nap }, 'src/nap.asset', {});
    napLock.owner = nap;
    // CLI hooks historically refreshed locks but not presence. A fresh foreign heartbeat
    // visible after our successful fetch was necessarily published, so it protects live work.
    const hookedLock = eng.locks.makeClaimRecord(repo, { ...cfgNow, owner: hooked }, 'src/hooked.asset', {});
    hookedLock.owner = hooked;
    const goneLock = eng.locks.makeClaimRecord(repo, { ...cfgNow, owner: gone }, 'src/gone.asset', {});
    goneLock.owner = gone;
    goneLock.createdAt = goneAt;
    goneLock.updatedAt = goneAt;
    const goneQueue = eng.queue.makeRecord(repo, { ...cfgNow, owner: gone }, 'src/waiting.asset', {});
    goneQueue.createdAt = goneAt;
    goneQueue.updatedAt = goneAt;
    storeR.write([
      { path: eng.locks.lockStorePath('src/nap.asset'), content: JSON.stringify(napLock, null, 2) + '\n' },
      { path: eng.locks.lockStorePath('src/hooked.asset'), content: JSON.stringify(hookedLock, null, 2) + '\n' },
      { path: eng.locks.lockStorePath('src/gone.asset'), content: JSON.stringify(goneLock, null, 2) + '\n' },
      { path: eng.queue.queueStorePath('src/waiting.asset', gone), content: JSON.stringify(goneQueue, null, 2) + '\n' },
      { path: eng.presence.presenceStorePath(nap), content: JSON.stringify({
        owner: nap, active: true, at: napAt, verifiedAt: napAt, updatedAt: napAt,
        integrationBranch: cfgNow.integrationBranch,
      }, null, 2) + '\n' },
      { path: eng.presence.presenceStorePath(gone), content: JSON.stringify({
        owner: gone, active: true, at: goneAt, verifiedAt: goneAt, updatedAt: goneAt,
        integrationBranch: cfgNow.integrationBranch,
      }, null, 2) + '\n' },
      { path: eng.presence.presenceStorePath(hooked), content: JSON.stringify({
        owner: hooked, active: true, at: goneAt, verifiedAt: goneAt, updatedAt: goneAt,
        integrationBranch: cfgNow.integrationBranch,
      }, null, 2) + '\n' },
    ], 'inject access leases');

    const retired = LockService._expireAccessLeases(storeR, cfgNow, now);
    check('a short offline/VPN gap keeps the member and lock',
      !retired.owners.includes(nap) && LockService.summary(repo).others.some((l) => l.owner === nap),
      JSON.stringify(retired));
    check('a fresh published CLI lock protects work even if presence verification is old',
      !retired.owners.includes(hooked) && LockService.summary(repo).others.some((l) => l.owner === hooked),
      JSON.stringify(retired));
    check('an access lease older than ttlHours retires the member',
      retired.owners.includes(gone) && !LockService.summary(repo).members.some((m) => m.owner === gone),
      JSON.stringify(retired));
    check('expired member locks are automatically unlocked',
      retired.released.includes('src/gone.asset') && !LockService.summary(repo).others.some((l) => l.owner === gone),
      JSON.stringify(retired));
    check('expired member queue tasks are removed too',
      retired.dequeued.includes('src/waiting.asset') &&
      !eng.queue.allRecords(storeR).some((q) => q.owner === gone && eng.queue.isLive(q, cfgNow)),
      JSON.stringify(retired));
    const settledTip = storeR.localTip();
    LockService._retireOwners(storeR, cfgNow, [gone], 'access-lease-expired');
    check('repeated cleanup of an inactive member is a registry no-op', storeR.localTip() === settledTip);
  }

  // Hand-off of a lock we hold, on a file with no local changes -> immediate.
  const ho = LockService.handoff(repo, ['src/held.asset'], 'mate@host#m1', 'all yours');
  check('hand-off succeeds for a lock you hold', ho.offered[0] && ho.offered[0].ok === true, JSON.stringify(ho.offered));
  check('clean hand-off releases immediately', ho.offered[0] && ho.offered[0].immediate === true);
  const afterHo = LockService.summary(repo);
  check('handed-off lock leaves your list', !afterHo.mine.some((l) => l.path === 'src/held.asset'));
  const handedRec = eng.locks.getLock(new eng.gitstore.GitStore(repo, cfgNow), 'src/held.asset');
  check('hand-off tags the tombstone with the recipient', handedRec && handedRec.handoffTo === 'mate@host#m1', JSON.stringify(handedRec && handedRec.handoffTo));

  // Hand-off of a file you don't hold must be refused.
  // Handing off a file you are still editing gives it away NOW. It used to keep the lock
  // and only tag it, so the recipient sat in a queue and the hand-off looked broken.
  write(path.join(repo, 'src', 'dirty.asset'), 'v1\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'add dirty asset']);
  LockService.claim(repo, ['src/dirty.asset'], 'mine for now');
  write(path.join(repo, 'src', 'dirty.asset'), 'v2 - still editing\n');
  const hoDirty = LockService.handoff(repo, ['src/dirty.asset'], 'mate@host#m1', 'take it');
  const dirtyRow = (hoDirty.offered || []).find((o) => o.path === 'src/dirty.asset') || {};
  check('handing off a dirty file transfers it immediately', dirtyRow.immediate === true, JSON.stringify(dirtyRow));
  check('and says the file is still dirty', dirtyRow.dirty === true, JSON.stringify(dirtyRow));
  check('the lock really is released', !LockService.summary(repo).mine.some((m) => m.path === 'src/dirty.asset'),
    JSON.stringify(LockService.summary(repo).mine.map((m) => m.path)));

  const hoBad = LockService.handoff(repo, ['src/busy.asset'], 'mate@host#m1', '');
  check('cannot hand off a lock you do not hold', hoBad.offered[0] && hoBad.offered[0].ok === false, JSON.stringify(hoBad.offered));

  // Leaving the line.
  const deq = LockService.dequeue(repo, ['src/busy.asset']);
  check('dequeue leaves the line', deq.left.includes('src/busy.asset'), JSON.stringify(deq));
  check('left entry disappears from summary', !LockService.summary(repo).queue.some((q) => q.path === 'src/busy.asset'));

  // ---- leaving a branch is not finishing the work ----
  // The claim used to be measured by comparing the working tree to the integration
  // branch. Committing on a feature branch and then switching away makes the file on disk
  // identical to the shared branch, so the lock was released and the scene advertised as
  // free while the change sat unmerged on a branch nobody had fetched.
  console.log('\n[release semantics]');
  const P = require('path');
  const sem = P.join(tmp, 'semantics');
  git(tmp, ['clone', '-q', remote, sem]);
  git(sem, ['config', 'user.email', 'solo@x']);
  git(sem, ['config', 'user.name', 'solo']);
  LockService.init(sem);
  LockService.setIntegrationBranch(sem, 'main');

  const scene = P.join(sem, 'Assets', 'Main.unity');
  write(scene, 'scene: v1\n');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'add scene']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);

  LockService.claim(sem, ['Assets/Main.unity'], 'editing the scene');
  git(sem, ['checkout', '-qb', 'feature/scene']);
  write(scene, 'scene: v2 - my work\n');
  LockService.sync(sem);
  check('a claim on edited work is held', LockService.summary(sem).mine.some((m) => m.path === 'Assets/Main.unity'));

  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'edit scene']);
  // Committed but NOT pushed, then switched away: the work exists on exactly one machine,
  // which is the whole reason claims exist. This must hold.
  git(sem, ['checkout', '-q', 'main']);
  LockService.sync(sem);
  check('work that is only on this machine keeps its claim',
    LockService.summary(sem).mine.some((m) => m.path === 'Assets/Main.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));
  // ...and it says why, because the file on disk now matches main and the lock otherwise
  // looks broken rather than correct.
  const heldRow = LockService.summary(sem).mine.find((m) => m.path === 'Assets/Main.unity') || {};
  check('and says which branch is holding it', heldRow.unmergedOn === 'feature/scene', heldRow.unmergedOn);

  // Pushed to a task branch is still not integrated. It remains claimed until merge.
  git(sem, ['checkout', '-q', 'feature/scene']);
  git(sem, ['push', '-q', 'origin', 'feature/scene']);
  git(sem, ['checkout', '-q', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.sync(sem);
  check('pushing only the task branch keeps the claim',
    LockService.summary(sem).mine.some((m) => m.path === 'Assets/Main.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // Merging it is what finishes the work - and then the lock must actually go.
  git(sem, ['merge', '-q', '--no-ff', '-m', 'merge scene', 'feature/scene']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.sync(sem);
  check('merging into the integration branch releases it',
    !LockService.summary(sem).mine.some((m) => m.path === 'Assets/Main.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // Squash merge - GitLab's default on many projects. The feature branch never becomes an
  // ancestor of the integration branch, so an ancestry test alone would hold the claim
  // forever. What settles it is the file: the squashed commit carries the same content.
  const sq = P.join(sem, 'Assets', 'Squashed.unity');
  write(sq, 'sq: v1\\n');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'add squashed scene']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.claim(sem, ['Assets/Squashed.unity'], 'editing');
  git(sem, ['checkout', '-qb', 'feature/squash']);
  write(sq, 'sq: v2\\n');
  LockService.sync(sem);
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'squash me']);
  git(sem, ['checkout', '-q', 'main']);
  git(sem, ['merge', '-q', '--squash', 'feature/squash']);
  git(sem, ['commit', '-qm', 'squashed feature/squash']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.sync(sem);
  check('a squash merge releases the claim',
    !LockService.summary(sem).mine.some((m) => m.path === 'Assets/Squashed.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // Deleting the branch after the merge request lands is routine hygiene, and it used to
  // release the claim: the check was "does this branch contain the work", asked by name,
  // and the name was gone.
  const dl = P.join(sem, 'Assets', 'Deleted.unity');
  write(dl, 'dl: v1\n');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'add dl']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.claim(sem, ['Assets/Deleted.unity'], 'editing');
  git(sem, ['checkout', '-qb', 'feature/gone']);
  write(dl, 'dl: v2\n');
  LockService.sync(sem);
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'edit dl']);
  git(sem, ['push', '-q', 'origin', 'feature/gone']);
  git(sem, ['checkout', '-q', 'main']);
  git(sem, ['branch', '-qD', 'feature/gone']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.sync(sem);
  // Deleting the local branch does not make its remote task branch integrated.
  check('a pushed task branch deleted locally keeps its claim',
    LockService.summary(sem).mine.some((m) => m.path === 'Assets/Deleted.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));
  git(sem, ['push', '-q', 'origin', '--delete', 'feature/gone']);
  git(sem, ['fetch', '-q', '--prune', 'origin']);
  LockService.sync(sem);
  check('deleting the remote task branch is not mistaken for a revert',
    LockService.summary(sem).mine.some((m) => m.path === 'Assets/Deleted.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // Re-claiming a file you already hold must not throw away what is known about the work.
  // Minting a fresh record kept everDiverged, so no later pass could ever repair it.
  const rc = P.join(sem, 'Assets', 'Reclaim.unity');
  write(rc, 'rc: v1\n');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'add rc']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.claim(sem, ['Assets/Reclaim.unity'], 'editing');
  git(sem, ['checkout', '-qb', 'feature/reclaim']);
  write(rc, 'rc: v2\n');
  LockService.sync(sem);
  LockService.claim(sem, ['Assets/Reclaim.unity'], 'clicked Lock again');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'edit rc']);
  git(sem, ['checkout', '-q', 'main']);
  LockService.sync(sem);
  check('re-claiming a held file keeps the claim honest',
    LockService.summary(sem).mine.some((m) => m.path === 'Assets/Reclaim.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // A plain revert still frees the claim - nothing unshared is left behind.
  const other = P.join(sem, 'Assets', 'Other.unity');
  write(other, 'other: v1\n');
  git(sem, ['add', '-A']);
  git(sem, ['commit', '-qm', 'add other']);
  git(sem, ['push', '-q', 'origin', 'main']);
  git(sem, ['fetch', '-q', 'origin']);
  LockService.claim(sem, ['Assets/Other.unity'], 'about to edit');
  write(other, 'other: v2\n');
  LockService.sync(sem);
  check('an edited file is claimed', LockService.summary(sem).mine.some((m) => m.path === 'Assets/Other.unity'));
  write(other, 'other: v1\n');
  LockService.sync(sem);
  check('reverting the edit still releases the claim',
    !LockService.summary(sem).mine.some((m) => m.path === 'Assets/Other.unity'),
    JSON.stringify(LockService.summary(sem).mine.map((m) => m.path)));

  // ---- one row per file, and a teammate on the wrong branch is visible ----
  // A claimed .cs has two records under locks/: the whole-file claim and the line-level
  // one. Both were listed, so Entity.cs appeared twice and the count said 2 for one file.
  console.log('\n[claims roster]');
  const dup = path.join(tmp, 'dupes');
  git(tmp, ['clone', '-q', remote, dup]);
  git(dup, ['config', 'user.email', 'dup@x']);
  git(dup, ['config', 'user.name', 'dup']);
  LockService.init(dup);
  write(path.join(dup, 'Dupe.cs'), 'class E { int a; }\n');
  LockService.claim(dup, ['Dupe.cs'], 'whole-file claim');
  LockService.autoClaimChanges(dup, ['Dupe.cs']);
  const dupMine = LockService.summary(dup).mine.filter((m) => m.path === 'Dupe.cs');
  check('one claimed file is one row', dupMine.length === 1, JSON.stringify(dupMine.map((m) => m.mode)));

  // Every record now carries the integration branch of the machine that wrote it, so a
  // teammate whose copy disagrees can be named instead of guessed at.
  const locksM2 = require('../../scripts/locks');
  const dupCfg = eng.config.loadConfig(dup);
  const rec = locksM2.makeClaimRecord(dup, dupCfg, 'Dupe.cs', {});
  check('a claim records which branch it resolves against',
    rec.integrationBranch === dupCfg.integrationBranch, String(rec.integrationBranch));
  const mem = LockService.summary(dup).members.find((m) => m.self);
  check('the roster reports it', mem && mem.integrationBranch === dupCfg.integrationBranch, JSON.stringify(mem));
  check('and does not flag agreement as a mismatch', mem && mem.integrationMismatch === false);
});
