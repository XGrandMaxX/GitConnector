'use strict';

// Published work is not an active edit. Keep one metadata-only receipt per
// (path, author), so an offline checkout remains protected until it takes the work.
// Fetching objects is NOT a receipt: only HEAD ancestry or the committed file blob is.
const { pathKey, gitOut, runGit, blobAtRev, isAncestor, nowIso } = require('./util');
const PREFIX = 'delivery/';
const histories = new Map(), verdicts = new Map();
const validHash = value => /^[a-f0-9]{40,64}$/.test(value || '');
const storePath = (rel, owner) => `${PREFIX}${pathKey(rel)}/o-${pathKey(owner)}.json`;
function remember(map, key, value, limit) {
  map.delete(key); map.set(key, value);
  while (map.size > limit) map.delete(map.keys().next().value);
  return value;
}
function allRecords(store, paths) {
  const wanted = paths ? new Set(paths.map(pathKey)) : null;
  const records = [];
  // One registry walk for a whole batch, not one full scan per requested file.
  for (const p of store.listPrefix(PREFIX)) {
    if (wanted && !wanted.has(p.slice(PREFIX.length, p.indexOf('/', PREFIX.length)))) continue;
    try {
      const rec = JSON.parse(store.read(p));
      if (rec?.status === 'published' && typeof rec.path === 'string' && typeof rec.owner === 'string' &&
          validHash(rec.publishedCommit) && (rec.publishedBlob === null || validHash(rec.publishedBlob)) &&
          p === storePath(rec.path, rec.owner)) records.push(rec);
    } catch { /* Malformed metadata never proves reception. Active locks remain separate. */ }
  }
  return records;
}
function checkout(root) {
  const head = gitOut(['rev-parse', '--verify', 'HEAD'], { cwd: root });
  if (!validHash(head)) return { head: null, reachable: new Set(), complete: false };
  const key = root + '|' + head;
  if (histories.has(key)) return histories.get(key);
  const result = runGit(['rev-list', '--max-count=20001', head], { cwd: root });
  const rows = result.ok ? result.stdout.trim().split(/\s+/).filter(validHash) : [];
  const view = { head, reachable: new Set(rows), complete: result.ok && rows.length < 20001 };
  return result.ok ? remember(histories, key, view, 16) : view;
}
function received(root, rec, view = checkout(root), headBlob) {
  if (!view.head) return false;
  if (view.reachable.has(rec.publishedCommit)) return true;
  const key = root + '|' + view.head + '|' + rec.publishedCommit + '|' + rec.path + '|' + rec.publishedBlob;
  if (verdicts.has(key)) return verdicts.get(key);
  if (!view.complete && isAncestor(root, rec.publishedCommit, view.head)) return remember(verdicts, key, true, 4096);
  // Same committed bytes also cover cherry-picks and squash merges. An absent path
  // needs ancestry proof: it might simply never have existed in this old checkout.
  const same = rec.publishedBlob !== null && (headBlob === undefined ? blobAtRev(root, view.head, rec.path) : headBlob) === rec.publishedBlob;
  // Failed/incomplete local reads must recover on the next check, not leave a
  // permanent negative verdict for an unchanged HEAD.
  return same ? remember(verdicts, key, true, 4096) : false;
}
function pending(root, cfg, store, paths) {
  const localIds = require('./presence').localIds(cfg);
  const records = allRecords(store, paths).filter(rec => rec.owner !== cfg.owner &&
    !localIds.has(require('./presence').installationId(rec.owner)) &&
    (!rec.integrationBranch || rec.integrationBranch === cfg.integrationBranch));
  if (!records.length) return [];
  const view = checkout(root);
  const unresolved = records.filter(rec => !view.reachable.has(rec.publishedCommit));
  // Batch the HEAD blobs instead of spawning once per receipt on a large checkout.
  const blobs = new Map();
  const names = [...new Set(unresolved.filter(rec => rec.publishedBlob !== null).map(rec => rec.path))];
  if (view.head && names.length && names.every(p => !/[\r\n\0]/.test(p))) {
    const result = runGit(['cat-file', '--batch-check=%(objectname)'], {
      cwd: root, input: names.map(p => view.head + ':' + p).join('\n') + '\n',
    });
    if (result.ok) result.stdout.split('\n').slice(0, names.length).forEach((line, i) => blobs.set(names[i], validHash(line.trim()) ? line.trim() : null));
  }
  return unresolved.filter(rec => !received(root, rec, view, blobs.has(rec.path) ? blobs.get(rec.path) : undefined));
}
function publication(root, cfg, rec, pre) {
  if (!pre?.intExists || !rec || (!rec.everDiverged && !String(rec.origin || '').startsWith('auto'))) return null;
  const blob = pre.blobAt(pre.intRef, rec.path);
  const knownWork = rec.divergedBlob || rec.workingHash;
  const addedOrChanged = knownWork && rec.baseBlob !== blob && (knownWork === blob ||
    (pre.working.get(rec.path) === knownWork && !require('./locks').divergesFromShared(root, cfg, rec.path, pre)));
  const deleted = blob === null && rec.baseBlob != null && rec.everDiverged && pre.working.get(rec.path) === null;
  if (!addedOrChanged && !deleted) return null; // A revert is not a publication.
  const commit = pre.intTip;
  if (!validHash(commit)) return null;
  return { path: rec.path, owner: rec.owner, status: 'published', publishedCommit: commit,
    publishedBlob: blob, integrationBranch: cfg.integrationBranch, mode: rec.mode || 'file',
    createdAt: rec.createdAt || nowIso(), updatedAt: nowIso() };
}
function pendingByPath(root, cfg, store, paths) {
  const unit = require('./locks').coordinationUnitPaths;
  const records = pending(root, cfg, store, [...new Set(paths.flatMap(unit))]);
  const map = new Map();
  for (const rec of records) for (const rel of unit(rec.path)) if (!map.has(rel)) map.set(rel, rec);
  return map;
}
module.exports = { PREFIX, storePath, allRecords, checkout, received, pending, pendingByPath, publication };
