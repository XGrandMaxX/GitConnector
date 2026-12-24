'use strict';

// Batches, partial failures and conflicts must never lose or release unfinished work.
const {
  fs, gitSvc, LockService, eng, check, git, write, enableAutoClaim, path: P, run,
} = require('./services-fixture');

run(async ({ tmp, remote }) => {
  // ------------------------------------------------------------------------
  // 0.13.2 shipped three ways for a BATCH to speak for files it knows nothing about.
  // Each one released claims on work that existed only on one machine.
  // ------------------------------------------------------------------------
  console.log('\n[one bad path cannot speak for the others]');
  {
    const util = require('../../scripts/util');
    const locksMod = require('../../scripts/locks');
    const bp = P.join(tmp, 'badpath');
    git(tmp, ['clone', '-q', remote, bp]);
    git(bp, ['config', 'user.email', 'bp@x']);
    git(bp, ['config', 'user.name', 'bp']);
    LockService.init(bp);
    enableAutoClaim(bp);
    LockService.setIntegrationBranch(bp, 'main');

    write(P.join(bp, 'Assets', 'Real.asset'), 'committed\n');
    git(bp, ['add', '-A']); git(bp, ['commit', '-qm', 'add real']); git(bp, ['push', '-q', 'origin', 'main']);
    git(bp, ['fetch', '-q', 'origin']);

    // What `git status --untracked-files=all` reports for an embedded repo: one entry,
    // and it is a DIRECTORY. hash-object cannot hash it and abandons the rest of the run.
    fs.mkdirSync(P.join(bp, 'Nested'), { recursive: true });
    write(P.join(bp, 'Nested', 'inner.txt'), 'x\n');
    git(P.join(bp, 'Nested'), ['init', '-q']);
    write(P.join(bp, 'Assets', 'Real.asset'), 'edited, never pushed\n');
    write(P.join(bp, 'Assets', 'Brand.asset'), 'brand new, never committed\n');

    const batch = util.workingBlobHashBatch(bp, ['Assets/Real.asset', 'Nested', 'Assets/Brand.asset']);
    check('a directory in the batch hashes as null',
      batch.get('Nested') === null, String(batch.get('Nested')));
    check('...and the file BEFORE it still hashes',
      batch.get('Assets/Real.asset') === util.workingBlobHash(bp, 'Assets/Real.asset'),
      String(batch.get('Assets/Real.asset')));
    // This is the one that was broken: git abandons everything after the bad path.
    check('...and the file AFTER it still hashes',
      batch.get('Assets/Brand.asset') === util.workingBlobHash(bp, 'Assets/Brand.asset'),
      String(batch.get('Assets/Brand.asset')));

    // End to end: the claims must survive a gc pass that saw the bad path.
    const changed = ['Assets/Real.asset', 'Nested', 'Assets/Brand.asset'];
    LockService.autoClaimChanges(bp, changed);
    const bpHeld = () => LockService.summary(bp).mine.map((m) => m.path);
    check('unshared work is claimed despite the bad path',
      bpHeld().includes('Assets/Real.asset') && bpHeld().includes('Assets/Brand.asset'),
      JSON.stringify(bpHeld()));
    const bpMine = LockService.summary(bp).mine.filter((m) => m.path === 'Assets/Real.asset')[0];
    check('...and the claim records the bytes it is anchored to',
      !!(bpMine && bpMine.divergedBlob), JSON.stringify(bpMine && bpMine.divergedBlob));
    LockService.sync(bp);
    check('...and a gc pass does not release them',
      bpHeld().includes('Assets/Real.asset') && bpHeld().includes('Assets/Brand.asset'),
      JSON.stringify(bpHeld()));

    // A batched diff that ERRORS must read as "differs" (claim held), never as
    // "nothing changed" - the per-path predicate it replaced failed that way too.
    //
    // The failure is injected rather than provoked, and deliberately so: the natural way
    // to break the diff is to point at a missing baseline, but then the path is not on
    // the baseline either, divergesFromShared answers from THAT branch and never reaches
    // the fallback - so the test would pass without touching what it claims to guard.
    // Here the baseline is real and only the batched diff is broken.
    const bpCfg = require('../../scripts/config').loadConfig(bp);
    const goodPre = locksMod.gcPrecomp(bp, bpCfg, ['Assets/Real.asset']);
    check('the file IS on the shared branch, so the fallback is the only way out',
      goodPre.blobAt(goodPre.baselineRev, 'Assets/Real.asset') !== null);
    const brokenPre = {
      intRef: goodPre.intRef, intExists: goodPre.intExists, baselineRev: goodPre.baselineRev,
      working: goodPre.working, remoteRefs: goodPre.remoteRefs, blobAt: goodPre.blobAt,
      localRefs: goodPre.localRefs, branch: goodPre.branch,
      diff: { ok: false, set: new Set() },
    };
    check('trusting the errored set would call it unchanged',
      brokenPre.diff.set.has('Assets/Real.asset') === false);
    check('...but the claim is held, not released',
      locksMod.divergesFromShared(bp, bpCfg, 'Assets/Real.asset', brokenPre) === true);
    // And the healthy batch must still agree with the per-path answer.
    check('a working batch says the same as asking file by file',
      locksMod.divergesFromShared(bp, bpCfg, 'Assets/Real.asset', goodPre) ===
      locksMod.divergesFromShared(bp, bpCfg, 'Assets/Real.asset'));
  }

  console.log('\n[sync hot path stays proportional to real work]');
  {
    // Most sync passes have no active claims. The old GC still asked for integration tip,
    // HEAD, every remote ref, current branch, and integration-ref existence: five needless
    // git processes on Windows before it concluded that there was nothing to inspect.
    const connector = eng.connector;
    const locksMod = eng.locks;
    const util = eng.util;
    const original = {
      gitOut: util.gitOut,
      workingBlobHashBatch: util.workingBlobHashBatch,
      currentBranch: util.currentBranch,
      refExists: util.refExists,
      blobAtRev: util.blobAtRev,
      gcPrecomp: locksMod.gcPrecomp,
    };
    const probes = [];
    const note = (name, value) => (...args) => { probes.push({ name, args }); return value; };
    const emptyStore = {
      listPrefix: () => [],
      read: () => null,
      write: () => { throw new Error('idle gc must not write'); },
    };
    try {
      util.gitOut = note('gitOut', 'tip');
      util.workingBlobHashBatch = note('workingBlobHashBatch', new Map());
      util.currentBranch = note('currentBranch', 'main');
      util.refExists = note('refExists', true);
      util.blobAtRev = note('blobAtRev', null);
      locksMod.gcPrecomp = note('gcPrecomp', null);
      const idle = connector.runGc('unused', {
        owner: 'me', remote: 'origin', integrationBranch: 'main', syncBranch: 'claude-connector',
      }, emptyStore);
      check('idle GC launches zero repository probes', probes.length === 0,
        JSON.stringify(probes.map((p) => p.name)));
      check('...and still reports no releases', idle.freed.length === 0 && idle.granted.length === 0,
        JSON.stringify(idle));
    } finally {
      Object.assign(util, {
        gitOut: original.gitOut,
        workingBlobHashBatch: original.workingBlobHashBatch,
        currentBranch: original.currentBranch,
        refExists: original.refExists,
        blobAtRev: original.blobAtRev,
      });
      locksMod.gcPrecomp = original.gcPrecomp;
    }

    // A teammate may have hundreds of claims after a large Unity edit. Whether their work
    // reached main is one tree query, not one `rev-parse ref:path` process per record.
    const N = 80;
    const raw = new Map();
    for (let i = 0; i < N; i++) {
      raw.set('locks/' + i + '.json', JSON.stringify({
        path: 'Assets/F' + i + '.asset', owner: 'them', mode: 'file', status: 'active',
        divergedBlob: 'blob-' + i, updatedAt: new Date().toISOString(),
      }));
    }
    const writes = [];
    const foreignStore = {
      listPrefix: (prefix) => [...raw.keys()].filter((p) => p.startsWith(prefix)),
      read: (p) => raw.get(p) || null,
      write: (changes) => writes.push(changes),
    };
    let tipReads = 0, batches = 0, blobLookups = 0;
    try {
      util.gitOut = () => { tipReads++; return 'integration-tip'; };
      util.workingBlobHashBatch = note('unexpected-working-hash', new Map());
      util.currentBranch = note('unexpected-current-branch', 'main');
      util.refExists = note('unexpected-ref-exists', true);
      util.blobAtRev = note('unexpected-single-blob', null);
      locksMod.gcPrecomp = (_root, cfg, paths, opts) => {
        batches++;
        check('foreign cleanup prepares every path in one batch',
          paths.length === N && new Set(paths).size === N && opts.working.size === 0,
          JSON.stringify({ paths: paths.length, unique: new Set(paths).size, working: opts.working.size }));
        return {
          blobAt: (_ref, rel) => { blobLookups++; return 'blob-' + /F(\d+)/.exec(rel)[1]; },
        };
      };
      const swept = connector.runGc('unused', {
        owner: 'me', remote: 'origin', integrationBranch: 'main', syncBranch: 'claude-connector',
      }, foreignStore);
      check('80 foreign claims use one tip read and one batched tree reader',
        tipReads === 1 && batches === 1 && blobLookups === N,
        JSON.stringify({ tipReads, batches, blobLookups }));
      check('...and all demonstrably published claims still release',
        swept.freed.length === N && writes.length === 1 && writes[0].length === N,
        JSON.stringify({ freed: swept.freed.length, writes: writes.map((x) => x.length) }));
      check('...without falling back to per-file git probes',
        !probes.some((p) => p.name.startsWith('unexpected')),
        JSON.stringify(probes.map((p) => p.name)));
    } finally {
      Object.assign(util, {
        gitOut: original.gitOut,
        workingBlobHashBatch: original.workingBlobHashBatch,
        currentBranch: original.currentBranch,
        refExists: original.refExists,
        blobAtRev: original.blobAtRev,
      });
      locksMod.gcPrecomp = original.gcPrecomp;
    }

    // Mixed work is the dangerous shape for batching: our claims inspect several refs, while
    // foreign claims need only the integration tree. Their path sets must stay separate or
    // every local/remote/stash ref hashes every teammate file too.
    {
      const mixedRaw = new Map(raw);
      mixedRaw.set('locks/mine.json', JSON.stringify({
        path: 'Assets/Mine.asset', owner: 'me', mode: 'file', status: 'active',
        updatedAt: new Date().toISOString(), unmergedOn: '',
      }));
      const mixedWrites = [];
      const mixedStore = {
        listPrefix: (prefix) => [...mixedRaw.keys()].filter((p) => p.startsWith(prefix)),
        read: (p) => mixedRaw.get(p) || null,
        write: (changes) => mixedWrites.push(changes),
      };
      const precompPaths = [];
      try {
        util.gitOut = (args) => {
          if (args[0] === 'for-each-ref') return 'origin/main remote-tip';
          if (args.includes('HEAD')) return 'head-tip';
          return 'integration-tip';
        };
        util.workingBlobHashBatch = (_root, paths) => new Map(paths.map((p) => [p, null]));
        locksMod.gcPrecomp = (_root, _cfg, paths) => {
          precompPaths.push(paths.slice());
          return {
            working: new Map(paths.map(p => [p, null])),
            blobAt: (_ref, rel) => rel === 'Assets/Mine.asset'
              ? null : 'blob-' + /F(\d+)/.exec(rel)[1],
          };
        };
        connector.runGc('unused', {
          owner: 'me', remote: 'origin', integrationBranch: 'main', syncBranch: 'claude-connector',
        }, mixedStore);
        check('mixed GC keeps own and foreign batched paths separate',
          precompPaths.length === 2 &&
          precompPaths[0].length === 1 && precompPaths[0][0] === 'Assets/Mine.asset' &&
          precompPaths[1].length === N && !precompPaths[1].includes('Assets/Mine.asset'),
          JSON.stringify(precompPaths.map((p) => p.length)));
      } finally {
        Object.assign(util, {
          gitOut: original.gitOut,
          workingBlobHashBatch: original.workingBlobHashBatch,
          currentBranch: original.currentBranch,
          refExists: original.refExists,
          blobAtRev: original.blobAtRev,
        });
        locksMod.gcPrecomp = original.gcPrecomp;
      }
    }

    // Deterministic ref race: a newer claim lands after GC captured X but before its first
    // update-ref. The retry must preserve Y and apply only the unrelated change.
    {
      const guardRepo = P.join(tmp, 'guarded-write');
      fs.mkdirSync(guardRepo, { recursive: true });
      git(guardRepo, ['init', '-q', '-b', 'main', '.']);
      const GuardStore = eng.gitstore.GitStore;
      const guardCfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' };
      const first = new GuardStore(guardRepo, guardCfg);
      first.ensureBranch({ allowFetch: false });
      const lockPath = 'locks/race.json';
      const record = (blob, status = 'active') => JSON.stringify({
        path: 'Assets/Race.asset', owner: 'them', mode: 'file', status,
        divergedBlob: blob, updatedAt: new Date().toISOString(),
      }, null, 2) + '\n';
      first.write([{ path: lockPath, content: record('X') }], 'test: seed X');
      const captured = first.readVersioned(lockPath);
      const second = new GuardStore(guardRepo, guardCfg);
      const realCas = first._casLocal.bind(first);
      let injected = false, casCalls = 0;
      first._casLocal = (commit, expected) => {
        casCalls++;
        if (!injected) {
          injected = true;
          second.write([{ path: lockPath, content: record('Y') }], 'test: concurrent Y');
        }
        return realCas(commit, expected);
      };
      const guardedResult = first.write([
        { path: lockPath, content: record('X', 'released'), expectedOid: captured.oid },
        { path: 'settings/independent.json', content: '{"ok":true}\n' },
      ], 'test: stale guarded release', { details: true });
      const survived = JSON.parse(first.read(lockPath));
      check('record guard preserves a newer claim across a ref CAS retry',
        casCalls >= 2 && survived.status === 'active' && survived.divergedBlob === 'Y' &&
        guardedResult.skipped.includes(lockPath) &&
        guardedResult.applied.includes('settings/independent.json'),
        JSON.stringify({ casCalls, survived, guardedResult }));
      const current = first.readVersioned(lockPath);
      const control = first.write([
        { path: lockPath, content: record('Y', 'released'), expectedOid: current.oid },
      ], 'test: current guarded release', { details: true });
      check('record guard still applies when the captured version is current',
        JSON.parse(first.read(lockPath)).status === 'released' && control.applied.includes(lockPath),
        JSON.stringify(control));

      const presencePath = 'presence/race-owner.json';
      const presence = (at) => JSON.stringify({
        owner: 'them', active: true, at, verifiedAt: at, updatedAt: at,
      }, null, 2) + '\n';
      const oldPresence = new Date(Date.now() - 73 * 3600e3).toISOString();
      first._casLocal = realCas;
      first.write([
        { path: lockPath, content: record('Z') },
        { path: presencePath, content: presence(oldPresence) },
      ], 'test: seed owner group');
      const groupLock = first.readVersioned(lockPath);
      const groupPresence = first.readVersioned(presencePath);
      let groupInjected = false;
      first._casLocal = (commit, expected) => {
        if (!groupInjected) {
          groupInjected = true;
          second.write([{ path: presencePath, content: presence(new Date().toISOString()) }],
            'test: owner regains access');
        }
        return realCas(commit, expected);
      };
      const groupResult = first.write([{
        path: lockPath,
        content: record('Z', 'released'),
        expectedOid: groupLock.oid,
        expectedOids: [{ path: presencePath, oid: groupPresence.oid }],
      }], 'test: stale owner retirement', { details: true });
      check('an access renewal cancels the whole stale owner retirement',
        groupInjected && JSON.parse(first.read(lockPath)).status === 'active' &&
        groupResult.skipped.includes(lockPath),
        JSON.stringify({ groupInjected, groupResult, lock: first.read(lockPath) }));

      // A path/OID list guards only records visible in the stale snapshot. Prove the
      // stronger owner-set guard catches an entirely NEW lock path created during CAS and
      // cancels every tombstone in that owner's retirement group.
      first._casLocal = realCas;
      const retiringOwner = 'retiring-them';
      const retirementPresencePath = eng.presence.presenceStorePath(retiringOwner);
      const retirementOldRel = 'Assets/RetirementRace.asset';
      const retirementOldPath = locksMod.lockStorePath(retirementOldRel);
      const ownerLock = (rel, blob) => {
        const at = new Date().toISOString();
        return JSON.stringify({
          path: rel, owner: retiringOwner, mode: 'file', status: 'active',
          divergedBlob: blob, createdAt: at, updatedAt: at,
        }, null, 2) + '\n';
      };
      const retirementAt = new Date().toISOString();
      first.write([
        { path: retirementOldPath, content: ownerLock(retirementOldRel, 'OLD') },
        { path: retirementPresencePath, content: JSON.stringify({
          owner: retiringOwner, active: true, at: retirementAt,
          verifiedAt: retirementAt, updatedAt: retirementAt,
        }, null, 2) + '\n' },
      ], 'test: seed valid retirement owner');
      const newLockRel = 'Assets/NewRace.asset';
      const newLockPath = locksMod.lockStorePath(newLockRel);
      let newLockInjected = false;
      first._casLocal = (commit, expected) => {
        if (!newLockInjected) {
          newLockInjected = true;
          second.write([{
            path: newLockPath,
            content: ownerLock(newLockRel, 'NEW'),
          }], 'test: owner creates a new lock path');
        }
        return realCas(commit, expected);
      };
      const setGuardResult = LockService._retireOwners(first, {
        owner: 'me', ttlHours: 72, queueTtlHours: 24,
      }, [retiringOwner], 'test-stale-owner');
      const oldAfterSetRace = JSON.parse(first.read(retirementOldPath));
      const newAfterSetRace = JSON.parse(first.read(newLockPath));
      const presenceAfterSetRace = JSON.parse(first.read(retirementPresencePath));
      check('a brand-new owner lock cancels the whole stale retirement',
        newLockInjected && oldAfterSetRace.status === 'active' &&
        newAfterSetRace.status === 'active' && presenceAfterSetRace.active === true &&
        setGuardResult.owners.length === 0 && setGuardResult.released.length === 0,
        JSON.stringify({ setGuardResult, oldAfterSetRace, newAfterSetRace, presenceAfterSetRace }));
      first._casLocal = realCas;

      // Earlier window: the ref moves immediately AFTER the decision tip is pinned but
      // BEFORE retirement reads records or captures the owner set. Even if those later
      // reads see the new state, the stale decision itself must not be allowed to retire it.
      const realCaptureTip = first.captureSnapshotTip.bind(first);
      const preReadLockRel = 'Assets/PreReadRace.asset';
      const preReadLockPath = locksMod.lockStorePath(preReadLockRel);
      let preReadInjected = false;
      first.captureSnapshotTip = () => {
        const capturedTip = realCaptureTip();
        if (!preReadInjected) {
          preReadInjected = true;
          second.write([{
            path: preReadLockPath,
            content: ownerLock(preReadLockRel, 'PRE-READ'),
          }], 'test: ref moves after retirement decision tip');
        }
        return capturedTip;
      };
      const preReadResult = LockService._retireOwners(first, {
        owner: 'me', ttlHours: 72, queueTtlHours: 24,
      }, [retiringOwner], 'test-stale-owner');
      first.captureSnapshotTip = realCaptureTip;
      check('a ref move between decision-tip capture and record reads cancels retirement',
        preReadInjected && JSON.parse(first.read(retirementOldPath)).status === 'active' &&
        JSON.parse(first.read(newLockPath)).status === 'active' &&
        JSON.parse(first.read(preReadLockPath)).status === 'active' &&
        JSON.parse(first.read(retirementPresencePath)).active === true &&
        preReadResult.owners.length === 0 && preReadResult.released.length === 0,
        JSON.stringify({ preReadInjected, preReadResult }));
    }

    const { GitStore, fetchAccessDenied, fetchMissingRemoteRef } = require('../../scripts/gitstore');
    const networkStore = new GitStore('unused', {
      remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main',
    });
    networkStore.hasRemote = () => true;
    let fetches = 0;
    networkStore._runFetch = () => { throw new Error('a refused question must not be followed by a download'); };
    networkStore._runRemoteProbe = () => {
      fetches++;
      return { ok: false, stderr: 'remote: HTTP Basic: Access denied\nfatal: Authentication failed' };
    };
    check('access failure is one fetch, not three sequential retries',
      networkStore.fetch(20000) === false && fetches === 1,
      JSON.stringify({ fetches, result: networkStore.lastFetchResult }));
    check('...and the failure is preserved for the access-loss UI',
      networkStore.lastFetchResult.accessDenied === true &&
      networkStore.lastFetchResult.reason === 'authentication-required' &&
      networkStore.lastFetchResult.authenticationRequired === true &&
      fetchAccessDenied(networkStore.lastFetchResult.detail) &&
      fetchAccessDenied('remote: The project you were looking for could not be found or you do not have permission') &&
      !fetchAccessDenied("fatal: cannot lock ref 'refs/remotes/origin/main': Permission denied") &&
      !fetchAccessDenied('ssh: Could not resolve hostname git.example: Temporary failure in name resolution\n' +
        'fatal: Could not read from remote repository.\nPlease make sure you have the correct access rights') &&
      fetchAccessDenied('ssh: Could not resolve hostname old.example: Name or service not known\n' +
        'remote: HTTP Basic: Access denied\nfatal: Authentication failed') &&
      fetchAccessDenied('fatal: unable to access https://git.example/repo: The requested URL returned error: 403') &&
      !fetchAccessDenied('ssh: connect to host git.example port 403: Connection timed out') &&
      !fetchAccessDenied('fatal: Could not read from remote repository.\n' +
        'Please make sure you have the correct access rights and the repository exists.') &&
      !fetchMissingRemoteRef(networkStore.lastFetchResult.detail),
      JSON.stringify(networkStore.lastFetchResult));
    fetches = 0;
    networkStore._runRemoteProbe = () => {
      fetches++;
      return { ok: false, stderr: 'fatal: The requested URL returned error: 403' };
    };
    check('fetch separates a real 403 from missing credentials and does not retry it',
      networkStore.fetch(20000) === false && fetches === 1 &&
      networkStore.lastFetchResult.reason === 'access-denied' &&
      networkStore.lastFetchResult.accessDenied === true &&
      networkStore.lastFetchResult.authenticationRequired === false);

    const advertise = names => ({ ok: true, stderr: '', stdout: names.map(name => 'c'.repeat(40) + '\t' + name).join('\n') });
    networkStore._runRemoteProbe = names => advertise(names.filter(name => name.endsWith('/main')));
    const fallback = [{ ok: true, stderr: '' }];
    fetches = 0;
    networkStore._runFetch = () => { fetches++; return fallback.shift(); };
    check('a genuinely missing registry branch still fetches the integration branch',
      networkStore.fetch(20000) === true && fetches === 1 &&
      networkStore.lastFetchResult.accessProven === true &&
      networkStore.lastFetchResult.registryFetched === false &&
      networkStore.lastFetchResult.integrationFetched === true,
      JSON.stringify({ fetches, left: fallback.length, result: networkStore.lastFetchResult }));

    const lockedFallback = [
      { ok: false, stderr: "fatal: cannot lock ref 'refs/remotes/origin/claude-connector'" },
      { ok: false, stderr: "fatal: cannot lock ref 'refs/remotes/origin/claude-connector'" },
      { ok: true, stderr: '' },
    ];
    networkStore._runRemoteProbe = advertise;
    networkStore._trackingTip = () => false; // both branches moved
    networkStore._objects = () => ({ environment: () => ({}) }); // there is no repository behind this store
    fetches = 0;
    networkStore._runFetch = () => { fetches++; return lockedFallback.shift(); };
    check('a persistently locked registry ref still refreshes the integration ref',
      networkStore.fetch(20000) === true && fetches === 3 &&
      networkStore.lastFetchResult.accessProven === true &&
      networkStore.lastFetchResult.registryFetched === false &&
      networkStore.lastFetchResult.integrationFetched === true,
      JSON.stringify({ fetches, left: lockedFallback.length, result: networkStore.lastFetchResult }));

    let localReads = 0, remoteReads = 0, remoteChecks = 0;
    networkStore.localTip = () => { localReads++; return 'same-tip'; };
    networkStore.remoteTip = () => { remoteReads++; return 'same-tip'; };
    networkStore.hasRemote = () => { remoteChecks++; return true; };
    const upToDate = networkStore.push(20000, { hasRemote: true });
    check('up-to-date push reads each tip once and reuses the remote verdict',
      upToDate.skipped === true && localReads === 1 && remoteReads === 1 && remoteChecks === 0,
      JSON.stringify({ upToDate, localReads, remoteReads, remoteChecks }));
  }

  console.log('\n[the verdict cache settles]');
  {
    const st = P.join(tmp, 'settle');
    git(tmp, ['clone', '-q', remote, st]);
    git(st, ['config', 'user.email', 'st@x']);
    git(st, ['config', 'user.name', 'st']);
    LockService.init(st);
    enableAutoClaim(st);
    LockService.setIntegrationBranch(st, 'main');
    write(P.join(st, 'Assets', 'Held.asset'), 'v1\n');
    git(st, ['add', '-A']); git(st, ['commit', '-qm', 'add held']); git(st, ['push', '-q', 'origin', 'main']);
    git(st, ['fetch', '-q', 'origin']);
    write(P.join(st, 'Assets', 'Held.asset'), 'v2 unshared\n');
    LockService.autoClaimChanges(st, ['Assets/Held.asset']);
    LockService.sync(st);
    LockService.sync(st);
    // The registry lives under refs/remotes/<remote>/<syncBranch>. If that ref keys the
    // verdict cache, publishing a stamp invalidates it, and every tick rewrites and
    // re-pushes every record forever. Nothing changed here, so nothing may be written.
    const tipOf = () => git(st, ['rev-parse', 'refs/claude-connector/registry']);
    const before = tipOf();
    LockService.sync(st);
    check('an idle sync writes nothing to the registry', tipOf() === before,
      `${before.slice(0, 8)} -> ${tipOf().slice(0, 8)}`);
    LockService.sync(st);
    check('...and still nothing on the next one', tipOf() === before,
      `${before.slice(0, 8)} -> ${tipOf().slice(0, 8)}`);
    check('...while the claim is still held',
      LockService.summary(st).mine.some((m) => m.path === 'Assets/Held.asset'),
      JSON.stringify(LockService.summary(st).mine.map((m) => m.path)));
    // A quiet registry alone does not prove the cache settled - a cache that was never
    // written would also leave the tip alone, while re-deciding everything each tick. And
    // the notes stay on this computer: inside the shared record, every commit by anybody
    // rewrote and re-sent every claim of the whole team.
    {
      const locksMod = require('../../scripts/locks');
      const stCfg = require('../../scripts/config').loadConfig(st);
      const stStore = locksMod.attachIndex(new (require('../../scripts/gitstore').GitStore)(st, stCfg));
      stStore.ensureBranch();
      const rec = JSON.parse(stStore.read(locksMod.lockStorePath('Assets/Held.asset')) || '{}');
      const note = JSON.parse(fs.readFileSync(P.join(st, '.claude-connector', 'claim-verdicts.json'), 'utf8'))[locksMod.lockStorePath('Assets/Held.asset')];
      check('the verdict is remembered locally and never enters the shared record',
        note && note.diverging === true && !!note.remotes && rec.unmergedOn !== undefined &&
        !Object.keys(rec).some(key => key.startsWith('checked')), JSON.stringify({ note, keys: Object.keys(rec) }));
      write(P.join(st, 'Assets', 'Other.asset'), 'x\n');
      git(st, ['add', 'Assets/Other.asset']); git(st, ['commit', '-qm', 'unrelated']);
      LockService.sync(st);
      check('a commit elsewhere does not rewrite the claims', tipOf() === before, tipOf().slice(0, 8));
    }
  }

  console.log('\n[the whole file, with limits]');
  {
    const ff = P.join(tmp, 'fullfile');
    git(tmp, ['clone', '-q', remote, ff]);
    git(ff, ['config', 'user.email', 'ff@x']);
    git(ff, ['config', 'user.name', 'ff']);

    const mk = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    write(P.join(ff, 'Small.cs'), mk(1500));
    write(P.join(ff, 'Huge.cs'), mk(3500));
    git(ff, ['add', '-A']); git(ff, ['commit', '-qm', 'base']);

    // One line changed in each; the full view must carry the WHOLE file around it.
    write(P.join(ff, 'Small.cs'), mk(1500).replace('line 700', 'line 700 CHANGED'));
    write(P.join(ff, 'Huge.cs'), mk(3500).replace('line 700', 'line 700 CHANGED'));

    const small = await gitSvc.fullFile(ff, 'Small.cs');
    check('a 1500-line file is served in full',
      !small.refused && small.lines > 1400 && small.text.includes(' line 1') && small.text.includes(' line 1500'),
      JSON.stringify({ refused: small.refused, lines: small.lines }));
    check('...with the change still marked',
      small.text.includes('+line 700 CHANGED') && small.text.includes('-line 700'),
      small.text.slice(0, 120));

    const huge = await gitSvc.fullFile(ff, 'Huge.cs');
    check('a 3500-line file is refused, with its length',
      huge.refused === true && huge.lines > 3400 && !huge.text,
      JSON.stringify({ refused: huge.refused, lines: huge.lines }));

    // The staged side reads the index, not the working tree.
    git(ff, ['add', 'Small.cs']);
    write(P.join(ff, 'Small.cs'), mk(1500).replace('line 700', 'line 700 EDITED AGAIN'));
    const stagedView = await gitSvc.fullFile(ff, 'Small.cs', { staged: true });
    check('the staged view shows the staged change, not the newer edit',
      stagedView.text.includes('+line 700 CHANGED') && !stagedView.text.includes('EDITED AGAIN'),
      JSON.stringify({ lines: stagedView.lines }));

    const clean = await gitSvc.fullFile(ff, 'Huge.cs', { staged: true });
    check('a file with no changes on that side answers empty, not refused',
      !clean.refused && clean.lines === 0 && clean.text === '',
      JSON.stringify(clean));
  }

  console.log('\n[renaming a local branch]');
  {
    const rb = P.join(tmp, 'renamebranch');
    git(tmp, ['clone', '-q', remote, rb]);
    git(rb, ['config', 'user.email', 'rb@x']);
    git(rb, ['config', 'user.name', 'rb']);
    write(P.join(rb, 'a.txt'), 'a\n');
    git(rb, ['add', '-A']); git(rb, ['commit', '-qm', 'base']);
    await gitSvc.createBranch(rb, 'old-name', { checkout: false });
    const names = async () => (await gitSvc.branches(rb)).local.map((b) => b.name);

    let r = await gitSvc.renameBranch(rb, 'old-name', 'new-name');
    check('a branch you are not on is renamed', r.ok === true, r.stderr);
    let ns = await names();
    check('...the old name is gone and the new one is there',
      !ns.includes('old-name') && ns.includes('new-name'), JSON.stringify(ns));

    // Renaming the branch you are standing on: git moves HEAD with it.
    const cur = (await gitSvc.branchInfo(rb)).branch;
    r = await gitSvc.renameBranch(rb, cur, 'trunk');
    check('the current branch can be renamed', r.ok === true, r.stderr);
    check('...and HEAD follows it', (await gitSvc.branchInfo(rb)).branch === 'trunk',
      (await gitSvc.branchInfo(rb)).branch);

    // A collision must be reported, never resolved by overwriting the other branch:
    // -M would silently take its commits with it.
    await gitSvc.createBranch(rb, 'keeper', { checkout: false });
    r = await gitSvc.renameBranch(rb, 'new-name', 'keeper');
    check('renaming onto an existing branch is refused', r.ok === false, JSON.stringify(r));
    ns = await names();
    check('...and both branches survive',
      ns.includes('new-name') && ns.includes('keeper'), JSON.stringify(ns));

    // Local only: the remote must not have moved.
    const remoteBranches = (await gitSvc.branches(rb)).remote.map((b) => b.name);
    check('the remote is untouched by a local rename',
      remoteBranches.some((b) => b.endsWith('/main')), JSON.stringify(remoteBranches));
  }

  console.log('\n[a rename is two index entries, not one]');
  {
    const rn = P.join(tmp, 'renames');
    git(tmp, ['clone', '-q', remote, rn]);
    git(rn, ['config', 'user.email', 'rn@x']);
    git(rn, ['config', 'user.name', 'rn']);
    // Big enough that git's similarity detection reports a rename rather than add+delete.
    write(P.join(rn, 'Stonewall 3.mat'), 'shader\n'.repeat(80));
    write(P.join(rn, 'Stonewall 3.mat.meta'), 'guid: 1234\n'.repeat(40));
    write(P.join(rn, 'Keep.mat'), 'keep\n');
    git(rn, ['add', '-A']); git(rn, ['commit', '-qm', 'base']);

    // What Unity does when an asset is renamed: the file and its .meta move together.
    fs.renameSync(P.join(rn, 'Stonewall 3.mat'), P.join(rn, 'Stonewall 1.mat'));
    fs.renameSync(P.join(rn, 'Stonewall 3.mat.meta'), P.join(rn, 'Stonewall 1.mat.meta'));
    write(P.join(rn, 'Keep.mat'), 'keep, edited\n');
    git(rn, ['add', '-A']);

    const st1 = await gitSvc.status(rn);
    const ren = st1.staged.filter((f) => f.code === 'R');
    check('a staged rename is reported once', ren.length === 2, JSON.stringify(st1.staged));
    check('...and it remembers where the file came from',
      ren.every((f) => f.from && f.from.startsWith('Stonewall 3.mat')),
      JSON.stringify(ren.map((f) => f.from)));

    // "Unstage all" passes the rows it can see - which never name the old path.
    await gitSvc.unstage(rn, st1.staged.map((f) => f.path));
    const st2 = await gitSvc.status(rn);
    check('unstaging the rows clears the whole index',
      st2.staged.length === 0, JSON.stringify(st2.staged));
    check('...and the work is still there, just unstaged',
      st2.untracked.includes('Stonewall 1.mat') && st2.unstaged.some((f) => f.path === 'Keep.mat'),
      JSON.stringify({ untracked: st2.untracked, unstaged: st2.unstaged }));

    // One file at a time must behave the same - the context menu and double-click use it.
    git(rn, ['add', '-A']);
    const st3 = await gitSvc.status(rn);
    const one = st3.staged.filter((f) => f.code === 'R')[0];
    // The UI already knows `from`; supplying it must take the no-pre-scan fast path while
    // preserving the same two-half rename behaviour.
    await gitSvc.unstage(rn, [one.path], { renameSources: [one.from] });
    const st4 = await gitSvc.status(rn);
    check('unstaging one rename does not strand its other half',
      !st4.staged.some((f) => f.path === one.from),
      JSON.stringify(st4.staged));
  }

  console.log('\n[a Full Lock can be handed back to a Lite Lock]');
  {
    const lf = P.join(tmp, 'litefull');
    git(tmp, ['clone', '-q', remote, lf]);
    git(lf, ['config', 'user.email', 'lf@x']);
    git(lf, ['config', 'user.name', 'GrandMax']);
    LockService.init(lf);
    enableAutoClaim(lf);
    const F2 = 'src/app.js';
    fs.writeFileSync(P.join(lf, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\n');
    await LockService.autoClaimChanges(lf, [F2]);
    const seen = async () => (await LockService.lockMap(lf))[F2] || {};
    const auto = await seen();
    check('an edited file starts as a Lite Lock',
      auto.escalated !== true && auto.regions, JSON.stringify(auto));

    await LockService.claim(lf, [F2], 'x', { full: true, push: false });
    const full = await seen();
    check('Full Lock is reported as escalated, with the lines kept',
      full.escalated === true && !!full.regions, JSON.stringify(full));

    await LockService.claim(lf, [F2], 'x', { full: false, push: false });
    const back = await seen();
    check('...and Lite Lock takes it back',
      back.escalated !== true && !!back.regions, JSON.stringify(back));
    check('...so the badge (mergeable && !escalated) reads lite again',
      back.mergeable !== false && back.escalated !== true, JSON.stringify(back));
  }

  console.log('\n[how far behind a branch that tracks nothing]');
  {
    const ab = P.join(tmp, 'aheadbehind');
    git(tmp, ['clone', '-q', remote, ab]);
    git(ab, ['config', 'user.email', 'ab@x']);
    git(ab, ['config', 'user.name', 'ab']);

    // A feature branch cut from main, tracking nothing - the state where the Pull badge
    // used to stay empty however far the shared branch ran ahead.
    git(ab, ['checkout', '-q', '-b', 'feature/x']);
    fs.writeFileSync(P.join(ab, 'README.md'), '# demo\nmine\n');
    git(ab, ['add', '-A']);
    git(ab, ['commit', '-qm', 'mine']);

    // Meanwhile main collects two commits and they reach the server.
    const other = P.join(tmp, 'teammate');
    git(tmp, ['clone', '-q', remote, other]);
    git(other, ['config', 'user.email', 't@x']);
    git(other, ['config', 'user.name', 't']);
    for (const n of [1, 2]) {
      fs.writeFileSync(P.join(other, 'README.md'), '# demo\ntheirs ' + n + '\n');
      git(other, ['add', '-A']);
      git(other, ['commit', '-qm', 'theirs ' + n]);
    }
    git(other, ['push', '-q', 'origin', 'main']);
    git(ab, ['fetch', '-q', 'origin']);

    const info = await gitSvc.branchInfo(ab);
    check('a branch that tracks nothing reports no upstream',
      !info.upstream && info.behind === 0, JSON.stringify(info));

    const cmp = await gitSvc.aheadBehind(ab, 'origin/main');
    check('...but the distance to the shared branch is still measurable',
      cmp && cmp.behind === 2 && cmp.ahead === 1, JSON.stringify(cmp));

    const same = await gitSvc.aheadBehind(ab, 'HEAD');
    check('a branch is neither ahead nor behind itself',
      same && same.behind === 0 && same.ahead === 0, JSON.stringify(same));

    const missing = await gitSvc.aheadBehind(ab, 'origin/no-such-branch');
    check('an unknown ref answers nothing rather than a wrong number',
      missing === null, JSON.stringify(missing));
  }

  console.log('\n[the file list hears a save without being asked]');
  {
    const { watchRepo, ignored } = require('../src/main/fs-watch');
    check('noise is ignored: Unity Library, Temp, obj, .git',
      ignored('Library/x') && ignored('Temp/a/b') && ignored('obj/Debug/x.dll') &&
      ignored('.git/index') && ignored('.claude-connector/state.json'),
      'these churn constantly and are nobody\'s news');
    check('real work is not ignored',
      !ignored('Assets/Scripts/Player.cs') && !ignored('Assets/Library/Shim.cs') &&
      !ignored('Library2/keep.cs'),
      'a nested Library or a Library2 is content, not the Unity cache');
    check('build output, IDE state and nested Unity caches are ignored',
      ignored('Builds/Win/game.exe') && ignored('Build/x.dll') && ignored('.vs/state') &&
      ignored('Game/Library/ArtifactDB') && ignored('Tools/obj/x.dll') && ignored('Assembly-CSharp.csproj'),
      'these regenerate on every compile or player build');
    check('content named like build output stays visible',
      !ignored('Assets/Build/Level.unity') && !ignored('Assets/Art/Library/Rock.png') && !ignored('Tools/Build.cs'),
      'only generated locations are noise');

    const w = P.join(tmp, 'watched');
    fs.mkdirSync(P.join(w, 'Assets'), { recursive: true });
    fs.mkdirSync(P.join(w, 'Library'), { recursive: true });
    const seen = [], pause = (ms) => new Promise((r) => setTimeout(r, ms));
    // Wait for the notice itself, however slow the disk is, then for anything trailing it.
    const heard = async () => { for (let i = 0; i < 400 && !seen.length; i++) await pause(25); await pause(250); return seen.length; };
    const stop = watchRepo(w, (r) => seen.push(r), { debounceMs: 60 });
    // A save in the editor, then cache churn that must not wake anything.
    fs.writeFileSync(P.join(w, 'Assets', 'Player.cs'), 'class Player {}');
    const afterEdit = await heard();
    seen.length = 0;
    for (let i = 0; i < 20; i++) fs.writeFileSync(P.join(w, 'Library', 'a' + i + '.dat'), String(i));
    await new Promise((r) => setTimeout(r, 350));
    const afterNoise = seen.length;
    seen.length = 0;
    // A burst of saves is one refresh, not one per file.
    for (let i = 0; i < 15; i++) fs.writeFileSync(P.join(w, 'Assets', 'S' + i + '.cs'), 'x');
    const afterBurst = await heard();
    stop();
    fs.writeFileSync(P.join(w, 'Assets', 'After.cs'), 'x');
    await new Promise((r) => setTimeout(r, 250));
    const afterStop = seen.length - afterBurst;

    check('a saved file wakes the list', afterEdit >= 1, 'edits: ' + afterEdit);
    check('Unity cache churn does not', afterNoise === 0, 'noise woke it ' + afterNoise + ' time(s)');
    check('a burst of saves is one refresh, not fifteen', afterBurst === 1, 'refreshes: ' + afterBurst);
    check('and it stops when told to', afterStop === 0, 'fired after stop: ' + afterStop);
  }

  console.log('\n[work parked in a stash is still work]');
  {
    // Stashing puts the shared version back on disk, so the file stops diverging and the
    // content is on no branch - which read as "the work was discarded" and released the
    // claim. Measured before the fix: one stash push, one sync, and gc reported it freed.
    const sp = P.join(tmp, 'stashparked');
    git(tmp, ['clone', '-q', remote, sp]);
    git(sp, ['config', 'user.email', 'sp@x']);
    git(sp, ['config', 'user.name', 'GrandMax']);
    LockService.init(sp);
    enableAutoClaim(sp);
    const SCENE = 'Assets/Scenes/Game.unity';
    fs.mkdirSync(P.join(sp, 'Assets', 'Scenes'), { recursive: true });
    fs.writeFileSync(P.join(sp, SCENE), 'scene v1\n');
    git(sp, ['add', '-A']);
    git(sp, ['commit', '-qm', 'scene']);
    git(sp, ['push', '-q', 'origin', 'HEAD:main']);

    fs.writeFileSync(P.join(sp, SCENE), 'scene v2 - unfinished\n');
    await LockService.autoClaimChanges(sp, [SCENE]);
    await LockService.sync(sp, 20000);
    const held = async () => ((await LockService.summary(sp)).mine || []).filter((m) => m.path === SCENE).length;
    check('an edited scene is claimed', (await held()) === 1);

    const push = await gitSvc.stashPush(sp, [SCENE]);
    check('stashing takes the change off disk',
      push.ok && fs.readFileSync(P.join(sp, SCENE), 'utf8').indexOf('v1') >= 0, JSON.stringify(push));

    const r = await LockService.sync(sp, 20000);
    check('...and the claim is NOT released - the work still exists, in the stash',
      (await held()) === 1, JSON.stringify({ freed: r && r.freed }));

    // And the app can say where it is.
    const mine = ((await LockService.summary(sp)).mine || []).filter((m) => m.path === SCENE)[0];
    check('...and coordination names the stash as what is holding it',
      !!mine && mine.unmergedOn === 'stash', JSON.stringify(mine && mine.unmergedOn));

    // Restoring gives the file back, exactly, and only that file.
    const list = await gitSvc.stashList(sp);
    check('the entry knows which files it was taken for',
      list.length === 1 && list[0].ours === true && list[0].files.length === 1 && list[0].files[0] === SCENE,
      JSON.stringify(list.map((e) => ({ ours: e.ours, files: e.files }))));
    const back = await gitSvc.stashRestore(sp, list[0].sha, list[0].files, { drop: true });
    check('restoring brings the work back',
      back.ok && fs.readFileSync(P.join(sp, SCENE), 'utf8').indexOf('unfinished') >= 0, JSON.stringify(back));
    // Staged, then edited again: a stash keeps BOTH snapshots and a restore brings back
    // the newer one. The other is still inside the entry, so nothing is lost - but the
    // list has to say so, because deleting the entry is when it stops existing.
    fs.writeFileSync(P.join(sp, SCENE), 'scene staged\n');
    git(sp, ['add', SCENE]);
    fs.writeFileSync(P.join(sp, SCENE), 'scene edited after staging\n');
    await gitSvc.stashPush(sp, [SCENE]);
    const two = await gitSvc.stashList(sp);
    check('an entry holding two versions of a file says which',
      two.length === 1 && (two[0].staged || []).length === 1 && two[0].staged[0] === SCENE,
      JSON.stringify(two.map((e) => ({ files: e.files, staged: e.staged }))));
    const r2 = await gitSvc.stashRestore(sp, two[0].sha, two[0].files, { drop: false });
    check('...and a restore brings back the newer of the two',
      r2.ok && fs.readFileSync(P.join(sp, SCENE), 'utf8').indexOf('after staging') >= 0,
      JSON.stringify(r2));
    check('...while the staged one is still inside the entry',
      !!git(sp, ['rev-parse', two[0].sha + '^2:' + SCENE]));

    // Dropping by commit id must hit the right entry even after the stack shifts.
    fs.writeFileSync(P.join(sp, 'README.md'), 'newer stash on top\n');
    await gitSvc.stashPush(sp, ['README.md']);
    const before = await gitSvc.stashList(sp);
    check('two entries now', before.length === 2, String(before.length));
    const target = before.find((e) => (e.files || []).indexOf(SCENE) >= 0);
    const d = await gitSvc.stashDrop(sp, target.sha);
    const after = await gitSvc.stashList(sp);
    check('dropping by id removes THAT entry, not whatever is on top',
      d.ok && after.length === 1 && (after[0].files || []).indexOf('README.md') >= 0,
      JSON.stringify({ drop: d, left: after.map((e) => e.files) }));
    await gitSvc.stashDrop(sp, after[0].sha);

    check('...and the entry is gone once it has been taken back',
      (await gitSvc.stashList(sp)).length === 0);
  }

  console.log('\n[a stash restore cannot quietly take work with it]');
  {
    const rz = P.join(tmp, 'restore-safety');
    git(tmp, ['clone', '-q', remote, rz]);
    git(rz, ['config', 'user.email', 'r@x']);
    git(rz, ['config', 'user.name', 'r']);
    const SC = 'Scene.unity';
    fs.writeFileSync(P.join(rz, SC), 'base\n');
    git(rz, ['add', '-A']);
    git(rz, ['commit', '-qm', 'scene']);

    // Work stashed, then DIFFERENT work done and staged. Restoring overwrites the file
    // and resets the index, so the staged version would exist nowhere - and the first
    // version of the check asked git whether the file was "dirty", which is a
    // working-tree-versus-index question and answers "clean" for exactly this state.
    fs.writeFileSync(P.join(rz, SC), 'stashed version\n');
    const st = await gitSvc.stashPush(rz, [SC]);
    fs.writeFileSync(P.join(rz, SC), 'newer work, staged\n');
    git(rz, ['add', SC]);
    check('a file whose only copy of the work is STAGED is flagged before a restore',
      (await gitSvc.stashConflicts(rz, st.sha, [SC])).length === 1,
      JSON.stringify(await gitSvc.stashConflicts(rz, st.sha, [SC])));

    // ...and the ordinary case must not nag: nothing of its own is on disk.
    git(rz, ['checkout', '-q', 'HEAD', '--', SC]);
    check('...while an ordinary restore asks nothing',
      (await gitSvc.stashConflicts(rz, st.sha, [SC])).length === 0);
  }
});
