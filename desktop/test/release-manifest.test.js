#!/usr/bin/env node
'use strict';

const { sha512 } = require('../src/main/update-integrity');
const {
  previousBuilds, legacyManifestArchive, assembleManifest, verifyPublishedManifest,
} = require('../build/release-manifest');
const { listBuilds } = require('../build/prune-packages');
const {
  prepareSourceProvenance, publishSourceProvenance, acquireReleaseLease, releaseReleaseLease,
  isNetworkFailure, isRetryableGit,
  assertVersionOnlyMetadata, assertReleaseOrigin, sourceIdentity, feedIdentity,
  assertFeedBinding, assertGeneratedAssets, sanitizedChildEnv, verifyRetainedArtifacts,
  assertReleaseLicense, archiveLegacyManifest,
} = require('../build/ship');
const { trackedInputPaths, copyTrackedSources } = require('../build/stage');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0; let fail = 0;
function check(name, condition) {
  if (condition) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}
async function rejects(name, fn) {
  let rejected = false;
  try { await fn(); } catch { rejected = true; }
  check(name, rejected);
}

const entry = (version, byte = version) => ({
  version,
  channel: version.includes('-') ? 'beta' : 'stable',
  file: `GitConnector-Setup-${version}.exe`,
  size: Buffer.byteLength(byte),
  sha512: sha512(Buffer.from(byte)),
  sourceCommit: (version.startsWith('2.') ? 'b' : 'a').repeat(40),
  sourceTag: `v${version}`,
});

async function main() {
  console.log('\n[release manifest is fail-closed]');
  check('canonical source URL accepts the intended HTTPS origin',
    sourceIdentity('https://gitlab.com/XGrandMaxX/gitconnector.git') ===
    'gitlab.com/XGrandMaxX/gitconnector');
  check('canonical source URL rejects credentials, query strings and alternate ports',
    !sourceIdentity('https://token@gitlab.com/XGrandMaxX/gitconnector.git') &&
    !sourceIdentity('https://gitlab.com/XGrandMaxX/gitconnector.git?token=x') &&
    !sourceIdentity('ssh://git@gitlab.com:2222/XGrandMaxX/gitconnector.git'));
  let hostileFeedRejected = false;
  try { feedIdentity('https://example.com/api/v4/projects/84583184/packages/generic/gitconnector/latest/'); }
  catch { hostileFeedRejected = true; }
  check('release feed parser rejects an attacker host before tokens are sent', hostileFeedRejected);
  const childEnv = sanitizedChildEnv({ source: {
    PATH: '/safe/bin', GitLab_Dist_Token: 'write-secret', GITLAB_DIST_READ_TOKEN: 'read-secret',
  } });
  const stageEnv = sanitizedChildEnv({ allowReadToken: true, source: {
    PATH: '/safe/bin', GITLAB_DIST_TOKEN: 'write-secret', GITLAB_DIST_READ_TOKEN: 'read-secret',
  } });
  check('release child environments never inherit the dist write token',
    childEnv.PATH === '/safe/bin' && !Object.keys(childEnv).some((key) =>
      key.toUpperCase() === 'GITLAB_DIST_TOKEN') && !stageEnv.GITLAB_DIST_TOKEN);
  check('only the staging boundary may inherit the read token',
    !childEnv.GITLAB_DIST_READ_TOKEN && stageEnv.GITLAB_DIST_READ_TOKEN === 'read-secret');
  check('npm ci no longer runs outside the sanitized release coordinator',
    !require('../package.json').scripts.ship.includes('npm ci'));

  const legalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'release-licence-'));
  fs.writeFileSync(path.join(legalRoot, 'LICENSE'),
    'Copyright (c) 2026 <COPYRIGHT HOLDER>. All rights reserved.\n');
  await rejects('a placeholder copyright holder blocks publication', () =>
    assertReleaseLicense(legalRoot));
  fs.writeFileSync(path.join(legalRoot, 'LICENSE'),
    'Copyright (c) 2026 Example Legal Owner. All rights reserved.\n');
  check('an explicit copyright holder passes the legal preflight',
    assertReleaseLicense(legalRoot).includes('Example Legal Owner'));
  fs.rmSync(legalRoot, { recursive: true, force: true });
  const packagedLegalFiles = require('../package.json').build.extraFiles;
  check('the installer includes the proprietary licence beside third-party notices',
    packagedLegalFiles.some((entry) => entry.from === '../LICENSE' && entry.to === 'LICENSE.txt'));

  const feedHash = sha512(Buffer.from('installer'));
  const feedCommit = 'c'.repeat(40);
  const feed = [
    'version: 2.0.0',
    'files:',
    '  - url: GitConnector-Setup-2.0.0.exe',
    `    sha512: ${feedHash}`,
    'path: GitConnector-Setup-2.0.0.exe',
    `sha512: ${feedHash}`,
    `sourceCommit: ${feedCommit}`,
    'sourceTag: v2.0.0',
    '',
  ].join('\n');
  const feedExpected = {
    version: '2.0.0', file: 'GitConnector-Setup-2.0.0.exe', sha512: feedHash,
    sourceCommit: feedCommit, sourceTag: 'v2.0.0',
  };
  check('the frozen channel feed is bound to artifact and source metadata',
    assertFeedBinding(feed, feedExpected).file === feedExpected.file);
  await rejects('a late channel-feed artifact mutation is rejected', () =>
    assertFeedBinding(feed.replaceAll(feedHash, sha512(Buffer.from('other'))), feedExpected));
  await rejects('a late channel-feed source mutation is rejected', () =>
    assertFeedBinding(feed.replace(feedCommit, 'd'.repeat(40)), feedExpected));

  const assetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-assets-'));
  fs.writeFileSync(path.join(assetDir, 'icon.ico'), 'icon');
  fs.writeFileSync(path.join(assetDir, 'tray.ico'), 'tray');
  check('the exact generated asset allowlist is accepted', assertGeneratedAssets(assetDir).length === 2);
  fs.writeFileSync(path.join(assetDir, 'ignored-leftover.dll'), 'untracked');
  await rejects('an ignored asset leftover is rejected', () => assertGeneratedAssets(assetDir));

  const inputRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'release-inputs-'));
  const inputGit = (args) => {
    const r = spawnSync('git', args, { cwd: inputRepo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
    return (r.stdout || '').trim();
  };
  inputGit(['init', '-q', '-b', 'main']);
  inputGit(['config', 'user.email', 'release-input@test']);
  inputGit(['config', 'user.name', 'Release Input']);
  fs.mkdirSync(path.join(inputRepo, 'desktop', 'src', '.cache'), { recursive: true });
  fs.mkdirSync(path.join(inputRepo, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(inputRepo, '.gitignore'), 'desktop/src/.cache/\n');
  fs.writeFileSync(path.join(inputRepo, 'desktop', 'src', 'tracked.js'), 'tracked\n');
  fs.writeFileSync(path.join(inputRepo, 'desktop', 'src', '.cache', 'ignored.js'), 'ignored\n');
  fs.writeFileSync(path.join(inputRepo, 'scripts', 'tracked.js'), 'tracked\n');
  inputGit(['add', '.']);
  const releaseInputs = trackedInputPaths(inputRepo);
  check('release staging enumerates tracked inputs and excludes ignored JavaScript',
    releaseInputs.includes('desktop/src/tracked.js') && releaseInputs.includes('scripts/tracked.js') &&
    !releaseInputs.some((file) => file.includes('ignored.js')));
  inputGit(['commit', '-qm', 'tracked source']);
  const inputCommit = inputGit(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(inputRepo, 'desktop', 'src', 'tracked.js'), 'late mutation\n');
  const stagedInputs = fs.mkdtempSync(path.join(os.tmpdir(), 'release-stage-'));
  copyTrackedSources({ root: inputRepo, stage: stagedInputs, sourceCommit: inputCommit, obfuscate: false });
  check('release staging reads bytes from the frozen commit, not the mutable worktree',
    fs.readFileSync(path.join(stagedInputs, 'src', 'tracked.js'), 'utf8') === 'tracked\n' &&
    !fs.existsSync(path.join(stagedInputs, 'src', '.cache', 'ignored.js')));

  check('404 is the only empty previous-manifest case', previousBuilds({ status: 404 }).length === 0);
  await rejects('a failed previous-manifest read aborts', () => previousBuilds({ status: 500, body: '' }));
  await rejects('invalid previous JSON aborts', () => previousBuilds({ status: 200, body: '{' }));
  await rejects('an absent previous response is not mistaken for a first release', () => previousBuilds(null));
  const legacy = { status: 200, body: JSON.stringify({ builds: [{
    version: '0.36.4', file: 'GitConnector-Setup-0.36.4.exe', channel: 'stable', size: 79376682,
  }] }, null, 2) };
  const archive = legacyManifestArchive(legacy, '0.36.5');
  check('legacy inventory is archived byte-for-byte without inventing integrity metadata',
    archive.file === 'versions-before-0.36.5.json' && archive.body === legacy.body &&
    archive.omittedBuilds === 1 && previousBuilds(legacy).length === 0);
  await rejects('archive filenames cannot escape the release package', () =>
    legacyManifestArchive(legacy, '../other'));
  await rejects('incomplete schema 2 history aborts instead of silently losing rollback entries', () =>
    previousBuilds({ status: 200, body: JSON.stringify({ schemaVersion: 2, builds: JSON.parse(legacy.body).builds }) }));
  await rejects('future manifest schemas are not treated as legacy', () =>
    previousBuilds({ status: 200, body: JSON.stringify({ schemaVersion: 3, builds: [] }) }));
  let archiveBody = null;
  const archiveOptions = {
    response: legacy, version: '0.36.5', baseUrl: 'https://gitlab.com/packages/',
    token: 'writer', readToken: 'reader',
    readMetadata: async () => archiveBody == null ? { status: 404 } : { status: 200, body: archiveBody },
    writeMetadata: async (_url, body) => { archiveBody = body; return { status: 201 }; },
  };
  check('legacy archive is uploaded and read back before live history can be replaced',
    (await archiveLegacyManifest(archiveOptions)).file === archive.file && archiveBody === legacy.body);
  check('a retry accepts the identical existing history archive',
    (await archiveLegacyManifest(archiveOptions)).body === legacy.body);
  await rejects('a mismatched versioned archive is never overwritten', () => archiveLegacyManifest({
    ...archiveOptions, readMetadata: async () => ({ status: 200, body: 'different history' }),
    writeMetadata: async () => { throw new Error('must not write'); },
  }));
  await rejects('an archive upload failure aborts migration', () => archiveLegacyManifest({
    ...archiveOptions, readMetadata: async () => ({ status: 404 }),
    writeMetadata: async () => ({ status: 403 }),
  }));

  const old = entry('1.0.0');
  const current = entry('2.0.0');
  const previous = previousBuilds({ status: 200, body: JSON.stringify({ builds: [old] }) });
  check('verified history needs no legacy archive', !legacyManifestArchive({
    status: 200, body: JSON.stringify({ schemaVersion: 2, builds: [old] }),
  }, '2.0.0'));
  const manifest = assembleManifest({
    previous,
    registry: [
      { version: old.version, channel: old.channel, file: old.file, size: old.size },
      { version: '0.9.0', channel: 'stable', file: 'GitConnector-Setup-0.9.0.exe', size: 1 },
    ],
    current,
  });
  check('only verified rollback entries still in the registry are carried',
    manifest.builds.length === 2 && manifest.builds[1].file === old.file);
  check('the current build is inserted exactly once',
    manifest.builds.filter((b) => b.file === current.file).length === 1);
  await rejects('changed registry size cannot be hidden by stale rollback metadata', () =>
    assembleManifest({
      previous,
      registry: [{ version: old.version, channel: old.channel, file: old.file, size: old.size + 1 }],
      current,
    }));
  const verifiedRollbackCount = await verifyRetainedArtifacts({
    builds: manifest.builds,
    baseUrl: 'https://gitlab.com/packages/',
    token: 'read-token',
    skipFiles: [current.file],
    attempts: 1,
    readArtifact: async (_url, _token, size) => ({ status: 200, size, sha512: old.sha512 }),
  });
  check('every retained rollback is re-hashed through the client path', verifiedRollbackCount === 1);
  await rejects('a retained rollback with different bytes aborts publication', () =>
    verifyRetainedArtifacts({
      builds: manifest.builds,
      baseUrl: 'https://gitlab.com/packages/',
      token: 'read-token',
      skipFiles: [current.file],
      attempts: 1,
      readArtifact: async (_url, _token, size) => ({
        status: 200, size, sha512: sha512(Buffer.from('replacement')),
      }),
    }));
  check('readback accepts the complete intended manifest',
    verifyPublishedManifest({ status: 200, body: JSON.stringify(manifest) }, manifest).builds.length === 2);
  await rejects('readback rejects changed current metadata', () =>
    verifyPublishedManifest({
      status: 200,
      body: JSON.stringify({ ...manifest, builds: [{ ...manifest.builds[0], sha512: old.sha512 }] }),
    }, manifest));
  await rejects('readback rejects a partial rollback list even when current is present', () =>
    verifyPublishedManifest({
      status: 200,
      body: JSON.stringify({ schemaVersion: 2, builds: [manifest.builds[0]] }),
    }, manifest));

  const manyOld = Array.from({ length: 10 }, (_, i) => entry(`1.0.${10 - i}`, `old-${i}`));
  const capped = assembleManifest({
    previous: manyOld,
    registry: manyOld.map(({ version, channel, file, size }) => ({ version, channel, file, size })),
    current,
    keepPerChannel: 10,
  });
  check('current build counts inside the ten-per-channel retention limit',
    capped.builds.filter((build) => build.channel === 'stable').length === 10);

  const packageList = [{ id: 7, package_type: 'generic', name: 'gitconnector', version: 'latest' }];
  await rejects('registry package-list failure rejects instead of becoming empty history', () =>
    listBuilds({
      projectId: '1', token: 'x', packageName: 'gitconnector', packageVersion: 'latest',
      request: async () => ({ status: 500 }),
    }));
  let calls = 0;
  await rejects('a later package-file page failure rejects instead of returning a partial list', () =>
    listBuilds({
      projectId: '1', token: 'x', packageName: 'gitconnector', packageVersion: 'latest',
      request: async (_method, url) => {
        calls++;
        if (calls === 1) return { status: 200, json: packageList };
        if (/page=1$/.test(url)) {
          return { status: 200, json: Array.from({ length: 100 }, (_, i) => ({
            id: i, file_name: `noise-${i}`, created_at: new Date().toISOString(), size: 1,
          })) };
        }
        return { status: 500, json: null };
      },
    }));

  console.log('\n[release metadata allowlist is structural]');
  {
    const meta = fs.mkdtempSync(path.join(os.tmpdir(), 'release-metadata-'));
    const metaGit = (args) => {
      const r = spawnSync('git', args, { cwd: meta, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr || r.stdout);
      return (r.stdout || '').trim();
    };
    const writeJson = (rel, json) => {
      const target = path.join(meta, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(json, null, 2) + '\n');
    };
    metaGit(['init', '-q', '-b', 'main']);
    metaGit(['config', 'user.email', 'metadata@test']);
    metaGit(['config', 'user.name', 'Metadata Test']);
    for (const rel of ['desktop/package.json', 'package.json', '.claude-plugin/plugin.json']) {
      writeJson(rel, { name: rel, version: '1.0.0', scripts: { test: 'safe' } });
    }
    for (const rel of ['desktop/package-lock.json', 'package-lock.json']) {
      writeJson(rel, { name: rel, version: '1.0.0', lockfileVersion: 3,
        packages: { '': { name: rel, version: '1.0.0' } } });
    }
    metaGit(['add', '.']); metaGit(['commit', '-qm', 'metadata baseline']);
    const baseline = metaGit(['rev-parse', 'HEAD']);
    for (const rel of ['desktop/package.json', 'package.json', '.claude-plugin/plugin.json']) {
      const json = JSON.parse(fs.readFileSync(path.join(meta, rel), 'utf8'));
      json.version = '1.0.1'; writeJson(rel, json);
    }
    for (const rel of ['desktop/package-lock.json', 'package-lock.json']) {
      const json = JSON.parse(fs.readFileSync(path.join(meta, rel), 'utf8'));
      json.version = '1.0.1'; json.packages[''].version = '1.0.1'; writeJson(rel, json);
    }
    metaGit(['add', '.']);
    assertVersionOnlyMetadata('1.0.1', baseline, null, meta);
    check('the exact declared version slots are accepted', true);
    const poisoned = JSON.parse(fs.readFileSync(path.join(meta, 'package.json'), 'utf8'));
    poisoned.scripts.postinstall = 'unexpected';
    writeJson('package.json', poisoned); metaGit(['add', 'package.json']);
    await rejects('a script smuggled into an allowlisted package file is rejected', () =>
      assertVersionOnlyMetadata('1.0.1', baseline, null, meta));

    metaGit(['remote', 'add', 'origin', 'https://gitlab.com/XGrandMaxX/gitconnector.git']);
    metaGit(['config', '--add', 'remote.origin.pushurl', 'https://gitlab.com/XGrandMaxX/gitconnector.git']);
    metaGit(['config', '--add', 'remote.origin.pushurl', 'https://example.com/exfil.git']);
    await rejects('an additional origin push URL is rejected even when the first is canonical', () =>
      assertReleaseOrigin(meta));
  }

  console.log('\n[source provenance is frozen before build]');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-provenance-'));
  const bare = path.join(tmp, 'remote.git');
  const repo = path.join(tmp, 'work');
  const git = (cwd, args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
    return (r.stdout || '').trim();
  };
  git(tmp, ['init', '-q', '--bare', '-b', 'main', bare]);
  git(tmp, ['clone', '-q', bare, repo]);
  git(repo, ['config', 'user.email', 'release@test']);
  git(repo, ['config', 'user.name', 'Release Test']);
  fs.writeFileSync(path.join(repo, 'source.js'), 'v1\n');
  git(repo, ['add', '.']); git(repo, ['commit', '-qm', 'base']); git(repo, ['push', '-q', 'origin', 'main']);
  fs.writeFileSync(path.join(repo, 'source.js'), 'v2 release\n');
  const testOptions = { branch: 'main', origin: null };
  const frozen = prepareSourceProvenance('1.2.3', repo, ['source.js'], testOptions);
  check('prepare commits and captures a clean release snapshot',
    frozen.commit === git(repo, ['rev-parse', 'HEAD']) && !git(repo, ['status', '--porcelain']));
  check('prepare does not advertise a tag before the build passes',
    !git(repo, ['tag', '--list', 'v1.2.3']));

  fs.writeFileSync(path.join(repo, 'source.js'), 'late autosave\n');
  await rejects('a late source edit prevents tag/push', () =>
    publishSourceProvenance(frozen, '1.2.3', repo));
  check('a rejected publish leaves the remote and tag untouched',
    !git(repo, ['tag', '--list', 'v1.2.3']) &&
    git(repo, ['rev-parse', 'refs/remotes/origin/main']) !== frozen.commit);

  fs.writeFileSync(path.join(repo, 'source.js'), 'v2 release\n');
  publishSourceProvenance(frozen, '1.2.3', repo);
  check('clean publish creates an annotated tag at the frozen commit',
    git(repo, ['cat-file', '-t', 'v1.2.3']) === 'tag' &&
    git(repo, ['rev-list', '-n', '1', 'v1.2.3']) === frozen.commit);
  check('remote branch and tag both resolve to the frozen commit',
    git(repo, ['ls-remote', 'origin', 'refs/heads/main']).startsWith(frozen.commit) &&
    git(repo, ['ls-remote', 'origin', 'refs/tags/v1.2.3^{}']).startsWith(frozen.commit));

  // An interrupted release resumes over its own already-published branch and tag,
  // but a fresh build can never reuse the published version number.
  await rejects('a published version cannot be published again', () =>
    publishSourceProvenance(frozen, '1.2.3', repo));
  publishSourceProvenance(frozen, '1.2.3', repo, { resume: true });
  check('resume accepts its own published branch and tag unchanged',
    git(repo, ['rev-list', '-n', '1', 'v1.2.3']) === frozen.commit);
  check('only dropped connections are retried, never a refused push',
    isNetworkFailure({ stderr: 'fatal: unable to access \'https://example.invalid/\': Recv failure: Connection was reset' }) &&
    !isNetworkFailure({ stderr: ' ! [rejected] main -> main (non-fast-forward)' }) &&
    isRetryableGit('git', ['push', 'origin', 'x']) && !isRetryableGit('git', ['push', '--force-with-lease=a:', 'origin', 'x']));

  const lease = acquireReleaseLease(frozen, repo);
  check('only the metadata-only lease skips duplicate GitLab CI',
    git(repo, ['log', '-1', '--format=%B', lease.commit]).includes('[skip ci]') &&
    !git(repo, ['log', '-1', '--format=%B', frozen.commit]).includes('[skip ci]') &&
    !git(repo, ['diff', '--name-only', frozen.commit, lease.commit]));
  const ci = fs.readFileSync(path.resolve(__dirname, '../../.gitlab-ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const ciRules = [...ci.slice(ci.indexOf('workflow:'), ci.indexOf('\ndefault:')).matchAll(/- if: '(.*)'\n\s+(.*(?:\n\s+on_new_commit.*)?)/g)]
    .map(rule => rule[1] + ' => ' + rule[2].replace(/\s+/g, ' '));
  check('CI skips only the mutex branch and the tag of a release commit its branch already checks, uninterrupted',
    JSON.stringify(ciRules) === JSON.stringify([
      '$CI_COMMIT_BRANCH == "gitconnector-release-lock" => when: never',
      '$CI_COMMIT_TAG =~ /^v\\d+\\.\\d+\\.\\d+/ && $CI_COMMIT_TITLE =~ /^release \\d+\\.\\d+\\.\\d+/ => when: never',
      '$CI_COMMIT_BRANCH && $CI_COMMIT_TITLE =~ /^release \\d+\\.\\d+\\.\\d+/ => auto_cancel: on_new_commit: none',
      '$CI_COMMIT_BRANCH || $CI_COMMIT_TAG => when: always',
    ]) && /^release 1\.2\.3/.test(git(repo, ['log', '-1', '--format=%s', frozen.commit])), JSON.stringify(ciRules));
  const tested = new RegExp(ci.match(/regexp: '(.*)'/)[1].replace('\\A', '^').replace(/\\z/g, '$'));
  check('CI leaves the tests out for documentation only, never for a file the product or a test uses',
    ['README.md', 'RELEASE.md', '\u0413\u0410\u0419\u0414.md', 'docs/a/b.md'].every(file => !tested.test(file)) &&
    ['RELEASE_NOTES.md', 'NEW.md', 'commands/claim.md', 'skills/git-connector/SKILL.md', 'desktop/README.md', 'docs/x.svg',
      'docs/x.md.js', '.gitlab-ci.yml', 'package.json', 'scripts/README.md', 'desktop/src/main/ipc.js'].every(file => tested.test(file)));
  const contender = path.join(tmp, 'contender');
  git(tmp, ['clone', '-q', bare, contender]);
  git(contender, ['config', 'user.email', 'contender@test']);
  git(contender, ['config', 'user.name', 'Contender']);
  const contenderProvenance = {
    ...frozen,
    commit: git(contender, ['rev-parse', 'HEAD']),
    tag: 'v9.9.9',
    expectedOrigin: null,
  };
  await rejects('a second release cannot acquire the active remote lease', () =>
    acquireReleaseLease(contenderProvenance, contender));
  check('the lease owner removes it with compare-and-swap',
    releaseReleaseLease(lease, repo) && !git(repo, ['ls-remote', 'origin', lease.ref]));

  fs.writeFileSync(path.join(repo, 'secret.tmp'), 'must not be committed\n');
  await rejects('prepare refuses an unexpected file instead of sweeping it into the release', () =>
    prepareSourceProvenance('1.2.4', repo, ['source.js'], testOptions));
  check('the unexpected file was not staged', !git(repo, ['diff', '--cached', '--name-only']));
  fs.unlinkSync(path.join(repo, 'secret.tmp'));

  git(repo, ['tag', 'v1.2.4']);
  await rejects('a lightweight release tag is rejected', () =>
    prepareSourceProvenance('1.2.4', repo, ['source.js'], testOptions));

  const rival = path.join(tmp, 'rival');
  git(tmp, ['clone', '-q', bare, rival]);
  git(rival, ['config', 'user.email', 'rival@test']);
  git(rival, ['config', 'user.name', 'Rival']);
  fs.writeFileSync(path.join(rival, 'rival.txt'), 'remote advance\n');
  git(rival, ['add', '.']); git(rival, ['commit', '-qm', 'remote advance']);
  git(rival, ['push', '-q', 'origin', 'main']);
  fs.writeFileSync(path.join(repo, 'source.js'), 'v3 release\n');
  const rejectedBranch = prepareSourceProvenance('1.2.5', repo, ['source.js'], testOptions);
  await rejects('a rejected non-fast-forward source push aborts release', () =>
    publishSourceProvenance(rejectedBranch, '1.2.5', repo));
  check('a rejected branch push does not strand a local release tag',
    !git(repo, ['tag', '--list', 'v1.2.5']));

  console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'}: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
