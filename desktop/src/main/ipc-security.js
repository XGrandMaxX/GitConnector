'use strict';

/**
 * Trust boundary shared by Electron IPC handlers and filesystem-facing services.
 *
 * Renderer values are never filesystem capabilities. A path becomes usable only after it
 * is tied to a repository the user has saved in GitConnector, proven to stay below that
 * repository, and walked without following a symlink/junction.
 */

const fs = require('fs');
const path = require('path');

const APP_FILE_READ_MAX_BYTES = 24 * 1024 * 1024;

function pathKey(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realpath(value) {
  const fn = fs.realpathSync.native || fs.realpathSync;
  return fn(value);
}

function isInside(root, target, { allowRoot = false } = {}) {
  const relative = path.relative(root, target);
  if (!relative) return allowRoot;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function repoEntries(repoManager) {
  if (repoManager && Array.isArray(repoManager.repos)) return repoManager.repos;
  if (repoManager && typeof repoManager.list === 'function') {
    const rows = repoManager.list();
    return Array.isArray(rows) ? rows : [];
  }
  return [];
}

/** Resolve a renderer-supplied repository only when it is one saved in RepoManager. */
function registeredRepo(repoManager, value) {
  if (!value || typeof value !== 'string') return null;
  let wanted;
  try { wanted = pathKey(value); } catch { return null; }
  for (const entry of repoEntries(repoManager)) {
    if (!entry || typeof entry.path !== 'string') continue;
    try {
      if (pathKey(entry.path) === wanted) return path.resolve(entry.path);
      // A restored tab may use the symlink spelling while another path was persisted.
      if (fs.existsSync(entry.path) && fs.existsSync(value) &&
          pathKey(realpath(entry.path)) === pathKey(realpath(value))) {
        return path.resolve(entry.path);
      }
    } catch { /* malformed or temporarily unavailable entry */ }
  }
  return null;
}

function invalidPath(message, code = 'INVALID_PATH') {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * A portable repository-relative path. Reject pathspec magic as well as traversal: these
 * values are frequently passed to both fs and `git -- <pathspec>`.
 */
function normalizeRepoRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) {
    throw invalidPath('invalid repository path');
  }
  if (path.isAbsolute(value) || path.win32.isAbsolute(value) || /^\\\\/.test(value)) {
    throw invalidPath('absolute paths are not allowed');
  }
  const segments = value.split(/[\\/]+/);
  if (segments.some((part) => !part || part === '.' || part === '..')) {
    throw invalidPath('path traversal is not allowed');
  }
  if (segments[0].toLowerCase() === '.git') {
    throw invalidPath('Git administrative files are not working-tree files', 'REPOSITORY_INTERNAL');
  }
  if (segments[0].startsWith(':')) throw invalidPath('git pathspec magic is not allowed');
  return segments.join('/');
}

/**
 * Resolve a relative path below `repo` without following a symlink or junction at any
 * existing component. The canonical repository root itself is the only trusted anchor.
 */
function resolveRepoRelative(repo, relative, {
  allowRoot = false,
  mustExist = false,
  regularFile = false,
} = {}) {
  const rel = normalizeRepoRelative(relative);
  let root;
  try { root = realpath(path.resolve(repo)); }
  catch { throw invalidPath('repository is unavailable', 'UNKNOWN_REPOSITORY'); }
  const parts = rel.split('/');
  const target = path.resolve(root, ...parts);
  if (!isInside(root, target, { allowRoot })) throw invalidPath('outside the repository');

  let cursor = root;
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    let st;
    try { st = fs.lstatSync(cursor); }
    catch (error) {
      if (error && error.code === 'ENOENT') {
        if (mustExist) throw invalidPath('file does not exist', 'NOT_FOUND');
        break;
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      throw invalidPath('symbolic links and junctions are not allowed', 'SYMLINK');
    }
    // realpath catches platform-specific reparse points that lstat may not classify.
    const canonical = realpath(cursor);
    if (!isInside(root, canonical, { allowRoot: canonical === root })) {
      throw invalidPath('path leaves the repository through a link', 'SYMLINK');
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw invalidPath('path component is not a directory', 'INVALID_PATH');
    }
    if (i === parts.length - 1 && regularFile && !st.isFile()) {
      throw invalidPath('path is not a regular file', 'NOT_FILE');
    }
  }
  return target;
}

/**
 * Resolve an absolute renderer path against the saved repository that contains it.
 * Used only for OS reveal/preview APIs whose existing renderer contract is absolute.
 */
function resolveRegisteredTarget(repoManager, value, options = {}) {
  if (typeof value !== 'string' || !value || value.includes('\0') ||
      (!path.isAbsolute(value) && !path.win32.isAbsolute(value))) {
    throw invalidPath('an absolute path inside a saved repository is required');
  }
  const requested = path.resolve(value);
  for (const entry of repoEntries(repoManager)) {
    if (!entry || typeof entry.path !== 'string') continue;
    const lexicalRoot = path.resolve(entry.path);
    if (!isInside(lexicalRoot, requested, { allowRoot: options.allowRoot === true })) continue;
    const rel = path.relative(lexicalRoot, requested).split(path.sep).join('/');
    if (!rel && options.allowRoot === true) {
      // resolveRepoRelative intentionally does not represent the root as an empty relative
      // path. Validate the root itself without following a renderer-selected descendant.
      const root = realpath(lexicalRoot);
      const st = fs.lstatSync(root);
      if (!st.isDirectory()) throw invalidPath('repository is not a directory', 'NOT_DIRECTORY');
      return { repo: lexicalRoot, path: root, relative: '' };
    }
    try {
      return {
        repo: lexicalRoot,
        path: resolveRepoRelative(lexicalRoot, rel, options),
        relative: normalizeRepoRelative(rel),
      };
    } catch (error) {
      // It matched this saved root: do not try a broader parent repository and accidentally
      // turn a rejected symlink/traversal into an accepted path.
      throw error;
    }
  }
  throw invalidPath('path is not inside a saved repository', 'UNKNOWN_REPOSITORY');
}

/** Read one regular working-tree file through the same registered-repository boundary. */
function readRegisteredFile(repoManager, value, {
  max = APP_FILE_READ_MAX_BYTES,
  statOnly = false,
} = {}) {
  const safe = resolveRegisteredTarget(repoManager, value, {
    allowRoot: false,
    mustExist: true,
    regularFile: true,
  });
  const requestedMax = Number(max);
  const limit = Number.isFinite(requestedMax)
    ? Math.max(0, Math.min(APP_FILE_READ_MAX_BYTES, Math.floor(requestedMax)))
    : APP_FILE_READ_MAX_BYTES;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(safe.path, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw invalidPath('path is not a regular file', 'NOT_FILE');
    const base = { ok: true, size: st.size, mtimeMs: st.mtimeMs };
    if (statOnly) return base;
    if (st.size > limit) return { ok: false, tooBig: true, size: st.size };
    return { ...base, base64: fs.readFileSync(fd).toString('base64') };
  } finally {
    fs.closeSync(fd);
  }
}

/** Only the main frame of the current local app window may call privileged IPC. */
function trustedRendererEvent(event, getWindow, expectedUrl) {
  try {
    const window = typeof getWindow === 'function' ? getWindow() : getWindow;
    if (!window || window.isDestroyed() || !event || event.sender !== window.webContents) return false;
    const frame = event.senderFrame;
    const mainFrame = window.webContents.mainFrame;
    if (!frame || !mainFrame) return false;
    const sameFrame = frame === mainFrame || (
      Number.isInteger(frame.processId) && Number.isInteger(frame.routingId) &&
      frame.processId === mainFrame.processId && frame.routingId === mainFrame.routingId
    );
    if (!sameFrame) return false;
    const actual = String(frame.url || event.sender.getURL() || '');
    return actual === String(expectedUrl || '');
  } catch {
    return false;
  }
}

const SAFE_USER_GIT_COMMANDS = new Set([
  'add', 'apply', 'blame', 'branch', 'cat-file', 'checkout', 'cherry-pick',
  'clean', 'commit', 'describe', 'diff', 'fetch', 'for-each-ref', 'grep', 'log',
  'merge', 'mv', 'name-rev', 'pull', 'push', 'rebase', 'reflog', 'remote', 'reset',
  'restore', 'revert', 'rev-list', 'rev-parse', 'rm', 'shortlog', 'show', 'stash',
  'status', 'switch', 'tag', 'ls-files', 'ls-tree',
]);
const DANGEROUS_GIT_GLOBAL = /^(?:-c|--config-env(?:=|$)|--exec-path(?:=|$)|-C|--git-dir(?:=|$)|--work-tree(?:=|$)|--namespace(?:=|$)|--bare$|--help$|--(?:man|html|info)-path$)/;
const DANGEROUS_GIT_ARGUMENT = /^(?:--(?:upload-pack|receive-pack|exec|ext-diff|textconv|output|open-files-in-pager|pathspec-from-file)(?:=|$)|--unsafe-paths$|--no-index$|--edit-description$)/;

function validateUserGitArgv(argv) {
  if (!Array.isArray(argv) || !argv.length || argv.length > 256) {
    return { ok: false, error: 'a bounded git command is required' };
  }
  const args = argv.map((item) => String(item));
  if (args.some((item) => !item || item.includes('\0') || item.length > 8192)) {
    return { ok: false, error: 'invalid git argument' };
  }
  let command = '';
  for (const arg of args) {
    if (!command && arg.startsWith('-')) {
      if (DANGEROUS_GIT_GLOBAL.test(arg)) {
        return { ok: false, error: `git global option is not allowed: ${arg}` };
      }
      continue;
    }
    if (!command) command = arg.toLowerCase();
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(arg);
    if (DANGEROUS_GIT_ARGUMENT.test(arg) || /^[a-z][a-z0-9+.-]*::/i.test(arg) ||
        (scheme && !['http', 'https', 'ssh', 'git'].includes(scheme[1].toLowerCase())) ||
        /^file:/i.test(arg) || path.isAbsolute(arg) || path.win32.isAbsolute(arg) ||
        /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(arg)) {
      return { ok: false, error: `git argument is not allowed: ${arg}` };
    }
  }
  if (!SAFE_USER_GIT_COMMANDS.has(command)) {
    return { ok: false, error: `git command is not allowed: ${command || '(missing)'}` };
  }
  return { ok: true, command, argv: args };
}

module.exports = {
  APP_FILE_READ_MAX_BYTES,
  isInside,
  normalizeRepoRelative,
  readRegisteredFile,
  registeredRepo,
  resolveRepoRelative,
  resolveRegisteredTarget,
  trustedRendererEvent,
  validateUserGitArgv,
};
