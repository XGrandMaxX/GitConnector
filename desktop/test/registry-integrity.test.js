'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const native = cp.spawnSync;
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { GitStore } = require(path.join(base, 'gitstore')), locks = require(path.join(base, 'locks'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'registry-integrity-'));
const remote = path.join(temporary, 'server.git'), repo = path.join(temporary, 'author');
const git = (cwd, args, env) => {
  const result = native('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8',
    windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, 'Synthetic Git operation failed: ' + args[0]);
  return result.stdout.trim();
};
let checks = 0, failed = false, stage = 'setup';
const check = (ok, label) => { assert(ok, label); checks++; };
const claim = (file, owner) => ({ path: locks.lockStorePath(file), content: JSON.stringify({ path: file, owner,
  status: 'active', mode: 'file', branch: 'main', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }) });
(async () => {
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  if (process.platform === 'win32') git(remote, ['config', 'core.longpaths', 'true']);
  git(temporary, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.name', 'DemoUser']); git(repo, ['config', 'user.email', 'demo@example.invalid']);
  git(repo, ['commit', '--allow-empty', '-qm', 'Synthetic baseline']); git(repo, ['push', '-q', 'origin', 'main']);
  const cfg = { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main', ttlHours: 72 };
  const store = locks.attachIndex(new GitStore(repo, cfg)); store.ensureBranch({ allowFetch: false });
  const foreign = claim('Assets/Foreign.asset', 'DemoPeer#2');
  store.write([foreign], 'Synthetic old snapshot'); check(store.push(60000).ok, 'old synthetic registry is published');
  const old = store.localTip();
  const owned = [claim('Assets/Owned.asset', 'DemoAuthor#1'),
    { path: 'presence/author.json', content: JSON.stringify({ owner: 'DemoAuthor#1', status: 'active', at: new Date().toISOString() }) },
    { path: 'delivery/author.json', content: JSON.stringify({ owner: 'DemoAuthor#1', path: 'Assets/Published.asset', status: 'active' }) }];
  store.write(owned, 'Synthetic own namespaces'); check(store.push(60000).ok, 'complete namespaces start published');
  const full = store.localTip(), initialEntries = store._lsTree(full);
  const initialForeign = initialEntries.get(foreign.path).sha;
  const cas = store._casLocal.bind(store);
  const stale = native('git', ['update-ref', store.localRef, old, old], { cwd: repo, encoding: 'utf8', windowsHide: true });
  check(stale.status !== 0 && store.localTip() === full, 'the delayed old writer also loses its original ref CAS');
  check(store.push(60000).ok && owned.every(record => initialEntries.has(record.path)), 'failed writes leave every published namespace intact');

  stage = 'concurrent CAS retry';
  const peer = locks.attachIndex(new GitStore(repo, cfg));
  const concurrent = claim('Assets/Concurrent.asset', 'DemoPeer#2');
  let raced = false;
  store._casLocal = (commit, expected) => {
    if (!raced) { raced = true; peer.write([concurrent], 'Synthetic concurrent claim'); }
    return cas(commit, expected);
  };
  try { store.write([{ path: owned[1].path, remove: true }, { path: 'presence/new.json', content: '{"owner":"DemoAuthor#1","status":"active"}' }], 'Synthetic accepted edits'); }
  finally { store._casLocal = cas; }
  check(raced && store._lsTree(store.localTip()).has(concurrent.path), 'a normal lost CAS retries against and preserves the concurrent claim');
  check(store._lsTree(store.localTip()).get(foreign.path).sha === initialForeign, 'accepted edits never change an untouched foreign record');
  check(!store._lsTree(store.localTip()).has(owned[1].path) && store._lsTree(store.localTip()).has('presence/new.json'),
    'requested removals and accepted additions still work after a CAS retry');
  check(store.push(60000).ok, 'the complete verified candidate remains publishable');
  check(git(remote, ['rev-parse', store.remotePushRef]) === store.localTip(), 'native server receipt confirms the complete final snapshot');

  // The registry's objects live apart from the project's, and every Git program still sees them.
  stage = 'separate object folder';
  const complete = () => git(repo, ['fsck', '--full', '--strict']).split('\n').every(line => /^dangling|^$/.test(line));
  const objects = store._objects(), names = () => git(repo, ['ls-tree', '-r', '--name-only', store.localRef]);
  check(objects.separate && git(repo, ['count-objects']).startsWith('2 objects'), 'registry writes add nothing to the project object store');
  check(complete(), 'ordinary Git finds the repository complete');
  // Git never stores a file it can already read. A project file equal to the shared rules
  // therefore lives only in the registry folder, and cleaning that folder must not lose it.
  const rules = '# Synthetic shared rules\n';
  store.write([{ path: 'rules/RULES.md', content: rules }], 'Synthetic rules');
  fs.writeFileSync(path.join(repo, 'RULES.md'), rules);
  git(repo, ['-c', 'core.autocrlf=false', 'add', 'RULES.md']); git(repo, ['commit', '-qm', 'Synthetic project file with the same bytes']);
  store.write([{ path: 'rules/RULES.md', content: rules + 'Changed\n' }], 'Synthetic newer rules'); check(store.push(60000).ok, 'rules are published');
  const before = names(), start = Date.now(), count = () => { const kept = objects._inventory(); return kept.loose.size + kept.packs.size; };
  const first = store.compact({ force: true, now: start });
  check(first && first.removed === 0, 'the first pass only packs: a running reader or writer keeps its files');
  check(store.compact({ force: true, now: start + 60 * 1000 }) === null, 'a second pass waits for whoever was still working');
  check(store.compact({ force: true, now: start + 11 * 60 * 1000 }).removed > 0 && count() === 1, 'the next pass leaves one pack');
  check(names() === before && new GitStore(repo, cfg).listPrefix('locks/').length === store.listPrefix('locks/').length, 'no registry record is lost by cleaning');
  check(git(repo, ['show', 'HEAD:RULES.md']) === rules.trim() && complete(), 'a project file that shared its bytes with the registry survives');

  // The folder is not flushed to disk, so a power cut may leave it damaged.
  stage = 'damaged object folder';
  store.write([claim('Assets/BeforeCrash.asset', 'DemoAuthor#1')], 'Synthetic published claim'); check(store.push(60000).ok, 'published before the crash');
  const projectFiles = git(repo, ['rev-parse', 'HEAD^{tree}']);
  for (const [, file] of objects._inventory().loose) fs.truncateSync(path.join(objects.folder, file), 0);
  const restarted = locks.attachIndex(new GitStore(repo, cfg));
  restarted.fetch(60000); restarted.reconcile();
  check(restarted.lastFetchResult.registryFetched && restarted.listPrefix('locks/').some(name => restarted.read(name).includes('BeforeCrash')),
    'damaged records are downloaded again instead of blocking coordination');
  check(git(repo, ['rev-parse', 'HEAD^{tree}']) === projectFiles && complete(), 'project history is untouched by the repair');
  console.log('ALL PASS: registry integrity ' + checks + ' checks');
})().catch(error => {
  failed = true; process.exitCode = 1;
  console.error('Registry integrity failure at ' + stage + ': ' + (error.code || error.name));
  fs.writeFileSync(path.join(temporary, 'diagnostic.json'), JSON.stringify({ stage, name: error.name, message: error.message }));
}).finally(() => {
  if (!failed) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  else console.log('Synthetic registry integrity fixture retained for diagnostics.');
});
