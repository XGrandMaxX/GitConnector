#!/usr/bin/env node
'use strict';

/**
 * SessionStart hook.
 * - Syncs the lock registry (fetch + reconcile), auto-releases resolved locks.
 * - Injects into Claude's context: shared project rules, files currently locked by
 *   others, and any deferred work that is now ready to resume.
 * Fail-open: never blocks the session.
 */

const path = require('path');
const H = require('./hook-common');
const connector = require('./connector');
const { isInitialized } = require('./config');

/**
 * Auto-initialise on first session so the user never has to run `init` manually.
 * Gated to repos that have a shared remote (the multi-machine case this exists for),
 * unless overridden by GIT_CONNECTOR_AUTOINIT (0/false to disable, "always" to force).
 */
function maybeAutoInit(root) {
  if (!root || isInitialized(root)) return;
  const flag = String(process.env.GIT_CONNECTOR_AUTOINIT || '').toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') return;
  const hasRemote = H.util.runGit(['remote'], { cwd: root }).stdout.trim().length > 0;
  if (!hasRemote && flag !== 'always') return;
  try {
    connector.initRepo(root);
  } catch { /* best effort; stay out of the way */ }
}

function main() {
  const input = H.readInput();
  maybeAutoInit(H.resolveRoot(input));
  const ctx = H.activeContext(input);
  if (!ctx) H.emitContext('');
  const { root, cfg, store } = ctx;

  try {
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    connector.runGc(root, cfg, store);
    connector.refreshDeferred(root, cfg, store);
    store.push(cfg.hookNetTimeoutMs);
  } catch {
    /* best effort */
  }

  const lines = [];
  lines.push('## git-connector - shared file coordination is active (automatic)');
  lines.push(
    `You are "${cfg.owner}". Policy for files locked by others: **${cfg.policy}**. ` +
      'This runs AUTOMATICALLY - you do not need to type any commands: the PreToolUse hook ' +
      'checks locks before every edit and enforces the policy, PostToolUse auto-claims files ' +
      'you edit, and locks auto-release once your change is reverted or merged. ' +
      'Only act explicitly when it helps: for a big multi-file task, claim the files up front ' +
      'so teammates defer; and when the user asks in plain language ("что занято?", ' +
      '"заблокируй X", "добавь правило …", "что отложено?"), use the matching command. ' +
      'If an edit is blocked (policy=defer), tell the user which file is busy and by whom, and ' +
      'continue with other work - it is queued and will resurface once free.'
  );

  try {
    const others = H.locks.allLocks(store).filter((l) => l.owner !== cfg.owner && l.status === 'active');
    if (others.length) {
      lines.push('\n### Files currently locked by OTHER machines (avoid or defer):');
      for (const l of others.slice(0, 50)) {
        const stale = H.locks.isExpired(l, cfg.ttlHours) ? ' [stale]' : '';
        lines.push(`- \`${l.path}\` - ${l.owner} on ${l.branch}${l.note ? ' - ' + l.note : ''}${stale}`);
      }
    }

    const ready = H.deferred.pending(root).filter((d) => d.status === 'ready');
    if (ready.length) {
      lines.push('\n### Deferred work now READY to resume (files freed/merged):');
      for (const d of ready) lines.push(`- \`${d.path}\`${d.note ? ' - ' + d.note : ''}`);
    }

    const rules = store.read(connector.RULES_STORE_PATH);
    if (rules && rules.trim()) {
      lines.push('\n### Shared project rules');
      lines.push(rules.trim());
    }
  } catch {
    /* ignore, still emit what we have */
  }

  H.emitContext(lines.join('\n'));
}

try {
  main();
} catch {
  // absolute fail-open
  process.exit(0);
}
