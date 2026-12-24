'use strict';

/**
 * Low-level helpers shared by the whole plugin.
 * No external dependencies - only Node built-ins and the `git` CLI.
 */

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');
const scopedGitAuth = require('./scoped-git-auth');

/**
 * Run git with the given args. Returns {code, stdout, stderr, ok}.
 * Never throws (unless `mustSucceed` is set). stdout/stderr are trimmed strings.
 */
/**
 * Environment every git invocation gets, whatever else the caller asks for.
 *
 * When the stored credential for a remote expires, a git command that touches the network
 * blocks waiting for one. Nothing is there to answer: the app runs git headless, and the
 * credential helper's own prompt has nobody to talk to either. The command never returns,
 * and the poll starts another one eight seconds later.
 *
 * Measured on this machine after a gitlab.com credential lapsed: 535 stuck git processes
 * and 205 orphaned credential helpers, accumulated over about two hours, enough to make
 * the whole machine crawl. With these two variables the same command fails in a second.
 *
 * GIT_TERMINAL_PROMPT alone is not enough - it governs git's own prompt, while Git
 * Credential Manager is a helper with a UI of its own. Neither stops a STORED credential
 * from being used; they only forbid asking a human for a new one.
 */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/**
 * Git for Windows runs `maintenance run --auto` in the FOREGROUND after fetch/commit
 * (it cannot detach). A bounded coordination fetch that is killed mid-repack leaves
 * objects/maintenance.lock behind and silently disables maintenance for good. The user's
 * own Git commands and the desktop's background maintenance keep running it normally.
 */
function withoutForegroundMaintenance(env) {
  const raw = env.GIT_CONFIG_COUNT;
  const count = raw == null || raw === '' ? 0 : Number(raw);
  if (!Number.isSafeInteger(count) || count < 0 || (raw != null && raw !== '' && String(count) !== String(raw))) return env;
  for (let i = 0; i < count; i++) {
    if (String(env['GIT_CONFIG_KEY_' + i] || '').toLowerCase() === 'maintenance.auto') return env;
  }
  env['GIT_CONFIG_KEY_' + count] = 'maintenance.auto';
  env['GIT_CONFIG_VALUE_' + count] = 'false';
  env.GIT_CONFIG_COUNT = String(count + 1);
  return env;
}

function gitEnvironment(overrides) {
  const env = withoutForegroundMaintenance({ ...process.env, ...NO_PROMPT, ...(overrides || {}) });
  // Release publication secrets are unrelated to repository authentication. Never
  // hand them to Git hooks/helpers when a CLI or worker inherited the build shell.
  for (const key of Object.keys(env)) {
    if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
    if (/^GIT_CURL_VERBOSE$/i.test(key)) delete env[key];
    if (/^GIT_ALLOW_PROTOCOL$/i.test(key)) {
      env[key] = String(env[key]).split(':').filter((item) => item.toLowerCase() !== 'ext').join(':');
    }
  }
  return env;
}

/**
 * Synchronous git is used by the coordination worker because its registry model is
 * intentionally synchronous.  A process without a deadline can therefore pin that
 * worker forever (and, before the worker split, the whole application with it).
 *
 * Normal CLI calls keep their historical behaviour.  The desktop read worker opts into
 * this guard with configureGitExecution(), then gives every request one shared deadline
 * with withGitDeadline().  The per-process ceiling catches one wedged git.exe; the shared
 * deadline also catches a sequence of individually-slow commands before LockService's
 * outer 30-second watchdog has to kill the worker.
 */
const gitExecution = {
  command: 'git',
  defaultTimeoutMs: 0,
  treeReadRetryTimeoutMs: 0,
  throwOnTimeout: false,
  deadlineAt: 0,
};

function configureGitExecution(options = {}) {
  const previous = { ...gitExecution };
  if (Object.prototype.hasOwnProperty.call(options, 'command')) {
    if (typeof options.command !== 'string' || !path.isAbsolute(options.command)) {
      throw new Error('Git executable must be an absolute validated path.');
    }
    gitExecution.command = options.command;
  }
  if (Object.prototype.hasOwnProperty.call(options, 'defaultTimeoutMs')) {
    const n = Number(options.defaultTimeoutMs);
    gitExecution.defaultTimeoutMs = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  if (Object.prototype.hasOwnProperty.call(options, 'throwOnTimeout')) {
    gitExecution.throwOnTimeout = options.throwOnTimeout === true;
  }
  if (Object.prototype.hasOwnProperty.call(options, 'treeReadRetryTimeoutMs')) {
    const n = Number(options.treeReadRetryTimeoutMs);
    gitExecution.treeReadRetryTimeoutMs = Number.isFinite(n) && n > 0 ? Math.min(10000, Math.floor(n)) : 0;
  }
  return () => Object.assign(gitExecution, previous);
}

function withGitDeadline(timeoutMs, fn) {
  const previous = gitExecution.deadlineAt;
  const n = Number(timeoutMs);
  const requested = Number.isFinite(n) && n > 0 ? Date.now() + Math.floor(n) : 0;
  gitExecution.deadlineAt = previous && requested ? Math.min(previous, requested) : (previous || requested);
  try {
    return fn();
  } finally {
    gitExecution.deadlineAt = previous;
  }
}

// Non-Git recovery helpers must share the caller's original command deadline too.
function remainingGitTimeMs() {
  return gitExecution.deadlineAt ? Math.max(0, gitExecution.deadlineAt - Date.now()) : Infinity;
}

function processTimeout(args, requested) {
  const explicit = Number(requested);
  let timeoutMs = Number.isFinite(explicit) && explicit > 0
    ? Math.floor(explicit)
    : gitExecution.defaultTimeoutMs;
  if (gitExecution.deadlineAt) {
    const remaining = Math.floor(gitExecution.deadlineAt - Date.now());
    if (remaining <= 0) {
      const err = new Error(`git ${args.join(' ')} was not started: coordination read deadline expired`);
      err.code = 'GIT_DEADLINE_EXPIRED';
      throw err;
    }
    timeoutMs = timeoutMs > 0 ? Math.min(timeoutMs, remaining) : remaining;
  }
  return timeoutMs > 0 ? Math.max(1, timeoutMs) : 0;
}

function throwTimedOut(args, out, timeoutMs) {
  if (!out.timedOut || !gitExecution.throwOnTimeout) return;
  const err = new Error(`git ${args.join(' ')} timed out after ${timeoutMs} ms`);
  err.code = 'GIT_PROCESS_TIMEOUT';
  err.command = /^[a-z][a-z-]{0,31}$/.test(args[0]) ? args[0] : 'Git';
  err.timeoutMs = timeoutMs;
  err.gitResult = out;
  throw err;
}

/**
 * Only the read worker opts in. Retry one immutable tree read, never a ref lookup,
 * network command or write (even when a caller supplies a generous explicit timeout).
 * Reuse the exact object id/options, discard the timed-out process's partial stdout,
 * and charge both attempts to the original request deadline. No sleep/timer or cache
 * of an incomplete tree: persistent failures must still fail closed.
 */
function spawnGit(args, options, timeoutMs) {
  const scoped = scopedGitAuth.prepare(args, options, remote => {
    const resolve = push => {
      const argv = ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', remote];
      const result = spawnSync(gitExecution.command, ['-c', 'protocol.ext.allow=never', ...argv], {
        ...options, input: undefined, encoding: 'utf8', maxBuffer: 8192, timeout: processTimeout(argv, 5000),
      });
      const rows = result.status === 0 && !result.error ? String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean) : [];
      return rows.length === 1 ? rows[0] : null;
    };
    return { fetch: resolve(false), push: resolve(true) };
  });
  // Target verification also spends the enclosing worker's budget. Never give
  // the authenticated process the time already consumed by those local reads.
  if (scoped.redact) timeoutMs = processTimeout(args, timeoutMs);
  let result = spawnSync(gitExecution.command, ['-c', 'protocol.ext.allow=never', ...scoped.args], {
    ...scoped.options, timeout: timeoutMs > 0 ? timeoutMs : undefined,
  });
  if (scoped.redact) {
    result.stdout = scoped.redact(result.stdout);
    result.stderr = scoped.redact(result.stderr);
    if (result.error && typeof result.error.message === 'string') result.error.message = scoped.redact(result.error.message);
  }
  const immutableTree = args.length === 4 && args[0] === 'ls-tree' && args[1] === '-r' &&
    args[2] === '-z' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(args[3]);
  if (result.error?.code === 'ETIMEDOUT' && immutableTree && gitExecution.treeReadRetryTimeoutMs > 0) {
    timeoutMs = processTimeout(args, gitExecution.treeReadRetryTimeoutMs);
    result = spawnSync(gitExecution.command, ['-c', 'protocol.ext.allow=never', ...args], { ...options, timeout: timeoutMs });
  }
  return { result, timeoutMs };
}

function networkPaused(args) {
  // Only engine networking is paused. Desktop/manual Fetch and Push use their own
  // async runner and remain available to renew credentials or publish a commit.
  let i = 0;
  while (i < args.length && String(args[i]).startsWith('-')) {
    if (['-c', '-C', '--git-dir', '--work-tree'].includes(args[i])) i += 2;
    else i++;
  }
  return ['fetch', 'push', 'pull', 'ls-remote', 'clone'].includes(args[i]) && require('./coordination-mode').isOffline();
}

function runGit(args, opts = {}) {
  if (networkPaused(args)) {
    const out = { code: -1, ok: false, stdout: '', stderr: 'Team coordination is paused in Offline mode.', errorCode: 'COORDINATION_OFFLINE' };
    if (opts.mustSucceed) { const error = new Error(out.stderr); error.gitResult = out; throw error; }
    return out;
  }
  const {
    cwd = process.cwd(),
    input = undefined,
    env = undefined,
    timeoutMs = 0,
    mustSucceed = false,
    maxBuffer = 64 * 1024 * 1024,
  } = opts;

  let processTimeoutMs = processTimeout(args, timeoutMs);
  const spawned = spawnGit(args, {
    cwd,
    input,
    env: gitEnvironment(env),
    encoding: 'utf8',
    maxBuffer: Number.isSafeInteger(maxBuffer) && maxBuffer > 0
      ? Math.min(maxBuffer, 64 * 1024 * 1024) : 64 * 1024 * 1024,
    timeout: processTimeoutMs > 0 ? processTimeoutMs : undefined,
    windowsHide: true,
  }, processTimeoutMs);
  const res = spawned.result;
  processTimeoutMs = spawned.timeoutMs;

  const out = {
    code: res.error || res.status == null ? -1 : res.status,
    stdout: (res.stdout || '').replace(/\s+$/, ''),
    stderr: (res.stderr || '').replace(/\s+$/, ''),
    ok: res.status === 0 && !res.error,
    timedOut: !!res.error && res.error.code === 'ETIMEDOUT',
    error: res.error || null,
    launchDiagnostic: require('./git-launch').diagnoseSync(res.error, cwd, gitExecution.command),
  };

  throwTimedOut(args, out, processTimeoutMs);

  if (mustSucceed && !out.ok) {
    const err = new Error(
      `git ${args.join(' ')} failed (code ${out.code}): ${out.stderr || out.stdout}`
    );
    err.gitResult = out;
    throw err;
  }
  return out;
}

/**
 * Like runGit but returns raw Buffers. Needed for `cat-file --batch`, whose framing
 * is byte-counted: decoding to a string first would misalign the offsets as soon as
 * a record contains a non-ASCII character (e.g. a Cyrillic path).
 */
function runGitBuffer(args, opts = {}) {
  if (networkPaused(args)) return { code: -1, ok: false, stdout: Buffer.alloc(0), stderr: Buffer.from('Team coordination is paused in Offline mode.'), errorCode: 'COORDINATION_OFFLINE' };
  const { cwd = process.cwd(), input = undefined, env = undefined, timeoutMs = 0,
    maxBuffer = 64 * 1024 * 1024 } = opts;
  let processTimeoutMs = processTimeout(args, timeoutMs);
  const spawned = spawnGit(args, {
    cwd,
    input,
    env: gitEnvironment(env),
    maxBuffer: Number.isSafeInteger(maxBuffer) && maxBuffer > 0
      ? Math.min(maxBuffer, 64 * 1024 * 1024) : 64 * 1024 * 1024,
    timeout: processTimeoutMs > 0 ? processTimeoutMs : undefined,
    windowsHide: true,
  }, processTimeoutMs);
  const res = spawned.result;
  processTimeoutMs = spawned.timeoutMs;
  const out = {
    ok: res.status === 0 && !res.error,
    stdout: res.stdout || Buffer.alloc(0),
    timedOut: !!res.error && res.error.code === 'ETIMEDOUT',
    error: res.error || null,
  };
  throwTimedOut(args, out, processTimeoutMs);
  return out;
}

/** Convenience: return trimmed stdout of a git command, or null on failure. */
function gitOut(args, opts = {}) {
  const r = runGit(args, opts);
  return r.ok ? r.stdout : null;
}

const remoteUrls = new Map(); // root + remote -> { url, stamp, at }
/**
 * The address of a remote, or null. Every poll asks for it several times and it changes about
 * once in a project's life, so a known address is reused while .git/config stays the same file.
 * An absent remote is never remembered; an unusual .git layout always asks Git.
 */
function remoteUrl(root, remote = 'origin') {
  const key = root + '\0' + remote, known = remoteUrls.get(key);
  let stamp = null;
  try {
    const stat = fs.statSync(path.join(root, '.git', 'config'));
    stamp = stat.mtimeMs + ' ' + stat.size + ' ' + stat.ino;
  } catch { /* a linked worktree or a submodule keeps its config elsewhere */ }
  // The minute covers settings that live outside this file (an include, the user's own config).
  if (known && stamp && known.stamp === stamp && Date.now() - known.at < 60000 && Date.now() >= known.at) return known.url;
  const url = gitOut(['remote', 'get-url', remote], { cwd: root });
  if (url && stamp) {
    if (remoteUrls.size >= 64) remoteUrls.delete(remoteUrls.keys().next().value);
    remoteUrls.set(key, { url, stamp, at: Date.now() });
  } else remoteUrls.delete(key);
  return url;
}

/**
 * The object id in one loose ref file, or null when only Git may answer: a missing, packed,
 * symbolic, reftable or damaged ref. Always reads the live file; starting a Git process for
 * these 40 characters was a third of all the time coordination took on Windows.
 */
function loosePointer(file) {
  let fd;
  try {
    if (!file || !fs.lstatSync(file).isFile()) return null;
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < 40 || stat.size > 66) return null;
    const buffer = Buffer.alloc(67);
    const raw = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
    return /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n)?$/.test(raw) ? raw.trim() : null;
  } catch { return null; } // missing or changing: let Git resolve it
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

/** Resolve the top-level directory of the repo containing `cwd`, or null. */
function repoRoot(cwd) {
  const top = gitOut(['rev-parse', '--show-toplevel'], { cwd });
  if (!top) return null;
  return path.normalize(top);
}

/** ISO timestamp for "now". */
function nowIso() {
  return new Date().toISOString();
}

/** Short random hex id (collision-resistant identity per clone/install). */
function randomId(bytes = 5) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * True if a repo-relative path actually points outside the repo. On Windows,
 * path.relative across drives returns an absolute path (e.g. "D:/other") rather
 * than a "../" path, so check for absolute/drive-prefixed forms too.
 */
function isOutsideRepo(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return true;
  // path.relative() emits backslashes on Windows. Check the same portable form
  // everywhere, including when this helper receives an untrusted journal path.
  const portable = rel.replace(/\\/g, '/');
  const normalized = path.posix.normalize(portable);
  return normalized === '..' || normalized.startsWith('../') ||
    path.posix.isAbsolute(portable) || /^[A-Za-z]:/.test(portable);
}

/** Deterministic, filesystem-safe key for a repo-relative path. */
function pathKey(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  return crypto.createHash('sha1').update(norm, 'utf8').digest('hex');
}

/** Normalize any path to a forward-slash repo-relative path. */
function toRepoRel(root, p) {
  if (!p) return null;
  let abs = p;
  if (!path.isAbsolute(p)) abs = path.resolve(root, p);
  let rel = path.relative(root, abs);
  rel = rel.split(path.sep).join('/');
  return rel;
}

/**
 * Stat-keyed memo of working-tree blob hashes.
 *
 * Every coordination pass asks "did this claimed file move?" for every held claim, and
 * answering it with hash-object READS THE WHOLE FILE. In a Unity project the claims are
 * textures, audio, scenes and models: a pass every few seconds re-read hundreds of
 * megabytes that had not changed, which on a spinning disk kept it busy permanently
 * while the app sat idle. Git answers the same question for its index from stat data,
 * and so does this: size, mtime, ctime and file id unchanged means the bytes are too.
 *
 * Racy entries are never trusted: a file modified within the timestamp-safety window of
 * its hashing could change again without moving mtime, so it is re-hashed next time,
 * exactly like Git's racy-clean rule. The repository's root .gitattributes is part of
 * the key because clean filters (LFS) decide which bytes are hashed.
 */
const HASH_CACHE_LIMIT = 50000;
const HASH_RACY_MS = 3000n;
const hashCache = new Map();
function hashStatKey(abs) {
  let st;
  try { st = fs.statSync(abs, { bigint: true }); } catch { return null; }
  if (!st.isFile()) return null;
  return { st, key: `${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}:${st.dev}` };
}
function attributesKey(root) {
  try { const st = fs.statSync(path.join(root, '.gitattributes'), { bigint: true }); return `${st.size}:${st.mtimeNs}`; }
  catch { return '-'; }
}
function cachedHash(abs, statKey, attrs) {
  const hit = hashCache.get(abs);
  return hit && hit.key === statKey && hit.attrs === attrs ? hit.hash : null;
}
function rememberHash(abs, stat, attrs, hash) {
  if (!stat || !hash) return;
  const nowNs = BigInt(Date.now()) * 1000000n;
  const newest = stat.st.mtimeNs > stat.st.ctimeNs ? stat.st.mtimeNs : stat.st.ctimeNs;
  if (nowNs - newest < HASH_RACY_MS * 1000000n) { hashCache.delete(abs); return; }
  hashCache.delete(abs);
  hashCache.set(abs, { key: stat.key, attrs, hash });
  while (hashCache.size > HASH_CACHE_LIMIT) hashCache.delete(hashCache.keys().next().value);
}

/** git hash-object for a working-tree file; null if the file is missing. */
function workingBlobHash(root, relPath) {
  const abs = path.resolve(root, relPath);
  if (!fs.existsSync(abs)) return null;
  const stat = hashStatKey(abs), attrs = attributesKey(root);
  const hit = stat && cachedHash(abs, stat.key, attrs);
  if (hit) return hit;
  const hash = gitOut(['hash-object', abs], { cwd: root });
  rememberHash(abs, stat, attrs, hash);
  return hash;
}

/**
 * Working-tree blob hashes for MANY paths in one git invocation.
 *
 * One spawn per file is what made a gc pass over 130 held claims cost seconds before it
 * had decided anything: the fast-path itself needed a hash per record just to ask "did
 * this file move". hash-object reads paths from stdin one per line, so the whole set
 * costs a single process. Missing files map to null, same as the singular form.
 *
 * THE FAILURE THAT MATTERS: `hash-object --stdin-paths` does not skip a path it cannot
 * read - it prints `fatal: Unable to hash X` and exits 128, abandoning every path after
 * it. Treating that as "the batch produced nothing" mapped EVERY file to null, and null
 * means "not on disk" to the callers, so a whole change set reads as reverted and its
 * claims are released while the work exists only on that machine. One directory in the
 * list is enough: `git status -uall` reports an embedded repo or a dirty submodule as a
 * single directory entry, and Windows hands out the same error for a file another
 * process (Unity, Rider) holds open.
 *
 * So: only regular files are offered to git, and a failure is resumed rather than
 * discarded. git emits the hashes it managed before dying, so the path it stopped on is
 * the one after those - that one is null, and the rest continue in the next call. The
 * happy path is still a single process; a poisoned one degrades toward one process per
 * bad path and NEVER lets a bad path speak for a good one.
 */
function workingBlobHashBatch(root, relPaths) {
  const map = new Map();
  let pending = [];
  const stats = new Map();
  const attrs = attributesKey(root);
  for (const rel of relPaths) {
    const abs = path.resolve(root, rel);
    // Follows symlinks, like hash-object itself; absent or unreadable is null either way.
    const stat = hashStatKey(abs);
    if (!stat) { map.set(rel, null); continue; }
    const hit = cachedHash(abs, stat.key, attrs);
    if (hit) { map.set(rel, hit); continue; }
    stats.set(rel, { abs, stat });
    pending.push(rel);
  }
  while (pending.length) {
    const r = runGit(['hash-object', '--stdin-paths'], { cwd: root, input: pending.join('\n') + '\n' });
    const lines = (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const done = Math.min(lines.length, pending.length);
    for (let i = 0; i < done; i++) {
      map.set(pending[i], lines[i]);
      const seen = stats.get(pending[i]);
      if (seen && /^[0-9a-f]{40,64}$/.test(lines[i])) rememberHash(seen.abs, seen.stat, attrs, lines[i]);
    }
    if (r.ok && done === pending.length) break;
    // git stopped here. Record the offender as unhashable and resume after it.
    if (done < pending.length) map.set(pending[done], null);
    pending = pending.slice(done + 1);
  }
  return map;
}

/** Blob sha of `relPath` at a given revision (e.g. HEAD or origin/main); null if absent. */
function blobAtRev(root, rev, relPath) {
  return gitOut(['rev-parse', `${rev}:${relPath}`], { cwd: root });
}

/** True if `ref` is an ancestor of `of` - i.e. its history is already contained there. */
function isAncestor(root, ref, of) {
  return runGit(['merge-base', '--is-ancestor', ref, of], { cwd: root }).ok;
}

/** True if the given ref (branch/remote-tracking) exists. */
function refExists(root, ref) {
  return runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: root }).ok;
}

/** Current branch name (or 'DETACHED'). */
function currentBranch(root) {
  const b = gitOut(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
  return b && b !== 'HEAD' ? b : 'DETACHED';
}

/** Short machine/user identity used as a fallback owner id. */
function machineId() {
  return os.hostname().split('.')[0];
}

/** Read a JSON file, returning `fallback` on any error. */
function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write a JSON file atomically (best effort), creating parent dirs. */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Unique per write: worker threads share one pid, and two saves sharing a temporary
  // file could rename a half-written one into place.
  const tmp = `${file}.tmp-${process.pid}-${require('crypto').randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
}

/** True once `throttleSec` seconds have passed since the timestamp stored in `stampFile`. */
function throttleExpired(stampFile, throttleSec) {
  try {
    const stat = fs.statSync(stampFile);
    return (Date.now() - stat.mtimeMs) / 1000 >= throttleSec;
  } catch {
    return true; // never stamped -> expired
  }
}

function touchStamp(stampFile) {
  try {
    fs.mkdirSync(path.dirname(stampFile), { recursive: true });
    fs.writeFileSync(stampFile, nowIso(), 'utf8');
  } catch {
    /* ignore */
  }
}

module.exports = {
  NO_PROMPT,
  gitEnvironment,
  configureGitExecution,
  withGitDeadline,
  remainingGitTimeMs,
  withScopedGitAuthentication: scopedGitAuth.withAuthentication,
  runGit,
  remoteUrl,
  runGitBuffer,
  gitOut,
  loosePointer,
  repoRoot,
  nowIso,
  randomId,
  isOutsideRepo,
  pathKey,
  toRepoRel,
  workingBlobHash,
  workingBlobHashBatch,
  blobAtRev,
  refExists,
  isAncestor,
  currentBranch,
  machineId,
  readJson,
  writeJson,
  throttleExpired,
  touchStamp,
};
