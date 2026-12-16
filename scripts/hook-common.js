'use strict';

/**
 * Shared plumbing for hook entry points.
 * Observation hooks are best effort. The editing preflight returns an explicit
 * deny when it cannot safely verify a coordinated write.
 */

const util = require('./util');
const fs = require('fs');
const path = require('path');
const { loadConfig, loadGuardConfig, isInitialized } = require('./config');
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
function activeContext(input, { ensure = true, preflight = false } = {}) {
  if (require('./coordination-mode').isOffline()) return null;
  const root = resolveRoot(input);
  if (!root) return null;
  if (!isInitialized(root)) return null;
  const cfg = preflight ? loadGuardConfig(root) : loadConfig(root);
  if (cfg.enabled === false) return null;
  const store = locks.attachIndex(new GitStore(root, cfg));
  if (ensure) store.ensureBranch();
  return { root, cfg, store };
}

const APPLY_PATCH_LIMIT = 8 * 1024 * 1024;
const APPLY_PATCH_TARGET_LIMIT = 512;

function isApplyPatch(input) {
  return !!input && input.tool_name === 'apply_patch';
}

/**
 * Extract every path from Codex's free-form apply_patch envelope.
 *
 * Codex reports apply_patch as:
 *   { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch..." } }
 * There is deliberately no file_path field. Treating this like Claude's Edit input made
 * PreToolUse silently pass every Codex patch and left PostToolUse as the first observer.
 *
 * This is a target parser, not a patch applier. It validates the structural markers needed
 * to know the complete path set, while leaving hunk validation to Codex's own patch engine.
 * Unknown structural markers fail closed: otherwise a future operation could edit a path we
 * did not inspect. Ordinary hunk/context lines remain opaque.
 */
function parseApplyPatchTargets(command) {
  if (typeof command !== 'string') return { ok: false, error: 'tool_input.command must be a string', targets: [], operations: [] };
  if (!command.length || command.length > APPLY_PATCH_LIMIT || command.includes('\0')) {
    return { ok: false, error: 'empty, oversized, or NUL-containing patch', targets: [], operations: [] };
  }

  const normalized = command.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { ok: false, error: 'empty patch', targets: [], operations: [] };
  const lines = normalized.split('\n');

  // Codex accepts a bare shell-style heredoc around the patch command. Only unwrap an
  // exact delimiter pair; arbitrary shell text is not part of the patch grammar.
  const heredoc = lines.length && /^(?:apply_patch\s+)?<<\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1$/.exec(lines[0].trim());
  if (heredoc) {
    lines.shift();
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (!lines.length || lines[lines.length - 1].trim() !== heredoc[2]) {
      return { ok: false, error: 'unterminated apply_patch heredoc', targets: [], operations: [] };
    }
    lines.pop();
  }

  if (lines[0] && lines[0].trim() === '*** Begin Patch') lines[0] = '*** Begin Patch';
  if (lines.length && lines[lines.length - 1].trim() === '*** End Patch') {
    lines[lines.length - 1] = '*** End Patch';
  }
  if (lines[0] !== '*** Begin Patch' || lines[lines.length - 1] !== '*** End Patch') {
    return { ok: false, error: 'missing exact Begin/End Patch envelope', targets: [], operations: [] };
  }

  const operations = [];
  let current = null;
  let environmentId = null;
  const validPath = (p) => !!p && !p.includes('\0');

  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i];
    const marker = line.trim();

    // Inside an Update section, the patch grammar gives a leading ` `, `+`, or `-`
    // meaning before it gives marker-looking text any structural meaning. In particular,
    // ` *** Update File: literal.txt` is a context line whose value happens to resemble a
    // header. Trimming it first would invent a second target and could attach later hunks to
    // the wrong file. Add bodies similarly own their `+` lines.
    if (current && current.action === 'update' &&
        (line === '' || line[0] === ' ' || line[0] === '+' || line[0] === '-' || line.startsWith('@@'))) {
      current.body.push(line);
      continue;
    }
    if (current && current.action === 'add' && line[0] === '+') {
      current.body.push(line);
      continue;
    }

    const environment = /^\*\*\* Environment ID:\s*(.+)$/.exec(marker);
    if (environment) {
      if (current || environmentId) {
        return { ok: false, error: `misplaced Environment ID marker at line ${i + 1}`, targets: [], operations: [] };
      }
      environmentId = environment[1].trim();
      continue;
    }
    // Match the real apply_patch parser: the structural line itself is trimmed, then one
    // exact separator space is removed with the header prefix. Any additional spaces belong
    // to the filename (`*** Update File:   x` targets a file whose name starts with two
    // spaces). A `\s*` regex plus path.trim() checks a different file from the one Codex edits.
    const headerPrefixes = [
      ['add', '*** Add File: '],
      ['update', '*** Update File: '],
      ['delete', '*** Delete File: '],
    ];
    const header = headerPrefixes.find(([, prefix]) => marker.startsWith(prefix));
    if (header) {
      const file = marker.slice(header[1].length);
      if (!validPath(file)) {
        return { ok: false, error: `invalid file path at line ${i + 1}`, targets: [], operations: [] };
      }
      current = { action: header[0], path: file, moveTo: null, body: [], endOfFile: false };
      operations.push(current);
      if (operations.length > APPLY_PATCH_TARGET_LIMIT) {
        return { ok: false, error: 'too many patch operations', targets: [], operations: [] };
      }
      continue;
    }

    if (marker.startsWith('*** Move to: ')) {
      if (!current || current.action !== 'update' || current.moveTo) {
        return { ok: false, error: `misplaced Move to marker at line ${i + 1}`, targets: [], operations: [] };
      }
      const destination = marker.slice('*** Move to: '.length);
      if (!validPath(destination)) {
        return { ok: false, error: `invalid move destination at line ${i + 1}`, targets: [], operations: [] };
      }
      current.moveTo = destination;
      continue;
    }

    // This is the only other structural marker in the current apply_patch grammar. It is
    // part of an update hunk, not a new operation.
    if (marker === '*** End of File') {
      if (!current || current.action !== 'update') {
        return { ok: false, error: `misplaced End of File marker at line ${i + 1}`, targets: [], operations: [] };
      }
      current.endOfFile = true;
      continue;
    }
    if (marker.startsWith('*** ')) {
      return { ok: false, error: `unknown patch marker at line ${i + 1}`, targets: [], operations: [] };
    }
    if (!current) {
      return { ok: false, error: `content before first file operation at line ${i + 1}`, targets: [], operations: [] };
    }
    current.body.push(line);
  }

  if (!operations.length) return { ok: false, error: 'patch has no file operations', targets: [], operations: [] };

  const targets = [];
  const seen = new Map();
  const add = (p, action, operation) => {
    if (seen.has(p)) {
      // Duplicate operations may be rejected by the patch engine, but if they are ever
      // accepted we must not use only the first one's narrow line range.
      const existing = seen.get(p);
      existing.action = 'multiple';
      existing.operation = null;
      return;
    }
    const target = { path: p, action, operation };
    seen.set(p, target);
    targets.push(target);
  };
  for (const op of operations) {
    add(op.path, op.moveTo ? 'move-source' : op.action, op);
    if (op.moveTo) add(op.moveTo, 'move-destination', op);
  }
  if (targets.length > APPLY_PATCH_TARGET_LIMIT) {
    return { ok: false, error: 'too many patch targets', targets: [], operations: [] };
  }
  return { ok: true, error: null, targets, operations, environmentId };
}

/** Extract every target from a supported edit payload. */
function targetPaths(input) {
  if (isApplyPatch(input)) return parseApplyPatchTargets(input.tool_input && input.tool_input.command);
  const ti = input.tool_input || {};
  const p = ti.file_path || ti.notebook_path || ti.path || null;
  return { ok: true, error: null, targets: p ? [{ path: p, action: 'edit', operation: null }] : [], operations: [] };
}

/** Backwards-compatible singular helper for callers that only support one-file tools. */
function targetPath(input) {
  const parsed = targetPaths(input);
  return parsed.ok && parsed.targets.length ? parsed.targets[0].path : null;
}

/** Resolve a hook target exactly as its tool does, including existing symlink aliases. */
function targetRepoRels(root, input, target) {
  if (!target) return { ok: false, error: 'empty target path', rels: [] };
  // Registry keys normalize backslashes as separators on every platform. Accepting a
  // literal POSIX filename containing one would make two distinct files share a lock key;
  // Windows Codex patches can use the portable forward-slash spelling instead.
  if (isApplyPatch(input) && target.includes('\\')) {
    return { ok: false, error: 'backslash patch paths are ambiguous; use forward slashes', rels: [] };
  }
  // Codex applies free-form patch paths from the session cwd. Resolving from repo root
  // instead checks and claims a different file whenever Codex starts in a subdirectory.
  // A parent segment is valid when it stays inside the checkout (`sub/../A.txt`); normalized
  // lexical and realpath containment below reject only the traversal that actually escapes.
  const base = isApplyPatch(input) && input && input.cwd ? input.cwd : root;
  const absolute = path.isAbsolute(target) ? path.normalize(target) : path.resolve(base, target);
  const lexical = util.toRepoRel(root, absolute);
  if (util.isOutsideRepo(lexical)) {
    return { ok: false, outside: true, error: 'target resolves outside the repository', rels: [] };
  }

  try {
    const realRoot = fs.realpathSync(root);
    let existing = absolute;
    const missing = [];
    let existingStat = null;
    while (true) {
      try {
        existingStat = fs.lstatSync(existing);
        break;
      } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error;
        const parent = path.dirname(existing);
        if (parent === existing) throw error;
        missing.unshift(path.basename(existing));
        existing = parent;
      }
    }
    const realExisting = fs.realpathSync(existing);
    const realTarget = path.resolve(realExisting, ...missing);
    const canonical = util.toRepoRel(realRoot, realTarget);
    if (util.isOutsideRepo(canonical)) {
      return { ok: false, error: 'target follows a symlink outside the repository', rels: [] };
    }
    // apply_patch resolves each path in the filesystem, so an outer checkout can name a
    // file owned by an initialized nested repository/submodule. Coordinating that path in
    // the OUTER registry is no protection at all for agents working inside the nested repo.
    // Fail closed; running Codex with cwd inside that repository selects its own context.
    let ownerProbe = existingStat && existingStat.isDirectory() ? realExisting : path.dirname(realExisting);
    while (ownerProbe !== realRoot) {
      if (fs.existsSync(path.join(ownerProbe, '.git'))) {
        return { ok: false, error: 'target belongs to a nested repository; run the patch from that repository', rels: [] };
      }
      const parent = path.dirname(ownerProbe);
      if (parent === ownerProbe) break;
      ownerProbe = parent;
    }
    // Two in-repo hard-link names share one inode but have unrelated registry keys. Unlike
    // symlinks there is no canonical pathname to claim, so deny instead of checking one name
    // while the patch mutates both.
    const targetStat = !missing.length ? fs.statSync(realExisting) : null;
    if (targetStat && targetStat.isFile() && targetStat.nlink > 1) {
      return { ok: false, error: 'hard-linked patch targets are not safely coordinatable', rels: [] };
    }
    return { ok: true, error: null, rels: [...new Set([lexical, canonical])] };
  } catch (error) {
    return { ok: false, error: `target path cannot be resolved safely: ${error.code || 'unknown error'}`, rels: [] };
  }
}

/** Backwards-compatible singular view. */
function targetRepoRel(root, input, target) {
  const resolved = targetRepoRels(root, input, target);
  return resolved.ok ? resolved.rels[0] : null;
}

/** True only for an explicit Codex apply_patch failure signal. Unknown shapes stay neutral. */
function applyPatchFailed(input) {
  if (!isApplyPatch(input)) return false;
  const response = input.tool_response;
  if (response && typeof response === 'object') {
    const status = String(response.status || '').toLowerCase();
    return response.isError === true || response.success === false || response.ok === false ||
      !!response.error || ['failed', 'error', 'rejected', 'cancelled', 'canceled'].includes(status);
  }
  if (typeof response === 'string') {
    const text = response.trim();
    return /^(?:error\b|failed\b|apply_patch (?:verification )?failed\b|invalid (?:context|patch)\b)/i.test(text) ||
      /\b(?:apply_patch is unavailable|environment (?:selection )?(?:is )?unavailable|permission denied|user (?:rejected|cancelled|canceled)|operation (?:was )?(?:rejected|cancelled|canceled)|patch (?:was )?rejected|no changes (?:were )?applied)\b/i.test(text);
  }
  return false;
}

/** Emit a PreToolUse decision and exit. decision: 'allow' | 'deny' | 'ask'. */
function decide(decision, reason, input) {
  // Codex PreToolUse currently supports allow/deny, but not ask. Returning ask is treated as
  // a hook failure and the tool continues, which is the opposite of the user's ask policy.
  // Fail closed for this one unsupported decision and tell the agent how to proceed.
  if (decision === 'ask' && isApplyPatch(input)) {
    decision = 'deny';
    reason += ' Codex cannot surface an ask decision from PreToolUse, and this hook has no one-shot approval token. ' +
      'Tell the user the edit was deferred; retry only after they explicitly choose a different policy in GitConnector Settings.';
  }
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

/** Emit a non-blocking PreToolUse warning using the runtime's supported output shape. */
function allowNotice(reason, input) {
  if (!isApplyPatch(input)) return decide('allow', reason, input);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: reason,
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
  isApplyPatch,
  parseApplyPatchTargets,
  targetPaths,
  targetPath,
  targetRepoRels,
  targetRepoRel,
  applyPatchFailed,
  decide,
  allowNotice,
  passThrough,
  emitContext,
  util,
  locks,
  queue,
  deferred,
};
