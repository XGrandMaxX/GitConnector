#!/usr/bin/env node
'use strict';

/**
 * PreToolUse hook (matches Edit|Write|MultiEdit|NotebookEdit).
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
 * No network I/O (reads last-synced local registry). Fail-open on any error.
 */

const fs = require('fs');
const path = require('path');
const H = require('./hook-common');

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
function editTargetRange(root, rel, input) {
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
  const rangeOf = (str) => {
    if (!str) return null;
    const needle = norm(str);
    const idx = hay.indexOf(needle);
    if (idx < 0) return { s: 1, e: 1e9 }; // can't locate -> conservative whole-file
    const start = hay.slice(0, idx).split('\n').length;
    return { s: start, e: start + needle.split('\n').length - 1 };
  };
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
      const r = rangeOf(ed.old_string);
      if (r) { found = true; s = Math.min(s, r.s); e = Math.max(e, r.e); }
    }
    return found ? { s, e } : { s: 1, e: 1e9 };
  }
  return rangeOf(ti.old_string) || { s: 1, e: 1e9 };
}

/**
 * Bring the registry up to date, once, and only when the answer is about to be "no".
 *
 * A refusal and a pass are not worth the same. Passing on stale information costs, at worst,
 * a merge - which is the thing git is for. Refusing on stale information stops somebody
 * working on a file that is free, and there is nothing they can do about it: retrying is
 * explicitly forbidden by the refusal text itself.
 *
 * Nothing here fetches on its own. The registry is refreshed by the desktop app's poll, so
 * the local copy is only as fresh as the last time that app ran - and reported from a real
 * machine, it had been hung for four days. Claude Code was reading a four-day-old picture and
 * refusing edits on a file its owner had released long before.
 *
 * So the fast path stays untouched: a file that reads as free is allowed with no network at
 * all. Only a refusal pays for a fetch, it is bounded by the same timeout the rest of the
 * hooks use, and a fetch that fails leaves the previous answer standing rather than opening
 * the gate.
 */
function refreshBeforeRefusing(ctx) {
  if (ctx._refreshed) return;
  ctx._refreshed = true;
  try {
    ctx.store.fetch(ctx.cfg.hookNetTimeoutMs || 4000);
    ctx.store.reconcile();
  } catch { /* offline, or no permission: the claim we already have stands */ }
}

function main() {
  const input = H.readInput();
  const ctx = H.activeContext(input);
  if (!ctx) H.passThrough();
  const { cfg, store, root } = ctx;

  const raw = H.targetPath(input);
  if (!raw) H.passThrough();
  const rel = H.util.toRepoRel(root, raw);
  if (H.util.isOutsideRepo(rel)) H.passThrough();
  if (rel.startsWith('.claude-connector/')) H.passThrough();
  if (H.locks.isSelfOwned(rel) || H.locks.matchesIgnore(rel, cfg.lockIgnore)) H.passThrough();

  const mode = H.locks.lockModeFor(rel, cfg);


  if (mode === 'lite') {
    // Measured in the working file, then mapped onto the shared base axis - stored
    // regions live in base coordinates and the two only coincide when your copy of the
    // file matches the integration branch above the edit point.
    const raw = editTargetRange(root, rel, input);
    const range = H.locks.workingRangeToBase(root, cfg, rel, raw);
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
      if (staleGuard(ctx, input, rel, mode)) return;
      H.passThrough(); // different lines / free -> git will merge
    }
    const where = cr.kind === 'file' ? 'has a full lock on this file' : `is editing overlapping lines (${fmtRanges(cr.at)})`;
    return decideBusy(ctx, input, rel, cr.owner, `${cr.owner} ${where}`, `lines ${raw.s}-${raw.e}`, {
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
    if (staleGuard(ctx, input, rel, mode)) return;
    H.passThrough();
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
    H.decide('allow',
      `git-connector: ${why}, and it is ALSO modified here. Two versions of this file now exist and it is ` +
      `coordinated as a whole file, so merging them is a manual job at best. Tell the user before doing ` +
      `anything else: they need to pull and reconcile the two by hand, or decide which version to keep.`);
    return true;
  }
  if (cfg.policy === 'overwrite') {
    H.decide('allow', `git-connector: ${why}, but policy=overwrite. Editing the old version means the newer one ` +
      `is lost when this is merged; tell the user you proceeded on a stale file.`);
    return true;
  }
  if (cfg.policy === 'ask') {
    H.decide('ask', `git-connector: ${why}. Editing it now builds on a version nobody else has. Pull first, ` +
      `or confirm with the user that you should proceed anyway.`);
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
    `the base you would be editing, not the tool being used.`);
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
    if (res.changes.length) store.write(res.changes, `connector: queue ${rel} by ${cfg.owner}`);
    const line = H.queue.waitersFor(store, cfg, rel);
    const pos = line.findIndex((r) => r.owner === cfg.owner);
    const ahead = pos > 0 ? line.slice(0, pos).map((r) => r.owner) : [];
    return { position: pos < 0 ? line.length + 1 : pos + 1, total: line.length || 1, ahead };
  } catch {
    return null; // queueing is best effort; it must never change the decision
  }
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
    H.decide('allow', `git-connector: "${rel}" (${scope}) - ${why}, but policy=overwrite. Proceeding may clobber their unpushed work` +
      (q && q.total > 1 ? ` and ${q.total - 1} other person(s) are queued for it` : '') + '; tell the user you overrode it.');
  }
  if (cfg.policy === 'ask') {
    H.decide('ask', `git-connector: "${rel}" (${scope}) - ${why}, not yet merged. Editing risks a conflict, and ${place}${behind} - overriding jumps the line. Confirm with the user.`);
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
      awayNote
  );
}

// Required as a module by the tests, run as a script by Claude Code. Deciding which by
// require.main keeps the range logic testable without the hook trying to read stdin.
if (require.main === module) {
  try {
    main();
  } catch {
    H.passThrough();
  }
}

module.exports = { editTargetRange, changedLineRange };
