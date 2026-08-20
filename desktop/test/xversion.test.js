#!/usr/bin/env node
'use strict';

/**
 * Cross-version interop: an OLD released engine and THIS one, on ONE registry.
 *
 * The registry (orphan branch claude-connector) is the only state two machines share, so
 * "can people on different versions work together" is exactly "do both engines agree about
 * that branch". Nobody upgrades in lockstep - Other builds offers the last ten of each
 * channel, and someone who does not want a beta stays on a stable for weeks - so every
 * release has to keep talking to the ones before it.
 *
 * What it proves, per version:
 *   - both engines initialise the same registry
 *   - a claim made by one is seen by the other, BOTH directions
 *   - the old engine refuses a file the new one holds
 *   - a record the old engine knows nothing about (settings/remote-move.json, added in
 *     0.18.0-beta.1) SURVIVES the old engine writing and pushing. This is the one that
 *     would silently destroy data: the union merge keeps paths present on one side only,
 *     and write() applies changes onto the existing tree rather than replacing it.
 *
 * Not in `npm test`: it clones repositories and runs a real engine per version, so it costs
 * seconds per version. Run it before a release, or after touching anything under scripts/.
 *
 *   node test/xversion.test.js            last 3 released tags
 *   node test/xversion.test.js 10         last 10
 *   node test/xversion.test.js v0.16.2    one specific tag
 */

const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = P.join(__dirname, '..', '..');
const NEW_ENGINE = P.join(ROOT, 'scripts', 'connector.js');

let PASS = 0;
let FAIL = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}
function quietGit(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}
/** Run an engine's CLI in a repo; never throws - the checks judge the outcome. */
function engine(enginePath, cwd, args) {
  const r = spawnSync(process.execPath, [enginePath, ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  return ((r.stdout || '') + (r.stderr || ''));
}

/** The released tags, newest first. */
function releasedTags() {
  const raw = git(ROOT, ['tag', '--sort=-v:refname', '--list', 'v*']);
  return raw ? raw.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

/**
 * Lay a released version's engine out on disk, exactly as it shipped.
 *
 * File by file through git rather than `git archive | tar`: tar ships with Git for Windows
 * but sits in its usr/bin, which is not on the PATH a spawned node process inherits, so the
 * pipe version failed on the machine this is meant to run on.
 */
function extractEngine(tag, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const listed = spawnSync('git', ['ls-tree', '-r', '--name-only', tag, 'scripts'], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
  });
  if (listed.status !== 0) return null;
  const files = (listed.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (!files.length) return null;
  for (const rel of files) {
    const blob = spawnSync('git', ['show', `${tag}:${rel}`], {
      cwd: ROOT, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    });
    if (blob.status !== 0) return null;
    const target = P.join(dest, rel);
    fs.mkdirSync(P.dirname(target), { recursive: true });
    fs.writeFileSync(target, blob.stdout);
  }
  const entry = P.join(dest, 'scripts', 'connector.js');
  return fs.existsSync(entry) ? entry : null;
}

function runForTag(tag, tmp) {
  console.log(`\n[${tag} <-> this build]`);
  const base = P.join(tmp, tag.replace(/[^\w.-]/g, '_'));
  const oldEngine = extractEngine(tag, P.join(base, 'eng-old'));
  if (!oldEngine) { check(`${tag}: engine extracts`, false, 'git archive/tar failed'); return; }

  const bare = P.join(base, 'remote.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'dev', bare]);
  const newc = P.join(base, 'newc');
  const oldc = P.join(base, 'oldc');
  git(tmp, ['clone', '-q', bare, newc]);
  git(newc, ['config', 'user.email', 'new@x']); git(newc, ['config', 'user.name', 'newdev']);
  fs.mkdirSync(P.join(newc, 'Assets'), { recursive: true });
  fs.writeFileSync(P.join(newc, 'Assets', 'A.unity'), 'a\n');
  fs.writeFileSync(P.join(newc, 'Assets', 'B.unity'), 'b\n');
  git(newc, ['add', '-A']); git(newc, ['commit', '-qm', 'seed']); git(newc, ['push', '-q', 'origin', 'dev']);
  git(tmp, ['clone', '-q', bare, oldc]);
  git(oldc, ['config', 'user.email', 'old@x']); git(oldc, ['config', 'user.name', 'olddev']);

  engine(NEW_ENGINE, newc, ['init']);
  engine(oldEngine, oldc, ['init']);

  // A claim from each side, then let both settle.
  engine(NEW_ENGINE, newc, ['claim', 'Assets/A.unity']);
  engine(oldEngine, oldc, ['claim', 'Assets/B.unity']);
  engine(NEW_ENGINE, newc, ['sync']);
  engine(oldEngine, oldc, ['sync']);
  engine(NEW_ENGINE, newc, ['sync']);

  const newStatus = engine(NEW_ENGINE, newc, ['status']);
  const oldStatus = engine(oldEngine, oldc, ['status']);
  check('this build sees the old build\'s claim', /B\.unity/.test(newStatus), newStatus.slice(0, 120).replace(/\s+/g, ' '));
  check('...and the old build sees this one\'s claim', /A\.unity/.test(oldStatus), oldStatus.slice(0, 120).replace(/\s+/g, ' '));

  const busy = engine(oldEngine, oldc, ['check', 'Assets/A.unity']);
  check('...and refuses a file this build holds', /busy|locked|newdev|new@x/i.test(busy),
    busy.slice(0, 120).replace(/\s+/g, ' '));

  // A record the old engine has never heard of must survive it writing and pushing.
  // LockService is module-level and its workers are shared, so it is disposed ONCE at the
  // very end - disposing per version left the next one waiting on a worker that was gone.
  const { LockService } = require('../src/main/lock-service.js');
  return LockService.announceRemoteMove(newc, 'https://gitlab.com/team/moved.git')
    .catch((e) => ({ ok: false, error: String(e && e.message) }))
    .then(async (ann) => {
      check('this build can announce a move', ann && ann.ok === true, JSON.stringify(ann).slice(0, 120));
      // Now the OLD engine writes and pushes through the same registry.
      engine(oldEngine, oldc, ['sync']);
      engine(oldEngine, oldc, ['claim', 'Assets/B.unity']);
      engine(oldEngine, oldc, ['release', 'Assets/B.unity']);
      engine(oldEngine, oldc, ['sync']);
      // Read what is actually on the REMOTE, not a local cache.
      quietGit(newc, ['fetch', '-q', 'origin', '+refs/heads/claude-connector:refs/remotes/origin/claude-connector']);
      const surv = quietGit(newc, ['cat-file', '-p', 'refs/remotes/origin/claude-connector:settings/remote-move.json']);
      check('a record the old build cannot read SURVIVES its write+push',
        surv.ok && /moved\.git/.test(surv.out), surv.out.replace(/\s+/g, '').slice(0, 90));

      const stillClaimed = engine(NEW_ENGINE, newc, ['status']);
      check('...and the claims are still there afterwards', /A\.unity/.test(stillClaimed),
        stillClaimed.slice(0, 120).replace(/\s+/g, ' '));
    });
}

async function main() {
  const arg = process.argv[2];
  const tags = releasedTags();
  if (!tags.length) { console.log('no v* tags in this checkout - nothing to compare against'); return; }
  let wanted;
  if (arg && /^v/.test(arg)) wanted = [arg];
  else wanted = tags.slice(0, Math.max(1, parseInt(arg, 10) || 3));

  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gc-xver-'));
  // LockService workers are intentionally unref'd in production so they never delay app
  // shutdown. A pending Promise alone does not keep Node alive, though, which let this test
  // exit 0 halfway through the first version while announceRemoteMove was still in flight.
  // Keep the test process alive until every awaited interop check and teardown completes.
  const keepAlive = setInterval(() => {}, 1000);
  console.log('cross-version interop against: ' + wanted.join(', '));
  try {
    for (const tag of wanted) {
      try { await runForTag(tag, tmp); }
      catch (e) { check(`${tag}: the run completed`, false, String(e && e.message).slice(0, 140)); }
    }
  } finally {
    try {
      const { dispose } = require('../src/main/lock-service.js');
      await dispose();
    } catch { /* worker teardown is not what this test judges */ }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* windows holds handles */ }
    clearInterval(keepAlive);
  }

  console.log('');
  if (FAIL) {
    console.log('FAILURES:');
    for (const f of fails) console.log('  - ' + f);
    console.log(`\nXVERSION FAILED: ${PASS} passed, ${FAIL} failed`);
    process.exit(1);
  }
  console.log(`XVERSION OK: ${PASS} passed, 0 failed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
