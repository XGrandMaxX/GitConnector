#!/usr/bin/env node
'use strict';

/**
 * PreToolUse hook (matches Claude edit tools and Codex apply_patch).
 * Enforcement backbone. Two coordination modes per file (see config.liteLockTypes):
 *
 *  - "file" (scenes, prefabs, binaries, text git can't merge): whole-file lock.
 *      busy by someone else -> apply policy (defer/overwrite/ask).
 *
 *  - "lite" (.cs, shaders, json, ... : git merges non-overlapping lines): LINE-LEVEL.
 *      Only blocks when this edit's line range OVERLAPS another owner's edited lines
 *      (a real merge conflict). Different lines of the same file -> allowed; git merges.
 *      A manual whole-file lock on a lite file still blocks everyone.
 *
 * Refresh once before allowing a coordinated write. Unverifiable state is a
 * supported deny, never a silent pass after an internal error or timeout.
 */

const fs = require('fs');
const path = require('path');
const H = require('./hook-common');
const patchJournal = require('./apply-patch-journal');

// A command hook that hits Codex's configured 15-second timeout fails open. Large patches can
// otherwise spend that budget spawning per-file git checks, so reject them while there is still
// time to return a real deny. PostToolUse still understands the parser's full 512-target ceiling
// in case an older or untrusted runtime lets such a patch run.
const APPLY_PATCH_PREFLIGHT_TARGET_LIMIT = 64;
const APPLY_PATCH_PREFLIGHT_BUDGET_MS = 8000;

/**
 * The lines this edit actually touches, as a range in the CURRENT file.
 *
 * Accuracy here is the whole point of line-level coordination. Every path that gives up and
 * answers "the whole file" overlaps every claim anybody holds, so one teammate editing line
 * 38 blocks an edit to line 900 - and it looks like the lock is simply broken, because the
 * app is showing three specific lines while the hook refuses everything.
 */
function changedLineRange(oldText, newText) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  if (p >= a.length && p >= b.length) return null; // identical
  let ea = a.length - 1;
  let eb = b.length - 1;
  while (ea >= p && eb >= p && a[ea] === b[eb]) { ea--; eb--; }
  // A pure insertion touches no existing line; charge it to the line it lands after.
  return { s: p + 1, e: Math.max(p + 1, ea + 1) };
}

/** Line range [s,e] (1-based, inclusive) this edit targets, in the current file. */
function editTargetRange(root, rel, input, target = null) {
  const ti = input.tool_input || {};
  const tool = input.tool_name;
  let content = '';
  try {
    content = fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return { s: 1, e: 1e9 }; // missing/unreadable -> treat as whole file
  }
  // Compare with line endings normalised. A file checked out with CRLF - every Unity
  // project on Windows - never contains an LF-only needle, so the search failed and every
  // edit fell through to whole-file. Normalising cannot shift line NUMBERS, because
  // "\r\n" -> "\n" removes no newlines.
  const norm = (s) => String(s).replace(/\r\n/g, '\n');
  const hay = norm(content);
  const rangeOf = (str, all = false) => {
    if (!str) return null;
    const needle = norm(str);
    const first = hay.indexOf(needle);
    if (first < 0) return { s: 1, e: 1e9 }; // can't locate -> conservative whole-file
    let last = first;
    if (all) {
      let from = first + Math.max(needle.length, 1);
      for (;;) {
        const at = hay.indexOf(needle, from);
        if (at < 0) break;
        last = at;
        from = at + Math.max(needle.length, 1);
      }
    }
    const start = hay.slice(0, first).split('\n').length;
    const endStart = hay.slice(0, last).split('\n').length;
    return { s: start, e: endStart + needle.split('\n').length - 1 };
  };
  if (tool === 'apply_patch') {
    if (!target || target.action !== 'update' || !target.operation || target.operation.moveTo) {
      return { s: 1, e: 1e9 }; // add/delete/move changes file identity: coordinate the whole path
    }
    return applyPatchTargetRange(hay, target.operation);
  }
  // A whole-file write usually changes a few lines, not the file. Diffing what is on disk
  // against what is about to be written gives the lines that actually differ; claiming the
  // file end to end was a guess, and the pessimistic one.
  if (tool === 'Write' && typeof ti.content === 'string') {
    const r = changedLineRange(hay, norm(ti.content));
    return r || { s: 1, e: 1 }; // no change at all - nothing to conflict with
  }
  if (tool === 'Write' || tool === 'NotebookEdit') return { s: 1, e: 1e9 };
  if (tool === 'MultiEdit' && Array.isArray(ti.edits)) {
    let s = Infinity;
    let e = 0;
    let found = false;
    for (const ed of ti.edits) {
      const r = rangeOf(ed.old_string, ed.replace_all === true);
      if (r) { found = true; s = Math.min(s, r.s); e = Math.max(e, r.e); }
    }
    return found ? { s, e } : { s: 1, e: 1e9 };
  }
  return rangeOf(ti.old_string, ti.replace_all === true) || { s: 1, e: 1e9 };
}

/**
 * Locate changed lines from one Codex Update File section without applying it.
 * Any ambiguity falls back to the whole file; a narrow but wrong range would be a bypass.
 */
function applyPatchTargetRange(content, operation) {
  const fileLines = content.split('\n');
  const body = Array.isArray(operation.body) ? operation.body : [];
  if (!body.length || operation.endOfFile) return { s: 1, e: 1e9 };

  const hunks = [];
  let current = { anchor: null, lines: [] };
  for (const line of body) {
    if (line.startsWith('@@')) {
      if (current.lines.length) hunks.push(current);
      current = { anchor: line.slice(2).trim() || null, lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.length) hunks.push(current);
  if (!hunks.length) return { s: 1, e: 1e9 };

  const uniqueIndex = (needles, from) => {
    let found = -1;
    outer: for (let i = from; i + needles.length <= fileLines.length; i++) {
      for (let j = 0; j < needles.length; j++) {
        if (fileLines[i + j] !== needles[j]) continue outer;
      }
      if (found >= 0) return -1; // ambiguous: the patch engine may select another copy
      found = i;
    }
    return found;
  };

  let cursor = 0;
  let first = Infinity;
  let last = 0;
  for (const hunk of hunks) {
    let searchFrom = cursor;
    if (hunk.anchor) {
      const matches = [];
      for (let i = cursor; i < fileLines.length; i++) {
        if (fileLines[i] === hunk.anchor || fileLines[i].trim() === hunk.anchor) matches.push(i);
      }
      if (matches.length !== 1) return { s: 1, e: 1e9 };
      searchFrom = matches[0] + 1;
    }

    const oldLines = [];
    const changedOffsets = [];
    let oldOffset = 0;
    for (const raw of hunk.lines) {
      const line = raw === '' ? ' ' : raw;
      const prefix = line[0];
      const value = line.slice(1);
      if (prefix === ' ') {
        oldLines.push(value);
        oldOffset++;
      } else if (prefix === '-') {
        changedOffsets.push(oldOffset);
        oldLines.push(value);
        oldOffset++;
      } else if (prefix === '+') {
        // git's base-coordinate axis represents an insertion before line 1 as line 0
        // (`@@ -0,0 ...`). Preserve that sentinel or two agents inserting at the top of
        // the same file appear to edit disjoint lines 0 and 1.
        changedOffsets.push(oldOffset === 0 ? -1 : oldOffset - 1);
      } else {
        return { s: 1, e: 1e9 };
      }
    }
    if (!changedOffsets.length) continue;

    let start;
    if (oldLines.length) {
      start = uniqueIndex(oldLines, searchFrom);
      if (start < 0) return { s: 1, e: 1e9 };
      cursor = start + oldLines.length;
    } else {
      // Pure insertions have no old byte sequence to locate. Even an @@ label is not a
      // reliable coordinate across Codex patch implementations, so never narrow this.
      return { s: 1, e: 1e9 };
    }

    for (const offset of changedOffsets) {
      const bounded = oldLines.length ? Math.min(offset, oldLines.length - 1) : 0;
      const lineNo = start + bounded + 1;
      first = Math.min(first, lineNo);
      last = Math.max(last, lineNo);
    }
  }
  return first === Infinity ? { s: 1, e: 1e9 } : { s: first, e: last };
}

/**
 * Refresh once per write, not once per file. An old "free" answer is not proof
 * that a teammate has not acquired the file since the desktop's last poll.
 * Failed refreshes keep precise cached denials, but cannot authorize a write.
 */
function refreshBeforeRefusing(ctx) {
  if (ctx._refreshed) return false;
  ctx._refreshed = true;
  // Re-scan the whole target set after every one-shot refresh attempt. Even a failed
  // network fetch can be followed by reconcile() consuming an already-updated remote-
  // tracking ref (for example another process fetched it). Basing the generation only on
  // fetch's network result therefore lets an earlier target escape the newer snapshot.
  ctx._refreshGeneration = (ctx._refreshGeneration || 0) + 1;
  try {
    const hasRemote = ctx.store.hasRemote();
    if (!hasRemote) { ctx._registryFresh = true; return true; }
    ctx.store.fetch(ctx.cfg.hookNetTimeoutMs || 4000, { registryOnly: true });
    ctx.store.reconcile();
    ctx._registryFresh = require('./coordination-safety').freshness(ctx.store, hasRemote).registry;
  } catch { /* offline, or no permission: the claim we already have stands */ }
  return true;
}

function main(input = H.readInput()) {
  const ctx = H.activeContext(input, { ensure: false });
  if (!ctx) H.passThrough();
  // Cached integration history cannot prove that a current foreign claim was released.
  ctx.cfg = { ...ctx.cfg, _registryOnlyPreflight: true };
  const { cfg, root } = ctx;
  if (typeof cfg.owner !== 'string' || !cfg.owner) throw new Error('Missing coordination identity');

  const parsed = H.targetPaths(input);
  if (!parsed.ok) {
    // A malformed Codex patch has no trustworthy complete target set. Letting it through
    // would make an unknown write bypass the lock check; deny before the patch engine runs.
    if (H.isApplyPatch(input)) {
      H.decide('deny', `git-connector: cannot safely inspect apply_patch (${parsed.error}). Split or repair the patch and retry.`, input);
    }
    H.decide('deny', 'git-connector: cannot safely identify this edit target. Repair the tool input before retrying.', input);
  }
  if (!parsed.targets.length) H.decide('deny', 'git-connector: edit targets are missing or unsupported; lock verification cannot safely allow this write.', input);
  if (H.isApplyPatch(input) && parsed.environmentId) {
    H.decide('deny',
      `git-connector: apply_patch selected Environment ID "${parsed.environmentId}", but this local hook cannot ` +
      'verify that environment\'s checkout or locks. Run the patch in the current local environment or split it there.', input);
  }
  // Reject on the parsed list before realpath/stat traversal. A deep set of missing targets
  // can consume the entire command-hook timeout merely finding each nearest existing parent.
  if (H.isApplyPatch(input) && parsed.targets.length > APPLY_PATCH_PREFLIGHT_TARGET_LIMIT) {
    H.decide('deny',
      `git-connector: apply_patch touches ${parsed.targets.length} targets; one local hook cannot safely ` +
      `preflight more than ${APPLY_PATCH_PREFLIGHT_TARGET_LIMIT} before its timeout. Split the patch into smaller calls.`,
    input);
  }
  const preflightStarted = Date.now();

  // Resolve first, then aggregate by the actual repo path. Different spellings (`./x` and
  // `x`) or a symlink alias can make multiple patch operations hit the same file. Checking
  // only the first operation's narrow range would let a later range bypass a region lock.
  const groups = new Map();
  for (const target of parsed.targets) {
    const resolved = H.targetRepoRels(root, input, target.path);
    if (!resolved.ok) {
      if (H.isApplyPatch(input)) {
        H.decide('deny', `git-connector: unsafe apply_patch target "${target.path}" (${resolved.error}).`, input);
      }
      H.decide('deny', 'git-connector: this edit target could not be resolved safely inside the coordinated repository.', input);
    }
    for (const rel of resolved.rels) {
      if (rel.startsWith('.claude-connector/')) continue;
      if (H.locks.isSelfOwned(rel) || H.locks.matchesIgnore(rel, cfg.lockIgnore)) continue;
      if (!groups.has(rel)) groups.set(rel, []);
      groups.get(rel).push(target);
    }
  }
  if (H.isApplyPatch(input) && groups.size > APPLY_PATCH_PREFLIGHT_TARGET_LIMIT) {
    H.decide('deny',
      `git-connector: apply_patch touches ${groups.size} repository paths; one local hook cannot safely ` +
      `preflight more than ${APPLY_PATCH_PREFLIGHT_TARGET_LIMIT} before its timeout. Split the patch into smaller calls.`,
    input);
  }

  if (!groups.size) H.passThrough();
  ctx.store.ensureBranch({ allowFetch: false });
  // A locally free file may have been locked since the desktop's last poll.
  // Known locks still receive their precise denial if the network is down.
  refreshBeforeRefusing(ctx);

  let generation = ctx._refreshGeneration || 0;
  while (true) {
    // Every sweep describes one snapshot. Do not publish a queue entry collected before a
    // refresh if that holder disappeared on the second sweep.
    if (H.isApplyPatch(input) && cfg.policy === 'overwrite') ctx._queueBatch = new Map();
    const decisionTip = ctx.store.captureSnapshotTip();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(decisionTip || '')) throw new Error('Unverified registry snapshot');
    const allowReasons = [];
    let restart = false;
    for (const [rel, targets] of groups) {
      if (H.isApplyPatch(input) && Date.now() - preflightStarted >= APPLY_PATCH_PREFLIGHT_BUDGET_MS) {
        H.decide('deny',
          'git-connector: apply_patch preflight reached its safe time budget. Split the patch into smaller calls.',
        input);
      }
      const target = targets.length === 1
        ? targets[0]
        : { path: rel, action: 'multiple', operation: null };
      const result = checkTarget(ctx, input, rel, target);
      if (result && result.allowReason) allowReasons.push(result.allowReason);
      if ((ctx._refreshGeneration || 0) !== generation) {
        generation = ctx._refreshGeneration || 0;
        restart = true;
        break;
      }
    }
    // A conflict-triggered fetch can change an earlier target from free to busy. Restart
    // the complete target set once against the fetched snapshot; the network call itself
    // remains one-shot via ctx._refreshed.
    if (restart) continue;
    // An allow result is model-visible context, not permission for the unchecked remainder of
    // a multi-file patch. Emit it only after every target has passed its own policy check.
    // Another local process may update the registry without going through this hook's own
    // refresh path. Re-run the COMPLETE set on that new snapshot; the time budget below
    // bounds a machine whose registry is moving continuously.
    if (ctx.store.localTip() !== decisionTip) continue;
    if (!ctx._registryFresh) {
      H.decide('deny',
        'git-connector: current team locks could not be verified. No files were changed. '+
        'Restore coordination access and sync in GitConnector before retrying; do not bypass this check with another write tool.', input);
    }
    if (H.isApplyPatch(input) && Date.now() - preflightStarted >= APPLY_PATCH_PREFLIGHT_BUDGET_MS) {
      H.decide('deny',
        'git-connector: apply_patch preflight reached its safe time budget. Split the patch into smaller calls.',
      input);
    }
    if (H.isApplyPatch(input) && !patchJournal.record(root, input, [...groups.keys()])) {
      H.decide('deny',
        'git-connector: could not record a safe apply_patch preflight journal. No files were changed; retry after checking local disk access.',
      input);
    }
    if (H.isApplyPatch(input) && Date.now() - preflightStarted >= APPLY_PATCH_PREFLIGHT_BUDGET_MS) {
      patchJournal.remove(root, input);
      H.decide('deny',
        'git-connector: apply_patch preflight reached its safe time budget. No files were changed; split the patch into smaller calls.',
      input);
    }
    if (allowReasons.length) {
      flushQueueBatch(ctx);
      H.allowNotice(allowReasons.join('\n'), input);
    }
    H.passThrough();
  }
}

/** Check one member of an edit/apply_patch target set. A decision exits; free returns. */
function checkTarget(ctx, input, rel, target) {
  const { cfg, store, root } = ctx;

  const mode = H.locks.lockModeFor(rel, cfg);
  // Unity's asset and its .meta sidecar are one logical edit. A claim on either half
  // blocks edits to the other, even when the asset itself is mergeable text.
  const relatedConflict = () => {
    for (const related of H.locks.relatedCoordinationPaths(rel)) {
      const lock = H.locks.foreignClaimOnPath(store, cfg, related, root);
      if (lock) return { lock, related };
    }
    return null;
  };
  let paired = relatedConflict();
  if (paired) {
    refreshBeforeRefusing(ctx);
    paired = relatedConflict();
  }
  if (paired) {
    return decideBusy(
      ctx,
      input,
      rel,
      paired.lock.owner,
      `this Unity pair is locked by ${paired.lock.owner} via ${paired.related}`,
      `Unity pair (${rel} + ${paired.related})`,
      { mode: 'file', regions: null }
    );
  }

  if (mode === 'lite') {
    // Measured in the working file, then mapped onto the shared base axis - stored
    // regions live in base coordinates and the two only coincide when your copy of the
    // file matches the integration branch above the edit point.
    const rawRange = editTargetRange(root, rel, input, target);
    const range = H.locks.workingRangeToBase(root, cfg, rel, rawRange);
    let cr = H.locks.classifyRegionEdit(store, cfg, rel, range, root);
    // Only a conflict is worth a round trip, and only the first one in this process.
    if (cr.conflict) {
      refreshBeforeRefusing(ctx);
      cr = H.locks.classifyRegionEdit(store, cfg, rel, range, root);
    }
    // Asked only once the LOCKS have said yes. It used to run first and, for a file that
    // was both behind and locally modified, answered "allow" - which returned from the
    // hook before the lock check ever ran, letting an edit through on a file somebody
    // else was actively holding. Being out of date is the lesser question; it is asked
    // second.
    if (!cr.conflict) {
      const guard = staleGuard(ctx, input, rel, mode);
      if (guard) return guard;
      return; // different lines / free -> git will merge
    }
    const where = cr.kind === 'file'
      ? 'has a full lock on this file'
      : cr.kind === 'baseline'
      ? 'has line claims measured against a different integration baseline'
      : `is editing overlapping lines (${fmtRanges(cr.at)})`;
    return decideBusy(ctx, input, rel, cr.owner, `${cr.owner} ${where}`, `lines ${rawRange.s}-${rawRange.e}`, {
      mode: 'lite',
      regions: [range],
    });
  }

  // whole-file mode
  let { state, lock } = H.locks.classify(store, cfg, rel, root);
  if (state === 'busy') {
    refreshBeforeRefusing(ctx);
    ({ state, lock } = H.locks.classify(store, cfg, rel, root));
  }
  if (state !== 'busy') {
    const guard = staleGuard(ctx, input, rel, mode);
    if (guard) return guard;
    return;
  }
  return decideBusy(ctx, input, rel, lock.owner, `locked by ${lock.owner} on ${lock.branch}`, 'whole file', {
    mode: 'file',
    regions: null,
  });
}

/**
 * Refuse an edit to a file the shared branch has moved on without us.
 *
 * Returns true when it decided (H.decide exits the process, so the return is for the
 * reader). Three deliberate restrictions, because a guard that fires when it should not
 * is worse than no guard:
 *
 *  - Only files coordinated as a WHOLE. Code that git merges line by line is a warning at
 *    most; the whole point of lite mode is that two people can work in one .cs file.
 *    Measured on the real Unity project this was built for: of 3598 whole-file-mode paths,
 *    36 are plain text git would merge fine, so the over-reach is about one percent and
 *    the way out - policy=overwrite - is named in the refusal.
 *  - Only when the file is NOT already modified here. If there are local changes, the
 *    conflict already exists and blocking further edits protects nothing while taking
 *    away the person's ability to resolve it. Say it, allow it.
 *  - It obeys the same policy knob as a busy lock: overwrite proceeds, ask asks. Someone
 *    who has already chosen to work that way does not get a new kind of wall.
 */
function staleGuard(ctx, input, rel, mode) {
  const { cfg, root } = ctx;
  if (mode !== 'file') return false; // git merges the rest
  // Mid-merge, mid-rebase, mid-cherry-pick: HEAD has not moved yet, so the file still
  // reads as behind - and the person is standing in the conflict resolving that exact
  // file. Refusing there would refuse the fix for the problem being reported.
  //
  // Detached HEAD likewise: a bisect or a look at an old commit is deliberately not on
  // the shared branch, and measuring "behind" against it says nothing useful.
  if (H.locks.inProgressOperation(root) || H.util.currentBranch(root) === 'DETACHED') return false;
  let stale = false;
  try {
    stale = H.locks.upstreamChangedPath(root, cfg, rel);
  } catch {
    return false; // fail-open, like everything else in this hook
  }
  if (!stale) return false;

  // Already edited here: the divergence exists whether or not this edit happens.
  let dirty = false;
  try {
    dirty = !H.locks.unchangedVsRev(root, 'HEAD', rel);
  } catch { /* treat as clean */ }

  const shared = `${cfg.remote}/${cfg.integrationBranch}`;
  const why = `"${rel}" changed on ${shared} and this checkout does not have that change yet`;

  if (dirty) {
    return { allowReason: `git-connector: ${why}, and it is ALSO modified here. Two versions of this file now exist and it is ` +
      `coordinated as a whole file, so merging them is a manual job at best. Tell the user before doing ` +
      `anything else: they need to pull and reconcile the two by hand, or decide which version to keep.` };
  }
  if (cfg.policy === 'overwrite') {
    return { allowReason: `git-connector: ${why}, but policy=overwrite. Editing the old version means the newer one ` +
      `is lost when this is merged; tell the user you proceeded on a stale file.` };
  }
  if (cfg.policy === 'ask') {
    H.decide('ask', `git-connector: ${why}. Editing it now builds on a version nobody else has. Pull first, ` +
      `or confirm with the user that you should proceed anyway.`, input);
    return true;
  }
  H.decide('deny',
    `git-connector: ${why} (policy=defer).\n\n` +
    `This is not a lock - nobody is holding the file. It is out of date here, and this file is coordinated as a ` +
    `whole rather than line by line, so an edit made on the old bytes is likely to need reconciling by hand.\n\n` +
    `DO: tell the user in one line: "${rel} changed on ${shared} - pull before editing it." Pulling clears this ` +
    `immediately, and the edit will then be allowed. Continue on OTHER files meanwhile.\n\n` +
    `If the user says to go ahead without pulling, they can set policy=overwrite in Settings (or ` +
    `.claude-connector/config.json) and you may retry the edit once after they have.\n\n` +
    `DO NOT: retry this edit before then, or work around it by writing the file some other way - the problem is ` +
    `the base you would be editing, not the tool being used.`, input);
  return true;
}

/**
 * Join the shared line for a file we were just blocked on, and describe where we
 * stand. Local write only - no push and no network: the Stop hook and the desktop
 * app sync it. A blocked agent that retries must not cost a commit per attempt,
 * which queue.enqueue handles by eliding no-op writes.
 */
function joinQueue(ctx, input, rel, owner, opts) {
  const { cfg, store, root } = ctx;
  try {
    const res = H.queue.enqueue(root, cfg, store, rel, {
      origin: 'auto-defer',
      waitingOn: owner,
      sessionId: input.session_id || null,
      note: 'blocked edit',
      mode: opts.mode,
      regions: opts.regions,
    });
    if (res.changes.length) {
      if (ctx._queueBatch) {
        for (const change of res.changes) ctx._queueBatch.set(change.path, change);
      } else {
        store.write(res.changes, `connector: queue ${rel} by ${cfg.owner}`);
      }
    }
    let line = H.queue.waitersFor(store, cfg, rel);
    // A batched record is not in the store snapshot yet. Include it virtually so the warning
    // reports the same queue position it will have after the single batch commit.
    if (ctx._queueBatch && res.record && !line.some((r) => r.owner === cfg.owner)) {
      line = H.queue.sortLine([...line, res.record]);
    }
    const pos = line.findIndex((r) => r.owner === cfg.owner);
    const ahead = pos > 0 ? line.slice(0, pos).map((r) => r.owner) : [];
    return { position: pos < 0 ? line.length + 1 : pos + 1, total: line.length || 1, ahead };
  } catch {
    return null; // queueing is best effort; it must never change the decision
  }
}

function flushQueueBatch(ctx) {
  if (!ctx._queueBatch || !ctx._queueBatch.size) return;
  const changes = [...ctx._queueBatch.values()];
  ctx._queueBatch.clear();
  try {
    ctx.store.write(changes, `connector: queue ${changes.length} path(s) by ${ctx.cfg.owner}`);
  } catch { /* queueing is best effort and never changes the permission decision */ }
}

/** "3 min ago" / "4 h ago" for a lock's last heartbeat, or null if unknown. */
function lastSeen(ctx, rel) {
  try {
    const rec = H.queue.lockRecordFor(ctx.store, rel, null);
    const t = rec && rec.updatedAt ? Date.parse(rec.updatedAt) : 0;
    if (!t) return null;
    const min = Math.round((Date.now() - t) / 60000);
    const away = min >= (ctx.cfg.awayMinutes || 12);
    return { text: min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`, away };
  } catch {
    return null;
  }
}

function fmtRanges(ranges) {
  return (ranges || []).map((r) => (r.e >= 1e9 ? `${r.s}+` : r.s === r.e ? `${r.s}` : `${r.s}-${r.e}`)).join(', ');
}

/**
 * Apply the busy policy (overwrite/ask/defer). Under every policy we join the shared
 * queue, so the holder can see who is waiting and the file gets claimed for us the
 * moment it frees. The deny text is the real product here: it has to leave the model
 * with nothing useful to do except move on, or it will burn tokens retrying.
 */
function decideBusy(ctx, input, rel, owner, why, scope, opts) {
  const { cfg, root } = ctx;
  const q = joinQueue(ctx, input, rel, owner, opts);
  const seen = lastSeen(ctx, rel);
  const place = q ? `you are #${q.position} of ${q.total} for this file` : 'you are queued for this file';
  const behind = q && q.ahead.length ? ` (behind ${q.ahead.join(', ')})` : '';
  const active = seen ? ` ${owner} was last active ${seen.text}.` : '';

  if (cfg.policy === 'overwrite') {
    return { allowReason: `git-connector: "${rel}" (${scope}) - ${why}, but policy=overwrite. Proceeding may clobber their unpushed work` +
      (q && q.total > 1 ? ` and ${q.total - 1} other person(s) are queued for it` : '') + '; tell the user you overrode it.' };
  }
  if (cfg.policy === 'ask') {
    H.decide('ask', `git-connector: "${rel}" (${scope}) - ${why}, not yet merged. Editing risks a conflict, and ${place}${behind} - overriding jumps the line. Confirm with the user.`, input);
  }
  try {
    H.deferred.add(root, { path: rel, waitingOn: owner, note: `blocked while ${why}` });
  } catch { /* ignore */ }

  const awayNote = seen && seen.away
    ? `\n\nNOTE: ${owner} has not been active for ${seen.text} - their lock may be abandoned. Do not override on your own; mention it to the user, who can force-unlock or ask for a hand-off.`
    : '';

  H.decide(
    'deny',
    `git-connector: "${rel}" (${scope}) - ${why} (policy=defer).\n\n` +
      `QUEUED: ${place}${behind}.${active} Your place is held automatically - you do NOT need to do anything to keep it.\n\n` +
      'DO NOT: retry this edit, poll or re-run check/status in a loop, edit around the lock, copy the file, or invent a workaround. ' +
      'Retrying does not move you up the queue and wastes tokens.\n\n' +
      'DO: continue the task on OTHER files or OTHER line ranges - those are unaffected. If nothing else can proceed, STOP and tell ' +
      `the user in one line: "${rel} is held by ${owner}; you're #${q ? q.position : 1} in line and it will be claimed for you automatically." ` +
      `The user can ask ${owner} to hand it off, or set policy=overwrite to override.\n\n` +
      'You will be told when it is yours - at the start of your next session, or simply by the edit being allowed.' +
      awayNote,
    input
  );
}

// Required as a module by the tests, run as a script by Claude Code. Deciding which by
// require.main keeps the range logic testable without the hook trying to read stdin.
if (require.main === module) {
  const input = H.readInput();
  try {
    H.util.configureGitExecution({ defaultTimeoutMs: 4000, throwOnTimeout: true });
    H.util.withGitDeadline(10000, () => main(input));
  } catch {
    H.decide('deny', 'git-connector: lock verification failed or exceeded its safe time budget. '+
      'No files were changed. Check GitConnector coordination and retry only after it is healthy.', input);
  }
}

module.exports = {
  editTargetRange,
  applyPatchTargetRange,
  changedLineRange,
  APPLY_PATCH_PREFLIGHT_TARGET_LIMIT,
  APPLY_PATCH_PREFLIGHT_BUDGET_MS,
};
