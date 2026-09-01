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
  {
    const r = spawnSync('node', [path.join(DESKTOP, 'build', 'sync-version.js'), version],
      { cwd: DESKTOP, stdio: 'inherit' });
    if (r.status === 3) {
      // Not a failure: there is simply nothing newer to publish.
      console.log('\n  Nothing was uploaded, and nothing needed to be.\n' +
        '  To publish new work:  npm run bump  ->  add a "## <version>" section to\n' +
        '  RELEASE_NOTES.md  ->  run this again.\n');
      process.exit(0);
    }
    if (r.status !== 0) die('could not set the version.');
  }

  step(3, 'winCodeSign cache');
  run('node', ['build/fix-wincodesign.js']);

  step(4, 'Staging + obfuscation');
  run('node', ['build/stage.js', '--obfuscate']);

  // A version carrying a prerelease tag (0.15.0-beta.1) is a beta.
  const isBeta = /-/.test(version);
  const channel = isBeta ? 'beta' : 'latest';

  step(5, 'Build installer');
  fs.rmSync(OUT, { recursive: true, force: true });
  run(process.execPath, [electronBuilderCli(), '--win', 'nsis', '--publish', 'never']);

  step(6, 'Verify the feed manifest against the artifact on disk');
  // The build config pins publish.channel to "latest", so electron-builder always writes
  // latest.yml - which is what we WANT baked into the installer, because the client's channel
  // is chosen at runtime (autoUpdater.channel defaults to latest) and a beta install must
  // auto-update to stable only. For a beta, the feed we publish is the SAME manifest under
  // the beta name: rename latest.yml -> beta.yml so only the beta channel carries this build
  // and the real latest.yml on the server (the last stable) is never touched. The manifest
  // body has no channel field, so the rename is purely a filename.
  const ymlPath = path.join(OUT, `${channel}.yml`);
  if (isBeta) {
    const built = path.join(OUT, 'latest.yml');
    if (!fs.existsSync(built)) die(`latest.yml was not produced for ${version}; cannot form the beta feed.`);
    fs.renameSync(built, ymlPath);
  }
  if (!fs.existsSync(ymlPath)) die(`${channel}.yml was not produced. Expected it for version ${version}.`);
  console.log(`  channel: ${isBeta ? 'beta' : 'stable'}`);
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

  step(7, 'Smoke test the built app');
  // This replaces "install it and click around", and it replaces it because that step
  // failed: 0.4.8 shipped with every row of Local Changes reading "false", and whoever
  // ran the manual check happened to have no local changes at that moment, so the list
  // was empty and there was nothing to see. The automated one always has changes to
  // show, always looks, and runs against build/stage - the obfuscated code that is
  // actually inside the installer, not the readable sources.
  const usageSmoke = spawnSync(process.execPath, [
    path.join(DESKTOP, 'test', 'usage-worker-smoke.js'),
    path.join(DESKTOP, 'build', 'stage', 'src', 'main'),
  ], { cwd: DESKTOP, stdio: 'inherit' });
  if (usageSmoke.status !== 0) {
    die('the staged AI usage worker failed its smoke test. Nothing was uploaded.');
  }
  const smoke = spawnSync(process.execPath, [path.join(DESKTOP, 'test', 'smoke.js')], {
    cwd: DESKTOP, stdio: 'inherit',
  });
  if (smoke.status !== 0) {
    die('the built app failed its smoke test. Nothing was uploaded.\n' +
      '  Scroll up for the failing checks - they name what broke.');
  }

  // --ask keeps the old behaviour on top: useful when the change is visual and no
  // assertion can judge it.
  if (process.argv.includes('--ask')) {
    console.log('\n  Launching the installer so you can look at it as well.');
    console.log('  ' + exePath);
    try {
      spawn(exePath, [], { detached: true, stdio: 'ignore' }).unref();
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

  step(8, 'Upload (latest.yml last - it is the commit point)');
  const blockmap = exePath + '.blockmap';
  // Fatal, not optional: without a blockmap, clients cannot diff against this release
  // and every future update from it downloads the whole installer - with no error
  // anywhere to tell you why.
  if (!fs.existsSync(blockmap)) die('the .blockmap was not produced - differential updates would be dead.');
  const files = [exePath, blockmap, ymlPath];
  // A stable release is also the newest thing a beta tester should be offered. Without
  // this, someone on the beta channel sits on the last beta forever while stable moves
  // past it - the channel would mean "older", which is not what anyone signed up for.
  if (!isBeta) {
    const betaCopy = path.join(OUT, 'beta.yml');
    fs.copyFileSync(ymlPath, betaCopy);
    files.push(betaCopy);
    console.log('  stable release: beta.yml points at it too');
  }
  await uploadAll({ baseUrl: url, token, files });

  step(9, 'Prove a client can actually download this');
  const base = url.endsWith('/') ? url : url + '/';
  // Clients download the whole installer (see updater.js: GitLab's single-use signed
  // URLs make block-level diffs impossible), so what matters is that the artifact is
  // reachable with the token that ships inside the app - not that Range works.
  const reachable = await exists(base + encodeURIComponent(exeName), readToken).catch(() => false);
  if (!reachable) {
    console.log('  WARNING: the app\'s read token could not fetch the installer just uploaded.');
  } else {
    console.log("  ok: the app's read token can download the installer");
  }

  step(10, 'Publish the list of builds');
  // The app cannot ask the registry what exists: the token inside it can download package
  // files and nothing else, by design. So the list is published AS a package file, next to
  // the installers it describes, and read with the same token.
  {
    const projectId = /\/projects\/(\d+)\//.exec(url);
    if (!projectId) console.log('  skipped: no project id in the publish URL');
    else {
      try {
        const { listBuilds } = require('./prune-packages');
        const builds = await listBuilds({ projectId: projectId[1], token, keep: 10 });
        // The version just uploaded may not be in the listing yet; it is certainly available.
        if (!builds.some((b) => b.version === version)) {
          builds.unshift({ version, channel: isBeta ? 'beta' : 'stable', file: exeName, size: fs.statSync(exePath).size });
        }
        const listUrl = (url.endsWith('/') ? url : url + '/') + 'versions.json';
        const r = await putText(listUrl, JSON.stringify({ builds }, null, 2), token);
        console.log(r.status === 200 || r.status === 201
          ? `  versions.json: ${builds.length} build(s)`
          : `  versions.json failed (HTTP ${r.status}) - the app will fall back to the update feed`);
      } catch (e) {
        console.log('  versions.json skipped: ' + e.message);
      }
    }
  }

  step(11, 'Trim the registry');
  // After the upload, never before: if the cleanup ran first and the upload then failed,
  // the newest kept version would be one nobody can install.
  {
    const projectId = /\/projects\/(\d+)\//.exec(url);
    if (!projectId) console.log('  skipped: no project id in the publish URL');
    else {
      const { prune } = require('./prune-packages');
      await prune({ projectId: projectId[1], token, keep: 10 })
        .catch((e) => console.log('  cleanup failed (the release is published): ' + e.message));
    }
  }

  step(12, 'Tag');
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
