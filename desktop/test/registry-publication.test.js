'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const nativeSpawn = cp.spawnSync;
let rejectCount = 0, attempts = 0, fetches = 0, moveLocalOnPush = null, transportFailure = '';
const originalLfsEnvironment = process.env.GIT_LFS_SKIP_PUSH;
cp.spawnSync = function (file, args, options) {
  if (file === 'git' && args?.includes('fetch')) fetches++;
  if (file === 'git' && args?.includes('push')) {
    attempts++;
    if (transportFailure) return {status:1,stdout:'',stderr:transportFailure};
    if (moveLocalOnPush) {
      const result = nativeSpawn('git', ['update-ref', 'refs/claude-connector/registry', moveLocalOnPush], { cwd: options.cwd, encoding: 'utf8', windowsHide: true });
      moveLocalOnPush = null;
      assert.equal(result.status, 0, 'parallel local write fixture');
    }
    if (rejectCount > 0) {
      rejectCount--;
      return { status: 1, stdout: '', stderr: ' ! [rejected] snapshot -> claude-connector (stale info)\n' };
    }
  }
  return nativeSpawn.apply(this, arguments);
};
const engineBase = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(engineBase, 'gitstore'));
const locks = require(path.join(engineBase, 'locks'));
const { metadataOnly } = require(path.join(engineBase, 'registry-push'));
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-registry-publication-'));
const remote = path.join(temporary, 'remote.git');
const git = (cwd, args) => {
  const result = nativeSpawn('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, 'fixture Git operation failed');
  return result.stdout.trim();
};
let passed = 0;
function check(value, label) { assert.ok(value, label); passed++; }
function client(name) {
  const root = path.join(temporary, name); fs.mkdirSync(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'Registry Test']);
  git(root, ['config', 'user.email', 'registry@example.test']);
  git(root, ['commit', '--allow-empty', '-qm', 'fixture']);
  git(root, ['remote', 'add', 'origin', remote]);
  const store = locks.attachIndex(new GitStore(root, { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', ttlHours: 72 }));
  store.ensureBranch({ allowFetch: false });
  return { root, store };
}
function claim(name, owner) {
  const at = new Date().toISOString();
  const record = { path: name, owner, status: 'active', mode: 'file', escalated: true,
    createdAt: at, updatedAt: at, branch: 'main', note: 'Synthetic coordination metadata' };
  return { path: locks.lockStorePath(name), content: JSON.stringify(record) + '\n' };
}
function serverRows() {
  const tree = git(remote, ['ls-tree', '-r', '--name-only', 'refs/heads/claude-connector']);
  return new Set(tree.split('\n'));
}
try {
  fs.mkdirSync(remote); git(remote, ['init', '--bare', '-q']);
  const a = client('a'), b = client('b');
  a.store.write([claim('Assets/Seed.unity', 'DemoA#1')], 'seed');
  check(a.store.push(60000).ok, 'initial registry published');
  b.store.fetch(60000, { registryOnly: true }); b.store.reconcile();
  // B prepared a presence write against an older local registry. A publishes a new
  // file, then a concurrent fetch in B advances only its remote-tracking pointer.
  const shared = claim('Assets/Protected.unity', 'DemoA#1');
  a.store.write([shared], 'new protected file'); check(a.store.push(60000).ok, 'new lock published');
  const realNow = Date.now;
  Date.now = () => realNow() + 5000; // A later heartbeat still starts from B's old local tree.
  try {
    b.store.write([{ path: 'presence/demo-b.json', content: JSON.stringify({ owner: 'DemoB#2', at: new Date().toISOString() }) + '\n' }], 'old presence');
  } finally { Date.now = realNow; }
  b.store.fetch(60000, { registryOnly: true });
  check(b.store.push(60000).ok, 'presence publication completes after a concurrent fetch');
  check(serverRows().has(shared.path), 'a stale local snapshot must not erase a newer server lock');
  check(git(remote, ['show', 'refs/heads/claude-connector:index/locks.tsv']).includes('Assets/Protected.unity'),
    'native commit hooks see every merged lock in the derived index');
  const serverTip = git(remote, ['rev-parse', 'refs/heads/claude-connector']);
  const equivalent = b.store._commitTree(b.store._treeOf(serverTip), [], 'equivalent local snapshot', [serverTip]);
  git(b.root, ['update-ref', b.store.localRef, equivalent]);
  const quiet = b.store.push(60000);
  check(quiet.ok && quiet.skipped, 'identical registry contents do not create another network push');
  check(git(remote, ['rev-parse', 'refs/heads/claude-connector']) === serverTip, 'equivalent snapshots do not bounce the server tip');
  check(b.store.localTip() === serverTip, 'an equivalent local tree adopts the actual server receipt');

  const transfer = claim('Assets/Seed.unity', 'DemoB#2');
  b.store.write([transfer], 'observed ownership transfer');
  check(b.store.push(60000).ok && JSON.parse(git(remote, ['show', `refs/heads/claude-connector:${transfer.path}`])).owner === 'DemoB#2',
    'a deliberate ownership change survives publication against its already-observed lease');
  a.store.write([claim('Assets/Seed.unity', 'DemoA#1')], 'competing stale claim');
  const competingStart = attempts;
  const competing = a.store.push(60000, 3, { claimGuards: [{ path: transfer.path, owner: 'DemoA#1' }] });
  check(!competing.ok && competing.reason === 'claim-conflict' && JSON.parse(a.store.read(transfer.path)).owner === 'DemoB#2' && attempts === competingStart + 1,
    'a stale writer reports the competing incumbent without a redundant network push');

  a.store.write([claim('Assets/Seed.unity', 'DemoA#1')], 'pending transfer');
  b.store.write([{ path: 'presence/demo-b.json', content: JSON.stringify({ owner: 'DemoB#2', at: new Date().toISOString() }) }], 'later heartbeat');
  check(b.store.push(60000).ok, 'a competing server snapshot advances before the local CAS race');
  a.store.fetch(60000, { registryOnly: true });
  const cas = a.store._casLocal.bind(a.store);
  a.store._casLocal = () => {
    a.store._casLocal = cas;
    a.store.write([claim('Assets/Seed.unity', 'DemoA#1')], 'parallel pending transfer');
    return { ok: false };
  };
  const racedGuard = a.store.push(60000, 3, { claimGuards: [{ path: transfer.path, owner: 'DemoA#1' }] });
  check(!racedGuard.ok && racedGuard.reason === 'claim-conflict' && JSON.parse(a.store.read(transfer.path)).owner === 'DemoA#1',
    'a lost local CAS cannot turn an unpublished local owner into server-confirmed protection');

  const many = Array.from({ length: 1000 }, (_, i) => claim(
    `Assets/Generated/LongNestedDirectory/SharedScene/ExtendedTestFixture/Claim-${String(i).padStart(4, '0')}.unity`, 'DemoA#1'));
  a.store.fetch(60000, { registryOnly: true }); a.store.reconcile();
  a.store.write(many, 'large registry');
  const tip = a.store.localTip();
  check(metadataOnly(a.store, tip), 'one thousand claims and their generated index pass the bounded metadata proof');
  check(a.store.push(60000).ok, 'large registry published');
  check(serverRows().size >= 1003, 'large publication preserves existing records');

  const hook = path.join(a.root, '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\nprintf "%s\\n" "${GIT_LFS_SKIP_PUSH:-unset}" >> .git/hook-state\nif test -e .git/reject-test; then exit 1; fi\n', { mode: 0o755 });
  a.store.write([claim('Assets/Hook.unity', 'DemoA#1')], 'hook check');
  check(a.store.push(60000).ok, 'metadata fast path still executes the native pre-push hook');
  check(fs.readFileSync(path.join(a.root, '.git', 'hook-state'), 'utf8').trim() === '1', 'only verified orphan metadata avoids LFS scanning');
  fs.writeFileSync(path.join(a.root, '.git', 'reject-test'), 'reject');
  a.store.write([claim('Assets/Rejected.unity', 'DemoA#1')], 'guard rejection');
  check(!a.store.push(60000, 1).ok, 'an independent hook can still reject a metadata push');
  check(!serverRows().has(locks.lockStorePath('Assets/Rejected.unity')), 'hook rejection publishes nothing');
  fs.unlinkSync(path.join(a.root, '.git', 'reject-test'));

  rejectCount = 2; attempts = 0;
  check(a.store.push(60000, 3).ok && attempts === 3, 'lease contention retries even when reconciliation makes no tree changes');

  const safeTip = a.store.localTip();
  const later = claim('Assets/Later.unity', 'DemoA#1');
  a.store.write([later], 'concurrent local update');
  const laterTip = a.store.localTip();
  git(a.root, ['update-ref', 'refs/claude-connector/registry', safeTip]);
  a.store.write([claim('Assets/Pinned.unity', 'DemoA#1')], 'inspected snapshot');
  const inspected = a.store.localTip();
  moveLocalOnPush = laterTip;
  const pinned = a.store.push(60000, 3, { claimGuards: [{ path: locks.lockStorePath('Assets/Pinned.unity'), owner: 'DemoA#1' }] });
  check(pinned.ok && a.store._treeOf(pinned.publishedTip) === a.store._treeOf(inspected), 'push receipt names the inspected immutable snapshot');
  check(Number(git(remote, ['rev-list', '--count', 'refs/heads/claude-connector'])) <= 2,
    'the registry stays one snapshot and at most the base it is described against');
  check(!serverRows().has(later.path), 'a parallel local update is not falsely included in the receipt');
  check(a.store.localTip() === laterTip, 'parallel local work remains intact');
  check(!a.store.publishedRecords().has(later.path), 'unpublished parallel records retain their pending status');
  check(a.store.push(60000).ok && serverRows().has(later.path) && serverRows().has(locks.lockStorePath('Assets/Pinned.unity')),
    'the next publication preserves both the accepted snapshot and parallel local work');
  const missing = a.store.push(60000, 3, { claimGuards: [{ path: 'locks/missing.json', owner: 'DemoA#1' }] });
  check(!missing.ok && missing.reason === 'verification', 'an absent server claim cannot be reported as verified protection');
  const parented = a.store._commitTree(a.store._treeOf(laterTip), [laterTip], 'history fixture');
  check(!metadataOnly(a.store, parented), 'snapshots with ancestry retain ordinary LFS checks');

  const pending = claim('Assets/NetworkPending.unity', 'DemoA#1');
  a.store.write([pending], 'Synthetic pending publication');
  const beforeAttempts = attempts, beforeFetches = fetches;
  transportFailure = '00:00:00 http.c:1033 == Info: !!! WARNING !!!\nfatal: Could not resolve host: example.invalid';
  const network = a.store.push(60000);
  check(!network.ok && network.reason === 'failed' && /Could not resolve host/.test(network.detail),
    'a native transport failure preserves its explanation without claiming a server rejection');
  check(attempts === beforeAttempts + 1 && fetches === beforeFetches,
    'a non-lease failure does not repeat useless registry fetches and pushes');
  check(!serverRows().has(pending.path) && JSON.parse(a.store.read(pending.path)).status === 'active',
    'failed publication remains pending locally and never pretends to reach the server');
  transportFailure = '';
  check(a.store.push(60000).ok && serverRows().has(pending.path), 'the next successful publication recovers pending work');

  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 123\n';
  a.store.write([{ path: 'rules/RULES.md', content: pointer }], 'pointer fixture');
  check(!metadataOnly(a.store, a.store.localTip()), 'an actual LFS pointer retains ordinary LFS checks');
  a.store.write([{ path: 'rules/RULES.md', content: pointer.replace('git-lfs.github.com', 'hawser.github.com') }], 'legacy pointer fixture');
  check(!metadataOnly(a.store, a.store.localTip()), 'legacy LFS pointer URLs retain ordinary LFS checks');
  a.store.write([{ path: 'rules/RULES.md', content: 'Shared rules\n' }], 'rules');
  a.store.write([{ path: 'settings/oversized.json', content: JSON.stringify({ value: 'x'.repeat(129 * 1024) }) }], 'oversized fixture');
  check(!metadataOnly(a.store, a.store.localTip()), 'oversized arbitrary metadata retains ordinary LFS checks');
  check(process.env.GIT_LFS_SKIP_PUSH === originalLfsEnvironment, 'no global LFS override leaks to normal project pushes');
  console.log(`REGISTRY PUBLICATION: ${passed} checks passed`);
} catch (error) {
  console.error(error.message); process.exitCode = 1;
} finally {
  cp.spawnSync = nativeSpawn;
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
