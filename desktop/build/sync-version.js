'use strict';

/**
 * The single place a version number is written.
 *
 * An updater is, mechanically, a machine that compares version numbers - so having
 * several manifests drift apart (they all said 0.1.0 while commits claimed 0.11.0,
 * with no git tags at all) is not cosmetic, it is the thing that decides whether an
 * update is offered. This writes every manifest at once and refuses to go backwards.
 *
 * Run: node build/sync-version.js 0.12.0
 *      node build/sync-version.js --print
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const MANIFESTS = [
  path.join(ROOT, 'desktop', 'package.json'),
  path.join(ROOT, 'package.json'),
  path.join(ROOT, '.claude-plugin', 'plugin.json'),
];

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function parse(v) {
  const m = SEMVER.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
/** -1 / 0 / 1 */
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

function readManifests() {
  const out = [];
  for (const file of MANIFESTS) {
    if (!fs.existsSync(file)) continue;
    try {
      out.push({ file, json: JSON.parse(fs.readFileSync(file, 'utf8')) });
    } catch (err) {
      console.error(`sync-version: ${file} is not valid JSON: ${err.message}`);
      process.exit(1);
    }
  }
  return out;
}

function currentVersion() {
  const desktop = readManifests().find((m) => m.file.endsWith(path.join('desktop', 'package.json')));
  return desktop ? desktop.json.version : null;
}

/**
 * The last version actually PUBLISHED, from git tags.
 *
 * Deliberately not the manifest: an aborted release leaves the manifest already bumped,
 * and comparing against it would make retrying the same version impossible. What must
 * never happen is re-using a version that clients have already seen - and that is
 * exactly what the tags record.
 */
function lastPublished() {
  try {
    const tag = require('child_process')
      .execFileSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'], // "no names found" is expected before the first release
      })
      .trim();
    return parse(tag.replace(/^v/, ''));
  } catch {
    return null; // nothing published yet
  }
}

function main() {
  const arg = process.argv[2];
  if (!arg || arg === '--print') {
    const found = readManifests().map((m) => `${path.relative(ROOT, m.file)}: ${m.json.version}`);
    console.log(found.join('\n'));
    const versions = new Set(readManifests().map((m) => m.json.version));
    if (versions.size > 1) {
      console.error('\nsync-version: manifests DISAGREE. Run `node build/sync-version.js <version>`.');
      process.exit(1);
    }
    return;
  }

  const next = parse(arg);
  if (!next) {
    console.error(`sync-version: "${arg}" is not a valid version (expected MAJOR.MINOR.PATCH).`);
    process.exit(1);
  }
  const published = lastPublished();
  if (published && cmp(next, published) <= 0) {
    console.log(
      `  v${published.join('.')} is already released, and ${arg} is not higher.\n` +
        '  Clients only ever move to a HIGHER version, so publishing this again would\n' +
        '  reach nobody. Nothing to do.'
    );
    // A distinct code so the caller can tell "nothing to release" from "the build broke".
    process.exit(3);
  }
  if (currentVersion() === arg) {
    console.log(`  already at ${arg} (resuming an earlier run)`);
    return;
  }

  for (const m of readManifests()) {
    m.json.version = arg;
    fs.writeFileSync(m.file, JSON.stringify(m.json, null, 2) + '\n');
    console.log(`  set ${path.relative(ROOT, m.file)} -> ${arg}`);
  }
}

main();
