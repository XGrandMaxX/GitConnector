'use strict';

// The registry branch, fetch races and what teammates see.
const {
  spawnSync, fs, gitSvc, LockService, eng, sh, check, git, write, enableAutoClaim, path: P, run,
} = require('./services-fixture');

run(async ({ tmp, remote }) => {
  // ---- the registry branch is not project history ---------------------------
  // refs/remotes/<remote>/HEAD is a local symref and it goes stale: on a repository where
  // the coordination branch was pushed first it points straight at claude-connector. Then
  // `git pull <remote>` with no branch tries to merge an orphan branch into the user's work
  // and fails with "refusing to merge unrelated histories" - which reads as a catastrophe
  // and is really a bad symref. Seen in the field, so it is pinned down here.
  console.log('\n[the coordination branch is never merged into work]');
  {
    const cfgMod = require('../../scripts/config');
    const rbare = P.join(tmp, 'reg-remote.git');
    git(tmp, ['init', '-q', '--bare', '-b', 'main', rbare]);
    const rc = P.join(tmp, 'reg-clone');
    git(tmp, ['clone', '-q', rbare, rc]);
    git(rc, ['config', 'user.email', 'r@x']); git(rc, ['config', 'user.name', 'r']);
    fs.writeFileSync(P.join(rc, 'f.txt'), 'v\n');
    git(rc, ['add', '-A']); git(rc, ['commit', '-qm', 'seed']); git(rc, ['push', '-q', 'origin', 'main']);
    // An orphan coordination branch on the remote, exactly as the engine publishes it.
    git(rc, ['checkout', '-q', '--orphan', 'claude-connector']);
    git(rc, ['rm', '-rq', '--cached', '.']);
    // rm --cached leaves the file on disk and untracked, which then blocks the switch back.
    fs.rmSync(P.join(rc, 'f.txt'), { force: true });
    fs.writeFileSync(P.join(rc, 'reg.json'), '{}\n');
    git(rc, ['add', 'reg.json']); git(rc, ['commit', '-qm', 'registry']);
    git(rc, ['push', '-q', 'origin', 'claude-connector']);
    git(rc, ['checkout', '-q', 'main']);
    git(rc, ['fetch', '-q', 'origin']);
    // The stale symref that causes it all.
    git(rc, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/claude-connector']);

    const guarded = await gitSvc.pull(rc, { remote: 'origin', branch: 'claude-connector' });
    check('pulling the coordination branch is refused outright',
      guarded && guarded.ok === false && /coordination branch/i.test(guarded.stderr || ''),
      JSON.stringify(guarded).slice(0, 120));
    const guarded2 = await gitSvc.pull(rc, { remote: 'origin', branch: 'origin/claude-connector' });
    check('...however it is spelled', guarded2 && guarded2.ok === false, JSON.stringify(guarded2).slice(0, 100));

    // A branch that tracks nothing: without a name, git would fall back to that symref.
    git(rc, ['checkout', '-qb', 'solo']);
    const solo = await gitSvc.pull(rc, { remote: 'origin' });
    check('a pull with no branch never resolves to the coordination branch',
      !(solo && /unrelated histories/i.test(String(solo.stderr || ''))),
      JSON.stringify(solo && solo.stderr).slice(0, 120));

    // The same symref dragged the registry into the history graph: --all walks
    // refs/remotes/origin/HEAD, which is not matched by the claude-connector excludes.
    const rows = await gitSvc.log(rc, 50);
    check('the coordination branch stays out of the history',
      !rows.some((c) => (c.refs || []).some((r) => /claude-connector/.test(r))),
      JSON.stringify(rows.map((c) => c.refs).filter((r) => r && r.length)).slice(0, 140));
    check('...and its commit is not walked in through a remote HEAD',
      !rows.some((c) => c.subject === 'registry'), rows.map((c) => c.subject).join('|').slice(0, 80));
    check('...and a remote HEAD is never drawn as a ref of its own',
      !rows.some((c) => (c.refs || []).some((r) => /\/HEAD$/.test(r))));

    // The registry fetch must leave nothing behind for the next `git pull` to merge.
    //
    // Reported as "pull fails all the time": pull merges the FIRST entry in FETCH_HEAD, and
    // a plain background fetch wrote ours - the orphan registry - at the top of it. The
    // person's branch was a clean fast-forward behind origin; the failure was our poll, eight
    // seconds earlier. Here the whole sequence runs: fetch the way the engine does, then pull
    // the way the app does.
    {
      const other = P.join(tmp, 'reg-clone-2');
      git(tmp, ['clone', '-q', rbare, other]);
      git(other, ['config', 'user.email', 'o@x']); git(other, ['config', 'user.name', 'o']);
      fs.writeFileSync(P.join(other, 'f.txt'), 'v2\n');
      git(other, ['commit', '-qam', 'ahead']); git(other, ['push', '-q', 'origin', 'main']);

      const st2 = eng.locks.attachIndex(new eng.gitstore.GitStore(rc, cfgMod.loadConfig(rc)));
      st2.fetch(20000);
      const fhPath = P.join(rc, '.git', 'FETCH_HEAD');
      const fh = fs.existsSync(fhPath) ? fs.readFileSync(fhPath, 'utf8') : '';
      const mergeable = fh.split('\n').filter(Boolean).filter((l) => !/not-for-merge/.test(l));
      check('a registry fetch leaves nothing for pull to merge',
        !mergeable.some((l) => /claude-connector/.test(l)),
        fh.replace(/\s+/g, ' ').slice(0, 130) || '(no FETCH_HEAD)');

      const pulled = await gitSvc.pull(rc, { remote: 'origin', branch: 'main' });
      check('...so the pull right after it succeeds',
        pulled && pulled.ok !== false && !/unrelated histories/i.test(pulled.stderr || ''),
        JSON.stringify(pulled && (pulled.stderr || pulled.stdout || '')).slice(0, 120));
    }

    // Deleting a branch on the server is offered from the sidebar now, so the one branch
    // that must never go that way is refused before git is asked: it carries the team's
    // claims, and removing it from the server would take the whole team's coordination.
    const refused = await gitSvc.deleteRemoteBranch(rc, 'origin', 'claude-connector');
    check('the coordination branch cannot be deleted from the server',
      refused && refused.ok === false && /claims/i.test(refused.stderr || ''),
      JSON.stringify(refused).slice(0, 120));
    const refused2 = await gitSvc.deleteRemoteBranch(rc, 'origin', 'origin/claude-connector');
    check('...not even spelled with its remote', refused2 && refused2.ok === false);
    const stillThere = git(rc, ['ls-remote', '--heads', rbare, 'claude-connector']);
    check('...and it is still on the remote', /claude-connector/.test(stillThere), stillThere.slice(0, 60));

    // And the integration branch must not be detected from that symref either - claims are
    // resolved against it, so an orphan branch there means no lock ever finishes.
    cfgMod.invalidateConfig(rc);
    const detected = cfgMod.loadConfig(rc).integrationBranch;
    check('the integration branch is never the coordination branch',
      detected !== 'claude-connector', String(detected));
    git(rc, ['checkout', '-q', 'main']);
  }

  console.log('\n[announcing that origin moved]');
  {
    const cfgMod = require('../../scripts/config');
    const mbare = P.join(tmp, 'move-remote.git');
    git(tmp, ['init', '-q', '--bare', '-b', 'dev', mbare]);
    const mv = P.join(tmp, 'move-lead');
    git(tmp, ['clone', '-q', mbare, mv]);
    git(mv, ['config', 'user.email', 'lead@x']); git(mv, ['config', 'user.name', 'lead']);
    fs.writeFileSync(P.join(mv, 'f.txt'), 'v\n'); git(mv, ['add', '-A']); git(mv, ['commit', '-qm', 's']); git(mv, ['push', '-q', 'origin', 'dev']);
    const mvB = P.join(tmp, 'move-dev');
    git(tmp, ['clone', '-q', mbare, mvB]);
    git(mvB, ['config', 'user.email', 'dev@x']); git(mvB, ['config', 'user.name', 'dev']);
    await LockService.init(mv); await LockService.init(mvB);
    await LockService.sync(mv, 20000); await LockService.sync(mvB, 20000);
    const NEW = 'https://gitlab.com/ashen-depths/ashen-swarm.git';
    const rawMove = (repo) => git(repo, ['cat-file', '-p',
      git(repo, ['rev-parse', 'refs/claude-connector/registry']) + ':settings/remote-move.json']);

    const a = await LockService.announceRemoteMove(mv, NEW);
    check('the owner can announce a move', a.ok === true, JSON.stringify(a).slice(0, 80));
    await LockService.sync(mv, 20000); await LockService.sync(mvB, 20000);

    // sync invalidates the separate read worker before it resolves; no TTL sleep should
    // be needed for the UI's very next summary/config read.
    const cB = await LockService.getConfig(mvB);
    check('a teammate sees the move as trusted', cB.remoteMoveTrusted === true && cB.remoteMove.newUrl === NEW,
      JSON.stringify({ trusted: cB.remoteMoveTrusted, url: cB.remoteMove && cB.remoteMove.newUrl }));
    check('...and is not the owner', cB.isOwner === false);
    const cOwner = await LockService.getConfig(mv);
    check('...and the owner is who announced it', cB.remoteMoveOwnerId === cOwner.owner);

    // Owner and move live in ONE record: there is no separate owner.json for the union
    // merge to split from the move on a tie (which would leave a move whose announcer is not
    // the recorded owner - read as untrusted, and silently dropped for the whole team).
    const treeOf = (repo) => git(repo, ['ls-tree', '-r', '--name-only',
      git(repo, ['rev-parse', 'refs/claude-connector/registry'])]);
    check('no separate owner.json is written', !/settings\/owner\.json/.test(treeOf(mv)), treeOf(mv));
    const recA = JSON.parse(rawMove(mv));
    check('the record binds owner and move together', recA.ownerId === recA.announcedBy && !!recA.ownerClaimedAt,
      JSON.stringify({ owner: recA.ownerId, by: recA.announcedBy, claimed: recA.ownerClaimedAt }));

    // A re-announce by the same owner updates the move but keeps the ORIGINAL claim time -
    // ownership is claimed once, not re-set on every announce.
    const NEW2 = 'https://gitlab.com/ashen-depths/ashen-swarm-moved.git';
    const a2 = await LockService.announceRemoteMove(mv, NEW2);
    check('the owner can re-announce a different URL', a2.ok === true, JSON.stringify(a2).slice(0, 80));
    const immediateMove = await LockService.getConfig(mv);
    check('...and the read worker sees the re-announcement immediately',
      immediateMove.remoteMove && immediateMove.remoteMove.newUrl === NEW2,
      JSON.stringify(immediateMove.remoteMove));
    const recA2 = JSON.parse(rawMove(mv));
    check('...re-announce keeps the original claim time', recA2.ownerClaimedAt === recA.ownerClaimedAt,
      JSON.stringify({ before: recA.ownerClaimedAt, after: recA2.ownerClaimedAt }));
    check('...and updates the move', recA2.newUrl === NEW2 && recA2.announcedBy === recA.ownerId);

    const bad = await LockService.announceRemoteMove(mvB, 'https://evil.example.com/x.git');
    check('a non-owner is refused', bad.ok === false && /only the repo owner/i.test(bad.error || ''),
      JSON.stringify(bad).slice(0, 80));

    await gitSvc.setRemoteUrl(mvB, 'origin', NEW);
    check('reconnect repoints origin', git(mvB, ['remote', 'get-url', 'origin']) === NEW);
    check('...and keeps the old remote', git(mvB, ['remote']).split('\n').some((n) => /origin-old/.test(n)));
    await gitSvc.setRemoteUrl(mvB, 'origin', 'https://gitlab.com/ashen-depths/ashen-swarm-2.git');
    const olds = git(mvB, ['remote']).split('\n').filter((n) => /origin-old/.test(n.trim()));
    check('...a second move keeps BOTH old addresses', olds.length === 2, JSON.stringify(olds));

    const cl = await LockService.clearRemoteMove(mv);
    check('the owner can withdraw the announcement', cl.ok === true);
    const immediateClear = await LockService.getConfig(mv);
    check('...and the read worker sees the withdrawal immediately', immediateClear.remoteMove === null,
      JSON.stringify(immediateClear.remoteMove));
    // The withdrawal is written and pushed by the owner; its propagation to teammates
    // rides the same sync path the announce did (proved by the trusted-move check above).
    check('...and the withdrawal is recorded', /"cleared"\s*:\s*true/.test(rawMove(mv)),
      rawMove(mv).replace(/\s+/g, ' ').slice(0, 60));
    const recCl = JSON.parse(rawMove(mv));
    check('...and it keeps the owner so ownership persists between moves',
      recCl.cleared === true && recCl.ownerId === recA.ownerId);

    // The future-date guard is enforced on the MERGE path, not only on read: a shared
    // settings record dated past the horizon must NOT win a union merge, or a bad clock (or
    // a forged record) shrugs off every later retraction. The same rule applies to locks,
    // presence and queue entries: a future tombstone/claim must not become immortal.
    {
      const st = new eng.gitstore.GitStore(mv, cfgMod.loadConfig(mv));
      const hashObj = (obj) => {
        const f = P.join(tmp, 'blob-' + obj.tag);
        fs.writeFileSync(f, JSON.stringify(obj));
        return git(mv, ['hash-object', '-w', f]);
      };
      const eFut = { sha: hashObj({ updatedAt: new Date(Date.now() + 3600e3).toISOString(), tag: 'future' }), mode: '100644' };
      const eReal = { sha: hashObj({ updatedAt: new Date().toISOString(), tag: 'real' }), mode: '100644' };
      st._timeResolved = false;
      const winS = st._resolveConflict('settings/remote-move.json', eFut, eReal, true);
      check('a future-dated settings record loses to a real one on merge', winS.sha === eReal.sha);
      // The clamp reads the local clock, so its answer is not stable across machines: flag it
      // so reconcile re-examines rather than memoising a clock-dependent winner as final.
      check('...and the clamp marks the result clock-dependent', st._timeResolved === true);
      st._timeResolved = false;
      const winL = st._resolveConflict('locks/deadbeef.json', eFut, eReal, true);
      check('a future-dated lock record also loses to a real one', winL.sha === eReal.sha);
      check('...and the lock clamp is also marked clock-dependent', st._timeResolved === true);
      for (const storePath of ['queue/deadbeef.json', 'presence/deadbeef.json']) {
        st._timeResolved = false;
        const winner = st._resolveConflict(storePath, eFut, eReal, true);
        check(`a future-dated ${storePath.split('/')[0]} record loses to a real one`,
          winner.sha === eReal.sha);
      }
      let bothFutureThrew = null;
      const eFut2 = {
        sha: hashObj({ updatedAt: new Date(Date.now() + 7200e3).toISOString(), tag: 'future-2' }),
        mode: '100644',
      };
      try { st._resolveConflict('locks/two-future.json', eFut, eFut2, true); }
      catch (err) { bothFutureThrew = err; }
      check('two future-dated records abort instead of selecting one to publish',
        !!bothFutureThrew && /two future-dated records/i.test(String(bothFutureThrew.message)),
        String(bothFutureThrew && bothFutureThrew.message));

      const eFutureLegacyPresence = {
        sha: hashObj({ at: new Date(Date.now() + 3600e3).toISOString(), tag: 'future-legacy-presence' }),
        mode: '100644',
      };
      const eUnstamped = { sha: hashObj({ tag: 'honest-unstamped' }), mode: '100644' };
      const nonFutureWins = st._resolveConflict(
        'presence/legacy-future.json', eFutureLegacyPresence, eUnstamped, true
      );
      check('a future legacy presence cannot beat an unstamped non-future record',
        nonFutureWins.sha === eUnstamped.sha);

      const eLegacySetting = {
        sha: hashObj({ integrationBranch: 'dev', tag: 'legacy-setting' }), mode: '100644',
      };
      st._timeResolved = false;
      const newerLegacySetting = st._resolveConflict(
        'settings/coordination.json', eReal, eLegacySetting, false
      );
      check('a later legacy unstamped setting can replace an older stamped setting',
        newerLegacySetting.sha === eLegacySetting.sha);

      const oldInactiveAt = new Date(Date.now() - 60000).toISOString();
      const newerLegacyAt = new Date().toISOString();
      const eInactive = {
        sha: hashObj({ owner: 'legacy', active: false, at: oldInactiveAt,
          updatedAt: oldInactiveAt, tag: 'inactive-presence' }), mode: '100644',
      };
      const eLegacyActive = {
        // 0.31.x wrote `at` but no `updatedAt`.
        sha: hashObj({ owner: 'legacy', active: true, at: newerLegacyAt,
          tag: 'legacy-active-presence' }), mode: '100644',
      };
      const winPresence = st._resolveConflict('presence/legacy.json', eInactive, eLegacyActive, true);
      check('a newer legacy presence heartbeat can rejoin after an inactive tombstone',
        winPresence.sha === eLegacyActive.sha,
        JSON.stringify({ oldInactiveAt, newerLegacyAt, winner: winPresence.sha }));
    }

    const nope = await LockService.announceRemoteMove(mv, 'not a url at all');
    check('a non-URL cannot be announced', nope.ok === false);
  }

  console.log('\n[two git processes fetching the same ref]');
  {
    // The Fetch button ran `git fetch --all --prune`, which the ordinary refspec makes
    // cover refs/remotes/origin/claude-connector - the very ref the coordination sync
    // rewrites every eight seconds. git reads a ref then updates it with a
    // compare-and-swap, so the two collided and the button reported a red error for a
    // race that harmed nothing. Reproduced 40 times out of 40 before the fix.
    const fr = P.join(tmp, 'fetch-race');
    git(tmp, ['clone', '-q', remote, fr]);
    git(fr, ['config', 'user.email', 'fr@x']);
    git(fr, ['config', 'user.name', 'fr']);

    // An orphan registry branch on the remote, force-moved the way the real one is.
    const moveRegistry = () => {
      const blob = sh('git', ['hash-object', '-w', '--stdin'], fr, 'r' + Math.random() + '\n');
      const tree = sh('git', ['mktree'], fr, '100644 blob ' + blob + '\tr.json\n');
      const c = sh('git', ['commit-tree', tree, '-m', 'registry'], fr, '');
      git(fr, ['push', '-q', '--force', 'origin', c + ':refs/heads/claude-connector']);
      return c;
    };
    moveRegistry();
    git(fr, ['fetch', '-q', 'origin']);

    let failures = 0;
    for (let i = 0; i < 6; i++) {
      moveRegistry();
      // The registry sync and the Fetch button, at the same moment.
      const sync = new Promise((res) => {
        const c = require('child_process').spawn('git', ['fetch', '--quiet', '--no-tags', 'origin',
          '+claude-connector:refs/remotes/origin/claude-connector'], { cwd: fr });
        c.on('close', res);
      });
      const [r] = await Promise.all([gitSvc.fetch(fr), sync]);
      if (!r.ok) failures++;
    }
    check('the Fetch button does not collide with the coordination sync',
      failures === 0, failures + ' of 6 fetches failed');

    // It must still do the job it is for.
    const other = P.join(tmp, 'fetch-race-2');
    git(tmp, ['clone', '-q', remote, other]);
    git(other, ['config', 'user.email', 'o@x']);
    git(other, ['config', 'user.name', 'o']);
    git(other, ['checkout', '-q', '-b', 'feature/arrives']);
    fs.writeFileSync(P.join(other, 'README.md'), 'a new branch\n');
    git(other, ['commit', '-qam', 'branch work']);
    git(other, ['push', '-q', 'origin', 'feature/arrives']);
    await gitSvc.fetch(fr);
    const refs = () => git(fr, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'])
      .split('\n').map((x) => x.trim()).filter(Boolean);
    check('a new branch still arrives', refs().includes('origin/feature/arrives'), refs().join(' '));
    check('...and the registry ref is not pruned away',
      refs().includes('origin/claude-connector'), refs().join(' '));
    git(other, ['push', '-q', 'origin', '--delete', 'feature/arrives']);
    await gitSvc.fetch(fr);
    check('...and a deleted branch is still pruned',
      !refs().includes('origin/feature/arrives'), refs().join(' '));

    // A narrow clone must STAY narrow. Passing a synthesized +refs/heads/*:... replaces
    // what the repository is configured to fetch, and a --single-branch clone silently
    // started pulling every branch on the server - measured, one ref became three.
    const narrow = P.join(tmp, 'fetch-narrow');
    git(tmp, ['clone', '-q', '--single-branch', '--branch', 'main', remote, narrow]);
    const narrowRefs = () => git(narrow, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])
      .split('\n').map((x) => x.trim()).filter(Boolean);
    const before = narrowRefs().length;
    await gitSvc.fetch(narrow);
    check('a single-branch clone stays single-branch',
      narrowRefs().length === before, before + ' -> ' + narrowRefs().length + ": " + narrowRefs().join(' '));

    // A refspec somebody added by hand must keep working.
    const extra = P.join(tmp, 'fetch-extra');
    git(tmp, ['clone', '-q', remote, extra]);
    git(extra, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/keep/origin/*']);
    git(extra, ['fetch', '-q', 'origin']);
    const kept = () => git(extra, ['for-each-ref', '--format=%(refname)', 'refs/keep'])
      .split('\n').map((x) => x.trim()).filter(Boolean).length;
    const keptBefore = kept();
    await gitSvc.fetch(extra);
    check('a second configured refspec is left alone',
      keptBefore > 0 && kept() === keptBefore, keptBefore + ' -> ' + kept());

    // The registry ref is the sync's to maintain: a user fetch must not move it.
    // Moved from ANOTHER clone: pushing from this one would update the remote-tracking
    // ref itself, which is git doing its job and not our fetch doing the wrong thing.
    const away = P.join(tmp, 'fetch-mover');
    git(tmp, ['clone', '-q', remote, away]);
    const blob2 = sh('git', ['hash-object', '-w', '--stdin'], away, 'moved elsewhere\n');
    const tree2 = sh('git', ['mktree'], away, '100644 blob ' + blob2 + '\tr.json\n');
    const c2 = sh('git', ['commit-tree', tree2, '-m', 'registry'], away, '');
    git(away, ['push', '-q', '--force', 'origin', c2 + ':refs/heads/claude-connector']);
    const regWas = git(fr, ['rev-parse', 'refs/remotes/origin/claude-connector']);
    await gitSvc.fetch(fr);
    check('a user fetch leaves the registry ref to the coordination sync',
      git(fr, ['rev-parse', 'refs/remotes/origin/claude-connector']) === regWas);

    // A real failure must still be a failure.
    const dead = P.join(tmp, 'fetch-dead');
    git(tmp, ['clone', '-q', remote, dead]);
    git(dead, ['remote', 'set-url', 'origin', P.join(tmp, 'not-a-repo.git')]);
    const bad = await gitSvc.fetch(dead);
    check('a remote that cannot be reached is still reported', bad.ok === false, JSON.stringify(bad).slice(0, 90));
  }

  console.log('\n[a discard says what actually happened]');
  {
    const dz = P.join(tmp, 'discard-back');
    git(tmp, ['clone', '-q', remote, dz]);
    git(dz, ['config', 'user.email', 'db@x']);
    git(dz, ['config', 'user.name', 'db']);

    // The ordinary case: an edit thrown away, and the file back as it was.
    const target = P.join(dz, 'README.md');
    const before = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, 'changed by the test\n');
    const ok = await gitSvc.discard(dz, ['README.md']);
    if (process.platform === 'win32') {
      check('a discard that works reports success and restores the file',
        ok.ok === true && fs.readFileSync(target, 'utf8') === before, JSON.stringify(ok));
    } else {
      check('a platform without native replacement preserves the working edit',
        !ok.ok && ok.errorCode === 'ATOMIC_REPLACE_UNAVAILABLE' &&
        fs.readFileSync(target, 'utf8') === 'changed by the test\n');
    }

    // git refusing must be reported, not swallowed - the first version returned ok
    // whatever happened, so a discard that did nothing still toasted "Discarded".
    const bad = await gitSvc.discard(dz, ['no/such/file.cs']);
    check('git refusing a discard is reported',
      bad.ok === false && /did not match|not in the cache|pathspec|error/i.test(String(bad.stderr || '')),
      JSON.stringify(bad));

    // A file something else is holding open stays where it is, and says so.
    const stuck = P.join(dz, 'stuck.txt');
    fs.writeFileSync(stuck, 'held');
    const realRename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      if (String(from) === stuck) { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e; }
      return realRename.call(fs.promises, from, to);
    };
    let held;
    try { held = await gitSvc.discard(dz, ['stuck.txt']); } finally { fs.promises.rename = realRename; }
    check('a file that cannot be deleted is not reported as discarded',
      held.ok === false && !!String(held.stderr || held.error || '').trim() &&
      fs.existsSync(stuck) && fs.readFileSync(stuck, 'utf8') === 'held',
      JSON.stringify(held));
    fs.rmSync(stuck, { force: true });

    // And a filename that is also a pattern is discarded by name.
    fs.writeFileSync(P.join(dz, 'a[bc].txt'), 'one\n');
    fs.writeFileSync(P.join(dz, 'ab.txt'), 'two\n');
    git(dz, ['add', '-A']);
    git(dz, ['commit', '-qm', 'brackets']);
    fs.writeFileSync(P.join(dz, 'a[bc].txt'), 'edited\n');
    fs.writeFileSync(P.join(dz, 'ab.txt'), 'ALSO EDITED\n');
    const literalDiscard = await gitSvc.discard(dz, ['a[bc].txt']);
    check('discarding "a[bc].txt" leaves ab.txt alone',
      (process.platform === 'win32'
        ? literalDiscard.ok && fs.readFileSync(P.join(dz, 'a[bc].txt'), 'utf8').indexOf('one') >= 0
        : !literalDiscard.ok && literalDiscard.errorCode === 'ATOMIC_REPLACE_UNAVAILABLE' &&
          fs.readFileSync(P.join(dz, 'a[bc].txt'), 'utf8') === 'edited\n') &&
      fs.readFileSync(P.join(dz, 'ab.txt'), 'utf8').indexOf('ALSO EDITED') >= 0);
  }

  console.log('\n[a stash entry can always be opened again]');
  {
    const oz = P.join(tmp, 'stash-open');
    git(tmp, ['clone', '-q', remote, oz]);
    git(oz, ['config', 'user.email', 'o@x']);
    git(oz, ['config', 'user.name', 'o']);
    fs.writeFileSync(P.join(oz, 'keep.txt'), 'base\n');
    fs.writeFileSync(P.join(oz, 'gone.txt'), 'base\n');
    git(oz, ['add', '-A']);
    git(oz, ['commit', '-qm', 'two files']);

    // A deletion inside the entry. checkout is atomic, so one unrestorable path used to
    // fail the whole restore and take the ordinary edits beside it down with it.
    fs.writeFileSync(P.join(oz, 'keep.txt'), 'edited\n');
    fs.unlinkSync(P.join(oz, 'gone.txt'));
    const del = await gitSvc.stashPush(oz, ['keep.txt', 'gone.txt']);
    const dl = await gitSvc.stashList(oz);
    const dr = await gitSvc.stashRestore(oz, del.sha, dl[0].files, { drop: true });
    check('an entry holding a deleted file still restores',
      dr.ok && fs.readFileSync(P.join(oz, 'keep.txt'), 'utf8').indexOf('edited') >= 0,
      JSON.stringify(dr));
    check('...and the deletion is reinstated, not silently undone',
      !fs.existsSync(P.join(oz, 'gone.txt')));
    git(oz, ['checkout', '-q', 'HEAD', '--', '.']);

    // An entry made with -u elsewhere: its untracked half is invisible to `stash show`,
    // so a restore listed only the tracked files and the drop threw the rest away.
    fs.writeFileSync(P.join(oz, 'keep.txt'), 'terminal edit\n');
    fs.writeFileSync(P.join(oz, 'brand-new.txt'), 'never committed\n');
    git(oz, ['stash', 'push', '-u', '-m', 'made in the terminal']);
    const ul = await gitSvc.stashList(oz);
    check('an entry made with -u elsewhere names its untracked files too',
      ul[0].files.includes('brand-new.txt') && (ul[0].untracked || []).includes('brand-new.txt'),
      JSON.stringify({ files: ul[0].files, untracked: ul[0].untracked }));
    const ur = await gitSvc.stashRestore(oz, ul[0].sha, ul[0].files, { drop: true });
    check('...and they come back rather than being dropped with the entry',
      ur.ok && fs.existsSync(P.join(oz, 'brand-new.txt')), JSON.stringify(ur));

    // The app's own pre-pull safety stash is a sentence, not a file list.
    git(oz, ['checkout', '-q', 'HEAD', '--', '.']);
    fs.writeFileSync(P.join(oz, 'keep.txt'), 'dirty before a pull\n');
    git(oz, ['stash', 'push', '-u', '-m', 'GitConnector: before pull']);
    const pl = await gitSvc.stashList(oz);
    check('the pre-pull safety stash is read as a snapshot, not as a file called "before pull"',
      pl[0].ours === false && pl[0].files.includes('keep.txt'),
      JSON.stringify({ ours: pl[0].ours, files: pl[0].files }));
  }

  console.log('\n[a path is a name, not a pattern]');
  {
    const gz = P.join(tmp, 'glob-path');
    git(tmp, ['clone', '-q', remote, gz]);
    git(gz, ['config', 'user.email', 'g@x']);
    git(gz, ['config', 'user.name', 'g']);
    fs.writeFileSync(P.join(gz, 'a[bc].txt'), 'one\n');
    fs.writeFileSync(P.join(gz, 'ab.txt'), 'two\n');
    git(gz, ['add', '-A']);
    git(gz, ['commit', '-qm', 'brackets']);
    fs.writeFileSync(P.join(gz, 'ab.txt'), 'CHANGED\n');   // only the OTHER file moved
    const L = require('../../scripts/locks');
    check('a filename that is also a character class is answered about itself',
      L.unchangedVsRev(gz, 'HEAD', 'a[bc].txt') === true,
      'git matched the pattern against ab.txt instead');
  }

  console.log('\n[a finished rebase does not switch the guard off for good]');
  {
    const rb = P.join(tmp, 'rebase-leftover');
    git(tmp, ['clone', '-q', remote, rb]);
    const L = require('../../scripts/locks');
    // git leaves REBASE_HEAD behind after a conflicted rebase carried through with
    // --continue; reading it as "a rebase is running" disabled the guard permanently.
    fs.writeFileSync(P.join(rb, '.git', 'REBASE_HEAD'), 'deadbeef\n');
    check('a leftover REBASE_HEAD does not suspend the guard',
      L.inProgressOperation(rb) === false);
    fs.mkdirSync(P.join(rb, '.git', 'rebase-merge'), { recursive: true });
    check('...but a rebase actually in progress does',
      L.inProgressOperation(rb) === true);
  }

  console.log('\n[dropping a stash entry hits the entry that was asked for]');
  {
    const dz = P.join(tmp, 'drop-race');
    git(tmp, ['clone', '-q', remote, dz]);
    git(dz, ['config', 'user.email', 'd2@x']);
    git(dz, ['config', 'user.name', 'd2']);
    fs.writeFileSync(P.join(dz, 'A.txt'), 'a\n');
    fs.writeFileSync(P.join(dz, 'B.txt'), 'b\n');
    git(dz, ['add', '-A']);
    git(dz, ['commit', '-qm', 'two files']);

    fs.writeFileSync(P.join(dz, 'A.txt'), 'precious\n');
    const precious = await gitSvc.stashPush(dz, ['A.txt']);
    fs.writeFileSync(P.join(dz, 'A.txt'), 'junk\n');
    const junk = await gitSvc.stashPush(dz, ['A.txt']);

    // Another program pushes a stash while the drop is being resolved - the CLI, a git
    // hook, Fork. Every index shifts by one, so a drop by position lands on IT.
    setTimeout(() => {
      fs.writeFileSync(P.join(dz, 'B.txt'), 'from the command line\n');
      git(dz, ['stash', 'push', '-m', 'outside entry', '--', 'B.txt']);
    }, 40);
    const dr = await gitSvc.stashDrop(dz, junk.sha);
    await new Promise((r) => setTimeout(r, 250));

    const now = (git(dz, ['stash', 'list', '--format=%H %gs']) || '').split('\n').filter(Boolean);
    const has = (sha) => now.some((l) => l.startsWith(sha));
    check('the entry asked for is the one that goes',
      dr.ok ? !has(junk.sha) : has(junk.sha), JSON.stringify({ drop: dr, left: now.length }));
    check('...the other GitConnector entry is untouched', has(precious.sha), now.join(' | '));
    check('...and an entry pushed by another program survives',
      now.some((l) => /outside entry|restored by GitConnector/.test(l)), now.join(' | '));

    // And the plain case: drop the OLDER of two entries, not whatever is on top.
    const left = await gitSvc.stashList(dz);
    const oldest = left[left.length - 1];
    const r2 = await gitSvc.stashDrop(dz, oldest.sha);
    const after = await gitSvc.stashList(dz);
    check('dropping the oldest entry removes that one',
      r2.ok && !after.some((e) => e.sha === oldest.sha) && after.length === left.length - 1,
      JSON.stringify({ r2, before: left.length, after: after.length }));
  }

  console.log('\n[a file the shared branch moved on without us]');
  {
    const up = P.join(tmp, 'upstream-a');
    const dn = P.join(tmp, 'upstream-b');
    git(tmp, ['clone', '-q', remote, up]);
    git(up, ['config', 'user.email', 'u@x']);
    git(up, ['config', 'user.name', 'Alice']);
    LockService.init(up);
    const SCENE = 'Assets/Scenes/Level.unity';
    fs.mkdirSync(P.join(up, 'Assets', 'Scenes'), { recursive: true });
    fs.writeFileSync(P.join(up, SCENE), 'level v1\n');
    git(up, ['add', '-A']);
    git(up, ['commit', '-qm', 'level']);
    git(up, ['push', '-q', 'origin', 'HEAD:main']);

    git(tmp, ['clone', '-q', remote, dn]);
    git(dn, ['config', 'user.email', 'd@x']);
    git(dn, ['config', 'user.name', 'Bob']);
    LockService.init(dn);

    // Alice changes the scene and pushes. Her claim releases - the work reached everyone.
    fs.writeFileSync(P.join(up, SCENE), 'level v2 - Alice\n');
    git(up, ['add', '-A']);
    git(up, ['commit', '-qm', 'level work']);
    git(up, ['push', '-q', 'origin', 'HEAD:main']);

    // Bob has not pulled. His registry sync fetches the shared branch with it.
    await LockService.sync(dn, 20000);
    const cfgB = require('../../scripts/config').loadConfig(dn);
    const stale = require('../../scripts/locks').upstreamChanged(dn, cfgB);
    check('a file changed on the shared branch reads as behind here',
      stale.has(SCENE), JSON.stringify([...stale]));
    check('...and nothing is holding it - it is not a lock question',
      !((await LockService.lockMap(dn))[SCENE]), JSON.stringify((await LockService.lockMap(dn))[SCENE]));

    const svc = await gitSvc.upstreamStale(dn, { remote: cfgB.remote, integrationBranch: cfgB.integrationBranch });
    check('the desktop reports the same set as the engine',
      svc.includes(SCENE), JSON.stringify(svc));

    // Taking the change clears it.
    git(dn, ['pull', '-q', '--ff-only', 'origin', 'main']);
    check('pulling clears it',
      !require('../../scripts/locks').upstreamChanged(dn, cfgB).has(SCENE));

    // Alice, who pushed it, is never told her own file is behind.
    const cfgA = require('../../scripts/config').loadConfig(up);
    check('the person who pushed it is not told it is behind',
      !require('../../scripts/locks').upstreamChanged(up, cfgA).has(SCENE));
  }

  console.log('\n[a merge refuses to drop what it cannot write]');
  {
    // update-index --index-info IGNORES a path Windows cannot verify (a reserved device
    // name, a trailing dot) and still exits 0 - so a union containing one would silently
    // delete that record from the registry for the whole team. The store must stop loudly
    // instead, exactly as the old per-entry form did.
    const locksMod = require('../../scripts/locks');
    const { GitStore } = require('../../scripts/gitstore');
    const md = P.join(tmp, 'mergedrop');
    git(tmp, ['clone', '-q', remote, md]);
    git(md, ['config', 'user.email', 'md@x']);
    git(md, ['config', 'user.name', 'md']);
    LockService.init(md);
    const cfg = require('../../scripts/config').loadConfig(md);
    const store = locksMod.attachIndex(new GitStore(md, cfg));
    store.ensureBranch();
    store.write([{ path: 'locks/aaaa.json', content: '{"updatedAt":"2026-07-22T10:00:00Z"}\n' }], 'seed');

    // A remote side minted elsewhere, carrying a path only mktree would accept.
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: md, input: '{"x":1}\n', encoding: 'utf8' }).stdout.trim();
    // mktree builds one level at a time, so the locks/ subtree first, then the root.
    const inner = spawnSync('git', ['mktree'], {
      cwd: md, encoding: 'utf8',
      input: `100644 blob ${blob}\tbbbb.json\n100644 blob ${blob}\tcon.json\n`,
    }).stdout.trim();
    const tree = spawnSync('git', ['mktree'], {
      cwd: md, encoding: 'utf8',
      input: `040000 tree ${inner}\tlocks\n`,
    }).stdout.trim();
    const commit = git(md, ['commit-tree', tree, '-m', 'foreign registry']);
    git(md, ['update-ref', 'refs/remotes/origin/claude-connector', commit]);

    let threw = null;
    try { store.reconcile(); } catch (e) { threw = e; }
    check('a union holding an unwritable path stops loudly',
      !!threw && /non-portable|drop/i.test(String(threw && threw.message)), String(threw && threw.message));
    check('...and the local registry did not move',
      (store.read('locks/aaaa.json') || '').includes('updatedAt'),
      'local record must survive an aborted merge');

    // The empty-local fast path used to adopt the remote commit directly, never calling
    // _buildTree and therefore never reaching its path validation.
    git(md, ['update-ref', '-d', 'refs/claude-connector/registry']);
    let fastPathThrew = null;
    try { store.reconcile(); } catch (e) { fastPathThrew = e; }
    check('an unsafe remote tree is rejected even when the local registry is empty',
      !!fastPathThrew && /non-portable registry path/i.test(String(fastPathThrew.message)),
      String(fastPathThrew && fastPathThrew.message));
    check('...and the hostile remote commit was not adopted', !store.localTip(),
      String(store.localTip()));

    const futureBlob = spawnSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: md, input: JSON.stringify({ updatedAt: new Date(Date.now() + 3600e3).toISOString() }),
      encoding: 'utf8',
    }).stdout.trim();
    const futureInner = spawnSync('git', ['mktree'], {
      cwd: md, encoding: 'utf8', input: `100644 blob ${futureBlob}\tfuture.json\n`,
    }).stdout.trim();
    const futureTree = spawnSync('git', ['mktree'], {
      cwd: md, encoding: 'utf8', input: `040000 tree ${futureInner}\tlocks\n`,
    }).stdout.trim();
    const futureCommit = git(md, ['commit-tree', futureTree, '-m', 'future registry']);
    git(md, ['update-ref', 'refs/remotes/origin/claude-connector', futureCommit]);
    let futureThrew = null;
    try { store.reconcile(); } catch (e) { futureThrew = e; }
    check('a one-sided future-dated remote record is rejected before direct adoption',
      !!futureThrew && /future-dated registry record/i.test(String(futureThrew.message)),
      String(futureThrew && futureThrew.message));
    check('...and the future record did not become the local registry', !store.localTip(),
      String(store.localTip()));

    git(md, ['update-ref', '-d', 'refs/remotes/origin/claude-connector']);
    git(md, ['update-ref', '-d', 'refs/claude-connector/registry']);

    let unicodeThrew = null;
    try { store.write([{ path: 'locks/é.json', content: '{}\n' }], 'unsafe unicode path'); }
    catch (err) { unicodeThrew = err; }
    check('registry writes reject non-ASCII paths before Git can reinterpret bytes',
      !!unicodeThrew && /unsafe registry path/i.test(String(unicodeThrew.message)),
      String(unicodeThrew && unicodeThrew.message));

    // mtime+size is only a hint. Restore the exact loose-ref timestamp after another
    // process moves it and prove the short TTL still forces an actual SHA read.
    const cacheA = locksMod.attachIndex(new GitStore(md, cfg));
    cacheA.ensureBranch({ allowFetch: false });
    cacheA.write([{ path: 'locks/cache.json', content: '{"value":"old"}\n' }], 'cache old');
    check('snapshot cache is warmed with the old value', /old/.test(cacheA.read('locks/cache.json') || ''));
    const oldStamp = cacheA._refStamp();
    const cacheB = locksMod.attachIndex(new GitStore(md, cfg));
    cacheB.ensureBranch({ allowFetch: false });
    cacheB.write([{ path: 'locks/cache.json', content: '{"value":"new"}\n' }], 'cache new');
    // Deterministically model a coarse/restored filesystem timestamp. Real utimes() cannot
    // round-trip sub-millisecond precision on every CI filesystem, which made the probe
    // test the filesystem rather than this cache invariant.
    cacheA._refStamp = () => oldStamp;
    await new Promise((resolve) => setTimeout(resolve, 350));
    check('same-stamp external ref replacement is visible after the bounded TTL',
      /new/.test(cacheA.read('locks/cache.json') || ''));
  }

  console.log('\n[a claim that stopped diverging can still age out]');
  {
    // The 72h expiry is the valve for a claim nobody will ever release by hand. It only
    // works if the heartbeat is withheld from a claim whose file already matches the
    // shared branch - otherwise updatedAt is pushed forward every few minutes forever.
    const locksMod = require('../../scripts/locks');
    const { GitStore } = require('../../scripts/gitstore');
    const hb = P.join(tmp, 'heartbeat');
    git(tmp, ['clone', '-q', remote, hb]);
    git(hb, ['config', 'user.email', 'hb@x']);
    git(hb, ['config', 'user.name', 'hb']);
    LockService.init(hb);
    enableAutoClaim(hb);
    LockService.setIntegrationBranch(hb, 'main');
    write(P.join(hb, 'Assets', 'Away.asset'), 'v1\n');
    git(hb, ['add', '-A']); git(hb, ['commit', '-qm', 'add away']); git(hb, ['push', '-q', 'origin', 'main']);
    git(hb, ['fetch', '-q', 'origin']);

    write(P.join(hb, 'Assets', 'Away.asset'), 'v2 unshared\n');
    LockService.autoClaimChanges(hb, ['Assets/Away.asset']);
    // Commit on a side branch and step off it: the work is real and unshared, so the claim
    // is rightly held, but the working tree matches the shared branch again.
    git(hb, ['checkout', '-q', '-b', 'side']);
    git(hb, ['add', '-A']); git(hb, ['commit', '-qm', 'work']);
    git(hb, ['checkout', '-q', 'main']);
    LockService.sync(hb);

    const hbCfg = require('../../scripts/config').loadConfig(hb);
    const hbStore = locksMod.attachIndex(new GitStore(hb, hbCfg));
    hbStore.ensureBranch();
    const sp = locksMod.lockStorePath('Assets/Away.asset');
    const readAt = () => JSON.parse(hbStore.read(sp)).updatedAt;
    check('the claim is held after stepping off the branch',
      LockService.summary(hb).mine.some((m) => m.path === 'Assets/Away.asset'));

    // The backdate has to reach the server too. The registry union-merges
    // newest-updatedAt-wins, and the copy already pushed is the un-backdated one - without
    // this the next reconcile just restores it and the check measures nothing.
    const backdate = (when) => {
      const r = JSON.parse(hbStore.read(sp));
      r.updatedAt = when;
      hbStore.write([{ path: sp, content: JSON.stringify(r, null, 2) + '\n' }], 'test: backdate');
      hbStore.push(0);
    };
    const backdated = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    backdate(backdated);
    LockService.sync(hb);
    check('a non-diverging claim is NOT heartbeated', readAt() === backdated, readAt());

    // ...and the heartbeat still works where it is meant to: bring the divergence back.
    write(P.join(hb, 'Assets', 'Away.asset'), 'v3 diverging again\n');
    LockService.sync(hb);
    backdate(backdated);
    LockService.sync(hb);
    check('...but a diverging one still is', readAt() !== backdated, readAt());
  }

  // ── Claude spend, read from Claude Code's own transcripts ───────────────────────────────
  // Two things can quietly go wrong here: counting cache re-reads as new spend (they are ~40x
  // larger and would swamp the figure), and re-reading a 100 MB transcript on every refresh
  // instead of only what was appended since.
});
