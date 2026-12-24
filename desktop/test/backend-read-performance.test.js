#!/usr/bin/env node
'use strict';

// Real Git fixtures verify tracking semantics and process fan-out, not a fragile
// wall-clock threshold that varies with Windows Defender and concurrent builds.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const originalExecFile = cp.execFile;
const originalSpawnSync = cp.spawnSync;
const originalSpawn = cp.spawn;
let asyncCalls = [];
let syncCalls = [];
let afterSync = null;
let checkEnvironment = false;
let checkedEnvironments = 0;
function inspectEnvironment(args) {
  if (!checkEnvironment || args[0] !== 'git') return;
  const env = args[2].env;
  assert(env, 'Git must receive an explicit environment');
  assert(!Object.keys(env).some((key) => /^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)),
    'release-only credentials reached a Git subprocess');
  assert.strictEqual(env.GIT_SSH_VARIANT, 'ssh');
  assert.strictEqual(env.GCM_CREDENTIAL_STORE, 'cache');
  checkedEnvironments++;
}
cp.execFile = (...args) => {
  inspectEnvironment(args);
  if (args[0] === 'git') asyncCalls.push(args[1]);
  return originalExecFile(...args);
};
cp.spawnSync = (...args) => {
  inspectEnvironment(args);
  if (args[0] === 'git') syncCalls.push(args[1]);
  const result = originalSpawnSync(...args);
  if (afterSync) afterSync(args, result);
  return result;
};
cp.spawn = (...args) => {
  inspectEnvironment(args);
  return originalSpawn(...args);
};
const gitService = require('../src/main/git-service');
const config = require('../../scripts/config');
const util = require('../../scripts/util');

function git(repo, args, input) {
  const result = originalSpawnSync('git', args, {
    cwd: repo, input, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
  });
  assert.strictEqual(result.status, 0, `git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

function tracking(repo, name, sha, remoteSha) {
  git(repo, ['update-ref', `refs/heads/${name}`, sha]);
  if (remoteSha) git(repo, ['update-ref', `refs/remotes/origin/${name}`, remoteSha]);
  git(repo, ['config', `branch.${name}.remote`, 'origin']);
  git(repo, ['config', `branch.${name}.merge`, `refs/heads/${name}`]);
}

async function branchAndStatusReads(repo) {
  const base = git(repo, ['rev-parse', 'HEAD']);
  const tree = git(repo, ['rev-parse', 'HEAD^{tree}']);
  const left = git(repo, ['commit-tree', tree, '-p', base], 'local side\n');
  const right = git(repo, ['commit-tree', tree, '-p', base], 'remote side\n');
  git(repo, ['remote', 'add', 'origin', 'https://example.invalid/team/repo.git']);
  tracking(repo, 'main', base, base);
  tracking(repo, 'ahead', left, base);
  tracking(repo, 'behind', base, right);
  tracking(repo, 'diverged', left, right);
  tracking(repo, 'gone', base, null);
  for (let i = 0; i < 24; i++) tracking(repo, `feature-${i}`, base, base);
  git(repo, ['update-ref', 'refs/remotes/origin/claude-connector', base]);
  git(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  git(repo, ['pack-refs', '--all', '--prune']);
  asyncCalls = [];
  const branches = await gitService.branches(repo);
  assert.strictEqual(asyncCalls.length, 2, 'branch sidebar must not spawn per-branch processes');
  assert.strictEqual(branches.local.length, 29);
  for (const [name, ahead, behind] of [
    ['main', 0, 0], ['ahead', 1, 0], ['behind', 0, 1], ['diverged', 1, 1], ['gone', 0, 0],
  ]) {
    const row = branches.local.find((entry) => entry.name === name);
    assert.deepStrictEqual([row.ahead, row.behind, row.upstream], [ahead, behind, `origin/${name}`]);
  }
  assert(branches.local.find((entry) => entry.name === 'main').current);
  assert(!branches.remote.some((entry) => /claude-connector|\/HEAD$/.test(entry.name)));
  assert.strictEqual(branches.remoteUrls.origin, 'https://example.invalid/team/repo.git');

  // Overview plus a burst of save/radar reads share one active status walk. Their
  // returned arrays are independent, and a later disk save still forces a fresh read.
  asyncCalls = [];
  const requests = [gitService.statusAndBranch(repo)];
  for (let i = 0; i < 12; i++) requests.push(gitService.statusAndBranch(repo));
  const plainRequest = gitService.status(repo);
  const results = await Promise.all(requests);
  const plain = await plainRequest;
  assert.strictEqual(asyncCalls.length, 1);
  assert.deepStrictEqual(plain, results[0].status);
  results[0].status.untracked.push('only this result');
  assert(!results[1].status.untracked.includes('only this result'));
  fs.writeFileSync(path.join(repo, 'fresh.txt'), 'changed after the read\n');
  asyncCalls = [];
  assert((await gitService.statusAndBranch(repo)).status.untracked.includes('fresh.txt'));
  assert.strictEqual(asyncCalls.length, 1, 'completed status results must never be memoized');

  const cancelled = Promise.allSettled([
    gitService.statusAndBranch(repo), gitService.statusAndBranch(repo),
  ]);
  const staged = await gitService.stage(repo, ['fresh.txt']);
  assert.strictEqual(staged.ok, true, staged.stderr);
  for (const result of await cancelled) {
    assert.strictEqual(result.status, 'rejected');
    assert.strictEqual(result.reason.code, 'GIT_MODEL_READ_TRANSIENT');
  }
  assert((await gitService.statusAndBranch(repo)).status.staged.some((entry) => entry.path === 'fresh.txt'));
  console.log('backend reads: tracking counts, constant branch fan-out, status coalescing and writer invalidation passed');
}

function registryCommit(repo, integrationBranch, ownerId, extraBytes = 0) {
  const now = new Date().toISOString();
  const settings = git(repo, ['hash-object', '-w', '--stdin'], JSON.stringify({ integrationBranch, updatedAt: now }));
  const move = git(repo, ['hash-object', '-w', '--stdin'], JSON.stringify({
    ownerId, ownerName: ownerId, announcedBy: ownerId, updatedAt: now,
    ...(extraBytes ? { padding: 'x'.repeat(extraBytes) } : {}),
    oldUrl: 'https://example.invalid/old.git', newUrl: `https://example.invalid/${ownerId}.git`,
  }));
  const nested = git(repo, ['mktree'], `100644 blob ${settings}\tcoordination.json\n100644 blob ${move}\tremote-move.json\n`);
  const tree = git(repo, ['mktree'], `040000 tree ${nested}\tsettings\n`);
  return git(repo, ['commit-tree', tree], 'registry fixture\n');
}

function configReads(repo) {
  config.saveConfig(repo, { owner: 'one', integrationBranch: 'local' });
  const first = registryCommit(repo, 'team-one', 'one');
  const second = registryCommit(repo, 'team-two', 'two');
  git(repo, ['update-ref', 'refs/claude-connector/registry', first]);
  git(repo, ['pack-refs', '--all']); // Git itself resolves a packed tip; a loose one is read directly
  syncCalls = [];
  const initial = config.loadConfig(repo);
  assert.strictEqual(syncCalls.length, 3, 'one tip plus the two shared files on a cold config load');
  assert.strictEqual(initial.integrationBranch, 'team-one');
  assert.strictEqual(initial.remoteMoveTrusted, true);
  config.invalidateConfig(repo);
  syncCalls = [];
  config.loadConfig(repo);
  assert.strictEqual(syncCalls.length, 1, 'warm shared files only need a single tip check');

  // A remote writer advances the registry immediately after resolving the old tip.
  // Settings and move ownership must both come from that old snapshot for this read.
  config.invalidateConfig(repo);
  afterSync = (args, result) => {
    if (args[0] === 'git' && args[1].includes('rev-parse') && result.status === 0) {
      afterSync = null;
      git(repo, ['update-ref', 'refs/claude-connector/registry', second]);
    }
  };
  const stable = config.loadConfig(repo);
  assert.strictEqual(stable.integrationBranch, 'team-one');
  assert.strictEqual(stable.remoteMoveOwnerId, 'one');
  config.invalidateConfig(repo);
  const updated = config.loadConfig(repo);
  assert.strictEqual(updated.integrationBranch, 'team-two');
  assert.strictEqual(updated.remoteMoveOwnerId, 'two');
  assert.strictEqual(config.sharedOwner(repo).ownerId, 'two');
  config.invalidateConfig(repo); syncCalls = [];
  assert.strictEqual(config.loadConfig(repo).integrationBranch, 'team-two');
  assert.strictEqual(syncCalls.length, 0, 'an unmoved registry with a loose reference needs no Git process');
  const oversized = registryCommit(repo, 'bounded-team', 'oversized-owner', 300 * 1024);
  git(repo, ['update-ref', 'refs/claude-connector/registry', oversized]);
  config.invalidateConfig(repo);
  const bounded = config.loadConfig(repo);
  assert.strictEqual(bounded.integrationBranch, 'bounded-team');
  assert.strictEqual(bounded.remoteMove, null, 'oversized remote config must not be parsed or retained');
  assert.strictEqual(config.sharedOwner(repo), null);
  const guardTip = registryCommit(repo, 'guard-team', 'guard-owner');
  git(repo, ['update-ref', 'refs/claude-connector/registry', guardTip]);
  config.invalidateConfig(repo); syncCalls = [];
  const guard = config.loadGuardConfig(repo);
  assert.strictEqual(syncCalls.length, 1, 'cold edit preflight only reads the shared settings');
  assert.strictEqual(guard.integrationBranch, 'guard-team');
  assert.strictEqual(guard.owner, 'one');
  assert.strictEqual(guard.policy, 'defer');
  assert.strictEqual(guard.remoteMove, undefined, 'guard must not query unused ownership/UI data');
  syncCalls = [];
  const full = config.loadConfig(repo);
  assert.strictEqual(full.remoteMoveOwnerId, 'guard-owner', 'lean guard config never poisons the full UI config cache');
  assert.strictEqual(full.integrationBranch, 'guard-team');
  config.saveConfig(repo, { owner: 'updated-owner', integrationBranch: 'local' });
  assert.strictEqual(config.loadGuardConfig(repo).owner, 'updated-owner', 'config writes invalidate both views immediately');
  console.log('backend config: one registry-tip check, cache invalidation and consistent shared snapshot passed');
}

async function releaseCredentialIsolation(repo) {
  const replacements = {
    GITLAB_DIST_TOKEN: 'fixture-write-credential',
    GITLAB_DIST_READ_TOKEN: 'fixture-read-credential',
    GIT_SSH_VARIANT: 'ssh',
    GCM_CREDENTIAL_STORE: 'cache',
  };
  const previous = new Map(Object.keys(replacements).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, replacements);
    checkEnvironment = true;
    const override = { gitlab_dist_token: 'lowercase-fixture-credential' };
    assert((await gitService.runGit(repo, ['status', '--porcelain'], { env: override })).ok);
    assert((await gitService.runGitRaw(repo, ['show', 'HEAD:base.txt'], { env: override })).ok);
    assert((await gitService.runUserGit(repo, ['status', '--porcelain'])).ok);
    assert(gitService.isRepo(repo));
    assert(util.runGit(['status', '--porcelain'], { cwd: repo, env: override }).ok);
    assert(util.runGitBuffer(['show', 'HEAD:base.txt'], { cwd: repo, env: override }).ok);
    const patch = 'diff --git a/base.txt b/base.txt\n--- a/base.txt\n+++ b/base.txt\n@@ -1 +1 @@\n-base\n+protected\n';
    assert((await gitService.applyPatch(repo, patch)).ok);
    assert(checkedEnvironments >= 7, 'every distinct Git runner must be checked');
    console.log('backend security: release credentials stripped from all seven Git runner routes; SSH/GCM preserved');
  } finally {
    checkEnvironment = false;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function externalTransportIsDisabled(repo) {
  git(repo, ['config', 'protocol.ext.allow', 'always']);
  git(repo, ['config', 'url.ext::echo forbidden.insteadOf', 'fixture-ext:']);
  const args = ['ls-remote', 'fixture-ext:repo'];
  const previous = process.env.GIT_ALLOW_PROTOCOL;
  try {
    process.env.GIT_ALLOW_PROTOCOL = 'ext:file:https:ssh';
    const results = [
      await gitService.runGit(repo, args),
      await gitService.runUserGit(repo, args),
      util.runGit(args, { cwd: repo }),
    ];
    for (const result of results) {
      assert.strictEqual(result.ok, false);
      assert(/transport 'ext' not allowed/.test(result.stderr), 'ext helper must be refused before execution');
    }
    assert((await gitService.runGit(repo, ['ls-remote', repo])).ok, 'local repository transport must keep working');
    console.log('backend security: ext helpers refused through insteadOf/config/env overrides; file transport preserved');
  } finally {
    if (previous === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = previous;
  }
}

async function overviewDependencyOrdering(repo) {
  const hidden = require('../src/main/hidden');
  const { LockService } = require('../src/main/lock-service');
  const { registerIpc } = require('../src/main/ipc');
  const handlers = new Map();
  registerIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    repoManager: { repos: [{ path: repo, name: 'performance fixture' }] },
    isTrustedSender: () => true,
  });
  const originals = [
    [gitService, 'statusAndBranch'], [gitService, 'refsSignature'],
    [gitService, 'commitCount'], [gitService, 'upstreamStale'],
    [hidden, 'list'], [LockService, 'summary'], [LockService, 'lockMap'],
  ].map(([object, key]) => [object, key, object[key]]);
  let releaseStatus;
  const slowStatus = new Promise((resolve) => { releaseStatus = resolve; });
  const started = [];
  let notifyStarted;
  const independentReads = new Promise(resolve => { notifyStarted = resolve; });
  const markStarted = name => { started.push(name); if (started.length === 2) notifyStarted(); };
  let startTimer;
  const statusResult = {
    branch: { branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0 },
    status: { staged: [], unstaged: [], untracked: [], conflicted: [] },
  };
  try {
    gitService.statusAndBranch = () => slowStatus;
    gitService.refsSignature = async () => 'test-ref-signature';
    gitService.commitCount = async () => { markStarted('count'); return 42; };
    gitService.upstreamStale = async () => { markStarted('incoming'); return ['incoming.txt']; };
    hidden.list = async () => [];
    LockService.summary = async () => ({ initialized: true, integrationBranch: 'main', remote: 'origin' });
    LockService.lockMap = async () => ({});
    const pending = handlers.get('repo:overview')({}, { repo });
    // Repository authorization includes asynchronous filesystem I/O. Wait for
    // actual reads to start while status remains blocked, rather than assuming
    // that all authorization completes in one event-loop iteration.
    await Promise.race([
      independentReads,
      pending.then(() => { throw new Error('overview finished before independent reads started'); }),
      new Promise((_, reject) => { startTimer = setTimeout(() => reject(new Error('independent overview reads did not start')), 10000); }),
    ]);
    assert.deepStrictEqual(started.sort(), ['count', 'incoming'],
      'independent overview data must load while the working-tree status is still pending');
    releaseStatus(statusResult);
    const response = await pending;
    assert.strictEqual(response.ok, true, response.error);
    assert.strictEqual(response.data.commitCount, 42);
    assert.deepStrictEqual(response.data.stale, ['incoming.txt']);
    console.log('backend overview: independent ref/count/incoming reads start before slow working-tree status completes');
  } finally {
    clearTimeout(startTimer);
    releaseStatus(statusResult);
    for (const [object, key, fn] of originals) object[key] = fn;
  }
}

async function main() {
  // Keep potentially bulky fixtures beside the workspace on D:, not in C: caches.
  const cacheRoot = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
  fs.mkdirSync(cacheRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(cacheRoot, 'backend-read-test-'));
  try {
    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.name', 'Backend Read Test']);
    git(root, ['config', 'user.email', 'test@example.invalid']);
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    git(root, ['add', '--', 'base.txt']);
    git(root, ['commit', '-qm', 'base']);
    await branchAndStatusReads(root);
    configReads(root);
    await releaseCredentialIsolation(root);
    await externalTransportIsDisabled(root);
    await overviewDependencyOrdering(root);
  } finally {
    afterSync = null;
    cp.execFile = originalExecFile;
    cp.spawnSync = originalSpawnSync;
    cp.spawn = originalSpawn;
    const resolved = path.resolve(root);
    assert(resolved.startsWith(cacheRoot + path.sep));
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
