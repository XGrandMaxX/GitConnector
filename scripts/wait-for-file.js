'use strict';

// Explicit agent action after the user chooses Wait. Never keep a PreToolUse
// process alive for ten minutes, or renew the first denial's deadline.
const deferred = require('./deferred');
const WAIT_MS = 600000;

async function waitForFile(root, rel, {
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  probe,
  signal,
} = {}) {
  const entry = deferred.load(root).items.find(item => item.path === rel && item.waitTimeoutMs && item.status !== 'done');
  if (!entry) return { status: 'not-deferred', skip: true };
  const sameWait = item => item.path === rel && item.createdAt === entry.createdAt &&
    item.sessionId === entry.sessionId;
  const deadline = Date.parse(entry.createdAt) + Math.min(WAIT_MS, entry.waitTimeoutMs);
  while (now() < deadline && entry.status !== 'skipped') {
    if (signal?.aborted) return { status: 'cancelled', skip: true };
    const current = deferred.load(root).items.find(sameWait);
    if (!current || current.status === 'skipped') break;
    let free = false;
    try { free = await probe(Math.min(20000, deadline - now())); }
    catch { /* No fresh proof: wait within the original budget. */ }
    if (signal?.aborted) return { status: 'cancelled', skip: true };
    if (now() >= deadline) break;
    if (free) {
      // A concurrent task may have cancelled or replaced this particular wait.
      const data = deferred.load(root);
      const item = data.items.find(sameWait);
      if (!item || item.status === 'skipped') break;
      item.status = 'ready';
      deferred.save(root, data);
      return { status: 'ready', skip: false, recheckBeforeEdit: true };
    }
    await sleep(Math.min(10000, deadline - now()));
  }
  const data = deferred.load(root);
  const item = data.items.find(sameWait);
  if (item) {
    item.status = 'skipped';
    item.skipReason = 'wait-timeout';
    deferred.save(root, data);
  }
  return { status: item ? 'timed-out' : 'cancelled', skip: true };
}

if (require.main === module) (async () => {
  const util = require('./util'), config = require('./config');
  const { GitStore } = require('./gitstore');
  const locks = require('./locks');
  const preflight = require('./hook-pretooluse');
  util.configureGitExecution({ defaultTimeoutMs: 5000, treeReadRetryTimeoutMs: 2500, throwOnTimeout: true });
  const root = util.repoRoot(process.cwd());
  if (!root || !config.isInitialized(root) || !process.argv[2]) {
    throw Error('Open an initialized repository and provide one deferred file.');
  }
  const rel = util.toRepoRel(root, process.argv[2]);
  if (!rel || util.isOutsideRepo(rel) || /\0/.test(rel)) throw Error('Invalid deferred file.');
  // A proactive CLI check may find a busy file before any edit hook ran. Running
  // this command is the explicit Wait action; create its local budget once only.
  if (!deferred.load(root).items.some(item => item.path === rel && item.waitTimeoutMs && item.status !== 'done')) {
    deferred.add(root, { path: rel, waitTimeoutMs: WAIT_MS, note: 'explicit bounded wait' });
  }
  // This probe fetches only the registry. Old integration bytes must not make a
  // currently active foreign claim look settled; the edit hook uses the same rule.
  const cfg = { ...config.loadGuardConfig(root), _registryOnlyPreflight: true };
  const result = await waitForFile(root, rel, { probe: budget => {
    if (require('./coordination-mode').isOffline()) return false;
    return util.withGitDeadline(budget, () => {
      const store = locks.attachIndex(new GitStore(root, cfg));
      store.enablePreflightRefReads();
      store.ensureBranch({ allowFetch: false });
      const ctx = { root, cfg, store, _preflightDeadline: Date.now() + budget };
      // Use the editor's existing bounded verification and authenticated desktop
      // recovery, instead of repeatedly timing out a separate short fetch loop.
      preflight.refreshBeforeRefusing(ctx);
      return ctx._registryFresh === true && !locks.coordinationConflict(store, cfg, rel, root).conflict;
    });
  } });
  process.stdout.write(JSON.stringify(result) + '\n');
})().catch(() => {
  process.stdout.write(JSON.stringify({ status: 'unverified', skip: true }) + '\n');
  process.exitCode = 1;
});

module.exports = { waitForFile, WAIT_MS };
