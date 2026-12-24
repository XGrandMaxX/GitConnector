'use strict';
// Exercise the actual sync method without a network or a user's registry.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../src/main/lock-core.js'), 'utf8');
const start = source.indexOf('  sync(repo, timeout = 0, opts = {}) {');
const method = source.slice(start, source.indexOf('\n  /** Local read only', start)).trim().replace(/,$/, '');
let checks = 0;
function check(value, label) { assert(value, label); checks++; }
function run(reads, { push = { ok: true, skipped: true }, remote = true, retryRead = null, opts = {}, lastFullPass = 0, tips = ['a', 'a'] } = {}) {
  const calls = [], counts = { gc: 0, presence: 0, pushes: 0 };
  const cfg = { integrationBranch: 'main', owner: 'Demo' };
  const store = {
    hasRemote: () => remote,
    fetch(timeout, opts) { calls.push(opts); this.lastFetchResult = reads[Math.min(calls.length - 1, reads.length - 1)]; return this.lastFetchResult.accessProven; },
    reconcile() {}, write() {}, localTip: () => tips[0], remoteTip: () => tips[1],
    push() {
      if (retryRead) this.lastFetchResult = retryRead;
      const receipt = Array.isArray(push) ? push[Math.min(counts.pushes, push.length - 1)] : push;
      counts.pushes++;
      return receipt;
    },
  };
  const core = { _expireAccessLeases: () => ({ owners: [], released: [], dequeued: [] }) };
  const fn = vm.runInNewContext('({' + method + '}).sync', {
    ctx: () => ({ cfg, store }), isInitialized: () => true, invalidateConfig() {}, loadConfig: () => cfg,
    nowIso: () => new Date().toISOString(), core, noteTakenAway: () => [], fullPassAt: new Map([['fixture', lastFullPass]]), FULL_PASS_MS: 20000,
    eng: { auth: require('../../scripts/auth-status'), presence: { touch() { counts.presence++; return null; } } },
    engine: { runGc() { counts.gc++; return { freed: [], granted: [] }; }, refreshDeferred() {} },
  });
  return { result: fn('fixture', 4000, opts), calls, counts };
}
const fresh = { accessProven: true, registryFetched: true, integrationFetched: true };
const failed = { accessProven: false, registryFetched: false, integrationFetched: false };
check(run([fresh]).result.synchronized, 'fresh registry and publication complete');
const partial = run([{ ...fresh, integrationFetched: false }]);
check(partial.result.synchronized && partial.result.registryVerified, 'missing integration ref does not invalidate fresh claims');
check(partial.result.cleanupDeferred && partial.counts.gc === 0, 'missing integration proof still prevents destructive GC');
const first = run([{ ...fresh, registryFetched: false, registryMissing: true }]);
check(first.result.synchronized && first.result.registryVerified && first.counts.gc === 0, 'new registry is fresh proof without enabling stale GC');
const quiet = { ...fresh, unchanged: true }, timer = { opts: { idle: true }, lastFullPass: Date.now() };
const light = run([quiet], timer);
check(light.result.synchronized && light.counts.gc === 0 && light.counts.pushes === 0, 'a timer pass with nothing new asks the server once and stops');
for (const [label, reads, options] of [['a Sync by hand', [quiet], { ...timer, opts: {} }], ['something new on the server', [fresh], timer],
  ['our own unsent claim', [quiet], { ...timer, tips: ['b', 'a'] }], ['an old check of the working tree', [quiet], { ...timer, lastFullPass: 0 }]]) {
  const full = run(reads, options);
  check(full.counts.gc === 1 && full.counts.pushes > 0, label + ' still gets the full pass');
}
const retry = run([failed, { ...fresh, integrationFetched: false }]);
check(retry.result.synchronized && retry.calls[1].registryOnly === true, 'failed combined read retries the registry alone');
check(!run([failed]).result.synchronized, 'a skipped push never conceals failed lock reads');
const unpublished = run([fresh], { push: { ok: false, reason: 'timeout' } });
check(unpublished.result.syncIssue === 'publish-failed' && unpublished.result.cleanupDeferred && unpublished.counts.gc === 0 && unpublished.counts.presence === 0,
  'failed early publication defers optional cleanup and presence work');
check(unpublished.counts.pushes === 1, 'failed early publication does not replay a final push');
const firstPublication = run([{ ...failed, registryMissing: true }], { push: [{ ok: true, publishedTip: 'verified' }, { ok: true, skipped: true }] });
check(firstPublication.result.synchronized && firstPublication.result.access.state === 'granted',
  'a real early publication retains its access proof when final publication is unchanged');
const denied = run([{ ...failed, accessDenied: true }]);
check(!denied.result.synchronized && denied.calls.length === 1 && denied.counts.presence === 0, 'access denial neither retries nor writes presence');
check(denied.result.access.state === 'denied', 'repository permission loss remains denied');
for (const detail of ['Authentication failed', 'HTTP Basic: Access denied', 'fatal: could not read Username']) {
  const auth = run([{ ...failed, accessDenied: true, authenticationRequired: true, detail }]);
  check(!auth.result.synchronized && auth.calls.length === 1 && auth.counts.presence === 0 &&
    auth.result.access.state === 'auth-required' && auth.result.syncIssue === 'authentication-required',
    'missing credentials neither impersonate lost membership nor retry or mutate registry');
}
const credentialOnly = run([{ ...failed, accessDenied: false, authenticationRequired: true,
  detail: 'Cannot prompt because terminal prompts have been disabled' }]);
check(credentialOnly.result.access.state === 'auth-required' && credentialOnly.calls.length === 1 &&
  credentialOnly.counts.presence === 0 && credentialOnly.counts.pushes === 0,
  'authentication-required alone stops registry mutation without a second failed fetch');
check(run([failed], { retryRead: fresh }).result.synchronized, 'a successful push lease retry counts its actual fresh registry');
check(run([failed], { remote: false, push: { ok: false, reason: 'no-remote' } }).result.synchronized, 'local-only repositories remain usable');
const { GitStore } = require('../../scripts/gitstore');
const store = new GitStore('unused', { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
const specs = [];
store._objects = () => ({ environment: () => ({}) }); store._dropRefLogs = () => {};
store._runRemoteProbe = () => { throw new Error('one request is enough when only the lock list is wanted'); };
store._runFetch = args => { specs.push(args); return { ok: true, stderr: '' }; };
store.fetch(4000, { hasRemote: true, registryOnly: true });
check(specs.length === 1 && specs[0].length === 2 && !specs[0].some(x => x.includes('/main')), 'registry-only fetch never requests integration history');
check(store.lastFetchResult.registryFetched && !store.lastFetchResult.integrationFetched, 'registry-only proof does not authorize integration GC');
const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
const automatic = fs.readFileSync(path.join(__dirname, '../src/main/automatic-coordination.js'), 'utf8');
check(!app.includes('maybeAutoClaim'), 'renderer cannot run a duplicate automatic claim loop');
check(main.includes('automaticCoordination.setRepo(activeRepo)'), 'main owns repository selection for automatic claims');
check(main.includes('automaticCoordination.request(repo)'), 'filesystem and poll events request automatic claims');
check(main.includes('automaticCoordination.pause()'), 'profile Offline transition invalidates queued automatic work');
check(automatic.includes('snapshot.untracked'), 'automatic coordination always includes new files');
check(!automatic.includes('autoClaimNewFiles') && !automatic.includes('autoClaimLocalChanges'), 'legacy switches cannot disable background coordination');
console.log('ALL PASS: coordination sync status ' + checks + ' checks');
