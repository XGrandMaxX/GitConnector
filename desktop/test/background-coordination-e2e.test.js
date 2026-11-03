'use strict';
// Two independent working copies and a disposable bare server; no team remotes.
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const main = process.env.GC_TEST_COORDINATION_MAIN_DIR || path.resolve(__dirname, '../src/main');
const { createBackgroundCoordination } = require(path.join(main, 'background-coordination'));
const { coordinateChanges } = require(path.join(main, 'automatic-coordination'));
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const eng = { base };
for (const key of ['connector', 'config', 'gitstore', 'locks', 'queue', 'presence', 'deferred', 'util', 'transfer', 'delivery']) eng[key] = require(path.join(base, key + '.js'));
eng.coordinationMode = require(path.join(base, 'coordination-mode'));
require.cache[require.resolve('../src/main/engine')] = { exports: eng };
const { core } = require(path.join(main, 'lock-core'));
const root = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(root, { recursive: true });
const temporary = fs.mkdtempSync(path.join(root, 'background-peers-'));
let checks = 0, failed = false, offline = false, worker = null;
const originalOffline = eng.coordinationMode.isOffline;
eng.coordinationMode.isOffline = () => offline;
const check = (ok, label) => { assert(ok, label); checks++; };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition) { const deadline = Date.now() + 120000; while (!condition()) { if (Date.now() > deadline) throw Error('Background peers fixture deadline'); await wait(5); } }
const git = (cwd, args) => {
  const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, 'Synthetic fixture Git operation failed: ' + args[0]); return result.stdout.trim();
};
const put = (repo, file, text) => { const full = path.join(repo, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
(async () => {
  try {
    const remote = path.join(temporary, 'server.git'), a = path.join(temporary, 'author'), b = path.join(temporary, 'peer');
    git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]); git(temporary, ['clone', '-q', remote, a]);
    git(a, ['config', 'user.name', 'DemoUser']); git(a, ['config', 'user.email', 'demo@example.invalid']);
    put(a, 'Assets/Shared.asset', 'value: base\n'); git(a, ['add', '.']); git(a, ['commit', '-qm', 'Synthetic baseline']); git(a, ['push', '-q', 'origin', 'main']);
    git(temporary, ['clone', '-q', remote, b]);
    const authorOwner = 'DemoAuthor#11111111', peerOwner = 'DemoPeer#22222222';
    for (const [repo, owner] of [[a, authorOwner], [b, peerOwner]]) {
      git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.invalid']);
      git(repo, ['config', 'gc.auto', '0']); git(repo, ['config', 'maintenance.auto', 'false']);
      core.init(repo, { owner });
      check(core.sync(repo, 15000).synchronized === true, 'independent client joins the real registry');
    }
    const watchers = new Map(), jobs = [], errors = [];
    let statusGate = null, statusEntered = false;
    const status = async repo => {
      if (statusGate) { statusEntered = true; await statusGate; }
      // Porcelain is real Git status; test files contain no whitespace/rename ambiguity.
      return { unstaged: git(repo, ['status', '--porcelain', '--untracked-files=all']).split('\n')
        .map(row => row.replace(/^\s+/, '').slice(2).trim()).filter(file => file.startsWith('Assets/')) };
    };
    worker = createBackgroundCoordination({ intervalMs: 60000, scanIntervalMs: 60000, delayMs: 5,
      isOffline: () => offline, watch(repo, change) { watchers.set(repo, change); return () => watchers.delete(repo); },
      onError: (_repo, error) => errors.push(error),
      run: async (repo, context) => {
        if (context.scan) await coordinateChanges(repo, { status, ensure: async () => {}, lockMap: async value => core.lockMap(value),
          claim: async (value, files) => core.autoClaimChanges(value, files), current: context.isCurrent,
          onResult: (_value, result) => { assert.equal(result.ok, true, 'Synthetic background acquisition failed'); },
        });
        if (!context.isCurrent()) return;
        const result = core.sync(repo, 15000);
        assert.equal(result.synchronized, true, 'Synthetic background registry publication failed');
        jobs.push({ repo, scan: context.scan });
      },
    });
    put(a, 'Assets/New.asset', 'value: authored new file\n'); put(a, 'Assets/Shared.asset', 'value: authored edit\n');
    worker.setActive('visible-demo-project'); worker.setRepos([a]);
    await until(() => jobs.length === 1 || errors.length);
    check(errors.length === 0 && jobs[0].repo === a, 'inactive repository publishes from the background scheduler');
    check(core.sync(b, 15000).synchronized, 'independent peer fetches background updates');
    const summary = core.summary(b);
    check(summary.members.some(member => member.owner === authorOwner), 'peer roster contains author presence');
    check(['Assets/New.asset', 'Assets/Shared.asset'].every(file => summary.others.some(lock => lock.path === file && lock.owner === authorOwner)), 'peer sees new and edited file locks from inactive project');
    check(!fs.existsSync(path.join(b, 'Assets/New.asset')), 'coordination shares ownership without copying working file contents');
    let foreignClaims = 0;
    await coordinateChanges(b, { status: async () => ({ unstaged: ['Assets/Shared.asset'] }), ensure: async () => {},
      lockMap: async repo => core.lockMap(repo), claim: async () => { foreignClaims++; return { ok: true }; },
    });
    check(foreignClaims === 0 && core.editGuard(b, 'Assets/Shared.asset').conflict, 'shared scanner and editor guard preserve another client whole-file lock');

    let releaseStatus;
    statusGate = new Promise(resolve => { releaseStatus = resolve; });
    put(a, 'Assets/Offline.asset', 'value: local unsent work\n');
    const before = fs.readFileSync(path.join(a, 'Assets/Offline.asset'), 'utf8');
    watchers.get(a)(a, ['Assets/Offline.asset']); await until(() => statusEntered);
    offline = true; worker.pause(); releaseStatus(); statusGate = null; await wait(25);
    check(watchers.size === 0 && jobs.length === 1, 'Offline cancels an awaiting background scan before it claims or publishes');
    check(fs.readFileSync(path.join(a, 'Assets/Offline.asset'), 'utf8') === before, 'Offline cancellation preserves local file bytes');
    offline = false;
    check(core.sync(b, 15000).synchronized && !core.summary(b).others.some(lock => lock.path === 'Assets/Offline.asset'), 'cancelled Offline write was not falsely advertised to peer');
    worker.resume(); await until(() => jobs.length === 2 || errors.length);
    check(errors.length === 0, 'online reconnection completes without restarting the app');
    check(core.sync(b, 15000).synchronized && core.summary(b).others.some(lock => lock.path === 'Assets/Offline.asset' && lock.owner === authorOwner), 'reconnect publishes work created while paused to independent peer');
    check(fs.readFileSync(path.join(a, 'Assets/Offline.asset'), 'utf8') === before, 'reconnect does not change authored file bytes');
    worker.dispose(); worker = null;
    check(watchers.size === 0, 'all background watchers are closed at shutdown');
    console.log('ALL PASS: background coordination peers ' + checks + ' checks');
  } catch (error) { failed = true; console.error('Background peers fixture failed: ' + String(error.message).split('\n')[0]); process.exitCode = 1; }
  finally {
    worker?.dispose(); eng.coordinationMode.isOffline = originalOffline;
    if (path.dirname(path.resolve(temporary)) !== root || !path.basename(temporary).startsWith('background-peers-')) throw Error('Unsafe fixture cleanup');
    if (!failed) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    else console.error('Synthetic background peers fixture retained for local diagnostics.');
  }
})();
