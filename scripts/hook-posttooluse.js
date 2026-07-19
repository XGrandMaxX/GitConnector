#!/usr/bin/env node
'use strict';

/**
 * PostToolUse hook (matches Edit|Write|MultiEdit|NotebookEdit).
 * After an edit lands, record our claim so others coordinate:
 *   - "lite" files: store the line ranges we changed (git hunks vs base). Others only
 *     block if THEIR edit overlaps these lines. Cleared when the file returns to base.
 *   - "file" files: whole-file claim (create / refresh / take over a stale lock).
 * Local-only write; push happens on Stop/sync. Fail-open and silent.
 */

const H = require('./hook-common');

function main() {
  const input = H.readInput();
  const ctx = H.activeContext(input);
  if (!ctx) process.exit(0);
  const { root, cfg, store } = ctx;

  const raw = H.targetPath(input);
  if (!raw) process.exit(0);
  const rel = H.util.toRepoRel(root, raw);
  if (H.util.isOutsideRepo(rel) || rel.startsWith('.claude-connector/')) process.exit(0);
  if (H.locks.isSelfOwned(rel) || H.locks.matchesIgnore(rel, cfg.lockIgnore)) process.exit(0);

  if (H.locks.lockModeFor(rel, cfg) === 'lite') return liteUpdate(root, cfg, store, rel);
  return fileUpdate(root, cfg, store, rel);
}

function liteUpdate(root, cfg, store, rel) {
  const hunks = H.locks.fileHunks(root, cfg, rel);
  const existing = H.locks.ownRegionRecord(store, rel, cfg.owner);
  const spath = H.locks.regionStorePath(rel, cfg.owner);
  if (!hunks.length) {
    // back to base -> retire our region claim (tombstone survives union merge)
    if (existing && existing.status === 'active') {
      put(store, cfg, spath, H.locks.tombstoneRecord(existing), `region release ${rel}`);
    }
    process.exit(0);
  }
  if (existing && existing.status === 'active' && JSON.stringify(existing.regions) === JSON.stringify(hunks)) {
    process.exit(0); // unchanged
  }
  const rec = H.locks.makeRegionRecord(root, cfg, rel, hunks, {
    createdAt: existing ? existing.createdAt : undefined,
  });
  put(store, cfg, spath, rec, `region claim ${rel} (${hunks.length} range(s))`);
  process.exit(0);
}

function fileUpdate(root, cfg, store, rel) {
  const { state, lock } = H.locks.classify(store, cfg, rel);
  if (state === 'self') {
    refresh(root, cfg, store, rel, lock);
  } else if (state === 'busy') {
    process.exit(0); // someone else's active lock (we got here via overwrite/ask) - respect it
  } else if (cfg.autoClaimOnEdit) {
    const displaced = state === 'stale' && lock ? { owner: lock.owner, branch: lock.branch } : null;
    write(root, cfg, store, rel, null, state === 'stale' ? 'takeover' : 'auto-edit', displaced);
  }
  process.exit(0);
}

function refresh(root, cfg, store, rel, lock) {
  const wh = H.util.workingBlobHash(root, rel);
  const diverged = !lock.everDiverged && H.locks.divergesFromShared(root, cfg, rel);
  if (wh === lock.workingHash && !diverged) return;
  lock.workingHash = wh;
  if (diverged) {
    lock.everDiverged = true;
    const br = H.util.currentBranch(root);
    if (br && br !== 'DETACHED') lock.workBranch = br;
    if (wh) lock.divergedBlob = wh;
  }
  lock.updatedAt = H.util.nowIso();
  put(store, cfg, H.locks.lockStorePath(rel), lock, `update ${rel}`);
}

function write(root, cfg, store, rel, existing, origin, displaced) {
  const rec = H.locks.makeClaimRecord(root, cfg, rel, {
    origin,
    createdAt: existing ? existing.createdAt : undefined,
    note: existing ? existing.note : '',
    everDiverged: existing ? existing.everDiverged : false,
  });
  if (displaced) rec.displaced = displaced;
  put(store, cfg, H.locks.lockStorePath(rel), rec, `auto-claim ${rel}`);
}

function put(store, cfg, spath, rec, msg) {
  try {
    const changes = [{ path: spath, content: JSON.stringify(rec, null, 2) + '\n' }];
    // We are editing the file, so we are no longer waiting for it - retire our queue
    // entry in the SAME commit as the claim (one registry write, no window where we
    // appear both to hold and to be waiting for the same path).
    if (rec.status === 'active') {
      try {
        changes.push(...H.queue.dequeue(cfg, store, rec.path));
      } catch { /* queue is best effort */ }
    }
    store.write(changes, `connector: ${msg} by ${cfg.owner}`);
  } catch { /* best-effort */ }
}

try {
  main();
} catch {
  process.exit(0);
}
