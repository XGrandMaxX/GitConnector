'use strict';
// Local transport only: registry retirement never touches source refs or files.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert/strict');
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const eng = { base };
for (const key of ['connector', 'config', 'gitstore', 'locks', 'queue', 'presence', 'deferred', 'util', 'transfer', 'delivery']) eng[key] = require(path.join(base, key + '.js'));
eng.coordinationMode = require(path.join(base, 'coordination-mode'));
require.cache[require.resolve('../src/main/engine')] = { exports: eng };
const { core } = require('../src/main/lock-core');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-retirement-'));
const git = (repo, args) => cp.execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 20000, stdio: ['ignore','pipe','pipe'] }).trim();
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
try {
  const server = path.join(temp, 'server.git'), a = path.join(temp, 'a'), b = path.join(temp, 'b');
  git(temp, ['init', '--bare', '-b', 'main', server]); git(temp, ['clone', server, a]);
  git(a, ['config', 'user.name', 'DemoUser']); git(a, ['config', 'user.email', 'demo@example.com']);
  fs.writeFileSync(path.join(a, 'demo.asset'), 'base\n'); git(a, ['add', '.']); git(a, ['commit', '-m', 'Demo fixture']); git(a, ['push', 'origin', 'main']);
  git(temp, ['clone', server, b]);
  for (const [repo, owner] of [[a, 'DemoOwner#11111111'],[b, 'DemoPeer#22222222']]) {
    git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.com']);
    git(repo, ['config', 'gc.auto', '0']); git(repo, ['config', 'maintenance.auto', 'false']);
    core.init(repo, { owner }); core.setConfig(repo, 'owner', owner); core.setProfile(repo, { displayName: 'Demo', installId: owner.slice(-8) }); core.sync(repo, 15000);
  }
  const target = core.getConfig(b).owner;
  fs.writeFileSync(path.join(b, 'demo.asset'), 'peer work\n'); core.claim(b, ['demo.asset'], 'Demo work'); core.sync(a, 15000);
  const head = git(a, ['rev-parse', 'HEAD']), index = git(a, ['write-tree']);
  check(!core.participantSnapshot(a, core.getConfig(a).owner).ok, 'self retirement denied');
  check(!core.participantSnapshot(a, target, true).ok, 'empty-profile action cannot release active work');
  const plan = core.participantSnapshot(a, target);
  check(plan.ok && !plan.empty && plan.owners.includes(target), 'fresh plan pins exact stable participant and active work');
  check(!core.retireParticipant(a, { ...plan, fingerprint: 'f'.repeat(64) }).ok, 'changed decision fingerprint cannot retire work');
  check(core.lockMap(a)['demo.asset']?.owner === target, 'rejected retirement preserves claim');
  git(a, ['remote', 'set-url', '--push', 'origin', server + '.different']);
  check(!core.retireParticipant(a, plan).ok, 'a changed push destination rejects the previously confirmed cleanup');
  check(core.lockMap(a)['demo.asset']?.owner === target, 'transport mismatch never frees a claim in another registry');
  git(a, ['remote', 'set-url', '--push', 'origin', server]);
  const retired = core.retireParticipant(a, plan);
  check(retired.ok, 'confirmed host removal can tombstone the exact participant');
  check(!core.summary(a).members.some(m => m.aliases.includes(target)), 'retired participant disappears from roster');
  check(!core.lockMap(a)['demo.asset'] || core.lockMap(a)['demo.asset'].state !== 'busy', 'retired claims become available');
  check(fs.readFileSync(path.join(a, 'demo.asset'), 'utf8') === 'base\n' && fs.readFileSync(path.join(b, 'demo.asset'), 'utf8') === 'peer work\n', 'neither working copy is deleted or restored');
  check(git(a, ['rev-parse', 'HEAD']) === head && git(a, ['write-tree']) === index, 'retirement changes no source branch or index');
  check(core.retireParticipant(a, plan).ok, 'retry of already-written removal tombstones is idempotent');
  // Empty legacy profile is an explicit metadata-only action, not identity guessing.
  const cfg = eng.config.loadConfig(a), store = new eng.gitstore.GitStore(a, cfg), legacy = 'DemoLegacy#33333333', at = new Date().toISOString();
  store.fetch(15000, { registryOnly: true }); store.reconcile();
  store.write([{ path: eng.presence.presenceStorePath(legacy), content: JSON.stringify({ owner: legacy, active: true, at, updatedAt: at, verifiedAt: at }) }], 'Demo obsolete profile');
  check(store.push(15000).ok, 'empty legacy fixture is published');
  const empty = core.participantSnapshot(a, legacy, true);
  check(empty.ok && empty.empty, 'empty legacy profile has a fresh guarded plan');
  check(core.retireParticipant(a, empty, true).ok, 'only empty legacy presence is retired');
  check(fs.readFileSync(path.join(a, 'demo.asset'), 'utf8') === 'base\n', 'legacy cleanup cannot change a working file');
  console.log('ALL PASS: participant removal ' + checks + ' checks');
} catch (e) { console.error('Participant removal fixture failed: ' + String(e.message).split('\n')[0]); process.exitCode = 1; }
finally { if (path.dirname(temp) !== path.resolve(os.tmpdir())) throw Error('Unsafe test cleanup'); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); }
