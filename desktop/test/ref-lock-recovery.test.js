'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const recovery = require(path.join(engine, 'ref-lock-recovery')), util = require(path.join(engine, 'util'));
const { GitStore } = require(path.join(engine, 'gitstore'));
let checks = 0;
function check(value, message) { assert(value, message); checks++; }
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const root = fs.mkdtempSync(path.join(cache, 'ref-recovery-'));
const ref = 'refs/remotes/origin/claude-connector', oid = 'a'.repeat(40) + '\n';
const common = path.join(root, '.git'), file = path.join(common, ...ref.split('/')) + '.lock';
const active = recovery.recoverRegistryRefLock;
function git(cwd, args) {
  const r = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(r.status, 0, 'fixture Git operation succeeds'); return r.stdout.trim();
}
function prepare(contents = oid, old = true) {
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents);
  if (old) { const date = new Date(Date.now() - 120000); fs.utimesSync(file, date, date); }
}
function options(extra = {}) {
  return { runGit: () => ({ ok: true, stdout: common }), processProbe: () => ({ ok: true, active: false }),
    wait: () => {}, quarantine: value => { fs.renameSync(value.source, value.backup); return { ok: true }; }, ...extra };
}
function recover(extra) { return active(root, ref, options(extra)); }
try {
  git(root, ['init', '-q', '-b', 'main']);
  for (const bad of ['index', 'refs/heads/main', 'refs/remotes/origin/../main', 'refs/remotes/origin/.hidden',
    'refs/remotes/origin/main.lock', 'refs/remotes/origin/main\n', 'refs/remotes/origin/main:other']) {
    check(active(root, bad, options()).reason === 'unsafe-ref', 'only explicit safe remote refs may be recovered');
  }
  prepare(oid, false);
  check(recover().reason === 'fresh' && fs.existsSync(file), 'fresh locks remain untouched');
  prepare();
  check(recover({ processProbe: () => ({ ok: true, active: true }) }).reason === 'in-use', 'potential Git owner prevents recovery');
  check(recover({ processProbe: () => null }).reason === 'inspection-unavailable', 'unknown process ownership prevents recovery');
  check(util.withGitDeadline(500, () => recover()).reason === 'time-budget', 'recovery respects the original hook deadline');
  check(fs.readFileSync(file, 'utf8') === oid, 'refusals preserve the canonical lock');
  prepare('not a Git object'); check(recover().reason === 'unsafe-file', 'invalid lock bytes are never discarded');
  prepare('b'.repeat(129)); check(recover().reason === 'unsafe-file', 'oversized locks are not read as metadata');
  prepare();
  check(recover({ wait: () => fs.writeFileSync(file, 'b'.repeat(40) + '\n') }).reason === 'changed', 'a parallel write cancels recovery');
  prepare();
  check(recover({ quarantine: () => ({ ok: false, reason: 'busy-or-changed' }) }).reason === 'busy-or-changed', 'failed exclusive access preserves the lock');
  const linked = file + '.other'; fs.linkSync(file, linked);
  check(recover().reason === 'unsafe-file', 'hard-linked metadata is refused'); fs.unlinkSync(linked);
  const result = recover();
  check(result.ok && !fs.existsSync(file) && fs.readFileSync(result.backup, 'utf8') === oid, 'orphan bytes are quarantined reversibly');
  check(!result.backup.startsWith(path.join(common, 'refs') + path.sep), 'quarantine cannot become a fake Git ref');
  const elsewhere = path.join(root, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.renameSync(path.dirname(file), path.join(root, 'saved-origin'));
  fs.symlinkSync(elsewhere, path.dirname(file), process.platform === 'win32' ? 'junction' : 'dir');
  check(recover().reason === 'unsafe-path', 'redirected ref parents are refused');
  fs.unlinkSync(path.dirname(file)); fs.renameSync(path.join(root, 'saved-origin'), path.dirname(file));

  // Fetch failure classification and server proof must be independent of the repair.
  const store = new GitStore(root, { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
  const locked = { ok: false, stderr: "error: cannot lock ref '" + ref + "': Unable to create 'registry.lock': File exists." };
  let nativeCalls = 0, repairs = 0;
  store._runRemoteProbe = names => ({ ok: true, stderr: '', stdout: names.map(name => 'c'.repeat(40) + '\t' + name).join('\n') });
  recovery.recoverRegistryRefLock = () => { repairs++; return { ok: true }; };
  store._runFetch = () => { nativeCalls++; return nativeCalls === 1 ? locked : { ok: false, stderr: 'connection reset' }; };
  check(!store.fetch(2000, { hasRemote: true, registryOnly: true }) && !store.lastFetchResult.registryFetched,
    'repair without a successful fresh fetch never grants verification');
  check(nativeCalls === 2 && repairs === 1, 'repair is bounded to one attempt and one fresh retry');
  nativeCalls = repairs = 0;
  recovery.recoverRegistryRefLock = () => { repairs++; return { ok: false }; };
  store._runFetch = () => { nativeCalls++; return locked; };
  check(!store.fetch(2000, { hasRemote: true, registryOnly: true }) && store.lastFetchResult.reason === 'local-ref-lock',
    'persistent local ref locks are diagnosed separately from authentication');
  check(nativeCalls === 1 && repairs === 1, 'unsafe locks do not trigger repeated failed network fetches');
  nativeCalls = repairs = 0;
  store._runFetch = () => { nativeCalls++; return { ok: false, stderr: "cannot lock ref 'refs/remotes/origin/main': File exists." }; };
  store.fetch(2000, { hasRemote: true, registryOnly: true });
  check(repairs === 0, 'integration and unrelated ref errors cannot trigger registry recovery');
  nativeCalls = repairs = 0;
  store._runFetch = () => { nativeCalls++; return nativeCalls === 1 ? { ok: false, stderr: "cannot lock ref '" + ref + "': is at a but expected b" } : { ok: true }; };
  check(store.fetch(2000, { hasRemote: true, registryOnly: true }) && repairs === 0 && nativeCalls === 2,
    'OID races retain the ordinary retry without touching files');
  nativeCalls = repairs = 0;
  store._runFetch = () => ({ ok: true });
  check(store.fetch(2000, { hasRemote: true, registryOnly: true }) && repairs === 0, 'healthy fetches have no recovery overhead');
  recovery.recoverRegistryRefLock = active;

  // The local registry ref of a repository without a remote: an orphaned lock is
  // repaired from the write path, and an unrepairable one fails fast without
  // re-hashing and re-committing on every background pass.
  check(recovery.safeRef('refs/claude-connector/registry') && !recovery.safeRef('refs/claude-connector/other'),
    'only the exact local registry ref joins the remote-tracking refs');
  const localRoot = path.join(root, 'local-only'); fs.mkdirSync(localRoot); git(localRoot, ['init', '-q', '-b', 'main']);
  const local = new GitStore(localRoot, { remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' });
  local.ensureBranch({ allowFetch: false });
  local.write([{ path: 'locks/a.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture');
  const localLock = path.join(localRoot, '.git', ...local.localRef.split('/')) + '.lock';
  const age = date => { const d = new Date(Date.now() - date); fs.utimesSync(localLock, d, d); };
  let attempts = 0, written = 0;
  const realHash = local._commitTree; local._commitTree = (...args) => { written++; return realHash.apply(local, args); };
  recovery.recoverRegistryRefLock = (repo, target) => { attempts++; return { ok: false, reason: 'in-use', target }; };
  fs.writeFileSync(localLock, ''); age(120000);
  let code = null;
  try { local.write([{ path: 'locks/b.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture'); } catch (e) { code = e.code; }
  check(code === 'REGISTRY_REF_LOCKED' && attempts === 1 && written === 0, 'an old unrepairable lock fails before any commit work');
  code = null;
  try { local.write([{ path: 'locks/b.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture'); } catch (e) { code = e.code; }
  check(code === 'REGISTRY_REF_LOCKED' && attempts === 1, 'repair attempts are throttled between background passes');
  fs.unlinkSync(localLock);
  local.write([{ path: 'locks/b.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture');
  check(local.read('locks/b.json') !== null, 'writes resume as soon as the lock is gone');
  let target = null;
  recovery.recoverRegistryRefLock = (repo, wanted) => { target = wanted; fs.unlinkSync(localLock); return { ok: true }; };
  fs.writeFileSync(localLock, ''); age(120000);
  local.write([{ path: 'locks/c.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture');
  check(target === local.localRef && local.read('locks/c.json') !== null, 'a repaired orphan lets the same write land');
  recovery.recoverRegistryRefLock = () => { attempts++; return { ok: false }; };
  attempts = 0; fs.writeFileSync(localLock, ''); age(1000);
  code = null;
  try { local.write([{ path: 'locks/d.json', content: '{"owner":"DemoUser#1"}' }], 'connector: fixture'); } catch (e) { code = e.code; }
  check(attempts === 0 && code !== 'REGISTRY_REF_LOCKED', 'a young lock of a concurrent writer is never repaired or fast-failed');
  fs.unlinkSync(localLock);
  recovery.recoverRegistryRefLock = active;
  local._commitTree = realHash;

  // Native Windows process/exclusive-handle probes and actual Git fetch/reconcile.
  // Other platforms retain the safe refusal while running the deterministic cases.
  if (process.platform === 'win32') {
    const remote = path.join(root, 'remote.git'), writer = path.join(root, 'writer'), reader = path.join(root, 'reader');
    fs.mkdirSync(remote); fs.mkdirSync(writer); fs.mkdirSync(reader);
    git(remote, ['init', '--bare', '-q']); git(writer, ['init', '-q', '-b', 'main']); git(reader, ['init', '-q', '-b', 'main']);
    for (const cwd of [writer, reader]) git(cwd, ['remote', 'add', 'origin', remote]);
    const cfg = { remote: 'origin', syncBranch: 'claude-connector' }, w = new GitStore(writer, cfg), r = new GitStore(reader, cfg);
    w.ensureBranch({ allowFetch: false });
    w.write([{ path: 'locks/demo.json', content: JSON.stringify({ path: 'Shared.cs', owner: 'DemoPeer#1', status: 'active' }) }], 'connector: fixture');
    git(writer, ['push', '-q', 'origin', '+' + w.localRef + ':refs/heads/claude-connector']);
    check(r.fetch(5000, { registryOnly: true, hasRemote: true }), 'reader receives the initial server registry'); r.reconcile();
    w.write([{ path: 'locks/demo.json', content: JSON.stringify({ path: 'Shared.cs', owner: 'DemoPeer#2', status: 'active' }) }], 'connector: fixture');
    git(writer, ['push', '-q', 'origin', '+' + w.localRef + ':refs/heads/claude-connector']);
    const nativeLock = path.join(reader, '.git', ref + '.lock'); fs.writeFileSync(nativeLock, oid);
    // Recovery refuses while any Git process older than the lock runs, so a long Git job of
    // another program on this PC must not decide the result: the orphan predates them all.
    const probe = cp.spawnSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "Get-Process -Name git -ErrorAction SilentlyContinue | ForEach-Object { try { ([DateTimeOffset]$_.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } catch {} }; exit 0"],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 });
    const started = String(probe.stdout || '').split(/\s+/).map(Number).filter(value => value > 0);
    const old = new Date(Math.min(Date.now() - 120000, ...started.map(value => value - 60000))); fs.utimesSync(nativeLock, old, old);
    let nativeResult;
    recovery.recoverRegistryRefLock = (...args) => (nativeResult = active(...args));
    const fetched = util.withGitDeadline(20000, () => r.fetch(5000, { registryOnly: true, hasRemote: true }));
    if (!fetched) console.log('Native recovery diagnosis: ' + (nativeResult?.reason || r.lastFetchResult.reason));
    check(fetched && r.lastFetchResult.registryFetched,
      'actual Windows fetch automatically recovers an old orphan and obtains new server proof');
    r.reconcile();
    check(JSON.parse(r.read('locks/demo.json')).owner === 'DemoPeer#2', 'fresh server foreign ownership survives recovery');
    const quarantine = path.join(reader, '.git', 'gitconnector-ref-lock-recovery');
    check(fs.readdirSync(quarantine).length === 1 && fs.readFileSync(path.join(quarantine, fs.readdirSync(quarantine)[0]), 'utf8') === oid,
      'native recovery preserves the exact stale bytes outside the refs namespace');
    check(!fs.existsSync(nativeLock), 'Git completes its own canonical ref update after recovery');
    // A reader allowing normal reads but refusing delete/rename models a live
    // Windows owner. The native exclusive probe must leave its bytes in place.
    fs.writeFileSync(nativeLock, oid); fs.utimesSync(nativeLock, old, old);
    const holder = cp.spawn(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command',
        '$f=[Console]::In.ReadLine(); $s=[IO.File]::Open($f,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); try {[IO.File]::WriteAllText($f+".ready","ok"); [Console]::In.ReadLine() | Out-Null} finally {$s.Dispose(); [IO.File]::WriteAllText($f+".closed","ok")}'],
      { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    holder.stdin.on('error', () => {});
    const waitFor = (target, milliseconds) => {
      const until = Date.now() + milliseconds;
      while (!fs.existsSync(target) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      return fs.existsSync(target);
    };
    try {
      holder.stdin.write(nativeLock + '\n');
      check(waitFor(nativeLock + '.ready', 8000), 'native exclusive-owner fixture starts');
      const held = active(reader, ref);
      check(!held.ok && fs.readFileSync(nativeLock, 'utf8') === oid, 'native Windows sharing restrictions prevent quarantine of an in-use lock');
    } finally {
      holder.stdin.end('\n');
      if (!waitFor(nativeLock + '.closed', 4000)) holder.kill();
    }
  } else {
    check(active(root, ref).reason === 'unsupported', 'unsupported native process inspection never deletes a lock');
  }
} finally {
  recovery.recoverRegistryRefLock = active;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
console.log('ALL PASS: reference lock recovery ' + checks + ' checks');
