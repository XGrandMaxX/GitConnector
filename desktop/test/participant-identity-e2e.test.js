'use strict';
// Real peer synchronization, with disposable local Git transport only.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert/strict');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-profile-peers-'));
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const eng = { base };
for (const key of ['connector', 'config', 'gitstore', 'locks', 'queue', 'presence', 'deferred', 'util', 'transfer', 'delivery']) eng[key] = require(path.join(base, key + '.js'));
eng.coordinationMode = require(path.join(base, 'coordination-mode.js'));
require.cache[require.resolve('../src/main/engine')] = { exports: eng };
const { core } = require('../src/main/lock-core');
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
const git = (repo, args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (repo, file, bytes) => { const full = path.join(repo, file); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, bytes); };
const sync = repo => { check(core.sync(repo, 15000).synchronized === true, 'registry round trip is verified'); };
try {
  const remote = path.join(temp, 'server.git'), a = path.join(temp, 'a'), b = path.join(temp, 'b');
  git(temp, ['init', '--bare', '-b', 'main', remote]);
  git(temp, ['clone', remote, a]);
  git(a, ['config', 'user.name', 'DemoUser']); git(a, ['config', 'user.email', 'demo@example.com']);
  put(a, 'Assets/Demo.asset', 'value: base\n'); put(a, 'src/demo.cs', 'class Demo { int value = 1; }\n');
  git(a, ['add', '.']); git(a, ['commit', '-m', 'Demo fixture']); git(a, ['push', 'origin', 'main']);
  git(temp, ['clone', remote, b]);
  for (const [repo, owner] of [[a, 'DemoA#11111111'], [b, 'DemoOld#22222222']]) {
    git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.com']);
    git(repo, ['config', 'gc.auto', '0']); git(repo, ['config', 'maintenance.auto', 'false']);
    core.init(repo, { owner });
    core.setConfig(repo, 'owner', owner);
    core.setProfile(repo, { displayName: repo === a ? 'Demo A' : 'Demo before', installId: repo === a ? '11111111' : '22222222' });
    sync(repo);
  }
  put(b, 'Assets/Demo.asset', 'value: held\n');
  check(core.claim(b, ['Assets/Demo.asset'], 'Demo claim').ok !== false, 'peer publishes a held file');
  sync(a);
  const owner = core.getConfig(b).owner;
  const before = core.summary(a).members.find(m => m.owner === owner);
  check(before?.ownerName === 'Demo before', 'peer sees the initial selected profile label');
  const save = core.setProfile(b, { displayName: 'Демо после', installId: '22222222' });
  check(save.ok && save.owner === owner && core.getConfig(b).owner === owner, 'nickname edit preserves the exact existing owner key');
  sync(b); sync(a);
  const renamed = core.summary(a).members.filter(m => m.aliases.includes(owner));
  check(renamed.length === 1 && renamed[0].ownerName === 'Демо после', 'real peer sees one renamed participant, not a second row');
  check(core.lockMap(a)['Assets/Demo.asset']?.owner === owner, 'existing Full Lock still belongs to the original stable key');
  const payload = { cwd: a, session_id: 'demo', tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Update File: Assets/Demo.asset\n@@\n-value: base\n+value: unsafe\n*** End Patch' } };
  const guard = cp.spawnSync(process.execPath, [path.join(base, 'hook-pretooluse.js')], { cwd: a, env: process.env, input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 14000, maxBuffer: 16000 });
  check(guard.status === 0 && JSON.parse(guard.stdout || '{}').hookSpecificOutput?.permissionDecision === 'deny', 'renamed peer still blocks supported AI writes to its locked file');
  // Emulate a legacy owner from a previous nickname on the same saved installation.
  const cfg = eng.config.loadConfig(b), store = new eng.gitstore.GitStore(b, cfg);
  store.fetch(15000, { registryOnly: true }); store.reconcile();
  const legacy = 'DemoOlder#22222222', at = new Date().toISOString();
  store.write([{ path: eng.presence.presenceStorePath(legacy), content: JSON.stringify({ owner: legacy, active: true, at, updatedAt: at, verifiedAt: at }) }], 'Demo legacy presence');
  check(store.push(15000).ok, 'legacy duplicate fixture reaches the real bare server');
  sync(b); sync(a);
  const grouped = core.summary(a).members.filter(m => m.aliases.includes(legacy));
  check(grouped.length === 1 && grouped[0].ownerName === 'Демо после' && grouped[0].aliases.includes(owner), 'legacy same-install nickname is grouped into the current peer profile');
  core.setProfile(a, { displayName: 'Демо после', installId: '11111111' }); sync(a); sync(b);
  check(core.summary(b).members.filter(m => m.ownerName === 'Демо после').length === 2, 'identical display names with different saved IDs remain two real participants');
  core.release(b, ['Assets/Demo.asset']); sync(b); sync(a);
  check(core.lockMap(a)['Assets/Demo.asset']?.state !== 'busy', 'renamed owner can release its pre-existing lock normally');
  console.log('ALL PASS: participant identity peers ' + checks + ' checks; stable keys, legacy aliases and AI deny');
} catch (error) { console.error('Participant identity fixture failed: ' + String(error.message).split('\n')[0]); process.exitCode = 1;
} finally { if (path.dirname(temp) !== path.resolve(os.tmpdir())) throw Error('Unsafe identity fixture cleanup'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
