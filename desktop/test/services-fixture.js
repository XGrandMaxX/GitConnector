'use strict';

// Shared by the services suites: headless checks of the desktop app's main-process services
// (git-service, repo-manager, lock-service) against real temporary repositories. Each suite
// gets its own remote and clone, so the suites run side by side.
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gitSvc = require('../src/main/git-service');
const { RepoManager } = require('../src/main/repo-manager');
const { core: LockService } = require('../src/main/lock-core');
const eng = require('../src/main/engine');

let PASS = 0, FAIL = 0;
const fails = [];
/** git with something on stdin - mktree and hash-object need it. */
function sh(cmd, args, cwd, input) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', input });
  return (r.stdout || '').trim();
}

function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return (r.stdout || '').trim();
}
function write(p, c) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); }
function enableAutoClaim(repo) {
  if (!LockService.getConfig(repo).autoClaimLocalChanges || !LockService.getConfig(repo).autoClaimNewFiles) throw Error('Automatic online coordination must not require a setting');
}
/** Runs one suite in a fresh folder with a remote and a clone holding one pushed commit. */
async function run(body) {
  process.exitCode = 1; // a suite that dies or stalls before its summary is not a pass
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gcd-test-'));
  const remote = path.join(tmp, 'remote.git');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
  const repo = path.join(tmp, 'work');
  git(tmp, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.email', 'dev@x']);
  git(repo, ['config', 'user.name', 'dev']);
  write(path.join(repo, 'src', 'a.js'), 'export const a = 1;\n');
  write(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  git(repo, ['push', '-q', 'origin', 'main']);
  await body({ tmp, remote, repo });
  console.log(`\n${FAIL === 0 ? 'ALL PASS' : 'FAILURES'}: ${PASS} passed, ${FAIL} failed`);
  if (FAIL) { for (const f of fails) console.log('  - ' + f); console.log('workdir:', tmp); }
  else { process.exitCode = 0; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} }
}

module.exports = { spawn, spawnSync, fs, os, path, gitSvc, RepoManager, LockService, eng, sh, check, git, write, enableAutoClaim, run };
