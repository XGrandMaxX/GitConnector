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

function main() {
  const input = H.readInput();
  const ctx = H.activeContext(input);
  if (!ctx) process.exit(0);
  const { root, cfg, store } = ctx;

  try {
    const fetched = store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    connector.runGc(root, cfg, store);
    connector.refreshDeferred(root, cfg, store);
    const beat = presence.touch(store, cfg, undefined, { verified: fetched });
    if (beat) store.write([beat], `connector: presence ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
  } catch { /* ignore */ }
  process.exit(0);
}

try {
  main();
} catch {
  process.exit(0);
}
