'use strict';

// The LFS pre-push hook normally scans outgoing project objects. A registry snapshot
// may omit that work ONLY after proving bounded metadata with no new ancestry,
// or a direct child of the exact shared server tip. Other Git hooks still run.
const { runGit } = require('./util');
const proofs = new WeakMap();
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_RECORD = 128 * 1024, MAX_TOTAL = 8 * 1024 * 1024;

function metadataOnly(store, tip, sharedParent = null) {
  if (!OID.test(tip || '')) return false;
  if (sharedParent !== null && !OID.test(sharedParent || '')) return false;
  let cache = proofs.get(store);
  if (!cache) { cache = new Map(); proofs.set(store, cache); }
  const key = tip + '|' + (sharedParent || '');
  if (cache.has(key)) return cache.get(key);
  const remember = value => {
    cache.set(key, value);
    while (cache.size > 32) cache.delete(cache.keys().next().value);
    return value;
  };
  const ancestry = runGit(['rev-list', '--parents', '-n', '1', tip], { cwd: store.root, maxBuffer: 8192 });
  const expected = sharedParent ? `${tip} ${sharedParent}` : tip;
  if (!ancestry.ok || ancestry.stdout.trim() !== expected) return remember(false);
  const entries = store._lsTree(tip);
  if (entries.size > 20000) return remember(false);
  for (const [name, entry] of entries) {
    if (entry.mode !== '100644' || !( /^(?:locks|presence|queue|delivery|settings)\/[^\r\n\0]+\.json$/.test(name) ||
        name === 'index/locks.tsv' || name === 'rules/RULES.md')) return remember(false);
  }
  const ids = [...new Set([...entries.values()].map(entry => entry.sha))];
  // The generated flat index is a table of every claim, not an individual record.
  // A measured ~950-entry registry already has a 143 KiB table. Bound it separately.
  const limits = new Map();
  for (const [name, entry] of entries) limits.set(entry.sha,
    Math.max(limits.get(entry.sha) || 0, name === 'index/locks.tsv' ? 2 * 1024 * 1024 : MAX_RECORD));
  if (!ids.length) return remember(true);
  const sizes = runGit(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
    cwd: store.root, input: ids.join('\n') + '\n', maxBuffer: 2 * 1024 * 1024,
  });
  if (!sizes.ok) return remember(false);
  const rows = sizes.stdout.split('\n');
  if (rows.length !== ids.length) return remember(false);
  let total = 0;
  for (let i = 0; i < ids.length; i++) {
    const match = /^([a-f0-9]{40,64}) blob (\d+)$/.exec(rows[i]);
    if (!match || match[1] !== ids[i]) return remember(false);
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size > limits.get(ids[i]) || (total += size) > MAX_TOTAL) return remember(false);
  }
  const bodies = store._readBlobBatch(ids);
  for (const [name, entry] of entries) {
    const body = bodies.get(entry.sha);
    if (typeof body !== 'string' || body.includes('\0') ||
        /(?:^|\n)[ \t\uFEFF]*version[ \t]+https?:\/\//i.test(body)) return remember(false);
    if (name.endsWith('.json')) {
      let value;
      try { value = JSON.parse(body); } catch { return remember(false); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return remember(false);
    }
  }
  return remember(true);
}

function leaseConflict(detail) {
  return /\[rejected\].*\((?:stale info|fetch first|non-fast-forward)\)|cannot lock ref[^\r\n]*is at[^\r\n]*expected/i.test(String(detail || ''));
}

module.exports = { metadataOnly, leaseConflict };
