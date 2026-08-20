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
const PACKAGE_LOCK = path.join(ROOT, 'desktop', 'package-lock.json');
const MANIFESTS = [
  path.join(ROOT, 'desktop', 'package.json'),
  PACKAGE_LOCK,
  path.join(ROOT, 'package.json'),
  path.join(ROOT, '.claude-plugin', 'plugin.json'),
];

// A prerelease tag is allowed (0.18.0-beta.1): a big change ships as a beta first, and the
// updater only ever offers it on the beta channel. The suffix has to parse and ORDER, or a
// beta could not be compared against the last published release.
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function parse(v) {
  const m = SEMVER.exec(String(v || '').trim());
  if (!m) return null;
  return { main: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}
function fmt(p) {
  return p.main.join('.') + (p.pre.length ? '-' + p.pre.join('.') : '');
}
/**
 * Precedence of prerelease identifiers, per semver: a version WITH a prerelease is lower than
 * the same one without (0.18.0-beta.1 < 0.18.0); among prereleases, numeric fields compare
 * numerically, a numeric field is lower than an alphanumeric one, and a shorter run of equal
 * fields is lower (beta < beta.1 < beta.2 < rc.1).
 */
function cmpPre(a, b) {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const ai = a[i]; const bi = b[i];
    const an = /^\d+$/.test(ai); const bn = /^\d+$/.test(bi);
    if (an && bn) { if (Number(ai) !== Number(bi)) return Number(ai) < Number(bi) ? -1 : 1; }
    else if (an !== bn) return an ? -1 : 1;
    else if (ai !== bi) return ai < bi ? -1 : 1;
  }
  return 0;
}
/** -1 / 0 / 1 */
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.main[i] !== b.main[i]) return a.main[i] < b.main[i] ? -1 : 1;
  return cmpPre(a.pre, b.pre);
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

function isPackageLock(file) {
  return path.resolve(file) === path.resolve(PACKAGE_LOCK);
}

/** Every version slot that must agree. package-lock has a second root-package slot. */
function versionSlots(file, json) {
  const rel = path.relative(ROOT, file);
  const slots = [{ name: rel, version: json.version }];
  if (isPackageLock(file)) {
    slots.push({
      name: `${rel} packages[\"\"]`,
      version: json.packages && json.packages[''] && json.packages[''].version,
    });
  }
  return slots;
}

function setManifestVersion(file, json, version) {
  json.version = version;
  if (isPackageLock(file)) {
    if (!json.packages || !json.packages['']) {
      throw new Error(`${path.relative(ROOT, file)} has no packages[\"\"] root entry`);
    }
    json.packages[''].version = version;
  }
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
    const found = readManifests().flatMap((m) => versionSlots(m.file, m.json));
    console.log(found.map((s) => `${s.name}: ${s.version}`).join('\n'));
    const versions = new Set(found.map((s) => s.version));
    if (versions.size > 1) {
      console.error('\nsync-version: manifests DISAGREE. Run `node build/sync-version.js <version>`.');
      process.exit(1);
    }
    return;
  }

  const next = parse(arg);
  if (!next) {
    console.error(`sync-version: "${arg}" is not a valid version (expected MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-prerelease).`);
    process.exit(1);
  }
  const published = lastPublished();
  if (published && cmp(next, published) <= 0) {
    console.log(
      `  v${fmt(published)} is already released, and ${arg} is not higher.\n` +
        '  Clients only ever move to a HIGHER version, so publishing this again would\n' +
        '  reach nobody. Nothing to do.'
    );
    // A distinct code so the caller can tell "nothing to release" from "the build broke".
    process.exit(3);
  }
  const manifests = readManifests();
  const allCurrent = manifests.flatMap((m) => versionSlots(m.file, m.json))
    .every((slot) => slot.version === arg);
  if (currentVersion() === arg && allCurrent) {
    console.log(`  already at ${arg} (resuming an earlier run)`);
    return;
  }

  for (const m of manifests) {
    try {
      setManifestVersion(m.file, m.json, arg);
    } catch (err) {
      console.error(`sync-version: ${err.message}`);
      process.exit(1);
    }
    fs.writeFileSync(m.file, JSON.stringify(m.json, null, 2) + '\n');
    console.log(`  set ${path.relative(ROOT, m.file)} -> ${arg}`);
  }
}

if (require.main === module) main();
module.exports = { parse, cmp, fmt, cmpPre, versionSlots, setManifestVersion };
