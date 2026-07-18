'use strict';

/**
 * IPC surface for the renderer. Every handler is wrapped so a thrown error becomes
 * a structured { ok:false, error } instead of crashing the app.
 */

const gitSvc = require('./git-service');
const { LockService } = require('./lock-service');
const claudeSetup = require('./claude-setup');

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

  // ---- repositories ------------------------------------------------------
  handle('repos:list', () => repoManager.list());
  handle('repos:readFork', () => repoManager.readForkRepos());
  handle('repos:importFork', () => repoManager.importFromFork());
  handle('repos:add', ({ path, name }) => repoManager.add(path, name));
  handle('repos:remove', ({ path }) => repoManager.remove(path));
  handle('repos:reorder', ({ order }) => repoManager.reorder(order));

  // ---- one-shot overview for the Changes view ----------------------------
  handle('repo:overview', async ({ repo }) => {
    const [branch, status, locks, coordination] = await Promise.all([
      gitSvc.branchInfo(repo),
      gitSvc.status(repo),
      LockService.lockMap(repo),
      LockService.summary(repo),
    ]);
    return { branch, status, locks, coordination };
  });

  // ---- git reads ---------------------------------------------------------
  handle('git:branchInfo', ({ repo }) => gitSvc.branchInfo(repo));
  handle('git:status', ({ repo }) => gitSvc.status(repo));
  handle('git:log', ({ repo, limit }) => gitSvc.log(repo, limit));
  handle('git:branches', ({ repo }) => gitSvc.branches(repo));
  handle('git:tags', ({ repo }) => gitSvc.tags(repo));
  handle('git:stashes', ({ repo }) => gitSvc.stashes(repo));
  handle('git:diff', ({ repo, file, staged }) => gitSvc.diff(repo, file, { staged }));
  handle('git:commitFiles', ({ repo, sha }) => gitSvc.commitFiles(repo, sha));
  handle('git:commitFileDiff', ({ repo, sha, file }) => gitSvc.commitFileDiff(repo, sha, file));

  // ---- git mutations -----------------------------------------------------
  handle('git:stage', ({ repo, files }) => gitSvc.stage(repo, files));
  handle('git:unstage', ({ repo, files }) => gitSvc.unstage(repo, files));
  handle('git:discard', ({ repo, files }) => gitSvc.discard(repo, files));
  handle('git:commit', ({ repo, message, amend }) => gitSvc.commit(repo, message, { amend }));
  handle('git:fetch', ({ repo }) => gitSvc.fetch(repo));
  handle('git:pull', ({ repo }) => gitSvc.pull(repo));
  handle('git:push', ({ repo, remote, branch, force, tags, setUpstream }) => gitSvc.push(repo, { remote, branch, force, tags, setUpstream }));
  handle('git:remotes', ({ repo }) => gitSvc.remotes(repo));
  handle('git:checkout', ({ repo, branch }) => gitSvc.checkout(repo, branch));
  handle('git:checkoutRemote', ({ repo, remoteRef }) => gitSvc.checkoutRemote(repo, remoteRef));
  handle('git:createBranch', ({ repo, name }) => gitSvc.createBranch(repo, name));
  handle('git:deleteBranch', ({ repo, name, force }) => gitSvc.deleteBranch(repo, name, { force }));
  handle('git:apply', ({ repo, patch, reverse }) => gitSvc.applyPatch(repo, patch, { reverse }));

  // ---- coordination ------------------------------------------------------
  handle('lock:summary', ({ repo }) => LockService.summary(repo));
  handle('lock:map', ({ repo }) => LockService.lockMap(repo));
  handle('lock:init', ({ repo, opts }) => LockService.init(repo, opts));
  handle('lock:claim', ({ repo, files, note }) => LockService.claim(repo, files, note));
  handle('lock:autoClaim', ({ repo, changedPaths }) => LockService.autoClaimChanges(repo, changedPaths));
  handle('lock:release', ({ repo, files }) => LockService.release(repo, files));
  handle('lock:forceRelease', ({ repo, files }) => LockService.forceRelease(repo, files));
  handle('lock:forceReleaseOwner', ({ repo, owner }) => LockService.forceReleaseOwner(repo, owner));
  handle('lock:renameOwner', ({ repo, newOwner }) => LockService.renameOwner(repo, newOwner));
  handle('lock:sync', ({ repo }) => LockService.sync(repo));
  handle('lock:rulesGet', ({ repo }) => LockService.rulesGet(repo));
  handle('lock:rulesSet', ({ repo, text }) => LockService.rulesSet(repo, text));
  handle('lock:getConfig', ({ repo }) => LockService.getConfig(repo));
  handle('lock:setConfig', ({ repo, key, value }) => LockService.setConfig(repo, key, value));

  // ---- Claude Code integration ------------------------------------------
  handle('claude:status', () => claudeSetup.status());
  handle('claude:install', () => claudeSetup.install());
  handle('claude:uninstall', () => claudeSetup.uninstall());
}

module.exports = { registerIpc };
