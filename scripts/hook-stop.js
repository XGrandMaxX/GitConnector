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
function finish() {
  process.stdout.write('{}\n');
  process.exit(0);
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
