'use strict';

const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), cp = require('child_process');
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const { publishClaims, POST_BUDGET_MS, POST_GIT_DEADLINE_MS } = require(path.join(engine, 'hook-posttooluse'));
// Match the real hook host (hooks.json and agent-setup), including Node startup.
// The hook's shared recovery budget remains independently asserted below.
const HOOK_HOST_TIMEOUT_MS = require('../../hooks/hooks.json').hooks.PostToolUse[0].hooks[0].timeout * 1000;
// Protocol integration needs time for real Git on a busy host. The deterministic
// fixtures above/below separately assert the network cap and shared recovery limit.
const INTEGRATION_TIMEOUT_MS = 60000;
if (process.argv.includes('--post-child') || process.argv.includes('--pending-child')) {
  const { GitStore } = require(path.join(engine, 'gitstore'));
  const push = GitStore.prototype.push; let first = true;
  GitStore.prototype.push = function (...args) {
    if (process.argv.includes('--pending-child')) return { ok: false, reason: 'timeout' };
    const result = push.apply(this, args);
    if (first && result.ok) { first = false; return { ok: false, reason: 'timeout' }; }
    return result;
  };
  require(path.join(engine, 'hook-posttooluse')).main();
}
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
function fixture(respond, start = 0) {
  let clock = start, offline = false;
  const calls = [], cfg = { owner: 'DemoUser#1', hookNetTimeoutMs: 4000 };
  const store = { hasRemote: () => true, read: () => JSON.stringify({ owner: cfg.owner, status: 'active' }),
    push(ms, attempts, options) { calls.push({ ms, attempts, options }); return respond(calls.length, ms, n => { clock += n; }); } };
  return { calls, store, offline: () => { offline = true; },
    run: () => publishClaims({ cfg, store }, ['locks/demo.json'], {
      deadline: POST_BUDGET_MS, now: () => clock, isOffline: () => offline,
    }) };
}
let f = fixture((n, ms, advance) => { advance(5000); return { ok: ms >= 5000, reason: 'timeout' }; });
const util = require(path.join(engine, 'util')), withDeadline = util.withGitDeadline;
let firstResult, sharedBudget;
try {
  util.withGitDeadline = (ms, callback) => { sharedBudget = ms; return withDeadline(ms, callback); };
  firstResult = f.run();
} finally { util.withGitDeadline = withDeadline; }
check(firstResult.ok && f.calls.length === 1 && f.calls[0].ms === 12000 && sharedBudget === POST_BUDGET_MS,
  'publication allows a 12s push and the full shared recovery budget');
f = fixture((n, ms, advance) => { advance(n === 1 ? ms : 1000); return n === 1 ? { ok: false, reason: 'timeout' } : { ok: true }; });
check(f.run().ok && f.calls.length === 2 && f.calls[1].ms === POST_BUDGET_MS - 12000, 'transient timeout recovers inside the original shared budget');
check(f.calls.every(c => c.attempts === 2 && c.options.hasRemote && c.options.claimGuards[0].owner === 'DemoUser#1'), 'both attempts retain lease recovery and ownership guards');
f = fixture((n, ms, advance) => { advance(ms); return { ok: false, reason: 'timeout' }; });
check(!f.run().ok && f.calls.length === 2, 'persistent failure stays unconfirmed with bounded retries');
f = fixture(() => ({ ok: true }), POST_BUDGET_MS - 600);
check(!f.run().ok && !f.calls.length, 'spent local budget cannot launch a network operation');
for (const failure of [
  { reason: 'claim-conflict' }, { reason: 'verification' },
  { reason: 'rejected', detail: 'HTTP Basic: Access denied; connection closed' },
  { reason: 'rejected', detail: '403 Forbidden: connection reset' },
  { reason: 'rejected', detail: 'protected branch: remote end hung up' },
]) {
  f = fixture(() => ({ ok: false, ...failure }));
  check(!f.run().ok && f.calls.length === 1, 'no retry for ownership, invalid state, credentials or policy: ' + failure.reason);
}
f = fixture(n => n === 1 ? { ok: false, reason: 'rejected', detail: 'Connection reset by peer' } : { ok: true });
check(f.run().ok && f.calls.length === 2, 'connection reset is automatically retried');
f = fixture(n => n === 1 ? { ok: false, reason: 'failed', detail: 'Connection reset by peer' } : { ok: true });
check(f.run().ok && f.calls.length === 2, 'classified transport failure retains the bounded automatic recovery');
f = fixture(() => { throw Object.assign(new Error('fixture'), { code: 'GIT_PROCESS_TIMEOUT', command: 'push' }); });
check(!f.run().ok && f.calls.length === 2, 'thrown network deadline is bounded and never reported successful');
f = fixture(n => { if(n===1) throw Object.assign(new Error('fixture'), { code: 'GIT_PROCESS_TIMEOUT', command: 'cat-file' }); return {ok:true}; });
check(f.run().ok && f.calls.length === 2, 'one timed-out local readback recovers through the same guarded publisher');
f = fixture(() => { throw Object.assign(new Error('fixture'), { code: 'GIT_PROCESS_TIMEOUT', command: 'cat-file' }); });
check(f.run().reason === 'local-timeout' && f.calls.length === 2, 'persistent local failures remain unconfirmed with exactly one retry');
check(POST_BUDGET_MS < POST_GIT_DEADLINE_MS && POST_GIT_DEADLINE_MS < HOOK_HOST_TIMEOUT_MS &&
 require('../src/main/agent-setup').expectedHooks().PostToolUse[0].hooks[0].timeout*1000 === HOOK_HOST_TIMEOUT_MS,
 'desktop and plugin hosts allow a complete publication verdict before their timeout');
f = fixture(() => { throw new Error('invalid registry'); });
check(!f.run().ok && f.calls.length === 1, 'unexpected local failure is not retried as a network timeout');
f = fixture(() => { f.offline(); return { ok: false, reason: 'timeout' }; });
check(f.run().reason === 'offline' && f.calls.length === 1, 'Offline stops recovery before another network call');
f = fixture(() => { throw new Error('unexpected network'); }); f.store.hasRemote = () => false;
check(f.run().ok && !f.calls.length, 'local-only repository needs no publication');

// Real local Git server + independent reader: an ambiguous acknowledgement does
// not lose claims and the retry must confirm the server state, not replay an edit.
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache')); fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'publication-recovery-'));
const git = (cwd, args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true,
  timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
try {
  const remote = path.join(temporary, 'server.git'), author = path.join(temporary, 'author'), peer = path.join(temporary, 'peer');
  git(temporary, ['init', '--bare', '-q', '-b', 'main', remote]);
  git(temporary, ['clone', '-q', remote, author]);
  git(author, ['config', 'user.name', 'DemoUser']); git(author, ['config', 'user.email', 'demo@example.invalid']);
  git(author, ['commit', '--allow-empty', '-qm', 'Demo baseline']); git(author, ['push', '-q', 'origin', 'main']);
  git(temporary, ['clone', '-q', remote, peer]);
  const cfg = { owner: 'DemoUser#1', remote: 'origin', syncBranch: 'claude-connector', integrationBranch: 'main' };
  const { GitStore } = require(path.join(engine, 'gitstore'));
  require(path.join(engine, 'connector')).initRepo(author, { owner: cfg.owner });
  git(author, ['add', '.gitignore']); git(author, ['commit', '-qm', 'Demo local coordination setup']);
  const locks = require(path.join(engine, 'locks'));
  // Match H.activeContext: every production write maintains the derived index.
  // Repair of stale legacy tables is exercised separately by registry tests.
  const store = locks.attachIndex(new GitStore(author, cfg)); store.ensureBranch();
  const rel = 'locks/demo.json', content = JSON.stringify({ path: 'Assets/Demo.asset', owner: cfg.owner,
    status: 'active', mode: 'file', updatedAt: new Date().toISOString() });
  store.write([{ path: rel, content }], 'Demo claim');
  const originalPush = store.push.bind(store); let attempts = 0;
  store.push = (...args) => {
    attempts++;
    const result = originalPush(...args);
    check(result.ok, 'real registry publication completes');
    return attempts === 1 ? { ok: false, reason: 'timeout' } : result;
  };
  const result = publishClaims({ cfg, store }, [rel], { deadline: performance.now() + INTEGRATION_TIMEOUT_MS });
  // A push that landed but timed out is confirmed by one remote read, not by pushing again.
  check(result.ok && attempts === 1 && result.confirmedAfterTimeout, 'ambiguous successful upload is confirmed without losing the local claim');
  check(store.remoteTip() === store.localTip(), 'confirmation advances the remote-tracking registry ref');
  const reader = locks.attachIndex(new GitStore(peer, cfg)); reader.fetch(6000, { registryOnly: true }); reader.reconcile();
  check(reader.read(rel) === content, 'independent peer receives the exact claim');
  check(store.read(rel) === content, 'recovery never rewrites the local claim');
  check(git(author, ['status', '--porcelain']) === '', 'publication does not edit working files or the index');
  fs.mkdirSync(path.join(author, 'Assets')); fs.writeFileSync(path.join(author, 'Assets/Hook.asset'), 'Demo content\n');
  const edited = git(author, ['status', '--porcelain']);
  const child = cp.spawnSync(process.execPath, [__filename, '--post-child'], { cwd: author, encoding: 'utf8',
    env: { ...process.env, GC_TEST_COORDINATION_ENGINE: engine }, windowsHide: true, timeout: HOOK_HOST_TIMEOUT_MS, maxBuffer: 16000,
    input: JSON.stringify({ cwd: author, tool_name: 'Write', tool_input: { file_path: path.join(author, 'Assets/Hook.asset') }, tool_response: { success: true } }) });
  let postContext = '';
  try { postContext = JSON.parse(child.stdout || '{}').hookSpecificOutput?.additionalContext || ''; } catch { postContext = 'invalid-output'; }
  const automaticPending = /could not confirm publication/.test(postContext) && /Automatic retries continue/.test(postContext) && /Do not ask the user to click/.test(postContext) && !/Open GitConnector and restore/.test(postContext);
  check(child.status === 0 && (!child.stdout.trim() || automaticPending), 'real PostToolUse confirms publication or reports bounded automatic recovery (exit='+child.status+', error='+(child.error?.code||'none')+', pending='+automaticPending+')');
  // A bounded hook can honestly remain pending under load. Exercise the same
  // guarded publisher used on a later automatic retry, then verify the actual
  // server through an independent client; never turn pending into fake success.
  const hookPath = locks.lockStorePath('Assets/Hook.asset');
  const recoveryStore = locks.attachIndex(new GitStore(author, cfg));
  const recovered = publishClaims({ cfg, store: recoveryStore }, [hookPath], { deadline: performance.now() + INTEGRATION_TIMEOUT_MS });
  check(recovered.ok && JSON.parse(recoveryStore.read(hookPath)).owner === cfg.owner, 'automatic retry confirms the saved claim with ownership guards');
  reader.fetch(6000, { registryOnly: true }); reader.reconcile();
  check(JSON.parse(reader.read(locks.lockStorePath('Assets/Hook.asset'))).owner === cfg.owner, 'real PostToolUse publication reaches the independent peer');
  check(git(author, ['status', '--porcelain']) === edited, 'automatic hook recovery leaves the saved edit untouched');
  fs.writeFileSync(path.join(author, 'Assets/Pending.asset'), 'Demo pending content\n');
  const pending = cp.spawnSync(process.execPath, [__filename, '--pending-child'], { cwd: author, encoding: 'utf8',
    env: { ...process.env, GC_TEST_COORDINATION_ENGINE: engine }, windowsHide: true, timeout: HOOK_HOST_TIMEOUT_MS, maxBuffer: 16000,
    input: JSON.stringify({ cwd: author, tool_name: 'Write', tool_input: { file_path: path.join(author, 'Assets/Pending.asset') }, tool_response: { success: true } }) });
  const context = JSON.parse(pending.stdout || '{}').hookSpecificOutput?.additionalContext || '';
  check(pending.status === 0 && /could not confirm publication/.test(context) && /Automatic retries continue/.test(context),
    'persistent failure remains an explicit pending warning with automatic recovery');
  check(!/Open GitConnector and restore/.test(context) && /Do not ask the user to click/.test(context),
    'one bounded timeout no longer asks the user to repair coordination manually');
  reader.fetch(6000, { registryOnly: true }); reader.reconcile();
  check(!reader.read(locks.lockStorePath('Assets/Pending.asset')), 'failed publication is never advertised as a server-confirmed claim');
  store.push = originalPush;
  const incumbent = JSON.stringify({ ...JSON.parse(content), owner: 'DemoPeer#2' });
  reader.write([{ path: rel, content: incumbent }], 'Demo competing claim');
  // Seed an acknowledged competitor before testing recovery. This is native
  // integration setup, not the bounded hook publication exercised above.
  const competing = reader.push(INTEGRATION_TIMEOUT_MS);
  const peerOnServer = JSON.parse(git(remote, ['show', 'refs/heads/claude-connector:' + rel])).owner === 'DemoPeer#2';
  const competingReason = String(competing.reason || (competing.ok ? 'accepted' : 'unconfirmed')).replace(/[^a-z-]/g, '');
  check(competing.ok && peerOnServer,
    'server confirms the peer competing claim before lease recovery (result=' + competingReason + ', serverPeer=' + peerOnServer + ')');
  store.write([{ path: rel, content: JSON.stringify({ ...JSON.parse(content), updatedAt: new Date().toISOString() }) }], 'Demo pending claim');
  const lost = publishClaims({ cfg, store }, [rel], { deadline: performance.now() + INTEGRATION_TIMEOUT_MS });
  check(!lost.ok && lost.reason === 'claim-conflict', 'lease recovery reports a real competing owner instead of claiming successful protection');
  check(JSON.parse(store.read(rel)).owner === 'DemoPeer#2', 'recovery preserves the remote incumbent');
} finally {
  if (path.dirname(temporary) !== cache || fs.lstatSync(temporary).isSymbolicLink()) throw new Error('Unsafe fixture cleanup');
  try { fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
  catch { console.log('Task-owned publication fixture retained for workspace maintenance.'); }
}
console.log('ALL PASS: hook publication recovery ' + checks + ' checks');
