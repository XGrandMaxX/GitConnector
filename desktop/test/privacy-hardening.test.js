#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let passed = 0;
function check(name, value, detail = '') {
  if (!value) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  passed++;
  console.log('  ✓ ' + name);
}
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return (r.stdout || '').trim();
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

(async () => {
  const config = require('../../scripts/config');
  const avatars = require('../src/main/avatars');
  const appSettings = require('../src/main/app-settings');
  const { readTokenProblem } = require('../build/upload-gitlab');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-privacy-'));
  const remote = path.join(tmp, 'remote.git');
  const repo = path.join(tmp, 'repo');
  git(tmp, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(tmp, ['clone', '-q', remote, repo]);
  git(repo, ['config', 'user.email', 'privacy@test.invalid']);
  git(repo, ['config', 'user.name', 'Privacy Test']);

  const defaults = config.defaults(repo, { lazy: true });
  check('online local-change coordination is automatic', defaults.autoClaimLocalChanges === true);
  check('eligible new files are coordinated by default without an opt-in', defaults.autoClaimNewFiles === true && !('autoClaimNewFilesConsent' in defaults));
  check('working-copy preview sharing defaults off', defaults.publishWorkingCopy === false);
  check('sharing file contents still requires explicit consent', defaults.publishWorkingCopyConsent === false);
  // An account key saved by an old version must leave the disk, not only the settings screen.
  const settingsDir = path.join(tmp, 'user-data');
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(path.join(settingsDir, 'app-settings.json'), JSON.stringify({ gitlabTokens: { 'gitlab.example': 'demo' }, language: 'ru' }));
  appSettings.init(settingsDir);
  check('commit-email avatar lookup defaults off', appSettings.get().avatarsEnabled === false);
  check('a key stored by an old version is deleted from the settings file', appSettings.get().language === 'ru' &&
    !fs.readdirSync(settingsDir).some(name => fs.readFileSync(path.join(settingsDir, name), 'utf8').includes('gitlabTokens')));

  check('HTTP remotes with inline credentials are rejected',
    /credentials/i.test(config.urlProblem('https://oauth2:glpat-not-a-real-token@gitlab.example/team/repo.git')));
  check('legacy configured credentials are redacted before display or sharing',
    config.redactRemoteCredentials('https://oauth2:secret@gitlab.example/team/repo.git') ===
      'https://gitlab.example/team/repo.git');
  check('normal SSH identity remains valid', config.urlProblem('git@gitlab.example:team/repo.git') === '');
  check('an SSH password is still rejected as an embedded credential',
    /credentials/i.test(config.urlProblem('ssh://git:secret@gitlab.example/team/repo.git')));

  check('avatar lookup follows an HTTPS repository host',
    avatars.remoteHost('https://gitlab.example/team/repo.git') === 'gitlab.example');
  check('avatar lookup follows an SSH repository host',
    avatars.remoteHost('git@git.internal:team/repo.git') === 'git.internal');
  check('local repositories have no avatar lookup host', avatars.remoteHost('/srv/repo.git') === '');

  check('a PAT is forbidden as an embedded read credential',
    /must be a read-only deploy token/i.test(readTokenProblem(`glpat-${'a'.repeat(24)}`)));
  check('a read-only deploy token shape is accepted', readTokenProblem(`gldt-${'a'.repeat(24)}`) === null);

  write(path.join(repo, 'src', 'Preview.cs'), 'class Preview {}\n');
  write(path.join(repo, 'src', 'Unsafe.cs'), 'class Unsafe {}\n');
  write(path.join(repo, 'config', 'credentials.txt'), 'placeholder\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'base']);
  git(repo, ['push', '-q', 'origin', 'main']);

  write(path.join(repo, 'src', 'Preview.cs'), 'class Preview { void Safe() {} }\n');
  write(path.join(repo, 'src', 'Unsafe.cs'), `const string client_secret = "${'z'.repeat(32)}";\n`);
  write(path.join(repo, 'config', 'credentials.txt'), `api_key=${'x'.repeat(32)}\n`);
  write(path.join(repo, 'Draft.cs'), 'class UntrackedDraft {}\n');

  let wip = require('../src/main/wip');
  check('ordinary tracked source is eligible for preview', wip.publishable(repo, 'src/Preview.cs'));
  check('credential-like paths are ineligible', !wip.publishable(repo, 'config/credentials.txt'));
  check('credential-like content is ineligible even under an ordinary name',
    wip.containsLikelySecret(Buffer.from(`client_secret=${'z'.repeat(32)}`)) &&
      !wip.publishable(repo, 'src/Unsafe.cs'));

  const owner = 'Privacy User#abc12345';
  const result = await wip.publish(repo, owner, [
    { path: 'src/Preview.cs' },
    { path: 'src/Unsafe.cs' },
    { path: 'config/credentials.txt' },
    { path: 'Draft.cs' },
  ], 'origin', 'main');
  check('only one safe preview ref is published', result.ok && result.pushed === 1, JSON.stringify(result));
  const refs = git(repo, ['ls-remote', '--refs', 'origin', `${wip.REF_ROOT}/*`]);
  check('the safe tracked source has a WIP ref', refs.includes(wip.refFor(owner, 'src/Preview.cs')), refs);
  check('the tracked credential file has no WIP ref', !refs.includes(wip.refFor(owner, 'config/credentials.txt')), refs);
  check('the tracked source containing a likely credential has no WIP ref',
    !refs.includes(wip.refFor(owner, 'src/Unsafe.cs')), refs);
  check('the untracked source file has no WIP ref', !refs.includes(wip.refFor(owner, 'Draft.cs')), refs);
  check('an accepted publication writes the restart cleanup ledger',
    fs.existsSync(path.join(repo, wip.LEDGER_REL)));

  // Simulate a process restart: module memory is gone, only the local ledger remains.
  delete require.cache[require.resolve('../src/main/wip')];
  wip = require('../src/main/wip');
  const restarted = await wip.publish(repo, owner, [], 'origin', 'main');
  check('a restarted client withdraws a ref for a claim that disappeared', restarted.ok && restarted.pushed === 1,
    JSON.stringify(restarted));
  check('no WIP refs remain after restart reconciliation',
    git(repo, ['ls-remote', '--refs', 'origin', `${wip.REF_ROOT}/*`]) === '');

  // Explicitly disabling preview sharing takes the same ledger-backed cleanup route.
  await wip.publish(repo, owner, [{ path: 'src/Preview.cs' }], 'origin', 'main');
  const renamedOwner = 'Renamed Privacy User#def67890';
  const renamed = await wip.publish(repo, renamedOwner, [{ path: 'src/Preview.cs' }], 'origin', 'main');
  const renamedRefs = git(repo, ['ls-remote', '--refs', 'origin', `${wip.REF_ROOT}/*`]);
  check('renaming the local identity retires the old owner namespace', renamed.ok &&
    !renamedRefs.includes(wip.refFor(owner, 'src/Preview.cs')) &&
    renamedRefs.includes(wip.refFor(renamedOwner, 'src/Preview.cs')), renamedRefs);
  const withdrawn = await wip.withdraw(repo, renamedOwner, 'origin');
  check('disabling preview sharing withdraws owned refs', withdrawn.ok && withdrawn.pushed === 1,
    JSON.stringify(withdrawn));
  check('disable cleanup leaves no WIP refs',
    git(repo, ['ls-remote', '--refs', 'origin', `${wip.REF_ROOT}/*`]) === '');

  console.log(`\nALL PASS: ${passed} passed`);
})().catch((err) => {
  console.error(err && err.stack || err);
  process.exitCode = 1;
});
