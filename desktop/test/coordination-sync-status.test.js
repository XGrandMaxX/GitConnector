'use strict';
// Exercise the actual sync method without a network or a user's registry.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../src/main/lock-core.js'), 'utf8');
const start = source.indexOf('  sync(repo, timeout = 0) {');
const method = source.slice(start, source.indexOf('\n  /** Local read only', start)).trim().replace(/,$/, '');
let checks = 0;
function check(value, label) { assert(value, label); checks++; }
function run(reads, { push = { ok: true, skipped: true }, remote = true, retryRead = null } = {}) {
  const calls = [], counts = { gc: 0, presence: 0 };
  const cfg = { integrationBranch: 'main', owner: 'Demo' };
  const store = {
    hasRemote: () => remote,
    fetch(timeout, opts) { calls.push(opts); this.lastFetchResult = reads[Math.min(calls.length - 1, reads.length - 1)]; return this.lastFetchResult.accessProven; },
    reconcile() {}, write() {},
    push() { if (retryRead) this.lastFetchResult = retryRead; return push; },
  };
  const core = { _expireAccessLeases: () => ({ owners: [], released: [], dequeued: [] }) };
  const fn = vm.runInNewContext('({' + method + '}).sync', {
    ctx: () => ({ cfg, store }), isInitialized: () => true, invalidateConfig() {}, loadConfig: () => cfg,
    nowIso: () => new Date().toISOString(), core,
    eng: { presence: { touch() { counts.presence++; return null; } } },
    engine: { runGc() { counts.gc++; return { freed: [], granted: [] }; }, refreshDeferred() {} },
  });
  return { result: fn('fixture', 4000), calls, counts };
}
const fresh = { accessProven: true, registryFetched: true, integrationFetched: true };
const failed = { accessProven: false, registryFetched: false, integrationFetched: false };
check(run([fresh]).result.synchronized, 'fresh registry and publication complete');
const partial = run([{ ...fresh, integrationFetched: false }]);
check(partial.result.synchronized && partial.result.registryVerified, 'missing integration ref does not invalidate fresh claims');
check(partial.result.cleanupDeferred && partial.counts.gc === 0, 'missing integration proof still prevents destructive GC');
const first = run([{ ...fresh, registryFetched: false, registryMissing: true }]);
check(first.result.synchronized && first.result.registryVerified && first.counts.gc === 0, 'new registry is fresh proof without enabling stale GC');
const retry = run([failed, { ...fresh, integrationFetched: false }]);
check(retry.result.synchronized && retry.calls[1].registryOnly === true, 'failed combined read retries the registry alone');
check(!run([failed]).result.synchronized, 'a skipped push never conceals failed lock reads');
check(run([fresh], { push: { ok: false, reason: 'timeout' } }).result.syncIssue === 'publish-failed', 'read and publication failures are distinct');
const denied = run([{ ...failed, accessDenied: true }]);
check(!denied.result.synchronized && denied.calls.length === 1 && denied.counts.presence === 0, 'access denial neither retries nor writes presence');
check(run([failed], { retryRead: fresh }).result.synchronized, 'a successful push lease retry counts its actual fresh registry');
check(run([failed], { remote: false, push: { ok: false, reason: 'no-remote' } }).result.synchronized, 'local-only repositories remain usable');
const { GitStore } = require('../../scripts/gitstore');
const store = new GitStore('unused', { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
const specs = [];
store._runFetch = args => { specs.push(args); return { ok: true, stderr: '' }; };
store.fetch(4000, { hasRemote: true, registryOnly: true });
check(specs.length === 1 && specs[0].length === 2 && !specs[0].some(x => x.includes('/main')), 'registry-only fetch never requests integration history');
check(store.lastFetchResult.registryFetched && !store.lastFetchResult.integrationFetched, 'registry-only proof does not authorize integration GC');
const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const autoStart = app.indexOf('function maybeAutoClaim()');
const auto = app.slice(autoStart, app.indexOf('// Paths the engine told us', autoStart));
function candidates(includeNew, offline = false, enabled = true, lock = null) {
  const offered = [];
  const context = { appCfg: { offlineMode: offline }, autoClaiming: false, autoClaimSkip: new Set(), autoClaimSkipRepo: 'fixture',
    state: { repo: 'fixture', overview: { locks: lock ? { 'Tracked.asset': lock } : {}, coordination: { autoClaimLocalChanges: enabled, autoClaimNewFiles: includeNew },
      status: { staged: [{ path: 'Tracked.asset' }], unstaged: [], conflicted: [], untracked: [{ path: 'New.asset' }] } } },
    repositoryAccessDenied: () => false, matchesIgnore: () => false, setBusy() {},
    invoke(channel, payload) { offered.push(...payload.changedPaths); return Promise.resolve({}); },
  };
  vm.runInNewContext(auto + ';maybeAutoClaim()', context);
  return offered;
}
check(candidates(true).includes('New.asset'), 'renderer offers new files only with the new option');
check(!candidates(false).includes('New.asset'), 'renderer preserves tracked-only consent');
check(candidates(true, true).length === 0, 'offline renderer never publishes new-file claims');
check(candidates(true, false, false).length === 0, 'new-files option still requires local-change auto-claim');
check(candidates(false, false, true, { state: 'self', mergeable: true }).includes('Tracked.asset'), 'own Lite claims refresh after subsequent edits');
check(!candidates(false, false, true, { state: 'busy' }).includes('Tracked.asset'), 'foreign Full Lock is never auto-acquired');
console.log('ALL PASS: coordination sync status ' + checks + ' checks');
