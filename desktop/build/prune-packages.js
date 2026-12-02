'use strict';

/**
 * Keep the package registry from growing without end.
 *
 * Every release adds ~75 MB and nothing ever removed it, so the dist project had grown
 * to 7.3 GB across 99 installers - of which exactly one is ever installed by anybody.
 * This keeps the newest N of each channel and deletes the rest, together with the
 * .blockmap that belongs to each.
 *
 * Channels are counted separately. Betas are published far more often than stable
 * builds, so a single combined limit would push every stable version out of the registry
 * within a week and leave nothing to roll back to.
 *
 * latest.yml and beta.yml are never touched: they are the feed itself, re-uploaded on
 * every release, and deleting one takes the whole channel offline.
 */

const https = require('https');

/** 0.14.4 -> [0,14,4,''] ; 0.15.0-beta.2 -> [0,15,0,'beta.2'] */
function parseVersion(name) {
  const m = /GitConnector-Setup-(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?\.exe$/.exec(name);
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] || '' };
}

/** Newest last. A prerelease sorts BEFORE the release of the same numbers, as semver says. */
function compareVersions(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre && b.pre) return 1;   // 1.0.0 > 1.0.0-beta
  if (a.pre && !b.pre) return -1;
  if (a.pre === b.pre) return 0;
  // Same numbers, both prereleases: compare dot-separated parts, numbers numerically.
  const pa = a.pre.split('.');
  const pb = b.pre.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x - +y; }
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Decide what to delete.
 *
 * @param {Array<{id:number,file_name:string,created_at:string}>} files  every file in the package
 * @param {number} keep  how many installers to keep per channel
 * @param {Array<string>|null} keepInstallers  verified installers that must remain available
 * @param {object} options
 * @param {boolean} options.preserveRecent  also retain ordinary top-N history during migration
 * @returns {{keep:Array, remove:Array, byChannel:Object}}
 */
function plan(files, keep = 10, keepInstallers = null, { preserveRecent = false } = {}) {
  const installers = [];
  for (const f of files) {
    const v = parseVersion(f.file_name);
    if (v) installers.push({ ...f, v, channel: v.pre ? 'beta' : 'stable' });
  }

  // A name uploaded twice leaves two stored copies; only the newest upload is reachable,
  // so the older ones are deleted regardless of where the version sorts.
  const newestByName = new Map();
  for (const f of installers) {
    const prev = newestByName.get(f.file_name);
    if (!prev || Date.parse(f.created_at) > Date.parse(prev.created_at)) newestByName.set(f.file_name, f);
  }
  const superseded = installers.filter((f) => newestByName.get(f.file_name) !== f);

  const kept = [];
  const dropped = [...superseded];
  const byChannel = {};
  const exactKeep = keepInstallers == null ? null : new Set(keepInstallers);
  for (const channel of ['stable', 'beta']) {
    const list = [...newestByName.values()]
      .filter((f) => f.channel === channel)
      .sort((a, b) => compareVersions(a.v, b.v));
    // The verified manifest is always a retention floor: newer unverified installers
    // cannot evict a rollback that clients are still offered. A schema migration can
    // additionally preserve ordinary top-N history, without pretending those legacy
    // artifacts have integrity/provenance metadata. Otherwise the first verified
    // manifest would contain only the current build and delete every older release.
    const recentNames = new Set(list.slice(-keep).map((f) => f.file_name));
    const shouldKeep = (f) => exactKeep
      ? exactKeep.has(f.file_name) || (preserveRecent && recentNames.has(f.file_name))
      : recentNames.has(f.file_name);
    const keepThese = list.filter(shouldKeep);
    const dropThese = list.filter((f) => !shouldKeep(f));
    byChannel[channel] = { total: list.length, keeping: keepThese.length, dropping: dropThese.length };
    kept.push(...keepThese);
    dropped.push(...dropThese);
  }

  // A .blockmap is only usable next to its installer, so it goes when that installer
  // goes - and also when the installer is not there at all, which is what an interrupted
  // run leaves behind.
  const liveInstallers = new Set(kept.map((f) => f.file_name));
  const blockmaps = files.filter((f) => f.file_name.endsWith('.blockmap') &&
    !liveInstallers.has(f.file_name.replace(/\.blockmap$/, '')));

  // The feed files are re-uploaded on every release and every upload is STORED, so a
  // hundred releases leave a hundred copies of latest.yml. Only the newest is ever
  // served; the rest are dead weight. The newest of each name is never touched, because
  // that one IS the channel.
  const feeds = files.filter((f) => /^(latest|beta)\.yml$/.test(f.file_name));
  const newestFeed = new Map();
  for (const f of feeds) {
    const prev = newestFeed.get(f.file_name);
    if (!prev || Date.parse(f.created_at) > Date.parse(prev.created_at)) newestFeed.set(f.file_name, f);
  }
  const staleFeeds = feeds.filter((f) => newestFeed.get(f.file_name) !== f);

  return { keep: kept, remove: [...dropped, ...blockmaps, ...staleFeeds], byChannel };
}

// --------------------------------------------------------------------------
// GitLab side
// --------------------------------------------------------------------------

function once(method, path, token) {
  return new Promise((resolve) => {
    const req = https.request(
      { method, hostname: 'gitlab.com', path, headers: { 'PRIVATE-TOKEN': token } },
      (r) => {
        let b = '';
        r.on('data', (c) => (b += c));
        r.on('end', () => {
          let json = null;
          try { json = JSON.parse(b); } catch { /* not all responses have a body */ }
          resolve({ status: r.statusCode, json, retryAfter: Number(r.headers['retry-after']) || 0 });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, error: e.message }));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One call, with patience for a rate limit.
 *
 * Deleting a hundred files in a row is enough to hit GitLab's per-minute cap, and the
 * first run of this left 46 files behind with nothing but an HTTP 429 to show for it.
 * The server says how long to wait; when it does not, back off and try again.
 */
async function api(method, path, token) {
  let wait = 2000;
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await once(method, path, token);
    // 0 is a connection that dropped before any answer; 502-504 a proxy hiccup.
    if (r.status !== 429 && r.status !== 0 && !(r.status >= 502 && r.status <= 504)) return r;
    if (attempt === 5) return r;
    await sleep(r.retryAfter ? r.retryAfter * 1000 : wait);
    wait = Math.min(30000, wait * 2);
  }
  return { status: 429 };
}

async function allFiles(projectId, packageId, token, request = api) {
  let out = [];
  for (let page = 1; page <= 50; page++) {
    const r = await request('GET', `/api/v4/projects/${projectId}/packages/${packageId}/package_files?per_page=100&page=${page}`, token);
    if (r.status !== 200 || !Array.isArray(r.json)) {
      throw new Error(`could not list package ${packageId} files page ${page} (HTTP ${r.status})`);
    }
    if (!r.json.length) return out;
    out = out.concat(r.json);
    if (r.json.length < 100) return out;
  }
  throw new Error(`package ${packageId} has more than 5000 files; refusing a partial registry view`);
}

async function allPackages(projectId, token, request = api) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const r = await request(
      'GET', `/api/v4/projects/${projectId}/packages?per_page=100&page=${page}`, token
    );
    if (r.status !== 200 || !Array.isArray(r.json)) {
      throw new Error(`could not list release packages page ${page} (HTTP ${r.status})`);
    }
    if (!r.json.length) return out;
    out.push(...r.json);
    if (r.json.length < 100) return out;
  }
  throw new Error('more than 5000 release packages; refusing a partial registry view');
}

/** Select the one package addressed by the configured generic-package feed URL. */
function releasePackage(packages, packageName, packageVersion) {
  if (!packageName || !packageVersion) {
    throw new Error('release package name/version are required');
  }
  const matches = (Array.isArray(packages) ? packages : []).filter((pkg) =>
    pkg && pkg.package_type === 'generic' &&
    pkg.name === packageName && pkg.version === packageVersion
  );
  if (matches.length > 1) {
    throw new Error(
      `ambiguous generic package ${packageName}/${packageVersion}: ${matches.length} records`
    );
  }
  return matches[0] || null;
}

/**
 * @param {object} o
 * @param {string} o.projectId
 * @param {string} o.token      needs api scope
 * @param {number} [o.keep]     installers per channel
 * @param {boolean} [o.dryRun]  list what would go, delete nothing
 * @param {boolean} [o.preserveRecent]  retain top-N legacy history in addition to verified builds
 */
async function prune({
  projectId, token, packageName, packageVersion, keep = 10, dryRun = false,
  keepInstallers = null, preserveRecent = false, log = console.log, request = api,
}) {
  const packages = await allPackages(projectId, token, request);
  const pkg = releasePackage(packages, packageName, packageVersion);
  if (!pkg) {
    log(`  release package ${packageName}/${packageVersion} is absent; nothing to remove`);
    return { ok: true, removed: 0, freed: 0 };
  }
  let removed = 0;
  let freed = 0;
  const files = await allFiles(projectId, pkg.id, token, request);
  const p = plan(files, keep, keepInstallers, { preserveRecent });
  for (const ch of ['stable', 'beta']) {
    const c = p.byChannel[ch];
    if (c && c.total) log(`  ${ch}: ${c.total} found, keeping ${c.keeping}, removing ${c.dropping}`);
  }
  if (!p.remove.length) {
    log('  nothing to remove');
    return { ok: true, removed: 0, freed: 0 };
  }
  if (dryRun) {
    for (const f of p.remove) log('    would remove ' + f.file_name);
    return { ok: true, removed: p.remove.length, freed: 0 };
  }
  for (const f of p.remove) {
    const r = await request(
      'DELETE', `/api/v4/projects/${projectId}/packages/${pkg.id}/package_files/${f.id}`, token
    );
    // 404 means somebody already removed it - not a failure worth stopping a release for.
    if (r.status === 204 || r.status === 200 || r.status === 404) { removed++; freed += f.size || 0; }
    else log(`    could not remove ${f.file_name} (HTTP ${r.status})`);
  }
  const mb = (freed / 1024 / 1024).toFixed(0);
  log(`  removed ${removed} file(s)${freed ? `, freed ~${mb} MB` : ''}`);
  return { ok: true, removed, freed };
}

/**
 * The builds a client could install, newest first.
 *
 * Published as a file rather than queried by the app: the token inside the application is
 * a deploy token scoped to downloading package files, and deliberately cannot list a
 * project or read its API. So the release writes the answer down where that token can
 * reach it.
 */
async function listBuilds({
  projectId, token, packageName, packageVersion, request = api,
}) {
  const packages = await allPackages(projectId, token, request);
  const pkg = releasePackage(packages, packageName, packageVersion);
  if (!pkg) return [];
  const out = [];
  const files = await allFiles(projectId, pkg.id, token, request);
  // Return every newest installer. assembleManifest() intersects this with the prior
  // verified metadata and applies the per-channel cap; unverified orphans cannot consume
  // a retention slot before that integrity decision.
  for (const f of plan(files, Number.MAX_SAFE_INTEGER).keep) {
    out.push({ version: `${f.v.major}.${f.v.minor}.${f.v.patch}${f.v.pre ? '-' + f.v.pre : ''}`,
      channel: f.channel, file: f.file_name, size: f.size || 0, date: f.created_at || '' });
  }
  // Newest first: the list is read top-down and the interesting one is at the top.
  return out.sort((a, b) => compareVersions(
    parseVersion(`GitConnector-Setup-${b.version}.exe`),
    parseVersion(`GitConnector-Setup-${a.version}.exe`)
  ));
}

module.exports = {
  parseVersion, compareVersions, plan, prune, listBuilds, allFiles, allPackages, releasePackage,
};
