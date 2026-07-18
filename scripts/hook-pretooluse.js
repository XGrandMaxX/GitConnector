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
  const rangeOf = (str) => {
    if (!str) return null;
    const idx = content.indexOf(str);
    if (idx < 0) return { s: 1, e: 1e9 }; // can't locate -> conservative whole-file
    const start = content.slice(0, idx).split('\n').length;
    return { s: start, e: start + str.split('\n').length - 1 };
  };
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
  if (H.locks.matchesIgnore(rel, cfg.lockIgnore)) H.passThrough();

  const mode = H.locks.lockModeFor(rel, cfg);

  if (mode === 'lite') {
    const range = editTargetRange(root, rel, input);
    const cr = H.locks.classifyRegionEdit(store, cfg, rel, range);
    if (!cr.conflict) H.passThrough(); // different lines / free -> git will merge
    const where = cr.kind === 'file' ? 'has a full lock on this file' : `is editing overlapping lines (${fmtRanges(cr.at)})`;
    return decideBusy(cfg, root, rel, cr.owner, `${cr.owner} ${where}`, `lines ${range.s}-${range.e}`);
  }

  // whole-file mode
  const { state, lock } = H.locks.classify(store, cfg, rel);
  if (state !== 'busy') H.passThrough();
  return decideBusy(cfg, root, rel, lock.owner, `locked by ${lock.owner} on ${lock.branch}`, 'whole file');
}

function fmtRanges(ranges) {
  return (ranges || []).map((r) => (r.e >= 1e9 ? `${r.s}+` : r.s === r.e ? `${r.s}` : `${r.s}-${r.e}`)).join(', ');
}

/** Apply the busy policy (overwrite/ask/defer) with a helpful message. */
function decideBusy(cfg, root, rel, owner, why, scope) {
  if (cfg.policy === 'overwrite') {
    H.decide('allow', `git-connector: "${rel}" (${scope}) - ${why}, but policy=overwrite. Proceeding may clobber their unpushed work; tell the user you overrode it.`);
  }
  if (cfg.policy === 'ask') {
    H.decide('ask', `git-connector: "${rel}" (${scope}) - ${why}, not yet merged. Editing risks a conflict. Confirm you want to override.`);
  }
  try {
    H.deferred.add(root, { path: rel, waitingOn: owner, note: `blocked while ${why}` });
  } catch { /* ignore */ }
  H.decide(
    'deny',
    `git-connector: "${rel}" (${scope}) - ${why} (policy=defer). Do NOT edit this now. ` +
      'If the task can proceed on OTHER files or OTHER lines, do that. If it must touch this exact spot, ' +
      'STOP and tell the user it is blocked by ' + owner + ' - do not invent workarounds or waste tokens; ' +
      'it will be picked up once freed/merged (`todo`/`sync`). The user can set policy=overwrite or the owner can release.'
  );
}

try {
  main();
} catch {
  H.passThrough();
}
