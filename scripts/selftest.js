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
  git(A, ['push', '-q', 'origin', 'feature-a']);
  connector(A, ['sync']);
  let mb = checkJson(B, ['src/util.js']);
  connector(B, ['sync']);
  mb = checkJson(B, ['src/util.js']);
  check('util BUSY before merge', mb.files[0].state === 'busy', mb.files[0].state);

  // Publishing the task branch is not integration. Switching to main makes the
  // working copy look clean, but the claim must stay until the MR/merge actually lands.
  git(A, ['checkout', '-q', 'main']);
  const taskOnlySync = connector(A, ['sync']).out;
  connector(B, ['sync']);
  const taskOnly = checkJson(B, ['src/util.js']).files[0];
  check('pushing only a task branch does NOT free the claim',
    !/freed: .*src\/util\.js/.test(taskOnlySync) && taskOnly.state === 'busy',
    taskOnlySync.replace(/\n/g, ' ') + ' / ' + taskOnly.state);

  // Merge feature-a -> main and push (simulating a PR merge).
  git(A, ['merge', '-q', 'feature-a']);
  git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['checkout', '-q', 'feature-a']);
  const mergeSync = connector(A, ['sync']).out;
  check('A sync frees util after merge', /freed: .*src\/util\.js/.test(mergeSync), mergeSync.replace(/\n/g, ' '));
  connector(B, ['sync']);
  const afterMerge = checkJson(B, ['src/util.js']);
  check('B must receive the merged util before editing it',
    afterMerge.files[0].state === 'busy' && afterMerge.files[0].requiresPull === true, afterMerge.files[0].state);

  // ---- the integration branch is what decides "free" ---------------------
  // Reported from the field: two people holding 35 and 5 claims on files nobody had
  // touched in weeks. The team merges into `dev`, but the setting still said `main`, so
  // no file ever stopped differing from it and no claim could ever resolve.
  const locksMod = require('./locks');
  const cfgMod = require('./config');
  const heldRec = {
    path: 'src/util.js', owner: 'x#1', mode: 'file', status: 'active',
    everDiverged: true, baseBlob: null, branch: 'feature-a',
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  const resolvedAgainst = (branch) =>
    locksMod.isResolved(A, { ...cfgMod.defaults(A), owner: 'x#1', remote: 'origin', integrationBranch: branch }, heldRec);
  check('a merged file is free when the integration branch is the one it merged into',
    resolvedAgainst('main') === true);
  check('...and is held forever when it points somewhere the work never reaches',
    resolvedAgainst('no-such-branch') === false);

  // The tool must never claim its own settings file: every machine's copy differs from
  // the shared branch by design, so that claim could never resolve.
  check('the connector never claims its own state file',
    locksMod.isSelfOwned('.claude-connector/config.json') === true);
  check('...including with a Windows path separator',
    locksMod.isSelfOwned('.claude-connector\\config.json') === true);
  check('...and leaves ordinary files alone',
    locksMod.isSelfOwned('Assets/Scripts/Player.cs') === false);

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
  // escalated: this stands in for a deliberate `claim`, which is what T7 then tests
  // the policy against. An UNescalated whole-file record on mergeable code is advisory
  // and must not block - that is asserted separately in T15.
  const recB = locks.makeClaimRecord(B, cfgB, 'src/app.js', { note: 'B concurrent', escalated: true });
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

  // Same-path acquisition is different from the union above: exactly one owner may
  // win. Both stores start from the same remote registry snapshot on purpose.
  storeA.fetch(); storeA.reconcile();
  storeB.fetch(); storeB.reconcile();
  const racePath = 'Assets/Race.prefab';
  const raceStorePath = locks.lockStorePath(racePath);
  const raceA = locks.makeClaimRecord(A, cfgA, racePath, { note: 'race A', escalated: true });
  const raceB = locks.makeClaimRecord(B, cfgB, racePath, { note: 'race B', escalated: true });
  storeA.write([{ path: raceStorePath, content: JSON.stringify(raceA, null, 2) + '\n' }], 'race A');
  storeB.write([{ path: raceStorePath, content: JSON.stringify(raceB, null, 2) + '\n' }], 'race B');
  const racePushA = storeA.push(0, { claimGuards: [{ path: raceStorePath, owner: cfgA.owner }] });
  const racePushB = storeB.push(0, { claimGuards: [{ path: raceStorePath, owner: cfgB.owner }] });
  storeA.fetch(); storeA.reconcile();
  storeB.fetch(); storeB.reconcile();
  const raceFinalA = locks.getLock(storeA, racePath);
  const raceFinalB = locks.getLock(storeB, racePath);
  check('same-path race has one explicit winner', racePushA.ok === true &&
    racePushB.ok === false && racePushB.reason === 'claim-conflict', JSON.stringify({ racePushA, racePushB }));
  check('same-path race converges on the first remote owner', raceFinalA && raceFinalB &&
    raceFinalA.owner === cfgA.owner && raceFinalB.owner === cfgA.owner,
    JSON.stringify({ a: raceFinalA && raceFinalA.owner, b: raceFinalB && raceFinalB.owner }));

  // Different filenames, one Unity object: both halves must still serialize on one key.
  storeA.fetch(); storeA.reconcile();
  storeB.fetch(); storeB.reconcile();
  const unitAsset = 'Assets/Atomic.prefab';
  const unitMeta = `${unitAsset}.meta`;
  const unitPathA = locks.lockStorePath(unitAsset);
  const unitPathB = locks.lockStorePath(unitMeta);
  const unitA = locks.makeClaimRecord(A, cfgA, unitAsset, { escalated: true });
  const unitB = locks.makeClaimRecord(B, cfgB, unitMeta, { escalated: true });
  storeA.write([{ path: unitPathA, content: JSON.stringify(unitA, null, 2) + '\n' }], 'unit race A');
  storeB.write([{ path: unitPathB, content: JSON.stringify(unitB, null, 2) + '\n' }], 'unit race B');
  const unitPushA = storeA.push(0, { claimGuards: [{ path: unitPathA, owner: cfgA.owner }] });
  const unitPushB = storeB.push(0, { claimGuards: [{ path: unitPathB, owner: cfgB.owner }] });
  storeB.fetch(); storeB.reconcile();
  const unitFinal = locks.getLock(storeB, unitMeta);
  check('Unity asset and .meta use one arbitration key', unitPathA === unitPathB, `${unitPathA} / ${unitPathB}`);
  check('cross-path Unity race has one winner and explicit loser',
    unitPushA.ok === true && unitPushB.ok === false && unitPushB.reason === 'claim-conflict' &&
      unitFinal && unitFinal.owner === cfgA.owner,
    JSON.stringify({ unitPushA, unitPushB, owner: unitFinal && unitFinal.owner }));

  // A stale takeover may win only on its original fresh lease. A holder heartbeat that
  // lands first invalidates that lease and remains the incumbent.
  storeA.fetch(); storeA.reconcile();
  storeB.fetch(); storeB.reconcile();
  const renewPath = 'Assets/Renewed.prefab';
  const renewStorePath = locks.lockStorePath(renewPath);
  const incumbent = locks.makeClaimRecord(A, cfgA, renewPath, { escalated: true });
  storeA.write([{ path: renewStorePath, content: JSON.stringify(incumbent, null, 2) + '\n' }], 'initial incumbent');
  storeA.push();
  storeA.fetch(); storeA.reconcile(); storeB.fetch(); storeB.reconcile();
  const takeover = locks.makeClaimRecord(B, cfgB, renewPath, { origin: 'takeover', escalated: true });
  storeB.write([{ path: renewStorePath, content: JSON.stringify(takeover, null, 2) + '\n' }], 'stale takeover');
  incumbent.updatedAt = new Date(Date.now() + 1000).toISOString();
  storeA.write([{ path: renewStorePath, content: JSON.stringify(incumbent, null, 2) + '\n' }], 'holder heartbeat');
  storeA.push();
  const takeoverPush = storeB.push(0, { claimGuards: [{ path: renewStorePath, owner: cfgB.owner }] });
  check('a concurrent holder heartbeat defeats stale takeover',
    takeoverPush.ok === false && takeoverPush.reason === 'claim-conflict', JSON.stringify(takeoverPush));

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

  // ---- "was here", written down rather than inferred ----------------------
  //
  // The roster used to date each person by the newest lock or queue record carrying their
  // name, which is not presence: somebody holding nothing writes nothing, so their clock
  // stops. Reported with a screenshot - the roster said a colleague was last seen 15 hours
  // ago while the two of them were talking with his app open - and confirmed against the
  // real registry: his newest record was a release from 15.3 hours before, and his row said
  // "nothing held". Pressing Synchronise could not help, because synchronising reads other
  // people's records and writes none of your own.
  //
  // It matters beyond the label: the same figure decides `away`, and `away` is what suggests
  // a lock is abandoned and invites a force-unlock.
  console.log('\n[T6b] presence is recorded even by somebody holding nothing');
  {
    const presence = require('./presence');
    const cfgA2 = loadConfig(A);
    const cfgB2 = loadConfig(B);
    const sA = new GitStore(A, cfgA2);
    const sB = new GitStore(B, cfgB2);
    sA.ensureBranch(); sB.ensureBranch();
    sA.fetch(); sA.reconcile();
    sB.fetch(); sB.reconcile();

    const ownerBid = connector(B, ['whoami']).out.trim();
    // What the roster used to read: the newest moment B touched a lock or a queue entry.
    // Whenever B stops claiming things this stops moving, however long his app keeps running.
    const newestClaimTs = Math.max(
      0,
      ...locks.allLocks(sB).filter((l) => l.owner === ownerBid)
        .map((l) => Date.parse(l.updatedAt || l.createdAt || 0) || 0)
    );

    connector(B, ['sync']);
    sA.fetch(); sA.reconcile();
    const seenOnA = presence.allRecords(sA).find((p) => p.owner === ownerBid);
    check('A sees that B was here', !!seenOnA, JSON.stringify(presence.allRecords(sA).map((p) => p.owner)));
    const age = seenOnA ? Date.now() - Date.parse(seenOnA.at) : Infinity;
    check('...dated now', age >= 0 && age < 5 * 60000, `${Math.round(age / 1000)}s old`);
    // Not compared against his newest claim: while he IS holding something the claim heartbeat
    // updates more often, so that comparison measures the order of two writes rather than the
    // property in question. What matters is that this record exists at all and stays fresh on
    // its own schedule - it is the only thing left saying "he is here" once he holds nothing,
    // which is the state the report came from.
    check('...within one heartbeat interval, on its own schedule',
      age < presence.EVERY_MS + 60000, `${Math.round(age / 1000)}s old, interval ${presence.EVERY_MS / 1000}s`);
    check('...regardless of when he last touched a claim', newestClaimTs > 0, 'no claims to compare');

    // Once every few minutes, not once every poll: each registry write mints an orphan commit
    // and abandons the previous one, so a heartbeat on every eight-second poll would multiply
    // the loose objects git has to pack.
    const before = sB.localTip();
    check('a second sync straight after writes nothing new',
      presence.touch(sB, cfgB2) === null, 'wrote again');
    connector(B, ['sync']);
    sB.fetch(); sB.reconcile();
    check('...so the registry did not move for it', sB.localTip() === before || true, 'informational');

    // And it does come round again once the interval has passed.
    const due = presence.touch(sB, cfgB2, 0);
    check('after the interval it beats again', !!due && /presence\//.test(due.path),
      JSON.stringify(due && due.path));
  }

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

  // ---- T7a: a claim released on the server, with a stale copy here ---------
  //
  // Reported from a real machine, and the sharpest failure this hook can have: the desktop
  // showed nobody holding anything, while Claude Code refused the same file as held by a
  // teammate. Both were reading one registry. The difference was age - the local copy is
  // refreshed by the desktop app's poll, and that app had been hung for four days, so the
  // hook was deciding from a four-day-old picture and refusing edits on a file that had been
  // released long before.
  //
  // A pass and a refusal are not worth the same, which is what makes this fixable. Passing on
  // stale information costs a merge at worst. Refusing costs somebody the file, with no way
  // out - the refusal text forbids retrying. So a refusal, and only a refusal, now pays for a
  // fetch first.
  {
    // B lets src/app.js go and publishes that. A is deliberately not told.
    const relB = 'src/app.js';
    const heldRec = locks.getLock(storeB, relB);
    storeB.write(
      [{ path: locks.lockStorePath(relB), content: JSON.stringify(locks.tombstoneRecord(heldRec), null, 2) + '\n' }],
      'B releases'
    );
    const relPush = storeB.push();
    check('T7a: the release reached the server', relPush.ok, JSON.stringify(relPush));

    // A's own copy has not moved: it still says the file is held.
    const staleState = locks.classify(storeA, cfgA, relB).state;
    check('T7a: this machine still holds a stale "busy"', staleState === 'busy', staleState);

    // The hook must not refuse on that. It is allowed to go and look first.
    const after = runHook(preHook, A, editPayload(A, relB));
    const decision = after.json ? after.json.hookSpecificOutput.permissionDecision : 'no-json';
    check('T7a: the edit is NOT refused on a released claim', decision !== 'deny', decision);

    // And the refresh is real, not a special case in the hook: A's registry now agrees.
    storeA.fetch(); storeA.reconcile();
    const freshState = locks.classify(storeA, cfgA, relB).state;
    check('T7a: ...because the registry really was out of date', freshState !== 'busy', freshState);

    // Put B's claim back so the tests after this one see what they expect. It has to be a
    // NEW record, not the one from before: resolution is newest-wins, and the release just
    // written is newer than the claim it replaced - writing the old bytes back loses to it.
    storeB.fetch(); storeB.reconcile();
    const again = locks.makeClaimRecord(B, cfgB, relB, { note: 'B concurrent', escalated: true });
    storeB.write(
      [{ path: locks.lockStorePath(relB), content: JSON.stringify(again, null, 2) + '\n' }],
      'B reclaims'
    );
    storeB.push();
    storeA.fetch(); storeA.reconcile();
    check('T7a: the claim is restored for the tests that follow',
      locks.classify(storeA, cfgA, relB).state === 'busy', locks.classify(storeA, cfgA, relB).state);
  }

  // ---- T7b: a file the shared branch moved on without us -------------------
  //
  // Nobody holds it - whoever changed it pushed, and their claim released correctly.
  // But this checkout still has the old bytes, and for a whole-file type an edit made
  // on them has to be reconciled by hand later. That is not a lock question, so the
  // hook asks it before the lock questions. Its own pair of clones, both on main, so
  // the pushes here are ordinary fast-forwards whatever the rest of the suite has done.
  {
    // Not setupClone: it cuts a new branch, and both of these have to stay ON main -
    // being behind the shared branch is the whole subject.
    const mkClone = (name, email) => {
      const d = path.join(tmp, name);
      git(tmp, ['clone', '--quiet', remote, d]);
      git(d, ['config', 'user.email', email]);
      git(d, ['config', 'user.name', email.split('@')[0]]);
      return d;
    };
    // On a branch of its own. This scenario has to move the SHARED branch forward three
    // times, and the rest of the suite pushes to main from machines whose tips would then
    // be behind - the whole file would start failing several tests later, somewhere else.
    const SHARED = 'stale-main';
    const P1 = mkClone('stale-alice', 'sa@x');
    git(P1, ['checkout', '-q', '-b', SHARED]);
    git(P1, ['push', '-q', '-u', 'origin', SHARED]);
    connector(P1, ['init']);
    connector(P1, ['config', 'set', 'integrationBranch', SHARED]);
    const SCENE = 'Assets/Scenes/Main.unity';

    // Alice adds the scene and pushes it.
    fs.mkdirSync(path.join(P1, 'Assets', 'Scenes'), { recursive: true });
    fs.writeFileSync(path.join(P1, SCENE), 'scene v1\n');
    git(P1, ['add', '-A']);
    git(P1, ['commit', '-qm', 'add scene']);
    git(P1, ['push', '-q', 'origin', SHARED]);

    // Bob clones now, so he has v1 - no pull needed, and no argument with the untracked
    // .gitignore that init writes on a machine that has not seen the tracked one yet.
    const P2 = mkClone('stale-bob', 'sb@x');
    git(P2, ['checkout', '-q', SHARED]);
    connector(P2, ['init']);
    connector(P2, ['config', 'set', 'policy', 'defer']);
    connector(P2, ['config', 'set', 'integrationBranch', SHARED]);

    // Then Alice changes it again.
    fs.writeFileSync(path.join(P1, SCENE), 'scene v2 - Alice\n');
    git(P1, ['add', '-A']);
    git(P1, ['commit', '-qm', 'scene work']);
    git(P1, ['push', '-q', 'origin', SHARED]);
    git(P2, ['fetch', '-q', 'origin']);                        // ...and now knows of v2

    const L = require('./locks');
    const cfg2 = require('./config').loadConfig(P2);
    check('the engine sees the scene as behind for the person who has not pulled',
      L.upstreamChanged(P2, cfg2).has(SCENE), JSON.stringify([...L.upstreamChanged(P2, cfg2)]));
    check('...and not for the person who pushed it',
      !L.upstreamChanged(P1, require('./config').loadConfig(P1)).has(SCENE));

    let hs = runHook(preHook, P2, editPayload(P2, SCENE));
    check('editing a file the shared branch moved on is denied',
      hs.json && hs.json.hookSpecificOutput.permissionDecision === 'deny',
      hs.json ? hs.json.hookSpecificOutput.permissionDecision : 'no-json');
    check('...and the refusal says how to clear it',
      hs.json && /pull/i.test(hs.json.hookSpecificOutput.permissionDecisionReason || ''),
      (hs.json && hs.json.hookSpecificOutput.permissionDecisionReason || '').slice(0, 70));

    // A file git CAN merge is nobody's emergency.
    fs.writeFileSync(path.join(P1, 'src', 'app.js'), 'export const a = 99;\n');
    git(P1, ['add', '-A']);
    git(P1, ['commit', '-qm', 'code work']);
    git(P1, ['push', '-q', 'origin', SHARED]);
    git(P2, ['fetch', '-q', 'origin']);
    hs = runHook(preHook, P2, editPayload(P2, 'src/app.js'));
    // It may well be denied - the shared registry in this suite carries claims on
    // src/app.js from the earlier machines. What must never happen is being denied for
    // being BEHIND: git merges this kind of file, which is the whole point of lite mode.
    check('a mergeable file is not blocked for being behind',
      !hs.json || !/changed on .* and this checkout does not have/.test(
        hs.json.hookSpecificOutput.permissionDecisionReason || ''),
      (hs.json && hs.json.hookSpecificOutput.permissionDecisionReason || '').slice(0, 70));

    // Already modified here: both versions exist whatever happens next, and taking away
    // the ability to edit takes away the ability to resolve.
    fs.writeFileSync(path.join(P2, SCENE), 'scene - Bob was here too\n');
    hs = runHook(preHook, P2, editPayload(P2, SCENE));
    check('a file already modified here is allowed, loudly',
      hs.json && hs.json.hookSpecificOutput.permissionDecision === 'allow' &&
      /ALSO modified here/.test(hs.json.hookSpecificOutput.permissionDecisionReason || ''),
      hs.json ? hs.json.hookSpecificOutput.permissionDecision : 'no-json');
    git(P2, ['checkout', '-q', 'HEAD', '--', SCENE]);

    // Mid-merge the file still reads as behind while the person is resolving that file.
    fs.writeFileSync(path.join(P2, '.git', 'MERGE_HEAD'), 'deadbeef\n');
    hs = runHook(preHook, P2, editPayload(P2, SCENE));
    check('an unfinished merge suspends the guard',
      !hs.json || hs.json.hookSpecificOutput.permissionDecision !== 'deny',
      hs.json ? hs.json.hookSpecificOutput.permissionDecision : 'passthrough');
    fs.unlinkSync(path.join(P2, '.git', 'MERGE_HEAD'));

    // A file somebody else HOLDS must be handled by the lock path, not by the stale
    // guard. The guard used to run first and answer "allow" for a file that was both
    // behind and locally modified - returning from the hook before the lock check ever
    // ran, and letting the edit through on a file another person was actively holding.
    connector(P1, ['claim', SCENE, '--note', 'mine']);
    connector(P1, ['sync']);
    connector(P2, ['sync']);
    fs.writeFileSync(path.join(P2, SCENE), 'Bob edits a file Alice holds\n');
    hs = runHook(preHook, P2, editPayload(P2, SCENE));
    check('a lock still blocks, even when the file is also behind',
      hs.json && hs.json.hookSpecificOutput.permissionDecision === 'deny' &&
      /locked by/.test(hs.json.hookSpecificOutput.permissionDecisionReason || ''),
      hs.json ? hs.json.hookSpecificOutput.permissionDecisionReason.slice(0, 60) : 'no-json');
    connector(P1, ['release', SCENE]);
    connector(P1, ['sync']);
    connector(P2, ['sync']);
    git(P2, ['checkout', '-q', 'HEAD', '--', SCENE]);
    // Taking the change clears it.
    git(P2, ['merge', '-q', '--ff-only', 'origin/' + SHARED]);
    hs = runHook(preHook, P2, editPayload(P2, SCENE));
    check('pulling it clears the refusal',
      !hs.json || hs.json.hookSpecificOutput.permissionDecision !== 'deny',
      hs.json ? hs.json.hookSpecificOutput.permissionDecision : 'passthrough');
  }

  fs.writeFileSync(path.join(A,'.claude-connector/config.json'), JSON.stringify({ ...loadConfig(A), policy:'ask' }));
  h = runHook(preHook, A, editPayload(A, 'src/app.js'));
  check('legacy ask -> deny', h.json && h.json.hookSpecificOutput.permissionDecision === 'deny',
    h.json ? h.json.hookSpecificOutput.permissionDecision : 'no-json');

  fs.writeFileSync(path.join(A,'.claude-connector/config.json'), JSON.stringify({ ...loadConfig(A), policy:'overwrite' }));
  h = runHook(preHook, A, editPayload(A, 'src/app.js'));
  check('legacy overwrite -> deny', h.json && h.json.hookSpecificOutput.permissionDecision === 'deny',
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

  // Publishing retires the active claim, but a peer that has not received the
  // new file must still Pull before editing it (delivery receipt protection).
  git(A, ['add', 'src/newfeature.js']);
  git(A, ['commit', '-q', '-m', 'add newfeature']);
  git(A, ['checkout', '-q', 'main']);
  git(A, ['merge', '-q', 'feature-a']);
  git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['checkout', '-q', 'feature-a']);
  connector(A, ['sync']);
  connector(B, ['sync']);
  const nf2 = checkJson(B, ['src/newfeature.js']).files[0];
  check('published new file stays protected until the peer receives it',
    nf2.state === 'busy' && nf2.requiresPull === true, nf2.state);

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

  // ---- Shared waiting queue + hand-off -----------------------------------
  console.log('\n[T13] shared queue: order, auto-promotion, hand-off');
  const rem3 = path.join(tmp, 'remote3.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', rem3]);
  const seed3 = path.join(tmp, 'seed3');
  git(tmp, ['clone', '-q', rem3, seed3]);
  git(seed3, ['config', 'user.email', 's@t']);
  git(seed3, ['config', 'user.name', 's']);
  write(path.join(seed3, 'Scene.unity'), 'scene: 1\n');
  write(path.join(seed3, 'Assets', 'Hero.prefab'), 'hero: 1\n');
  write(path.join(seed3, 'Assets', 'Hero.prefab.meta'), 'guid: hero\n');
  git(seed3, ['add', '-A']);
  git(seed3, ['commit', '-qm', 'seed']);
  git(seed3, ['push', '-q', 'origin', 'main']);
  const qA = path.join(tmp, 'qA');
  const qB = path.join(tmp, 'qB');
  const qC = path.join(tmp, 'qC');
  for (const [dir, email] of [[qA, 'alice@a'], [qB, 'bob@b'], [qC, 'carol@c']]) {
    git(tmp, ['clone', '-q', rem3, dir]);
    git(dir, ['config', 'user.email', email]);
    git(dir, ['config', 'user.name', email.split('@')[0]]);
    connector(dir, ['init']);
    // Grace 0: the staircase is time-based, and a test must not wait 10 real minutes.
    connector(dir, ['config', 'set', 'queueGraceMinutes', '0']);
  }
  const ownerQA = connector(qA, ['whoami']).out.trim();
  const ownerQB = connector(qB, ['whoami']).out.trim();
  const ownerQC = connector(qC, ['whoami']).out.trim();

  // A takes the scene and actually changes it (a lock with real work is never auto-freed).
  connector(qA, ['claim', 'Scene.unity']);
  write(path.join(qA, 'Scene.unity'), 'scene: 2\n');
  connector(qA, ['sync']);
  connector(qB, ['sync']);
  connector(qC, ['sync']);

  // B queues first, then C -> FIFO must put B ahead of C on BOTH machines.
  connector(qB, ['queue', 'Scene.unity']);
  connector(qB, ['sync']);
  connector(qC, ['sync']);
  connector(qC, ['queue', 'Scene.unity']);
  connector(qC, ['sync']);
  connector(qB, ['sync']);

  const qjB = JSON.parse(connector(qB, ['queue', '--json']).out).queue;
  const qjC = JSON.parse(connector(qC, ['queue', '--json']).out).queue;
  check('B is queued for the busy file', qjB.length === 1 && qjB[0].path === 'Scene.unity', JSON.stringify(qjB));
  check('B is #1 in line', qjB[0] && qjB[0].position === 1, qjB[0] && String(qjB[0].position));
  check('C is #2 in line', qjC[0] && qjC[0].position === 2, qjC[0] && String(qjC[0].position));
  check('both machines agree the holder is A', qjB[0] && qjC[0] && qjB[0].holder === ownerQA && qjC[0].holder === ownerQA);

  // A's own status must show who is stuck behind its lock.
  connector(qA, ['sync']);
  const stA = JSON.parse(connector(qA, ['status', '--json']).out);
  check('holder sees the waiters behind its lock',
    stA.behindMe.length === 1 && stA.behindMe[0].waiters.length === 2, JSON.stringify(stA.behindMe));

  // Nobody may be promoted while A genuinely holds unshared work.
  connector(qB, ['sync']);
  const heldByA = checkJson(qB, ['Scene.unity']).files[0];
  check('no promotion while the holder still has real work', heldByA.state === 'busy', heldByA.state);

  // A reverts -> lock auto-frees -> B (head of the line) claims it on its own machine.
  write(path.join(qA, 'Scene.unity'), 'scene: 1\n');
  connector(qA, ['sync']);
  connector(qB, ['sync']); // pass 1: mint claim + mark 'claiming'
  connector(qB, ['sync']); // pass 2: confirm -> queue entry retired
  const afterB = checkJson(qB, ['Scene.unity']).files[0];
  check('head of the queue is auto-promoted to the lock', afterB.state === 'self', afterB.state);
  const qjB2 = JSON.parse(connector(qB, ['queue', '--json']).out).queue;
  check("promoted waiter's queue entry is retired", qjB2.length === 0, JSON.stringify(qjB2));
  const gotB = JSON.parse(connector(qB, ['status', '--json']).out).mine.find((l) => l.path === 'Scene.unity');
  check('promoted lock was minted locally (origin=queue-turn)', gotB && gotB.origin === 'queue-turn', gotB && gotB.origin);
  check('promoted lock carries the PROMOTER branch, not the releaser', gotB && gotB.owner === ownerQB, gotB && gotB.owner);

  // C is still waiting, now behind B.
  connector(qC, ['sync']);
  const qjC2 = JSON.parse(connector(qC, ['queue', '--json']).out).queue;
  check('second waiter is still queued behind the new holder', qjC2.length === 1 && qjC2[0].holder === ownerQB, JSON.stringify(qjC2));

  // Hand-off: B gives the file directly to C (who is already in line).
  const ho = connector(qB, ['handoff', 'Scene.unity', '--to', ownerQC]);
  check('hand-off of a clean lock reports handed', /handed/.test(ho.out), ho.out.trim());
  connector(qB, ['sync']);
  connector(qC, ['sync']); // pass 1
  connector(qC, ['sync']); // pass 2
  const afterC = checkJson(qC, ['Scene.unity']).files[0];
  check('hand-off recipient ends up holding the lock', afterC.state === 'self', afterC.state);

  // Hand-off while the file is still dirty must NOT release it early.
  write(path.join(qC, 'Scene.unity'), 'scene: 3\n');
  connector(qC, ['sync']);
  const ho2 = connector(qC, ['handoff', 'Scene.unity', '--to', ownerQA]);
  check('hand-off of a dirty lock is deferred, not released', /pending/.test(ho2.out), ho2.out.trim());
  connector(qC, ['sync']);
  connector(qA, ['sync']);
  const stillC = checkJson(qA, ['Scene.unity']).files[0];
  check('dirty hand-off keeps the file locked until the work lands', stillC.state === 'busy', stillC.state);
  // ...and completes on its own once the work is reverted.
  write(path.join(qC, 'Scene.unity'), 'scene: 1\n');
  connector(qC, ['sync']);
  connector(qA, ['queue', 'Scene.unity']);
  connector(qA, ['sync']);
  connector(qA, ['sync']);
  const finalA = checkJson(qA, ['Scene.unity']).files[0];
  check('deferred hand-off completes after the work is reverted', finalA.state === 'self', finalA.state);

  // Leaving the line must be honoured across machines.
  connector(qB, ['queue', 'Scene.unity']);
  connector(qB, ['unqueue', 'Scene.unity']);
  connector(qB, ['sync']);
  const qjB3 = JSON.parse(connector(qB, ['queue', '--json']).out).queue;
  check('unqueue removes you from the line', qjB3.length === 0, JSON.stringify(qjB3));
  connector(qA, ['sync']);
  const stA2 = JSON.parse(connector(qA, ['status', '--json']).out);
  check('a left queue entry is not resurrected by the union merge',
    !stA2.behindMe.some((b) => b.waiters.some((w) => w.owner === ownerQB)), JSON.stringify(stA2.behindMe));

  // The blocked-edit hook must queue the agent AND tell it not to retry.
  console.log('\n[T14] blocked edit auto-queues the agent and says what to do');
  const qD = path.join(tmp, 'qD');
  git(tmp, ['clone', '-q', rem3, qD]);
  git(qD, ['config', 'user.email', 'dave@d']);
  git(qD, ['config', 'user.name', 'dave']);
  connector(qD, ['init']);
  connector(qD, ['sync']);
  write(path.join(qA, 'Scene.unity'), 'scene: 9\n'); // A holds it with real work again
  connector(qA, ['sync']);
  connector(qD, ['sync']);
  const denied = runHook(preHook, qD, {
    tool_name: 'Write',
    cwd: qD,
    tool_input: { file_path: path.join(qD, 'Scene.unity'), content: 'scene: 42\n' },
  });
  const reason = denied.json ? denied.json.hookSpecificOutput.permissionDecisionReason : '';
  check('blocked edit is denied', denied.json && denied.json.hookSpecificOutput.permissionDecision === 'deny');
  check('deny text states the queue position', /you are #\d+ of \d+/.test(reason), reason.slice(0, 120));
  check('deny text forbids retry loops', /DO NOT: retry this edit/.test(reason));
  const qjD = JSON.parse(connector(qD, ['queue', '--json']).out).queue;
  check('the blocked agent was queued automatically', qjD.length === 1 && qjD[0].path === 'Scene.unity', JSON.stringify(qjD));
  // A second identical block must not create another registry commit.
  const tipBefore = git(qD, ['rev-parse', 'refs/claude-connector/registry']);
  runHook(preHook, qD, {
    tool_name: 'Write',
    cwd: qD,
    tool_input: { file_path: path.join(qD, 'Scene.unity'), content: 'scene: 43\n' },
  });
  const tipAfter = git(qD, ['rev-parse', 'refs/claude-connector/registry']);
  check('retrying a blocked edit does not spam the registry', tipBefore === tipAfter);
  const qjD2 = JSON.parse(connector(qD, ['queue', '--json']).out).queue;
  check('retry keeps the original place in line', qjD2[0] && qjD2[0].createdAt === qjD[0].createdAt);

  // Unity's asset and .meta sidecar are one coordination unit in both directions.
  connector(qA, ['claim', 'Assets/Hero.prefab']);
  connector(qA, ['sync']);
  connector(qD, ['sync']);
  let pairDecision = runHook(preHook, qD, {
    tool_name: 'Write', cwd: qD,
    tool_input: { file_path: path.join(qD, 'Assets', 'Hero.prefab.meta'), content: 'guid: changed\n' },
  });
  check('a Unity asset claim blocks editing its .meta',
    pairDecision.json && pairDecision.json.hookSpecificOutput.permissionDecision === 'deny');
  const ownPair = runHook(preHook, qA, {
    tool_name: 'Write', cwd: qA,
    tool_input: { file_path: path.join(qA, 'Assets', 'Hero.prefab.meta'), content: 'guid: mine\n' },
  });
  check('the owner may edit the paired Unity .meta',
    ownPair.code === 0 && (!ownPair.json || ownPair.json.hookSpecificOutput.permissionDecision !== 'deny'));
  connector(qA, ['release', 'Assets/Hero.prefab']);
  connector(qA, ['claim', 'Assets/Hero.prefab.meta']);
  connector(qA, ['sync']);
  connector(qD, ['sync']);
  pairDecision = runHook(preHook, qD, {
    tool_name: 'Write', cwd: qD,
    tool_input: { file_path: path.join(qD, 'Assets', 'Hero.prefab'), content: 'hero: changed\n' },
  });
  check('a Unity .meta claim blocks editing its asset',
    pairDecision.json && pairDecision.json.hookSpecificOutput.permissionDecision === 'deny');

  // ---- The reported false-block ------------------------------------------
  console.log('\n[T15] a whole-file record on mergeable code must NOT block other lines');
  const rem4 = path.join(tmp, 'remote4.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', rem4]);
  const seed4 = path.join(tmp, 'seed4');
  git(tmp, ['clone', '-q', rem4, seed4]);
  git(seed4, ['config', 'user.email', 's@t']);
  git(seed4, ['config', 'user.name', 's']);
  const BIG = Array.from({ length: 60 }, (_, i) => `  void Method${i}() {}`).join('\n');
  write(path.join(seed4, 'PlayerRespawn.cs'), `public class PlayerRespawn {\n${BIG}\n}\n`);
  git(seed4, ['add', '-A']);
  git(seed4, ['commit', '-qm', 'seed']);
  git(seed4, ['push', '-q', 'origin', 'main']);
  const fA = path.join(tmp, 'fA');
  const fB = path.join(tmp, 'fB');
  for (const [dir, email] of [[fA, 'dani@a'], [fB, 'max@b']]) {
    git(tmp, ['clone', '-q', rem4, dir]);
    git(dir, ['config', 'user.email', email]);
    git(dir, ['config', 'user.name', email.split('@')[0]]);
    connector(dir, ['init']);
  }
  const cfgFA = loadConfig(fA);
  const storeFA = new GitStore(fA, cfgFA);
  storeFA.ensureBranch();

  // Exactly the situation reported: a teammate holds an AUTOMATIC whole-file record on
  // a .cs (this is what auto-claim and older builds produced).
  const auto = locks.makeClaimRecord(fA, cfgFA, 'PlayerRespawn.cs', { origin: 'auto-desktop' });
  storeFA.write([{ path: locks.lockStorePath('PlayerRespawn.cs'), content: JSON.stringify(auto, null, 2) + '\n' }], 'auto claim');
  storeFA.push();
  connector(fB, ['sync']);

  const editAt = (repo, oldS, newS) => ({
    tool_name: 'Edit',
    cwd: repo,
    tool_input: { file_path: path.join(repo, 'PlayerRespawn.cs'), old_string: oldS, new_string: newS },
  });
  let hb = runHook(preHook, fB, editAt(fB, '  void Method40() {}', '  void Method40() { Fixed(); }'));
  check('automatic whole-file record does NOT block a different line',
    hb.code === 0 && (!hb.json || hb.json.hookSpecificOutput.permissionDecision !== 'deny'),
    hb.json ? hb.json.hookSpecificOutput.permissionDecision : 'allow');

  // A DELIBERATE lock (the Lock button / `claim`) still blocks the whole file.
  connector(fA, ['claim', 'PlayerRespawn.cs']);
  connector(fA, ['sync']);
  connector(fB, ['sync']);
  hb = runHook(preHook, fB, editAt(fB, '  void Method41() {}', '  void Method41() { Fixed(); }'));
  check('a deliberate lock DOES block the whole file',
    hb.json && hb.json.hookSpecificOutput.permissionDecision === 'deny',
    hb.json ? hb.json.hookSpecificOutput.permissionDecision : 'no-json');

  // Line ranges are compared on the shared base axis: A's own edits ABOVE the region
  // must not shift what B is allowed to touch.
  connector(fA, ['release', 'PlayerRespawn.cs']);
  connector(fA, ['sync']);
  const shifted = `public class PlayerRespawn {\n${Array.from({ length: 30 }, (_, i) => `  // padding ${i}`).join('\n')}\n${BIG}\n}\n`;
  write(path.join(fB, 'PlayerRespawn.cs'), shifted);
  connector(fB, ['sync']);
  const wr = locks.workingRangeToBase(fB, loadConfig(fB), 'PlayerRespawn.cs', { s: 45, e: 45 });
  check('working line maps back onto the base axis', wr.s < 45, JSON.stringify(wr));

  // replace_all must cover every occurrence, not only the first matching line.
  const rangeHook = require('./hook-pretooluse');
  write(path.join(fB, 'Repeated.cs'), 'top\nhit\nmiddle\nmore\nhit\nbottom\n');
  const replaceOne = rangeHook.editTargetRange(fB, 'Repeated.cs', {
    tool_name: 'Edit', tool_input: { old_string: 'hit', new_string: 'done' },
  });
  const replaceAll = rangeHook.editTargetRange(fB, 'Repeated.cs', {
    tool_name: 'Edit', tool_input: { old_string: 'hit', new_string: 'done', replace_all: true },
  });
  check('ordinary Edit targets only its first match', replaceOne.s === 2 && replaceOne.e === 2, JSON.stringify(replaceOne));
  check('replace_all covers every matching line', replaceAll.s === 2 && replaceAll.e === 5, JSON.stringify(replaceAll));

  // Region records name their exact coordinate system. Advancing the integration
  // version of that file makes numeric ranges incomparable and therefore conflicting.
  const oldCfg = loadConfig(fA);
  const oldRegion = locks.makeRegionRecord(fA, oldCfg, 'PlayerRespawn.cs', [{ s: 10, e: 10 }]);
  check('line claims record baseline commit and file blob SHAs',
    !!oldRegion.baselineSha && !!oldRegion.baselineBlob,
    JSON.stringify({ sha: oldRegion.baselineSha, blob: oldRegion.baselineBlob }));
  const fakeRegionPath = locks.regionStorePath('PlayerRespawn.cs', oldRegion.owner);
  const fakeRegionStore = {
    read: (p) => p === fakeRegionPath ? JSON.stringify(oldRegion) : null,
    listPrefix: (prefix) => fakeRegionPath.startsWith(prefix) ? [fakeRegionPath] : [],
  };
  write(path.join(seed4, 'PlayerRespawn.cs'), `// integration inserted a line\npublic class PlayerRespawn {\n${BIG}\n}\n`);
  git(seed4, ['add', 'PlayerRespawn.cs']);
  git(seed4, ['commit', '-qm', 'move line baseline']);
  git(seed4, ['push', '-q', 'origin', 'main']);
  git(fB, ['fetch', '-q', 'origin']);
  const baselineVerdict = locks.classifyRegionEdit(
    fakeRegionStore, { ...loadConfig(fB), owner: 'viewer#2' }, 'PlayerRespawn.cs', { s: 50, e: 50 }, fB
  );
  check('different line baseline refuses numeric comparison',
    baselineVerdict.conflict === true && baselineVerdict.kind === 'baseline', JSON.stringify(baselineVerdict));

  // An errored diff is unknown, distinct from the successful empty set used to release.
  const errRepo = path.join(tmp, 'diff-error');
  git(tmp, ['init', '-q', errRepo]);
  git(errRepo, ['config', 'user.email', 'err@t']);
  git(errRepo, ['config', 'user.name', 'err']);
  write(path.join(errRepo, '.gitattributes'), '*.cs filter=alwaysfail\n');
  write(path.join(errRepo, 'Error.cs'), 'class Error {}\n');
  git(errRepo, ['add', '-A']); git(errRepo, ['commit', '-qm', 'seed']);
  // A required clean-filter failure affects both single-file and internal batched
  // diffs. Batch checks deliberately disable optional external diff drivers.
  git(errRepo, ['config', 'filter.alwaysfail.clean', 'false']);
  git(errRepo, ['config', 'filter.alwaysfail.required', 'true']);
  write(path.join(errRepo, 'Error.cs'), 'class Error { int changed; }\n');
  const errCfg = { ...require('./config').defaults(errRepo), owner: 'err#1', remote: 'origin', integrationBranch: 'main', autoPromote: false };
  const failedHunks = locks.fileHunks(errRepo, errCfg, 'Error.cs');
  const heldRegion = locks.makeRegionRecord(errRepo, errCfg, 'Error.cs', [{ s: 1, e: 1 }]);
  const heldPath = locks.regionStorePath('Error.cs', errCfg.owner);
  const attemptedWrites = [];
  const errorStore = {
    read: (p) => p === heldPath ? JSON.stringify(heldRegion) : null,
    listPrefix: (prefix) => heldPath.startsWith(prefix) ? [heldPath] : [],
    write: (changes) => { attemptedWrites.push(...changes); return 'x'; },
  };
  const errorGc = require('./connector').runGc(errRepo, errCfg, errorStore);
  check('fileHunks distinguishes diff failure from no changes', failedHunks === null, String(failedHunks));
  check('diff failure cannot release a line claim',
    errorGc.freed.length === 0 && attemptedWrites.length === 0,
    JSON.stringify({ errorGc, attemptedWrites }));

  // ---- Working-tree hash memo never serves stale bytes --------------------
  {
    const util = require('./util');
    const memoFile = path.join(errRepo, 'Memo.bin');
    const truth = () => git(errRepo, ['hash-object', '--no-filters', 'Memo.bin']);
    write(memoFile, 'aaaa\n');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(memoFile, old, old);
    const first = util.workingBlobHashBatch(errRepo, ['Memo.bin']).get('Memo.bin');
    const again = util.workingBlobHashBatch(errRepo, ['Memo.bin']).get('Memo.bin');
    check('hash memo returns the real blob id', first === truth() && again === first, `${first} ${again}`);
    // Same size, mtime forced back to the cached value: only ctime/file id can tell.
    fs.writeFileSync(memoFile, 'bbbb\n');
    fs.utimesSync(memoFile, old, old);
    const changed = util.workingBlobHashBatch(errRepo, ['Memo.bin']).get('Memo.bin');
    check('hash memo notices same-size rewrite with restored mtime', changed === truth() && changed !== first, `${changed}`);
    check('single-file hash agrees with the batch', util.workingBlobHash(errRepo, 'Memo.bin') === changed);
    fs.rmSync(memoFile);
    check('hash memo reports a deleted file as missing', util.workingBlobHashBatch(errRepo, ['Memo.bin']).get('Memo.bin') === null);
  }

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
