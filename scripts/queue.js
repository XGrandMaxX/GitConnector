'use strict';

/**
 * Shared waiting QUEUE for locked files, plus HAND-OFF.
 *
 * Problem: when a file you need is locked by someone else you are simply blocked,
 * and when it frees, whoever happens to look first gets it. This module makes the
 * waiting explicit and the order deterministic, with no server involved.
 *
 * Two ideas carry the whole design:
 *
 *  1. ORDER IS DERIVED, NEVER ASSIGNED. Every machine stores one blob per
 *     (path, owner) at `queue/<sha1(path)>/w-<sha1(owner)>.json`, so two people
 *     queueing for the same file always write DIFFERENT paths and the registry's
 *     union merge keeps both. The position in line is then a pure function of the
 *     tree - sort by (createdAt, owner) - so every machine computes the same answer
 *     without anyone having to agree on anything.
 *
 *  2. THE WINNER CLAIMS ON ITS OWN MACHINE. Nobody ever mints a lock for someone
 *     else: `locks.makeClaimRecord` captures blobs/branch from the WRITER's checkout,
 *     so a lock written on your behalf would be evaluated against the wrong tree and
 *     auto-released on the recipient's very next gc. The waiter promotes itself.
 *
 * Records are retired with tombstones (status:'released'), never deleted - a plain
 * deletion is resurrected by the union merge from any peer still holding the record.
 */

const { pathKey, nowIso, currentBranch } = require('./util');
const locks = require('./locks');

/** One blob per (path, owner) - this is what makes the union merge lossless. */
function queueStorePath(relPath, owner) {
  return `queue/${pathKey(relPath)}/w-${pathKey(owner)}.json`;
}
function queueDirFor(relPath) {
  return `queue/${pathKey(relPath)}/`;
}

/**
 * Where a lock record lives: whole-file locks are one blob per path, lite locks are
 * one blob per (path, owner). Getting this wrong writes a tombstone to a path nobody
 * reads, so the lock never actually releases.
 */
function storePathFor(rec) {
  return rec && rec.mode === 'lite'
    ? locks.regionStorePath(rec.path, rec.owner)
    : locks.recordStorePath(rec);
}

function makeRecord(root, cfg, relPath, opts = {}) {
  const now = nowIso();
  return {
    path: relPath,
    owner: cfg.owner,
    sessionId: opts.sessionId || null,
    branch: currentBranch(root),
    mode: opts.mode || locks.lockModeFor(relPath, cfg),
    regions: opts.regions || null,
    baselineRef: opts.baselineRef || (opts.regions && opts.regions.baselineRef) || null,
    baselineSha: opts.baselineSha || (opts.regions && opts.regions.baselineSha) || null,
    baselineBlob: opts.baselineBlob || (opts.regions && opts.regions.baselineBlob) || null,
    note: opts.note || '',
    waitingOn: opts.waitingOn || null,
    origin: opts.origin || 'manual', // manual | auto-defer
    status: 'waiting', // waiting | claiming | released
    attempts: opts.attempts || 1,
    // createdAt is the FIFO key and is PRESERVED across re-enqueues: retrying a
    // blocked edit must never send you to the back of your own queue.
    createdAt: opts.createdAt || now,
    updatedAt: now,
    ttlHours: cfg.queueTtlHours || 24,
  };
}

function parse(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null; // skip corrupt record rather than break the caller
  }
}

function readRecord(store, relPath, owner) {
  return parse(store.read(queueStorePath(relPath, owner)));
}

/** Every queue record in the registry (all paths, all owners), including tombstones. */
function allRecords(store) {
  const out = [];
  for (const p of store.listPrefix('queue/')) {
    const versioned = typeof store.readVersioned === 'function'
      ? store.readVersioned(p)
      : { content: store.read(p), oid: null };
    const rec = parse(versioned.content);
    if (rec) {
      if (versioned.oid) {
        Object.defineProperty(rec, '_storeOid', {
          value: versioned.oid,
          enumerable: false,
          configurable: false,
        });
      }
      out.push(rec);
    }
  }
  return out;
}

function isExpired(rec, cfg) {
  // Automatic AI deferrals have a fixed budget, never renewed by retries/heartbeats.
  if (rec.origin === 'auto-defer') {
    const started = Date.parse(rec.createdAt || 0);
    if (!started || Date.now() >= started + 10 * 60 * 1000) return true;
  }
  const ttl = (cfg && cfg.queueTtlHours) || rec.ttlHours || 24;
  const updated = Date.parse(rec.updatedAt || rec.createdAt || 0);
  if (!updated) return false;
  return Date.now() - updated > ttl * 3600 * 1000;
}

function isLive(rec, cfg) {
  return rec && rec.status !== 'released' && !isExpired(rec, cfg);
}

/** Everyone currently waiting for `relPath`, in line order. */
function waitersFor(store, cfg, relPath) {
  const out = [];
  for (const p of store.listPrefix(queueDirFor(relPath))) {
    const rec = parse(store.read(p));
    if (isLive(rec, cfg)) out.push(rec);
  }
  return sortLine(out);
}

/**
 * FIFO by createdAt, tie-broken by owner string. The tie-break is not cosmetic:
 * nowIso() has whole-millisecond resolution, so two waiters enqueued in the same
 * tick have byte-identical createdAt, and without a deterministic second key the
 * two machines could disagree about who is first.
 */
function sortLine(recs) {
  return recs.slice().sort((a, b) => {
    const ta = Date.parse(a.createdAt || 0);
    const tb = Date.parse(b.createdAt || 0);
    if (ta !== tb) return ta - tb;
    return a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0;
  });
}

/** My own queue entries across all files. */
function myEntries(store, cfg) {
  return allRecords(store).filter((r) => r.owner === cfg.owner && isLive(r, cfg));
}

/** 1-based position of `owner` in the line for `relPath`, or null if not queued. */
function positionOf(store, cfg, relPath, owner) {
  const line = waitersFor(store, cfg, relPath);
  const i = line.findIndex((r) => r.owner === owner);
  return i < 0 ? null : i + 1;
}

/** The lock record for a path regardless of mode, active or tombstoned. */
function lockRecordFor(store, relPath, owner) {
  const whole = locks.getLock(store, relPath);
  if (whole) return whole;
  return owner ? locks.ownRegionRecord(store, relPath, owner) : null;
}

/**
 * Is `rec`'s waiter free to take the file right now? Mode-aware: two lite waiters
 * on non-overlapping line ranges are BOTH ready at the same time, which is the
 * whole point of line-level locking.
 */
function isReadyFor(store, cfg, rec) {
  // An asset and its Unity .meta sidecar form one ownership unit. A waiter for one
  // half must not promote while somebody else owns the other half, even though the
  // queue records themselves remain keyed by the concrete path the user requested.
  for (const related of locks.relatedCoordinationPaths(rec.path)) {
    if (locks.foreignClaimOnPath(store, { ...cfg, owner: rec.owner }, related)) return false;
  }
  const whole = locks.getLock(store, rec.path);
  if (whole && whole.status === 'active' && whole.owner !== rec.owner) {
    if (whole.mode !== 'lite' && !locks.isExpired(whole, cfg.ttlHours)) return false;
  }
  const others = locks.otherRegionRecords(store, rec.path, rec.owner);
  if (rec.mode === 'lite' && rec.regions && rec.regions.length) {
    for (const o of others) {
      if (locks.isExpired(o, cfg.ttlHours)) continue;
      if (rec.baselineBlob && o.baselineBlob && rec.baselineBlob !== o.baselineBlob) return false;
      const hit = (o.regions || []).some((r) => rec.regions.some((q) => locks.rangesOverlap(q, r)));
      if (hit) return false;
    }
    return true;
  }
  // Whole-file waiter: any live region claim by someone else still blocks us.
  return !others.some((o) => o.status === 'active' && !locks.isExpired(o, cfg.ttlHours));
}

/**
 * Everything a caller needs to decide who goes next for `relPath`:
 *   holder      - owner of the active lock, or null when the file is free
 *   order       - the line, in position order
 *   reservedFor - owner a hand-off named, who jumps to the front
 *   eligible    - who may claim right now
 *
 * `eligible` opens as a STAIRCASE: waiter #0 is exclusively eligible for
 * queueGraceMinutes, then #1 joins, then #2, and so on. This is the entire answer
 * to "what if the person at the head of the queue is offline" - the line never
 * stalls, and nobody ever has to agree to skip anyone.
 */
function nextFor(store, cfg, relPath, nowMs) {
  const now = nowMs || Date.now();
  const order = waitersFor(store, cfg, relPath);
  const rec = lockRecordFor(store, relPath, null);
  const holder = rec && rec.status === 'active' && !locks.isExpired(rec, cfg.ttlHours) ? rec.owner : null;
  if (holder) return { holder, order, eligible: [], reservedFor: null };

  // When did the file become free? Used as the zero point of the staircase.
  let freedAt = rec && rec.status === 'released' ? Date.parse(rec.updatedAt || 0) : 0;
  if (!freedAt) {
    freedAt = order.length ? Math.min(...order.map((r) => Date.parse(r.createdAt || 0) || now)) : now;
  }

  // A hand-off names its recipient and outranks FIFO - that is what makes it a
  // hand-off rather than a release. It lapses after handoffGraceMinutes so an
  // absent recipient cannot park the file forever.
  let reservedFor = null;
  const graceMs = (cfg.handoffGraceMinutes || 60) * 60000;
  if (rec && rec.handoffTo && rec.handoffAt && now - Date.parse(rec.handoffAt) < graceMs) {
    const declined = order.some((r) => r.owner === rec.handoffTo && r.declinedFor === rec.handoffAt);
    if (!declined) reservedFor = rec.handoffTo;
  }

  let line = order;
  if (reservedFor) {
    const held = order.filter((r) => r.owner === reservedFor);
    line = [...held, ...order.filter((r) => r.owner !== reservedFor)];
  }
  const stepMs = (cfg.queueGraceMinutes || 10) * 60000;
  const eligible = line.filter((_, k) => now >= freedAt + k * stepMs);
  return { holder: null, order: line, eligible, reservedFor };
}

/**
 * Join the line for `relPath` (idempotent). Returns { changes, record, position }.
 * `changes` is empty when nothing meaningful moved - a blocked agent that retries
 * an edit in a loop must not produce a registry commit per attempt.
 */
function enqueue(root, cfg, store, relPath, opts = {}) {
  const existing = readRecord(store, relPath, cfg.owner);
  const live = isLive(existing, cfg);
  const mode = opts.mode || locks.lockModeFor(relPath, cfg);
  const regions = opts.regions || null;
  const refreshMs = locks.refreshMs(cfg, cfg.queueTtlHours || 24);

  if (live) {
    const sameRegions = JSON.stringify(existing.regions || null) === JSON.stringify(regions);
    const sameBaseline = (existing.baselineBlob || null) ===
      ((regions && regions.baselineBlob) || opts.baselineBlob || null);
    const fresh = Date.now() - Date.parse(existing.updatedAt || 0) < refreshMs;
    if (sameRegions && sameBaseline && fresh && existing.status === 'waiting') {
      return { changes: [], record: existing, position: positionOf(store, cfg, relPath, cfg.owner) };
    }
  }
  const rec = makeRecord(root, cfg, relPath, {
    ...opts,
    mode,
    regions,
    createdAt: live ? existing.createdAt : opts.createdAt,
    attempts: live ? (existing.attempts || 1) + 1 : 1,
  });
  const changes = [{ path: queueStorePath(relPath, cfg.owner), content: JSON.stringify(rec, null, 2) + '\n' }];
  return { changes, record: rec, position: positionOf(store, cfg, relPath, cfg.owner) };
}

/** Leave the line (also used to decline a hand-off). Returns changes. */
function dequeue(cfg, store, relPath, extra = {}) {
  const existing = readRecord(store, relPath, cfg.owner);
  if (!existing || existing.status === 'released') return [];
  const tomb = { ...existing, ...extra, status: 'released', updatedAt: nowIso() };
  return [{ path: queueStorePath(relPath, cfg.owner), content: JSON.stringify(tomb, null, 2) + '\n' }];
}

/** Decline a hand-off: recorded on MY blob, so it can never conflict with the sender's. */
function decline(cfg, store, relPath) {
  const rec = lockRecordFor(store, relPath, null);
  return dequeue(cfg, store, relPath, { declinedFor: rec ? rec.handoffAt || null : null });
}

/** Mark my entry as "claiming" - phase 1 of the two-phase promotion (see runGc). */
function markClaiming(cfg, rec) {
  const next = { ...rec, status: 'claiming', claimAt: nowIso(), updatedAt: nowIso() };
  return { path: queueStorePath(rec.path, cfg.owner), content: JSON.stringify(next, null, 2) + '\n' };
}

/** Phase-2 rollback: back in line with the ORIGINAL createdAt, so no place is lost. */
function markWaiting(cfg, rec) {
  const next = { ...rec, status: 'waiting', claimAt: null, updatedAt: nowIso() };
  return { path: queueStorePath(rec.path, cfg.owner), content: JSON.stringify(next, null, 2) + '\n' };
}

/**
 * Hand a lock I hold to a named teammate. Returns { changes, immediate }.
 *
 * Clean file  -> release now, tagging the tombstone with handoffTo.
 * Dirty file  -> keep the lock (releasing it would hand over a merge conflict) and
 *                tag the ACTIVE record instead; runGc copies the tag into the
 *                tombstone when the work is finally reverted or merged. So "give
 *                this to Bob when I'm done" needs no new record type and cannot
 *                strand the file.
 */
function makeHandoff(rec, toOwner, note, opts = {}) {
  const stamp = { handoffTo: toOwner, handoffNote: note || '', handoffAt: nowIso() };
  const next = opts.release
    ? { ...locks.tombstoneRecord(rec), ...stamp }
    : { ...rec, ...stamp, updatedAt: nowIso() };
  return { path: storePathFor(rec), content: JSON.stringify(next, null, 2) + '\n' };
}

module.exports = {
  queueStorePath,
  queueDirFor,
  storePathFor,
  makeRecord,
  readRecord,
  allRecords,
  isExpired,
  isLive,
  waitersFor,
  sortLine,
  myEntries,
  positionOf,
  lockRecordFor,
  isReadyFor,
  nextFor,
  enqueue,
  dequeue,
  decline,
  markClaiming,
  markWaiting,
  makeHandoff,
};
