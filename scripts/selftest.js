#!/usr/bin/env node
'use strict';

/**
 * End-to-end self test for git-connector.
 * Spins up a bare "remote" and two clones (machine A / machine B) on DIFFERENT
 * branches, then exercises: cross-machine BUSY detection, auto-release on revert,
 * auto-release on merge, union merge of concurrent claims, TTL/stale, and rules sync.
 *
 * Run: node scripts/selftest.js
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONNECTOR = path.join(__dirname, 'connector.js');
const { GitStore } = require('./gitstore');
const { loadConfig } = require('./config');
const locks = require('./locks');

let PASS = 0;
let FAIL = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    PASS++;
    console.log(`  ✓ ${name}`);
  } else {
    FAIL++;
    failures.push(name + (detail ? ` - ${detail}` : ''));
    console.log(`  ✗ ${name}${detail ? '  (' + detail + ')' : ''}`);
  }
}

function git(cwd, args, opts = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(' ')} @ ${cwd} failed: ${r.stderr || r.stdout}`);
  }
  return (r.stdout || '').trim();
}

function connector(cwd, args, opts = {}) {
  const r = spawnSync('node', [CONNECTOR, ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`connector ${args.join(' ')} @ ${cwd} failed (${r.status}): ${r.stderr || r.stdout}`);
  }
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function checkJson(cwd, paths) {
  const { out } = connector(cwd, ['check', ...paths, '--json']);
  return JSON.parse(out);
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function setupClone(remote, dir, email, branch) {
  git(path.dirname(dir), ['clone', '--quiet', remote, dir]);
  git(dir, ['config', 'user.email', email]);
  git(dir, ['config', 'user.name', email.split('@')[0]]);
  git(dir, ['checkout', '-q', '-b', branch]);
  return dir;
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-selftest-'));
  console.log('workdir:', tmp);
  const remote = path.join(tmp, 'remote.git');
  git(tmp, ['init', '--quiet', '--bare', '-b', 'main', remote]);

  // Seed main with a couple of files.
  const seed = path.join(tmp, 'seed');
  git(tmp, ['clone', '--quiet', remote, seed]);
  git(seed, ['config', 'user.email', 'seed@t']);
  git(seed, ['config', 'user.name', 'seed']);
  write(path.join(seed, 'src', 'app.js'), 'export const app = 1;\n');
  write(path.join(seed, 'src', 'util.js'), 'export const util = 1;\n');
  write(path.join(seed, 'README.md'), '# demo\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-q', '-m', 'seed']);
  git(seed, ['push', '-q', 'origin', 'main']);

  const A = setupClone(remote, path.join(tmp, 'machineA'), 'alice@a', 'feature-a');
  const B = setupClone(remote, path.join(tmp, 'machineB'), 'bob@b', 'feature-b');

  // ---- Init on both machines --------------------------------------------
  console.log('\n[T1] init + cross-machine BUSY detection');
  connector(A, ['init']);
  connector(B, ['init']);
  const ownerA = connector(A, ['whoami']).out.trim();
  const ownerB = connector(B, ['whoami']).out.trim();
  check('distinct owners', ownerA !== ownerB, `${ownerA} vs ${ownerB}`);
  check('owner id carries collision-resistant install id', /#[0-9a-f]{6,}$/.test(ownerA), ownerA);

  // A claims src/app.js and syncs.
  connector(A, ['claim', 'src/app.js', '--note', 'refactor']);
  connector(A, ['sync']);

  // B syncs and checks -> should be BUSY by A.
  connector(B, ['sync']);
  let jb = checkJson(B, ['src/app.js', 'src/util.js']);
  const appOnB = jb.files.find((f) => f.path === 'src/app.js');
  const utilOnB = jb.files.find((f) => f.path === 'src/util.js');
  check('B sees src/app.js BUSY', appOnB.state === 'busy', appOnB.state);
  check('busy owner is A', appOnB.owner === ownerA, appOnB.owner);
  check('B sees src/util.js free', utilOnB.state === 'free', utilOnB.state);

  // A sees it as self.
  const ja = checkJson(A, ['src/app.js']);
  check('A sees src/app.js as self', ja.files[0].state === 'self', ja.files[0].state);

  // Policy recommendation present for busy file (default defer).
  check('defer recommendation', /DEFER/.test(appOnB.recommendation), appOnB.recommendation);

  // ---- Auto-release on revert -------------------------------------------
  console.log('\n[T2] auto-release when changes are reverted');
  // A edits app.js (diverges), then reverts it back to the original content.
  write(path.join(A, 'src', 'app.js'), 'export const app = 1; // wip\n');
  connector(A, ['sync']); // still locked (diverges)
  let stillBusy = checkJson(B, ['src/app.js']);
  connector(B, ['sync']);
  stillBusy = checkJson(B, ['src/app.js']);
  check('still BUSY while diverging', stillBusy.files[0].state === 'busy', stillBusy.files[0].state);

  // revert to original
  write(path.join(A, 'src', 'app.js'), 'export const app = 1;\n');
  const syncOut = connector(A, ['sync']).out;
  check('A sync reports freed on revert', /freed: .*src\/app\.js/.test(syncOut), syncOut.replace(/\n/g, ' '));
  connector(B, ['sync']);
  const afterRevert = checkJson(B, ['src/app.js']);
  check('B sees src/app.js FREE after revert', afterRevert.files[0].state === 'free', afterRevert.files[0].state);

  // ---- Auto-release on merge --------------------------------------------
  console.log('\n[T3] auto-release when the change is merged to the integration branch');
  connector(A, ['claim', 'src/util.js', '--note', 'feature']);
  write(path.join(A, 'src', 'util.js'), 'export const util = 2;\n');
  git(A, ['add', 'src/util.js']);
  git(A, ['commit', '-q', '-m', 'update util']);
  connector(A, ['sync']);
  let mb = checkJson(B, ['src/util.js']);
  connector(B, ['sync']);
  mb = checkJson(B, ['src/util.js']);
  check('util BUSY before merge', mb.files[0].state === 'busy', mb.files[0].state);

  // Merge feature-a -> main and push (simulating a PR merge).
  git(A, ['checkout', '-q', 'main']);
  git(A, ['merge', '-q', 'feature-a']);
  git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['checkout', '-q', 'feature-a']);
  const mergeSync = connector(A, ['sync']).out;
  check('A sync frees util after merge', /freed: .*src\/util\.js/.test(mergeSync), mergeSync.replace(/\n/g, ' '));
  connector(B, ['sync']);
  const afterMerge = checkJson(B, ['src/util.js']);
  check('B sees util FREE after merge', afterMerge.files[0].state === 'free', afterMerge.files[0].state);

  // ---- Union merge of concurrent claims ---------------------------------
  console.log('\n[T4] union merge: concurrent claims from both machines survive');
  const cfgA = loadConfig(A);
  const cfgB = loadConfig(B);
  const storeA = new GitStore(A, cfgA);
  const storeB = new GitStore(B, cfgB);
  storeA.ensureBranch();
  storeB.ensureBranch();
  // Bring both in sync first.
  storeA.fetch(); storeA.reconcile();
  storeB.fetch(); storeB.reconcile();

  // A writes a claim for README.md locally and pushes (no B fetch in between).
  const recA = locks.makeClaimRecord(A, cfgA, 'README.md', { note: 'A concurrent' });
  storeA.write([{ path: locks.lockStorePath('README.md'), content: JSON.stringify(recA, null, 2) + '\n' }], 'A claim');
  const pushA = storeA.push();
  check('A concurrent push ok', pushA.ok, JSON.stringify(pushA));

  // B (stale on purpose - did NOT fetch A's push) writes a DIFFERENT claim and pushes.
  const recB = locks.makeClaimRecord(B, cfgB, 'src/app.js', { note: 'B concurrent' });
  storeB.write([{ path: locks.lockStorePath('src/app.js'), content: JSON.stringify(recB, null, 2) + '\n' }], 'B claim');
  const pushB = storeB.push(); // must reconcile (union) then succeed
  check('B concurrent push ok after union', pushB.ok, JSON.stringify(pushB));

  // Now both machines fetch/reconcile and must see BOTH claims.
  storeA.fetch(); storeA.reconcile();
  const readmeState = locks.classify(storeA, cfgA, 'README.md').state; // self for A
  const appState = locks.classify(storeA, cfgA, 'src/app.js').state; // busy (B)
  check('A still has README claim after union', readmeState === 'self', readmeState);
  check('A sees B src/app.js claim after union', appState === 'busy', appState);
  check('no claims lost in union merge', readmeState === 'self' && appState === 'busy');

  // ---- TTL / stale -------------------------------------------------------
  console.log('\n[T5] stale locks (TTL expiry) are treated as free-with-note');
  connector(B, ['config', 'set', 'ttlHours', '0']);
  connector(B, ['sync']);
  const staleView = checkJson(B, ['README.md']); // README locked by A, ttl 0 -> stale
  check('expired lock shows as stale', staleView.files[0].state === 'stale', staleView.files[0].state);
  connector(B, ['config', 'set', 'ttlHours', '72']);

  // ---- Rules sync --------------------------------------------------------
  console.log('\n[T6] shared project rules sync across machines');
  connector(A, ['rules', 'append', '- Always run tests before pushing.']);
  connector(A, ['sync']);
  connector(B, ['sync']);
  const rulesB = connector(B, ['rules']).out;
  check('B receives appended rule', /Always run tests before pushing/.test(rulesB));

  // ---- Hook behaviour ----------------------------------------------------
  console.log('\n[T7] PreToolUse hook decisions honour the policy');
  const preHook = path.join(__dirname, 'hook-pretooluse.js');
  const runHook = (script, cwd, payload) => {
    const r = spawnSync('node', [script], { cwd, input: JSON.stringify(payload), encoding: 'utf8' });
    let json = null;
    try { json = JSON.parse(r.out || r.stdout || ''); } catch { /* may be empty */ }
    return { code: r.status, json, out: (r.stdout || ''), err: r.stderr || '' };
  };
  // On A, src/app.js is currently locked by B (from T4). Edit payload:
  const editPayload = (root, rel) => ({
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    cwd: root,
    tool_input: { file_path: path.join(root, rel) },
  });

  connector(A, ['config', 'set', 'policy', 'defer']);
  connector(A, ['sync']);
  let h = runHook(preHook, A, editPayload(A, 'src/app.js'));
  check('defer -> deny', h.json && h.json.hookSpecificOutput.permissionDecision === 'deny',
    h.json ? h.json.hookSpecificOutput.permissionDecision : 'no-json');
  const defA = connector(A, ['todo', '--json']).out;
  check('deny queued the file', /src\/app\.js/.test(defA), defA.replace(/\n/g, ' ').slice(0, 120));

  connector(A, ['config', 'set', 'policy', 'ask']);
  h = runHook(preHook, A, editPayload(A, 'src/app.js'));
  check('ask -> ask', h.json && h.json.hookSpecificOutput.permissionDecision === 'ask',
    h.json ? h.json.hookSpecificOutput.permissionDecision : 'no-json');

  connector(A, ['config', 'set', 'policy', 'overwrite']);
  h = runHook(preHook, A, editPayload(A, 'src/app.js'));
  check('overwrite -> allow', h.json && h.json.hookSpecificOutput.permissionDecision === 'allow',
    h.json ? h.json.hookSpecificOutput.permissionDecision : 'no-json');

  // Free whole-file (.asset) -> PreToolUse allows; PostToolUse records the claim.
  connector(A, ['config', 'set', 'policy', 'defer']);
  const postHook = path.join(__dirname, 'hook-posttooluse.js');
  write(path.join(A, 'src', 'fresh.asset'), 'data: 1\n');
  h = runHook(preHook, A, editPayload(A, 'src/fresh.asset'));
  check('free file -> PreToolUse pass-through (exit 0, no deny)', h.code === 0 && (!h.json || h.json.hookSpecificOutput.permissionDecision !== 'deny'));
  const beforePost = checkJson(A, ['src/fresh.asset']).files[0].state;
  check('PreToolUse does NOT create a stuck lock', beforePost === 'free', beforePost);
  runHook(postHook, A, editPayload(A, 'src/fresh.asset'));
  const afterPost = checkJson(A, ['src/fresh.asset']).files[0].state;
  check('PostToolUse auto-claims a whole-file (.asset)', afterPost === 'self', afterPost);

  console.log('\n[T8] SessionStart hook injects rules + others\' locks');
  const ssHook = path.join(__dirname, 'hook-sessionstart.js');
  const ss = runHook(ssHook, A, { hook_event_name: 'SessionStart', cwd: A });
  const ctxText = ss.json && ss.json.hookSpecificOutput ? ss.json.hookSpecificOutput.additionalContext : '';
  check('SessionStart emits context', !!ctxText && ctxText.length > 0);
  check('context mentions shared rules', /Always run tests before pushing/.test(ctxText || ''));
  check('context lists others\' locks', /locked by OTHER/.test(ctxText || ''));

  // ---- New (untracked) files and deletions -------------------------------
  console.log('\n[T9] brand-new untracked files and deletions');
  // A creates a brand-new file that does not exist on the integration branch, claims it.
  write(path.join(A, 'src', 'newfeature.js'), 'export const nf = 1;\n');
  connector(A, ['claim', 'src/newfeature.js', '--note', 'new module']);
  connector(A, ['sync']);
  connector(B, ['sync']);
  const nf = checkJson(B, ['src/newfeature.js']).files[0];
  check('untracked new file shows BUSY on other machine', nf.state === 'busy', nf.state);

  // A commits + merges the new file to main; it must then auto-free.
  git(A, ['add', 'src/newfeature.js']);
  git(A, ['commit', '-q', '-m', 'add newfeature']);
  git(A, ['checkout', '-q', 'main']);
  git(A, ['merge', '-q', 'feature-a']);
  git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['checkout', '-q', 'feature-a']);
  connector(A, ['sync']);
  connector(B, ['sync']);
  const nf2 = checkJson(B, ['src/newfeature.js']).files[0];
  check('new file FREE after it is merged', nf2.state === 'free', nf2.state);

  // Deletion: A deletes a tracked file and claims it -> busy; restore -> free.
  connector(A, ['claim', 'README.md', '--note', 'removing']);
  fs.rmSync(path.join(A, 'README.md'));
  connector(A, ['sync']);
  connector(B, ['sync']);
  const del = checkJson(B, ['README.md']).files[0];
  check('deleted-but-unmerged file shows BUSY', del.state === 'busy', del.state);
  // restore original content -> back to shared baseline -> free
  git(A, ['checkout', '--', 'README.md']);
  connector(A, ['sync']);
  connector(B, ['sync']);
  const del2 = checkJson(B, ['README.md']).files[0];
  check('restored file FREE again', del2.state === 'free', del2.state);

  // ---- Offline / no-remote semantics -------------------------------------
  console.log('\n[T10] no-remote: a local COMMIT must not free a lock; only a revert does');
  const solo = path.join(tmp, 'solo');
  git(tmp, ['init', '-q', '-b', 'main', solo]);
  git(solo, ['config', 'user.email', 'solo@s']);
  git(solo, ['config', 'user.name', 'solo']);
  write(path.join(solo, 'a.js'), 'export const a = 1;\n');
  git(solo, ['add', '-A']);
  git(solo, ['commit', '-qm', 'seed']);
  connector(solo, ['init']);
  connector(solo, ['claim', 'a.js', '--note', 'offline work']);
  write(path.join(solo, 'a.js'), 'export const a = 2;\n');
  connector(solo, ['gc']); // marks everDiverged, keeps lock (diverges)
  let soloStatus = JSON.parse(connector(solo, ['status', '--json']).out);
  check('offline: lock held while diverging', soloStatus.mine.some((l) => l.path === 'a.js'), JSON.stringify(soloStatus.mine.map((l) => l.path)));
  // Commit the change locally - must NOT free the lock (work is still unshared).
  git(solo, ['add', 'a.js']);
  git(solo, ['commit', '-qm', 'local change']);
  connector(solo, ['gc']);
  soloStatus = JSON.parse(connector(solo, ['status', '--json']).out);
  check('offline: local commit does NOT free the lock', soloStatus.mine.some((l) => l.path === 'a.js'), JSON.stringify(soloStatus.mine.map((l) => l.path)));
  // Revert to the original committed baseline -> free.
  git(solo, ['revert', '--no-edit', 'HEAD']);
  connector(solo, ['gc']);
  soloStatus = JSON.parse(connector(solo, ['status', '--json']).out);
  check('offline: revert frees the lock', !soloStatus.mine.some((l) => l.path === 'a.js'), JSON.stringify(soloStatus.mine.map((l) => l.path)));

  // ---- Auto-init on session start ----------------------------------------
  console.log('\n[T11] SessionStart auto-initialises a fresh clone (no manual init)');
  const ssHook2 = path.join(__dirname, 'hook-sessionstart.js');
  const C = setupClone(remote, path.join(tmp, 'machineC'), 'carol@c', 'feature-c');
  check('clone C is NOT initialised yet', !fs.existsSync(path.join(C, '.claude-connector', 'config.json')));
  runHook(ssHook2, C, { hook_event_name: 'SessionStart', cwd: C });
  check('SessionStart auto-initialised clone C (has remote)', fs.existsSync(path.join(C, '.claude-connector', 'config.json')));
  // A repo with NO remote must NOT be auto-initialised (avoids polluting throwaway repos).
  const noRemote = path.join(tmp, 'noremote');
  git(tmp, ['init', '-q', '-b', 'main', noRemote]);
  git(noRemote, ['config', 'user.email', 'nr@x']);
  git(noRemote, ['config', 'user.name', 'nr']);
  git(noRemote, ['commit', '-q', '--allow-empty', '-m', 'x']);
  runHook(ssHook2, noRemote, { hook_event_name: 'SessionStart', cwd: noRemote });
  check('no-remote repo is NOT auto-initialised', !fs.existsSync(path.join(noRemote, '.claude-connector', 'config.json')));

  // ---- Line-level (lite) locking ----------------------------------------
  console.log('\n[T12] line-level (lite) lock on a .cs: different lines OK, same line blocked');
  const PLAYER = 'public class Player {\n  int hp = 100;\n  void Start() {}\n  void Update() {}\n}\n';
  const rem2 = path.join(tmp, 'remote2.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', rem2]);
  const seed2 = path.join(tmp, 'seed2');
  git(tmp, ['clone', '-q', rem2, seed2]);
  git(seed2, ['config', 'user.email', 's@t']);
  git(seed2, ['config', 'user.name', 's']);
  write(path.join(seed2, 'Player.cs'), PLAYER);
  git(seed2, ['add', '-A']);
  git(seed2, ['commit', '-qm', 'seed']);
  git(seed2, ['push', '-q', 'origin', 'main']);
  const mA = path.join(tmp, 'mA');
  const mB = path.join(tmp, 'mB');
  git(tmp, ['clone', '-q', rem2, mA]);
  git(mA, ['config', 'user.email', 'alice@a']);
  git(mA, ['config', 'user.name', 'alice']);
  git(tmp, ['clone', '-q', rem2, mB]);
  git(mB, ['config', 'user.email', 'bob@b']);
  git(mB, ['config', 'user.name', 'bob']);
  connector(mA, ['init']);
  connector(mB, ['init']);
  const editPay = (repo, oldS, newS) => ({
    tool_name: 'Edit',
    cwd: repo,
    tool_input: { file_path: path.join(repo, 'Player.cs'), old_string: oldS, new_string: newS },
  });
  // A edits line 2 (hp) and records its region
  write(path.join(mA, 'Player.cs'), PLAYER.replace('int hp = 100;', 'int hp = 200;'));
  runHook(postHook, mA, editPay(mA, '  int hp = 200;', '  int hp = 200;'));
  connector(mA, ['sync']);
  connector(mB, ['sync']);
  // B edits a DIFFERENT line (Update, line 4) -> allowed (git will merge)
  let hl = runHook(preHook, mB, editPay(mB, '  void Update() {}', '  void Update() { Move(); }'));
  check('lite: editing a DIFFERENT line is allowed', hl.code === 0 && (!hl.json || hl.json.hookSpecificOutput.permissionDecision !== 'deny'), hl.json ? hl.json.hookSpecificOutput.permissionDecision : 'allow');
  // B edits the SAME line (hp, line 2) -> blocked
  hl = runHook(preHook, mB, editPay(mB, '  int hp = 100;', '  int hp = 50;'));
  check('lite: editing the SAME line is blocked', hl.json && hl.json.hookSpecificOutput.permissionDecision === 'deny', hl.json ? hl.json.hookSpecificOutput.permissionDecision : 'no-json');
  // once A reverts, its region frees and B can edit line 2
  write(path.join(mA, 'Player.cs'), PLAYER);
  connector(mA, ['sync']);
  connector(mB, ['sync']);
  hl = runHook(preHook, mB, editPay(mB, '  int hp = 100;', '  int hp = 50;'));
  check('lite: same line allowed after the other reverted', hl.code === 0 && (!hl.json || hl.json.hookSpecificOutput.permissionDecision !== 'deny'), hl.json ? hl.json.hookSpecificOutput.permissionDecision : 'allow');

  // ---- Summary -----------------------------------------------------------
  console.log(`\n${FAIL === 0 ? 'ALL PASS' : 'FAILURES'}: ${PASS} passed, ${FAIL} failed`);
  if (FAIL) {
    for (const f of failures) console.log('  - ' + f);
    process.exitCode = 1;
  }
  // Leave workdir for inspection only on failure.
  if (!FAIL) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  } else {
    console.log('workdir kept for inspection:', tmp);
  }
}

main();
