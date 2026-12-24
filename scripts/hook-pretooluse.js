#!/usr/bin/env node
'use strict';

/**
 * PreToolUse hook (matches Claude edit tools and Codex apply_patch).
 * Enforcement backbone. Two coordination modes per file (see config.liteLockTypes):
 *
 *  - "file" (scenes, prefabs, binaries, text git can't merge): whole-file lock.
 *      busy by someone else -> deny and join the shared queue.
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

// A command hook that hits Codex's configured 30-second timeout fails open. Large patches can
// otherwise spend that budget spawning per-file git checks, so reject them while there is still
// time to return a real deny. PostToolUse still understands the parser's full 512-target ceiling
// in case an older or untrusted runtime lets such a patch run.
const APPLY_PATCH_PREFLIGHT_TARGET_LIMIT = 64;
const APPLY_PATCH_PREFLIGHT_BUDGET_MS = 20000;
const PREFLIGHT_GIT_DEADLINE_MS = 25000;
const PREFLIGHT_LOCAL_RESERVE_MS = 4000;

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
function refreshBeforeRefusing(ctx, now = Date.now) {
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
    const deadline = ctx._preflightDeadline || now() + APPLY_PATCH_PREFLIGHT_BUDGET_MS;
    // Windows helpers and a busy disk can push a healthy fetch past 4s. Prefer
    // finishing one request, including repositories retaining the old 4s setting.
    // Only automatic preflight gets this cap; the shared deadline reserves local time.
    const firstTimeout = 6000;
    let verified = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      // A repository's 10s network preference must not consume the entire command hook.
      // Reserve local classification/journaling time and stay below the host's 30s limit.
      const available = Math.floor(deadline - now() - PREFLIGHT_LOCAL_RESERVE_MS);
      if (available < 750) { ctx._refreshFailure = 'time-budget'; break; }
      ctx.store.lastFetchResult = null;
      let transient = false;
      try {
        H.util.withGitDeadline(available, () => ctx.store.fetch(Math.min(firstTimeout, available), {
          // One network round trip, even while a peer/desktop is publishing changes.
          // Probing first doubles latency whenever the advertised tip has moved and
          // can invalidate an otherwise successful proof when another local fetch
          // advances the tracking ref before the decision finishes.
          registryOnly: true, hasRemote: true,
        }));
        verified = require('./coordination-safety').freshness(ctx.store, true).registry;
        if (verified) break;
        const r = ctx.store.lastFetchResult || {};
        const auth = require('./auth-status').needsSignIn(r.detail);
        ctx._refreshFailure = auth ? 'sign-in' : r.accessDenied ? 'access-denied' : r.reason === 'local-ref-lock' ? 'local-ref-lock' : 'network';
        transient = !auth && !r.accessDenied && /timed? out|timeout|connection (?:reset|closed)|remote end hung up|TLS connection was non-properly terminated/i.test(r.detail || '');
      } catch (e) {
        transient = e.code === 'GIT_PROCESS_TIMEOUT' && ['fetch', 'ls-remote'].includes(e.command);
        ctx._refreshFailure = transient ? 'network-timeout' : 'verification';
      }
      if (!transient) break; // Never retry denied credentials, permissions or malformed data.
    }
    // The desktop may have renewed OAuth while Git's separate credential helper
    // is stale. Ask it for a new server proof, never for a cached "free" answer.
    if (!verified && ['sign-in', 'access-denied', 'network', 'network-timeout', 'local-ref-lock'].includes(ctx._refreshFailure)) {
      const available = Math.floor(deadline - now() - PREFLIGHT_LOCAL_RESERVE_MS);
      if (available >= 750) {
        verified = require('./desktop-coordination').verify(ctx, Math.min(8000, available));
        if (verified) ctx._refreshFailure = null;
      }
    }
    // Still consume a concurrently fetched ref for precise foreign-lock denials, but a
    // failed request never becomes permission merely because a cached own claim exists.
    try { ctx.store.reconcile(); }
    catch (error) {
      // A timed-out local read does not invalidate a successful fetch. Retry
      // validation once on the live refs, without another network round trip.
      // Both attempts still share the original process/preflight deadline.
      if (error.code !== 'GIT_PROCESS_TIMEOUT' || deadline - now() < PREFLIGHT_LOCAL_RESERVE_MS) throw error;
      ctx.store.reconcile();
    }
    ctx._registryFresh = verified && require('./coordination-safety').freshness(ctx.store, hasRemote).registry;
  } catch (e) { ctx._refreshFailure = e.code === 'GIT_PROCESS_TIMEOUT' ? 'local-timeout' : 'verification'; }
  return true;
}

function main(input = H.readInput()) {
  const ctx = H.activeContext(input, { ensure: false, preflight: true });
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
  ctx._preflightDeadline = preflightStarted + APPLY_PATCH_PREFLIGHT_BUDGET_MS;

  // Resolve first, then aggregate by the actual repo path. Different spellings (`./x` and
  // `x`) or a symlink alias can make multiple patch operations hit the same file. Checking
  // only the first operation's narrow range would let a later range bypass a region lock.
  const groups = new Map();
  for (const target of parsed.targets) {
    const resolved = H.targetRepoRels(root, input, target.path);
    // A plain Edit/Write of a file outside this checkout (a scratch file, another folder)
    // is not shared state this registry coordinates: let it through instead of refusing.
    // Symlink escapes, nested repositories and every apply_patch path stay refused.
    if (!resolved.ok && resolved.outside && !H.isApplyPatch(input)) continue;
    if (!resolved.ok) {
      if (H.isApplyPatch(input)) {
        H.decide('deny', `git-connector: unsafe apply_patch target "${target.path}" (${resolved.error}).`, input);
      }
      H.decide('deny', `git-connector: this edit target could not be resolved safely inside the coordinated repository (${resolved.error}).`, input);
    }
    for (const rel of resolved.rels) {
      if (rel.startsWith('.claude-connector/')) continue;
      if (H.locks.isSelfOwned(rel)) continue;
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
  const skipped = H.deferred.load(root).items.find(item => item.status === 'skipped' &&
    item.sessionId && item.sessionId === input.session_id && groups.has(item.path));
  if (skipped) H.decide('deny',
    `git-connector: the 10-minute waiting budget has expired for "${skipped.path}". ` +
    'SKIP this file for the current task and continue other work; do not restart the timer or retry through another tool.', input);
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
    if (ctx._registryFresh && ctx.store.lastFetchResult?.registryVerified === true) {
      ctx._registryFresh = require('./coordination-safety').freshness(ctx.store, true).registry;
    }
    if (!ctx._registryFresh) {
      H.decide('deny',
        'git-connector: current team locks could not be verified. No files were changed. '+
        (ctx._refreshFailure === 'sign-in' ? 'Git authentication needs renewal in GitConnector. ' :
          ctx._refreshFailure === 'access-denied' ? 'The server denied repository or coordination-branch access. ' :
          ctx._refreshFailure === 'local-timeout' ? 'A local Git check timed out under load. Report a persistent local timeout; do not request an app restart or browser login solely for this timeout. ' :
          ctx._refreshFailure === 'local-ref-lock' ? 'A local Git registry reference is still locked by another process or could not be safely recovered. Automatic orphan recovery was attempted; this is not evidence of a teammate owning the file and does not require browser login. Retry after the current Git operation finishes; report a persistent reference lock instead of asking for repeated app restarts. ' :
          'The bounded coordination refresh did not complete, including automatic transient recovery when possible. ') +
        'A cached own claim is not proof of current team locks. Do not bypass this check with another write tool.', input);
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

  const pending = require('./delivery').pending(root, cfg, store, H.locks.coordinationUnitPaths(rel));
  if (pending.length && !H.locks.inProgressOperation(root)) {
    H.decide('deny',
      `git-connector: ${rel} has published changes by ${pending[0].owner} that this checkout has not received. ` +
      'Fetch alone does not receive the file. Pull/merge the shared changes before editing; no files were changed. ' +
      'Do not bypass this protection with another write tool. Continue on other files meanwhile.', input);
  }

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
    // Most repeated edits have no foreign line claims at all. Prove that from the fresh
    // registry first; mapping working lines then needs three Git processes for no reason.
    const possible = H.locks.classifyRegionEdit(store, cfg, rel, { s: 0, e: 1e9 }, root);
    if (!possible.conflict) return;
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
 *    The user may choose Lite coordination for mergeable file types; this guard
 *    never silently overrides another version of a whole-file asset.
 *  - Only when the file is NOT already modified here. If there are local changes, the
 *    conflict already exists and blocking further edits protects nothing while taking
 *    away the person's ability to resolve it. Say it, allow it.
 *  - Online protection always defers; legacy bypass settings are not actionable.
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
  H.decide('deny',
    `git-connector: ${why} (policy=defer).\n\n` +
    `This is not a lock - nobody is holding the file. It is out of date here, and this file is coordinated as a ` +
    `whole rather than line by line, so an edit made on the old bytes is likely to need reconciling by hand.\n\n` +
    `DO: tell the user in one line: "${rel} changed on ${shared} - pull before editing it." Pulling clears this ` +
    `immediately, and the edit will then be allowed. Continue on OTHER files meanwhile.\n\n` +
    `DO NOT: retry this edit before pulling, or work around it by writing the file some other way - the problem is ` +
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
      createdAt: opts.createdAt,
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

/** "3 min ago" / "4 h ago" for the last sign of life of a lock's holder, or null if unknown. */
function lastSeen(ctx, rel) {
  try {
    const rec = H.queue.lockRecordFor(ctx.store, rel, null);
    const t = rec ? Math.max(Date.parse(rec.updatedAt || 0) || 0, require('./presence').seenAt(ctx.store, rec.owner)) : 0;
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
 * Deny a conflicting write and join the shared
 * queue for at most ten minutes. The denial asks the model to get an explicit
 * user decision without turning a tool hook into a long-running polling process.
 */
function decideBusy(ctx, input, rel, owner, why, scope, opts) {
  const { cfg, root } = ctx;
  let deferred;
  try {
    deferred = H.deferred.add(root, {
      path: rel, waitingOn: owner, note: `blocked while ${why}`,
      waitTimeoutMs: 600000, sessionId: input.session_id || null,
    });
  } catch { /* Local backlog is best effort; a busy file still receives deny. */ }
  if (deferred?.status === 'skipped') H.decide('deny',
    `git-connector: "${rel}" is still held by ${owner}. The 10-minute waiting budget has expired. `+
    'SKIP this file for the current task, report it to the user and continue other work. Do not restart the timer, force-unlock, or retry through another tool.', input);
  const q = joinQueue(ctx, input, rel, owner, { ...opts, createdAt: deferred?.createdAt });
  const seen = lastSeen(ctx, rel);
  const place = q ? `you are #${q.position} of ${q.total} for this file` : 'you are queued for this file';
  const behind = q && q.ahead.length ? ` (behind ${q.ahead.join(', ')})` : '';
  const active = seen ? ` ${owner} was last active ${seen.text}.` : '';

  const awayNote = seen && seen.away
    ? `\n\nNOTE: ${owner} has not been active for ${seen.text} - their lock may be abandoned. Do not override on your own; mention it to the user, who can force-unlock or ask for a hand-off.`
    : '';

  H.decide(
    'deny',
    `git-connector: "${rel}" (${scope}) - ${why} (policy=defer).\n\n` +
      `QUEUED: ${place}${behind}.${active} Your automatic reservation expires ten minutes after the first blocked attempt.\n\n` +
      'ASK THE USER NOW, in their language, using the host question UI when available. Offer these two choices: '+
      '1) Edit anyway (not recommended: concurrent edits can conflict). 2) Wait until the file is free (maximum 10 minutes). '+
      'Do not choose the risky option yourself or treat silence as approval. '+
      'If the user chooses edit anyway, have them explicitly confirm takeover of this exact file in GitConnector Coordination; '+
      'retry the normal guarded edit only after ownership is transferred and freshly verified. Never disable the hook or change the global policy. '+
      `If the user chooses wait, run Node with script ${JSON.stringify(path.join(__dirname, 'wait-for-file.js'))} and a separate argument ${JSON.stringify(rel)}, from this repository. `+
      'The deadline starts at the first blocked attempt and retries never extend it. On timeout skip the file for this task; do not release its owner.\n\n'+
      'DO NOT: retry this edit in a loop or repeatedly run check/status, edit around the lock, copy the file, or invent a workaround. ' +
      'Only the explicit bounded wait action may poll. Continue other files or unlocked line ranges while awaiting the user decision. ' +
      'A ready result is only a hint: the normal edit hook must freshly verify ownership again.' +
      awayNote,
    input
  );
}

// Required as a module by the tests, run as a script by Claude Code. Deciding which by
// require.main keeps the range logic testable without the hook trying to read stdin.
if (require.main === module) {
  const input = H.readInput();
  try {
    H.util.configureGitExecution({ defaultTimeoutMs: 5000, treeReadRetryTimeoutMs: 2500, throwOnTimeout: true });
    H.util.withGitDeadline(PREFLIGHT_GIT_DEADLINE_MS, () => main(input));
  } catch (e) {
    H.decide('deny', 'git-connector: lock verification failed or exceeded its safe time budget. '+
      'No files were changed. ' + (e.code === 'GIT_PROCESS_TIMEOUT' && !['fetch', 'ls-remote'].includes(e.command)
        ? 'A local Git read timed out under load; this is not evidence of a foreign lock or an expired sign-in. Do not request an app restart or browser login solely for this local timeout. '
        : 'Current coordination state is unverified; this is not evidence that another user owns the file. ') +
      'Do not bypass verification with another write tool.', input);
  }
}

module.exports = {
  editTargetRange,
  applyPatchTargetRange,
  changedLineRange,
  refreshBeforeRefusing,
  APPLY_PATCH_PREFLIGHT_TARGET_LIMIT,
  APPLY_PATCH_PREFLIGHT_BUDGET_MS,
  PREFLIGHT_GIT_DEADLINE_MS,
};
