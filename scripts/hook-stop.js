#!/usr/bin/env node
'use strict';

/**
 * Stop / SessionEnd hook.
 * When Claude finishes responding, garbage-collect resolved locks and push the
 * registry so other machines see our claims and releases. Best-effort, never blocks.
 */

const H = require('./hook-common');
const connector = require('./connector');
const presence = require('./presence');
const patchPost = require('./hook-posttooluse');

// Codex requires Stop hooks that exit zero to emit JSON. An empty object is also harmless
// for Claude Code and keeps this shared hook valid for both runtimes.
let notice = '';
function finish() {
  process.stdout.write(JSON.stringify(notice ? { systemMessage: notice } : {}) + '\n');
  process.exit(0);
}

const UNCLAIMED_LIMIT = 64;

/**
 * Work-tree changes this installation has no claim for. The edit hooks only see editor
 * tools; a script, a shell command or an external editor changes files unseen, and a
 * teammate then edits the same file believing it free. Seen in the field: a C# file
 * rewritten by a Python script conflicted with a teammate's edit of the same spot.
 */
function unclaimedChanges(root, cfg, store) {
  const status = H.util.runGit(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal'], { cwd: root });
  if (!status.ok) return [];
  const out = [];
  for (const entry of status.stdout.split('\0')) {
    if (entry.length < 4 || out.length >= UNCLAIMED_LIMIT) continue;
    const rel = entry.slice(3);
    if (!rel || rel.endsWith('/') || rel.startsWith('.claude-connector/')) continue;
    if (H.locks.isSelfOwned(rel) || H.locks.matchesIgnore(rel, cfg.lockIgnore)) continue;
    const own = H.locks.lockModeFor(rel, cfg) === 'lite'
      ? H.locks.ownRegionRecord(store, rel, cfg.owner)?.status === 'active'
      : H.locks.classify(store, cfg, rel, root).state === 'self';
    if (!own) out.push(rel);
  }
  return out;
}

function claimUnseenEdits(root, cfg, store) {
  const rels = unclaimedChanges(root, cfg, store);
  if (!rels.length) return;
  const result = patchPost.commitTargets(root, cfg, store, rels);
  const claimed = new Set((result.applied || []).map((p) => {
    try { return JSON.parse(store.read(p) || 'null')?.path; } catch { return null; }
  }).filter(Boolean));
  const blocked = (result.unresolved || []).filter((rel) => !claimed.has(rel));
  const list = (items) => items.slice(0, 5).join(', ') + (items.length > 5 ? ` (+${items.length - 5})` : '');
  const parts = [];
  if (claimed.size) {
    parts.push(`GitConnector claimed ${claimed.size} file(s) changed outside the edit tools: ${list([...claimed])}. ` +
      'Use the edit tools so a teammate is warned before the change, not after it.');
  }
  if (blocked.length) {
    parts.push(`Changed outside the edit tools while another participant holds or is delivering them: ${list(blocked)}. ` +
      'Coordinate with that participant before committing these files.');
  }
  notice = parts.join(' ');
}

function main() {
  const input = H.readInput();
  const ctx = H.activeContext(input);
  if (!ctx) finish();
  const { root, cfg, store } = ctx;

  try {
    let fetched = store.fetch(cfg.hookNetTimeoutMs);
    if (!require('./coordination-safety').freshness(store).registry) {
      fetched = require('./desktop-coordination').verify(ctx, Math.min(8000, Math.max(1000, cfg.hookNetTimeoutMs || 4000))) || fetched;
    }
    store.reconcile();
    const safety = require('./coordination-safety').freshness(store);
    if (safety.registry && safety.integration) {
      patchPost.recoverJournals(root, cfg, store, { sessionId: input.session_id || null, minAgeMs: 5 * 60 * 1000 });
      connector.runGc(root, cfg, store);
      connector.refreshDeferred(root, cfg, store);
      try { claimUnseenEdits(root, cfg, store); } catch { /* best effort; never blocks the turn */ }
    }
    const beat = presence.touch(store, cfg, undefined, { verified: fetched });
    if (beat) store.write([beat], `connector: presence ${cfg.owner}`);
    const pushed = store.push(cfg.hookNetTimeoutMs);
    if (!pushed?.ok && (require('./auth-status').needsSignIn(pushed?.detail) || pushed?.reason === 'timeout')) {
      require('./desktop-coordination').publish(ctx, Math.min(8000, Math.max(1000, cfg.hookNetTimeoutMs || 4000)));
    }
  } catch { /* ignore */ }
  finish();
}

try {
  main();
} catch {
  finish();
}
