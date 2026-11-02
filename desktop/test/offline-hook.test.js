'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const mode = require('../../scripts/coordination-mode');
const hooks = require('../src/main/git-hooks');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-offline-hook-'));
const repo = path.join(temporary, 'repo'), home = path.join(temporary, 'home');
fs.mkdirSync(repo); fs.mkdirSync(home);
const local = mode.createMode(path.join(home, '.gitconnector-desktop'));
let passed = 0;
function check(condition, message) { assert(condition, message); passed++; }
function run(args, input, overrides = {}) {
  // Commits execute the real content-integrity and coordination subprocesses.
  // A 5s fixture watchdog killed healthy Windows hooks before their verdict.
  // Keep the short setup-command watchdog and every protection assertion.
  const timeout = args[0] === 'commit' ? 30000 : 5000;
  return cp.spawnSync('git', args, { cwd: repo, input, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 65536,
    env: { ...process.env, USERPROFILE: home, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'empty'), ...overrides } });
}
function git(args, input, overrides) {
  const result = run(args, input, overrides); assert.strictEqual(result.status, 0, result.stderr); return result.stdout.trim();
}
(async () => {
  git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'Offline hook fixture']); git(['config', 'user.email', 'offline@example.invalid']);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'initial\n'); git(['add','file.txt']); git(['commit','-qm','initial']);
  const body = fs.readFileSync(path.resolve(__dirname, '../../scripts/hooks/pre-commit'), 'utf8').replace(/\r\n/g, '\n');
  const beforeIntegrity = body.replace('# Also reject residual conflict markers in the actual index before any opt-outs.\n', '')
    .replace('#   * After the content-integrity check, coordination FAILS OPEN. No registry or\n#     network, an unreadable coordination index or a missing coordination tool - the',
      '#   * It FAILS OPEN. No registry, no network, an unreadable index, a missing tool - the')
    .replace(/\n# Content integrity[\s\S]*?(?=\n# The app sets an explicit mode)/, '');
  check(require('crypto').createHash('sha256').update(beforeIntegrity).digest('hex') === '988fa434b8620f7f122b8c389492cf89cf9afedfe25224162ea0d38f1c2234b6',
    'Historical test baseline must match the exact previously shipped hook, not a mutated new hook');
  const previous = beforeIntegrity.replace('git diff --cached --no-renames --name-status', 'git diff --cached --name-status')
    .replace(/\n# Claim protection needs paths,[\s\S]*?# thousands of added\/deleted asset contents\. The parser also accepts explicit R\/C rows\.\n/, '');
  const legacy = previous.replace(/\n# The app sets an explicit mode[\s\S]*?\nfi\n/, '');
  const hookFile = path.join(repo, '.git/hooks/pre-commit'); fs.writeFileSync(hookFile, legacy, { mode: 0o755 });
  check((await hooks.status(repo)).outdated === true, 'The exact shipped legacy hook must be eligible for refresh');
  fs.appendFileSync(hookFile, '\n# local customization\n');
  const customized = fs.readFileSync(hookFile, 'utf8');
  check(!(await hooks.status(repo)).outdated, 'A customized hook must not be eligible for automatic overwrite');
  check(!(await hooks.install(repo, { refreshOnly: true })).ok && fs.readFileSync(hookFile, 'utf8') === customized, 'Automatic refresh must preserve customized hooks');
  fs.writeFileSync(hookFile, legacy);
  const linkedHook = path.join(temporary, 'linked-hook'); fs.linkSync(hookFile, linkedHook);
  check(!(await hooks.install(repo, { refreshOnly: true })).ok && fs.readFileSync(linkedHook, 'utf8') === legacy, 'Automatic refresh must not overwrite hard-linked hook targets');
  fs.unlinkSync(linkedHook);
  check((await hooks.install(repo, { refreshOnly: true })).ok && fs.readFileSync(hookFile, 'utf8').replace(/\r\n/g,'\n') === body, 'Legacy hook must be updated to the offline-aware version');
  fs.writeFileSync(hookFile, previous);
  check((await hooks.status(repo)).outdated === true && (await hooks.install(repo, {refreshOnly:true})).ok,
    'The exact 0.38.2 hook is refreshed for linear path-only checking');
  check(!(await hooks.status(repo)).outdated, 'The new shipped hook is not repeatedly refreshed');
  const blob = git(['hash-object','-w','--stdin'], 'file.txt\tteammate\tfile\tmain\t0\t0\n');
  const index = git(['mktree'], `100644 blob ${blob}\tlocks.tsv\n`);
  const tree = git(['mktree'], `040000 tree ${index}\tindex\n`);
  const tip = git(['commit-tree',tree,'-m','cached coordination fixture']); git(['update-ref','refs/remotes/origin/claude-connector',tip]);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'edited\n'); git(['add','file.txt']);
  const guarded = run(['commit','-qm','must be guarded'], undefined, { GITCONNECTOR_OFFLINE_MODE: '0' });
  check(guarded.status !== 0 && (guarded.stdout + guarded.stderr).includes('claimed by someone else'), 'Online mode must retain pre-commit team protection: ' + JSON.stringify({code:guarded.status,stdout:guarded.stdout.slice(0,600),stderr:guarded.stderr.slice(0,600)}));
  local.setOffline(true);
  git(['commit','-qm','external offline commit'], undefined, { GITCONNECTOR_OFFLINE_MODE: '' });
  check(git(['log','-1','--format=%s']) === 'external offline commit', 'External Git clients must honor the persisted offline preference');
  fs.writeFileSync(path.join(repo, 'file.txt'), 'edited again\n'); git(['add','file.txt']);
  local.setOffline(false);
  git(['commit','-qm','desktop offline commit'], undefined, { GITCONNECTOR_OFFLINE_MODE: '1' });
  check(git(['log','-1','--format=%s']) === 'desktop offline commit', 'Desktop commits must honor the explicit offline environment');
  fs.writeFileSync(path.join(repo,'file.txt'),'<<<<<<< HEAD\nfirst\n=======\nsecond\n>>>>>>> stash\n');git(['add','file.txt']);
  const markers=run(['commit','-qm','must not store markers offline'],undefined,{GITCONNECTOR_OFFLINE_MODE:'1'});
  check(markers.status!==0&&markers.stderr.includes('conflict markers'),'Offline mode disables coordination, not local content-integrity checks');
  console.log(`OFFLINE HOOK: ${passed} passed; online guards retained; customized hooks preserved`);
})().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  assert(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
  fs.rmSync(temporary, { recursive: true, force: true });
});
