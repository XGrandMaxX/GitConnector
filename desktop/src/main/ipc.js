'use strict';

/**
 * IPC surface for the renderer. Every handler is wrapped so a thrown error becomes
 * a structured { ok:false, error } instead of crashing the app.
 */

const path = require('path');
const repoAccess = require('./repo-access');
const appSettings = require('./app-settings');
const gitSvc = require('./git-service');
const hidden = require('./hidden');
const { LockService } = require('./lock-service');
const claudeSetup = require('./claude-setup');

/**
 * How many index-mutating git commands are running right now.
 *
 * This is the only thing that is genuinely unsafe to interrupt - a background fetch or
 * a registry read is not. The updater used to treat "a poll is happening" as busy,
 * which, with a poll every 8 seconds taking 2-5 of them, refused the restart about half
 * the time.
 */
let inFlight = 0;
const mutationsInFlight = () => inFlight;

const gitHooks = require('./git-hooks');

// A commit count changes only when a source ref moves. The overview is polled every few
// seconds, while rev-list --count --all can walk a large graph for hundreds of milliseconds.
// Keep the answer against the already-computed refs signature and bound the map so closing
// many repositories during one long Windows session cannot retain them forever.
const commitCountCache = new Map();
const MAX_OVERVIEW_CACHE = 48;
function rememberCommitCount(repo, refsSig, count) {
  commitCountCache.delete(repo);
  commitCountCache.set(repo, { refsSig, count });
  while (commitCountCache.size > MAX_OVERVIEW_CACHE) {
    commitCountCache.delete(commitCountCache.keys().next().value);
  }
  return count;
}

/** The hidden set for a repository, or an empty one if it cannot be read. */
async function hiddenSet(repo) {
  try { return new Set(await hidden.list(repo, gitSvc.out)); } catch { return new Set(); }
}

/**
 * The working-tree status with hidden files taken out.
 *
 * ONE function, used by every caller, on purpose. The list is read on two channels - the
 * combined overview the window polls, and the plain status read - and filtering only the
 * second one would have left the hidden files showing in the main list, which is the only
 * place anybody looks. A hidden file has to be hidden on every route or it is not hidden.
 */
async function statusFiltered(repo) {
  const [st, gone] = await Promise.all([gitSvc.status(repo), hiddenSet(repo)]);
  return filterStatus(st, gone);
}

function filterStatus(st, gone) {
  if (!gone.size) return st;
  const keep = (e) => !gone.has(typeof e === 'string' ? e : e.path);
  return {
    staged: st.staged.filter(keep),
    unstaged: st.unstaged.filter(keep),
    untracked: st.untracked.filter(keep),
    conflicted: st.conflicted.filter(keep),
    hiddenCount: gone.size,
  };
}

function registerIpc(ipcMain, { repoManager }) {
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (_evt, payload = {}) => {
      try {
        return { ok: true, data: await fn(payload) };
      } catch (err) {
        return { ok: false, error: err && err.message ? err.message : String(err) };
      }
    });
  };

  /**
   * Index-mutating handlers run one at a time. Two of them in flight together (a fast
   * double-click on Stage, or Commit landing while a hunk is being applied) means two
   * git processes racing for .git/index.lock, and the loser dies with a fatal.
   *
   * Deliberately NOT applied to fetch/pull/push: those have no timeout here, and a
   * hung network call must never be able to block staging. Cross-process contention
   * (the lock worker, Claude Code hooks) is handled by the retry in git-service, since
   * no in-process mutex can reach another process.
   */
  let gate = Promise.resolve();
  const handleMut = (channel, fn) => {
    handle(channel, (payload) => {
      const run = () => {
        inFlight++;
        return Promise.resolve()
          .then(() => fn(payload))
          .finally(() => { inFlight--; });
      };
      gate = gate.then(run, run); // a rejection must not wedge the queue
      return gate;
    });
  };

  // ---- repositories ------------------------------------------------------
  handle('repos:list', () => repoManager.list());
  handle('repos:readFork', () => repoManager.readForkRepos());
  handle('repos:importFork', () => repoManager.importFromFork());
  handle('repos:add', ({ path, name }) => repoManager.add(path, name));
  handle('repos:remove', ({ path }) => repoManager.remove(path));
  handle('repos:reorder', ({ order }) => repoManager.reorder(order));

  // ---- one-shot overview for the Changes view ----------------------------
  handle('repo:overview', async ({ repo }) => {
    const [gitOverview, gone, locks, coordination, refsSig] = await Promise.all([
      gitSvc.statusAndBranch(repo),
      hiddenSet(repo),
      LockService.lockMap(repo),
      LockService.summary(repo),
      // One line naming every branch and its tip. The sidebar only needs redrawing when
      // this changes; the poll can compare it and skip the multi-command branches() read
      // otherwise - which is why a deleted branch lingered in the list until the next
      // manual action instead of vanishing on the next tick.
      gitSvc.refsSignature(repo),
    ]);
    const branch = gitOverview.branch;
    const status = filterStatus(gitOverview.status, gone);
    const cachedCount = commitCountCache.get(repo);
    const commitCount = cachedCount && cachedCount.refsSig === refsSig
      ? cachedCount.count
      : rememberCommitCount(repo, refsSig, await gitSvc.commitCount(repo));
    // A branch that tracks nothing has no "behind" of its own, so the Pull badge stayed
    // empty while the shared branch moved on - and the first word about it was a push
    // being refused. Measure against the shared branch instead, and say which one it is.
    if (!branch.upstream && coordination && coordination.integrationBranch) {
      const remotes = await gitSvc.remotes(repo).catch(() => []);
      const first = (remotes || [])
        .map((r) => (typeof r === 'string' ? r : r.name))
        .filter(Boolean);
      const remote = first.includes('origin') ? 'origin' : first[0];
      if (remote) {
        branch.compare = await gitSvc
          .aheadBehind(repo, `${remote}/${coordination.integrationBranch}`)
          .catch(() => null);
      }
    }
    // Files the shared branch has moved on without us. Not a lock - nobody is holding
    // them - so it cannot ride in the lock map; it is a property of this checkout.
    let stale = [];
    if (coordination && coordination.integrationBranch) {
      stale = await gitSvc
        .upstreamStale(repo, {
          remote: coordination.remote || 'origin',
          integrationBranch: coordination.integrationBranch,
        })
        .catch(() => []);
    }
    return {
      branch, status, locks, coordination, commitCount, refsSig, stale,
      // Never infer access from cached remote-tracking refs: those stay on disk forever
      // after an account is removed, which is exactly why the stale branch/team UI lied.
      repositoryAccess: repoAccess.get(repo),
    };
  });

  // A filesystem watcher means "working-tree bytes changed", not "the repository graph,
  // remotes and coordination registry all changed". The old route rebuilt that entire
  // overview for every Unity/Rider save burst. This fast route is deliberately mergeable
  // into the last full overview in the renderer: local status and lock ownership are the
  // only pieces a disk save can make immediately relevant.
  handle('repo:localOverview', async ({ repo, statusOnly }) => {
    // Stage / Unstage only moves index entries. Lock ownership cannot change as a
    // consequence, so do not rebuild the (potentially remote-backed) coordination map
    // before the moved row can appear. Filesystem saves still use the wider local route.
    if (statusOnly) return { status: await statusFiltered(repo) };
    const [status, locks] = await Promise.all([
      statusFiltered(repo),
      LockService.lockMap(repo),
    ]);
    return { status, locks };
  });

  // ---- git reads ---------------------------------------------------------
  handle('git:branchInfo', ({ repo }) => gitSvc.branchInfo(repo));
  handle('git:aheadBehind', ({ repo, ref }) => gitSvc.aheadBehind(repo, ref));
  /**
   * The file list, minus anything hidden.
   *
   * Filtered HERE rather than in the window, for the same reason staging is gated here: every
   * view of the working tree comes through this one channel, so a hidden file cannot reappear
   * in a list somebody adds later. An untracked file is already gone at the git level - it is
   * in .git/info/exclude - and this covers the tracked ones, which no exclude rule can touch.
   */
  handle('git:status', ({ repo }) => statusFiltered(repo));
  handle('hidden:list', ({ repo }) => hidden.list(repo, gitSvc.out));
  handle('hidden:info', ({ repo }) => hidden.info(repo, gitSvc.out));
  handle('hidden:read', ({ repo, file }) => hidden.read(repo, file));
  handleMut('hidden:remove', ({ repo, files }) => hidden.remove(repo, files, gitSvc.out));
  handleMut('hidden:hide', ({ repo, files }) => hidden.hide(repo, files, gitSvc.out));
  handleMut('hidden:unhide', ({ repo, files }) => hidden.unhide(repo, files, gitSvc.out));
  handleMut('hidden:ignore', ({ repo, files }) => hidden.ignore(repo, files, gitSvc.out, gitSvc.runGit));
  handle('git:log', ({ repo, limit }) => gitSvc.log(repo, limit));
  handle('git:subjects', ({ repo, limit }) => gitSvc.subjects(repo, limit));
  handle('git:branches', ({ repo }) => gitSvc.branches(repo));
  handle('git:tags', ({ repo }) => gitSvc.tags(repo));
  handle('git:stashes', ({ repo }) => gitSvc.stashes(repo));
  handle('git:diff', ({ repo, file, staged, full }) => gitSvc.diff(repo, file, { staged, full }));
  handle('git:fullFile', ({ repo, file, staged }) => gitSvc.fullFile(repo, file, { staged }));
  handle('git:commitFiles', ({ repo, sha, parents }) => gitSvc.commitFiles(repo, sha, parents));
  handle('git:commitDetail', ({ repo, sha }) => gitSvc.commitDetail(repo, sha));
  handle('git:treeFiles', ({ repo, sha }) => gitSvc.treeFiles(repo, sha));
  handle('git:fileAtCommit', ({ repo, sha, file }) => gitSvc.fileAtCommit(repo, sha, file));
  handle('git:blobBase64', ({ repo, rev, file }) => gitSvc.blobBase64(repo, rev, file));
  handle('git:commitFileDiff', ({ repo, sha, file, from }) => gitSvc.commitFileDiff(repo, sha, file, from));

  // ---- git mutations -----------------------------------------------------
  /**
   * Staging is refused for files somebody else is holding.
   *
   * Committing was already guarded, but staging was not - and staging is where the decision is
   * actually made. Somebody could put a teammate's locked file in the index, look at a ready
   * commit, and only be stopped at the very end by the pre-commit hook.
   *
   * Gated HERE rather than in the renderer because every way of staging - the button, the
   * context menu, double-click, "stage all" - funnels through this one channel, so no path can
   * be added later that quietly bypasses the check. 'busy' is the same test the PreToolUse
   * hook applies, so the app and the hook cannot disagree about the same file.
   *
   * The permitted files still go in: refusing all fifty because two are held would make people
   * work around the guard rather than with it.
   */
  handleMut('git:stage', async ({ repo, files }) => {
    const list = Array.isArray(files) ? files : [];
    // Hidden means hidden from the repository, not merely from the list. "Stage all" is the
    // path that would otherwise sweep one back in without anybody choosing it.
    // These checks are independent. Running them serially made every Stage pay both costs,
    // which is particularly visible on Windows where each helper can start git.exe.
    const [lockMap, hide] = await Promise.all([
      LockService.lockMap(repo).catch(() => ({})),
      hiddenSet(repo),
    ]);
    const map = lockMap || {};
    const held = (f) => (map[f] && map[f].state === 'busy') || hide.has(f);
    const blocked = list.filter(held);
    const allowed = list.filter((f) => !held(f));
    if (allowed.length) await gitSvc.stage(repo, allowed);
    return {
      staged: allowed.length,
      blocked: blocked.map((f) => ({ path: f, owner: (map[f] || {}).owner || '' })),
    };
  });
  handleMut('git:unstage', ({ repo, files, renameSources }) =>
    gitSvc.unstage(repo, Array.isArray(files) ? files : [], { renameSources }));
  /**
   * Discard, with hidden files carved out of it.
   *
   * This is the reason the feature was asked for. A hidden file is one somebody keeps on disk
   * and uses - the case given was CLAUDE.md, already on both machines, deliberately not in the
   * repository - and Discard deletes untracked files. "Discard all" would take it, and there
   * would be nothing to get it back from.
   */
  handleMut('git:discard', async ({ repo, files }) => {
    const list = Array.isArray(files) ? files : [];
    const hide = await hiddenSet(repo);
    const kept = list.filter((f) => hide.has(f));
    const go = list.filter((f) => !hide.has(f));
    const res = go.length ? await gitSvc.discard(repo, go) : { ok: true, discarded: [] };
    return kept.length ? { ...res, keptHidden: kept } : res;
  });
  handleMut('git:commit', ({ repo, message, amend }) => gitSvc.commit(repo, message, { amend }));
  // ---- stash -------------------------------------------------------------
  // Reads are plain; anything that touches the working tree or the index goes through
  // the serialised gate, since a stash push and a stage racing for .git/index.lock is
  // exactly what that gate exists for.
  handle('git:stashList', ({ repo }) => gitSvc.stashList(repo));
  handle('git:stashConflicts', ({ repo, sha, files }) => gitSvc.stashConflicts(repo, sha, files));
  handleMut('git:stashPush', ({ repo, files }) => gitSvc.stashPush(repo, files));
  handleMut('git:stashRestore', ({ repo, sha, files, drop }) => gitSvc.stashRestore(repo, sha, files, { drop }));
  handleMut('git:stashDrop', ({ repo, sha }) => gitSvc.stashDrop(repo, sha));
  handle('git:fetch', async ({ repo, remote, all }) => {
    const r = await gitSvc.fetch(repo, { remote, all });
    repoAccess.noteGit(repo, r);
    return r;
  });
  handle('git:pull', async ({ repo, remote, branch, rebase, stash }) => {
    const r = await gitSvc.pull(repo, { remote, branch, rebase, stash });
    // A failed pull may be a merge conflict or a local filesystem permission error,
    // neither of which says repository access was revoked. Its successful fetch does
    // prove access, but on failure only a pure Fetch/Sync/ls-remote may classify denial.
    if (r && r.ok) repoAccess.grant(repo);
    return r;
  });
  handle('git:push', async ({ repo, remote, branch, remoteBranch, force, tags, setUpstream, mergeRequest, mrTarget, mrTitle, mrRemoveSource }) => {
    const r = await gitSvc.push(repo, { remote, branch, remoteBranch, force, tags, setUpstream, mergeRequest, mrTarget, mrTitle, mrRemoveSource });
    // Success proves access. A push-only 403 can be branch protection rather than loss of
    // repository access, so failures are left for Fetch/Sync to classify.
    if (r && r.ok) repoAccess.grant(repo);
    return r;
  });
  // Free-form git, typed by the user in the console view.
  handle('git:run', ({ repo, argv }) => gitSvc.runUserGit(repo, argv));
  // The git hook that protects people who never open this app.
  handle('hooks:status', ({ repo }) => gitHooks.status(repo));
  handle('hooks:install', ({ repo }) => gitHooks.install(repo));
  /**
   * Install it unless this repository is one the user removed it from.
   *
   * Called on every repo open. The hook is the only thing that reaches a commit made in
   * Fork or the terminal, and a protection nobody switches on protects nobody - so it
   * defaults to on. It stays a local file that is never pushed, the app says when it did
   * this, and Remove is remembered per repository.
   */
  handle('hooks:autoInstall', async ({ repo }) => {
    const optOut = appSettings.get().hookOptOut || [];
    if (optOut.includes(path.resolve(repo))) return { skipped: 'opted-out' };
    const st = await gitHooks.status(repo);
    if (!st.ok || st.state !== 'absent') return { skipped: st.state || 'unknown' };
    const res = await gitHooks.install(repo);
    return res.ok ? { installed: true, path: res.path } : { skipped: 'failed', error: res.error };
  });
  handle('hooks:optOut', ({ repo }) => {
    const cur = appSettings.get().hookOptOut || [];
    const p = path.resolve(repo);
    if (!cur.includes(p)) appSettings.set({ hookOptOut: cur.concat(p) });
    return { ok: true };
  });
  handle('hooks:uninstall', ({ repo }) => gitHooks.uninstall(repo));
  handle('git:remotes', ({ repo }) => gitSvc.remotes(repo));
  handle('git:addRemote', async ({ repo, name, url }) => {
    const r = await gitSvc.addRemote(repo, name, url);
    if (r && r.ok) repoAccess.clear(repo);
    return r;
  });
  handleMut('git:setRemoteUrl', async ({ repo, name, url }) => {
    const r = await gitSvc.setRemoteUrl(repo, name, url);
    if (r && r.ok) repoAccess.clear(repo);
    return r;
  });
  handleMut('git:deleteRemoteBranch', ({ repo, remote, branch }) => gitSvc.deleteRemoteBranch(repo, remote, branch));
  // Not 'claude:*': the reader is one connector among however many come later, and the
  // renderer draws whatever the list returns.
  handle('ai:usage', ({ repo, resets }) =>
    require('./usage-service').get(repo, { resets }));
  handle('git:wipRead', ({ repo, owner, file }) => require('./wip').read(repo, owner, file));
  handle('git:conflictInfo', ({ repo, file }) => gitSvc.conflictInfo(repo, file));
  handleMut('git:resolveConflict', ({ repo, file, side }) => gitSvc.resolveConflict(repo, file, side));
  handle('git:lockedFileDiff', ({ repo, file, blob, ref }) => gitSvc.lockedFileDiff(repo, { file, blob, ref }));
  handle('git:remoteHasRegistry', ({ repo, url }) => gitSvc.remoteHasRegistry(repo, url));
  handle('git:testRemote', ({ repo, url }) => gitSvc.testRemote(repo, url));
  handle('git:remoteInfo', ({ repo }) => gitSvc.remoteInfo(repo));
  handle('git:remoteBranches', ({ repo, remote }) => gitSvc.remoteBranches(repo, remote));
  handleMut('git:checkout', ({ repo, branch, localChanges }) => gitSvc.checkout(repo, branch, { localChanges }));
  handleMut('git:checkoutRemote', ({ repo, remoteRef }) => gitSvc.checkoutRemote(repo, remoteRef));
  handleMut('git:createBranch', ({ repo, name, checkout, from }) => gitSvc.createBranch(repo, name, { checkout, from }));
  handleMut('git:deleteBranch', ({ repo, name, force }) => gitSvc.deleteBranch(repo, name, { force }));
  handleMut('git:renameBranch', ({ repo, from, to }) => gitSvc.renameBranch(repo, from, to));
  /**
   * "Stage hunk" reaches the index through `git apply --cached`, not through git:stage - so a
   * gate on staging alone would leave this door open, and one hunk at a time is exactly how a
   * claimed file would get committed anyway. The file is taken from the patch header.
   *
   * Unstaging (reverse) is never blocked: taking your own work back OUT of the index cannot
   * collide with anybody.
   */
  handleMut('git:apply', async ({ repo, patch, reverse }) => {
    if (!reverse) {
      const files = new Set();
      for (const m of String(patch || '').matchAll(/^\+\+\+ b\/(.+)$/gm)) files.add(m[1].trim());
      let map = {};
      try { map = (await LockService.lockMap(repo)) || {}; } catch { map = {}; }
      // Staging a hunk is staging. It reaches the index by a different door, so it needs the
      // same two guards - somebody else's lock, and our own hidden list.
      const hide = await hiddenSet(repo);
      const blocked = [...files].filter((f) => (map[f] && map[f].state === 'busy') || hide.has(f));
      if (blocked.length) {
        return { ok: false, blocked: blocked.map((f) => ({ path: f, owner: (map[f] || {}).owner || '' })) };
      }
    }
    return gitSvc.applyPatch(repo, patch, { reverse });
  });

  // ---- coordination ------------------------------------------------------
  handle('lock:summary', ({ repo }) => LockService.summary(repo));
  handle('lock:map', ({ repo }) => LockService.lockMap(repo));
  handle('lock:init', ({ repo, opts }) => LockService.init(repo, opts));
  handle('lock:claim', ({ repo, files, note, full }) => LockService.claim(repo, files, note, { full: full === true }));
  handle('lock:autoClaim', ({ repo, changedPaths }) => LockService.autoClaimChanges(repo, changedPaths));
  handle('lock:release', ({ repo, files }) => LockService.release(repo, files));
  handle('lock:enqueue', ({ repo, files, note }) => LockService.enqueue(repo, files, note));
  handle('lock:dequeue', ({ repo, files }) => LockService.dequeue(repo, files));
  handle('lock:handoff', ({ repo, files, toOwner, note }) => LockService.handoff(repo, files, toOwner, note));
  handle('lock:handoffSend', ({ repo, files, toOwner, note }) => LockService.handoffSend(repo, files, toOwner, note));
  handle('lock:incoming', ({ repo }) => LockService.incoming(repo));
  handle('lock:receive', ({ repo, path: p, blob, force }) => LockService.receive(repo, p, blob, { force }));
  handle('lock:forceRelease', ({ repo, files, takeOver }) =>
    LockService.forceRelease(repo, files, { takeOver: takeOver === true }));
  handle('lock:forceReleaseOwner', ({ repo, owner }) => LockService.forceReleaseOwner(repo, owner));
  handle('lock:renameOwner', ({ repo, newOwner }) => LockService.renameOwner(repo, newOwner));
  // Bounded: an unreachable remote must not wedge the coordination worker forever.
  handle('lock:sync', ({ repo }) => LockService.sync(repo, 20000));
  handle('lock:rulesGet', ({ repo }) => LockService.rulesGet(repo));
  handle('lock:rulesSet', ({ repo, text }) => LockService.rulesSet(repo, text));
  handle('lock:getConfig', ({ repo }) => LockService.getConfig(repo));
  handle('lock:setConfig', ({ repo, key, value }) => LockService.setConfig(repo, key, value));
  handle('lock:setIntegrationBranch', ({ repo, value }) => LockService.setIntegrationBranch(repo, value));
  handle('lock:announceRemoteMove', ({ repo, url }) => LockService.announceRemoteMove(repo, url));
  handle('lock:clearRemoteMove', ({ repo }) => LockService.clearRemoteMove(repo));

  // ---- Claude Code integration ------------------------------------------
  handle('claude:status', () => claudeSetup.status());
  handle('claude:install', () => claudeSetup.install());
  handle('claude:uninstall', () => claudeSetup.uninstall());
  // Every agent on the machine, so the setup gate can offer each one and both can be on.
  handle('agents:status', () => require('./agent-setup').statusAll());
  handle('agents:install', ({ id }) => require('./agent-setup').installFor(id));
  handle('agents:uninstall', ({ id }) => require('./agent-setup').uninstallFor(id));
}

module.exports = { registerIpc, mutationsInFlight };
