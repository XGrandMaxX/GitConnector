'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os');
if (process.env.GC_TEST_COORDINATION_ENGINE) {
  const base = process.env.GC_TEST_COORDINATION_ENGINE, packaged = { base };
  for (const key of ['connector', 'config', 'gitstore', 'locks', 'queue', 'presence', 'deferred', 'util', 'transfer', 'delivery']) packaged[key] = require(path.join(base, key + '.js'));
  packaged.coordinationMode = require(path.join(base, 'coordination-mode.js'));
  require.cache[require.resolve('../src/main/engine')] = { exports: packaged };
}
const eng = require('../src/main/engine'), { core } = require('../src/main/lock-core');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const { LockService, LANE_OF } = require('../src/main/lock-service');
check(Object.keys(LockService).every(op => LANE_OF[op] && typeof core[op] === 'function') && LANE_OF.setProfile === 'read', 'every proxy operation is mapped to an engine lane and profile saves are local-only');
const at = new Date(Date.now() - 60000).toISOString();
const cfg = { owner: 'DemoCurrent#11111111', installId: '22222222', profileInstallId: '11111111', displayName: 'Тестовый участник', displayNameUpdatedAt: new Date().toISOString(), integrationBranch: 'main' };
const old = 'DemoOld#11111111', legacy = 'demo@HOST#22222222', foreign = 'demo@OTHER#33333333';
function fixture() {
  const data = new Map();
  return { data, read: p => data.get(p) || null, listPrefix: p => [...data.keys()].filter(k => k.startsWith(p)),
    captureSnapshotTip: () => 'a'.repeat(40),
    write(changes) { for (const c of changes) { assert.equal(c.expectedTip, 'a'.repeat(40)); data.set(c.path, c.content); } },
    put(p, r) { data.set(p, JSON.stringify(r)); }, get(p) { return JSON.parse(data.get(p) || 'null'); } };
}
const store = fixture();
const full = { path: 'Assets/Demo.asset', owner: legacy, status: 'active', updatedAt: at, createdAt: at, escalated: true, handoffTo: old };
const lite = { path: 'src/demo.cs', owner: old, status: 'active', mode: 'lite', regions: [{ s: 4, e: 9 }], baselineSha: 'demo', updatedAt: at, createdAt: at };
const q = { path: 'Assets/Waiting.asset', owner: old, status: 'waiting', updatedAt: at, createdAt: at, waitingOn: foreign };
store.put(eng.locks.lockStorePath(full.path), full);
store.put(eng.locks.regionStorePath(lite.path, old), lite);
store.put(eng.queue.queueStorePath(q.path, old), q);
store.put(eng.locks.lockStorePath('Assets/Foreign.asset'), { ...full, path: 'Assets/Foreign.asset', owner: foreign, handoffTo: old });
for (const owner of [old, legacy, foreign]) store.put(eng.presence.presenceStorePath(owner), { owner, active: true, at, updatedAt: at, verifiedAt: at });
const repaired = core._syncProfile(store, cfg);
check(repaired.migrated === 3, 'proven local aliases migrate full locks, Lite locks and queue entries');
const moved = store.get(eng.locks.lockStorePath(full.path));
check(moved.owner === cfg.owner && moved.handoffTo === cfg.owner && moved.escalated, 'Full Lock and handoff ownership survive migration');
check(moved.updatedAt === at && moved.createdAt === at, 'a profile rename never invents activity or renews a claim age');
check(store.get(eng.locks.regionStorePath(lite.path, old)).status === 'released', 'old Lite key is tombstoned rather than deleted');
check(store.get(eng.locks.regionStorePath(lite.path, cfg.owner)).regions[0].s === 4, 'Lite ranges remain held under the stable key');
const movedQueue = store.get(eng.queue.queueStorePath(q.path, cfg.owner));
check(movedQueue.createdAt === at && movedQueue.waitingOn === foreign, 'queue position and foreign holder are preserved');
check(store.get(eng.locks.lockStorePath('Assets/Foreign.asset')).owner === foreign, 'matching mail prefixes never take a different installation\'s lock');
check(store.get(eng.presence.presenceStorePath(legacy)).active === true && store.get(eng.presence.presenceStorePath(legacy)).at === at, 'profile redirects never deactivate leases or fabricate heartbeats');
const beat = eng.presence.touch(store, cfg, undefined, { aliases: repaired.aliases, verified: true });
store.data.set(beat.path, beat.content);
const members = core._members(store, cfg);
check(members.filter(m => m.self).length === 1 && members.find(m => m.self).ownerName === cfg.displayName, 'local profile has one self row with the selected nickname');
check(members.some(m => m.owner === foreign), 'a different ID with a similar name remains a separate participant');
const peer = core._members(store, { owner: 'Viewer#44444444', installId: '44444444', integrationBranch: 'main' });
check(peer.filter(m => m.aliases.includes(old) || m.aliases.includes(legacy)).length === 1, 'a peer groups verified legacy redirects into one participant');
const oldBeat = store.get(eng.presence.presenceStorePath(legacy));
store.put(eng.presence.presenceStorePath(legacy), { ...oldBeat, at: new Date(Date.now() - 96 * 3600000).toISOString(), verifiedAt: new Date(Date.now() - 96 * 3600000).toISOString() });
const retireOwners = core._retireOwners;
try {
  core._retireOwners = (_store, _cfg, owners) => ({ owners });
  const lease = core._expireAccessLeases(store, { owner: 'Viewer#44444444', installId: '44444444', ttlHours: 72 });
  check(!lease.owners.includes(legacy), 'verified canonical heartbeat prevents a migrated alias from losing a still-held lease');
} finally { core._retireOwners = retireOwners; }
check(eng.presence.touch(store, cfg, undefined, { aliases: repaired.aliases, verified: true }) === null, 'idle polls do not publish the same profile repeatedly');
const changedCfg = { ...cfg, displayName: 'Demo renamed', displayNameUpdatedAt: new Date(Date.now() + 1).toISOString() };
const renamed = eng.presence.touch(store, changedCfg, undefined, { verified: true });
check(renamed && JSON.parse(renamed.content).displayName === 'Demo renamed', 'nickname updates bypass the heartbeat rate limit without changing the ID');
store.data.set(renamed.path, renamed.content);
const oldCfg = eng.presence.touch(store, cfg, 0);
check(JSON.parse(oldCfg.content).displayName === 'Demo renamed', 'an older concurrent worker cannot restore a stale nickname');
const cleared = eng.presence.touch(store, { ...cfg, displayName: '', displayNameUpdatedAt: new Date(Date.now() + 2).toISOString() }, 0);
check(JSON.parse(cleared.content).displayName === 'DemoCurrent', 'explicitly clearing a profile does not resurrect the previous nickname');
const futureRecord = { sha: 'fixture' };
const futureRecords = new Map([['fixture', { updatedAt: at, identityUpdatedAt: new Date(Date.now() + 86400000).toISOString() }]]);
assert.throws(() => eng.gitstore.GitStore.prototype._assertEntryNotFuture.call({ _entryStamp: eng.gitstore.GitStore.prototype._entryStamp }, 'presence/demo.json', futureRecord, futureRecords), /future-dated/);
checks++;
const releases = fixture();
releases.put(eng.locks.regionStorePath(lite.path, old), lite);
releases.put(eng.locks.regionStorePath(lite.path, cfg.owner), { ...lite, owner: cfg.owner, status: 'released' });
core._syncProfile(releases, cfg);
check(releases.get(eng.locks.regionStorePath(lite.path, cfg.owner)).status === 'released' && releases.get(eng.locks.regionStorePath(lite.path, old)).status === 'active', 'ambiguous migration never resurrects a release or drops a held alias');
// First connect runs under an anonymous key before the profile exists. Its record stayed a
// second row with this person's name, still resolving against the default branch.
const placeholder = 'participant#' + 'e'.repeat(32);
for (const published of [false, true]) {
  const team = fixture();
  team.remoteTip = () => 'b'.repeat(40);
  team._lsTree = () => new Map(published ? [[eng.presence.presenceStorePath(placeholder), {}]] : []);
  team.put(eng.presence.presenceStorePath(placeholder), { owner: placeholder, displayName: cfg.displayName, active: true, at, updatedAt: at, integrationBranch: 'main' });
  const fixed = core._syncProfile(team, cfg);
  const beat = eng.presence.touch(team, cfg, undefined, { aliases: fixed.aliases, verified: true });
  team.data.set(beat.path, beat.content);
  const rows = core._members(team, cfg).filter(m => m.ownerName === cfg.displayName);
  check(rows.length === 1 && rows[0].self && (!published || !fixed.aliases.includes(placeholder)),
    published ? 'a published anonymous heartbeat is never claimed and never shown as a second person' : 'this machine\'s unpublished anonymous key folds into its own row');
  if (published) {
    const held = { path: 'Assets/Held.prefab', owner: placeholder, status: 'active', createdAt: at, updatedAt: at };
    team.put(eng.locks.lockStorePath(held.path), { ...full, ...held });
    check(core._members(team, cfg).some(m => m.owner === placeholder), 'a lock under an anonymous key still shows its holder');
  }
}
const swap = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-owner-swap-'));
try {
  fs.mkdirSync(path.join(swap, '.claude-connector'));
  fs.writeFileSync(path.join(swap, '.claude-connector/config.json'), JSON.stringify({ owner: placeholder, installId: '88888888' }));
  core.setConfig(swap, 'owner', 'Demo#99999999');
  check(eng.presence.localIds(eng.config.loadLocalConfig(swap)).has('e'.repeat(32)), 'a replaced ownership key stays a proven local id');
} finally { fs.rmSync(swap, { recursive: true, force: true }); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-profile-'));
try {
  fs.mkdirSync(path.join(tmp, '.claude-connector'));
  fs.writeFileSync(path.join(tmp, '.claude-connector/config.json'), JSON.stringify({ owner: 'Opaque#55555555', installId: '55555555' }));
  const first = eng.config.updateProfile(tmp, { displayName: 'Demo One', installId: '66666666' });
  const next = eng.config.updateProfile(tmp, { displayName: 'Демо Два', installId: '66666666' });
  check(first.owner === next.owner && next.displayName === 'Демо Два', 'offline local nickname changes keep the exact ownership key');
  check(!eng.config.updateProfile(tmp, { displayName: 'bad\nname' }).ok, 'control characters are refused without modifying the identity');
  check(core.setConfig(tmp, 'owner', 'Other#77777777').ok === false, 'legacy callers cannot change an anchored ownership key');
  check(core.setConfig(tmp, 'identityOwner', null).ok === false, 'generic settings cannot erase the stable identity anchor');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
// Seen in the field: a config read that failed mid-swap was taken as "no config", and a
// new owner key was saved over the real one, so one machine became two teammates.
const torn = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-owner-torn-'));
try {
  const file = path.join(torn, '.claude-connector/config.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, '{"owner":"participant#');
  let refused = null;
  try { eng.config.saveConfig(torn, { ...eng.config.loadLocalConfig(torn), owner: 'participant#' + 'b'.repeat(32) }); } catch (error) { refused = error.code; }
  check(refused === 'CONFIG_UNREADABLE' && fs.readFileSync(file, 'utf8') === '{"owner":"participant#', 'an unreadable config is refused, never replaced by a new owner');
  fs.writeFileSync(file, JSON.stringify({ owner: 'participant#' + 'a'.repeat(32), installId: '12121212' }));
  eng.config.saveConfig(torn, { ...eng.config.loadLocalConfig(torn), owner: 'Demo#34343434' });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  check(saved.formerOwners.includes('participant#' + 'a'.repeat(32)) && eng.presence.localIds(eng.config.loadLocalConfig(torn)).has('a'.repeat(32)),
    'any owner change keeps the earlier key linked to this installation');
} finally { fs.rmSync(torn, { recursive: true, force: true }); }
console.log('ALL PASS: participant identity ' + checks + ' checks');
