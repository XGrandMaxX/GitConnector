'use strict';

/**
 * One command to release: verify, build, prove, ask, upload, tag.
 *
 *   npm run ship -- 0.12.0        (or: ship.bat 0.12.0 from the repo root)
 *
 * The step people will want to remove is the mandatory smoke test in the middle.
 * Don't. Obfuscation is not deterministic and this pipeline pushes to EVERY install at
 * once - without a human confirming the built app actually starts, one bad build is a
 * simultaneous remote brick rather than an embarrassing email.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFileSync, spawn } = require('child_process');
const { uploadAll, exists, rangeWorks, authHeader, putText, tokenProblem } = require('./upload-gitlab');

const DESKTOP = path.join(__dirname, '..');
const ROOT = path.join(DESKTOP, '..');
const OUT = path.join(DESKTOP, 'release');
const NOTES = path.join(ROOT, 'RELEASE_NOTES.md');

// Everything here is invoked as a real executable (node, git) - never through npm/npx.
// On Windows those are .cmd shims, and current Node refuses to spawn a .cmd without a
// shell (EINVAL, a fix for CVE-2024-27980) while spawning it WITH a shell is deprecated
// for argument lists (DEP0190). Calling the tool's own JS entry point sidesteps both.
function run(cmd, args, opts = {}) {
  // stdin is deliberately NOT inherited. A child that reads or closes our stdin (the
  // builder does) leaves it at EOF, and the smoke-test prompt then reads an empty line
  // and aborts the release the instant it is printed. Children still write straight to
  // our stdout/stderr, so their progress output is unchanged.
  return execFileSync(cmd, args, { cwd: DESKTOP, stdio: ['ignore', 'inherit', 'inherit'], ...opts });
}
function capture(cmd, args, cwd = ROOT) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim();
}
/** Absolute path to electron-builder's CLI, so we can run it with plain `node`. */
function electronBuilderCli() {
  return require.resolve('electron-builder/out/cli/cli.js', { paths: [DESKTOP] });
}
function die(msg) {
  console.error('\n  RELEASE ABORTED: ' + msg + '\n');
  process.exit(1);
}
function step(n, msg) {
  // Leading blank line + carriage return: electron-builder leaves its progress line
  // un-terminated, which otherwise overwrites the start of the next heading.
  console.log(`\r\n[${n}] ${msg}`);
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

/** The last shipped version, from git tags - what clients will be diffing against. */
function previousVersion() {
  try {
    const tag = execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
      cwd: ROOT,
      encoding: 'utf8',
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
  return url;
}

async function main() {
  const version = process.argv[2];
  if (!version) die('usage: npm run ship -- <version>    e.g. npm run ship -- 0.12.0');

  step(1, 'Preflight');
  const token = process.env.GITLAB_DIST_TOKEN;
  const readToken = process.env.GITLAB_DIST_READ_TOKEN;
  // Check the SHAPE before spending a network call on it: the most common failure is
  // storing the example text from an instruction instead of the actual secret.
  const wp = tokenProblem(token);
  if (wp) die(`GITLAB_DIST_TOKEN ${wp}.\n  It should be the value copied from GitLab, e.g. starting with "glpat-".`);
  const rp = tokenProblem(readToken);
  if (rp) die(`GITLAB_DIST_READ_TOKEN ${rp}.\n  It should be the deploy token's PASSWORD, starting with "gldt-".`);
  const url = feedUrl();
  const dirty = capture('git', ['status', '--porcelain']);
  if (dirty) {
    // An aborted run leaves the version bump behind - changes WE made. Blocking the
    // retry on those would make one cancelled smoke test require a manual cleanup
    // before you could try again.
    const OURS = ['desktop/package.json', 'package.json', '.claude-plugin/plugin.json', 'desktop/package-lock.json'];
    const changed = dirty.split('\n').filter(Boolean).map(statusPath);
    const foreign = changed.filter((f) => !OURS.includes(f));
    if (foreign.length) {
      die('the working tree has uncommitted changes. Commit or stash first:\n  ' + foreign.join('\n  '));
    }
    console.log('  note: resuming after an aborted run (version files already bumped)');
  }
  if (!fs.existsSync(NOTES)) die('RELEASE_NOTES.md is missing - write one, it feeds the update prompt.');
  const notes = fs.readFileSync(NOTES, 'utf8');
  if (!new RegExp(`^##\\s*${version.replace(/\./g, '\\.')}\\b`, 'm').test(notes)) {
    die(`RELEASE_NOTES.md has no "## ${version}" section. Describe what changed before shipping it.`);
  }
  console.log('  ok: clean tree, tokens present, release notes present');

  // Prove the tokens actually work BEFORE spending three minutes on a build. A 401
  // discovered at the upload step wastes the whole build and the smoke test.
  const probeUrl = (url.endsWith('/') ? url : url + '/') + 'ship-preflight.txt';
  const wKind = Object.keys(authHeader(token))[0];
  const rKind = Object.keys(authHeader(process.env.GITLAB_DIST_READ_TOKEN))[0];
  console.log(`  write token sent as ${wKind}, app token sent as ${rKind}`);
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

  // And the OTHER token - the one that ships inside the app and does the downloading.
  // Checking only the write token is how a release once went out with a read token that
  // nobody could use: publishing succeeded, and every client silently failed to update.
  const feedFile = (url.endsWith('/') ? url : url + '/') + 'latest.yml';
  const readProbe = await new Promise((res) => {
    const u = new (require('url').URL)(feedFile);
    require('https')
      .get({ hostname: u.hostname, path: u.pathname, headers: authHeader(readToken) }, (r) => {
        r.resume();
        res(r.statusCode);
      })
      .on('error', () => res(0));
  });
  if (readProbe === 404) {
    console.log('  ok: read token accepted (no feed published yet - first release)');
  } else if (readProbe !== 200) {
    die(
      `the app's read token cannot fetch the update feed (HTTP ${readProbe}).\n` +
        `  It was sent as ${rKind}. Every client would silently fail to update.\n` +
        '  Check the deploy token in the dist project: Settings > Repository > Deploy tokens.\n' +
        '  It needs the read_package_registry scope and must not be expired.'
    );
  } else {
    console.log('  ok: the app\'s read token can fetch the update feed');
  }

  step(2, 'Version');
  run('node', ['build/sync-version.js', version]);

  step(3, 'winCodeSign cache');
  run('node', ['build/fix-wincodesign.js']);

  step(4, 'Staging + obfuscation');
  run('node', ['build/stage.js', '--obfuscate']);

  step(5, 'Build installer');
  fs.rmSync(OUT, { recursive: true, force: true });
  run(process.execPath, [electronBuilderCli(), '--win', 'nsis', '--publish', 'never']);

  step(6, 'Verify the feed manifest against the artifact on disk');
  const ymlPath = path.join(OUT, 'latest.yml');
  if (!fs.existsSync(ymlPath)) die('latest.yml was not produced - the publish config is probably missing.');
  const yml = fs.readFileSync(ymlPath, 'utf8');
  const mVer = /^version:\s*(.+)$/m.exec(yml);
  const mFile = /^\s*-\s*url:\s*(.+)$/m.exec(yml) || /^path:\s*(.+)$/m.exec(yml);
  const mSha = /sha512:\s*(.+)$/m.exec(yml);
  if (!mVer || !mFile || !mSha) die('latest.yml is not in the expected shape:\n' + yml);
  if (mVer[1].trim() !== version) die(`latest.yml says version ${mVer[1].trim()}, expected ${version}.`);
  const exeName = decodeURIComponent(mFile[1].trim());
  const exePath = path.join(OUT, exeName);
  if (!fs.existsSync(exePath)) die(`latest.yml points at ${exeName}, which is not in ${OUT}.`);
  // electron-updater compares base64 sha512, not hex - compute it the same way.
  const actual = crypto.createHash('sha512').update(fs.readFileSync(exePath)).digest('base64');
  if (actual !== mSha[1].trim()) die('sha512 in latest.yml does NOT match the built installer.');
  console.log(`  ok: ${exeName}, sha512 verified`);

  step(7, 'SMOKE TEST (required)');
  console.log('  Launching the installer for you - nothing needs to be pasted here.');
  console.log('  ' + exePath);
  try {
    // Spawn the installer directly and detached: going through `cmd /c start` would
    // drag in cmd's own quoting rules for a path we do not control.
    spawn(exePath, [], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    console.log('  (could not launch it automatically - open the path above by hand)');
  }
  console.log('\n  Install it, start the app, and check: repo opens, Local Changes lists');
  console.log('  files, Stage/Unstage works, Coordination opens.');
  // Re-ask rather than aborting on stray input: a mistyped or pasted line used to
  // throw away a completed build.
  let answer = '';
  for (;;) {
    answer = await ask('\n  Take your time. When you have checked it, answer y or n: ');
    if (answer === null) {
      die('cannot read your answer - this console has no input.\n' +
        '  Run ship.bat from a normal terminal window (not from an editor task runner).');
    }
    if (['y', 'yes', 'n', 'no'].includes(answer)) break;
    // Bare Enter is NOT taken as "no": that is how a stray keypress used to discard a
    // finished build. Declining has to be typed.
    console.log('  Please type y (it works, publish it) or n (abort, upload nothing).');
  }
  if (answer[0] !== 'y') {
    die('smoke test not confirmed. Nothing was uploaded.\n' +
      '  Nothing is broken - just run the same command again when ready.');
  }

  step(8, 'Upload (latest.yml last - it is the commit point)');
  const blockmap = exePath + '.blockmap';
  // Fatal, not optional: without a blockmap, clients cannot diff against this release
  // and every future update from it downloads the whole installer - with no error
  // anywhere to tell you why.
  if (!fs.existsSync(blockmap)) die('the .blockmap was not produced - differential updates would be dead.');
  const files = [exePath, blockmap, ymlPath];
  await uploadAll({ baseUrl: url, token, files });

  step(9, 'Prove differential updates still work');
  const base = url.endsWith('/') ? url : url + '/';
  // The client derives the previous blockmap URL by substituting the old version into
  // this file's name. If that artifact is gone (retention policy, manual pruning),
  // everyone on the previous version silently downloads the full installer.
  const prev = previousVersion();
  if (prev) {
    const prevBlockmap = base + encodeURIComponent(exeName.replace(version, prev)) + '.blockmap';
    const found = await exists(prevBlockmap, token).catch(() => false);
    console.log(found
      ? `  ok: previous blockmap present (${prev}) - clients on ${prev} will download only the changed blocks`
      : `  WARNING: no blockmap for ${prev} on the server. Clients on ${prev} will download the FULL installer.`);
  } else {
    console.log('  (first release - nothing to diff against yet)');
  }
  // The differential downloader does not verify this at runtime; a 200-with-full-body
  // is written as if it were the requested range and only fails at the final checksum.
  const rng = await rangeWorks(base + encodeURIComponent(exeName), token).catch((e) => ({ ok: false, status: e.message }));
  console.log(rng.ok
    ? '  ok: server honours Range requests (206)'
    : `  WARNING: Range request returned ${rng.status} instead of 206 - updates will fall back to full downloads.`);

  step(10, 'Tag');
  // The artifacts are already published by this point, so nothing here may abort the
  // run. A clean tree simply means the version bump was committed by hand earlier -
  // that is normal, not a failure.
  const pending = capture('git', ['status', '--porcelain']);
  if (pending) {
    run('git', ['add', '-A'], { cwd: ROOT });
    run('git', ['commit', '-m', `release ${version}`], { cwd: ROOT });
  } else {
    console.log('  nothing to commit - the version bump is already in a commit');
  }
  try {
    run('git', ['tag', `v${version}`], { cwd: ROOT });
    console.log(`  tagged v${version}`);
  } catch {
    console.log(`  tag v${version} already exists - leaving it alone`);
  }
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
  console.log('\n  Осталось сохранить историю:');
  console.log('    git push && git push --tags\n');

  console.log(`\n  DONE. Clients will offer ${version} within 4 hours, or immediately via tray > Check for updates.\n`);
}

main().catch((err) => die(err && err.message ? err.message : String(err)));
