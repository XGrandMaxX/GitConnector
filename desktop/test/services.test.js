'use strict';

// Git reads and writes, repository list, locks, history and the Git hook.
const {
  spawnSync, fs, path, gitSvc, RepoManager, LockService, eng, check, git, write, enableAutoClaim,
  run,
} = require('./services-fixture');

run(async ({ tmp, remote, repo }) => {
  // modify + add untracked
  write(path.join(repo, 'src', 'a.js'), 'export const a = 2;\n');
  write(path.join(repo, 'src', 'b.js'), 'export const b = 1;\n');
  let st = await gitSvc.status(repo);
  check('detects modified file', st.unstaged.some((f) => f.path === 'src/a.js'), JSON.stringify(st.unstaged));
  check('detects untracked file', st.untracked.includes('src/b.js'), JSON.stringify(st.untracked));
  const combined = await gitSvc.statusAndBranch(repo);
  check('combined overview returns branch and status in one read',
    combined.branch.branch === 'main' &&
      combined.status.unstaged.some((f) => f.path === 'src/a.js') &&
      combined.status.untracked.includes('src/b.js'),
    JSON.stringify(combined));

  await gitSvc.stage(repo, ['src/a.js']);
  st = await gitSvc.status(repo);
  check('stage moves file to staged', st.staged.some((f) => f.path === 'src/a.js'));

  const d = await gitSvc.diff(repo, 'src/a.js', { staged: true });
  check('diff has +/- lines', /\+export const a = 2/.test(d.text) && /-export const a = 1/.test(d.text));

  const bi = await gitSvc.branchInfo(repo);
  check('branchInfo returns branch main', bi.branch === 'main', bi.branch);

  await gitSvc.commit(repo, 'update a');
  const log = await gitSvc.log(repo, 10);
  check('log lists the new commit', log.some((c) => c.subject === 'update a'));
  check('log commit has author', log[0].author === 'dev', log[0].author);

  const br = await gitSvc.branches(repo);
  check('branches lists local main as current', br.local.some((b) => b.name === 'main' && b.current));

  await gitSvc.createBranch(repo, 'feature-x');
  check('createBranch switches branch', (await gitSvc.branchInfo(repo)).branch === 'feature-x');

  // The "Push 1" badge: a branch with no upstream still counts commits that are on no
  // remote ref anywhere. feature-x carries "update a", which origin never saw.
  const noUp = await gitSvc.branchInfo(repo);
  check('no upstream: ahead counts unpushed commits', noUp.upstream === null && noUp.ahead === 1, JSON.stringify({ upstream: noUp.upstream, ahead: noUp.ahead }));

  // remote list must NOT contain the bare remote-HEAD symref ("origin")
  const brs = await gitSvc.branches(repo);
  check('remote list excludes bare "origin"', !brs.remote.some((b) => b.name === 'origin'), JSON.stringify(brs.remote.map((b) => b.name)));
  check('remote entries are remote/branch', brs.remote.every((b) => b.name.includes('/')));

  // The coordination registry branch must never be offered as a push target or shown
  // in the sidebar - it is our own bookkeeping.
  git(repo, ['update-ref', 'refs/remotes/origin/claude-connector', 'HEAD']);
  const brHidden = await gitSvc.branches(repo);
  check('registry branch hidden from remote branches',
    !brHidden.remote.some((b) => b.name === 'origin/claude-connector'),
    JSON.stringify(brHidden.remote.map((b) => b.name)));
  check('other remote branches still listed', brHidden.remote.some((b) => b.name === 'origin/main'),
    JSON.stringify(brHidden.remote.map((b) => b.name)));

  const sourceSig = await gitSvc.refsSignature(repo);
  const sourceCount = await gitSvc.commitCount(repo);
  const headForBeat = git(repo, ['rev-parse', 'HEAD']);
  const treeForBeat = git(repo, ['rev-parse', 'HEAD^{tree}']);
  const heartbeatCommit = git(repo, ['commit-tree', treeForBeat, '-p', headForBeat, '-m', 'coord heartbeat']);
  git(repo, ['update-ref', 'refs/remotes/origin/claude-connector', heartbeatCommit]);
  check('coordination heartbeat does not invalidate the source refs signature',
    (await gitSvc.refsSignature(repo)) === sourceSig);
  check('coordination heartbeat does not inflate the commit count',
    (await gitSvc.commitCount(repo)) === sourceCount);
  git(repo, ['update-ref', 'refs/heads/signature-probe', 'HEAD']);
  check('a real source ref still changes the refs signature',
    (await gitSvc.refsSignature(repo)) !== sourceSig);
  git(repo, ['update-ref', '-d', 'refs/heads/signature-probe']);

  // remote name + URL for the Push dialog dropdown
  const rinfo = await gitSvc.remoteInfo(repo);
  check('remoteInfo lists origin once', rinfo.filter((r) => r.name === 'origin').length === 1, JSON.stringify(rinfo));
  check('remoteInfo carries a URL', !!(rinfo.find((r) => r.name === 'origin') || {}).url);

  // branches that exist ON the remote (what the Push dialog offers as targets)
  const rb = await gitSvc.remoteBranches(repo, 'origin');
  check('remoteBranches lists main', rb.includes('main'), JSON.stringify(rb));
  check('remoteBranches strips the remote prefix', rb.every((n) => !n.startsWith('origin/')));
  check('remoteBranches hides the lock registry branch', !rb.includes('claude-connector'));

  // push a local branch onto a DIFFERENTLY named remote branch (refspec)
  await gitSvc.checkout(repo, 'feature-x');
  write(path.join(repo, 'ref.txt'), 'x\n');
  git(repo, ['add', 'ref.txt']);
  git(repo, ['commit', '-qm', 'refspec test']);
  const pr = await gitSvc.push(repo, { remote: 'origin', branch: 'feature-x', remoteBranch: 'renamed-on-server' });
  check('push with a refspec succeeds', pr.ok === true, pr.stderr);
  await gitSvc.fetch(repo);
  const rb2 = await gitSvc.remoteBranches(repo, 'origin');
  check('refspec created the renamed remote branch', rb2.includes('renamed-on-server'), JSON.stringify(rb2));
  check('refspec did NOT create the local name on the remote', !rb2.includes('feature-x'), JSON.stringify(rb2));

  // delete a LOCAL branch
  await gitSvc.createBranch(repo, 'tmpdel'); // creates + switches to tmpdel
  await gitSvc.checkout(repo, 'feature-x'); // switch away
  const del = await gitSvc.deleteBranch(repo, 'tmpdel', { force: true });
  check('deleteBranch removes a local branch', del.ok === true, del.stderr);
  check('deleted branch is gone', !(await gitSvc.branches(repo)).local.some((b) => b.name === 'tmpdel'));

  // tags/stashes
  check('no tags initially', (await gitSvc.tags(repo)).length === 0);
  git(repo, ['tag', 'v0.1']);
  check('tags lists a created tag', (await gitSvc.tags(repo)).includes('v0.1'));
  check('stashes returns an array', Array.isArray(await gitSvc.stashes(repo)));

  // hunk staging: a file with two separated changes -> stage only the first hunk
  const many = Array.from({ length: 30 }, (_, i) => `line${i}`).join('\n') + '\n';
  write(path.join(repo, 'multi.txt'), many);
  git(repo, ['add', 'multi.txt']);
  git(repo, ['commit', '-qm', 'add multi']);
  const edited = many.replace('line1', 'LINE1_CHANGED').replace('line28', 'LINE28_CHANGED');
  write(path.join(repo, 'multi.txt'), edited);
  const fd = await gitSvc.diff(repo, 'multi.txt', { staged: false });
  const hi = fd.text.split('\n').filter((l) => l.startsWith('@@')).length;
  check('two separated edits produce 2 hunks', hi === 2, 'hunks=' + hi);
  // reconstruct header + first hunk and apply to index
  const lines = fd.text.split('\n');
  const at = lines.findIndex((l) => l.startsWith('@@'));
  const header = lines.slice(0, at).join('\n');
  const firstHunk = [];
  for (let i = at; i < lines.length && !(i > at && lines[i].startsWith('@@')); i++) firstHunk.push(lines[i]);
  const ap = await gitSvc.applyPatch(repo, header + '\n' + firstHunk.join('\n') + '\n', { reverse: false });
  check('applyPatch (stage hunk) succeeds', ap.ok === true, ap.stderr);
  const st2 = await gitSvc.status(repo);
  check('file becomes partially staged', st2.staged.some((f) => f.path === 'multi.txt') && st2.unstaged.some((f) => f.path === 'multi.txt'), JSON.stringify({ s: st2.staged, u: st2.unstaged }));

  console.log('\n[repo-manager]');
  const userData = path.join(tmp, 'userData');
  const rm = new RepoManager(userData);
  check('add repo works', rm.add(repo).ok === true);
  check('list contains repo (exists=true)', rm.list().some((r) => r.path === path.resolve(repo) && r.exists));
  check('list includes origin host', (rm.list().find((r) => r.path === path.resolve(repo)) || {}).host === 'git');
  rm.reorder([path.resolve(repo)]);
  check('reorder keeps the repo', rm.list().some((r) => r.path === path.resolve(repo)));
  check('add rejects non-repo', rm.add(tmp).ok === false);
  const fork = rm.readForkRepos();
  check('readForkRepos returns a result object', typeof fork === 'object' && 'ok' in fork);
  rm.remove(path.resolve(repo));
  check('remove drops repo', !rm.list().some((r) => r.path === path.resolve(repo)));

  console.log('\n[repository access state]');
  const repoAccess = require('../src/main/repo-access');
  repoAccess.clear(repo);
  check('access starts unknown', repoAccess.get(repo).state === 'unknown');
  repoAccess.note(repo, { access: { state: 'granted' } });
  repoAccess.noteGit(repo, { ok: false, stderr:
    'ssh: Could not resolve hostname git.example: Temporary failure in name resolution\n' +
    'fatal: Could not read from remote repository.\n\n' +
    'Please make sure you have the correct access rights and the repository exists.' });
  check('a timeout/offline result does not become revoked', repoAccess.get(repo).state === 'granted',
    JSON.stringify(repoAccess.get(repo)));
  repoAccess.noteGit(repo, { ok: false, stderr: 'fatal: Authentication failed' });
  check('expired credentials request sign-in without claiming repository access was revoked',
    repoAccess.get(repo).state === 'auth-required');
  repoAccess.noteGit(repo, { ok: false, stderr: 'Connection timed out' });
  check('a network retry cannot turn authentication failure into granted access',
    repoAccess.get(repo).state === 'auth-required');
  repoAccess.noteGit(repo, { ok: true });
  check('only a successful remote exchange clears authentication-required', repoAccess.get(repo).state === 'granted');
  repoAccess.noteGit(repo, { ok: false, stderr:
    'remote: The project you were looking for could not be found or you do not have permission to view it.' });
  check('an explicit repository denial is remembered', repoAccess.get(repo).state === 'denied');
  repoAccess.noteGit(repo, { ok: true, stderr: '' });
  check('a later successful remote exchange restores access', repoAccess.get(repo).state === 'granted');
  const accessProbe = await gitSvc.probeRemoteAccess(repo, 'origin', 4000);
  check('uninitialized repositories can probe remote access without coordination', accessProbe.ok === true,
    accessProbe.stderr);
  repoAccess.clear(repo);
  check('uninitialized access probe runs immediately, then is rate-limited',
    repoAccess.shouldProbe(repo, 1000, 120000) === true &&
    repoAccess.shouldProbe(repo, 2000, 120000) === false &&
    repoAccess.shouldProbe(repo, 122000, 120000) === true);
  repoAccess.clear(repo);

  console.log('\n[lock-service]');
  const li = LockService.init(repo);
  check('init returns owner', !!li.owner, li.owner);
  check('isInitialized true', LockService.isInitialized(repo));

  // b.js is untracked (diverges) -> claim it
  LockService.claim(repo, ['src/b.js'], 'new module');
  let sum = LockService.summary(repo);
  check('summary.mine includes claimed file', sum.mine.some((l) => l.path === 'src/b.js'), JSON.stringify(sum.mine.map((l) => l.path)));
  const map = LockService.lockMap(repo);
  check('lockMap marks file as self', map['src/b.js'] && map['src/b.js'].state === 'self', JSON.stringify(map['src/b.js']));

  LockService.rulesSet(repo, '# Rules\n- test rule\n');
  check('rules roundtrip', /test rule/.test(LockService.rulesGet(repo)));

  const sync = LockService.sync(repo);
  check('sync ok', sync.ok === true, JSON.stringify(sync));

  // Losing credentials is a local UI/access verdict, not permission to publish destructive
  // tombstones. The remote-side verified lease performs cleanup after ttlHours; if access is
  // restored sooner, this person's still-live work must remain intact.
  {
    const Store = eng.gitstore.GitStore;
    const originalFetch = Store.prototype.fetch;
    const tipBefore = new Store(repo, eng.config.loadConfig(repo)).localTip();
    let deniedSync;
    try {
      Store.prototype.fetch = function () {
        this.lastFetchResult = {
          ok: false,
          reason: 'access-denied',
          accessDenied: true,
          detail: 'remote: HTTP Basic: Access denied',
        };
        return false;
      };
      deniedSync = LockService.sync(repo);
    } finally {
      Store.prototype.fetch = originalFetch;
    }
    const afterDenied = LockService.summary(repo);
    const tipAfter = new Store(repo, eng.config.loadConfig(repo)).localTip();
    check('an explicit credential failure is surfaced without unlocking local work',
      deniedSync.access.state === 'auth-required' && deniedSync.syncIssue === 'authentication-required' &&
      deniedSync.freed.length === 0 &&
      deniedSync.retired.owners.length === 0 &&
      afterDenied.mine.some((l) => l.path === 'src/b.js'),
      JSON.stringify({ deniedSync, mine: afterDenied.mine.map((l) => l.path) }));
    check('an explicit local denial does not write a registry tombstone commit',
      tipAfter === tipBefore, JSON.stringify({ tipBefore, tipAfter }));
    try {
      Store.prototype.fetch = function () {
        this.lastFetchResult = { ok: false, accessDenied: true,
          detail: 'fatal: The requested URL returned error: 403' };
        return false;
      };
      const permissionSync = LockService.sync(repo);
      check('a real repository permission refusal stays denied without releasing claims',
        permissionSync.access.state === 'denied' && permissionSync.syncIssue === 'access-denied' &&
        permissionSync.freed.length === 0 && permissionSync.retired.owners.length === 0 &&
        new Store(repo, eng.config.loadConfig(repo)).localTip() === tipBefore);
    } finally { Store.prototype.fetch = originalFetch; }
  }

  // A split fetch can reach the repository through the integration ref while failing to
  // refresh the coordination ref (missing branch or a persistent local ref lock). It may
  // renew our access lease, but must not run destructive retirement against stale records.
  {
    const Store = eng.gitstore.GitStore;
    const originalFetch = Store.prototype.fetch;
    const originalPush = Store.prototype.push;
    const originalHasRemote = Store.prototype.hasRemote;
    const originalExpire = LockService._expireAccessLeases;
    const originalRunGc = eng.connector.runGc;
    const originalRefreshDeferred = eng.connector.refreshDeferred;
    let expirationChecks = 0;
    let gcChecks = 0;
    let deferredChecks = 0;
    let fetchMode = 'integration-only';
    let partialSync;
    let freshSync;
    let localSync;
    let afterPartial;
    let afterFresh;
    try {
      Store.prototype.hasRemote = () => fetchMode !== 'no-remote';
      Store.prototype.fetch = function () {
        const noRemote = fetchMode === 'no-remote';
        const registryFetched = fetchMode === 'registry';
        this.lastFetchResult = {
          ok: !noRemote,
          accessProven: !noRemote,
          registryFetched,
          integrationFetched: !noRemote,
          reason: noRemote ? 'no-remote' : 'ok',
          accessDenied: false,
          detail: fetchMode === 'integration-only'
            ? "fatal: couldn't find remote ref claude-connector"
            : '',
        };
        return !noRemote;
      };
      Store.prototype.push = () => ({ ok: true, skipped: true, reason: 'up-to-date' });
      LockService._expireAccessLeases = () => {
        expirationChecks++;
        return { owners: ['must-not-run'], released: ['x'], dequeued: [] };
      };
      eng.connector.runGc = () => {
        gcChecks++;
        return { freed: [], granted: [] };
      };
      eng.connector.refreshDeferred = () => { deferredChecks++; };
      partialSync = LockService.sync(repo);
      afterPartial = { expirationChecks, gcChecks, deferredChecks };
      fetchMode = 'registry';
      freshSync = LockService.sync(repo);
      afterFresh = { expirationChecks, gcChecks, deferredChecks };
      fetchMode = 'no-remote';
      localSync = LockService.sync(repo);
    } finally {
      Store.prototype.fetch = originalFetch;
      Store.prototype.push = originalPush;
      Store.prototype.hasRemote = originalHasRemote;
      LockService._expireAccessLeases = originalExpire;
      eng.connector.runGc = originalRunGc;
      eng.connector.refreshDeferred = originalRefreshDeferred;
    }
    check('integration-only fetch proves access without retiring a stale coordination view',
      afterPartial.expirationChecks === 0 && partialSync.fetched === true &&
      partialSync.registryFetched === false && partialSync.retired.owners.length === 0 &&
      partialSync.access.state === 'granted',
      JSON.stringify({ afterPartial, partialSync }));
    check('integration-only fetch cannot GC or promote tasks from a stale registry',
      afterPartial.gcChecks === 0 && afterPartial.deferredChecks === 0 &&
      partialSync.freed.length === 0 && partialSync.granted.length === 0,
      JSON.stringify({ afterPartial, partialSync }));
    check('a freshly fetched registry still runs GC and deferred promotion',
      freshSync.registryFetched === true && afterFresh.expirationChecks === 1 &&
      afterFresh.gcChecks === 1 && afterFresh.deferredChecks === 1,
      JSON.stringify({ afterFresh, freshSync }));
    check('a repository with no remote keeps local GC semantics',
      localSync.hasRemote === false && localSync.registryFetched === false &&
      gcChecks === 2 && deferredChecks === 2,
      JSON.stringify({ gcChecks, deferredChecks, localSync }));
  }

  // A settings record can change the integration branch in the same registry fetch that
  // starts a sync. The first fetch necessarily named the OLD branch; GC must not use the
  // new setting until that new remote-tracking ref has itself been refreshed.
  {
    const branchRepo = path.join(tmp, 'integration-switch-fetch');
    git(tmp, ['clone', '-q', remote, branchRepo]);
    git(branchRepo, ['config', 'user.email', 'switch@x']);
    git(branchRepo, ['config', 'user.name', 'Switch']);
    LockService.init(branchRepo);
    LockService.setIntegrationBranch(branchRepo, 'main');
    LockService.sync(branchRepo); // warm the per-repo store before installing test doubles

    const Store = eng.gitstore.GitStore;
    const originalFetch = Store.prototype.fetch;
    const originalPush = Store.prototype.push;
    const originalReconcile = Store.prototype.reconcile;
    const originalExpire = LockService._expireAccessLeases;
    const originalRunGc = eng.connector.runGc;
    const originalRefreshDeferred = eng.connector.refreshDeferred;
    const fetchedBranches = [];
    let injected = 0;
    let gcChecks = 0;
    let switched;
    let nextPass;
    try {
      Store.prototype.fetch = function () {
        fetchedBranches.push(this.integrationBranch);
        const refreshingNewBranch = this.integrationBranch === 'dev';
        const firstNewBranchAttempt = refreshingNewBranch &&
          fetchedBranches.filter((name) => name === 'dev').length === 1;
        this.lastFetchResult = {
          ok: true,
          accessProven: true,
          registryFetched: true,
          integrationFetched: !firstNewBranchAttempt,
          reason: 'ok', accessDenied: false, detail: '',
        };
        return true;
      };
      Store.prototype.push = () => ({ ok: true, skipped: true, reason: 'up-to-date' });
      Store.prototype.reconcile = function () {
        const result = originalReconcile.call(this);
        if (injected < 2) {
          const now = new Date().toISOString();
          const nextBranch = injected === 0 ? 'dev' : 'release';
          this.write([{
            path: eng.config.SETTINGS_STORE_PATH,
            content: JSON.stringify({
              integrationBranch: nextBranch, setBy: 'test', setAt: now, updatedAt: now,
            }, null, 2) + '\n',
          }], `test: fetched integration branch change -> ${nextBranch}`);
          injected++;
        }
        return result;
      };
      LockService._expireAccessLeases = () => ({ owners: [], released: [], dequeued: [] });
      eng.connector.runGc = () => { gcChecks++; return { freed: [], granted: [] }; };
      eng.connector.refreshDeferred = () => {};

      switched = LockService.sync(branchRepo);
      nextPass = LockService.sync(branchRepo);
    } finally {
      Store.prototype.fetch = originalFetch;
      Store.prototype.push = originalPush;
      Store.prototype.reconcile = originalReconcile;
      LockService._expireAccessLeases = originalExpire;
      eng.connector.runGc = originalRunGc;
      eng.connector.refreshDeferred = originalRefreshDeferred;
    }
    check('a fetched integration-branch change triggers a fetch of that new branch',
      fetchedBranches[0] === 'main' && fetchedBranches[1] === 'dev',
      JSON.stringify(fetchedBranches));
    check('GC waits when the new integration ref did not refresh',
      switched.integrationFetched === false && gcChecks === 1,
      JSON.stringify({ switched, gcChecks }));
    check('GC resumes after a later pass refreshes the selected integration ref',
      nextPass.integrationFetched === true && fetchedBranches[2] === 'release',
      JSON.stringify({ nextPass, fetchedBranches }));
  }

  LockService.release(repo, ['src/b.js']);
  sum = LockService.summary(repo);
  check('release removes the lock', !sum.mine.some((l) => l.path === 'src/b.js'));

  // auto-claim of local changes with an ignore list
  const privacyDefault = LockService.autoClaimChanges(repo, ['src/keep.asset']);
  check('nonexistent paths are not claimed even with mandatory automatic coordination', privacyDefault.claimed.length === 0,
    JSON.stringify(privacyDefault));
  enableAutoClaim(repo);
  LockService.setConfig(repo, 'lockIgnore', ['*.tmp', 'TMPText*']);
  write(path.join(repo, 'src', 'keep.asset'), 'export const k = 1;\n');
  write(path.join(repo, 'scratch.tmp'), 'temp\n');
  write(path.join(repo, 'TMPText_42.txt'), 'noise\n');
  const ac = LockService.autoClaimChanges(repo, ['src/keep.asset', 'scratch.tmp', 'TMPText_42.txt']);
  check('auto-claim locks a real changed file', ac.claimed.includes('src/keep.asset'), JSON.stringify(ac.claimed));
  check('auto-claim skips *.tmp', !ac.claimed.includes('scratch.tmp'));
  check('auto-claim skips TMPText*', !ac.claimed.includes('TMPText_42.txt'));
  const sum2 = LockService.summary(repo);
  check('auto-claimed file appears in mine', sum2.mine.some((l) => l.path === 'src/keep.asset'));
  check('summary exposes lockIgnore', Array.isArray(sum2.lockIgnore) && sum2.lockIgnore.includes('*.tmp'));

  // manual Unlock sticks: after release, auto-claim must NOT re-lock the still-changed file
  LockService.release(repo, ['src/keep.asset']);
  check('exception recorded on unlock', LockService.summary(repo).exceptions.includes('src/keep.asset'));
  const ac2 = LockService.autoClaimChanges(repo, ['src/keep.asset']);
  check('auto-claim skips a manually-unlocked file', !ac2.claimed.includes('src/keep.asset'));
  check('unlocked file not in mine', !LockService.summary(repo).mine.some((l) => l.path === 'src/keep.asset'));
  // manual Lock re-enables auto-claim (clears the exception)
  LockService.claim(repo, ['src/keep.asset'], 'relock');
  check('exception cleared on manual lock', !LockService.summary(repo).exceptions.includes('src/keep.asset'));
  check('re-locked file back in mine', LockService.summary(repo).mine.some((l) => l.path === 'src/keep.asset'));

  // ADMIN: inject a lock owned by a DIFFERENT person, then force-release it
  const fcfg = eng.config.loadConfig(repo);
  const fstore = new eng.gitstore.GitStore(repo, fcfg);
  fstore.ensureBranch();
  const foreign = eng.locks.makeClaimRecord(repo, fcfg, 'src/foreign.js', { note: 'theirs' });
  foreign.owner = 'departed@host#dead01';
  foreign.everDiverged = true;
  fstore.write([{ path: eng.locks.lockStorePath('src/foreign.js'), content: JSON.stringify(foreign, null, 2) + '\n' }], 'inject foreign lock');
  let sumF = LockService.summary(repo);
  check('foreign lock shows under others', sumF.others.some((l) => l.path === 'src/foreign.js' && l.owner === 'departed@host#dead01'));

  // Unity asset/.meta ownership is enforced, not only shown by the forecast panel.
  const pair = eng.locks.makeClaimRecord(repo, fcfg, 'Assets/Pair.prefab', { note: 'pair owner', escalated: true });
  pair.owner = 'pair-owner@host#pair01';
  fstore.write([{ path: eng.locks.lockStorePath(pair.path), content: JSON.stringify(pair, null, 2) + '\n' }],
    'inject Unity pair lock');
  const pairMap = LockService.lockMap(repo);
  check('lockMap projects a Unity asset claim onto its .meta',
    pairMap['Assets/Pair.prefab.meta'] && pairMap['Assets/Pair.prefab.meta'].state === 'busy' &&
      pairMap['Assets/Pair.prefab.meta'].claimPath === 'Assets/Pair.prefab',
    JSON.stringify(pairMap['Assets/Pair.prefab.meta']));
  const pairGuard = LockService.editGuard(repo, 'Assets/Pair.prefab.meta', { s: 1, e: 1 });
  check('built-in editor blocks the paired Unity .meta',
    pairGuard.conflict === true && pairGuard.kind === 'unity-pair', JSON.stringify(pairGuard));
  const pairClaim = LockService.claim(repo, ['Assets/Pair.prefab.meta'], 'try split ownership');
  check('manual Lock cannot split Unity asset/.meta ownership',
    pairClaim.ok === false && pairClaim.result[0].reason.includes('Assets/Pair.prefab'), JSON.stringify(pairClaim));
  // A Unity script is mergeable code: its .meta neighbour must not turn every edit into a
  // whole-file lock, yet a teammate's LINE claim on the script still guards the .meta.
  check('a script under Assets/ is line-locked, its .meta stays whole-file',
    eng.locks.lockModeFor('Assets/Game/Player.cs', fcfg) === 'lite' &&
      eng.locks.lockModeFor('Assets/Game/Player.cs.meta', fcfg) === 'file');
  const scriptLines = eng.locks.makeRegionRecord(repo, fcfg, 'Assets/Game/Player.cs', [{ s: 3, e: 5 }], {});
  scriptLines.owner = 'pair-owner@host#pair01';
  fstore.write([{ path: eng.locks.regionStorePath(scriptLines.path, scriptLines.owner), content: JSON.stringify(scriptLines, null, 2) + '\n' }],
    'inject script line claim');
  check('a teammate\'s line claim on a script still guards its .meta',
    LockService.editGuard(repo, 'Assets/Game/Player.cs.meta', { s: 1, e: 1 }).conflict === true);

  const fr = LockService.forceRelease(repo, ['src/foreign.js']);
  check('force-release clears a foreign lock', fr.released.includes('src/foreign.js'));
  check('foreign lock gone after force-release', !LockService.summary(repo).others.some((l) => l.path === 'src/foreign.js'));

  // FORCE-UNLOCK AND TAKE. Forcing a lock open and then waiting for the queue to come round
  // is not a sequence anybody wants: the point of forcing was to work on the file now. The
  // release and the claim are written as ONE registry commit, so no gap exists for anyone to
  // slip into - and the queue entry goes with it, because waiting is over.
  {
    const takePath = 'src/wanted.js';
    const pj = require('path').join;
    fs.writeFileSync(pj(repo, 'src', 'wanted.js'), 'theirs\n');
    const theirs = eng.locks.makeClaimRecord(repo, fcfg, takePath, { note: 'theirs' });
    theirs.owner = 'someone@host#beef01';
    theirs.everDiverged = true;
    fstore.write([{ path: eng.locks.lockStorePath(takePath), content: JSON.stringify(theirs, null, 2) + '\n' }],
      'inject a lock to be taken over');
    LockService.enqueue(repo, [takePath], 'waiting for it');
    check('take-over: the file starts out held by someone else',
      LockService.summary(repo).others.some((l) => l.path === takePath), 'held');
    check('take-over: ...and I am queued for it',
      LockService.summary(repo).queue.some((q) => (q.path || q) === takePath), 'queued');

    const tr = LockService.forceRelease(repo, [takePath], { takeOver: true });
    check('take-over: their lock is released', (tr.released || []).includes(takePath), JSON.stringify(tr));
    check('take-over: ...and the file is claimed for me in the same step',
      (tr.taken || []).includes(takePath), JSON.stringify(tr.taken));
    const after = LockService.summary(repo);
    check('take-over: it now shows as MY claim',
      after.mine.some((l) => l.path === takePath), JSON.stringify(after.mine.map((l) => l.path)));
    check('take-over: ...and no longer as somebody else\'s',
      !after.others.some((l) => l.path === takePath), 'not theirs any more');
    check('take-over: ...and I am no longer queued for it',
      !after.queue.some((q) => (q.path || q) === takePath), JSON.stringify(after.queue));

    // Without the flag it stays a plain release - forcing a lock must not silently grab files.
    const plainPath = 'src/plain.js';
    fs.writeFileSync(pj(repo, 'src', 'plain.js'), 'theirs\n');
    const p2 = eng.locks.makeClaimRecord(repo, fcfg, plainPath, {});
    p2.owner = 'someone@host#beef01';
    p2.everDiverged = true;
    fstore.write([{ path: eng.locks.lockStorePath(plainPath), content: JSON.stringify(p2, null, 2) + '\n' }],
      'inject a lock to be plainly released');
    const pr2 = LockService.forceRelease(repo, [plainPath]);
    check('force-release without take-over claims nothing',
      (pr2.released || []).includes(plainPath) && !(pr2.taken || []).length, JSON.stringify(pr2));
    check('...and the file is left free for whoever wants it',
      !LockService.summary(repo).mine.some((l) => l.path === plainPath), 'not silently mine');
  }

  // ADMIN: force-release ALL locks of a departed owner
  const f2 = eng.locks.makeClaimRecord(repo, fcfg, 'src/foreign2.js', {});
  f2.owner = 'departed@host#dead01';
  f2.everDiverged = true;
  const f3 = eng.locks.makeClaimRecord(repo, fcfg, 'src/foreign3.js', {});
  f3.owner = 'departed@host#dead01';
  f3.everDiverged = true;
  fstore.write(
    [
      { path: eng.locks.lockStorePath('src/foreign2.js'), content: JSON.stringify(f2, null, 2) + '\n' },
      { path: eng.locks.lockStorePath('src/foreign3.js'), content: JSON.stringify(f3, null, 2) + '\n' },
    ],
    'inject two more foreign locks'
  );
  const ro = LockService.forceReleaseOwner(repo, 'departed@host#dead01');
  check('force-release owner clears all their locks', ro.released.length === 2, JSON.stringify(ro.released));
  check('no locks left for departed owner', !LockService.summary(repo).others.some((l) => l.owner === 'departed@host#dead01'));

  // renameOwner: migrate our own auto-derived (email-based) locks onto a chosen name
  const cfgR = eng.config.loadConfig(repo);
  const storeR = new eng.gitstore.GitStore(repo, cfgR);
  storeR.ensureBranch();
  const mineOld = eng.locks.makeClaimRecord(repo, cfgR, 'src/mineold.asset', {});
  mineOld.owner = 'demo@OLDHOST#' + cfgR.installId; // only the saved installation ID proves lineage
  mineOld.everDiverged = true;
  storeR.write([{ path: eng.locks.lockStorePath('src/mineold.asset'), content: JSON.stringify(mineOld, null, 2) + '\n' }], 'inject old-id lock');
  LockService.setConfig(repo, 'owner', 'GrandMax#new0001'); // applyIdentity sets this first
  const rn = LockService.renameOwner(repo, 'GrandMax#new0001');
  check('renameOwner migrates old-id locks', rn.migrated >= 1, JSON.stringify(rn));
  const sumRn = LockService.summary(repo);
  check('lock now owned by new name', sumRn.mine.some((l) => l.path === 'src/mineold.asset' && l.owner === 'GrandMax#new0001'));
  check('old installation alias no longer shown', !sumRn.others.some((l) => l.owner === mineOld.owner));

  // away flag: a foreign lock with a stale updatedAt is surfaced as "away"
  const awayRec = eng.locks.makeClaimRecord(repo, cfgR, 'src/away.asset', {});
  awayRec.owner = 'someone@host#zzz9';
  awayRec.everDiverged = true;
  awayRec.updatedAt = new Date(Date.now() - 60 * 60000).toISOString(); // 60 min ago
  storeR.write([{ path: eng.locks.lockStorePath('src/away.asset'), content: JSON.stringify(awayRec, null, 2) + '\n' }], 'inject away lock');
  const awayOther = LockService.summary(repo).others.find((l) => l.path === 'src/away.asset');
  check('away flag set for an offline owner', awayOther && awayOther.away === true, JSON.stringify(awayOther));

  // ---- branch creation, git console, push options ------------------------
  console.log('\n[branches + console]');
  // Whatever branch the earlier tests left us on - the point is that it does not change.
  const beforeBranch = (await gitSvc.branchInfo(repo)).branch;
  const cb = await gitSvc.createBranch(repo, 'side-branch', { checkout: false });
  check('createBranch without checkout succeeds', cb.ok === true, cb.stderr);
  check('...and HEAD did not move', (await gitSvc.branchInfo(repo)).branch === beforeBranch, beforeBranch);
  check('...but the branch exists', (await gitSvc.branches(repo)).local.some((b) => b.name === 'side-branch'));
  // And the normal case still switches.
  const cb2 = await gitSvc.createBranch(repo, 'switch-branch', { checkout: true });
  check('createBranch with checkout switches', cb2.ok === true && (await gitSvc.branchInfo(repo)).branch === 'switch-branch', cb2.stderr);

  // The git console runs arbitrary git and returns output.
  const t1 = await gitSvc.runUserGit(repo, ['status', '-sb']);
  check('console runs a command', t1.ok === true && t1.stdout.startsWith('##'), JSON.stringify(t1.stdout.slice(0, 40)));
  const t2 = await gitSvc.runUserGit(repo, ['no-such-command']);
  check('console reports a failing command', t2.ok === false && t2.stderr.length > 0, t2.stderr.slice(0, 60));
  check('console does not throw on failure', typeof t2.code === 'number');

  // Merge-request push options must reach the git command line verbatim.
  const mrArgs = gitSvc.buildPushArgs({
    remote: 'origin', branch: 'feature-x', mergeRequest: true,
    mrTarget: 'main', mrTitle: 'My MR title', mrRemoveSource: true,
  });
  check('push builds merge_request.create', mrArgs.includes('merge_request.create'), mrArgs.join(' '));
  check('push builds merge_request.target', mrArgs.includes('merge_request.target=main'));
  check('push builds a title with spaces as ONE argument', mrArgs.includes('merge_request.title=My MR title'));
  check('push builds remove_source_branch', mrArgs.includes('merge_request.remove_source_branch'));
  // The target belongs only in GitLab's merge_request.target option. A refspec such as
  // dev:main bypasses the review entirely (and also leaves a stray remote-tracking ref
  // after the next fetch), which is the exact opposite of what the checkbox promises.
  const exactMrArgs = gitSvc.buildPushArgs({
    remote: 'origin', branch: 'dev', remoteBranch: 'main', mergeRequest: true,
    mrTarget: 'main', mrTitle: 'Save working project', mrRemoveSource: true,
  });
  const expectedMrArgs = [
    'push',
    '-o', 'merge_request.create',
    '-o', 'merge_request.target=main',
    '-o', 'merge_request.title=Save working project',
    '-o', 'merge_request.remove_source_branch',
    'origin', 'dev',
  ];
  check('an MR push has one exact source refspec and keeps main only as its target option',
    JSON.stringify(exactMrArgs) === JSON.stringify(expectedMrArgs), exactMrArgs.join(' '));
  check('an MR push never turns into dev:main or an all-refs push',
    !exactMrArgs.includes('dev:main') && !exactMrArgs.includes('--all') &&
      exactMrArgs.filter((arg) => arg === 'dev').length === 1,
    exactMrArgs.join(' '));
  const plain = gitSvc.buildPushArgs({ remote: 'origin', branch: 'feature-x' });
  check('a normal push carries no merge-request options', !plain.some((a) => a.startsWith('merge_request')), plain.join(' '));
  check('a normal push still targets the branch', plain[plain.length - 1] === 'feature-x', plain.join(' '));

  // Pull: the dialog's two checkboxes must produce explicit flags. Leaving the merge
  // strategy to the user's pull.rebase config means the same checkbox does different
  // things on different machines.
  const pMerge = gitSvc.buildPullArgs({ remote: 'origin', branch: 'origin/dev' });
  check('pull is explicitly a merge by default', pMerge.includes('--no-rebase'), pMerge.join(' '));
  check('pull strips the remote prefix from the branch', pMerge[pMerge.length - 1] === 'dev', pMerge.join(' '));
  check('pull names the remote before the branch', pMerge[pMerge.length - 2] === 'origin', pMerge.join(' '));
  const pReb = gitSvc.buildPullArgs({ remote: 'origin', branch: 'dev', rebase: true });
  check('rebase checkbox produces --rebase', pReb.includes('--rebase'), pReb.join(' '));
  check('rebase and --ff are never combined', !(pReb.includes('--rebase') && pReb.includes('--ff')), pReb.join(' '));
  check('a bare branch name is passed through', pReb[pReb.length - 1] === 'dev', pReb.join(' '));
  const pBare = gitSvc.buildPullArgs({});
  check('pull with no remote takes no refspec', pBare.length === 3 && pBare[0] === 'pull', pBare.join(' '));

  // ---- commit detail: the shapes the History panel depends on ------------
  // Each of these was a real defect: `git show --name-status` prints NOTHING for a
  // merge, the old parser threw away renames because "R100" is 4 characters, and a
  // one-line commit message has no blank line so the body swallowed the subject.
  console.log('\n[commit detail]');
  const cd = path.join(tmp, 'detail');
  git(tmp, ['init', '-q', '-b', 'main', cd]);
  git(cd, ['config', 'user.email', 'dev@x']);
  git(cd, ['config', 'user.name', 'dev']);
  write(path.join(cd, 'root.txt'), 'root\n');
  git(cd, ['add', '-A']);
  git(cd, ['commit', '-qm', 'root commit']);
  const rootSha = git(cd, ['rev-parse', 'HEAD']).trim();

  git(cd, ['checkout', '-qb', 'side']);
  write(path.join(cd, 'side.txt'), 'side\n');
  git(cd, ['add', '-A']);
  git(cd, ['commit', '-qm', 'on side']);
  git(cd, ['checkout', '-q', 'main']);
  write(path.join(cd, 'main.txt'), 'main\n');
  git(cd, ['add', '-A']);
  git(cd, ['commit', '-qm', 'on main']);
  git(cd, ['merge', '-q', '--no-ff', 'side', '-m', 'Merge side']);
  const mergeSha = git(cd, ['rev-parse', 'HEAD']).trim();

  git(cd, ['mv', 'root.txt', 'renamed.txt']);
  git(cd, ['commit', '-qm', 'rename it']);
  const renameSha = git(cd, ['rev-parse', 'HEAD']).trim();

  const mf = await gitSvc.commitFiles(cd, mergeSha);
  check('a merge commit lists its files', mf.length > 0, JSON.stringify(mf));
  check('the merge diffs against the FIRST parent only',
    mf.length === 1 && mf[0].path === 'side.txt', JSON.stringify(mf));

  const rf = await gitSvc.commitFiles(cd, renameSha);
  check('a rename survives the status parser', rf.length === 1 && rf[0].code === 'R', JSON.stringify(rf));
  check('a rename carries where it came from', rf[0] && rf[0].from === 'root.txt', JSON.stringify(rf));

  const rootFiles = await gitSvc.commitFiles(cd, rootSha);
  check('the very first commit lists its files', rootFiles.some((f) => f.path === 'root.txt'), JSON.stringify(rootFiles));

  const oneLine = await gitSvc.commitDetail(cd, renameSha);
  check('a one-line message leaves an empty body, not a duplicate subject',
    oneLine.subject === 'rename it' && oneLine.body === '', JSON.stringify({ s: oneLine.subject, b: oneLine.body }));

  write(path.join(cd, 'body.txt'), 'x\n');
  git(cd, ['add', '-A']);
  git(cd, ['commit', '-qm', 'subject line\n\nfirst para\n\nsecond para']);
  const multi = await gitSvc.commitDetail(cd, git(cd, ['rev-parse', 'HEAD']).trim());
  check('a multi-paragraph body keeps every paragraph',
    multi.subject === 'subject line' && /first para/.test(multi.body) && /second para/.test(multi.body),
    JSON.stringify({ s: multi.subject, b: multi.body }));

  const mergeDetail = await gitSvc.commitDetail(cd, mergeSha);
  check('a merge reports both parents', mergeDetail.parents.length === 2, JSON.stringify(mergeDetail.parents));
  check('parents carry their subjects', mergeDetail.parents.every((p) => p.subject), JSON.stringify(mergeDetail.parents));

  const tree = await gitSvc.treeFiles(cd, renameSha);
  check('the tree lists every file at that commit',
    tree.includes('renamed.txt') && tree.includes('side.txt') && !tree.includes('root.txt'), JSON.stringify(tree));

  const content = await gitSvc.fileAtCommit(cd, rootSha, 'root.txt');
  check('a file reads back byte-for-byte at its commit', content.text === 'root\n', JSON.stringify(content));
  const gone = await gitSvc.fileAtCommit(cd, renameSha, 'root.txt');
  check('a file missing at that commit reports an error, not empty text', !!gone.error, JSON.stringify(gone));
  const bin = path.join(cd, 'blob.bin');
  fs.writeFileSync(bin, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  git(cd, ['add', '-A']);
  git(cd, ['commit', '-qm', 'add binary']);
  const binRead = await gitSvc.fileAtCommit(cd, git(cd, ['rev-parse', 'HEAD']).trim(), 'blob.bin');
  check('a binary file is flagged rather than rendered as text', binRead.binary === true, JSON.stringify(binRead));

  // ---- which commits exist only on this machine --------------------------
  // The Push button says "3"; it does not say WHICH three, and in a list where every row
  // looks alike there is no way to see what you are about to send.
  console.log('\n[unpushed commits]');
  const up = path.join(tmp, 'unpushed');
  git(tmp, ['clone', '-q', remote, up]);
  git(up, ['config', 'user.email', 'dev@x']);
  git(up, ['config', 'user.name', 'dev']);
  git(up, ['checkout', '-q', 'main']);
  write(path.join(up, 'shared.txt'), 'shared\n');
  git(up, ['add', '-A']);
  git(up, ['commit', '-qm', 'this one is pushed']);
  git(up, ['push', '-q', 'origin', 'main']);
  write(path.join(up, 'mine.txt'), 'mine\n');
  git(up, ['add', '-A']);
  git(up, ['commit', '-qm', 'this one is not']);

  const upLog = await gitSvc.log(up, 20);
  const notPushed = upLog.filter((c) => c.unpushed).map((c) => c.subject);
  check('a commit that has not been pushed is flagged',
    notPushed.includes('this one is not'), JSON.stringify(notPushed));
  check('a commit that HAS been pushed is not flagged',
    !notPushed.includes('this one is pushed'), JSON.stringify(notPushed));

  git(up, ['push', '-q', 'origin', 'main']);
  const afterPush = (await gitSvc.log(up, 20)).filter((c) => c.unpushed).map((c) => c.subject);
  check('the flag clears once the commit is pushed', afterPush.length === 0, JSON.stringify(afterPush));

  // The other direction: a teammate pushed something this machine has not pulled. That
  // is the case that was actually asked for, and it is NOT the same as unpushed.
  const mate = path.join(tmp, 'mate');
  git(tmp, ['clone', '-q', remote, mate]);
  git(mate, ['config', 'user.email', 'mate@x']);
  git(mate, ['config', 'user.name', 'mate']);
  git(mate, ['checkout', '-q', 'main']);
  write(path.join(mate, 'theirs.txt'), 'theirs\n');
  git(mate, ['add', '-A']);
  git(mate, ['commit', '-qm', 'pushed by a teammate']);
  git(mate, ['push', '-q', 'origin', 'main']);

  git(up, ['fetch', '-q']);
  write(path.join(up, 'later.txt'), 'later\n');
  git(up, ['add', '-A']);
  git(up, ['commit', '-qm', 'mine, not sent yet']);

  const both = await gitSvc.log(up, 20);
  const byName = (s) => both.find((c) => c.subject === s) || {};
  check('a commit waiting on the server is flagged as incoming',
    byName('pushed by a teammate').incoming === true);
  check('...and is NOT flagged as unpushed - the two are opposites',
    byName('pushed by a teammate').unpushed !== true);
  check('a local commit is flagged as unpushed, not incoming',
    byName('mine, not sent yet').unpushed === true && byName('mine, not sent yet').incoming !== true);
  check('a commit both sides already have is flagged as neither',
    !byName('this one is pushed').incoming && !byName('this one is pushed').unpushed);

  // A repo with no remote at all: everything is technically unpushed, which would mark
  // every row and say nothing.
  const solo = path.join(tmp, 'solo');
  git(tmp, ['init', '-q', '-b', 'main', solo]);
  git(solo, ['config', 'user.email', 'dev@x']);
  git(solo, ['config', 'user.name', 'dev']);
  write(path.join(solo, 'only.txt'), 'x\n');
  git(solo, ['add', '-A']);
  git(solo, ['commit', '-qm', 'alone']);
  const soloLog = await gitSvc.log(solo, 5);
  check('a repo with no remote marks nothing', soloLog.every((c) => !c.unpushed),
    JSON.stringify(soloLog.map((c) => c.unpushed)));

  // ---- switching branches with uncommitted work --------------------------
  console.log(String.fromCharCode(10) + "[checkout with local changes]");
  const coBase = path.join(tmp, "co");
  git(tmp, ["init", "-q", "-b", "main", coBase]);
  git(coBase, ["config", "user.email", "d@x"]);
  git(coBase, ["config", "user.name", "d"]);
  write(path.join(coBase, "shared.txt"), "base" + String.fromCharCode(10));
  write(path.join(coBase, "mine.txt"), "base" + String.fromCharCode(10));
  git(coBase, ["add", "-A"]);
  git(coBase, ["commit", "-qm", "base"]);
  git(coBase, ["checkout", "-qb", "other"]);
  write(path.join(coBase, "shared.txt"), "changed on other" + String.fromCharCode(10));
  git(coBase, ["add", "-A"]);
  git(coBase, ["commit", "-qm", "other touches shared"]);
  git(coBase, ["checkout", "-q", "main"]);

  // A change git CAN carry across comes with you.
  write(path.join(coBase, "mine.txt"), "my edit" + String.fromCharCode(10));
  await gitSvc.checkout(coBase, "other", { localChanges: "keep" });
  check("keep: switches and brings the change along",
    git(coBase, ["rev-parse", "--abbrev-ref", "HEAD"]) === "other" &&
    fs.readFileSync(path.join(coBase, "mine.txt"), "utf8").trim() === "my edit");
  git(coBase, ["checkout", "-q", "--", "."]);
  git(coBase, ["checkout", "-q", "main"]);

  // One it CANNOT is refused - and refusing is the point: the work is protected.
  write(path.join(coBase, "shared.txt"), "my edit to the same file" + String.fromCharCode(10));
  const refused = await gitSvc.checkout(coBase, "other", { localChanges: "keep" });
  check("keep: refuses rather than overwrite, and stays put",
    refused.ok === false && git(coBase, ["rev-parse", "--abbrev-ref", "HEAD"]) === "main" &&
    fs.readFileSync(path.join(coBase, "shared.txt"), "utf8").includes("my edit"));

  // Stash on a change that does NOT collide: carried across and put back, nothing left
  // in the stash.
  git(coBase, ["checkout", "-q", "--", "."]);
  write(path.join(coBase, "mine.txt"), "staged part\n");
  git(coBase, ["add", "mine.txt"]);
  write(path.join(coBase, "mine.txt"), "stash me" + String.fromCharCode(10));
  await gitSvc.checkout(coBase, "other", { localChanges: "stash" });
  check("stash: switches, restores the change, leaves no stash behind",
    git(coBase, ["show", ":mine.txt"]) === "staged part" &&
    git(coBase, ["rev-parse", "--abbrev-ref", "HEAD"]) === "other" &&
    fs.readFileSync(path.join(coBase, "mine.txt"), "utf8").trim() === "stash me" &&
    git(coBase, ["stash", "list"]).length === 0);

  git(coBase, ["restore", "--source=HEAD", "--staged", "--worktree", "mine.txt"]);
  // Stash on a change that DOES collide: the switch happens, reapplying conflicts, and
  // the work must be reported as parked rather than silently lost.
  git(coBase, ["checkout", "-q", "--", "."]);
  git(coBase, ["checkout", "-q", "main"]);
  write(path.join(coBase, "shared.txt"), "collides" + String.fromCharCode(10));
  const conflicted = await gitSvc.checkout(coBase, "other", { localChanges: "stash" });
  check("stash: a conflicting reapply is reported, not swallowed",
    conflicted.stashConflict === true, JSON.stringify(conflicted).slice(0, 120));
  check("stash: the work is still in the stash after a conflict",
    git(coBase, ["stash", "list"]).length > 0);
  git(coBase, ["checkout", "-q", "--force", "other"]);
  git(coBase, ["stash", "drop"]);

  // Discard throws tracked edits away - and leaves untracked files alone, which is
  // what --force means and what people expect it NOT to touch.
  git(coBase, ["checkout", "-q", "--", "."]);
  git(coBase, ["checkout", "-q", "main"]);
  write(path.join(coBase, "shared.txt"), "will be thrown away" + String.fromCharCode(10));
  write(path.join(coBase, "untracked.txt"), "not git-managed" + String.fromCharCode(10));
  await gitSvc.checkout(coBase, "other", { localChanges: "discard" });
  check("discard: switches and drops the tracked edit",
    git(coBase, ["rev-parse", "--abbrev-ref", "HEAD"]) === "other" &&
    fs.readFileSync(path.join(coBase, "shared.txt"), "utf8").trim() === "changed on other");
  check("discard: leaves untracked files alone", fs.existsSync(path.join(coBase, "untracked.txt")));

  // ---- adding a remote ---------------------------------------------------
  check("a remote name with a space is rejected before git sees it",
    gitSvc.remoteNameProblem("my remote") !== "");
  check("a normal remote name is accepted", gitSvc.remoteNameProblem("upstream") === "");
  const addBad = await gitSvc.addRemote(coBase, "up stream", "https://x/y.git");
  check("addRemote refuses a bad name", addBad.ok === false, JSON.stringify(addBad));
  const addNoUrl = await gitSvc.addRemote(coBase, "upstream", "");
  check("addRemote refuses an empty URL", addNoUrl.ok === false, JSON.stringify(addNoUrl));
  const added = await gitSvc.addRemote(coBase, "upstream", remote);
  check("addRemote adds a working remote", added.ok === true, added.stderr);
  check("the new remote is listed", (await gitSvc.remotes(coBase)).some((r) => (r.name || r) === "upstream"));
  const probe = await gitSvc.testRemote(coBase, remote);
  check("testRemote reaches a real repository", probe.ok === true, JSON.stringify(probe));

  // ---- the git hook for people who never open this app -------------------
  console.log(String.fromCharCode(10) + "[git hook]");
  const gitHooks = require("../src/main/git-hooks");
  const hookRepo = path.join(tmp, "hookrepo");
  git(tmp, ["init", "-q", "-b", "main", hookRepo]);
  check("absent before it is installed", (await gitHooks.status(hookRepo)).state === "absent");
  const ins = await gitHooks.install(hookRepo);
  check("installs", ins.ok === true, JSON.stringify(ins));
  check("reports itself as installed", (await gitHooks.status(hookRepo)).state === "installed");
  const body = fs.readFileSync(path.join(hookRepo, ".git", "hooks", "pre-commit"), "utf8");
  check("the hook fails open when there is no registry", /rev-parse --verify/.test(body) && /exit 0/.test(body));
  check("the hook says how to bypass it", /--no-verify/.test(body));
  const matchingPass = body.slice(body.indexOf('STAGED='), body.indexOf('[ -n "$CONFLICTS"'));
  check('the hook batches staged-path matching into one registry pass',
    /staged\[\$0\]\s*=\s*1/.test(matchingPass) && /seen\[\$1\]\+\+/.test(matchingPass) &&
      !/while IFS= read -r f/.test(matchingPass) && !/printf '%s\\n' "\$TSV" \| awk/.test(matchingPass),
    matchingPass.slice(0, 240));
  // Someone else's hook is left alone: it may be the thing running their tests.
  fs.writeFileSync(path.join(hookRepo, ".git", "hooks", "pre-commit"), "#!/bin/sh" + String.fromCharCode(10) + "echo theirs" + String.fromCharCode(10));
  check("another hook is recognised as foreign", (await gitHooks.status(hookRepo)).state === "foreign");
  const over = await gitHooks.install(hookRepo);
  check("refuses to overwrite a foreign hook", over.ok === false, JSON.stringify(over));
  await gitHooks.uninstall(hookRepo);
  check("uninstall leaves a foreign hook in place", fs.existsSync(path.join(hookRepo, ".git", "hooks", "pre-commit")));

  // ---- where git ACTUALLY looks for hooks ---------------------------------
  // Both of these used to be written to a path git never reads, and then reported as
  // "installed" - a false assurance, which is worse than not shipping the feature: it
  // replaces the caution the hook exists to create.
  const wtMain = path.join(tmp, 'wtmain');
  git(tmp, ['init', '-q', '-b', 'main', wtMain]);
  git(wtMain, ['config', 'user.email', 'wt@x']);
  git(wtMain, ['config', 'user.name', 'wt']);
  git(wtMain, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const wtLinked = path.join(tmp, 'wtlinked');
  git(wtMain, ['worktree', 'add', '-q', wtLinked]);
  const wtIns = await gitHooks.install(wtLinked);
  check('installs from a linked worktree', wtIns.ok === true, JSON.stringify(wtIns));
  check('the hook lands in the shared hooks dir, not the worktree private one',
    fs.existsSync(path.join(wtMain, '.git', 'hooks', 'pre-commit')), wtIns.path);
  check('a worktree sees it as installed', (await gitHooks.status(wtLinked)).state === 'installed');
  await gitHooks.uninstall(wtLinked);
  check('uninstall from a worktree actually removes it',
    !fs.existsSync(path.join(wtMain, '.git', 'hooks', 'pre-commit')));

  // core.hooksPath (husky, lefthook, most monorepos) makes .git/hooks dead weight.
  const hpRepo = path.join(tmp, 'hookspath');
  git(tmp, ['init', '-q', '-b', 'main', hpRepo]);
  git(hpRepo, ['config', 'core.hooksPath', '.githooks']);
  const hpSt = await gitHooks.status(hpRepo);
  check('a repository with core.hooksPath is not called absent', hpSt.state === 'elsewhere', hpSt.state);
  check('it names the directory git actually uses', /\.githooks/.test(hpSt.hooksPath || ''), hpSt.hooksPath);
  const hpIns = await gitHooks.install(hpRepo);
  check('install refuses rather than writing a file git ignores', hpIns.ok === false, JSON.stringify(hpIns));
  check('nothing was written to .git/hooks', !fs.existsSync(path.join(hpRepo, '.git', 'hooks', 'pre-commit')));

  // ---- the hook, actually run ---------------------------------------------
  // Everything above is about installing it. This runs it, because the interesting
  // failures are in the shell: word-splitting on Unity paths with spaces, and merges.
  const hr = path.join(tmp, 'hookrun');
  git(tmp, ['init', '-q', '-b', 'main', hr]);
  git(hr, ['config', 'user.email', 'hr@x']);
  git(hr, ['config', 'user.name', 'hr']);
  await gitHooks.install(hr);

  // A registry ref carrying one claim by somebody else, on a path with a space in it.
  const mkRegistry = (rows, eol = '\n') => {
    const tsv = ['# path\towner\tmode\tbranch\tupdatedAt\texpiresAt', ...rows].join(eol) + eol;
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: hr, input: tsv, encoding: 'utf8' }).stdout.trim();
    const idxTree = spawnSync('git', ['mktree'], { cwd: hr, input: `100644 blob ${blob}\tlocks.tsv\n`, encoding: 'utf8' }).stdout.trim();
    const root = spawnSync('git', ['mktree'], { cwd: hr, input: `040000 tree ${idxTree}\tindex\n`, encoding: 'utf8' }).stdout.trim();
    const commit = spawnSync('git', ['commit-tree', root, '-m', 'registry'], { cwd: hr, encoding: 'utf8' }).stdout.trim();
    git(hr, ['update-ref', 'refs/remotes/origin/claude-connector', commit]);
  };
  const future = Math.floor(Date.now() / 1000) + 86400;
  const past = Math.floor(Date.now() / 1000) - 86400;
  const claimed = 'Assets/Scenes/Main Menu.unity';
  mkRegistry([`${claimed}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`]);

  const commitAll = (msg) => {
    git(hr, ['add', '-A']);
    return spawnSync('git', ['commit', '-m', msg], { cwd: hr, encoding: 'utf8' });
  };

  write(path.join(hr, claimed), 'scene\n');
  let r = commitAll('touch a claimed scene');
  check('a claimed path WITH A SPACE is blocked', r.status !== 0, (r.stdout || '') + (r.stderr || ''));
  check('the block names the holder', /dani/.test((r.stdout || '') + (r.stderr || '')));

  // The flat index is keyed by path + owner, so several rows for one path are normal.
  // A harmless first row must not mark the path handled before a later real conflict.
  mkRegistry([
    `${claimed}\tdani-lite#1\tlite\tdev\t2026-07-20T00:00:00Z\t${future}`,
    `${claimed}\terin#2\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`,
  ]);
  r = spawnSync('git', ['commit', '-m', 'multi-owner claimed scene'], { cwd: hr, encoding: 'utf8' });
  const multiOwnerOutput = String(r.stdout || '') + String(r.stderr || '');
  check('a harmless first row cannot hide a later whole-file claim',
    r.status !== 0 && /held by erin/.test(multiOwnerOutput), multiOwnerOutput);

  mkRegistry([
    `${claimed}\terin#2\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`,
    `${claimed}\tfrank#3\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`,
  ]);
  r = spawnSync('git', ['commit', '-m', 'duplicate claimed scene'], { cwd: hr, encoding: 'utf8' });
  const duplicateOutput = String(r.stdout || '') + String(r.stderr || '');
  check('multiple conflicting rows print a staged path only once',
    r.status !== 0 && (duplicateOutput.match(/Assets\/Scenes\/Main Menu\.unity/g) || []).length === 1,
    duplicateOutput);

  // A registry blob may be generated by a Windows checkout/tool. Its final numeric field
  // then carries CR, which must not turn a live claim into an accidental fail-open.
  mkRegistry([`${claimed}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`], '\r\n');
  r = spawnSync('git', ['commit', '-m', 'touch a CRLF-registry claim'], { cwd: hr, encoding: 'utf8' });
  check('a CRLF lock registry still blocks the claimed path',
    r.status !== 0, (r.stdout || '') + (r.stderr || ''));

  // The same file, claimed but expired: an abandoned lock must not block anyone forever.
  mkRegistry([`${claimed}\tdani#1\tfile\tdev\t2026-01-01T00:00:00Z\t${past}`]);
  r = commitAll('touch an expired claim');
  check('an expired claim does not block', r.status === 0, (r.stdout || '') + (r.stderr || ''));

  // A file whose NAME merely contains a claimed fragment must not be blocked.
  mkRegistry([`${claimed}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`]);
  write(path.join(hr, 'Assets', 'Scenes', 'Menu.unity'), 'other\n');
  r = commitAll('a different scene');
  check('a similarly named file is not blocked', r.status === 0, (r.stdout || '') + (r.stderr || ''));

  // Deleting or moving a claimed file destroys more work than editing it, and Unity folder
  // reorgs are routine. --diff-filter=ACMR omitted deletions entirely and reported only
  // the destination of a rename, so both went through in silence.
  r = commitAll('keep the tree clean');
  mkRegistry([`${claimed}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`]);
  write(path.join(hr, claimed), 'scene\n');
  spawnSync('git', ['add', '-A'], { cwd: hr, encoding: 'utf8' });
  spawnSync('git', ['commit', '-m', 'seed the claimed scene', '--no-verify'], { cwd: hr, encoding: 'utf8' });

  spawnSync('git', ['rm', '-q', claimed], { cwd: hr, encoding: 'utf8' });
  r = spawnSync('git', ['commit', '-m', 'delete a claimed scene'], { cwd: hr, encoding: 'utf8' });
  check('DELETING a claimed file is blocked', r.status !== 0, (r.stdout || '') + (r.stderr || ''));
  spawnSync('git', ['reset', '-q', '--hard'], { cwd: hr, encoding: 'utf8' });

  spawnSync('git', ['mv', claimed, 'Assets/Scenes/Moved Menu.unity'], { cwd: hr, encoding: 'utf8' });
  r = spawnSync('git', ['commit', '-m', 'move a claimed scene'], { cwd: hr, encoding: 'utf8' });
  check('RENAMING a claimed file is blocked', r.status !== 0, (r.stdout || '') + (r.stderr || ''));
  spawnSync('git', ['reset', '-q', '--hard'], { cwd: hr, encoding: 'utf8' });

  // Force Git to describe a staged destination as C100 / source / destination. The hook's
  // positional parser must consume BOTH paths; treating C like an ordinary one-path status
  // makes the following A/M record become a path and silently misses the destination.
  const copied = 'Assets/Scenes/Copied Menu.unity';
  git(hr, ['config', 'diff.renames', 'copies']);
  fs.copyFileSync(path.join(hr, claimed), path.join(hr, copied));
  write(path.join(hr, claimed), 'scene edited after copy\n');
  git(hr, ['add', '-A']);
  const copyStatus = spawnSync('git', ['diff', '--cached', '--name-status', '-z'], { cwd: hr, encoding: 'utf8' });
  check('the copy fixture is reported as a two-path C record',
    /C\d+\0Assets\/Scenes\/Main Menu\.unity\0Assets\/Scenes\/Copied Menu\.unity\0/.test(copyStatus.stdout || ''),
    JSON.stringify(copyStatus.stdout || ''));
  mkRegistry([`${copied}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`]);
  r = spawnSync('git', ['commit', '-m', 'copy to a claimed scene'], { cwd: hr, encoding: 'utf8' });
  check('COPYING into a claimed file is blocked', r.status !== 0, (r.stdout || '') + (r.stderr || ''));
  spawnSync('git', ['reset', '-q', '--hard'], { cwd: hr, encoding: 'utf8' });
  spawnSync('git', ['config', '--unset', 'diff.renames'], { cwd: hr, encoding: 'utf8' });

  // Merging someone else's work lists every file they touched - including their claims.
  // Blocking there means nobody can ever merge a teammate's asset work.
  git(hr, ['checkout', '-qb', 'theirs']);
  write(path.join(hr, claimed), 'scene from them\n');
  spawnSync('git', ['commit', '-am', 'their edit', '--no-verify'], { cwd: hr, encoding: 'utf8' });
  git(hr, ['checkout', '-q', 'main']);
  write(path.join(hr, 'unrelated.txt'), 'x\n');
  spawnSync('git', ['commit', '-am', 'mine', '--no-verify'], { cwd: hr, encoding: 'utf8' });
  git(hr, ['add', '-A']);
  spawnSync('git', ['commit', '-m', 'mine2', '--no-verify'], { cwd: hr, encoding: 'utf8' });
  const mg = spawnSync('git', ['merge', '--no-ff', '-m', 'merge theirs', 'theirs'], { cwd: hr, encoding: 'utf8' });
  check('merging a teammate\'s claimed work is not blocked', mg.status === 0, (mg.stdout || '') + (mg.stderr || ''));

  // Regression for the Windows process-startup cliff: the old hook launched one awk for
  // every staged path. Hundreds of Unity assets therefore took tens of seconds before Git
  // even began the commit. One registry scan keeps the same workload comfortably bounded.
  const batchCount = 400;
  const batchPaths = Array.from({ length: batchCount }, (_, i) =>
    `Assets/Batch/Scene ${String(i).padStart(3, '0')}.unity`);
  for (const file of batchPaths) write(path.join(hr, file), `scene ${file}\n`);
  mkRegistry([`${batchPaths[batchPaths.length - 1]}\tdani#1\tfile\tdev\t2026-07-20T00:00:00Z\t${future}`]);
  git(hr, ['add', '-A']);
  const batchStarted = Date.now();
  r = spawnSync('git', ['commit', '-m', 'large Unity batch'], { cwd: hr, encoding: 'utf8' });
  const batchMs = Date.now() - batchStarted;
  const batchOutput = String(r.stdout || '') + String(r.stderr || '');
  check('a large staged batch is still checked for claims',
    r.status !== 0 && batchOutput.includes(batchPaths[batchPaths.length - 1]), batchOutput);
  check('400 staged paths use a bounded batched registry pass', batchMs < 8000, `${batchMs} ms`);
  spawnSync('git', ['commit', '-m', 'seed large batch', '--no-verify'], { cwd: hr, encoding: 'utf8' });

  // Fail-open is intentional: a broken/missing local registry must not make Git unusable.
  git(hr, ['update-ref', '-d', 'refs/remotes/origin/claude-connector']);
  write(path.join(hr, claimed), 'registry unavailable\n');
  r = commitAll('work while the registry is unavailable');
  check('a missing registry ref fails open', r.status === 0, (r.stdout || '') + (r.stderr || ''));
});
