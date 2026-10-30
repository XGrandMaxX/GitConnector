'use strict';
// Real isolated peers: pending claims reach the server before optional cleanup.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const eng = { base };
for (const key of ['connector', 'config', 'gitstore', 'locks', 'queue', 'presence', 'deferred', 'util', 'transfer', 'delivery']) {
  eng[key] = require(path.join(base, key + '.js'));
}
eng.coordinationMode = require(path.join(base, 'coordination-mode'));
require.cache[require.resolve('../src/main/engine')] = { exports: eng };
const { core } = require('../src/main/lock-core');
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'early-publication-'));
const git = (cwd, args) => {
  const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000,
    maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, 'Synthetic fixture Git operation failed: ' + args[0]);
  return result.stdout.trim();
};
let checks = 0, failed = false;
const check = (ok, label) => { assert(ok, label); checks++; };
const Store = eng.gitstore.GitStore;
const originals = { push: Store.prototype.push, gc: eng.connector.runGc, deferred: eng.connector.refreshDeferred,
  profile: core._syncProfile, expire: core._expireAccessLeases, touch: eng.presence.touch };
function claim(file, owner) {
  const at = new Date().toISOString();
  return { path: eng.locks.lockStorePath(file), content: JSON.stringify({ path: file, owner, status: 'active',
    mode: 'file', escalated: true, branch: 'main', createdAt: at, updatedAt: at }) + '\n' };
}
try {
  const remote = path.join(temporary, 'server.git'), a = path.join(temporary, 'author'), b = path.join(temporary, 'peer');
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  if (process.platform === 'win32') git(remote, ['config', 'core.longpaths', 'true']);
  git(temporary, ['clone', '-q', remote, a]);
  git(a, ['config', 'user.name', 'DemoUser']); git(a, ['config', 'user.email', 'demo@example.invalid']);
  git(a, ['commit', '--allow-empty', '-qm', 'Synthetic baseline']); git(a, ['push', '-q', 'origin', 'main']);
  git(temporary, ['clone', '-q', remote, b]);
  for (const [repo, owner] of [[a, 'DemoAuthor#1'], [b, 'DemoPeer#2']]) {
    git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.invalid']);
    core.init(repo, { owner });
    const cfg = eng.config.loadLocalConfig(repo); cfg.displayName = 'Demo'; eng.config.saveConfig(repo, cfg);
  }
  const author = eng.locks.attachIndex(new Store(a, eng.config.loadConfig(a)));
  const peer = eng.locks.attachIndex(new Store(b, eng.config.loadConfig(b)));
  const foreign = claim('Assets/Foreign.asset', 'DemoPeer#2');
  peer.write([foreign], 'Synthetic incumbent'); check(peer.push(15000).ok, 'peer publishes its existing claim');
  const many = Array.from({ length: 1500 }, (_, i) => claim('Assets/Generated/File-' + i + '.asset', 'DemoAuthor#1'));
  author.write(many, 'Synthetic 1500 pending claims');
  check(!git(remote, ['ls-tree', '-r', '--name-only', peer.remotePushRef]).includes(many[0].path),
    'author claims begin local-only');
  const lateForeign = claim('Assets/Concurrent.asset', 'DemoPeer#2');
  let injectLeaseRace = true, gcCalls = 0, observed = false;
  Store.prototype.push = function (...args) {
    if (this.root === a && injectLeaseRace) {
      injectLeaseRace = false;
      peer.write([lateForeign], 'Synthetic concurrent incumbent');
      check(originals.push.call(peer, 15000).ok, 'independent peer moves the server lease before publication');
    }
    return originals.push.apply(this, args);
  };
  core._syncProfile = () => ({ aliases: [] });
  core._expireAccessLeases = () => ({ owners: [], released: [], dequeued: [] });
  eng.connector.refreshDeferred = () => {};
  const stopped = new Error('Synthetic optional cleanup stopped');
  eng.connector.runGc = () => {
    gcCalls++;
    check(peer.fetch(15000, { registryOnly: true }), 'independent peer reads the real server during cleanup');
    peer.reconcile();
    const rows = eng.locks.allLocks(peer);
    check(rows.filter(row => row.owner === 'DemoAuthor#1' && row.status === 'active').length === 1500,
      'all 1500 pending claims are server-visible before optional cleanup completes');
    check([foreign, lateForeign].every(row => JSON.parse(peer.read(row.path)).owner === 'DemoPeer#2'),
      'early native publication preserves both foreign incumbents across a lease race');
    observed = true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
    throw stopped;
  };
  assert.throws(() => eng.util.withGitDeadline(110000, () => core.sync(a, 15000)), error => error === stopped);
  check(observed && gcCalls === 1, 'throwing optional cleanup cannot prevent already-saved claims reaching peers');

  Store.prototype.push = originals.push;
  eng.connector.runGc = () => { gcCalls++; return { freed: [], granted: [] }; };
  const recovered = eng.util.withGitDeadline(110000, () => core.sync(a, 15000));
  check(recovered.synchronized === true && recovered.pushed.ok && !recovered.cleanupDeferred,
    'ordinary cleanup and final publication keep the successful synchronization receipt');
  check(peer.fetch(15000, { registryOnly: true }), 'peer verifies the successful final receipt independently');
  peer.reconcile();
  check(eng.locks.allLocks(peer).filter(row => row.owner === 'DemoAuthor#1').length === 1500,
    'successful maintenance preserves the large claim set');

  const blocked = claim('Assets/Blocked.asset', 'DemoAuthor#1');
  author.write([blocked], 'Synthetic rejected pending claim');
  const hook = path.join(a, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\necho "protected branch: synthetic rejection" >&2\nexit 1\n', { mode: 0o755 });
  let optionalCalls = 0;
  core._syncProfile = () => { optionalCalls++; return { aliases: [] }; };
  core._expireAccessLeases = () => { optionalCalls++; return { owners: [], released: [], dequeued: [] }; };
  eng.connector.runGc = () => { optionalCalls++; return { freed: [], granted: [] }; };
  eng.connector.refreshDeferred = () => { optionalCalls++; };
  eng.presence.touch = () => { optionalCalls++; return null; };
  const refused = core.sync(a, 15000);
  check(refused.synchronized === false && refused.syncIssue === 'publish-failed' && refused.cleanupDeferred === true,
    'early native hook rejection reports publication failure with cleanup deferred');
  check(refused.pushed.ok === false && refused.pushed.reason === 'rejected' && optionalCalls === 0,
    'failed early publication performs no profile, lease, GC, queue or presence maintenance');
  check(refused.freed.length === 0 && refused.granted.length === 0 && refused.retired.owners.length === 0,
    'failed publication never claims cleanup or ownership changes succeeded');
  check(!git(remote, ['ls-tree', '-r', '--name-only', peer.remotePushRef]).includes(blocked.path),
    'rejected pending claim remains unpublished');
  check(JSON.parse(author.read(blocked.path)).owner === 'DemoAuthor#1', 'rejected local work remains intact for retry');
  console.log('ALL PASS: early coordination publication ' + checks + ' checks');
} catch (error) {
  failed = true; console.error(error.message); process.exitCode = 1;
} finally {
  Store.prototype.push = originals.push; eng.connector.runGc = originals.gc;
  eng.connector.refreshDeferred = originals.deferred; core._syncProfile = originals.profile;
  core._expireAccessLeases = originals.expire; eng.presence.touch = originals.touch;
  if (!failed) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  else console.log('Synthetic early-publication fixture retained for diagnostics.');
}
