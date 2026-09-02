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
const DESKTOP_PACKAGE_LOCK = path.join(ROOT, 'desktop', 'package-lock.json');
const ROOT_PACKAGE_LOCK = path.join(ROOT, 'package-lock.json');
const PACKAGE_LOCKS = new Set([DESKTOP_PACKAGE_LOCK, ROOT_PACKAGE_LOCK].map((p) => path.resolve(p)));
const MANIFESTS = [
  path.join(ROOT, 'desktop', 'package.json'),
  DESKTOP_PACKAGE_LOCK,
  path.join(ROOT, 'package.json'),
  ROOT_PACKAGE_LOCK,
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
  return PACKAGE_LOCKS.has(path.resolve(file));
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
 * The last version actually PUBLISHED, from tags visible on the source remote.
 *
 * Deliberately not the manifest: an aborted release leaves the manifest already bumped,
 * and comparing against it would make retrying the same version impossible. What must
 * never happen is re-using a version that clients have already seen - and that is
 * exactly what the tags record.
 */
function publishedTagsFromLsRemote(text) {
  const byName = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{40,64})\s+refs\/tags\/v([^\s^]+)(\^\{\})?$/.exec(line.trim());
    if (!m) continue;
    const version = parse(m[2]);
    if (!version) continue;
    let record = byName.get(m[2]);
    if (!record) {
      record = { name: m[2], version, direct: '', peeled: '', annotated: false };
      byName.set(m[2], record);
    }
    if (m[3]) { record.peeled = m[1]; record.annotated = true; }
    else record.direct = m[1];
  }
  return [...byName.values()].map((record) => ({
    ...record,
    // Lightweight refs point directly at the commit; annotated refs need the peeled line.
    commit: record.peeled || record.direct,
  }));
}

function publishedVersionsFromLsRemote(text) {
  return publishedTagsFromLsRemote(text).map((record) => record.version);
}

function lastPublished() {
  try {
    const out = require('child_process')
      .execFileSync('git', ['ls-remote', '--tags', 'origin', 'refs/tags/v*'], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      .trim();
    const tags = publishedTagsFromLsRemote(out);
    return tags.reduce((best, tag) => !best || cmp(tag.version, best.version) > 0 ? tag : best, null);
  } catch (err) {
    console.error(
      'sync-version: could not verify published versions on origin; refusing to guess.\n' +
      String(err && (err.stderr || err.message) || err).trim()
    );
    process.exit(1);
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
  const manifests = readManifests();
  const allCurrent = manifests.flatMap((m) => versionSlots(m.file, m.json))
    .every((slot) => slot.version === arg);
  const published = lastPublished();
  if (published && cmp(next, published.version) <= 0) {
    console.log(
      `  v${fmt(published.version)} is already released, and ${arg} is not higher.\n` +
        '  Release versions and installer bytes are immutable. Use a HIGHER version;\n' +
        '  an interrupted tagged release is recovered by publishing the next version.'
    );
    // A distinct code so the caller can tell "nothing to release" from "the build broke".
    process.exit(3);
  }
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
module.exports = {
  parse, cmp, fmt, cmpPre, versionSlots, setManifestVersion,
  publishedVersionsFromLsRemote, publishedTagsFromLsRemote,
};
