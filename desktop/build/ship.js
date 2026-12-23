'use strict';

/**
 * One command to release: verify, build, prove, upload, tag.
 *
 *   npm run ship -- 0.12.0        (or: ship.bat 0.12.0 from the repo root)
 *
 * The step people will want to remove is the mandatory staged smoke test in the middle.
 * Don't. Obfuscation is not deterministic and this pipeline pushes to EVERY install at
 * once. Pass --ask when a visual change also needs a manual installer check.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFileSync, spawn, spawnSync } = require('child_process');
const {
  uploadAll, exists, rangeWorks, authHeader, putText, getText, getSha512,
  tokenProblem,
} = require('./upload-gitlab');

const DESKTOP = path.join(__dirname, '..');
const ROOT = path.join(DESKTOP, '..');
const OUT = path.join(DESKTOP, 'release');
const NOTES = path.join(ROOT, 'RELEASE_NOTES.md');
const RELEASE_COMMIT_PATHS = [
  'desktop/package.json', 'package.json', '.claude-plugin/plugin.json',
  'desktop/package-lock.json', 'package-lock.json', 'desktop/THIRD-PARTY-NOTICES.txt',
];
const RELEASE_BRANCH = 'master';
const RELEASE_SOURCE_ID = 'gitlab.com/XGrandMaxX/gitconnector';
const RELEASE_LEASE_REF = 'refs/heads/gitconnector-release-lock';
const RELEASE_FEED = Object.freeze({
  projectId: '84578514', packageName: 'gitconnector', packageVersion: 'latest',
});

/**
 * Release credentials belong to this coordinator process, not to build tooling.
 * npm lifecycle scripts and electron-builder execute third-party JavaScript, so allowing
 * them to inherit the dist write token would turn any compromised dependency into a
 * package-registry publisher.
 */
function sanitizedChildEnv({ allowReadToken = false, source = process.env } = {}) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'GITLAB_DIST_TOKEN' ||
        (!allowReadToken && upper === 'GITLAB_DIST_READ_TOKEN')) delete env[key];
  }
  return env;
}

// Everything here is invoked as a real executable (node, git) - never through npm/npx.
// On Windows those are .cmd shims, and current Node refuses to spawn a .cmd without a
// shell (EINVAL, a fix for CVE-2024-27980) while spawning it WITH a shell is deprecated
// for argument lists (DEP0190). Calling the tool's own JS entry point sidesteps both.
// A dropped connection must not abort a release that has already spent an hour on its
// checks. Plain fetch/push/ls-remote are idempotent, so they are retried with backoff.
// Lease pushes (--force-with-lease) are not: a lost reply would make the retry look like
// a competing release, so they keep failing fast.
const GIT_RETRY_DELAYS_MS = [5000, 15000, 30000];
function isRetryableGit(cmd, args) {
  return cmd === 'git' && ['fetch', 'push', 'ls-remote'].includes(args[0]) &&
    !args.some((arg) => String(arg).startsWith('--force-with-lease'));
}
// Only transport failures are retried; a rejected push (non-fast-forward, protected
// branch) is a real answer and must abort at once.
const NETWORK_FAILURE = /could not resolve host|unable to access|failed to connect|connection (?:timed out|reset|refused|was aborted)|timed out|rpc failed|early eof|remote end hung up|unexpected disconnect|ssl|tls|gnutls|schannel|econn|etimedout|returned error: 5\d\d|http\/2 stream/i;
function isNetworkFailure(error) {
  return NETWORK_FAILURE.test(String(error && (error.stderr || error.message) || ''));
}
function withGitRetry(cmd, args, action, delays = GIT_RETRY_DELAYS_MS) {
  if (!isRetryableGit(cmd, args)) return action();
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (error) {
      if (attempt >= delays.length || !isNetworkFailure(error)) throw error;
      console.log(`  git ${args[0]} failed; retrying in ${delays[attempt] / 1000}s (${attempt + 1}/${delays.length})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
    }
  }
}
function run(cmd, args, opts = {}) {
  // stdin is deliberately NOT inherited. A child that reads or closes our stdin (the
  // builder does) leaves it at EOF, and the smoke-test prompt then reads an empty line
  // and aborts the release the instant it is printed. Children still write straight to
  // our stdout/stderr, so their progress output is unchanged.
  if (!isRetryableGit(cmd, args)) {
    return execFileSync(cmd, args, { cwd: DESKTOP, stdio: ['ignore', 'inherit', 'inherit'], env: sanitizedChildEnv(), ...opts });
  }
  // Network Git keeps stderr readable so a dropped connection can be told from a refusal.
  return withGitRetry(cmd, args, () => {
    try {
      return execFileSync(cmd, args, {
        cwd: DESKTOP, env: sanitizedChildEnv(), ...opts, stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8',
      });
    } catch (error) {
      if (error.stderr) process.stderr.write(error.stderr);
      throw error;
    }
  });
}
function capture(cmd, args, cwd = ROOT) {
  if (!isRetryableGit(cmd, args)) return execFileSync(cmd, args, { cwd, encoding: 'utf8', env: sanitizedChildEnv() }).trim();
  return withGitRetry(cmd, args, () => {
    try {
      return execFileSync(cmd, args, { cwd, encoding: 'utf8', env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    } catch (error) {
      if (error.stderr) process.stderr.write(error.stderr);
      throw error;
    }
  });
}
/** Absolute path to electron-builder's CLI, so we can run it with plain `node`. */
function electronBuilderCli() {
  return require.resolve('electron-builder/out/cli/cli.js', { paths: [DESKTOP] });
}
function die(msg) {
  throw new Error(msg);
}
const shipStarted = Date.now();
function step(n, msg) {
  // Leading blank line + carriage return: electron-builder leaves its progress line
  // un-terminated, which otherwise overwrites the start of the next heading.
  console.log(`\r\n[${n}] ${msg} (+${Math.round((Date.now() - shipStarted) / 1000)}s)`);
}

/** Resolves to the trimmed answer, or null if stdin is closed and cannot be read. */
function ask(question) {
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    rl.question(question, (a) => {
      answered = true;
      rl.close();
      res(a.trim().toLowerCase());
    });
    // Distinguish "the user pressed Enter" from "there is no console to ask" - the
    // second used to look identical to declining, and silently threw away a good build.
    rl.on('close', () => { if (!answered) res(null); });
  });
}

/**
 * Path out of one `git status --porcelain` line.
 *
 * Not a plain slice(3): the status prefix is two columns plus a space, but an unstaged
 * change starts with a SPACE (" M file"), and any trim of the overall output silently
 * eats it - which chopped the first letter off the first filename.
 */
function statusPath(line) {
  const p = line.trim().replace(/^[MADRCU?! ]{1,2}\s+/, '');
  const arrow = p.indexOf(' -> '); // renames: "old -> new"
  return (arrow >= 0 ? p.slice(arrow + 4) : p).replace(/^"|"$/g, '');
}

// Paths whose change always needs the full qualification: the release pipeline itself,
// dependencies, the preload bridge, and the privacy/build tools.
const FULL_QUALIFICATION_PATHS = /^(?:desktop\/build\/|desktop\/src\/preload\/|tools\/|(?:desktop\/)?package(?:-lock)?\.json$)/;

/**
 * Decide whether `--fast` may qualify this release by the files changed since the last
 * release tag. Returns { fast: false, reason } whenever the full check is required.
 */
function fastQualificationPlan(version, root = ROOT, release = RELEASE_COMMIT_PATHS) {
  let tag = '';
  try {
    tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*', '--exclude', `v${version}`, 'HEAD'], {
      cwd: root, encoding: 'utf8', env: sanitizedChildEnv(), stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return { fast: false, reason: 'no earlier release tag' }; }
  const minor = (v) => String(v).replace(/^v/, '').split(/[.-]/).slice(0, 2).join('.');
  if (minor(tag) !== minor(version)) return { fast: false, reason: `${tag} -> ${version} is not a patch release` };
  const releaseOnly = new Set(release);
  const changed = capture('git', ['diff', '--name-only', '--no-renames', tag, 'HEAD'], root)
    .split(/\r?\n/).filter(Boolean).filter((file) => !releaseOnly.has(file) && file !== 'RELEASE_NOTES.md');
  const blocking = changed.filter((file) => FULL_QUALIFICATION_PATHS.test(file));
  if (blocking.length) return { fast: false, reason: `pipeline/dependency files changed: ${blocking.slice(0, 3).join(', ')}` };
  return {
    fast: true, since: tag, changed,
    coordination: changed.some((file) => file.startsWith('scripts/') || /coordinat|lock|registry|hook/i.test(file)),
    lfs: changed.some((file) => /lfs|large-file/i.test(file)),
  };
}

/** The last shipped version, from git tags - what clients will be diffing against. */
function previousVersion() {
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: sanitizedChildEnv(),
      stdio: ['ignore', 'pipe', 'ignore'], // silent before the first release
    }).trim();
    return tag.replace(/^v/, '') || null;
  } catch {
    return null; // no tags yet: first release
  }
}

function feedUrl() {
  const cfg = require(path.join(DESKTOP, 'package.json'));
  const url = cfg.build && cfg.build.publish && cfg.build.publish.url;
  if (!url || url.includes('PROJECT_ID')) {
    die(
      'the update feed URL is still a placeholder.\n' +
        '  Edit desktop/package.json > build.publish.url and put your dist project id in it.'
    );
  }
  const identity = feedIdentity(url);
  if (Object.keys(RELEASE_FEED).some((key) => identity[key] !== RELEASE_FEED[key])) {
    die(
      `update feed must be the pinned dist package ${RELEASE_FEED.projectId}/` +
      `${RELEASE_FEED.packageName}/${RELEASE_FEED.packageVersion}`
    );
  }
  return url;
}

/** Canonical project identity for a credential-free HTTPS origin. */
function sourceIdentity(value) {
  const raw = String(value || '').trim();
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'gitlab.com') return '';
    if (u.port || u.search || u.hash) return '';
    if (u.username || u.password) return '';
    return `gitlab.com/${u.pathname.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')}`;
  } catch { return ''; }
}

function assertReleaseOrigin(root = ROOT, expected = RELEASE_SOURCE_ID) {
  if (!expected) return;
  const lines = (text) => String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const fetchUrls = lines(capture('git', ['remote', 'get-url', '--all', 'origin'], root));
  const pushUrls = lines(capture('git', ['remote', 'get-url', '--push', '--all', 'origin'], root));
  if (fetchUrls.length !== 1 || pushUrls.length !== 1 ||
      sourceIdentity(fetchUrls[0]) !== expected || sourceIdentity(pushUrls[0]) !== expected) {
    throw new Error(
      `release origin must have exactly one canonical ${expected} URL for fetch and push; ` +
      'refusing a fork, credential-bearing URL, or additional push destination'
    );
  }
}

/** Start only from a fresh, clean canonical integration tip. */
function assertReleaseBaseline(root = ROOT, options = {}) {
  const branch = options.branch || RELEASE_BRANCH;
  const expectedOrigin = Object.prototype.hasOwnProperty.call(options, 'origin')
    ? options.origin : RELEASE_SOURCE_ID;
  const current = capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (current !== branch) throw new Error(`release must run from ${branch}, not ${current || 'detached HEAD'}`);
  assertReleaseOrigin(root, expectedOrigin);
  if (capture('git', ['status', '--porcelain'], root)) {
    throw new Error('the release baseline must be clean; commit or stash every change first');
  }
  run('git', ['fetch', '--no-tags', 'origin', branch], { cwd: root });
  const head = capture('git', ['rev-parse', 'HEAD'], root);
  const remote = capture('git', ['rev-parse', `refs/remotes/origin/${branch}`], root);
  if (head !== remote) {
    throw new Error(`local ${branch} must exactly match freshly fetched origin/${branch} (${head} != ${remote})`);
  }
  return { branch, commit: head, expectedOrigin };
}

function feedIdentity(urlValue) {
  const u = new URL(urlValue);
  if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'gitlab.com' ||
      u.port || u.username || u.password || u.search || u.hash) {
    throw new Error('the release feed must be credential-free HTTPS on canonical gitlab.com');
  }
  const m = /\/projects\/(\d+)\/packages\/generic\/([^/]+)\/([^/]+)\/?$/.exec(u.pathname);
  if (!m) throw new Error('the GitLab package URL must identify one numeric project and generic package');
  return {
    projectId: m[1],
    packageName: decodeURIComponent(m[2]),
    packageVersion: decodeURIComponent(m[3]),
  };
}

/** Refuse to distribute a proprietary build whose legal owner is still a template. */
function assertReleaseLicense(root = ROOT) {
  const file = path.join(root, 'LICENSE');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { throw new Error('LICENSE is missing; refusing to publish a build without its terms'); }
  if (/<COPYRIGHT HOLDER>/i.test(text) || !/^Copyright \(c\) \d{4} .+\. All rights reserved\.$/m.test(text)) {
    throw new Error(
      'LICENSE does not name the copyright holder. Replace <COPYRIGHT HOLDER> with the exact ' +
      'person or legal entity before publishing.'
    );
  }
  return text;
}

/** Bind a channel document to the installer and source facts already verified locally. */
function assertFeedBinding(textValue, expected) {
  const text = String(textValue || '');
  const versions = [...text.matchAll(/^version:\s*(.+)$/gm)].map((m) => m[1].trim());
  const urls = [...text.matchAll(/^\s*-\s*url:\s*(.+)$/gm)].map((m) => m[1].trim());
  const paths = [...text.matchAll(/^path:\s*(.+)$/gm)].map((m) => m[1].trim());
  const hashes = [...text.matchAll(/^\s*sha512:\s*(.+)$/gm)].map((m) => m[1].trim());
  if (versions.length !== 1 || versions[0] !== expected.version) {
    throw new Error(`channel feed is not bound to version ${expected.version}`);
  }
  if (urls.length !== 1) throw new Error('channel feed must name exactly one installer URL');
  let file;
  try { file = decodeURIComponent(urls[0]); }
  catch { throw new Error('channel feed installer URL is not valid percent-encoding'); }
  if (file !== expected.file) throw new Error(`channel feed points at ${file}, expected ${expected.file}`);
  if (paths.length && (paths.length !== 1 || paths[0] !== urls[0])) {
    throw new Error('channel feed path and installer URL disagree');
  }
  if (!hashes.length || (expected.sha512 && hashes.some((hash) => hash !== expected.sha512))) {
    throw new Error('channel feed SHA-512 is not bound to the verified installer');
  }
  if (expected.sourceCommit || expected.sourceTag) {
    const commits = [...text.matchAll(/^sourceCommit:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    const tags = [...text.matchAll(/^sourceTag:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    if (commits.length !== 1 || commits[0] !== expected.sourceCommit ||
        tags.length !== 1 || tags[0] !== expected.sourceTag) {
      throw new Error('channel feed is not bound to the frozen source commit and tag');
    }
  }
  return { version: versions[0], file, sha512: hashes[0] };
}

/** Refuse ignored leftovers in the package's generated asset directory. */
function assertGeneratedAssets(directory) {
  const expected = ['icon.ico', 'tray.ico'];
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  const names = entries.map((entry) => entry.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(expected) || entries.some((entry) => !entry.isFile())) {
    throw new Error(`generated assets must contain only regular files: ${expected.join(', ')}`);
  }
  return names;
}

/** Re-download every advertised rollback through the credentials and URL clients use. */
async function verifyRetainedArtifacts({
  builds, baseUrl, token, skipFiles = [], readArtifact = getSha512,
  attempts = 3, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const skip = new Set(skipFiles);
  let verified = 0;
  for (const build of Array.isArray(builds) ? builds : []) {
    if (!build || skip.has(build.file)) continue;
    let last = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await readArtifact(
          baseUrl + encodeURIComponent(build.file), token, build.size
        );
        if (response.status !== 200 || response.size !== build.size || response.sha512 !== build.sha512) {
          throw new Error(`HTTP ${response.status}; ${response.size}/${build.size} bytes or SHA-512 differs`);
        }
        last = null;
        break;
      } catch (err) {
        last = err;
        if (attempt + 1 < attempts) await delay(500 * (attempt + 1));
      }
    }
    if (last) throw new Error(`rollback artifact ${build.file} failed client-path verification: ${last.message}`);
    verified++;
  }
  return verified;
}

function showFile(root, commit, rel) {
  return execFileSync('git', ['show', `${commit}:${rel}`], {
    cwd: root, encoding: 'utf8', env: sanitizedChildEnv(),
  });
}

/** Prove package metadata changed only in the version slots sync-version owns. */
function assertVersionOnlyMetadata(version, baseline, head, root = ROOT) {
  const specs = new Map([
    ['desktop/package.json', { lock: false }],
    ['package.json', { lock: false }],
    ['.claude-plugin/plugin.json', { lock: false }],
    ['desktop/package-lock.json', { lock: true }],
    ['package-lock.json', { lock: true }],
  ]);
  const { isDeepStrictEqual } = require('util');
  for (const [rel, spec] of specs) {
    let before; let after;
    try {
      before = JSON.parse(showFile(root, baseline, rel));
      after = JSON.parse(head == null
        ? execFileSync('git', ['show', `:${rel}`], {
          cwd: root, encoding: 'utf8', env: sanitizedChildEnv(),
        })
        : showFile(root, head, rel));
    } catch (err) {
      throw new Error(`could not structurally validate ${rel}: ${err.message}`);
    }
    if (after.version !== version) throw new Error(`${rel} does not contain release version ${version}`);
    const normalized = JSON.parse(JSON.stringify(after));
    normalized.version = before.version;
    if (spec.lock) {
      if (!normalized.packages || !normalized.packages[''] ||
          after.packages[''].version !== version) {
        throw new Error(`${rel} has no matching packages[\"\"].version ${version}`);
      }
      normalized.packages[''].version = before.packages && before.packages['']
        ? before.packages[''].version : undefined;
    }
    if (!isDeepStrictEqual(normalized, before)) {
      throw new Error(`${rel} changed outside its declared version slots`);
    }
  }
}

/**
 * Freeze the exact source snapshot BEFORE staging/building it. Committing after the build
 * can sweep an editor autosave or hook mutation into the tag even though those bytes were
 * never used by the installer.
 */
function prepareSourceProvenance(
  version, root = ROOT, allowedPaths = RELEASE_COMMIT_PATHS, options = {}
) {
  const releaseBranch = options.branch || RELEASE_BRANCH;
  const expectedOrigin = Object.prototype.hasOwnProperty.call(options, 'origin')
    ? options.origin : RELEASE_SOURCE_ID;
  let branch = '';
  try { branch = capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], root); }
  catch { throw new Error('release must run from a named branch, not detached HEAD.'); }
  if (branch !== releaseBranch) {
    throw new Error(`release must run from ${releaseBranch}, not ${branch}`);
  }
  assertReleaseOrigin(root, expectedOrigin);
  const tag = `v${version}`;
  let tagged = '';
  try { tagged = capture('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], root); }
  catch { /* new tag */ }
  // A resumed release may already have created its own tag on the frozen commit.
  if (tagged && tagged !== options.resumeCommit) {
    throw new Error(`${tag} already exists locally; released version numbers are immutable`);
  }

  const pending = capture('git', ['status', '--porcelain'], root);
  if (pending) {
    const changed = pending.split('\n').filter(Boolean).map(statusPath);
    const allowed = new Set(allowedPaths);
    const foreign = changed.filter((file) => !allowed.has(file));
    if (foreign.length) {
      throw new Error('unexpected files changed before the release snapshot:\n  ' + foreign.join('\n  '));
    }
    // Never `git add -A` the repository here. A secret/editor temp file created after
    // preflight must abort, not be swept into a public release commit.
    run('git', ['add', '-A', '--', ...changed], { cwd: root });
    if (options.baseline) {
      // Validate the exact staged bytes, not merely filenames. This closes the path where
      // an editor changes scripts/dependencies inside package*.json after preflight and the
      // release allowlist mistakes it for a version bump.
      assertVersionOnlyMetadata(version, options.baseline, null, root);
      for (const [rel, expected] of Object.entries(options.expectedFiles || {})) {
        const staged = execFileSync('git', ['show', `:${rel}`], {
          cwd: root, encoding: 'utf8', env: sanitizedChildEnv(),
        });
        if (staged !== expected) throw new Error(`${rel} changed after its release input was generated`);
      }
    }
    run('git', ['commit', '-m', `release ${version}`], { cwd: root });
  }
  if (capture('git', ['status', '--porcelain'], root)) {
    throw new Error('the release tree changed during the provenance commit. Nothing was built.');
  }

  const head = capture('git', ['rev-parse', 'HEAD'], root);
  if (options.baseline) {
    const count = Number(capture('git', ['rev-list', '--count', `${options.baseline}..${head}`], root));
    if (!Number.isInteger(count) || count > 1) {
      throw new Error('release source contains commits beyond the one validated release snapshot');
    }
    const changed = count
      ? capture('git', ['diff', '--name-only', `${options.baseline}..${head}`], root).split(/\r?\n/).filter(Boolean)
      : [];
    const allowed = new Set(allowedPaths);
    const foreign = changed.filter((file) => !allowed.has(file));
    if (foreign.length) {
      throw new Error('release snapshot changed files outside the release allowlist:\n  ' + foreign.join('\n  '));
    }
    assertVersionOnlyMetadata(version, options.baseline, head, root);
    for (const [rel, expected] of Object.entries(options.expectedFiles || {})) {
      if (showFile(root, head, rel) !== expected) {
        throw new Error(`${rel} changed after its release input was generated`);
      }
    }
  }
  console.log(`  frozen source: ${head} (${branch}, ${tag})`);
  return { commit: head, tag, branch, baseline: options.baseline || '', expectedOrigin };
}

function assertFrozenSource(provenance, root = ROOT) {
  const head = capture('git', ['rev-parse', 'HEAD'], root);
  if (head !== provenance.commit) {
    throw new Error(`HEAD moved during the build (${provenance.commit} -> ${head}). Nothing was uploaded.`);
  }
  const dirty = capture('git', ['status', '--porcelain'], root);
  if (dirty) {
    throw new Error('tracked source changed during the build. Nothing was uploaded:\n  ' +
      dirty.split('\n').map(statusPath).join('\n  '));
  }
  const branch = capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (branch !== provenance.branch) throw new Error(`release branch changed from ${provenance.branch} to ${branch}`);
  assertReleaseOrigin(root, provenance.expectedOrigin);
}

function remoteTag(provenance, root = ROOT) {
  const remoteTagText = capture('git', [
    'ls-remote', '--tags', 'origin',
    `refs/tags/${provenance.tag}`, `refs/tags/${provenance.tag}^{}`,
  ], root);
  let remoteDirect = '';
  let remotePeeled = '';
  for (const line of remoteTagText.split(/\r?\n/)) {
    const m = /^([0-9a-f]{40,64})\s+(\S+)$/.exec(line.trim());
    if (!m) continue;
    if (m[2].endsWith('^{}')) remotePeeled = m[1];
    else remoteDirect = m[1];
  }
  if (remoteDirect && !remotePeeled) {
    throw new Error(`${provenance.tag} exists remotely as a lightweight tag; release tags must be annotated.`);
  }
  if (remotePeeled && remotePeeled !== provenance.commit) {
    throw new Error(`${provenance.tag} already exists remotely at ${remotePeeled}, not ${provenance.commit}.`);
  }
  return { direct: remoteDirect, peeled: remotePeeled };
}

/** Publish the exact frozen commit to the canonical integration branch, without a tag. */
function publishSourceBranch(provenance, root = ROOT, options = {}) {
  assertFrozenSource(provenance, root);
  const remote = remoteTag(provenance, root);
  // remoteTag already refuses a tag on any other commit. On resume, the tag on this exact
  // frozen commit is this release's own earlier step, not a rebuilt version number.
  if ((remote.direct || remote.peeled) && !(options.resume && remote.peeled === provenance.commit)) {
    throw new Error(`${provenance.tag} is already published; version numbers cannot be rebuilt`);
  }

  // No force: branch protection and non-fast-forward checks remain in charge.
  run('git', ['push', 'origin', `${provenance.commit}:refs/heads/${provenance.branch}`], { cwd: root });
  return provenance;
}

/** Create the immutable annotated tag only after the installer bytes were read back. */
function publishSourceTag(provenance, version, root = ROOT, options = {}) {
  assertFrozenSource(provenance, root);
  const remote = remoteTag(provenance, root);
  if (options.resume && remote.peeled === provenance.commit) {
    console.log(`  source: ${provenance.tag} was already published on ${provenance.commit}`);
    return provenance;
  }
  if (remote.direct || remote.peeled) {
    throw new Error(`${provenance.tag} is already published; version numbers cannot be rebuilt`);
  }
  let created = false;
  try {
    let local = '';
    try { local = capture('git', ['rev-parse', '--verify', '--quiet', `${provenance.tag}^{commit}`], root); }
    catch { /* not created yet */ }
    if (local && !(options.resume && local === provenance.commit)) {
      throw new Error(`${provenance.tag} already exists locally; released version numbers are immutable`);
    }
    if (!local) {
      run('git', ['tag', '-a', provenance.tag, '-m', `GitConnector ${version}`, provenance.commit], { cwd: root });
      created = true;
    }
    run('git', ['push', 'origin', `refs/tags/${provenance.tag}`], { cwd: root });
  } catch (err) {
    if (created) {
      try { run('git', ['tag', '-d', provenance.tag], { cwd: root }); } catch { /* best effort */ }
    }
    throw err;
  }
  console.log(`  source: ${provenance.commit} (${provenance.branch}, ${provenance.tag})`);
  return provenance;
}

/** Compatibility helper used by provenance tests. */
function publishSourceProvenance(provenance, version, root = ROOT, options = {}) {
  publishSourceBranch(provenance, root, options);
  return publishSourceTag(provenance, version, root, options);
}

/** Acquire a remote create-only lease so two release scripts cannot publish feeds at once. */
function acquireReleaseLease(provenance, root = ROOT) {
  assertFrozenSource(provenance, root);
  const tree = capture('git', ['rev-parse', `${provenance.commit}^{tree}`], root);
  const leaseCommit = capture('git', [
    'commit-tree', tree, '-p', provenance.commit, '-m',
    `GitConnector release lease ${provenance.tag} ${crypto.randomUUID()} [skip ci]`,
  ], root);
  try {
    // Each lease commit is a sibling, never a fast-forward of an existing lease. Git's
    // ordinary non-force update is therefore an atomic create-only mutex.
    run('git', [
      'push', `--force-with-lease=${RELEASE_LEASE_REF}:`, 'origin',
      `${leaseCommit}:${RELEASE_LEASE_REF}`,
    ], { cwd: root });
  } catch {
    throw new Error(
      `another release holds ${RELEASE_LEASE_REF}; wait for it or inspect and remove a stale lease manually`
    );
  }
  const lease = { ref: RELEASE_LEASE_REF, commit: leaseCommit };
  assertReleaseLease(lease, root);
  return lease;
}

function assertReleaseLease(lease, root = ROOT) {
  const line = capture('git', ['ls-remote', 'origin', lease.ref], root);
  if (!line.startsWith(`${lease.commit}\t`)) {
    throw new Error('the release serialization lease was lost; refusing to publish shared manifests');
  }
}

function releaseReleaseLease(lease, root = ROOT) {
  if (!lease) return true;
  try {
    assertReleaseLease(lease, root);
    run('git', [
      'push', `--force-with-lease=${lease.ref}:${lease.commit}`, 'origin', `:${lease.ref}`,
    ], { cwd: root });
    return true;
  } catch (err) {
    console.log(`  WARNING: could not remove release lease: ${err.message}`);
    return false;
  }
}

/** Revalidate that this lease still represents the newest canonical source release. */
function assertRemoteReleaseHead(provenance, lease, root = ROOT) {
  assertReleaseLease(lease, root);
  const branchLine = capture('git', ['ls-remote', 'origin', `refs/heads/${provenance.branch}`], root);
  if (!branchLine.startsWith(`${provenance.commit}\t`)) {
    throw new Error(`origin/${provenance.branch} moved after the build; refusing to overwrite release feeds`);
  }
  const tagText = capture('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], root);
  const { publishedTagsFromLsRemote, cmp } = require('./sync-version');
  const tags = publishedTagsFromLsRemote(tagText);
  const current = tags.find((item) => item.name === provenance.tag.slice(1));
  if (!current || !current.annotated || current.commit !== provenance.commit) {
    throw new Error(`${provenance.tag} is not an annotated remote tag for ${provenance.commit}`);
  }
  const newest = tags.reduce((best, item) =>
    !best || cmp(item.version, best.version) > 0 ? item : best, null);
  if (!newest || newest.name !== current.name) {
    throw new Error(`a newer remote release (${newest ? 'v' + newest.name : 'unknown'}) won the race`);
  }
}

/** Archive legacy history before a schema migration can replace the live build index. */
async function archiveLegacyManifest({
  response, version, baseUrl, token, readToken,
  readMetadata = getText, writeMetadata = putText,
}) {
  const archive = require('./release-manifest').legacyManifestArchive(response, version);
  if (!archive) return null;
  const url = baseUrl.replace(/\/?$/, '/') + encodeURIComponent(archive.file);
  const existing = await readMetadata(url, readToken);
  if (!existing || (existing.status !== 200 && existing.status !== 404)) {
    throw new Error('could not inspect the legacy history archive; update feed was not changed');
  }
  if (existing.status === 200 && existing.body !== archive.body) {
    throw new Error('the versioned legacy history archive already contains different bytes');
  }
  if (existing.status === 404) {
    const written = await writeMetadata(url, archive.body, token);
    if (!written || ![200, 201].includes(written.status)) {
      throw new Error('could not archive legacy release history; update feed was not changed');
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const back = await readMetadata(url, readToken);
    if (back && back.status === 200 && back.body === archive.body) return archive;
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
  }
  throw new Error('legacy history archive failed client-path readback; update feed was not changed');
}

async function main() {
  const version = process.argv[2];
  if (!version) die('usage: npm run ship -- <version>    e.g. npm run ship -- 0.12.0');
  const resuming = process.argv.includes('--resume');
  const checkpoints = require('./release-checkpoints').createCheckpoints(ROOT, version);

  step(1, 'Preflight');
  // Authentication deliberately isolates Git hooks. Privacy must therefore be
  // enforced here as well, before build tools or any external publication.
  run(process.execPath, [path.join(ROOT, 'tools', 'repository-privacy.cjs'), '--tracked', '--identity', '--history', 'HEAD'], {
    cwd: ROOT, env: sanitizedChildEnv(),
  });
  assertReleaseLicense();
  const token = process.env.GITLAB_DIST_TOKEN;
  const readToken = ''; // The official public build must work anonymously.
  // Check the SHAPE before spending a network call on it: the most common failure is
  // storing the example text from an instruction instead of the actual secret.
  const wp = tokenProblem(token);
  if (wp) die(`GITLAB_DIST_TOKEN ${wp}.\n  It should be the value copied from GitLab, e.g. starting with "glpat-".`);
  const url = feedUrl();
  const dirty = capture('git', ['status', '--porcelain']);
  if (dirty) {
    die('the working tree has uncommitted changes. Commit or stash every change first:\n  ' +
      dirty.split('\n').filter(Boolean).map(statusPath).join('\n  '));
  }
  const frozen = resuming ? checkpoints.restore() : null;
  let baseline;
  if (resuming) {
    baseline = frozen.baseline;
    if (!baseline || baseline.branch !== RELEASE_BRANCH || baseline.expectedOrigin !== RELEASE_SOURCE_ID ||
        !/^[a-f0-9]{40}$/.test(baseline.commit || '') || !/^[a-f0-9]{40}$/.test(frozen.provenance?.commit || '') ||
        capture('git', ['rev-parse', 'HEAD']) !== frozen.provenance.commit ||
        capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD']) !== RELEASE_BRANCH) {
      die('the frozen release source or branch changed; resume refused');
    }
    assertReleaseOrigin();
    run('git', ['fetch', '--no-tags', 'origin', RELEASE_BRANCH], { cwd: ROOT });
    // The origin branch may still be at the baseline, or already at this release's own
    // frozen commit when the interruption came after step 10. Anything else is foreign.
    const originHead = capture('git', ['rev-parse', `refs/remotes/origin/${RELEASE_BRANCH}`]);
    if (originHead !== baseline.commit && originHead !== frozen.provenance.commit) {
      die('the source branch changed since this release was frozen; inspect the release before retrying');
    }
  } else baseline = assertReleaseBaseline();
  if (!fs.existsSync(NOTES)) die('RELEASE_NOTES.md is missing - write one, it feeds the update prompt.');
  const notes = fs.readFileSync(NOTES, 'utf8');
  if (!new RegExp(`^##\\s*${version.replace(/\./g, '\\.')}\\b`, 'm').test(notes)) {
    die(`RELEASE_NOTES.md has no "## ${version}" section. Describe what changed before shipping it.`);
  }
  console.log('  ok: clean tree, tokens present, release notes present');

  // Keep dependency lifecycle scripts outside the credential boundary. npm_execpath is
  // provided by `npm run ship`; invoking its JS entry point avoids Windows .cmd shells.
  const npmCli = String(process.env.npm_execpath || '');
  if (!resuming && (!npmCli || !fs.existsSync(npmCli))) {
    die('could not locate npm safely; invoke this command through `npm run ship -- <version>`');
  }
  if (!resuming) run(process.execPath, [npmCli, 'ci', '--no-audit', '--no-fund', '--prefer-offline'], {
    cwd: DESKTOP,
    env: sanitizedChildEnv(),
  });
  console.log(resuming ? '  ok: frozen installer and qualification inputs reverified' : '  ok: dependencies installed without release credentials');

  // Prove publisher access and anonymous downloads before spending time on a build.
  const probeUrl = (url.endsWith('/') ? url : url + '/') + 'ship-preflight.txt';
  const wKind = Object.keys(authHeader(token))[0];
  console.log(`  publisher authenticated as ${wKind}; client downloads are anonymous`);
  const probe = await putText(probeUrl, `preflight ${version}`, token).catch((e) => ({ status: 0, body: e.message }));
  if (probe.status !== 200 && probe.status !== 201) {
    die(
      `the write token was rejected (HTTP ${probe.status}) before anything was built.\n` +
        `  It was sent as ${wKind}. ${probe.status === 401
          ? 'Check it belongs to the DIST project; a project access token needs the "api" scope\n' +
            '  and Maintainer role. A read-only deploy token cannot upload.'
          : probe.status === 404
          ? 'Check the project id in desktop/package.json > build.publish.url.'
          : String(probe.body).slice(0, 200)}`
    );
  }
  console.log('  ok: the write token can publish to the dist project');

  const publicProbe = await getText(probeUrl, '');
  if (publicProbe.status !== 200 || publicProbe.body !== `preflight ${version}`) {
    die('the public update package is not anonymously readable; nothing was built');
  }

  // The write probe alone is insufficient: installed clients must read the same feed
  // anonymously. A first public release has no manifest yet, but the probe above
  // must already be readable without a credential.
  const feedFile = (url.endsWith('/') ? url : url + '/') + 'latest.yml';
  const readProbeResponse = await getText(feedFile, readToken)
    .catch((err) => ({ status: 0, body: err.message }));
  const readProbe = readProbeResponse.status;
  if (readProbe === 404) {
    console.log('  ok: public package readable (no feed published yet - first public release)');
  } else if (readProbe !== 200) {
    die(
      `anonymous clients cannot fetch the update feed (HTTP ${readProbe}).\n` +
        '  Check public package-registry access before publishing.'
    );
  } else {
    console.log('  ok: clients can read the update feed without a token');
  }

  let provenance, isBeta, ymlPath, exeName, exePath, actual;
  if (!resuming) {
    step(2, 'Version');
    {
      const r = spawnSync('node', [path.join(DESKTOP, 'build', 'sync-version.js'), version],
        { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv() });
      if (r.status === 3) {
        // Not a failure: there is simply nothing newer to publish.
        console.log('\n  Nothing was uploaded, and nothing needed to be.\n' +
          '  To publish new work:  npm run bump  ->  add a "## <version>" section to\n' +
          '  RELEASE_NOTES.md  ->  run this again.\n');
        process.exit(0);
      }
      if (r.status !== 0) die('could not set the version.');
    }

    step(3, 'Freeze the exact source snapshot');
    // This tracked build input is regenerated from the installed dependency tree. Do it
    // before the release commit; stage regenerates it again and the clean-tree gate before
    // publish proves that both passes agreed.
    run('node', ['build/third-party-notices.js']);
    const expectedNotices = fs.readFileSync(path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt'), 'utf8');
    provenance = prepareSourceProvenance(version, ROOT, RELEASE_COMMIT_PATHS, {
      branch: baseline.branch,
      origin: baseline.expectedOrigin,
      baseline: baseline.commit,
      expectedFiles: { 'desktop/THIRD-PARTY-NOTICES.txt': expectedNotices },
    });

    step(4, 'Generated icon + winCodeSign cache');
    // assets/ is intentionally ignored, so a stale/missing icon cannot be detected by git
    // status. Always regenerate it as part of the one canonical release path.
    const assetsDir = path.join(DESKTOP, 'assets');
    fs.rmSync(assetsDir, { recursive: true, force: true });
    run('node', ['build/make-icon.js']);
    assertGeneratedAssets(assetsDir);
    run('node', ['build/fix-wincodesign.js']);

    step(5, 'Staging + obfuscation');
    run('node', [
      'build/stage.js', '--obfuscate', '--tracked-only', `--source-commit=${provenance.commit}`,
    ], {
      env: sanitizedChildEnv(),
    });

    // A version carrying a prerelease tag (0.15.0-beta.1) is a beta.
    isBeta = /-/.test(version);
    const channel = isBeta ? 'beta' : 'latest';

    step(6, 'Build installer');
    fs.rmSync(OUT, { recursive: true, force: true });
    run(process.execPath, [electronBuilderCli(), '--win', 'nsis', '--publish', 'never']);

    step(7, 'Verify the feed manifest against the artifact on disk');
    // The build config pins publish.channel to "latest", so electron-builder always writes
    // latest.yml - which is what we WANT baked into the installer, because the client's channel
    // is chosen at runtime (autoUpdater.channel defaults to latest) and a beta install must
    // auto-update to stable only. For a beta, the feed we publish is the SAME manifest under
    // the beta name: rename latest.yml -> beta.yml so only the beta channel carries this build
    // and the real latest.yml on the server (the last stable) is never touched. The manifest
    // body has no channel field, so the rename is purely a filename.
    ymlPath = path.join(OUT, `${channel}.yml`);
    if (isBeta) {
      const built = path.join(OUT, 'latest.yml');
      if (!fs.existsSync(built)) die(`latest.yml was not produced for ${version}; cannot form the beta feed.`);
      fs.renameSync(built, ymlPath);
    }
    if (!fs.existsSync(ymlPath)) die(`${channel}.yml was not produced. Expected it for version ${version}.`);
    console.log(`  channel: ${isBeta ? 'beta' : 'stable'}`);
    const yml = fs.readFileSync(ymlPath, 'utf8');
    const expectedExeName = `GitConnector-Setup-${version}.exe`;
    const feedMetadata = assertFeedBinding(yml, { version, file: expectedExeName, sha512: '' });
    exeName = feedMetadata.file;
    exePath = path.join(OUT, exeName);
    if (!fs.existsSync(exePath)) die(`latest.yml points at ${exeName}, which is not in ${OUT}.`);
    // electron-updater compares base64 sha512, not hex - compute it the same way.
    actual = require('./release-checkpoints').fileHash(exePath, 'sha512', 'base64');
    assertFeedBinding(yml, { version, file: exeName, sha512: actual });
    console.log(`  ok: ${exeName}, sha512 verified`);

    {
      // Keep releaseNotes in English for older installed clients. Current clients also read
      // the additive releaseNotesRu field and select it when the interface is Russian.
      // electron-updater preserves unknown manifest fields on updateInfo, so this does not
      // need a second feed or break clients that predate localization.
      const { compactNotes } = require('./release-notes');
      const md = fs.readFileSync(path.join(DESKTOP, '..', 'RELEASE_NOTES.md'), 'utf8');
      const shortNotes = compactNotes(md, version, 'en');
      const shortNotesRu = compactNotes(md, version, 'ru');
      if (!shortNotes) die('RELEASE_NOTES.md has no usable English notes for "## ' + version + '".');
      if (!shortNotesRu) die('RELEASE_NOTES.md has no usable Russian notes for "## ' + version + '".');
      const yamlBlock = (key, value) =>
        key + ': |\n' + value.split('\n').map((l) => '  ' + l).join('\n') + '\n';
      fs.writeFileSync(ymlPath, yml.replace(/\s*$/, '') + '\n' +
        yamlBlock('releaseNotes', shortNotes) + yamlBlock('releaseNotesRu', shortNotesRu));

      // Read back what was written. The first version of this shipped the WHOLE
      // RELEASE_NOTES.md, because two of the three references still named the outer
      // variable - and nothing checked, so it went out.
      const back = fs.readFileSync(ymlPath, 'utf8');
      const readBlock = (key) => {
        const lines = back.split(/\r?\n/);
        const at = lines.indexOf(key + ': |');
        if (at < 0) return '';
        const value = [];
        for (let i = at + 1; i < lines.length && /^ {2}/.test(lines[i]); i++) value.push(lines[i].slice(2));
        return value.join('\n').trim();
      };
      const written = readBlock('releaseNotes');
      const writtenRu = readBlock('releaseNotesRu');
      if ((back.match(/^releaseNotes:/gm) || []).length !== 1) die('latest.yml ended up with more than one releaseNotes key.');
      if ((back.match(/^releaseNotesRu:/gm) || []).length !== 1) die('latest.yml ended up with more than one releaseNotesRu key.');
      if (written !== shortNotes) die('the notes written into latest.yml are not the ones that were built.');
      if (writtenRu !== shortNotesRu) die('the Russian notes written into latest.yml are not the ones that were built.');
      if (written.length > 300) die(`the notes in the feed are ${written.length} characters; the dialog shows 300.`);
      if (writtenRu.length > 300) die(`the Russian notes in the feed are ${writtenRu.length} characters; the dialog shows 300.`);
      console.log(`  English notes in the feed (${written.length} chars):`);
      for (const l of shortNotes.split('\n')) console.log('    ' + l);
      console.log(`  Russian notes in the feed (${writtenRu.length} chars):`);
      for (const l of shortNotesRu.split('\n')) console.log('    ' + l);
    }

    checkpoints.save({ baseline, provenance, exeName, sha512: actual });
  } else {
    provenance = prepareSourceProvenance(version, ROOT, RELEASE_COMMIT_PATHS, {
      branch: baseline.branch, origin: baseline.expectedOrigin, baseline: baseline.commit,
      resumeCommit: frozen.provenance.commit,
      expectedFiles: { 'desktop/THIRD-PARTY-NOTICES.txt': fs.readFileSync(path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt'), 'utf8') },
    });
    isBeta = /-/.test(version);
    ymlPath = path.join(OUT, isBeta ? 'beta.yml' : 'latest.yml');
    exeName = `GitConnector-Setup-${version}.exe`;
    exePath = path.join(OUT, exeName);
    actual = frozen.sha512;
    assertFeedBinding(fs.readFileSync(ymlPath, 'utf8'), { version, file: exeName, sha512: actual });
    assertGeneratedAssets(path.join(DESKTOP, 'assets'));
  }
  // One failed check used to end the release even when only a busy machine was to blame.
  // It gets one more run by itself; a real defect fails that one too.
  const qualify = (id, command, args, settings) => {
    const first = checkpoints.run(id, command, args, settings);
    if (first.status === 0 && !first.error && !first.signal) return first;
    console.log(`  RERUN ${id} alone after a failure`);
    return checkpoints.run(id, command, args, settings);
  };
  // --fast: a small patch runs the packaged smokes plus only the suites related to the
  // files changed since the last release. Anything touching the pipeline runs in full.
  let fast = null;
  if (process.argv.includes('--fast')) {
    fast = fastQualificationPlan(version);
    if (!fast.fast) { console.log(`  --fast declined (${fast.reason}); running the full qualification`); fast = null; }
    else console.log(`  fast qualification: ${fast.changed.length} file(s) changed since ${fast.since}`);
  }
  step(8, 'Smoke test the built app (completed checks survive an interrupted release)');
  // This replaces "install it and click around", and it replaces it because that step
  // failed: 0.4.8 shipped with every row of Local Changes reading "false", and whoever
  // ran the manual check happened to have no local changes at that moment, so the list
  // was empty and there was nothing to see. The automated one always has changes to
  // show, always looks, and runs against build/stage - the obfuscated code that is
  // actually inside the installer, not the readable sources.
  const usageSmoke = qualify('usage', process.execPath, [
    path.join(DESKTOP, 'test', 'usage-worker-smoke.js'),
    path.join(DESKTOP, 'build', 'stage', 'src', 'main'),
  ], { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv() });
  if (usageSmoke.status !== 0) {
    die('the staged AI usage worker failed its smoke test. Nothing was uploaded.');
  }
  // The packaged smokes and the related-suite group are independent of each other and
  // used to run one after another: about 24 minutes, most of it one CPU at a time. They
  // now run side by side, each with its own receipt. Suites the packaged coordination
  // group already proves are not run a second time, and the machine-judging (timing,
  // native lock) suites of the related group run afterwards, alone.
  const runCoordination = !fast || fast.coordination;
  const packagedSuites = runCoordination ? [...new Set([...fs.readFileSync(path.join(DESKTOP, 'test', 'packaged-coordination.test.js'), 'utf8')
    .matchAll(/'run-suite\.js'\),((?:'[a-z0-9-]+',?)+)\]/g)].flatMap(m => m[1].match(/[a-z0-9-]+/g)))] : [];
  const relatedEnv = fast ? { ...sanitizedChildEnv(), GC_TEST_RELATED: fast.changed.join('\n'), GC_TEST_EXCLUDE: packagedSuites.join('\n') } : null;
  // Electron unpacks its runtime on the first require after `npm ci`. Two checks starting
  // at once both tried to, and one failed on the other's half-written directory.
  const electronReady = require('child_process').spawnSync(process.execPath, ['-e', "require('electron')"],
    { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv(), windowsHide: true, timeout: 10 * 60 * 1000 });
  if (electronReady.status !== 0) die('the Electron runtime could not be prepared for the smoke tests. Nothing was uploaded.');
  // The renderer smoke counts animation frames, so it runs first and alone.
  const smoke = qualify('renderer', process.execPath, [path.join(DESKTOP, 'test', 'smoke.js')], {
    cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv(),
  });
  if (smoke.status !== 0) {
    die('the built app failed its smoke test. Nothing was uploaded.\n' +
      '  Scroll up for the failing checks - they name what broke.');
  }
  const parallel = [
    // The renderer smoke stubs Git. Exercise the packaged ASAR's real main/preload/IPC
    // and bulk index writes before changing the update feed, using an isolated repository.
    { id: 'main-ipc', command: process.execPath,
      args: [path.join(DESKTOP, 'test', 'main-smoke.test.js'), '--packaged-dir', path.join(OUT, 'win-unpacked')],
      settings: { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv() },
      failure: 'the packaged main/IPC/Git smoke test failed. Nothing was uploaded.' },
    ...(runCoordination ? [{ id: 'coordination-safety', command: process.execPath,
      args: [path.join(DESKTOP, 'test', 'packaged-coordination.test.js'), path.join(OUT, 'win-unpacked')],
      settings: { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv() },
      failure: 'the packaged coordination/AI write guard tests failed. Nothing was uploaded.' }] : []),
    ...(!fast || fast.lfs ? [{ id: 'lfs', command: process.execPath,
      args: [path.join(DESKTOP, 'test', 'packaged-lfs.test.js'), path.join(OUT, 'win-unpacked')],
      settings: { cwd: DESKTOP, stdio: 'inherit', env: sanitizedChildEnv() },
      failure: 'the packaged LFS transfer/progress/state tests failed. Nothing was uploaded.' }] : []),
    ...(fast ? [{ id: 'fast-regressions', command: process.execPath, args: [path.join(DESKTOP, 'test', 'run-suite.js')],
      settings: { cwd: DESKTOP, stdio: 'inherit', timeout: 60 * 60 * 1000, env: { ...relatedEnv, GC_TEST_EXCLUSIVE_MODE: 'skip' } },
      failure: 'the tests related to the changed files failed. Nothing was uploaded.' }] : []),
  ];
  const outcomes = await checkpoints.runParallel(parallel);
  for (const outcome of outcomes.filter(item => item.status !== 0)) {
    const item = parallel.find(entry => entry.id === outcome.id);
    console.log(`  RERUN ${item.id} alone after a failure`);
    if (checkpoints.run(item.id, item.command, item.args, item.settings).status !== 0) die(item.failure);
  }
  console.log('  ok: packaged main, IPC and bulk Stage/Unstage smoke passed');
  if (fast) {
    const exclusive = qualify('fast-exclusive', process.execPath, [path.join(DESKTOP, 'test', 'run-suite.js')], {
      cwd: DESKTOP, stdio: 'inherit', timeout: 60 * 60 * 1000, env: { ...relatedEnv, GC_TEST_EXCLUSIVE_MODE: 'only' },
    });
    if (exclusive.status !== 0) die('the timing and native lock suites related to the changed files failed. Nothing was uploaded.');
  }
  const coordinationRecoverySmoke = fast ? { status: 0 } : qualify('source-regressions', process.execPath, [
    path.join(DESKTOP, 'test', 'run-suite.js'), 'coordination-recovery', 'coordination-local-read', 'backend-read-performance', 'git-auth', 'repo-clone', 'repo-connect', 'repo-connect-review',
    'public-updates', 'updater-lazy', 'updater-bundle', 'updater-reservation', 'update-integrity', 'release-manifest', 'release-checkpoints', 'build-compatibility', 'runtime-boundaries',
    'operation-deadline', 'lfs-fast-path', 'git-runtime', 'git-model-read',
    'live-preview', 'live-preview-ipc', 'locked-preview',
    'registry-publication', 'registry-batch', 'registry-integrity', 'registry-recovery-safety', 'registry-write-failure', 'registry-blob-cache', 'registry-append-protocol', 'coordination-sync-coalescing', 'coordination-snapshot-cache', 'coordination-git-runtime', 'git-launch-diagnostic',
    'repository-switch', 'repository-ipc', 'repository-read-errors', 'repository-display', 'startup-engine',
    'coordination-worker-deadline', 'coordination-early-publication', 'registered-repo-async',
    'lfs-progress', 'atomic-file-replace',
    'git-bulk-stage', 'git-stage-plan', 'change-sizes', 'change-size-ui', 'git-push-plan',
    'push-performance', 'workflow-performance',
  // Sequential native suites include a cold ~600 MiB Stage/LFS benchmark.
  // Allow one hour for the complete group on a busy Windows host.
  // This aggregate watchdog does not change any Git, worker or AI hook deadline.
  // The packaged group above already proved its suites against the shipped bytes.
  ], {cwd:DESKTOP, stdio:'inherit', env:{...sanitizedChildEnv(), GC_TEST_EXCLUDE:packagedSuites.join('\n')}, timeout:60*60*1000});
  if(coordinationRecoverySmoke.error)console.error('Source qualification runner: '+String(coordinationRecoverySmoke.error.code||'PROCESS_ERROR').replace(/[^A-Z_]/g,''));
  if(coordinationRecoverySmoke.status!==0)die('the coordination recovery/cache/authentication safety tests failed. Nothing was uploaded.');

  // --ask keeps the old behaviour on top: useful when the change is visual and no
  // assertion can judge it.
  if (process.argv.includes('--ask')) {
    console.log('\n  Launching the installer so you can look at it as well.');
    console.log('  ' + exePath);
    try {
      spawn(exePath, [], {
        detached: true, stdio: 'ignore', env: sanitizedChildEnv(),
      }).unref();
    } catch {
      console.log('  (could not launch it - open the path above by hand)');
    }
    let answer = '';
    for (;;) {
      answer = await ask('\n  Publish it? y / n: ');
      if (answer === null) die('cannot read your answer - run this from a terminal, or drop --ask.');
      if (['y', 'yes', 'n', 'no'].includes(answer)) break;
      console.log('  Please type y (publish) or n (abort, upload nothing).');
    }
    if (answer[0] !== 'y') die('not confirmed. Nothing was uploaded.');
  }

  checkpoints.verify();
  step(9, 'Acquire the cross-machine release lease');
  const lease = acquireReleaseLease(provenance);
  try {
    step(10, 'Publish the frozen source branch');
    publishSourceBranch(provenance, ROOT, { resume: resuming });
    // Capture the exact final bytes once. Publication below uses this immutable string,
    // never a build-output file that an editor or concurrent process can change later.
    // The file on disk stays exactly as qualified, so an interrupted release can resume.
    const frozenChannelFeed = fs.readFileSync(ymlPath, 'utf8') +
      `sourceCommit: ${provenance.commit}\nsourceTag: ${provenance.tag}\n`;
    assertFeedBinding(frozenChannelFeed, {
      version,
      file: exeName,
      sha512: actual,
      sourceCommit: provenance.commit,
      sourceTag: provenance.tag,
    });

    step(11, 'Prepare the verified build index');
    const base = url.endsWith('/') ? url : url + '/';
    const identity = feedIdentity(url);
    const listUrl = base + 'versions.json';
    const {
      previousBuilds, assembleManifest, verifyPublishedManifest,
    } = require('./release-manifest');
    // 404 is a first release. Every other read/parse failure is fatal: replacing an
    // unreadable manifest with current-only history would permanently discard rollback
    // checksums that cannot be reconstructed from the registry API.
    const previousResponse = await getText(listUrl, readToken);
    const previous = previousBuilds(previousResponse);
    const { listBuilds, prune } = require('./prune-packages');
    const registryBuilds = await listBuilds({ ...identity, token });
    const current = {
      version,
      channel: isBeta ? 'beta' : 'stable',
      file: exeName,
      size: fs.statSync(exePath).size,
      sha512: actual,
      sourceCommit: provenance.commit,
      sourceTag: provenance.tag,
      date: new Date().toISOString().slice(0, 10),
    };
    const versionManifest = assembleManifest({
      previous, registry: registryBuilds, current, keepPerChannel: 10,
    });
    const legacyArchive = await archiveLegacyManifest({
      response: previousResponse, version, baseUrl: base, token, readToken,
    });
    if (legacyArchive) {
      console.log(`  legacy inventory archived: ${legacyArchive.file} (${legacyArchive.omittedBuilds} entries)`);
      console.log('  legacy installers remain under normal retention; unverified entries are not offered as rollbacks');
    }

    step(12, 'Upload and read back immutable artifact bytes');
    const blockmap = exePath + '.blockmap';
    // Current GitLab delivery deliberately uses full installers. Keep publishing a
    // blockmap when electron-builder produces one so a future transport can re-enable
    // differential delivery, but do not claim it is active today.
    const artifacts = [exePath];
    if (fs.existsSync(blockmap)) artifacts.push(blockmap);
    else console.log('  note: no blockmap produced (full-download updater is unaffected)');
    await uploadAll({ baseUrl: url, token, files: artifacts });

    const readback = await getSha512(
      base + encodeURIComponent(exeName), readToken, current.size
    );
    if (readback.status !== 200 || readback.size !== current.size || readback.sha512 !== current.sha512) {
      die(
        `client-path installer readback did not match (HTTP ${readback.status}, ` +
        `${readback.size}/${current.size} bytes)`
      );
    }
    console.log("  ok: the app's read token returned the exact installer SHA-512");

    const rollbackCount = await verifyRetainedArtifacts({
      builds: versionManifest.builds,
      baseUrl: base,
      token: readToken,
      skipFiles: [current.file],
    });
    console.log(`  ok: ${rollbackCount} retained rollback artifact(s) re-hashed through the client path`);

    step(13, 'Publish the immutable source tag');
    publishSourceTag(provenance, version, ROOT, { resume: resuming });
    assertRemoteReleaseHead(provenance, lease);

    step(14, 'Publish and read back the complete verified build index');
    const manifestText = JSON.stringify(versionManifest, null, 2);
    assertRemoteReleaseHead(provenance, lease);
    const manifestPut = await putText(listUrl, manifestText, token);
    if (manifestPut.status !== 200 && manifestPut.status !== 201) {
      die(`versions.json upload failed (HTTP ${manifestPut.status}). The update feed was not changed.`);
    }
    // GitLab/object storage can take a moment to expose the newest duplicate-path upload.
    // Read through the exact credentials clients use and require the complete intended list.
    let readbackError = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        verifyPublishedManifest(await getText(listUrl, readToken), versionManifest);
        readbackError = null;
        break;
      } catch (err) {
        readbackError = err;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
      }
    }
    if (readbackError) die(readbackError.message + '. The update feed was not changed.');
    console.log(`  versions.json: ${versionManifest.builds.length} verified build(s)`);

    step(15, 'Publish channel feed (the final commit point)');
    assertRemoteReleaseHead(provenance, lease);
    const feedNames = [];
    // A stable release is also the newest thing a beta tester should be offered. Without
    // this, someone on the beta channel sits on the last beta forever while stable moves
    // past it - the channel would mean "older", which is not what anyone signed up for.
    if (!isBeta) {
      feedNames.push('beta.yml');
      console.log('  stable release: beta.yml points at it too');
    }
    // The stable channel is the broadest audience and remains the final commit point.
    feedNames.push(path.basename(ymlPath));
    for (const name of feedNames) {
      const upload = await putText(base + encodeURIComponent(name), frozenChannelFeed, token);
      if (upload.status !== 200 && upload.status !== 201) {
        die(`upload of ${name} failed (HTTP ${upload.status}); channel commit point was not verified`);
      }
      let mismatch = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const response = await getText(base + encodeURIComponent(name), readToken);
          if (response.status !== 200 || response.body !== frozenChannelFeed) {
            throw new Error(`HTTP ${response.status}; returned bytes differ from ${name}`);
          }
          mismatch = null;
          break;
        } catch (err) {
          mismatch = err;
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
        }
      }
      if (mismatch) die(`client-path ${name} readback failed: ${mismatch.message}`);
      console.log(`  ok: client path returns the exact ${name} bytes`);
    }

    step(16, 'Trim only the configured release package');
    // After the upload, never before: if the cleanup ran first and the upload then failed,
    // the newest kept version would be one nobody can install.
    await prune({
      ...identity,
      token,
      keep: 10,
      keepInstallers: versionManifest.builds.map((build) => build.file),
      preserveRecent: true,
    })
      .catch((e) => console.log('  cleanup failed (the release is published): ' + e.message));
  } finally {
    releaseReleaseLease(lease);
  }

  step(17, 'Copy installer for first-time installs');
  // Put the installer somewhere obvious. "Which file do I send to a new teammate?"
  // should never require digging through build output folders.
  // ASCII name on purpose: a Cyrillic path here would have to survive git, npm scripts
  // and Windows console codepages, and it does not reliably.
  const shareDir = path.join(ROOT, 'SEND-TO-DEVS');
  const shared = path.join(shareDir, exeName);
  try {
    fs.mkdirSync(shareDir, { recursive: true });
    for (const old of fs.readdirSync(shareDir)) {
      if (old.endsWith('.exe') && old !== exeName) fs.rmSync(path.join(shareDir, old), { force: true });
    }
    fs.copyFileSync(exePath, shared);
  } catch { /* not worth failing a published release over */ }

  console.log(`\n  ================ ГОТОВО: версия ${version} опубликована ================`);
  console.log('  Кто УЖЕ пользуется приложением - получит обновление сам, ничего слать не надо.');
  console.log('\n  Установщик для НОВОГО человека (только для первой установки):');
  console.log('    ' + shared);
  console.log(`\n  Исходники и аннотированный тег уже опубликованы: ${provenance.branch}, ${provenance.tag}`);

  console.log(`\n  DONE. Clients will offer ${version} within 4 hours, or immediately via tray > Check for updates.\n`);
}

if (require.main === module) main().catch((err) => {
  console.error('\n  RELEASE ABORTED: ' + (err && err.message ? err.message : String(err)) + '\n');
  process.exitCode = 1;
});

module.exports = {
  statusPath, sourceIdentity, feedIdentity, assertFeedBinding, assertGeneratedAssets,
  sanitizedChildEnv, verifyRetainedArtifacts, assertReleaseOrigin, assertReleaseBaseline,
  assertVersionOnlyMetadata, assertReleaseLicense,
  prepareSourceProvenance, publishSourceBranch, publishSourceTag, publishSourceProvenance,
  acquireReleaseLease, assertReleaseLease, releaseReleaseLease, assertRemoteReleaseHead,
  archiveLegacyManifest, isNetworkFailure, isRetryableGit, fastQualificationPlan,
  RELEASE_COMMIT_PATHS, RELEASE_BRANCH, RELEASE_SOURCE_ID, RELEASE_FEED, RELEASE_LEASE_REF,
};
