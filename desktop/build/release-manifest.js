'use strict';

const { normalizeBuildEntry, normalizeReleaseDate, verifiedBuilds } = require('../src/main/update-integrity');

/** Parse the previous rollback manifest. Only 404 means there genuinely is no predecessor. */
function previousDocument(response) {
  if (response && response.status === 404) return null;
  if (!response || response.status !== 200) {
    throw new Error(`could not read the existing versions.json (HTTP ${response && response.status || 0})`);
  }
  let parsed;
  try { parsed = JSON.parse(response.body); }
  catch (err) { throw new Error(`existing versions.json is invalid JSON: ${err.message}`); }
  if (!parsed || !Array.isArray(parsed.builds)) {
    throw new Error('existing versions.json has no builds array');
  }
  if (parsed.schemaVersion != null && ![1, 2].includes(parsed.schemaVersion)) {
    throw new Error('existing versions.json uses an unsupported schema');
  }
  if (parsed.schemaVersion === 2 && !canonicalManifest(parsed)) {
    throw new Error('existing verified versions.json contains incomplete or duplicate metadata');
  }
  return parsed;
}

function previousBuilds(response) {
  const parsed = previousDocument(response);
  return parsed ? verifiedBuilds(parsed.builds) : [];
}

/** Keep the original legacy inventory without pretending it proves executable integrity. */
function legacyManifestArchive(response, version) {
  const parsed = previousDocument(response);
  if (!parsed) return null;
  const omittedBuilds = parsed.builds.length - verifiedBuilds(parsed.builds).length;
  if (!omittedBuilds) return null;
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(version))) {
    throw new Error('invalid release version for the legacy manifest archive');
  }
  return { file: `versions-before-${version}.json`, body: response.body, omittedBuilds };
}

/**
 * Preserve only rollback entries that both have release-produced integrity metadata and
 * are still present in a complete registry listing. Insert the current build exactly once.
 */
function assembleManifest({ previous, registry, current, keepPerChannel = 10 }) {
  const normalizedCurrent = normalizeBuildEntry(current);
  if (!normalizedCurrent || !normalizedCurrent.sourceCommit || !normalizedCurrent.sourceTag) {
    throw new Error('current build metadata is incomplete');
  }
  if (!Number.isInteger(keepPerChannel) || keepPerChannel < 1) {
    throw new Error('keepPerChannel must be a positive integer');
  }
  const oldByFile = new Map(verifiedBuilds(previous).map((b) => [b.file, b]));
  const carried = [];
  for (const item of Array.isArray(registry) ? registry : []) {
    if (!item || item.file === normalizedCurrent.file || !oldByFile.has(item.file)) continue;
    const old = oldByFile.get(item.file);
    if (!old.sourceCommit || !old.sourceTag) {
      throw new Error(`rollback metadata has no source provenance for ${item.file}`);
    }
    if (!Number.isSafeInteger(item.size) || item.size !== old.size) {
      throw new Error(
        `rollback registry size changed for ${item.file} (${item.size}/${old.size}); refusing stale metadata`
      );
    }
    // Do not let a fresh registry listing overwrite release-produced integrity metadata,
    // and do not let stale metadata hide a changed registry size. ship.js re-downloads and
    // hashes every entry carried from here before versions.json is published.
    const date = old.date || normalizeReleaseDate(item.date);
    carried.push({ ...old, ...(date ? { date } : {}) });
  }
  // listBuilds is newest-first. Count the current build inside the same per-channel
  // retention limit that prune() applies later; otherwise the manifest advertises eleven
  // builds, then cleanup deletes the oldest one and leaves a dead rollback button.
  const counts = { stable: 0, beta: 0 };
  const builds = [];
  for (const build of verifiedBuilds([normalizedCurrent, ...carried])) {
    if (counts[build.channel] >= keepPerChannel) continue;
    counts[build.channel]++;
    builds.push(build);
  }
  if (!builds.length || builds[0].file !== normalizedCurrent.file) {
    throw new Error('current build was rejected while assembling versions.json');
  }
  return { schemaVersion: 2, builds };
}

function canonicalManifest(document) {
  if (!document || document.schemaVersion !== 2 || !Array.isArray(document.builds)) return null;
  const builds = verifiedBuilds(document.builds);
  if (builds.length !== document.builds.length) return null;
  const fields = ['version', 'channel', 'file', 'size', 'sha512', 'sourceCommit', 'sourceTag'];
  return {
    schemaVersion: 2,
    builds: builds.map((build) => ({ ...Object.fromEntries(fields.map((key) => [key, build[key] || ''])),
      ...(build.date ? { date: build.date } : {}) })),
  };
}

/** Prove the read-only client sees the complete ordered manifest just written. */
function verifyPublishedManifest(response, expectedManifest) {
  if (!response || response.status !== 200) {
    throw new Error(`could not read back versions.json (HTTP ${response && response.status || 0})`);
  }
  let parsed;
  try { parsed = JSON.parse(response.body); }
  catch (err) { throw new Error(`published versions.json is invalid JSON: ${err.message}`); }
  const expected = canonicalManifest(expectedManifest);
  const actual = canonicalManifest(parsed);
  if (!expected || !actual || JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error('published versions.json does not match the complete intended manifest');
  }
  return actual;
}

module.exports = {
  previousBuilds, legacyManifestArchive, assembleManifest, verifyPublishedManifest, canonicalManifest,
};
