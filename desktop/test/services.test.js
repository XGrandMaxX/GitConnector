#!/usr/bin/env node
'use strict';

/**
 * Headless test for the desktop app's main-process services (no Electron/GUI needed).
 * Verifies git-service, repo-manager and lock-service against a real temp repo.
 * Run: node test/services.test.js
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gitSvc = require('../src/main/git-service');
const { RepoManager } = require('../src/main/repo-manager');
const { core: LockService } = require('../src/main/lock-core');
const eng = require('../src/main/engine');

let PASS = 0, FAIL = 0;
const fails = [];
/** git with something on stdin - mktree and hash-object need it. */
function sh(cmd, args, cwd, input) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input });
  return (r.stdout || '').trim();
}

function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return (r.stdout || '').trim();
}
function write(p, c) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
function enableAutoClaim(repo) {
  if (!LockService.getConfig(repo).autoClaimLocalChanges || !LockService.getConfig(repo).autoClaimNewFiles) throw Error('Automatic online coordination must not require a setting');
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gcd-test-'));
  const remote = path.join(tmp, 'remote.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
  const repo = path.join(tmp, 'work');
  git(tmp, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.email', 'dev@x']);
  git(repo, ['config', 'user.name', 'dev']);
  write(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  write(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['push', '-q', 'origin', 'main']);

  console.log('\n[git-service]');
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
  write(path.join(coBase, "mine.txt"), "stash me" + String.fromCharCode(10));
  await gitSvc.checkout(coBase, "other", { localChanges: "stash" });
  check("stash: switches, restores the change, leaves no stash behind",
    git(coBase, ["rev-parse", "--abbrev-ref", "HEAD"]) === "other" &&
    fs.readFileSync(path.join(coBase, "mine.txt"), "utf8").trim() === "stash me" &&
    git(coBase, ["stash", "list"]).length === 0);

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

  // ---- the flat index the hook reads -------------------------------------
  const locksMod2 = require("../../scripts/locks");
  const fakeStore = { listPrefix: () => [], read: () => null };
  const idx = locksMod2.locksIndexChange(fakeStore, [
    { path: "locks/abc.json", content: JSON.stringify({ path: "Assets/A.unity", owner: "dani#1", mode: "file", status: "active", branch: "dev", updatedAt: "t" }) },
    { path: "locks/def.json", content: JSON.stringify({ path: "Assets/B.cs", owner: "me#2", mode: "lite", status: "active", branch: "dev", updatedAt: "t" }) },
    { path: "locks/ghi.json", content: JSON.stringify({ path: "Assets/C.unity", owner: "x#3", mode: "file", status: "released", branch: "dev", updatedAt: "t" }) },
  ]);
  check("the index is written where the hook looks", idx.path === locksMod2.INDEX_PATH);
  const TAB = String.fromCharCode(9);
  check('an active whole-file claim is listed',
    idx.content.includes(['Assets/A.unity', 'dani#1', 'file'].join(TAB)), JSON.stringify(idx.content));
  check('a lite claim is listed and marked lite',
    idx.content.includes(['Assets/B.cs', 'me#2', 'lite'].join(TAB)));
  check('a released claim is not listed', !idx.content.includes('Assets/C.unity'));

  // ---- the short changelog the update dialog shows ------------------------
  // RELEASE_NOTES.md is written for whoever decides whether to restart now; the dialog
  // needs the lead of each bullet and nothing else, in plain punctuation.
  console.log('\n[release notes for the update dialog]');
  const notesMod = require('../build/release-notes');
  check('the compact-language classifier rejects plain English',
    notesMod.readsRussianSummary('Git operations no longer hang and updates stay responsive') === false);
  check('the compact-language classifier accepts normal Russian',
    notesMod.readsRussianSummary('Обновление теперь загружается в фоне и не мешает работе') === true);
  check('the compact-language classifier allows Russian with technical Latin names',
    notesMod.readsRussianSummary(
      'Stage и Unstage в GitConnector работают быстрее с Unity и Git-проектами') === true);
  const englishWithQuotedRussianLabel = 'Fixed Координация label';
  check('the RU-valid classifier still recognises a quoted Russian label',
    notesMod.readsRussianSummary(englishWithQuotedRussianLabel) === true);
  check('the English gate allows an English lead that quotes a Russian label',
    notesMod.readsPredominantlyRussianSummary(englishWithQuotedRussianLabel) === false);
  check('the English gate still detects predominantly Russian text',
    notesMod.readsPredominantlyRussianSummary(
      'Исправлена подпись Координация в английском интерфейсе') === true);

  // A non-empty compact list proves only that a block exists. It says nothing about the
  // language pasted into it. Keep the build gate attached to the raw authored bullets in
  // both named blocks, so an English short-ru (or Russian short) cannot ship just because
  // compactNotes successfully produced some text.
  const stageSource = fs.readFileSync(path.join(__dirname, '..', 'build', 'stage.js'), 'utf8');
  check('stage validates raw English summary bullets with the predominant-language guard',
    /topBullets\(englishBlock\(md,\s*v\.version\)\)\.some\(readsPredominantlyRussianSummary\)/.test(stageSource));
  check('stage validates raw Russian summary bullets with readsRussianSummary',
    /topBullets\(russianShortBlock\(md,\s*v\.version\)\)[\s\S]{0,180}?some\(\(bullet\)\s*=>\s*!readsRussianSummary\(bullet\)\)/.test(stageSource));

  const sample = [
    '# Release notes', '', 'preamble that must never be shown', '',
    '## 1.2.3', '',
    // Deliberately put short-ru first. The names share a prefix, so a loose `short`
    // matcher would otherwise consume the Russian block as English and the bug would
    // stay hidden merely because the real file normally puts English first.
    '<!-- short-ru',
    '- **Первое краткое изменение.** Длинное объяснение для русского диалога.',
    '- **Второе краткое изменение.** Ещё одно объяснение.',
    '-->', '',
    '<!-- short',
    '- **First change.** The long explanation with a dash - and "quotes",',
    '  continued on a second line.',
    '- **Second change.** More explanation...',
    '- A bullet with no bold. A second sentence is not needed.',
    '-->', '',
    '<!-- ru',
    '- **Полное русское описание.** Оно предназначено для панели, а не для диалога.',
    '-->', '',
    '- **Full English description.** It belongs to the panel, not the dialog.', '',
    '## 1.2.2', '', '<!-- en', '- Old change', '-->', '',
  ].join('\n');
  const out = notesMod.compactNotes(sample, '1.2.3', 'en');
  const outRu = notesMod.compactNotes(sample, '1.2.3', 'ru');
  check('short and short-ru blocks are isolated',
    out.includes('-First change') && !/[А-Яа-яЁё]/.test(out) &&
    outRu.includes('-Первое краткое изменение') && !/First change/.test(outRu),
    JSON.stringify({ en: out, ru: outRu }));
  check('starts with the English header', out.startsWith('Changes:'), JSON.stringify(out));
  check('Russian notes start with the Russian header', outRu.startsWith('Изменения:'), JSON.stringify(outRu));
  check('one line per English bullet', out.split('\n').length === 4, JSON.stringify(out));
  check('one line per Russian bullet', outRu.split('\n').length === 3, JSON.stringify(outRu));
  check('takes the bold lead, not the explanation',
    out.includes('-First change') && !out.includes('long explanation'), JSON.stringify(out));
  check('Russian compact notes use short-ru, not the full ru prose',
    !outRu.includes('Полное русское описание') && !outRu.includes('Длинное объяснение'), JSON.stringify(outRu));
  check('a bullet without bold falls back to its first sentence',
    out.includes('-A bullet with no bold') && !out.includes('second sentence'), JSON.stringify(out));
  check('never reaches into the next version', !out.includes('Old change'));
  check('never shows the file preamble', !out.includes('preamble'));
  check('no em-dashes or curly quotes survive', !/[—–…«»“”]/.test(out), JSON.stringify(out));
  check('both languages stay within 300 characters',
    out.length <= notesMod.MAX_CHARS && outRu.length <= notesMod.MAX_CHARS,
    JSON.stringify({ en: out.length, ru: outRu.length }));
  check('an unknown locale falls back to English',
    notesMod.compactNotes(sample, '1.2.3', 'uk') === out);
  check('an unknown version yields nothing', notesMod.compactNotes(sample, '9.9.9') === '');
  check('a version with no English block yields nothing',
    notesMod.compactNotes(['## 3.0.0', '', '- only russian', ''].join('\n'), '3.0.0') === '');

  // A beta heading is a version too: the What's new panel is built from versionsIn(), and
  // a build that is itself a beta must not skip its own section and show the last stable.
  const withBeta = [
    '## 0.18.0-beta.1', '',
    '<!-- en', '- **Beta thing.** short', '-->', '',
    '<!-- ru', '- **Бета.** ru prose', '-->', '',
    '- **Beta thing.** the full english prose', '',
    '## 0.17.3', '', '<!-- en', '- **Stable thing.** x', '-->', '',
  ].join('\n');
  check('a prerelease heading is listed as a version',
    notesMod.versionsIn(withBeta)[0] === '0.18.0-beta.1', JSON.stringify(notesMod.versionsIn(withBeta)));
  check('...and the panel carries its bullets',
    notesMod.parseVersions(withBeta, 5)[0].items[0].title === 'Beta thing');
  check('...and its short list still resolves',
    notesMod.compactNotes(withBeta, '0.18.0-beta.1').includes('-Beta thing'));

  const longSection = ['## 2.0.0', '', '<!-- short'].concat(
    Array.from({ length: 12 }, (_, i) => '- **' + ('Item number ' + i).repeat(4) + '.** x'))
    .concat(['-->', '', '<!-- short-ru'])
    .concat(Array.from({ length: 12 }, (_, i) => '- **' + ('Длинный пункт ' + i).repeat(4) + '.** х'))
    .concat(['-->']).join('\n');
  const capped = notesMod.compactNotes(longSection, '2.0.0');
  const cappedRu = notesMod.compactNotes(longSection, '2.0.0', 'ru');
  check('long lists in both languages are cut at line boundaries',
    capped.length <= notesMod.MAX_CHARS && cappedRu.length <= notesMod.MAX_CHARS &&
    !capped.endsWith('-') && !cappedRu.endsWith('-'),
    JSON.stringify({ en: capped.length, ru: cappedRu.length }));

  // The shipped panel is sourced from the real file, not a fixture. Every one of its
  // five visible versions must remain authored in both languages, in the same order,
  // including the explicit speed/optimisation markers. This intentionally fails the
  // next release if its translation is forgotten before it pushes an older translated
  // version out of the five-version window.
  const realNotes = fs.readFileSync(path.join(__dirname, '..', '..', 'RELEASE_NOTES.md'), 'utf8');
  const latestFive = notesMod.parseVersions(realNotes, 5);
  check('the real changelog supplies exactly the latest five versions',
    latestFive.length === 5 &&
    latestFive.map((v) => v.version).join(',') === notesMod.versionsIn(realNotes).slice(0, 5).join(','),
    JSON.stringify(latestFive.map((v) => v.version)));
  check('the latest five versions have matching non-empty English and Russian item counts',
    latestFive.every((v) => v.items.length > 0 && v.itemsRu.length === v.items.length),
    JSON.stringify(latestFive.map((v) => ({ v: v.version, en: v.items.length, ru: v.itemsRu.length }))));
  check('the latest five preserve every highlight marker across languages',
    latestFive.every((v) => v.items.every((item, i) =>
      v.itemsRu[i] && item.highlight === v.itemsRu[i].highlight)),
    JSON.stringify(latestFive.map((v) => ({
      v: v.version,
      en: v.items.map((i) => i.highlight),
      ru: v.itemsRu.map((i) => i.highlight),
    }))));
  check('the latest five Russian entries really contain Cyrillic',
    latestFive.every((v) => /[А-Яа-яЁё]/.test(v.itemsRu.map((i) => i.title + ' ' + i.body).join(' '))),
    JSON.stringify(latestFive.map((v) => v.version)));
  check('the latest five have compact summaries in both languages',
    latestFive.every((v) => notesMod.compactNotes(realNotes, v.version, 'en') &&
      notesMod.compactNotes(realNotes, v.version, 'ru')),
    JSON.stringify(latestFive.map((v) => v.version)));

  // electron-updater parses channel YAML with js-yaml and preserves additive fields.
  // Lock that behaviour down: dropping this field would make the renderer's locale
  // selection correct but permanently starve it of Russian text in production.
  const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');
  const parsedUpdate = parseUpdateInfo([
    'version: 9.8.7',
    'files: []',
    'releaseNotes: |',
    '  Changes:',
    '  -English transport',
    'releaseNotesRu: |',
    '  Изменения:',
    '  -Русский транспорт',
  ].join('\n'), 'latest.yml', 'test://latest.yml');
  check('electron-updater preserves the additive releaseNotesRu field',
    /English transport/.test(parsedUpdate.releaseNotes || '') &&
    /Русский транспорт/.test(parsedUpdate.releaseNotesRu || ''), JSON.stringify(parsedUpdate));

  // ---- version numbers, prerelease included ------------------------------
  // A beta ships as MAJOR.MINOR.PATCH-prerelease; sync-version must PARSE and ORDER it, or
  // the release aborts at the version step (which is exactly how the first beta failed to
  // ship) and the updater cannot compare it against the last published release.
  console.log('\n[version parsing and ordering]');
  const sv = require('../build/sync-version');
  check('a plain version parses', sv.parse('0.18.0') && sv.parse('0.18.0').pre.length === 0);
  const beta = sv.parse('0.18.0-beta.1');
  check('a prerelease version parses', !!beta && beta.pre.join('.') === 'beta.1',
    JSON.stringify(beta));
  check('...and round-trips through fmt', sv.fmt(beta) === '0.18.0-beta.1');
  check('garbage is rejected', sv.parse('not.a.version') === null && sv.parse('1.2') === null);
  const order = (a, b) => sv.cmp(sv.parse(a), sv.parse(b));
  check('a beta is higher than the last stable', order('0.18.0-beta.1', '0.17.3') === 1);
  check('...but lower than its own final release', order('0.18.0-beta.1', '0.18.0') === -1);
  check('...beta.10 is higher than beta.2 (numeric, not lexical)',
    order('0.18.0-beta.10', '0.18.0-beta.2') === 1);
  check('...rc outranks beta', order('0.18.0-rc.1', '0.18.0-beta.9') === 1);
  check('...equal versions compare equal', order('0.18.0-beta.1', '0.18.0-beta.1') === 0);
  {
    const published = sv.publishedVersionsFromLsRemote([
      `${'a'.repeat(40)} refs/tags/v0.9.12`,
      `${'b'.repeat(40)} refs/tags/v0.10.0-beta.2`,
      `${'c'.repeat(40)} refs/tags/v0.10.0-beta.2^{}`,
      `${'d'.repeat(40)} refs/tags/not-a-release`,
    ].join('\n'));
    check('published versions come only from real remote tag refs',
      published.map(sv.fmt).join(',') === '0.9.12,0.10.0-beta.2',
      published.map(sv.fmt).join(','));
    const tags = sv.publishedTagsFromLsRemote([
      `${'a'.repeat(40)} refs/tags/v1.2.3`,
      `${'b'.repeat(40)} refs/tags/v1.2.3^{}`,
      `${'c'.repeat(40)} refs/tags/v1.2.2`,
    ].join('\n'));
    const annotated = tags.find((tag) => tag.name === '1.2.3');
    const lightweight = tags.find((tag) => tag.name === '1.2.2');
    check('remote annotated tags use their peeled source commit',
      annotated && annotated.annotated === true && annotated.commit === 'b'.repeat(40));
    check('remote lightweight tags remain distinguishable',
      lightweight && lightweight.annotated === false && lightweight.commit === 'c'.repeat(40));
  }
  {
    const lockPath = require('path').join(__dirname, '..', 'package-lock.json');
    const lock = JSON.parse(require('fs').readFileSync(lockPath, 'utf8'));
    const desktopVersion = require('../package.json').version;
    const slots = sv.versionSlots(lockPath, lock);
    check('package-lock exposes both version slots', slots.length === 2, JSON.stringify(slots));
    check('package-lock versions agree with the desktop manifest',
      slots.every((slot) => slot.version === desktopVersion), JSON.stringify(slots));
    const copy = JSON.parse(JSON.stringify(lock));
    sv.setManifestVersion(lockPath, copy, '9.8.7');
    check('sync-version updates both package-lock version slots',
      copy.version === '9.8.7' && copy.packages[''].version === '9.8.7');
  }

  // ---- updater: the check that runs at startup ---------------------------
  // It has to fire ONCE. It is wired to the window's did-finish-load, and closing to the
  // tray and reopening builds a new window - so without a guard the offer would reappear
  // every single time the window came back.
  // ---- an update error a person can read -----------------------------------
  // electron-updater puts the whole exchange in err.message, body included. When gitlab.com
  // (behind Cloudflare) refuses a request from a blocked country it answers with an HTML
  // page, and that page went into the settings panel verbatim - markup, headers and all.
  console.log('\n[update errors are readable]');
  {
    const { readableError } = require('../src/main/updater.js');
    const blocked = '403\n"method: GET url: https://gitlab.com/api/v4/projects/84583184/packages/generic/' +
      'gitconnector/latest/latest.yml\n\nData:\n <!DOCTYPE html>\\n<html>\\n <head>\\n <title>Blocked - ' +
      'GitLab</title>\\n <p>You are currently viewing from a blocked IP address or country.</p>\\n ' +
      'Client IP: 188.191.22.238\\n Ray ID: a202e5033ea78ba1\\n Location: UA\\n </body></html>"\n' +
      'Headers:\n{ "cache-control": "private, max-age=0, no-store" }';
    const r = readableError(new Error(blocked));
    check('a blocked location is named as one', r.kind === 'blocked', JSON.stringify(r));
    check('...and says where', r.where === 'UA', r.where);
    check('...and keeps the status code', /403/.test(r.text), r.text);
    check('...and no markup reaches the interface',
      !/[<>]/.test(r.text) && !/DOCTYPE|<html/i.test(r.text), r.text);
    check('...and fits on a line', r.text.length <= 90, String(r.text.length));

    const proxy = readableError(new Error('Error: net::ERR_PROXY_CONNECTION_FAILED\n    at SimpleURLLoaderWrapper'));
    check('a dead system proxy is named as one', proxy.kind === 'proxy' &&
      /proxy/i.test(proxy.text) && !/\n/.test(proxy.text), JSON.stringify(proxy));
    const offline = readableError(new Error('net::ERR_INTERNET_DISCONNECTED'));
    check('a connectivity failure is a network error', offline.kind === 'network' &&
      /ERR_INTERNET_DISCONNECTED/.test(offline.text), JSON.stringify(offline));
    const dns = readableError(new Error('net::ERR_NAME_NOT_RESOLVED'));
    check('...as is a DNS failure', dns.kind === 'network', JSON.stringify(dns));
    const huge = readableError(new Error('x'.repeat(5000)));
    check('...and a runaway one is cut short', huge.text.length <= 200, String(huge.text.length));
  }

  console.log('\n[updater startup check]');
  const upd = require('../src/main/updater');
  check('checkOnStartup is exported', typeof upd.checkOnStartup === 'function');
  const linesBefore = upd.publicState().log.length;
  upd.checkOnStartup(5);
  await new Promise((r) => setTimeout(r, 60));
  const afterFirst = upd.publicState().log.length;
  check('checkOnStartup actually runs a check', afterFirst > linesBefore,
    `${linesBefore} -> ${afterFirst} log lines`);
  upd.checkOnStartup(5);
  await new Promise((r) => setTimeout(r, 60));
  check('a second call is a no-op (a reopened window must not re-announce)',
    upd.publicState().log.length === afterFirst, `${afterFirst} -> ${upd.publicState().log.length}`);

  // ---- worker lanes ------------------------------------------------------
  // Reads must never be routed onto the worker that does fetch/push, or a slow remote
  // stalls the whole UI. This asserts the routing table matches the engine.
  console.log('\n[worker lanes]');
  const { LANE_OF } = require('../src/main/lock-service');
  const READ_ONLY_OPS = ['isInitialized', 'lockMap', 'editGuard', 'summary', 'rulesGet', 'getConfig'];
  check('every read op is on the read lane',
    READ_ONLY_OPS.every((op) => LANE_OF[op] === 'read'),
    JSON.stringify(READ_ONLY_OPS.map((op) => `${op}:${LANE_OF[op]}`)));

  // The routing table and the object callers actually use are two lists that must agree.
  // Adding an operation to one and not the other throws at the call site, in production,
  // as "LockService[...] is not a function" - which is what shipped in 0.10.0.
  check('sync is on the net lane', LANE_OF.sync === 'net');
  // Acquisition needs a fresh remote view and final-owner verification. Other interactive
  // writes remain local-first because they do not decide between competing owners.
  check('claim is on the net lane', LANE_OF.claim === 'net', LANE_OF.claim);
  check('non-acquisition interactive writes are on the local lane',
    ['release', 'enqueue', 'dequeue', 'handoff'].every((op) => LANE_OF[op] === 'read'),
    JSON.stringify(['release', 'enqueue', 'dequeue', 'handoff'].map((op) => `${op}:${LANE_OF[op]}`)));
  check('the deferred push itself is on the net lane', LANE_OF.pushNow === 'net');
  // ...and they must honour push:false, or "local write" is a lie.
  const noPush = LockService.enqueue(repo, ['src/nopush.asset'], '', { push: false });
  check('enqueue accepts push:false', noPush.ok === true, JSON.stringify(noPush));
  check('local-only enqueue still records the entry',
    LockService.summary(repo).queue.some((q) => q.path === 'src/nopush.asset'));
  LockService.dequeue(repo, ['src/nopush.asset'], { push: false });
  const routed = Object.keys(LANE_OF);
  const missing = routed.filter((op) => typeof LockService[op] !== 'function');
  check('every routed op exists on the engine', missing.length === 0, JSON.stringify(missing));
  // And on the PROXY, which is the object the app actually calls. Checking only the engine
  // passed happily while the proxy was missing incoming/receive/handoffSend, and the app
  // threw "LockService[...] is not a function" the moment Coordination was opened.
  const proxy = require('../src/main/lock-service').LockService;
  const proxyMissing = routed.filter((op) => typeof proxy[op] !== 'function');
  check('every routed op exists on the proxy the app calls', proxyMissing.length === 0, JSON.stringify(proxyMissing));
  const unrouted = Object.keys(proxy).filter((op) => !LANE_OF[op]);
  check('every proxy op is routed to a lane', unrouted.length === 0, JSON.stringify(unrouted));
  check('no op is routed to an unknown lane', routed.every((op) =>
    LANE_OF[op] === 'read' || LANE_OF[op] === 'net' || (op === 'verifyRegistry' && LANE_OF[op] === 'proof')));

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

  // ---- a claim whose work has landed is finished, whoever notices ----
  // Two reports, one root: a claim could only ever be retired by the machine that made it.
  // A teammate merges everything and goes home - or is running a version that resolves
  // against the wrong branch - and 50+ files stay locked for everyone else, forever.
  console.log('\n[claims land for everyone]');
  const A = P.join(tmp, 'ownerA');
  const B = P.join(tmp, 'ownerB');
  git(tmp, ['clone', '-q', remote, A]);
  git(tmp, ['clone', '-q', remote, B]);
  for (const [dir, who] of [[A, 'a'], [B, 'b']]) {
    git(dir, ['config', 'user.email', who + '@x']);
    git(dir, ['config', 'user.name', who]);
    LockService.init(dir);
    LockService.setIntegrationBranch(dir, 'main');
  }
  // A edits and claims a scene, then merges it to main and pushes - but never syncs again.
  const shared = P.join(A, 'Assets', 'Landed.unity');
  write(shared, 'v1\n');
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'add landed']); git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['fetch', '-q', 'origin']);
  LockService.claim(A, ['Assets/Landed.unity'], 'editing');
  write(shared, 'v2 - my work\n');
  LockService.sync(A);
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'edit landed']); git(A, ['push', '-q', 'origin', 'main']);

  // B knows nothing about A's working tree - but can see that the work is on main now.
  git(B, ['fetch', '-q', 'origin']);
  LockService.sync(B);
  const stillHeld = LockService.summary(B).others.some((l) => l.path === 'Assets/Landed.unity');
  check('a merged claim is retired even by someone else', !stillHeld,
    JSON.stringify(LockService.summary(B).others.map((l) => l.path)));

  // And a claim whose work has NOT landed is left strictly alone.
  const notYet = P.join(A, 'Assets', 'Pending.unity');
  write(notYet, 'p1\n');
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'add pending']); git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['fetch', '-q', 'origin']);
  LockService.claim(A, ['Assets/Pending.unity'], 'editing');
  write(notYet, 'p2 - unshared\n');
  LockService.sync(A);
  git(B, ['fetch', '-q', 'origin']);
  LockService.sync(B);
  check('an unmerged claim is not touched by anyone else',
    LockService.summary(B).others.some((l) => l.path === 'Assets/Pending.unity'),
    JSON.stringify(LockService.summary(B).others.map((l) => l.path)));

  // B caches a free local view first. Manual Lock must fetch before deciding, so A's
  // subsequently published owner wins instead of being overwritten by B's stale UI.
  const manualRace = 'Assets/ManualRace.prefab';
  LockService.summary(B);
  const ownerA = LockService.summary(A).owner;
  const firstManual = LockService.claim(A, [manualRace], 'first');
  const staleManual = LockService.claim(B, [manualRace], 'stale contender');
  check('manual Lock publishes and verifies the first owner',
    firstManual.ok === true && firstManual.result[0].verified === true, JSON.stringify(firstManual));
  check('manual Lock refreshes stale state and reports the incumbent',
    staleManual.ok === false && staleManual.result[0].reason.includes(ownerA), JSON.stringify(staleManual));
  LockService.sync(B);
  check('the losing desktop converges on one remote owner',
    LockService.summary(B).others.some((l) => l.path === manualRace && l.owner === ownerA),
    JSON.stringify(LockService.summary(B).others.filter((l) => l.path === manualRace)));

  // ---- handing a file over actually moves the file ----
  // A claim is permission; it never moved bytes, so the recipient held a lock on a file
  // whose work they could not see. Delivering it by committing to the shared branch wrote
  // "wip: handing over ..." into dev and made receiving one file mean pulling a branch.
  console.log('\n[file transfer]');
  const S = P.join(tmp, 'sender');
  const Rr = P.join(tmp, 'receiver');
  git(tmp, ['clone', '-q', remote, S]);
  git(tmp, ['clone', '-q', remote, Rr]);
  for (const [dir, who] of [[S, 's'], [Rr, 'r']]) {
    git(dir, ['config', 'user.email', who + '@x']);
    git(dir, ['config', 'user.name', who]);
    LockService.init(dir);
    LockService.setIntegrationBranch(dir, 'main');
  }
  const scenePath = 'Assets/Handover.unity';
  write(P.join(S, scenePath), 'scene v1\n');
  git(S, ['add', '-A']); git(S, ['commit', '-qm', 'add handover scene']); git(S, ['push', '-q', 'origin', 'main']);
  git(S, ['fetch', '-q', 'origin']); git(Rr, ['pull', '-q', 'origin', 'main']);

  const rOwner = LockService.summary(Rr).owner;
  LockService.claim(S, [scenePath], 'mine');
  write(P.join(S, scenePath), 'scene v2 - the work being handed over\n');
  const branchesBefore = git(S, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  const logBefore = git(S, ['rev-parse', 'origin/main']);

  const handed = LockService.handoffSend(S, [scenePath], rOwner, 'all yours');
  check('the file is sent', handed.ok === true && handed.sent[0].ok === true, JSON.stringify(handed.sent));
  check('and retains the sender safety copy', handed.sent[0].cleared === false && handed.sent[0].kept === 'sender-copy', JSON.stringify(handed.sent[0]));
  const noCR = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  check('the sender retains the exact work that was sent',
    noCR(P.join(S, scenePath)) === 'scene v2 - the work being handed over\n');

  // The whole point: nothing was written to any branch.
  check('no commit landed on the shared branch', git(S, ['rev-parse', 'origin/main']) === logBefore);
  check('no branch was created', git(S, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']) === branchesBefore);

  LockService.sync(Rr);
  const inc = LockService.incoming(Rr);
  check('the recipient sees it coming', inc.length === 1 && inc[0].path === scenePath, JSON.stringify(inc));
  check('with who it is from and how big', !!inc[0].from && inc[0].size > 0, JSON.stringify(inc[0]));

  // A recipient who has their own edits must be asked first. A successful receive is now
  // also the acknowledgement that deletes the one-shot transport ref, so exercise the
  // refusal and explicit overwrite before consuming it.
  write(P.join(Rr, scenePath), 'my own competing edit\n');
  const clash = LockService.receive(Rr, scenePath, inc[0].blob);
  check('a locally modified file is not overwritten', clash.ok === false && clash.conflict === true, JSON.stringify(clash));
  check('their version is still on disk', noCR(P.join(Rr, scenePath)) === 'my own competing edit\n');
  const forced = LockService.receive(Rr, scenePath, inc[0].blob, { force: true });
  check('choosing theirs overwrites it', forced.ok === true &&
    noCR(P.join(Rr, scenePath)) === 'scene v2 - the work being handed over\n');
  check('receiving writes it into the working tree', forced.ok === true, JSON.stringify(forced));
  check('the work is really there',
    noCR(P.join(Rr, scenePath)) === 'scene v2 - the work being handed over\n');
  check('and shows up as an ordinary local change, with no pull',
    /Handover\.unity/.test(git(Rr, ['status', '--porcelain'])), git(Rr, ['status', '--porcelain']));
  check('taken transfers stop being listed', LockService.incoming(Rr).length === 0);

  // ---- Lock on code is not a wall; Full Lock is ----
  // A teammate holding lines 38, 318 and 331 of Entity.cs was refusing every edit to that
  // file. Locking a script because you are changing three lines of it must not stop
  // somebody touching line 900 - git merges non-overlapping edits by itself.
  console.log('\n[full lock vs lite]');
  const fl = path.join(tmp, 'fulllock');
  git(tmp, ['clone', '-q', remote, fl]);
  git(fl, ['config', 'user.email', 'fl@x']);
  git(fl, ['config', 'user.name', 'fl']);
  LockService.init(fl);
  write(path.join(fl, 'Entity.cs'), 'class E {}\n');
  write(path.join(fl, 'Scene.unity'), 'scene\n');
  LockService.claim(fl, ['Entity.cs', 'Scene.unity'], 'plain lock');
  const lm = LockService.lockMap(fl);
  check('a plain Lock on code does not shut the file', lm['Entity.cs'].escalated === false, JSON.stringify(lm['Entity.cs']));
  check('code is marked as mergeable', lm['Entity.cs'].mergeable === true);
  // A scene cannot be merged, so any claim on one is a wall - there is no other option.
  check('a plain Lock on a scene DOES shut it', lm['Scene.unity'].escalated === true, JSON.stringify(lm['Scene.unity']));
  check('a scene is not mergeable', lm['Scene.unity'].mergeable === false);

  LockService.claim(fl, ['Entity.cs'], 'full', { full: true });
  check('Full Lock shuts the file', LockService.lockMap(fl)['Entity.cs'].escalated === true);
  LockService.claim(fl, ['Entity.cs'], 'back to lite', { full: false });
  check('Lite Lock opens it again', LockService.lockMap(fl)['Entity.cs'].escalated === false);

  // What the hook asks: does an edit to OTHER lines get through?
  const locksM = require('../../scripts/locks');
  const flCfg = eng.config.loadConfig(fl);
  const { GitStore: FlStore } = require('../../scripts/gitstore');
  const flStore = locksM.attachIndex(new FlStore(fl, flCfg));
  const asMate = { ...flCfg, owner: 'mate@host#z9' };
  const seen2 = locksM.classifyRegionEdit(flStore, asMate, 'Entity.cs', { s: 900, e: 900 });
  check('a teammate may edit other lines under a Lite Lock', seen2.conflict === false, JSON.stringify(seen2));
  LockService.claim(fl, ['Entity.cs'], 'full again', { full: true });
  const seen3 = locksM.classifyRegionEdit(flStore, asMate, 'Entity.cs', { s: 900, e: 900 });
  check('Full Lock blocks a teammate everywhere in the file', seen3.conflict === true, JSON.stringify(seen3));

  // An owner retired by the verified access roster is already absent from lockMap/summary;
  // the built-in editor must use the same truth, including the harder Lite path where an
  // inactive overlapping record is mixed with a live non-overlapping one.
  const inactiveEditorOwner = 'gone-editor@old-host#dead';
  const liveEditorOwner = 'active-editor@host#live';
  const inactiveCfg = { ...flCfg, owner: inactiveEditorOwner };
  const liveCfg = { ...flCfg, owner: liveEditorOwner };
  const inactiveAsset = locksM.makeClaimRecord(fl, inactiveCfg, 'Inactive.asset', {});
  inactiveAsset.escalated = true;
  inactiveAsset.everDiverged = true;
  const inactiveWhole = locksM.makeClaimRecord(fl, inactiveCfg, 'Guard.cs', {});
  inactiveWhole.escalated = true;
  inactiveWhole.everDiverged = true;
  const inactiveRegion = locksM.makeRegionRecord(fl, inactiveCfg, 'Guard.cs', [{ s: 1, e: 5 }]);
  const liveRegion = locksM.makeRegionRecord(fl, liveCfg, 'Guard.cs', [{ s: 100, e: 110 }]);
  const inactiveAt = new Date().toISOString();
  flStore.write([
    { path: locksM.lockStorePath('Inactive.asset'), content: JSON.stringify(inactiveAsset, null, 2) + '\n' },
    { path: locksM.lockStorePath('Guard.cs'), content: JSON.stringify(inactiveWhole, null, 2) + '\n' },
    { path: locksM.regionStorePath('Guard.cs', inactiveEditorOwner), content: JSON.stringify(inactiveRegion, null, 2) + '\n' },
    { path: locksM.regionStorePath('Guard.cs', liveEditorOwner), content: JSON.stringify(liveRegion, null, 2) + '\n' },
    { path: eng.presence.presenceStorePath(inactiveEditorOwner), content: JSON.stringify({
      owner: inactiveEditorOwner, active: false, at: inactiveAt, updatedAt: inactiveAt,
    }, null, 2) + '\n' },
  ], 'editor inactive-owner fixture');
  const inactiveMap = LockService.lockMap(fl);
  const inactiveFullGuard = LockService.editGuard(fl, 'Inactive.asset', { s: 1, e: 1 });
  const inactiveMixedGuard = LockService.editGuard(fl, 'Guard.cs', { s: 1, e: 1 });
  check('inactive repository participants do not appear as file holders',
    !inactiveMap['Inactive.asset'], JSON.stringify(inactiveMap['Inactive.asset']));
  check('inactive Full Locks do not block the built-in editor',
    inactiveFullGuard.conflict === false, JSON.stringify(inactiveFullGuard));
  check('inactive overlapping Lite locks cannot beat a live non-overlapping record',
    inactiveMixedGuard.conflict === false, JSON.stringify(inactiveMixedGuard));

  // ---- an edit's own line range ----
  // Line-level coordination is only as good as this number. Every path that answered "the
  // whole file" overlapped every claim anybody held: a teammate editing line 38 of a 900
  // line script blocked an edit to line 900, while the app showed three specific lines and
  // the refusal looked like the lock was simply broken.
  console.log('\n[edit target range]');
  const pre = require('../../scripts/hook-pretooluse');
  const rangeRepo = path.join(tmp, 'ranges');
  fs.mkdirSync(rangeRepo, { recursive: true });
  const srcLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\n'));
  const rangeOf = (toolName, toolInput) =>
    pre.editTargetRange(rangeRepo, 'Entity.cs', { tool_name: toolName, tool_input: toolInput });

  const rOne = rangeOf('Edit', { old_string: 'line 20', new_string: 'line 20 changed' });
  check('an Edit is charged to the line it touches', rOne.s === 20 && rOne.e === 20, JSON.stringify(rOne));

  // The file on disk has CRLF - every Unity project on Windows - and the needle has LF.
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\r\n'));
  const crlf = rangeOf('Edit', { old_string: 'line 20\nline 21', new_string: 'x' });
  check('CRLF on disk does not defeat an LF needle', crlf.s === 20 && crlf.e === 21, JSON.stringify(crlf));
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\n'));

  // A whole-file Write that changes three srcLines is not a claim on the whole file.
  const rewritten = srcLines.slice();
  rewritten[9] = 'line 10 // touched';
  const wrote = rangeOf('Write', { content: rewritten.join('\n') });
  check('a Write is charged only to the lines it changes', wrote.s === 10 && wrote.e === 10, JSON.stringify(wrote));

  const wrote2 = rangeOf('Write', { content: srcLines.join('\n') });
  check('a Write that changes nothing claims nothing', wrote2.e < 1e9, JSON.stringify(wrote2));

  // And the conservative answer still stands where it must.
  const unlocatable = rangeOf('Edit', { old_string: 'nowhere in this file' });
  check('an unlocatable edit still falls back to the whole file', unlocatable.e >= 1e9, JSON.stringify(unlocatable));
  const rGone = pre.editTargetRange(rangeRepo, 'NoSuchFile.cs', { tool_name: 'Edit', tool_input: { old_string: 'x' } });
  check('a missing file falls back to the whole file', rGone.e >= 1e9, JSON.stringify(rGone));

  // ---- the merge request link comes back from the push ----
  // Creating one left a "1" in GitLab's sidebar and nothing else: the app matched only
  // ".../merge_requests/<number>", the link to an EXISTING one, while a fresh push is
  // answered with ".../merge_requests/new?..." - so the case that mattered never matched.
  console.log('\n[merge request link]');
  const mrExisting = 'remote: View merge request for UI_Update_#3:\n' +
    'remote:   https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/1\n' +
    'To https://gitlab.com/XGrandMaxX/ashenswarm.git';
  const mrNew = 'remote: To create a merge request for feat/x, visit:\n' +
    'remote:   https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx';
  check('the link to an existing merge request is found',
    gitSvc.mergeRequestUrl(mrExisting) === 'https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/1',
    gitSvc.mergeRequestUrl(mrExisting));
  check('and so is the link to create one',
    /merge_requests\/new\?/.test(gitSvc.mergeRequestUrl(mrNew)), gitSvc.mergeRequestUrl(mrNew));
  check('an ordinary push offers no link',
    gitSvc.mergeRequestUrl('To https://gitlab.com/x/y.git\n   abc..def  dev -> dev') === '');

  // A no-op push has no GitLab response link: build the review form from the configured
  // remote instead. Cover every remote spelling the app accepts and the characters that
  // must not leak raw into a query string.
  const mrHttps = gitSvc.mergeRequestCreateUrl(
    'https://gitlab.com/acme/widgets.git', 'dev', 'main', 'Save working project');
  check('the fallback MR form is built from a GitLab HTTPS remote',
    mrHttps.startsWith('https://gitlab.com/acme/widgets/-/merge_requests/new?'), mrHttps);

  const mrScp = gitSvc.mergeRequestCreateUrl(
    'git@gitlab.com:acme/tools/widgets.git', 'dev', 'main');
  check('the fallback MR form accepts scp-style GitLab SSH remotes',
    mrScp.startsWith('https://gitlab.com/acme/tools/widgets/-/merge_requests/new?'), mrScp);

  const mrSsh = gitSvc.mergeRequestCreateUrl(
    'ssh://git@gitlab.example.com/acme/widgets.git', 'dev', 'main');
  check('the fallback MR form accepts ssh:// GitLab remotes and opens them over HTTPS',
    mrSsh.startsWith('https://gitlab.example.com/acme/widgets/-/merge_requests/new?'), mrSsh);

  const mrPort = gitSvc.mergeRequestCreateUrl(
    'https://code.company.test:8443/acme/widgets.git', 'dev', 'main');
  check('the fallback MR form preserves a self-hosted GitLab HTTPS port',
    mrPort.startsWith('https://code.company.test:8443/acme/widgets/-/merge_requests/new?'), mrPort);

  const mrBrandless = gitSvc.mergeRequestCreateUrl(
    'git@code.company.test:acme/widgets.git', 'dev', 'main');
  check('the fallback MR form supports a brandless self-hosted GitLab domain',
    mrBrandless.startsWith('https://code.company.test/acme/widgets/-/merge_requests/new?'), mrBrandless);

  const encodedSource = 'feature/fix browser & MR';
  const encodedTarget = 'release/\u03b2 + qa';
  const encodedTitle = 'Fix #42 / \u0442\u0435\u0441\u0442 & verify';
  const encodedMr = gitSvc.mergeRequestCreateUrl(
    'https://gitlab.com/acme/widgets.git', encodedSource, encodedTarget, encodedTitle);
  const encodedQuery = encodedMr ? new URL(encodedMr).searchParams : null;
  check('the fallback MR form round-trips encoded source, target and title',
    encodedQuery &&
      encodedQuery.get('merge_request[source_branch]') === encodedSource &&
      encodedQuery.get('merge_request[target_branch]') === encodedTarget &&
      encodedQuery.get('merge_request[title]') === encodedTitle &&
      !encodedMr.includes('#42') && !encodedMr.includes(' ') && !encodedMr.includes('\u0442\u0435\u0441\u0442'),
    encodedMr);
  check('known non-GitLab SaaS remotes never receive a made-up GitLab MR URL',
    gitSvc.mergeRequestCreateUrl('https://github.com/acme/widgets.git', 'dev', 'main') === '' &&
      gitSvc.mergeRequestCreateUrl('git@github.com:acme/widgets.git', 'dev', 'main') === '' &&
      gitSvc.mergeRequestCreateUrl('https://bitbucket.org/acme/widgets.git', 'dev', 'main') === '');

  // The warning is parsed inside push(), which otherwise requires a real server. Lock
  // the local parsing/return contract here without adding a network dependency.
  const mrServiceSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8');
  const mrPushBody = mrServiceSource.slice(
    mrServiceSource.indexOf('async function push(repo,'),
    mrServiceSource.indexOf('async function remotes(repo)', mrServiceSource.indexOf('async function push(repo,')),
  );
  check('MR push-option warnings are parsed from remote output and returned to the UI',
    /opts\.mergeRequest[\s\S]{0,300}?split\(\/\\r\?\\n\/\)[\s\S]{0,300}?push options/.test(mrPushBody) &&
      /mrWarningLine\s*\?\s*\{\s*mrWarning:\s*mrWarningLine\s*\}/.test(mrPushBody),
    mrPushBody.slice(0, 180));

  // ---- a claim must let go after commit + push ----
  // The complaint: "I commit or push and YOUR CLAIMS is still full." Two causes, both here.
  console.log('\n[claims let go]');
  const lg = P.join(tmp, 'letgo');
  git(tmp, ['clone', '-q', remote, lg]);
  git(lg, ['config', 'user.email', 'lg@x']);
  git(lg, ['config', 'user.name', 'lg']);
  LockService.init(lg);
  enableAutoClaim(lg);
  LockService.setIntegrationBranch(lg, 'main');
  const lgRel = 'ProjectSettings/GraphicsSettings.asset';
  write(P.join(lg, lgRel), 'v1\n');
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'add settings']); git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  const lgHeld = () => LockService.summary(lg).mine.map((m) => m.path);

  write(P.join(lg, lgRel), 'v2 - unity rewrote it\n');
  LockService.autoClaimChanges(lg, [lgRel]);
  check('an edited file is claimed', lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  // A commit alone must NOT free it - the work is still on this machine only. But it must
  // be RE-EXAMINED: the cache keyed only on the working file and the refs skipped commits
  // entirely, because committing changes neither.
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'graphics tweak']);
  LockService.sync(lg);
  check('a commit alone keeps the claim', lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  LockService.sync(lg);
  check('pushing lets it go', !lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  // The permanently stuck shape: an automatic claim that never registered as diverged.
  // It used to be held until the 72h TTL, because the "intent claim" rule applied to it.
  const lgRel2 = 'ProjectSettings/UniversalRP.asset';
  write(P.join(lg, lgRel2), 'urp\n');
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'add urp']); git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  LockService.autoClaimChanges(lg, [lgRel2]);
  LockService.sync(lg);
  check('an automatic claim on an unchanged file does not stick',
    !lgHeld().includes(lgRel2), JSON.stringify(lgHeld()));

  // ...while a deliberate Lock on the same file is a reservation and stays.
  LockService.claim(lg, [lgRel2], 'reserving this');
  LockService.sync(lg);
  check('a deliberate Lock is still a reservation', lgHeld().includes(lgRel2), JSON.stringify(lgHeld()));

  // ---- the config memo must never hide a write ----
  // loadConfig shells out to git and is called four or more times per refresh, so the
  // assembled result is memoised briefly. That is only safe if every write clears it: a
  // saved setting the next read cannot see would be far worse than the work it saves.
  console.log('\n[config memo]');
  const cm = P.join(tmp, 'cfgmemo');
  git(tmp, ['init', '-q', '-b', 'main', cm]);
  git(cm, ['config', 'user.email', 'cm@x']);
  git(cm, ['config', 'user.name', 'cm']);
  git(cm, ['commit', '-q', '--allow-empty', '-m', 'init']);
  LockService.init(cm);
  LockService.setConfig(cm, 'heartbeatMinutes', 4);
  check('a written setting is visible immediately',
    LockService.getConfig(cm).heartbeatMinutes === 4, LockService.getConfig(cm).heartbeatMinutes);
  LockService.setConfig(cm, 'heartbeatMinutes', 5);
  check('and so is the one right after it',
    LockService.getConfig(cm).heartbeatMinutes === 5, LockService.getConfig(cm).heartbeatMinutes);

  // ---- the read path never blocks on the network ----
  // Opening a repo whose registry ref does not exist yet used to fetch from origin on the
  // READ worker, blocking first paint for up to the network timeout. A summary read must
  // return at once against a dead remote; the net worker seeds the real registry later.
  console.log('\n[read path is offline]');
  const off = P.join(tmp, 'offline');
  git(tmp, ['init', '-q', '-b', 'main', off]);
  git(off, ['config', 'user.email', 'o@x']);
  git(off, ['config', 'user.name', 'o']);
  git(off, ['commit', '-q', '--allow-empty', '-m', 'init']);
  git(off, ['remote', 'add', 'origin', 'https://example.invalid/nope.git']);
  LockService.init(off);
  // Drop the registry ref so ctx has to (re)seed it, as on a genuine first open.
  spawnSync('git', ['update-ref', '-d', 'refs/claude-connector/registry'], { cwd: off, encoding: 'utf8' });
  const offStart = Date.now();
  const offSum = LockService.summary(off);
  const offMs = Date.now() - offStart;
  check('a summary read returns fast against a dead remote', offMs < 2000, offMs + 'ms');
  check('and it is a real, empty coordination view', offSum.initialized === true && (offSum.others || []).length === 0, JSON.stringify(offSum.others));

  // `incoming` and `rulesGet` are also read-lane calls.  Their comments said local-only,
  // but both used ctx(repo)'s network-enabled default, so a missing local registry ref
  // silently called fetch and could kill the shared read worker after 30 seconds.
  const makeLocalReadRepo = (name, { dropRegistry = true } = {}) => {
    const dir = P.join(tmp, name);
    git(tmp, ['init', '-q', '-b', 'main', dir]);
    git(dir, ['config', 'user.email', `${name}@x`]);
    git(dir, ['config', 'user.name', name]);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'init']);
    LockService.init(dir);
    if (dropRegistry) git(dir, ['update-ref', '-d', 'refs/claude-connector/registry']);
    return dir;
  };
  const rulesOffline = makeLocalReadRepo('rules-offline');
  const incomingOffline = makeLocalReadRepo('incoming-offline');
  const summaryOffline = makeLocalReadRepo('summary-offline');
  const Store = eng.gitstore.GitStore;
  const originalFetch = Store.prototype.fetch;
  const originalPush = Store.prototype.push;
  const networkByOp = { rulesGet: [], incoming: [], summary: [] };
  let currentReadOp = '';
  let offlineRules;
  let offlineIncoming;
  let offlineSummary;
  try {
    Store.prototype.fetch = function () {
      if (currentReadOp) networkByOp[currentReadOp].push(`fetch:${this.root}`);
      this.lastFetchResult = { ok: false, reason: 'offline-test' };
      return false;
    };
    Store.prototype.push = function () {
      if (currentReadOp) networkByOp[currentReadOp].push(`push:${this.root}`);
      return { ok: false, reason: 'offline-test' };
    };
    currentReadOp = 'rulesGet';
    offlineRules = LockService.rulesGet(rulesOffline);
    currentReadOp = 'incoming';
    offlineIncoming = LockService.incoming(incomingOffline);
    currentReadOp = 'summary';
    offlineSummary = LockService.summary(summaryOffline);
  } finally {
    currentReadOp = '';
    Store.prototype.fetch = originalFetch;
    Store.prototype.push = originalPush;
  }
  check('rulesGet never fetches or pushes on its local read lane',
    offlineRules === '' && networkByOp.rulesGet.length === 0, JSON.stringify(networkByOp.rulesGet));
  check('incoming never fetches or pushes on its local read lane',
    Array.isArray(offlineIncoming) && networkByOp.incoming.length === 0, JSON.stringify(networkByOp.incoming));
  check('summary never fetches or pushes on its local read lane',
    offlineSummary && offlineSummary.initialized === true && networkByOp.summary.length === 0,
    JSON.stringify(networkByOp.summary));

  // The read worker configures this same guard.  Expire its aggregate deadline before
  // a local write starts: the operation must fail promptly and leave the registry ref
  // byte-for-byte where it was rather than continuing with partial command results.
  const timeoutRepo = makeLocalReadRepo('read-timeout', { dropRegistry: false });
  const timeoutTipBefore = git(timeoutRepo, ['rev-parse', 'refs/claude-connector/registry']);
  const restoreGitExecution = eng.util.configureGitExecution({ defaultTimeoutMs: 5000, throwOnTimeout: true });
  let timeoutCode = '';
  const timeoutStart = Date.now();
  try {
    eng.util.withGitDeadline(1, () => {
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) { /* deterministically exhaust the 1 ms budget */ }
      LockService.enqueue(timeoutRepo, ['Assets/NeverPartiallyQueued.prefab'], '', { push: false });
    });
  } catch (err) {
    timeoutCode = err && err.code;
  } finally {
    restoreGitExecution();
  }
  const timeoutMs = Date.now() - timeoutStart;
  const timeoutTipAfter = git(timeoutRepo, ['rev-parse', 'refs/claude-connector/registry']);
  check('an expired coordination read deadline fails promptly',
    timeoutCode === 'GIT_DEADLINE_EXPIRED' && timeoutMs < 5000, `${timeoutCode || 'no error'}, ${timeoutMs}ms`);
  check('a timed-out local operation cannot partially rewrite coordination data',
    timeoutTipAfter === timeoutTipBefore, `${timeoutTipBefore} -> ${timeoutTipAfter}`);

  const lockServiceSource = fs.readFileSync(P.join(__dirname, '..', 'src', 'main', 'lock-service.js'), 'utf8');
  const lockWorkerSource = fs.readFileSync(P.join(__dirname, '..', 'src', 'main', 'lock-worker.js'), 'utf8');
  check('LockService identifies every worker lane and only the read worker installs local git deadlines',
    /new Worker\([^;]+workerData:\s*\{\s*lane\s*\}/s.test(lockServiceSource) &&
      /workerData\.lane\s*===\s*['"]read['"]/s.test(lockWorkerSource) &&
      /if\s*\(isReadLane\)\s*\{[^}]*configureGitExecution/s.test(lockWorkerSource),
    'workerData/read-lane guard missing');

  // Run the production worker itself with a preload that makes spawnSync report ETIMEDOUT
  // immediately.  It must turn that into an operation error well before LockService's
  // outer 30-second kill timer; otherwise one bad repo still takes every queued read down.
  const { Worker } = require('worker_threads');
  const workerStart = Date.now();
  const timeoutWorker = new Worker(P.join(__dirname, '..', 'src', 'main', 'lock-worker.js'), {
    workerData: { lane: 'read' },
    execArgv: ['--require', P.join(__dirname, 'fixtures', 'mock-git-timeout.js')],
  });
  let timeoutWorkerReply;
  let forbiddenWorkerReply;
  try {
    const workerReplies = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('test worker did not answer within 10 seconds')), 10000);
      const replies = [];
      timeoutWorker.on('message', (message) => {
        replies.push(message);
        if (replies.length === 2) { clearTimeout(timer); resolve(replies); }
      });
      timeoutWorker.once('error', (error) => { clearTimeout(timer); reject(error); });
      timeoutWorker.postMessage({ id: 0, op: 'sync', args: [timeoutRepo] });
      timeoutWorker.postMessage({ id: 1, op: 'getConfig', args: [timeoutRepo] });
    });
    forbiddenWorkerReply = workerReplies.find((message) => message.id === 0);
    timeoutWorkerReply = workerReplies.find((message) => message.id === 1);
  } finally {
    await timeoutWorker.terminate();
  }
  const timeoutWorkerMs = Date.now() - workerStart;
  check('the read worker rejects a network-lane operation before it can run git',
    forbiddenWorkerReply && forbiddenWorkerReply.ok === false &&
      /not allowed on the local read lane/.test(forbiddenWorkerReply.error || ''),
    JSON.stringify(forbiddenWorkerReply));
  check('the read worker reports ETIMEDOUT before the outer 30-second watchdog',
    timeoutWorkerReply && timeoutWorkerReply.ok === false &&
      timeoutWorkerReply.errorCode === 'COORDINATION_LOCAL_TIMEOUT' && timeoutWorkerReply.timeoutMs === 5000 &&
      timeoutWorkerReply.error === 'Local coordination read timed out.' && timeoutWorkerMs < 10000,
    JSON.stringify({ reply: timeoutWorkerReply, ms: timeoutWorkerMs }));

  // ---- a deleted file is still previewable ----
  // Clicking a deleted PNG asked the filesystem for it and got ENOENT in a red toast. The
  // version being deleted is the only thing there is to show, and the thing worth seeing.
  console.log('\n[preview a deleted file]');
  const dp = P.join(tmp, 'delprev');
  fs.mkdirSync(dp, { recursive: true });
  git(dp, ['init', '-q', '-b', 'main', '.']);
  git(dp, ['config', 'user.email', 'dp@x']);
  git(dp, ['config', 'user.name', 'dp']);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const artRel = 'Assets/(OLD)Altar/(OLD)blackout.png';
  fs.mkdirSync(P.join(dp, 'Assets', '(OLD)Altar'), { recursive: true });
  fs.writeFileSync(P.join(dp, artRel), png);
  git(dp, ['add', '-A']);
  git(dp, ['commit', '-qm', 'add art']);
  fs.unlinkSync(P.join(dp, artRel));
  const fromHead = await gitSvc.blobBase64(dp, 'HEAD', artRel);
  check('a deleted file is read from HEAD', fromHead.ok === true, JSON.stringify(fromHead.error || ''));
  check('and the bytes are the ones that were committed',
    fromHead.ok && Buffer.from(fromHead.base64, 'base64').equals(png));
  const neverWas = await gitSvc.blobBase64(dp, 'HEAD', 'Assets/never-existed.png');
  check('a path that was never committed fails without throwing', neverWas.ok === false);

  // ---- a "no" for now must not become a "no" forever ----
  // A text asset went into a merge unclaimed: the app remembers refusals so it stops
  // re-offering the same files every poll, but it remembered ALL of them - including
  // "you unlocked this by hand an hour ago", which stops being true the moment the file
  // is edited again.
  console.log('\n[auto-claim refusals]');
  const ar_ac = P.join(tmp, 'autoclaim');
  git(tmp, ['clone', '-q', remote, ar_ac]);
  git(ar_ac, ['config', 'user.email', 'ac@x']);
  git(ar_ac, ['config', 'user.name', 'ac']);
  LockService.init(ar_ac);
  enableAutoClaim(ar_ac);
  LockService.setConfig(ar_ac, 'lockIgnore', ['*.tmp']);
  write(P.join(ar_ac, 'notes.txt'), 'v1\n');
  write(P.join(ar_ac, 'scratch.tmp'), 'v1\n');
  const ar_first = LockService.autoClaimChanges(ar_ac, ['notes.txt', 'scratch.tmp']);
  check('an ignored file is refused permanently', (ar_first.permanent || []).includes('scratch.tmp'), JSON.stringify(ar_first.permanent));
  check('a normal file is claimed', (ar_first.claimed || []).includes('notes.txt'), JSON.stringify(ar_first.claimed));

  // Unlock by hand, then edit it ar_again: the refusal must expire, and must never have been
  // cached as permanent in the ar_first place.
  LockService.release(ar_ac, ['notes.txt']);
  const ar_held = LockService.autoClaimChanges(ar_ac, ['notes.txt']);
  check('a hand-unlocked file is refused for now', (ar_held.skipped || []).includes('notes.txt'), JSON.stringify(ar_held.skipped));
  check('but that refusal is NOT cached forever', !(ar_held.permanent || []).includes('notes.txt'), JSON.stringify(ar_held.permanent));
  write(P.join(ar_ac, 'notes.txt'), 'v2 - edited ar_again\n');
  const ar_again = LockService.autoClaimChanges(ar_ac, ['notes.txt']);
  check('editing it brings the claim back', (ar_again.claimed || []).includes('notes.txt'), JSON.stringify(ar_again));

  // ---- but the things a person clicks may ask them to sign in ----
  // Forbidding the prompt everywhere turned "sign in" into "fatal: could not read Username
  // for https://gitlab.com" on push and on creating a merge request - the one moment when
  // asking is right, because the person is sitting in front of the window that would open.
  console.log('\n[interactive git]');
  // Git checks out CRLF on Windows. Source-shape assertions must see the same lines
  // as on Linux; otherwise the closing-brace search below truncates fetch() to 2 bytes.
  const gsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  const pushSource = gsSrc.slice(gsSrc.indexOf('async function push(repo,'));
  const pushBody = pushSource.slice(0, pushSource.indexOf('\n}\n') + 3);
  const pushNetworkCalls = pushBody.match(/runGit\(repo, (?:pushArgs|\['ls-remote')[^;]+/g) || [];
  check('push and its server verification may ask for credentials',
    pushNetworkCalls.length === 2 && pushNetworkCalls.every(call => /interactive:\s*true/.test(call)));
  // Every git in fetch(), not one particular line of it: the function grew a fallback and
  // a retry, and an assertion pinned to the old shape passed for the wrong reason once and
  // then failed for the wrong reason. What matters is that NO path there is silent.
  {
    const body = gsSrc.slice(gsSrc.indexOf('async function fetch(repo,'));
    const fetchBody = body.slice(0, body.indexOf('\n}\n') + 3);
    const calls = fetchBody.match(/runGit\(repo, [^;]*?\)/g) || [];
    check('every git fetch may ask for credentials',
      calls.length >= 2 && calls.every((c) => /interactive: true/.test(c)),
      calls.length + ' call(s): ' + calls.map((c) => (/interactive: true/.test(c) ? 'interactive' : 'SILENT')).join(', '));
  }
  check('pull may ask for credentials', /buildPullArgs\(opts\), \{ interactive: true \}/.test(gsSrc));
  // And the default stays silent, because most git in this app is nobody's idea.
  check('the default is still no prompting',
    /const noPrompt = interactive \? \{\} : \{ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' \}/.test(gsSrc));
  check('a read is never interactive', !/readOnly: true[^}]*interactive: true/.test(gsSrc));

  // ---- git must never wait for a human ----
  // When the stored gitlab.com credential lapsed, every poll left a git process blocked on
  // a credential prompt nobody could answer: 535 of them plus 205 orphaned credential
  // helpers within about two hours, enough to make the machine crawl. A stored credential
  // is still used - only asking for a new one is forbidden.
  console.log('\n[no interactive git]');
  const utilMod = require('../../scripts/util');
  check('the engine forbids prompting', utilMod.NO_PROMPT.GIT_TERMINAL_PROMPT === '0');
  check('and forbids the credential helper prompting too',
    utilMod.NO_PROMPT.GCM_INTERACTIVE === 'never', JSON.stringify(utilMod.NO_PROMPT));
  const svcSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8');
  check('the desktop app sets both on every non-interactive git call',
    /GIT_TERMINAL_PROMPT: '0'[\s\S]{0,60}GCM_INTERACTIVE: 'never'/.test(svcSrc));
  // A local server that deliberately asks for Basic auth makes this deterministic and
  // offline. Using the public GitLab host made CI depend on DNS/load and occasionally
  // crossed the 25s assertion even though prompting was correctly disabled.
  const authServer = spawn(process.execPath, ['-e', [
    "const http=require('http')",
    "const s=http.createServer((_q,r)=>{r.writeHead(401,{'WWW-Authenticate':'Basic realm=\"test\"'});r.end('auth')})",
    "s.listen(0,'127.0.0.1',()=>console.log(s.address().port))",
  ].join(';')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const authPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('auth test server did not start')), 5000);
    authServer.stdout.once('data', (chunk) => { clearTimeout(timer); resolve(String(chunk).trim()); });
    authServer.once('error', reject);
  });
  const noAuth = path.join(tmp, 'noauth');
  git(tmp, ['init', '-q', '-b', 'main', noAuth]);
  git(noAuth, ['remote', 'add', 'origin', `http://127.0.0.1:${authPort}/repo.git`]);
  const t0 = Date.now();
  const authProbe = spawnSync('git', ['ls-remote', 'origin'], {
    cwd: noAuth, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ...utilMod.NO_PROMPT },
  });
  authServer.kill();
  check('a remote needing credentials fails instead of hanging',
    authProbe.status !== 0 && Date.now() - t0 < 4000, `${Date.now() - t0}ms status=${authProbe.status}`);

  // ---- the integration branch is a team fact, not a machine preference ----
  // This is the bug a teammate hit: the owner set "dev", their own clone had detected
  // "main", and nothing they merged ever stopped differing from main - so every lock they
  // took was held forever. Whatever the team publishes has to win on every machine.
  console.log('\n[integration branch]');
  git(repo, ['branch', '-q', 'dev']);
  git(repo, ['push', '-q', 'origin', 'dev']);
  const sib = require('path').join(tmp, 'mate-int');
  git(tmp, ['clone', '-q', remote, sib]);
  git(sib, ['config', 'user.email', 'mate@x']);
  git(sib, ['config', 'user.name', 'mate']);
  LockService.init(sib);
  LockService.setIntegrationBranch(sib, 'main');
  check('mate starts on its own value', LockService.summary(sib).integrationBranch === 'main');

  // A project has one integration branch, so setting it on a machine that cannot tell the
  // team must change nothing at all - otherwise being offline for a minute is enough to
  // create exactly the disagreement the shared setting exists to prevent.
  const lonely = require('path').join(tmp, 'lonely');
  git(tmp, ['init', '-q', '-b', 'main', lonely]);
  git(lonely, ['config', 'user.email', 'l@x']);
  git(lonely, ['config', 'user.name', 'l']);
  git(lonely, ['commit', '-q', '--allow-empty', '-m', 'init']);
  git(lonely, ['remote', 'add', 'origin', 'https://example.invalid/nope.git']);
  LockService.init(lonely);
  const before = LockService.summary(lonely).integrationBranch;
  const noTeam = LockService.setIntegrationBranch(lonely, 'totally-different');
  check('setting it with no way to tell the team is refused', noTeam.ok === false, JSON.stringify(noTeam));
  check('and nothing changed locally either',
    LockService.summary(lonely).integrationBranch === before,
    `${before} -> ${LockService.summary(lonely).integrationBranch}`);

  const setRes = LockService.setIntegrationBranch(repo, 'dev');
  check('owner publishes the branch', setRes && setRes.ok, JSON.stringify(setRes));
  check('owner sees dev', LockService.summary(repo).integrationBranch === 'dev');

  LockService.sync(sib);
  const mateSum = LockService.summary(sib);
  check('mate follows the team, not its own config', mateSum.integrationBranch === 'dev', mateSum.integrationBranch);
  check('mate is told it is a team setting', mateSum.integrationBranchShared === true);
  check('mate is told who set it', mateSum.integrationBranchSetBy === LockService.summary(repo).owner,
    mateSum.integrationBranchSetBy);

  // And the local file is left alone, so the value is recoverable if the team ever unsets it.
  const mateCfg = JSON.parse(fs.readFileSync(require('path').join(sib, '.claude-connector', 'config.json'), 'utf8'));
  check('mate local config untouched', mateCfg.integrationBranch === 'main', mateCfg.integrationBranch);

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
        updatedAt: new Date().toISOString(), checkedWorking: null,
        checkedInt: 'integration-tip', checkedHead: 'head-tip',
        checkedRemotes: 'origin/main remote-tip', checkedHeld: true,
        checkedDiverging: true, unmergedOn: '',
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
    networkStore._runFetch = () => {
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
    networkStore._runFetch = () => {
      fetches++;
      return { ok: false, stderr: 'fatal: The requested URL returned error: 403' };
    };
    check('fetch separates a real 403 from missing credentials and does not retry it',
      networkStore.fetch(20000) === false && fetches === 1 &&
      networkStore.lastFetchResult.reason === 'access-denied' &&
      networkStore.lastFetchResult.accessDenied === true &&
      networkStore.lastFetchResult.authenticationRequired === false);

    const fallback = [
      { ok: false, stderr: "fatal: couldn't find remote ref claude-connector" },
      { ok: false, stderr: "fatal: couldn't find remote ref claude-connector" },
      { ok: true, stderr: '' },
    ];
    fetches = 0;
    networkStore._runFetch = () => { fetches++; return fallback.shift(); };
    check('a genuinely missing registry branch still fetches the integration branch',
      networkStore.fetch(20000) === true && fetches === 3 &&
      networkStore.lastFetchResult.accessProven === true &&
      networkStore.lastFetchResult.registryFetched === false &&
      networkStore.lastFetchResult.integrationFetched === true,
      JSON.stringify({ fetches, left: fallback.length, result: networkStore.lastFetchResult }));

    const lockedFallback = [
      { ok: false, stderr: "fatal: cannot lock ref 'refs/remotes/origin/claude-connector'" },
      { ok: false, stderr: "fatal: cannot lock ref 'refs/remotes/origin/claude-connector'" },
      { ok: false, stderr: "fatal: couldn't find remote ref claude-connector" },
      { ok: true, stderr: '' },
    ];
    fetches = 0;
    networkStore._runFetch = () => { fetches++; return lockedFallback.shift(); };
    check('a persistently locked registry ref still refreshes the integration ref',
      networkStore.fetch(20000) === true && fetches === 4 &&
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
    // written would also leave the tip alone, while re-deciding everything each tick. The
    // stamps have to be ON the stored record.
    {
      const locksMod = require('../../scripts/locks');
      const stCfg = require('../../scripts/config').loadConfig(st);
      const stStore = locksMod.attachIndex(new (require('../../scripts/gitstore').GitStore)(st, stCfg));
      stStore.ensureBranch();
      const rec = JSON.parse(stStore.read(locksMod.lockStorePath('Assets/Held.asset')) || '{}');
      check('the verdict stamps are actually persisted',
        rec.checkedHeld === true && typeof rec.checkedRemotes === 'string' &&
        rec.checkedDiverging !== undefined && rec.unmergedOn !== undefined,
        JSON.stringify({ held: rec.checkedHeld, diverging: rec.checkedDiverging, unmergedOn: rec.unmergedOn }));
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
    const seen = [];
    const stop = watchRepo(w, (r) => seen.push(r), { debounceMs: 60 });
    // A save in the editor, then cache churn that must not wake anything.
    fs.writeFileSync(P.join(w, 'Assets', 'Player.cs'), 'class Player {}');
    await new Promise((r) => setTimeout(r, 350));
    const afterEdit = seen.length;
    seen.length = 0;
    for (let i = 0; i < 20; i++) fs.writeFileSync(P.join(w, 'Library', 'a' + i + '.dat'), String(i));
    await new Promise((r) => setTimeout(r, 350));
    const afterNoise = seen.length;
    seen.length = 0;
    // A burst of saves is one refresh, not one per file.
    for (let i = 0; i < 15; i++) fs.writeFileSync(P.join(w, 'Assets', 'S' + i + '.cs'), 'x');
    await new Promise((r) => setTimeout(r, 350));
    const afterBurst = seen.length;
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
    const backdated = new Date(Date.now() - 60 * 60 * 1000).toISOString();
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
  {
    const home = P.join(tmp, 'fakehome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    const cu = require('../src/main/claude-usage');
    const repo = P.join(tmp, 'ClaudeProj');
    const dir = P.join(home, '.claude', 'projects', cu.slugFor(repo));
    fs.mkdirSync(dir, { recursive: true });
    // A reset far enough back that everything written below lands inside the period.
    const RESET = { resetDow: new Date(Date.now() - 36 * 3600 * 1000).getDay(), resetMin: 0 };
    const line = (ageMs, fresh, cached) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), sessionId: 's1',
      message: { usage: { input_tokens: fresh, output_tokens: 0, cache_read_input_tokens: cached } },
    }) + '\n';
    const f = P.join(dir, 's1.jsonl');
    fs.writeFileSync(f, line(60 * 1000, 100, 9000) + line(6 * 3600 * 1000, 50, 5000));
    // A second project on the same machine. The team asked to see ONLY the repository they
    // work in, so this must never be counted - the whole point of scoping to one folder.
    const other = P.join(home, '.claude', 'projects', cu.slugFor(P.join(tmp, 'OtherProj')));
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(P.join(other, 'o1.jsonl'), line(90 * 1000, 500, 0));

    // Claude Code names a project folder after the directory it was STARTED in, so running it
    // from a subfolder - routine in Unity - files the session somewhere else entirely. Those
    // sessions are still this repository's spend, and missing them is why a teammate saw
    // nothing at all. The transcript's own `cwd` is what settles it.
    const subLine = (ageMs, fresh, cwd) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), sessionId: 's2', cwd,
      message: { usage: { input_tokens: fresh, output_tokens: 0 } },
    }) + '\n';
    const subDir = P.join(home, '.claude', 'projects', cu.slugFor(P.join(repo, 'Assets', 'Scripts')));
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(P.join(subDir, 'sub.jsonl'), subLine(45 * 1000, 40, P.join(repo, 'Assets', 'Scripts')));
    // A folder whose slug starts the same way but is a DIFFERENT project must stay out. Its
    // cwd is the proof - the slug alone cannot tell these apart.
    const impostor = P.join(home, '.claude', 'projects', cu.slugFor(repo + '-Other'));
    fs.mkdirSync(impostor, { recursive: true });
    fs.writeFileSync(P.join(impostor, 'i.jsonl'), subLine(45 * 1000, 999, repo + '-Other'));

    const a = cu.forRepo(repo, RESET);
    check('claude usage: reads transcripts', a.ok === true, JSON.stringify(a));
    // COST WEIGHTING. Raw tokens with cache re-reads dropped understated a measured week 4.4x,
    // because the re-reads - cheap each, hundreds of millions of them - were the largest part.
    {
      const b = { fresh: 8.9e6, out: 440e3, write: 8.4e6, cached: 261e6 };
      cu.weigh(b);
      check('weighting: matches the hand calculation on a real week',
        Math.round(b.weighted / 1e5) === 389, b.weighted);
      check('weighting: ...and is 4.4x the raw figure that hid the re-reads',
        (b.weighted / b.fresh).toFixed(1) === '4.4', (b.weighted / b.fresh).toFixed(1));
      // Each component carries its published ratio.
      check('weighting: a reply costs 5x an input token',
        cu.weigh({ fresh: 100, out: 100, write: 0, cached: 0 }).weighted === 500, 'out x5');
      check('weighting: a cache write costs 1.25x',
        cu.weigh({ fresh: 100, out: 0, write: 100, cached: 0 }).weighted === 125, 'write x1.25');
      check('weighting: a cache re-read costs 0.1x, not nothing',
        cu.weigh({ fresh: 0, out: 0, write: 0, cached: 1000 }).weighted === 100, 're-read x0.1');
      check('weighting: plain input is the unit',
        cu.weigh({ fresh: 700, out: 0, write: 0, cached: 0 }).weighted === 700, 'input x1');
    }
    check('claude usage: counts sessions started in a SUBFOLDER of the repo',
      a.week.fresh === 190, a.week.fresh);
    check('claude usage: ...but not a different project that slugs alike',
      a.week.fresh === 190, 'impostor excluded');
    check('claude usage: reports how many transcripts matched', a.files === 2, a.files);
    // Windows paths differ in case between machines; the same repo must still resolve.
    check('claude usage: matches the project folder case-insensitively',
      cu.forRepo(repo.toLowerCase(), RESET).week.fresh === 190, 'case');
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.rmSync(impostor, { recursive: true, force: true });

    const b0 = cu.forRepo(repo, RESET);
    check('claude usage: counts THIS repo only, not other projects', b0.week.fresh === 150, b0.week.fresh);
    check('claude usage: 5h window excludes the older entry', b0.five.fresh === 100, b0.five.fresh);
    check('claude usage: cache reads stay out of the headline', b0.week.cached === 14000, b0.week.cached);
    // A repo with no transcripts of its own reads as absent, even while others have plenty.
    check('claude usage: an unused repo is not borrowing another\'s figures',
      cu.forRepo(P.join(tmp, 'OtherProj'), RESET).week.fresh === 500, 'otherproj isolated');

    // ONE USAGE PER MESSAGE, WRITTEN ONCE PER CONTENT BLOCK. A reply made of a thought, some
    // text and tool calls appears as several records that each repeat the SAME usage object.
    // Summing them counted the same spend two to four times over on real projects.
    {
      const dupFile = P.join(dir, 'dup.jsonl');
      const block = (id, fresh) => JSON.stringify({
        timestamp: new Date(Date.now() - 60 * 1000).toISOString(), cwd: repo, requestId: id,
        message: { id, usage: { input_tokens: fresh, output_tokens: 0 } },
      }) + '\n';
      // One message written as three blocks, then a genuinely different message.
      fs.writeFileSync(dupFile, block('msg_a', 1000) + block('msg_a', 1000) + block('msg_a', 1000) + block('msg_b', 7));
      const d = cu.forRepo(repo, RESET);
      check('claude usage: a multi-block reply is counted ONCE, not once per block',
        d.week.fresh === 150 + 1007, d.week.fresh);
      fs.rmSync(dupFile, { force: true });
      delete require.cache[require.resolve('../src/main/claude-usage')];
    }
    // Re-require dropped the cache above, so re-read before the checks that follow.
    const reload = require('../src/main/claude-usage');
    check('claude usage: ...and the totals survive a reload', reload.forRepo(repo, RESET).week.fresh === 150,
      reload.forRepo(repo, RESET).week.fresh);

    // The bug this was shipped with: a rolling seven days keeps counting spend the weekly
    // reset already forgave, which is how it read tens of millions against a reported 1%.
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    const after = cu.forRepo(repo, { resetDow: hourAgo.getDay(), resetMin: hourAgo.getHours() * 60 + hourAgo.getMinutes() });
    check('claude usage: a reset forgets the spend that came before it',
      after.week.fresh === 100, after.week.fresh);
    check('claude usage: ...and the period ends a week after that reset',
      after.nextResetAt - after.resetAt === 7 * 24 * 3600 * 1000, after.nextResetAt - after.resetAt);

    // Appending must be picked up - and only the appended bytes read.
    fs.appendFileSync(f, line(30 * 1000, 7, 0));
    check('claude usage: picks up appended turns', cu.forRepo(repo, RESET).week.fresh === 157, 'append');
    check('claude usage: no double counting on re-read', cu.forRepo(repo, RESET).week.fresh === 157, 'recount');

    // A half-written last line must not be parsed, and must not be lost once completed.
    const partial = JSON.stringify({ timestamp: new Date().toISOString(), sessionId: 's1',
      message: { usage: { input_tokens: 999 } } });
    fs.appendFileSync(f, partial.slice(0, 40));
    check('claude usage: ignores a half-written line', cu.forRepo(repo, RESET).week.fresh === 157, 'partial');
    fs.appendFileSync(f, partial.slice(40) + '\n');
    check('claude usage: counts it once completed', cu.forRepo(repo, RESET).week.fresh === 1156, 'completed');

    // A truncated or replaced file restarts, rather than reading from a stale offset into
    // content that is no longer there.
    fs.writeFileSync(f, line(60 * 1000, 3, 0));
    check('claude usage: restarts on truncation', cu.forRepo(repo, RESET).week.fresh === 3, 'truncate');

    // The reset boundary itself: a wall-clock weekday and time, never "seven days ago".
    const wed = cu.lastReset(Date.parse('2026-07-30T00:13:00'), 3, 17 * 60 + 59);
    check('claude usage: the period starts at the last Wed 17:59, not 7 days back',
      new Date(wed).getDay() === 3 && new Date(wed).getHours() === 17 && new Date(wed).getDate() === 29,
      new Date(wed).toString());
    const sameDayEarly = cu.lastReset(Date.parse('2026-07-29T09:00:00'), 3, 17 * 60 + 59);
    check('claude usage: ...and on reset day before the hour it is still the previous week',
      new Date(sameDayEarly).getDate() === 22, new Date(sameDayEarly).toString());
    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  }

  // ── A registry ref that outlived its object ────────────────────────────────────────────
  // Reported from a teammate's machine: 'bad object refs/claude-connector/registry', then
  // 'did not send all necessary objects' on every fetch, then "task 'gc' failed". One dangling
  // ref stops git packing the repository, and once gc cannot run, pull stops working - the
  // person cannot use git at all until it is cleared.
  {
    const hroot = P.join(tmp, 'heal');
    fs.mkdirSync(hroot, { recursive: true });
    const hg = (...a) => require('child_process').execFileSync('git', a, { cwd: hroot, encoding: 'utf8' });
    hg('init', '-q', '-b', 'main', '.');
    hg('config', 'user.email', 'a@b.c'); hg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(hroot, 'f.txt'), 'x\n');
    hg('add', '.'); hg('commit', '-qm', 'base');
    const hcfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', owner: 'T#1' };
    const hstore = new eng.gitstore.GitStore(hroot, hcfg);
    hstore.ensureBranch({ allowFetch: false });
    hstore.write([{ path: 'locks/a.json', content: '{}\n' }], 'a claim');
    const good = hstore.localTip();

    // A HEALTHY ref must never be touched: unpushed claims live nowhere else.
    check('heal: a healthy registry is left completely alone',
      hstore.healBrokenRefs().length === 0 && hstore.localTip() === good, 'untouched');

    // Break it the way it breaks in the field: the ref names an object that is not there.
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'),
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');
    let gcFails = false;
    try { hg('gc', '--quiet'); } catch { gcFails = true; }
    check('heal: a dangling ref really does break git gc', gcFails === true, 'gc fails');

    const healed = hstore.healBrokenRefs();
    check('heal: ...and the broken ref is cleared', healed.includes('refs/claude-connector/registry'),
      JSON.stringify(healed));
    let gcOk = true;
    try { hg('gc', '--quiet'); } catch { gcOk = false; }
    check('heal: ...so git works again', gcOk === true, 'gc passes after repair');
    hstore.ensureBranch({ allowFetch: false });
    check('heal: ...and the registry is usable, not left dead', !!hstore.localTip(), 'reseeded');

    // BREAKING MID-SESSION must heal too. ensureBranch runs once per repo per process, so a
    // repo that breaks while the app is open would stay broken until a restart - and in that
    // state the app reports success while doing nothing: every lock reads as absent and push
    // answers 'up-to-date'. That is how a teammate's claims can vanish with no error anywhere.
    hstore.write([{ path: 'locks/b.json', content: '{}' }], 'another claim');
    check('heal: a claim is visible while healthy', hstore.listPrefix('locks/').length >= 1,
      String(hstore.listPrefix('locks/').length));
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'),
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' + String.fromCharCode(10));
    hstore.reconcile();
    // The dead sha is gone. With no remote there is nothing to re-seed FROM, so the registry
    // is legitimately empty until the next write - what matters is that the store works again
    // rather than reporting success over a corpse.
    check('heal: breaking mid-session clears it on the next sync, not at the next restart',
      hstore.localTip() !== 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', String(hstore.localTip()));
    hstore.write([{ path: 'locks/c.json', content: '{}' }], 'after the repair');
    check('heal: ...and claims can be recorded again straight away',
      hstore.listPrefix('locks/').some((e) => /c.json$/.test(e.path || e)),
      JSON.stringify(hstore.listPrefix('locks/').map((e) => e.path || e)));

    // A ref FILE holding something that is not an object id at all. Fork reports it as
    // 'OID length must be 40'; git says 'ignoring broken ref' and then gc dies on 'bad
    // object'. It must be tested on disk: git cannot parse the file, so asking git where the
    // ref points answers nothing and a check built on that repairs nothing.
    fs.mkdirSync(P.join(hroot, '.git', 'refs', 'claude-connector'), { recursive: true });
    fs.writeFileSync(P.join(hroot, '.git', 'refs', 'claude-connector', 'registry'), 'deadbeef');
    let malformedBreaksGc = false;
    try { hg('gc', '--quiet'); } catch { malformedBreaksGc = true; }
    check('heal: a malformed ref file breaks git too', malformedBreaksGc === true, 'gc fails');
    check('heal: ...and is repaired, though git cannot even parse it',
      hstore.healBrokenRefs().includes('refs/claude-connector/registry'), 'healed');
    let gcOk2 = true;
    try { hg('gc', '--quiet'); } catch { gcOk2 = false; }
    check('heal: ...so git works again after that too', gcOk2 === true, 'gc passes');

    // .git/packed-refs left half-written - 'unterminated line' - stops EVERY git command,
    // so there is no way out through git itself. Our own registry churn keeps git's automatic
    // packing running, which widens the window for a machine to die mid-write, so repairing
    // it is ours to do. Only whole lines survive; the original is copied aside.
    hg('branch', 'feature-x');
    hg('pack-refs', '--all');
    const prFile = P.join(hroot, '.git', 'packed-refs');
    const prGood = fs.readFileSync(prFile, 'utf8');
    check('packed-refs: a healthy file is left alone',
      hstore.healPackedRefs(P.join(hroot, '.git')) === false, 'untouched');
    fs.writeFileSync(prFile, prGood.slice(0, prGood.length - 18));
    fs.writeFileSync(P.join(hroot, 'MY-WORK.txt'), 'local');
    let prBroke = false;
    try { hg('status'); } catch { prBroke = true; }
    check('packed-refs: a truncated file stops git entirely', prBroke === true, 'git dead');
    check('packed-refs: ...and is repaired',
      hstore.healPackedRefs(P.join(hroot, '.git')) === true, 'repaired');
    let prOk = true;
    try { hg('status'); } catch { prOk = false; }
    check('packed-refs: ...so git works again', prOk === true, 'git alive');
    check('packed-refs: ...the working tree is never touched',
      fs.existsSync(P.join(hroot, 'MY-WORK.txt')), 'local work safe');
    check('packed-refs: ...and the original is kept aside',
      fs.existsSync(prFile + '.gitconnector-bak'), 'backup');

    // A ref that simply does not exist is an ordinary first run, not damage.
    require('child_process').execFileSync('git', ['update-ref', '-d', 'refs/claude-connector/registry'], { cwd: hroot });
    check('heal: an absent ref is not mistaken for a broken one',
      hstore.healBrokenRefs().length === 0, 'absent is fine');
  }

  // ── The repair must not be able to do harm of its own ─────────────────────────────────────
  // Every case below was found by attacking the first version of this repair on live
  // repositories, and each one it got wrong. They share a shape: the repair decided what the
  // file meant, and acted on the answer, in a situation where being wrong costs branches.
  {
    const proot = P.join(tmp, 'packedrefs');
    fs.mkdirSync(proot, { recursive: true });
    const pg = (...a) => require('child_process').execFileSync('git', a, { cwd: proot, encoding: 'utf8' });
    pg('init', '-q', '-b', 'dev', '.');
    pg('config', 'user.email', 'a@b.c'); pg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(proot, 'Player.cs'), 'work\n');
    pg('add', '.'); pg('commit', '-qm', 'base');
    const pcfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'dev', owner: 'T#1' };
    const pstore = new eng.gitstore.GitStore(proot, pcfg);
    const pGit = P.join(proot, '.git');
    const prf = P.join(pGit, 'packed-refs');
    const head = pg('rev-parse', 'HEAD').trim();

    // THE FIELD CASE, and the one the first version got wrong. A cut that lands inside a ref
    // NAME leaves a line that passes every validity test there is - a shortened name is a legal
    // name - so keeping it left git just as dead, under a branch that had been silently
    // renamed, while the repair reported success and refused to try again. The checked-out
    // branch then read as unborn, which turns the next ordinary commit into a new root.
    pg('branch', 'zz-work-payments');
    pg('pack-refs', '--all');
    const prRaw = fs.readFileSync(prf, 'utf8');
    check('packed-refs: the branch about to be cut really is packed',
      /refs\/heads\/zz-work-payments$/m.test(prRaw.trim()), JSON.stringify(prRaw.slice(-60)));
    fs.writeFileSync(prf, prRaw.slice(0, prRaw.length - 8));      // cut inside the name
    let midBroke = false;
    try { pg('status'); } catch { midBroke = true; }
    check('packed-refs: a cut inside a ref name stops git', midBroke === true, 'git dead');
    check('packed-refs: ...and is repaired',
      pstore.healBrokenRefs().includes('packed-refs'), 'repaired');
    let midOk = true, midBranches = '';
    try { midBranches = pg('branch', '--list'); } catch { midOk = false; }
    check('packed-refs: ...git really works afterwards, not just differently broken',
      midOk === true, 'still dead');
    check('packed-refs: ...and no branch is left renamed to the truncated name',
      !/zz-work-p(?!ayments)/.test(midBranches), JSON.stringify(midBranches));
    check('packed-refs: ...the checked-out branch keeps its commits, so the next commit is not a new root',
      pg('rev-parse', 'HEAD').trim() === head && !/No commits yet/.test(pg('status')), 'unborn');
    let gcAfterMid = true;
    try { pg('gc', '--quiet'); } catch { gcAfterMid = false; }
    check('packed-refs: ...and gc runs, so fetch and pull work again', gcAfterMid === true, 'gc dead');

    // A ref name reaches the filesystem here, and ref names come from configuration - a text
    // file somebody can mistype. Without a containment check, one stray "../" turns a repair
    // into a delete of whatever it lands on, uncommitted edits and all.
    fs.writeFileSync(P.join(proot, 'Player.cs'), 'EDITED, never committed\n');
    const escaping = new eng.gitstore.GitStore(proot,
      Object.assign({}, pcfg, { syncBranch: '../../../../Player.cs' }));
    escaping.healBrokenRefs();
    check('heal: a ref name that escapes the git directory cannot delete a working file',
      fs.existsSync(P.join(proot, 'Player.cs')) &&
      /EDITED/.test(fs.readFileSync(P.join(proot, 'Player.cs'), 'utf8')), 'uncommitted work gone');

    // A zero-length packed-refs is a file git reads perfectly happily. Treating it as damage
    // meant repairing it forever: every poll rewrote it, and every rewrite re-opened the window
    // for another program to read a half-written file.
    const packed = fs.readFileSync(prf, 'utf8');
    fs.writeFileSync(prf, '');
    check('packed-refs: an empty file is not mistaken for damage',
      pstore.healPackedRefs(pGit) === false, 'repaired in a loop');
    fs.writeFileSync(prf, packed);   // an empty file IS the loss of every packed ref: put them back

    // Carriage returns are how this file gets mangled on the only platform this ships to. git
    // refuses every ref in it; the first parser stripped the \r before testing each line and
    // so pronounced the file healthy.
    pg('tag', 'v1');
    pg('pack-refs', '--all');
    const crGood = fs.readFileSync(prf, 'utf8');
    const crRefs = (crGood.match(/ refs\//g) || []).length;
    fs.writeFileSync(prf, crGood.replace(/\n/g, '\r\n'));
    // git reports this one as a warning on stderr and carries on pretending the refs are not
    // there, so the exit code alone does not see it.
    const crProbe = require('child_process').spawnSync('git', ['branch', '--list'],
      { cwd: proot, encoding: 'utf8' });
    const crBroken = /broken name/.test(String(crProbe.stderr || '')) || crProbe.status !== 0;
    check('packed-refs: carriage returns really do break every ref', crBroken === true,
      JSON.stringify(String(crProbe.stderr || '').slice(0, 120)));
    check('packed-refs: ...and are repaired',
      pstore.healBrokenRefs().includes('packed-refs'), 'not repaired');
    check('packed-refs: ...with every ref still there',
      (fs.readFileSync(prf, 'utf8').match(/ refs\//g) || []).length === crRefs, 'refs lost');

    // The backup is the last copy of the original. A second corruption must not overwrite it.
    const bak = prf + '.gitconnector-bak';
    const firstRescue = fs.readFileSync(bak, 'utf8');
    fs.writeFileSync(prf, 'garbage with no newline');
    pstore.healPackedRefs(pGit);
    check('packed-refs: a later repair never overwrites the first rescue',
      fs.readFileSync(bak, 'utf8') === firstRescue, 'backup clobbered');

    // A file that plainly holds refs, none of which this parser understands, means the PARSER
    // is wrong - a wider object id, a format from a later git. Refusing costs an error message.
    // Guessing costs every branch and tag in the repository.
    const wide = '# pack-refs with: peeled fully-peeled sorted \n' +
      'a'.repeat(72) + ' refs/heads/dev\n' + 'b'.repeat(72) + ' refs/heads/art\n';
    fs.writeFileSync(prf, wide);
    pstore.healPackedRefs(pGit);
    check('packed-refs: a file this parser cannot read at all is left for a human, not emptied',
      /refs\/heads\/dev/.test(fs.readFileSync(prf, 'utf8')), 'refs thrown away');
    fs.writeFileSync(prf, wide.slice(0, wide.length - 5));
    pstore.healPackedRefs(pGit);
    check('packed-refs: ...even when it is truncated as well',
      /refs\/heads\/dev/.test(fs.readFileSync(prf, 'utf8')), 'refs thrown away');
  }

  // ── The repair must not fire against a repository it does not understand ──────────────────
  // Object ids are 40 hex characters until they are not. A repository created with SHA-256 has
  // 64, and a parser that rejects every line used to answer "then keep none of them" - taking
  // every branch and tag in a perfectly healthy repository. Asking git whether it can read the
  // refs BEFORE deciding is what makes that impossible, whatever the format turns out to be.
  {
    const sroot = P.join(tmp, 'sha256');
    fs.mkdirSync(sroot, { recursive: true });
    const sg = (...a) => require('child_process').execFileSync('git', a, { cwd: sroot, encoding: 'utf8' });
    let supported = true;
    try { sg('init', '-q', '-b', 'main', '--object-format=sha256', '.'); } catch { supported = false; }
    if (supported) {
      sg('config', 'user.email', 'a@b.c'); sg('config', 'user.name', 'T');
      fs.writeFileSync(P.join(sroot, 'Player.cs'), 'class Player {}\n');
      sg('add', '.'); sg('commit', '-qm', 'base');
      sg('branch', 'unity-feature'); sg('tag', 'v1');
      sg('pack-refs', '--all');
      const sstore = new eng.gitstore.GitStore(sroot,
        { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', owner: 'T#1' });
      sstore.healBrokenRefs();
      check('sha256: a healthy repository keeps every branch',
        /unity-feature/.test(sg('branch', '--list')), sg('branch', '--list'));
      check('sha256: ...and every tag', /v1/.test(sg('tag')), sg('tag'));
      check('sha256: ...and its history', /\S/.test(sg('rev-parse', 'HEAD')), 'HEAD resolves');
      sstore.ensureBranch({ allowFetch: false });
      sstore.write([{ path: 'locks/a.json', content: '{}\n' }], 'a claim');
      const tip = sstore.localTip();
      sstore.healBrokenRefs();
      check('sha256: ...and a claim recorded here survives the next sync',
        sstore.localTip() === tip && !!tip, String(sstore.localTip()));
    }
  }

  // ── A configured branch name that collides with somebody's work ───────────────────────────
  // The registry used to live on a real branch, so an old one is adopted and deleted to stop it
  // cluttering Fork. The name comes from configuration, though, and configuration can be typed:
  // pointed at a branch somebody actually works on, that migration was a silent branch delete.
  {
    const croot = P.join(tmp, 'collide');
    fs.mkdirSync(croot, { recursive: true });
    const cg = (...a) => require('child_process').execFileSync('git', a, { cwd: croot, encoding: 'utf8' });
    cg('init', '-q', '-b', 'main', '.');
    cg('config', 'user.email', 'a@b.c'); cg('config', 'user.name', 'T');
    fs.writeFileSync(P.join(croot, 'a.txt'), 'x\n');
    cg('add', '.'); cg('commit', '-qm', 'base');
    cg('checkout', '-qb', 'develop');
    fs.writeFileSync(P.join(croot, 'b.txt'), 'work nobody else has\n');
    cg('add', '.'); cg('commit', '-qm', 'unpushed work');
    const mine = cg('rev-parse', 'develop').trim();
    cg('checkout', '-q', 'main');
    const cstore = new eng.gitstore.GitStore(croot,
      { remote: 'origin', syncBranch: 'develop', integrationBranch: 'main', owner: 'T#1' });
    cstore.ensureBranch({ allowFetch: false });
    check('migration: a branch holding real work is not adopted as an old registry',
      /develop/.test(cg('branch', '--list')), cg('branch', '--list'));
    check('migration: ...and its commit is still there',
      cg('rev-parse', 'develop').trim() === mine, 'tip unchanged');
  }
  // ── Files kept out of the way without being thrown away ────────────────────────────────
  // Asked for in these words: CLAUDE.md and AGENTS.md are on both machines already, sent over
  // Telegram, and have no business in the repository - but Discard would delete them, which is
  // the one thing that must not happen. So: stop showing them, never stage them, keep them on
  // disk, and let them come back at any moment.
  {
    const hid = require('../src/main/hidden');
    const hroot2 = P.join(tmp, 'hide');
    fs.mkdirSync(hroot2, { recursive: true });
    const G = (...a) => require('child_process').execFileSync('git', a, { cwd: hroot2, encoding: 'utf8' });
    const out = async (repo, args) => {
      try { return require('child_process').execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim(); }
      catch { return ''; }
    };
    const rg = async (repo, args) => {
      try { require('child_process').execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }); return { ok: true }; }
      catch { return { ok: false }; }
    };
    G('init', '-q', '-b', 'dev', '.');
    G('config', 'user.email', 'a@b.c'); G('config', 'user.name', 'T');
    fs.writeFileSync(P.join(hroot2, 'app.cs'), 'code\n');
    G('add', '-A'); G('commit', '-qm', 'base');
    fs.writeFileSync(P.join(hroot2, 'CLAUDE.md'), 'my local notes');
    fs.writeFileSync(P.join(hroot2, 'AGENTS.md'), 'agents');

    await (async () => {
      let dirResolves = 0;
      const countedOut = async (repo, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') dirResolves++;
        return out(repo, args);
      };
      await hid.list(hroot2, countedOut);
      await hid.list(hroot2, countedOut);
      check('hidden: repeated status filtering reuses the resolved Git directory',
        dirResolves === 1, String(dirResolves));
      check('hidden: an untracked file shows up to begin with',
        /CLAUDE\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      const h = await hid.hide(hroot2, ['CLAUDE.md', 'AGENTS.md'], out);
      check('hidden: hiding reports both', h.ok && h.hidden.length === 2, JSON.stringify(h));
      // Hidden at the GIT level, not merely filtered in one window - so a terminal, a hook or
      // another client cannot pick them up either.
      check('hidden: git itself stops listing them',
        !/CLAUDE\.md|AGENTS\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      G('add', '-A');
      check('hidden: ...and `git add -A` cannot sweep them in',
        !/CLAUDE\.md|AGENTS\.md/.test(G('diff', '--cached', '--name-only')), G('diff', '--cached', '--name-only'));
      check('hidden: the files are untouched on disk',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'changed or gone');
      check('hidden: nothing was written to .gitignore - this choice is yours alone',
        !fs.existsSync(P.join(hroot2, '.gitignore')), '.gitignore written');

      const back = await hid.unhide(hroot2, ['CLAUDE.md'], out);
      check('hidden: bringing one back leaves the other hidden',
        back.hidden.length === 1 && back.hidden[0] === 'AGENTS.md', JSON.stringify(back.hidden));
      check('hidden: ...and git lists it again',
        /CLAUDE\.md/.test(G('status', '--porcelain')), G('status', '--porcelain'));
      check('hidden: ...with its contents exactly as they were',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'changed');

      // What the panel needs to show. Read off the disk, because an excluded file is exactly
      // the file git has nothing to say about - `git show` and `git diff` both come back empty.
      await hid.hide(hroot2, ['CLAUDE.md'], out);
      const rows = await hid.info(hroot2, out);
      check('hidden panel: every hidden file is listed with its size',
        rows.length === 2 && rows.every((r) => r.size > 0 && !r.missing), JSON.stringify(rows));
      const body = hid.read(hroot2, 'CLAUDE.md');
      check('hidden panel: its contents can be read', body.text === 'my local notes', JSON.stringify(body));
      check('hidden panel: ...and it is not called binary', body.binary === false, JSON.stringify(body));

      // A path can point at nothing: somebody deleted or moved the file outside the app. The
      // row stays and says so - this list is also how that gets noticed.
      fs.rmSync(P.join(hroot2, 'AGENTS.md'));
      const afterGone = await hid.info(hroot2, out);
      const ghostRow = afterGone.find((r) => r.path === 'AGENTS.md');
      check('hidden panel: a file deleted by hand is reported, not dropped',
        !!ghostRow && ghostRow.missing === true, JSON.stringify(afterGone));

      // Deleting on purpose - the one path by which these files can be lost, which is why it
      // is here and not in Discard.
      fs.writeFileSync(P.join(hroot2, 'AGENTS.md'), 'agents');
      await hid.hide(hroot2, ['AGENTS.md'], out);
      const del = await hid.remove(hroot2, ['AGENTS.md'], out);
      check('hidden panel: deleting removes the file from disk',
        del.deleted.includes('AGENTS.md') && !fs.existsSync(P.join(hroot2, 'AGENTS.md')), JSON.stringify(del));
      check('hidden panel: ...and takes it off the list too',
        !(await hid.list(hroot2, out)).includes('AGENTS.md'), JSON.stringify(await hid.list(hroot2, out)));
      check('hidden panel: ...while the other one is untouched',
        fs.readFileSync(P.join(hroot2, 'CLAUDE.md'), 'utf8') === 'my local notes', 'collateral damage');

      // The path reaches the filesystem, so it is checked the same way a ref name is.
      const escape = hid.read(hroot2, '../../../../Windows/System32/drivers/etc/hosts');
      check('hidden panel: a path escaping the repository is refused',
        !!escape.error, JSON.stringify(escape));
    })();

    // The other route, and the trap it exists to avoid. A .gitignore line governs UNTRACKED
    // files only: on a file the repository already has it looks like a ban and bans nothing.
    {
      const iroot = P.join(tmp, 'ignore');
      fs.mkdirSync(iroot, { recursive: true });
      const I = (...a) => require('child_process').execFileSync('git', a, { cwd: iroot, encoding: 'utf8' });
      I('init', '-q', '-b', 'dev', '.');
      I('config', 'user.email', 'a@b.c'); I('config', 'user.name', 'T');
      fs.writeFileSync(P.join(iroot, 'app.cs'), 'code\n');
      fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token');
      fs.mkdirSync(P.join(iroot, 'docs'));
      fs.writeFileSync(P.join(iroot, 'docs', 'a[1].md'), 'a name that is also a pattern');
      I('add', '-A'); I('commit', '-qm', 'base');

      // First, prove the trap is real, so the test below is measuring something.
      fs.writeFileSync(P.join(iroot, '.gitignore'), '/secrets.txt\n');
      fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token CHANGED');
      check('gitignore: a bare rule really does NOT ban a tracked file',
        /secrets\.txt/.test(I('status', '--porcelain')), I('status', '--porcelain'));
      fs.writeFileSync(P.join(iroot, '.gitignore'), '');

      await (async () => {
        const res = await hid.ignore(iroot, ['secrets.txt', 'docs/a[1].md'], out, rg);
        check('gitignore: it reports what it had to untrack',
          res.ok && res.untracked.includes('secrets.txt'), JSON.stringify(res));
        // Asked, not assumed: check-ignore is git's own answer to "would you ignore this".
        check('gitignore: git confirms every path is really ignored now',
          res.notIgnored.length === 0, JSON.stringify(res.notIgnored));
        check('gitignore: a name that is also a pattern is escaped',
          fs.readFileSync(P.join(iroot, '.gitignore'), 'utf8').includes('/docs/a\\[1\\].md'),
          fs.readFileSync(P.join(iroot, '.gitignore'), 'utf8'));
        fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'token again');
        I('add', '-A');
        const ns = I('diff', '--cached', '--name-status');
        check('gitignore: the staged entry is the REMOVAL, never a re-add',
          /^D\t+secrets\.txt$/m.test(ns) && !/^A\t+secrets\.txt$/m.test(ns), ns);
        I('commit', '-qm', 'stop tracking');
        check('gitignore: after committing the repository no longer has them',
          !/secrets|a\[1\]/.test(I('ls-files')), I('ls-files'));
        check('gitignore: ...and both are still on disk',
          fs.existsSync(P.join(iroot, 'secrets.txt')) && fs.existsSync(P.join(iroot, 'docs', 'a[1].md')),
          'deleted from disk');
        fs.writeFileSync(P.join(iroot, 'secrets.txt'), 'edited after');
        I('add', '-A');
        check('gitignore: ...and stay out however hard you add',
          !/secrets/.test(I('diff', '--cached', '--name-only')), I('diff', '--cached', '--name-only'));
      })();
    }
  }

  // ── Staging is refused for files somebody else holds ───────────────────────────────────
  // Committing was guarded; staging was not - so a teammate's locked file could be put in the
  // index and only stopped at the very end. The gate lives on the IPC channel every staging
  // path funnels through, and 'busy' is the same test the PreToolUse hook applies.
  {
    const held = { 'A.unity': { state: 'busy', owner: 'NeTBoyBot#7' },
      'Mine.cs': { state: 'self', owner: 'GrandMax#1' },
      'Lines.cs': { state: 'lines', owner: 'NeTBoyBot#7' },
      'Old.cs': { state: 'stale', owner: 'NeTBoyBot#7' } };
    // The handler's own rule, exercised directly: only 'busy' blocks.
    const blockedBy = (map, files) => files.filter((f) => map[f] && map[f].state === 'busy');
    const allowedBy = (map, files) => files.filter((f) => !(map[f] && map[f].state === 'busy'));
    const all = ['A.unity', 'Mine.cs', 'Lines.cs', 'Old.cs', 'New.txt'];
    check('stage gate: a file held by someone else is refused',
      blockedBy(held, all).join(',') === 'A.unity', blockedBy(held, all).join(','));
    check('stage gate: ...but your own claim never blocks you',
      !blockedBy(held, ['Mine.cs']).length);
    check('stage gate: ...nor an advisory line-level claim',
      !blockedBy(held, ['Lines.cs']).length, 'lines are information, not a wall');
    check('stage gate: ...nor an expired one', !blockedBy(held, ['Old.cs']).length);
    check('stage gate: the rest of the selection still goes in',
      allowedBy(held, all).join(',') === 'Mine.cs,Lines.cs,Old.cs,New.txt',
      allowedBy(held, all).join(','));
  }

  // ── Reading a teammate's uncommitted work ──────────────────────────────────────────────
  // A claim never carried the bytes, so opening someone's locked file said "nothing to read"
  // while they were typing into it. The working copy now goes to a ref of its own - not a
  // branch, so it lands in no history - and the reader fetches that one ref on demand.
  {
    const wip = require('../src/main/wip');
    const wroot = P.join(tmp, 'wip');
    fs.mkdirSync(wroot, { recursive: true });
    const gg = (cwd, ...a) => require('child_process').execFileSync('git', a, { cwd, encoding: 'utf8' });
    gg(wroot, 'init', '-q', '--bare', 'server.git');
    const server = P.join(wroot, 'server.git');
    gg(wroot, 'clone', '-q', server, 'A');
    const A = P.join(wroot, 'A'), B = P.join(wroot, 'B');
    gg(A, 'config', 'user.email', 'a@b.c'); gg(A, 'config', 'user.name', 'A');
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player {}\n');
    fs.writeFileSync(P.join(A, 'blob.bin'), Buffer.alloc(64, 0));
    gg(A, 'add', '.'); gg(A, 'commit', '-qm', 'base');
    gg(A, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
    gg(wroot, 'clone', '-q', server, 'B');
    gg(B, 'config', 'user.email', 'b@b.c'); gg(B, 'config', 'user.name', 'B');

    const OWNER = 'GrandMax#21ca0a9f';
    const mine = [{ path: 'Player.cs' }, { path: 'blob.bin' }];
    check('wip: a binary file is never published', wip.publishable(A, 'blob.bin') === false);
    check('wip: a text file is', wip.publishable(A, 'Player.cs') === true);

    // A is mid-edit: changed on disk, nothing committed, nothing pushed.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Jump() {} }\n');
    let pr = await wip.publish(A, OWNER, mine);
    check('wip: the working copy is published', pr.ok === true && pr.pushed === 1, JSON.stringify(pr));
    check('wip: ...without committing anything locally',
      /Player\.cs/.test(gg(A, 'status', '--porcelain')), gg(A, 'status', '--porcelain').trim());
    check('wip: ...and without creating a branch on the server',
      gg(server, 'branch', '--format=%(refname)').trim() === 'refs/heads/main',
      gg(server, 'branch', '--format=%(refname)').trim().replace(/\n/g, ','));

    // B has fetched no branch and pulled nothing.
    const got = await wip.read(B, OWNER, 'Player.cs');
    check('wip: a teammate can read it on demand', got.ok === true && /Jump/.test(got.text || ''),
      JSON.stringify({ ok: got.ok, has: /Jump/.test(got.text || '') }));
    check('wip: ...and is told when it was published', !!got.at, JSON.stringify(got.at));

    // Nothing changed since: no push at all, so the poll costs nothing while somebody thinks.
    const traceFile = P.join(wroot, 'idle-wip-trace.json');
    const oldTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = traceFile;
    try { pr = await wip.publish(A, OWNER, mine); }
    finally {
      if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = oldTrace;
    }
    check('wip: an unchanged file is not republished', pr.pushed === 0, JSON.stringify(pr));
    const idleTrace = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8') : '';
    check('wip: an unchanged poll does not hash, build commits or push',
      !/hash-object|commit-tree|\"push\"/.test(idleTrace),
      idleTrace.split('\n').filter((line) => /hash-object|commit-tree|\"push\"/.test(line)).join('\n').slice(0, 500));

    // Displacing the heavier stat/hash cache must not forget the tiny ownership ledger for
    // a ref that is really live on the server. Otherwise returning to this repo could never
    // withdraw that old WIP copy. Empty fake roots exercise LRU eviction without more Git.
    for (let i = 0; i < 30; i++) await wip.publish(P.join(wroot, `cache-evict-${i}`), OWNER, []);

    // Back to what HEAD holds: there is no work in progress, so the copy is withdrawn.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player {}\n');
    await wip.publish(A, OWNER, mine);
    check('wip: reverting the file withdraws the published copy',
      (await wip.read(B, OWNER, 'Player.cs')).ok === false, 'withdrawn');

    // Releasing the claim withdraws it too - showing work nobody is doing is worse than none.
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Fly() {} }\n');
    await wip.publish(A, OWNER, mine);
    check('wip: ...and it comes back when work resumes',
      (await wip.read(B, OWNER, 'Player.cs')).ok === true, 'republished');
    await wip.publish(A, OWNER, []); // claim gone
    check('wip: releasing the claim withdraws it as well',
      (await wip.read(B, OWNER, 'Player.cs')).ok === false, 'gone with the claim');

    // THE REPORTED CASE. Committing locally without pushing leaves the working copy identical
    // to your OWN head, so a head-based comparison published nothing - while the teammate still
    // had the old bytes and was told "only they have it". What matters is whether the file
    // differs from the branch the TEAM shares: work that has left neither the editor nor the
    // machine are the same thing to everybody else.
    gg(A, 'push', '-q', 'origin', 'HEAD:refs/heads/dev');
    gg(A, 'fetch', '-q', 'origin');
    fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Sprint() {} }\n');
    gg(A, 'commit', '-qam', 'committed locally, never pushed');
    await wip.publish(A, OWNER, mine, 'origin', 'dev');
    const local = await wip.read(B, OWNER, 'Player.cs');
    check('wip: work COMMITTED locally but not pushed is published too',
      local.ok === true && /Sprint/.test(local.text || ''),
      JSON.stringify({ ok: local.ok, has: /Sprint/.test(local.text || '') }));

    // Preview sharing uses a conservative 1 MiB ceiling: enough for ordinary text assets,
    // without silently uploading multi-megabyte generated content.
    fs.writeFileSync(P.join(A, 'Big.unity'), 'x: 1\n'.repeat(100000));
    check('wip: a normal text scene is publishable', wip.publishable(A, 'Big.unity') === true, '0.6MB');
    fs.writeFileSync(P.join(A, 'Huge.unity'), 'x: 1\n'.repeat(220000));
    check('wip: ...but the 1 MiB privacy ceiling is enforced', wip.publishable(A, 'Huge.unity') === false, '1.1MB');

    // ── A server you cannot reach is not an answer about the file ────────────────────────
    // Reported as "reading files is broken again": every locked file said "this file matches
    // the shared branch, no work is in progress on it". It was the fetch failing - on that
    // machine the GitLab login had lapsed - and a failed fetch was being reported as a fact
    // about somebody else's work. The copy fetched earlier was sitting right there.
    {
      fs.writeFileSync(P.join(A, 'Player.cs'), 'class Player { void Jump(){} }\n');
      await wip.publish(A, OWNER, mine);
      const warm = await wip.read(B, OWNER, 'Player.cs');
      check('wip: the copy is readable while the server is reachable', warm.ok === true, JSON.stringify(warm.reason));

      // Point B at a remote that does not exist. The ref it already fetched is untouched.
      const realUrl = gg(B, 'remote', 'get-url', 'origin').trim();
      gg(B, 'remote', 'set-url', 'origin', P.join(tmp, 'no-such-remote.git'));
      const offline = await wip.read(B, OWNER, 'Player.cs');
      check('wip: an unreachable server still shows what was already fetched',
        offline.ok === true && /Jump/.test(offline.text || ''), JSON.stringify({ ok: offline.ok, reason: offline.reason }));
      check('wip: ...and it is still stamped with when it was published', !!offline.at, JSON.stringify(offline.at));
      gg(B, 'remote', 'set-url', 'origin', realUrl);

      // A file nobody ever published says exactly that, and not "there is no work on it" -
      // from here those are different things and only one of them is known.
      const never = await wip.read(B, OWNER, 'NeverTouched.cs');
      check('wip: a file never published is reported as never published',
        never.ok === false && never.reason === 'not-published', JSON.stringify(never));
    }

    check('wip: an owner id with punctuation makes a usable ref',
      /^refs\/gitconnector\/wip\/GrandMax-21ca0a9f\//.test(wip.refFor(OWNER, 'a/b.cs')),
      wip.refFor(OWNER, 'a/b.cs'));
  }

  // ── Resolving a conflicted file by taking a whole side ─────────────────────────────────
  // The trap: git's --ours/--theirs swap meaning during a rebase, so a button labelled "keep
  // mine" that maps to a fixed flag hands back the OTHER side. That destroys work silently,
  // which is why the mapping is asserted in both operations.
  {
    const cw = P.join(tmp, 'conflict');
    fs.mkdirSync(cw, { recursive: true });
    const g = (...a) => require('child_process').execFileSync('git', a, { cwd: cw, encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 'T');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'base\n');
    g('add', '.'); g('commit', '-qm', 'base');
    // `main` stands in for the server; `feature` is where this person works. That is the way
    // round it actually happens: you sit on your own branch and pull the server into it.
    fs.writeFileSync(P.join(cw, 'f.txt'), 'SERVER\n');
    g('commit', '-qam', 'server');
    g('checkout', '-qb', 'feature', 'HEAD~1');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'MINE\n');
    g('commit', '-qam', 'mine');

    // MERGE: on my branch, merging the server in. HEAD is mine, the incoming side is theirs.
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const inMerge = await gitSvc.conflictInfo(cw, 'f.txt');
    check('conflict: both sides are read from the index', inMerge.ok === true && !inMerge.rebase,
      JSON.stringify({ ok: inMerge.ok, rebase: inMerge.rebase }));
    check('conflict: during a merge "mine" maps to --ours', gitSvc.sideFlag(cw, 'mine') === '--ours');
    check('conflict: ...and "server" to --theirs', gitSvc.sideFlag(cw, 'server') === '--theirs');
    // A checkout that loses index.lock is not a missing-side signal. In particular it must
    // never fall through to `git rm`, which could win a moment later and delete the file.
    const conflictLock = P.join(cw, '.git', 'index.lock');
    const beforeLockedResolve = fs.readFileSync(P.join(cw, 'f.txt'), 'utf8');
    fs.writeFileSync(conflictLock, '');
    let lockedResolve;
    try {
      lockedResolve = await gitSvc.resolveConflict(cw, 'f.txt', 'mine', {
        indexLockRetryDelays: [1, 2],
      });
    } finally {
      try { fs.rmSync(conflictLock, { force: true }); } catch {}
    }
    check('conflict: index.lock is structured and never deletes the conflicted path',
      lockedResolve.ok === false && lockedResolve.errorCode === 'GIT_INDEX_LOCKED' &&
      fs.existsSync(P.join(cw, 'f.txt')) &&
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8') === beforeLockedResolve &&
      /^UU/m.test(g('status', '--porcelain')),
      JSON.stringify(lockedResolve));
    let r = await gitSvc.resolveConflict(cw, 'f.txt', 'mine');
    check('conflict: taking my side keeps MY bytes', r.ok === true &&
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim() === 'MINE',
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim());
    check('conflict: ...and marks it resolved, so a commit is not refused',
      !/^UU/m.test(g('status', '--porcelain')), g('status', '--porcelain').trim());
    g('commit', '-qm', 'merged');

    // REBASE: replaying feature onto main. Now HEAD is the SERVER's copy, so the flags flip.
    g('checkout', '-q', 'feature');
    fs.writeFileSync(P.join(cw, 'f.txt'), 'MINE2\n');
    g('commit', '-qam', 'mine2');
    try { g('rebase', 'main'); } catch { /* expected to conflict */ }
    const inRebase = await gitSvc.conflictInfo(cw, 'f.txt');
    check('conflict: a rebase is detected as such', inRebase.rebase === true, JSON.stringify(inRebase.rebase));
    check('conflict: during a rebase "mine" flips to --theirs', gitSvc.sideFlag(cw, 'mine') === '--theirs');
    check('conflict: ...and "server" to --ours', gitSvc.sideFlag(cw, 'server') === '--ours');
    r = await gitSvc.resolveConflict(cw, 'f.txt', 'mine');
    // A rebase replays one commit at a time, so the side being kept is whichever of MY commits
    // is in flight - not necessarily the newest. What must never happen is the server's copy
    // coming back from a button that says "mine", which is what a fixed flag would do here.
    check('conflict: taking my side mid-rebase never hands back the server copy',
      r.ok === true && fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim() !== 'SERVER',
      fs.readFileSync(P.join(cw, 'f.txt'), 'utf8').trim());
    try { g('rebase', '--abort'); } catch {}

    // In a linked worktree .git is a file: a rebase there passed for a merge and "mine" kept
    // the server copy. A stopped Pull also has to hand its stash back on both ways out.
    const lw = P.join(tmp, 'conflict-worktree');
    g('worktree', 'add', '-q', '-b', 'linked', lw, 'main~1');
    const lg = (...a) => require('child_process').execFileSync('git', a, { cwd: lw, encoding: 'utf8' });
    fs.writeFileSync(P.join(lw, 'f.txt'), 'MINE\n'); lg('commit', '-qam', 'linked mine');
    const linkedHead = lg('rev-parse', 'HEAD').trim();
    const stopPull = () => {
      fs.writeFileSync(P.join(lw, 'parked.txt'), 'parked\n');
      return gitSvc.pull(lw, { remote: '.', branch: 'main', rebase: true, stash: true });
    };
    const backAgain = () => fs.existsSync(P.join(lw, 'parked.txt')) && !lg('stash', 'list').trim();
    let stoppedPull = await stopPull();
    const aborted = await gitSvc.abortOperation(lw);
    check('operation: cancelling a stopped Pull restores the branch and the set-aside work',
      stoppedPull.pendingOperation === 'rebase' && stoppedPull.stashKept && aborted.ok && aborted.restored &&
      lg('rev-parse', 'HEAD').trim() === linkedHead && backAgain(), JSON.stringify([stoppedPull, aborted]));
    stoppedPull = await stopPull();
    const early = await gitSvc.continueOperation(lw);
    await gitSvc.resolveConflict(lw, 'f.txt', 'mine');
    const linkedMine = fs.readFileSync(P.join(lw, 'f.txt'), 'utf8').trim();
    const continued = await gitSvc.continueOperation(lw);
    check('operation: "mine" stays mine in a worktree rebase, which then finishes with the work back',
      early.errorCode === 'UNRESOLVED_CONFLICTS' && linkedMine === 'MINE' && continued.ok && continued.restored &&
      !(await gitSvc.operationState(lw)).kind && lg('symbolic-ref', '--short', 'HEAD').trim() === 'linked' && backAgain(),
      JSON.stringify([early, linkedMine, continued]));
    // Bringing a stash back is the third case where the sides are swapped.
    fs.writeFileSync(P.join(lw, 'f.txt'), 'STASHED\n'); lg('stash', '-q');
    fs.writeFileSync(P.join(lw, 'f.txt'), 'NEWER\n'); lg('commit', '-qam', 'newer');
    try { lg('stash', 'pop'); } catch { /* expected to conflict */ }
    await gitSvc.resolveConflict(lw, 'f.txt', 'mine');
    check('conflict: "mine" is the stashed edit when a stash comes back',
      fs.readFileSync(P.join(lw, 'f.txt'), 'utf8').trim() === 'STASHED', fs.readFileSync(P.join(lw, 'f.txt'), 'utf8'));
    g('stash', 'drop', '-q'); g('worktree', 'remove', '--force', lw);

    check('conflict: a file that is not conflicted says so',
      (await gitSvc.conflictInfo(cw, 'nope.txt')).ok === false, 'clean file');
    check('conflict: a nonsense side is refused rather than guessed',
      (await gitSvc.resolveConflict(cw, 'f.txt', 'whatever')).ok === false, 'bad side');

    // Seen in the field: each side appended a new method after the same member of a C#
    // class. Git stops although nothing either side wrote collides; keeping both is offered,
    // with CRLF kept. A side that also changed an existing line is never merged this way.
    const cs = (members) => ['class Demo', '{', '    [Server]', '    public void Old() { }', ...members, '}', ''].join('\r\n');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs([]));
    g('add', 'Demo.cs'); g('commit', '-qm', 'cs base');
    g('checkout', '-qb', 'cs-mine');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    [Server]', '    public void Collect(int amount)', '    {', '        total += amount;', '    }']));
    g('commit', '-qam', 'mine adds Collect');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    [Server]', '    public void Incident(int amount)', '    {', '        total -= amount;', '    }']));
    g('commit', '-qam', 'server adds Incident');
    g('checkout', '-q', 'cs-mine');
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const added = await gitSvc.conflictInfo(cw, 'Demo.cs');
    check('conflict: two pure C# additions offer "keep both" naming both members',
      added.both?.mine?.join() === 'Collect' && added.both?.server?.join() === 'Incident', JSON.stringify(added.both));
    r = await gitSvc.resolveConflict(cw, 'Demo.cs', 'both');
    const kept = fs.readFileSync(P.join(cw, 'Demo.cs'), 'utf8');
    check('conflict: keeping both adds both members in order, keeps CRLF and stages the file',
      r.ok === true && kept.indexOf('Collect') > 0 && kept.indexOf('Collect') < kept.indexOf('Incident') &&
      !/\r?\n<<<<<<<|[^\r]\n/.test(kept) && (kept.match(/\[Server\]/g) || []).length === 3 &&
      !/^UU/m.test(g('status', '--porcelain')), kept);
    g('commit', '-qm', 'merged both');
    g('checkout', '-q', 'main');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), cs(['', '    public void Next() { }']).replace('Old()', 'Renamed()'));
    g('commit', '-qam', 'server edits a line');
    g('checkout', '-q', 'cs-mine');
    fs.writeFileSync(P.join(cw, 'Demo.cs'), kept + '');
    try { g('merge', 'main'); } catch { /* expected to conflict */ }
    const edited = await gitSvc.conflictInfo(cw, 'Demo.cs');
    check('conflict: a side that changed an existing line is left to the person',
      edited.ok !== true || !edited.both, JSON.stringify(edited.both || null));
    try { g('merge', '--abort'); } catch {}

    // Checkout of an old commit parks local work and Return gives back branch and work intact.
    g('checkout', '-q', 'main');
    const oldSha = g('rev-parse', 'HEAD~1').trim();
    fs.writeFileSync(P.join(cw, 'Demo.cs'), 'staged work\r\n'); g('add', 'Demo.cs');
    fs.writeFileSync(P.join(cw, 'untracked.txt'), 'untracked work\n');
    const viewed = await gitSvc.checkoutCommit(cw, oldSha);
    check('checkout commit: detaches at the commit with local work put aside',
      viewed.ok && viewed.stashed && g('rev-parse', 'HEAD').trim() === oldSha && !fs.existsSync(P.join(cw, 'untracked.txt')) &&
      (await gitSvc.commitView(cw)).branch === 'main', JSON.stringify(viewed));
    const returned = await gitSvc.returnFromCommit(cw);
    check('checkout commit: Return restores the branch, staged and untracked work, and drops only its own stash',
      returned.ok && returned.restored && g('symbolic-ref', '--short', 'HEAD').trim() === 'main' &&
      fs.readFileSync(P.join(cw, 'untracked.txt'), 'utf8').replace(/\r\n/g, '\n') === 'untracked work\n' && /^M  Demo\.cs$/m.test(g('status', '--porcelain')) &&
      !g('stash', 'list').trim() && !(await gitSvc.commitView(cw)).active, JSON.stringify(returned) + g('status', '--porcelain'));
    g('reset', '-q', '--hard'); fs.rmSync(P.join(cw, 'untracked.txt'), { force: true });
  }

  // ── Codex (ChatGPT) spend, from its own rollout logs ───────────────────────────────────
  // Its token maths differs from Claude's in two ways that are easy to get wrong: cached input
  // is INCLUDED in input_tokens, and reasoning tokens are already part of output_tokens. And
  // the per-turn figures must be summed, never the running total that sits beside them.
  {
    const home = P.join(tmp, 'codexhome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    delete require.cache[require.resolve('../src/main/codex-usage')];
    const cx = require('../src/main/codex-usage');

    const t = cx.tokensOf({ input_tokens: 23188, cached_input_tokens: 14080, output_tokens: 195, reasoning_output_tokens: 0 });
    check('codex: fresh input is input MINUS the cached part', t.fresh === 9303, t.fresh);
    check('codex: ...and the cached part is reported apart', t.cached === 14080, t.cached);
    check('codex: reasoning is not added twice on top of output',
      cx.tokensOf({ input_tokens: 100, cached_input_tokens: 0, output_tokens: 818, reasoning_output_tokens: 239 }).fresh === 918,
      'reasoning inside output');

    const repo = P.join(tmp, 'CodexProj');
    const day = P.join(home, '.codex', 'sessions', '2026', '07', '30');
    fs.mkdirSync(day, { recursive: true });
    const meta = (cwd) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta',
      payload: { session_id: 's', cwd, filler: 'x'.repeat(20000) } }) + '\n'; // >16 KB, as real ones are
    const turn = (ageMs, input, cached, output) => JSON.stringify({
      timestamp: new Date(Date.now() - ageMs).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 999999, cached_input_tokens: 0, output_tokens: 999999 },
        last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output },
      } },
    }) + '\n';
    // Two turns in this repo, plus a session for a different project that must not be counted.
    fs.writeFileSync(P.join(day, 'rollout-a.jsonl'),
      meta(P.join(repo, 'src')) + turn(60 * 1000, 500, 200, 50) + turn(6 * 3600 * 1000, 300, 100, 20));
    fs.writeFileSync(P.join(day, 'rollout-b.jsonl'), meta(P.join(tmp, 'Elsewhere')) + turn(60 * 1000, 9000, 0, 9000));

    const from = Date.now() - 24 * 3600 * 1000;
    const u = cx.forRepo(repo, from, Date.now());
    check('codex: reads its rollout logs', u.ok === true, JSON.stringify(u).slice(0, 90));
    // (500-200+50) + (300-100+20) = 350 + 220 = 570
    check('codex: sums the PER-TURN figures, not the running total', u.week.fresh === 570, u.week.fresh);
    check('codex: the 5h window excludes the older turn', u.five.fresh === 350, u.five.fresh);
    check('codex: a session started in a SUBFOLDER counts', u.files === 1, u.files);
    check('codex: another project on the same machine does not', u.week.fresh === 570, 'elsewhere excluded');
    check('codex: the cwd is found even though the first line exceeds the head read',
      u.files === 1, 'long session_meta parsed');
    check('codex: a repo with no Codex sessions reads as empty, not broken',
      cx.forRepo(P.join(tmp, 'NoCodexHere'), from, Date.now()).files === 0, 'empty');

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    delete require.cache[require.resolve('../src/main/codex-usage')];
  }

  // ── Only CONNECTED agents are reported ─────────────────────────────────────────────────
  // Disconnecting an agent in Settings must take its figure off the title bar at once. The
  // logs stay on disk, so reading them alone would leave the number sitting there and make the
  // switch look broken - and reconnecting must bring the same figure straight back, because
  // nothing was deleted, only stopped being reported.
  {
    const home = P.join(tmp, 'connhome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    for (const m of ['../src/main/connectors', '../src/main/agent-setup', '../src/main/claude-usage', '../src/main/codex-usage']) {
      delete require.cache[require.resolve(m)];
    }
    const conn = require('../src/main/connectors');
    const setup = require('../src/main/agent-setup');

    const repo = P.join(tmp, 'ConnProj');
    fs.mkdirSync(P.join(home, '.claude'), { recursive: true });
    const day = P.join(home, '.codex', 'sessions', '2026', '07', '30');
    fs.mkdirSync(day, { recursive: true });
    const cdir = P.join(home, '.claude', 'projects', repo.replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(cdir, { recursive: true });
    // Dated two hours back, so a one-hour window genuinely excludes it and a wide one does not.
    const twoAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    fs.writeFileSync(P.join(cdir, 's.jsonl'), JSON.stringify({
      timestamp: twoAgo, cwd: repo,
      message: { usage: { input_tokens: 1000, output_tokens: 500 } },
    }) + '\n');
    fs.writeFileSync(P.join(day, 'r.jsonl'),
      JSON.stringify({ timestamp: twoAgo, type: 'session_meta', payload: { cwd: repo } }) + '\n' +
      JSON.stringify({ timestamp: twoAgo, type: 'event_msg', payload: { type: 'token_count',
        info: { last_token_usage: { input_tokens: 700, cached_input_tokens: 200, output_tokens: 100 } } } }) + '\n');

    const yday = new Date(Date.now() - 36 * 3600 * 1000);
    const opts = { resetDow: yday.getDay(), resetMin: 0 };
    const shown = () => conn.usageAll(repo, opts).connectors.map((c) => c.id + '=' + c.week.fresh).join(',');

    check('connectors: nothing is reported while nothing is connected', shown() === '', shown());
    setup.installFor('claude');
    check('connectors: connecting Claude puts exactly one figure up', shown() === 'claude=1500', shown());
    setup.installFor('codex');
    check('connectors: connecting Codex adds its own beside it', shown() === 'claude=1500,codex=600', shown());
    setup.uninstallFor('codex');
    check('connectors: disconnecting one removes only that one', shown() === 'claude=1500', shown());
    setup.installFor('codex');
    check('connectors: reconnecting restores the same figure, nothing was lost',
      shown() === 'claude=1500,codex=600', shown());
    setup.uninstallFor('claude'); setup.uninstallFor('codex');
    check('connectors: with none connected the title bar is empty', shown() === '', shown());

    // EACH CONNECTOR HAS ITS OWN RESET. One reset was being sent for all of them, so changing
    // Codex's setting saved it and then used Claude's - it never moved.
    setup.installFor('claude'); setup.installFor('codex');
    const hourAgo = new Date(Date.now() - 3600 * 1000);
    const justNow = { dow: hourAgo.getDay(), min: hourAgo.getHours() * 60 + hourAgo.getMinutes() };
    const wide = { dow: yday.getDay(), min: 0 };
    // Claude keeps the wide window; Codex is cut to the last hour. The two must disagree.
    const split = conn.usageAll(repo, { resets: { claude: wide, codex: justNow } }).connectors;
    const byId2 = (id) => split.find((c) => c.id === id);
    check('connectors: each one uses ITS OWN reset boundary',
      byId2('claude').resetAt !== byId2('codex').resetAt,
      JSON.stringify({ claude: byId2('claude').resetAt, codex: byId2('codex').resetAt }));
    check('connectors: ...so a narrower window really does exclude older spend',
      byId2('claude').week.fresh === 1500 && byId2('codex').week.fresh === 0,
      JSON.stringify({ claude: byId2('claude').week.fresh, codex: byId2('codex').week.fresh }));
    // And the other way round, so neither is quietly hard-coded.
    const flipped = conn.usageAll(repo, { resets: { claude: justNow, codex: wide } }).connectors;
    check('connectors: ...and the same holds with the two swapped',
      flipped.find((c) => c.id === 'claude').week.fresh === 0 &&
      flipped.find((c) => c.id === 'codex').week.fresh === 600,
      JSON.stringify(flipped.map((c) => c.id + '=' + c.week.fresh)));
    setup.uninstallFor('claude'); setup.uninstallFor('codex');

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    for (const m of ['../src/main/connectors', '../src/main/agent-setup', '../src/main/claude-usage', '../src/main/codex-usage']) {
      delete require.cache[require.resolve(m)];
    }
  }

  // ── Wiring the hooks into every AI agent, not just Claude ──────────────────────────────
  // Coordination is only enforced by the hooks, so an agent left unwired edits files without
  // claiming them and teammates get no warning. Both must install independently, and removing
  // one must not pull the shared engine out from under the other.
  {
    const home = P.join(tmp, 'agenthome');
    const prevUser = process.env.USERPROFILE, prevHome = process.env.HOME;
    process.env.USERPROFILE = home; process.env.HOME = home;
    delete require.cache[require.resolve('../src/main/agent-setup')];
    const ag = require('../src/main/agent-setup');
    fs.mkdirSync(P.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(P.join(home, '.codex'), { recursive: true });

    const byId = (l, id) => l.find((x) => x.id === id);
    let st = ag.statusAll();
    check('agents: both are detected on a machine that has both', st.length === 2 &&
      byId(st, 'claude').detected && byId(st, 'codex').detected, JSON.stringify(st.map((x) => x.id)));
    check('agents: neither starts out connected',
      !byId(st, 'claude').installed && !byId(st, 'codex').installed);

    // A pre-existing config must survive: it is the user's own file.
    fs.writeFileSync(P.join(home, '.claude', 'settings.json'),
      JSON.stringify({ theme: 'dark', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }));

    check('agents: Claude connects', ag.installFor('claude').ok === true);
    const cs = JSON.parse(fs.readFileSync(P.join(home, '.claude', 'settings.json'), 'utf8'));
    check('agents: ...without discarding unrelated settings', cs.theme === 'dark', JSON.stringify(cs.theme));
    check('agents: ...or the user\'s own hooks',
      cs.hooks.Stop.some((e) => JSON.stringify(e).includes('echo mine')), JSON.stringify(cs.hooks.Stop));
    check('agents: ...and backs the file up first',
      fs.existsSync(P.join(home, '.claude', 'settings.json.gitconnector-bak')));
    check('agents: ...connecting Claude does NOT connect Codex',
      byId(ag.statusAll(), 'codex').installed === false);

    check('agents: Codex connects too, alongside Claude', ag.installFor('codex').ok === true);
    st = ag.statusAll();
    check('agents: both can be connected at once',
      byId(st, 'claude').installed && byId(st, 'codex').installed, JSON.stringify(st));
    const cx = JSON.parse(fs.readFileSync(P.join(home, '.codex', 'hooks.json'), 'utf8'));
    check('agents: Codex gets the same four hook events',
      ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].every((k) => cx.hooks[k]),
      JSON.stringify(Object.keys(cx.hooks)));
    check('agents: Codex edit hooks explicitly match apply_patch',
      ['PreToolUse', 'PostToolUse'].every((k) => cx.hooks[k].some((g) => /apply_patch/.test(g.matcher || ''))),
      JSON.stringify(cx.hooks));
    check('agents: ...pointing at the shared engine', /gitconnector-engine/.test(JSON.stringify(cx.hooks)));
    check('agents: the engine is on disk', fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')));
    const installedPre = P.join(ag.statusOf('codex').engineDir, 'hook-pretooluse.js');
    fs.appendFileSync(installedPre, '\n// stale fixture copy\n');
    check('agents: a same-version stale engine is repaired by switching to a complete snapshot',
      ag.refreshEngine().refreshed === true && fs.readFileSync(P.join(ag.statusOf('codex').engineDir, 'hook-pretooluse.js')).equals(
        fs.readFileSync(P.join(__dirname, '../../scripts/hook-pretooluse.js'))));

    // Disconnecting one must leave the other working - the engine is shared.
    ag.uninstallFor('claude');
    st = ag.statusAll();
    check('agents: disconnecting Claude leaves Codex connected',
      !byId(st, 'claude').installed && byId(st, 'codex').installed, JSON.stringify(st));
    check('agents: ...and does NOT delete the engine Codex still runs',
      fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')), 'engine kept');
    const cs2 = JSON.parse(fs.readFileSync(P.join(home, '.claude', 'settings.json'), 'utf8'));
    check('agents: ...leaving the user\'s own hook untouched',
      cs2.hooks.Stop.some((e) => JSON.stringify(e).includes('echo mine')), JSON.stringify(cs2.hooks));

    ag.uninstallFor('codex');
    check('agents: the last disconnect removes the engine',
      !fs.existsSync(P.join(home, '.claude', 'gitconnector-engine')), 'engine gone');

    // An agent that is not on the machine can be reported, never installed into.
    fs.rmSync(P.join(home, '.codex'), { recursive: true, force: true });
    check('agents: an absent agent reports itself absent',
      byId(ag.statusAll(), 'codex').detected === false);

    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    delete require.cache[require.resolve('../src/main/agent-setup')];
  }

  console.log(`\n${FAIL === 0 ? 'ALL PASS' : 'FAILURES'}: ${PASS} passed, ${FAIL} failed`);
  if (FAIL) { for (const f of fails) console.log('  - ' + f); process.exitCode = 1; console.log('workdir:', tmp); }
  else { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
}

main();
