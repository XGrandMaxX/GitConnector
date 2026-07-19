'use strict';

/**
 * Shared plumbing for hook entry points.
 * Every hook is fail-open: if anything goes wrong we stay out of the user's way.
 */

const util = require('./util');
const { loadConfig, isInitialized } = require('./config');
const { GitStore } = require('./gitstore');
const locks = require('./locks');
const queue = require('./queue');
const deferred = require('./deferred');

/** Read and parse the JSON payload Claude Code sends on stdin. */
function readInput() {
  try {
    const raw = require('fs').readFileSync(0, 'utf8');
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/** Resolve the target repo root from the hook payload (cwd) or env. */
function resolveRoot(input) {
  const candidates = [input && input.cwd, process.env.CLAUDE_PROJECT_DIR, process.cwd()].filter(Boolean);
  for (const c of candidates) {
    const r = util.repoRoot(c);
    if (r) return r;
  }
  return null;
}

/** Load an active context: {root, cfg, store} or null if the plugin is inactive here. */
function activeContext(input, { ensure = true } = {}) {
  const root = resolveRoot(input);
  if (!root) return null;
  if (!isInitialized(root)) return null;
  const cfg = loadConfig(root);
  if (cfg.enabled === false) return null;
  const store = locks.attachIndex(new GitStore(root, cfg));
  if (ensure) store.ensureBranch();
  return { root, cfg, store };
}

/** Extract the target file path from an Edit/Write/MultiEdit/NotebookEdit tool input. */
function targetPath(input) {
  const ti = input.tool_input || {};
  return ti.file_path || ti.notebook_path || ti.path || null;
}

/** Emit a PreToolUse decision and exit. decision: 'allow' | 'deny' | 'ask'. */
function decide(decision, reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    }) + '\n'
  );
  process.exit(0);
}

/** Allow silently (let Claude Code's normal permission flow proceed). */
function passThrough() {
  process.exit(0);
}

/** Emit SessionStart additional context and exit. */
function emitContext(text) {
  if (text) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: text,
        },
      }) + '\n'
    );
  }
  process.exit(0);
}

module.exports = {
  readInput,
  resolveRoot,
  activeContext,
  targetPath,
  decide,
  passThrough,
  emitContext,
  util,
  locks,
  queue,
  deferred,
};
