'use strict';

/**
 * Lock domain model on top of GitStore.
 *
 * A "lock" (a.k.a. soft claim) records that some machine has local, not-yet-shared
 * changes to a file. Other machines see the lock and avoid touching that file.
 *
 * A file becomes FREE again only when the owner's working copy stops diverging from
 * the shared baseline - i.e. the change was either reverted (back to the original)
 * or merged (the shared branch now contains it and the owner is in sync). Both cases
 * reduce to: working blob == blob of that path on the integration branch.
 */

const {
  pathKey,
  nowIso,
  workingBlobHash,
  blobAtRev,
  currentBranch,
  refExists,
  runGit,
} = require('./util');

/** git diff --quiet: true when the working tree copy of `relPath` equals `rev`. */
function unchangedVsRev(root, rev, relPath) {
  const r = runGit(['diff', '--quiet', rev, '--', relPath], { cwd: root });
  return r.code === 0; // 0 = no difference, 1 = differs, other = error
}

const WHOLE_RANGE = { s: 1, e: 1e9 };

/** Simple glob -> RegExp (`*` within a segment, `**` across; no-slash pattern -> basename). */
function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') { if (glob[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$');
}
function matchesIgnore(relPath, patterns) {
  const base = relPath.split('/').pop();
  for (const p of patterns || []) {
    const re = globToRe(p);
    if (re.test(relPath)) return true;
    if (!p.includes('/') && re.test(base)) return true;
  }
  return false;
}

/** How a file should be coordinated: 'ignore' | 'lite' (line-level) | 'file' (whole). */
function lockModeFor(relPath, cfg) {
  const dot = relPath.lastIndexOf('.');
  const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : '';
  const lite = (cfg.liteLockTypes || []).map((x) => x.toLowerCase());
  return lite.includes(ext) ? 'lite' : 'file';
}

/** Store path for a per-owner region claim (many owners can hold regions on one file). */
function regionStorePath(relPath, owner) {
  return `locks/${pathKey(relPath)}/o-${pathKey(owner)}.json`;
}

/** True if two inclusive line ranges overlap (touching counts as overlap). */
function rangesOverlap(a, b) {
  return a.s <= b.e && b.s <= a.e;
}
function anyOverlap(range, ranges) {
  return (ranges || []).some((r) => rangesOverlap(range, r));
}

/**
 * The line ranges (in BASE coordinates) that the working copy has changed for `relPath`,
 * via `git diff -U0 <base>`. Base = integration branch if available, else HEAD. Because
 * everyone diffs against the same base, these ranges are directly comparable across
 * machines and overlap == a real git merge conflict.
 */
function fileHunks(root, cfg, relPath) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const base = refExists(root, intRef) ? intRef : 'HEAD';
  const baseBlob = blobAtRev(root, base, relPath);
  if (baseBlob === null) {
    // Not on base: a brand-new file -> treat as the whole file.
    return workingBlobHash(root, relPath) !== null ? [{ ...WHOLE_RANGE }] : [];
  }
  const r = runGit(['diff', '--unified=0', base, '--', relPath], { cwd: root });
  if (!r.ok || !r.stdout) return [];
  const ranges = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (!m) continue;
    const s = parseInt(m[1], 10);
    const cnt = m[2] != null ? parseInt(m[2], 10) : 1;
    ranges.push({ s, e: cnt === 0 ? s : s + cnt - 1 }); // cnt 0 = insertion at line s
  }
  return ranges;
}

/**
 * Translate a line range from YOUR working file into BASE (integration-branch) line
 * numbers.
 *
 * Stored regions are in base coordinates on purpose: that is the one axis every
 * machine shares, which is what makes "do our edits overlap" answerable at all. But a
 * range measured in your working file is on a DIFFERENT axis as soon as you have your
 * own unpushed edits above it - insert 200 lines near the top and your line 400 is
 * base line 200. Comparing the two directly produced both false blocks and, worse,
 * silently missed conflicts.
 *
 * The mapping comes from the same `git diff -U0` we already use: each hunk gives
 * (base start,count) -> (working start,count), and everything between hunks shifts by
 * a running offset.
 */
function workingRangeToBase(root, cfg, relPath, range) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const base = refExists(root, intRef) ? intRef : 'HEAD';
  if (blobAtRev(root, base, relPath) === null) return { ...range }; // new file: whole-file anyway
  const r = runGit(['diff', '--unified=0', base, '--', relPath], { cwd: root });
  if (!r.ok || !r.stdout) return { ...range }; // identical to base -> same axis
  const hunks = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? /.exec(line);
    if (!m) continue;
    hunks.push({
      oldStart: parseInt(m[1], 10),
      oldCount: m[2] != null ? parseInt(m[2], 10) : 1,
      newStart: parseInt(m[3], 10),
      newCount: m[4] != null ? parseInt(m[4], 10) : 1,
    });
  }
  if (!hunks.length) return { ...range };

  const toBase = (workingLine) => {
    let offset = 0;
    for (const h of hunks) {
      const newEnd = h.newStart + h.newCount - 1;
      if (h.newCount > 0 && workingLine >= h.newStart && workingLine <= newEnd) {
        // Inside a changed hunk: claim the whole corresponding base span, which is the
        // conservative answer (an insertion has no base line of its own).
        return { s: h.oldStart, e: h.oldStart + Math.max(h.oldCount, 1) - 1 };
      }
      if (workingLine > newEnd) offset += h.oldCount - h.newCount;
      else break;
    }
    return { s: workingLine + offset, e: workingLine + offset };
  };

  if (range.e >= 1e9) return { ...range }; // whole-file range stays whole-file
  const a = toBase(range.s);
  const b = toBase(range.e);
  return { s: Math.min(a.s, b.s), e: Math.max(a.e, b.e) };
}

/** All region claim records other owners hold on `relPath` (excluding `selfOwner`). */
function otherRegionRecords(store, relPath, selfOwner) {
  const out = [];
  for (const p of store.listPrefix(`locks/${pathKey(relPath)}/`)) {
    const raw = store.read(p);
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw);
      if (rec.status === 'active' && rec.owner !== selfOwner) out.push(rec);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Own region record for a file (or null). */
function ownRegionRecord(store, relPath, owner) {
  const raw = store.read(regionStorePath(relPath, owner));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function makeRegionRecord(root, cfg, relPath, regions, opts = {}) {
  const now = nowIso();
  return {
    path: relPath,
    owner: cfg.owner,
    mode: 'lite',
    regions,
    branch: currentBranch(root),
    note: opts.note || '',
    origin: opts.origin || 'auto-edit',
    status: 'active',
    createdAt: opts.createdAt || now,
    updatedAt: now,
    ttlHours: cfg.ttlHours,
  };
}

/**
 * For a LITE file: is the intended edit `targetRange` in conflict with another owner?
 * Returns { conflict:bool, owner, kind } where kind is 'region' (overlapping lines) or
 * 'file' (someone escalated to a whole-file lock on this path).
 */
function classifyRegionEdit(store, cfg, relPath, targetRange) {
  const whole = getLock(store, relPath);
  // Only a DELIBERATE escalation blocks the whole file. This used to test
  // `mode !== 'lite'`, which was true for every record ever minted by
  // makeClaimRecord (it set no mode at all) - so a single Lock click, or any
  // auto-claim, made an entire .cs untouchable no matter which lines you wanted.
  // Records written before `escalated` existed are treated as advisory: they say
  // "someone is working here", not "keep out".
  if (
    whole &&
    whole.status === 'active' &&
    whole.owner !== cfg.owner &&
    whole.escalated === true &&
    !isExpired(whole, cfg.ttlHours)
  ) {
    return { conflict: true, owner: whole.owner, kind: 'file' };
  }
  const advisory =
    whole && whole.status === 'active' && whole.owner !== cfg.owner && whole.mode !== 'lite'
      ? { owner: whole.owner, kind: 'legacy-file' }
      : null;
  for (const rec of otherRegionRecords(store, relPath, cfg.owner)) {
    if (isExpired(rec, cfg.ttlHours)) continue;
    if (anyOverlap(targetRange, rec.regions || [])) {
      return { conflict: true, owner: rec.owner, kind: 'region', at: rec.regions };
    }
  }
  return { conflict: false, advisory };
}

/**
 * Does the owner's working copy of `relPath` diverge from the shared baseline?
 * This is the single source of truth for "busy vs free":
 *   - shared branch has the file  -> use `git diff` (robust to CRLF/gitattributes)
 *   - shared branch lacks the file -> a locally-present file is a new/untracked
 *     divergence; an absent file means both sides agree it's gone.
 * Falls back to HEAD when no remote/integration branch is available (offline mode).
 */
function divergesFromShared(root, cfg, relPath) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const baselineRev = refExists(root, intRef) ? intRef : 'HEAD';
  const baselineBlob = blobAtRev(root, baselineRev, relPath); // null if not present there
  const workingExists = workingBlobHash(root, relPath) !== null;
  if (baselineBlob === null) {
    // Not on the shared branch: diverges iff the file exists locally (new file).
    return workingExists;
  }
  // Present on the shared branch: git diff handles content, deletions, and CRLF.
  return !unchangedVsRev(root, baselineRev, relPath);
}

function lockStorePath(repoRelPath) {
  return `locks/${pathKey(repoRelPath)}.json`;
}

/**
 * A released lock is stored as a TOMBSTONE (status:'released'), not deleted - because
 * the registry is merged as a union of trees and a plain deletion would be resurrected
 * from another machine that still has the active record. The tombstone carries a fresh
 * updatedAt so the union's newest-wins rule retires the lock everywhere. One file per
 * path means tombstones don't accumulate (a re-claim overwrites the same file).
 */
function tombstoneRecord(rec) {
  return { ...rec, status: 'released', updatedAt: nowIso() };
}

/**
 * Staleness is judged from the VIEWER's ttl policy (a local safety valve: "ignore
 * locks older than N hours"), falling back to the lock's own declared ttl.
 */
function isExpired(rec, viewerTtlHours) {
  const ttl = viewerTtlHours != null ? viewerTtlHours : rec.ttlHours || 72;
  const updated = Date.parse(rec.updatedAt || rec.createdAt || 0);
  if (!updated) return false;
  return Date.now() - updated > ttl * 3600 * 1000;
}

/** Read all active lock records from the store. */
function allLocks(store) {
  const out = [];
  for (const p of store.listPrefix('locks/')) {
    const raw = store.read(p);
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      /* skip corrupt record */
    }
  }
  return out;
}

/** Where the flat, machine-readable index of active locks lives in the registry. */
const INDEX_PATH = 'index/locks.tsv';

/**
 * A plain-text mirror of who holds what.
 *
 * The real records are JSON keyed by the SHA-1 of the path, which is fine for this app
 * and useless to anything else. A git hook has to answer "is this file taken?" from a
 * shell, on a machine that may have neither Node nor this app installed - so the same
 * facts are also written as tab-separated lines that grep can read.
 *
 * Regenerated inside the SAME commit as the change it describes, so the index can never
 * disagree with the records it mirrors.
 *
 * @param {object} store           the GitStore
 * @param {Array}  pendingChanges  writes about to be committed, applied on top
 * @returns {{path: string, content: string}} one more change for that commit
 */
function locksIndexChange(store, pendingChanges) {
  const byPath = new Map();
  const take = (rec) => {
    if (!rec || !rec.path) return;
    if (rec.status !== 'active') { byPath.delete(rec.path + '|' + rec.owner); return; }
    byPath.set(rec.path + '|' + rec.owner, rec);
  };
  for (const rec of allLocks(store)) take(rec);
  for (const p of store.listPrefix('locks/')) {
    // Region records live under locks/<pathkey>/o-<owner>.json and allLocks reads the
    // whole prefix, so they are already covered above.
    void p;
  }
  for (const ch of pendingChanges || []) {
    if (!ch || !ch.path || !ch.path.startsWith('locks/')) continue;
    try { take(JSON.parse(ch.content)); } catch { /* not a lock record */ }
  }

  const lines = [
    '# Active file claims, mirrored from the JSON records for tools that cannot read them.',
    '# path\towner\tmode\tbranch\tupdatedAt   (mode: file = whole file, lite = line ranges)',
  ];
  for (const rec of [...byPath.values()].sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
    lines.push([
      String(rec.path).replace(/\t/g, ' '),
      String(rec.owner || '').replace(/\t/g, ' '),
      rec.mode === 'lite' ? 'lite' : 'file',
      String(rec.branch || '').replace(/\t/g, ' '),
      String(rec.updatedAt || ''),
    ].join('\t'));
  }
  return { path: INDEX_PATH, content: lines.join('\n') + '\n' };
}

/**
 * Keep the flat index in step with every lock write on this store.
 *
 * Called once where the store is built; after that no write can miss it.
 */
function attachIndex(store) {
  store.augment = (changes) => {
    if (!(changes || []).some((c) => c && c.path && c.path.startsWith('locks/'))) return changes;
    return changes.concat(locksIndexChange(store, changes));
  };
  return store;
}

function getLock(store, repoRelPath) {
  const raw = store.read(lockStorePath(repoRelPath));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Create or refresh a claim for `repoRelPath` owned by `cfg.owner`.
 * Captures the baseline blobs so we can later detect "reverted" vs "merged".
 */
function makeClaimRecord(root, cfg, repoRelPath, opts = {}) {
  const headBlob = blobAtRev(root, 'HEAD', repoRelPath);
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const baseBlob = refExists(root, intRef) ? blobAtRev(root, intRef, repoRelPath) : headBlob;
  const wh = workingBlobHash(root, repoRelPath);
  const now = nowIso();
  return {
    path: repoRelPath,
    owner: cfg.owner,
    sessionId: opts.sessionId || null,
    branch: currentBranch(root),
    headBlob: headBlob || null,
    baseBlob: baseBlob || null,
    workingHash: wh,
    // A claim can be a pure INTENT to edit (file not yet changed). We only
    // auto-release once the file actually diverged and then came back to the
    // shared baseline (reverted or merged). Until it has diverged at least once,
    // the claim is held so pre-flight "claim before editing" actually protects it.
    everDiverged: !!opts.everDiverged || divergesFromShared(root, cfg, repoRelPath),
    note: opts.note || '',
    origin: opts.origin || 'manual', // manual | auto-edit | override | takeover
    // A whole-file record on a MERGEABLE file only blocks other people when someone
    // deliberately escalated it. Without these two fields the record was
    // indistinguishable from "no opinion", and `mode !== 'lite'` was read as "locked
    // for everyone" - which is how one Lock click on a .cs blocked every line of it.
    // `mode` describes WHERE this record lives (one blob for the whole path), not what
    // kind of file it is - gc routes tombstones by it, so it must always be 'file' here.
    // `escalated` is the separate question of whether it should block other people.
    mode: 'file',
    escalated: opts.escalated === true,
    status: 'active',
    createdAt: opts.createdAt || now,
    updatedAt: now,
    ttlHours: cfg.ttlHours,
  };
}

/**
 * Decide whether an existing lock still protects a diverging file.
 * Returns true when the file is FREE (lock should be released).
 */
/**
 * The connector's own directory. Claiming it is always wrong: it is per-machine state,
 * so it differs from the shared branch on every machine forever, and a lock that can
 * never resolve is a lock nobody can clear except by hand.
 */
const SELF_OWNED_PREFIX = '.claude-connector/';
function isSelfOwned(p) {
  return String(p || '').replace(/\\/g, '/').startsWith(SELF_OWNED_PREFIX);
}

function isResolved(root, cfg, rec) {
  // An intent-only claim (never actually diverged) is kept until explicit release
  // or TTL - it is protecting a file the owner is about to edit.
  if (!rec.everDiverged) return false;

  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (refExists(root, intRef)) {
    // Online: resolved once the working copy no longer diverges from the shared
    // branch - the change was reverted (back to original) or merged (branch has it).
    return !divergesFromShared(root, cfg, rec.path);
  }

  // Offline / no integration branch: a local COMMIT must NOT free the lock (the work
  // is still unshared). Only a revert back to the claim-time baseline frees it.
  const working = workingBlobHash(root, rec.path);
  if (working === null) return rec.baseBlob == null; // deleted & never had a baseline
  return rec.baseBlob != null && working === rec.baseBlob;
}

/**
 * Classify a target file for the current machine.
 * Returns { state, lock } where state is one of:
 *   'free'       - no active lock by anyone else
 *   'self'       - locked by us (fine to edit)
 *   'busy'       - locked by someone else
 *   'stale'      - locked by someone else but expired (treated as free, with a note)
 */
function classify(store, cfg, repoRelPath) {
  const lock = getLock(store, repoRelPath);
  if (!lock || lock.status !== 'active') return { state: 'free', lock: null };
  if (lock.owner === cfg.owner) return { state: 'self', lock };
  if (isExpired(lock, cfg.ttlHours)) return { state: 'stale', lock };
  return { state: 'busy', lock };
}

module.exports = {
  isSelfOwned,
  attachIndex,
  INDEX_PATH,
  locksIndexChange,
  lockStorePath,
  tombstoneRecord,
  isExpired,
  allLocks,
  getLock,
  makeClaimRecord,
  isResolved,
  divergesFromShared,
  unchangedVsRev,
  classify,
  // line-level ("lite") locking
  matchesIgnore,
  lockModeFor,
  regionStorePath,
  fileHunks,
  workingRangeToBase,
  rangesOverlap,
  otherRegionRecords,
  ownRegionRecord,
  makeRegionRecord,
  classifyRegionEdit,
};
