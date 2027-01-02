'use strict';

/**
 * GitService - ASYNC wrapper over the `git` CLI for the desktop client.
 * Everything is async (execFile) so the Electron main process never blocks and
 * the UI stays responsive even on large repositories / slow operations.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { TextDecoder } = require('util');
const { execFile, spawn } = require('child_process');
const { gitCommand } = require('./git-runtime');
const { normalizeRepoRelative, resolveRepoRelative } = require('./ipc-security');

const fsp = fs.promises;
const operationDeadline = require('./operation-deadline');
const {stepOf} = require('./operation-observer');
const PIPE_DRAIN_MS = 1500;
const {processFailure, createModelReader} = require('./git-model-read');
const bulkWritePolicy = require('./git-bulk-write').createBulkWritePolicy({
  readMethod: repo => runGit(repo, ['config', '--get', 'core.fsyncMethod'], {readOnly: true, timeoutMs: 1500}),
});
const bulkStage = require('./git-bulk-stage').createBulkStage({runGit, writeBarrier: withRepoWriteBarrier});
const packStage = require('./git-pack-stage').createPackStage({runGit});
// Only the desktop app owns a long-lived background lifecycle (and stops it on quit).
const repoMaintenance = require('./repo-maintenance').createRepoMaintenance({
  runGit,
  enabled: !!process.versions.electron && process.env.GITCONNECTOR_BACKGROUND_MAINTENANCE !== '0',
  processProbe: lockMtimeMs => activeGitProcess({}, lockMtimeMs),
  isBusy: repo => repoWriteActive(repo),
  userIdleMs: () => require('electron').powerMonitor.getSystemIdleTime() * 1000,
  keyOf: repo => repoReadKey(repo),
  outside: work => operationDeadline.outside(work),
});
const pushPlan = require('./git-push-plan').createPushPlan({runGit});
const conflictChecks = require('./conflict-markers').createConflictChecks({runGit});

/**
 * Git for Windows cannot detach `git maintenance run --auto` (daemonize is unsupported),
 * so a commit/fetch/pull silently waits for a repack/prune of the whole object store.
 * When the app's deadline kills that tree, objects/maintenance.lock stays behind and
 * every later automatic maintenance is skipped forever while loose objects pile up.
 * App-launched Git therefore never starts it in the foreground; repo-maintenance runs
 * the same native `maintenance run --auto` in the background instead.
 */
function withoutForegroundMaintenance(env) {
  const raw = env.GIT_CONFIG_COUNT;
  const count = raw == null || raw === '' ? 0 : Number(raw);
  // A malformed count makes Git itself refuse to start; never reinterpret it.
  if (!Number.isSafeInteger(count) || count < 0 || (raw != null && raw !== '' && String(count) !== String(raw))) return env;
  for (let i = 0; i < count; i++) {
    if (String(env['GIT_CONFIG_KEY_' + i] || '').toLowerCase() === 'maintenance.auto') return env;
  }
  env['GIT_CONFIG_KEY_' + count] = 'maintenance.auto';
  env['GIT_CONFIG_VALUE_' + count] = 'false';
  env.GIT_CONFIG_COUNT = String(count + 1);
  return env;
}

function gitEnvironment(overrides = {}, { autoMaintenance = false } = {}) {
  const env = { ...process.env, ...overrides };
  if (!autoMaintenance) withoutForegroundMaintenance(env);
  env.GITCONNECTOR_OFFLINE_MODE = require('./engine').coordinationMode.isOffline() ? '1' : '0';
  // A development launch may inherit the publisher's environment. Repository hooks
  // and Git helpers never need distribution credentials; keep normal SSH/GCM auth.
  for (const key of Object.keys(env)) {
    if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
    // Unlike GIT_TRACE_CURL, "0" still enables this presence-based Git switch.
    if (/^GIT_CURL_VERBOSE$/i.test(key)) delete env[key];
    // Git's environment whitelist takes precedence over protocol.*.allow settings.
    if (/^GIT_ALLOW_PROTOCOL$/i.test(key)) {
      env[key] = String(env[key]).split(':').filter((item) => item.toLowerCase() !== 'ext').join(':');
    }
  }
  return env;
}

const NUL = String.fromCharCode(0); // separator in git -z OUTPUT
const SEP = String.fromCharCode(31); // unit separator between log fields (US)
const REC = String.fromCharCode(30); // record separator between commits (RS)
// NUL must never be passed as an ARG (Node rejects null bytes), so `log` uses REC.

/**
 * Every git process gets a deadline.  The classes are deliberately generous: a status
 * in a huge Unity checkout may legitimately take a minute, and an interactive push may
 * spend several minutes in a credential-manager/browser flow.  A background probe, on
 * the other hand, must get out of the way quickly when the network is gone.
 */
const GIT_TIMEOUTS = Object.freeze({
  localRead: 2 * 60 * 1000,
  localWrite: 5 * 60 * 1000,
  network: 2 * 60 * 1000,
  interactiveNetwork: 5 * 60 * 1000,
  userCommand: 5 * 60 * 1000,
  rawRead: 2 * 60 * 1000,
  patch: 5 * 60 * 1000,
});

const NETWORK_GIT_COMMANDS = new Set([
  'archive', 'clone', 'fetch', 'ls-remote', 'pull', 'push', 'send-pack', 'submodule',
]);

function isNetworkGit(args) {
  if (Array.isArray(args)) {args=args.slice(); while(args[0]==='-c')args.splice(0,2);}
  return Array.isArray(args) && (NETWORK_GIT_COMMANDS.has(String(args[0] || '').toLowerCase()) ||
    (args[0] === 'lfs' && ['push','pull','fetch'].includes(args[1])));
}

function commandTimeout(args, { timeoutMs, readOnly = false, interactive = false, background = false } = {}) {
  // Background repository maintenance belongs to no IPC request. A first repack of a
  // neglected repository may legitimately outlive the 15-minute request ceiling.
  if (background && !operationDeadline.active() && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return operationDeadline.budget(Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs :
    isNetworkGit(args) ? (interactive ? GIT_TIMEOUTS.interactiveNetwork : GIT_TIMEOUTS.network) :
      readOnly ? GIT_TIMEOUTS.localRead : GIT_TIMEOUTS.localWrite);
}

function cancelledResult(reason, timeoutMs, raw = false) {
  const timedOut = reason === 'timeout';
  const stderr = timedOut
    ? `git command timed out after ${timeoutMs} ms`
    : 'git command cancelled';
  return raw
    ? { ok: false, tooLarge: false, buf: Buffer.alloc(0), stderr, timedOut, aborted: !timedOut }
    : { ok: false, code: 1, stdout: '', stderr, timedOut, aborted: !timedOut };
}

/**
 * Kill a process and everything it spawned, and do not report completion until the OS
 * has acknowledged the tree kill.  `ChildProcess.kill()` and execFile's timeout only
 * reach git.exe on Windows; git-remote-https and credential helpers otherwise survive.
 */
function killTree(pid, child) {
  if (!pid) return Promise.resolve();
  if (process.platform !== 'win32') return killPosixTree(pid, child);
  return new Promise((resolve) => {
    let done = false;
    let killer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(guard);
      // Fallback for the very small race where taskkill could not inspect the tree.
      try { child?.kill('SIGKILL'); } catch { /* use the owned process handle, not a reused PID */ }
      resolve();
    };
    const guard = setTimeout(() => {
      try { if (killer) killer.kill('SIGKILL'); } catch { /* best effort */ }
      finish();
    }, 10000);
    if (guard.unref) guard.unref();
    try {
      killer = execFile(
        'taskkill', ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 9000 },
        finish
      );
      killer.once('error', finish);
    } catch {
      finish();
    }
  });
}

async function killPosixTree(pid, child) {
  try { process.kill(-pid, 'SIGKILL'); return; } catch { /* execFile drops `detached`: no group of its own */ }
  const listed = await new Promise((resolve) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid='], { timeout: 5000 }, (err, text) => resolve(err ? '' : text));
  });
  const rows = listed.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const above of tree) for (const [id, parent] of rows) if (parent === above) tree.push(id);
  // Once the child has been reaped its number may belong to another program.
  if (child && (child.exitCode != null || child.signalCode != null)) tree.shift();
  const send = (id, name) => { try { process.kill(id, name); return true; } catch { return false; } };
  for (const id of tree) send(id, 'SIGKILL');
  for (let i = 0; i < 100 && tree.some((id) => send(id, 0)); i++) await sleep(20);
}

/** Attach an AbortSignal and a real tree-killing deadline to a child process. */
function controlProcess(child, { timeoutMs, signal } = {}) {
  let reason = null;
  let killing = null;
  let timer = null;
  const stop = (why) => {
    if (reason) return killing || Promise.resolve();
    reason = why;
    if (child && (child.exitCode != null || child.signalCode != null)) {
      // The native parent exited but a helper may still hold its pipes. Its numeric PID
      // can already belong to another application; never taskkill that reused PID.
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy();
      killing = Promise.resolve();
    } else killing = killTree(child && child.pid, child);
    return killing;
  };
  const onAbort = () => { stop('abort'); };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onAbort, { once: true });
  }
  timer = setTimeout(() => { stop('timeout'); }, timeoutMs);
  if (timer.unref) timer.unref();
  // Abort may have happened in the narrow gap between the caller's pre-check and the
  // listener above. AbortSignal does not replay an event to a late listener.
  if (signal && signal.aborted) stop('abort');
  return {
    stop,
    reason: () => reason,
    waitForKill: () => killing || Promise.resolve(),
    cleanup() {
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

// Read jobs belong to the repository pane that requested them. When that pane is left,
// keeping an expensive diff/blob/status alive only delays the next repository and wastes
// memory. Mutations and interactive network commands are deliberately never registered.
const activeRepoReads = new Map();
// An index writer has priority over disposable previews. Git for Windows may still take
// index.lock for commands such as `git diff` even with GIT_OPTIONAL_LOCKS=0, so merely
// serialising Stage/Unstage/Pull with each other is not enough: a large preview can race a
// writer from the same app. Writers mark the repository before cancelling existing reads;
// reads arriving in that window fail fast and the renderer refreshes them after the mutation.
const activeRepoWrites = new Map();
// Coalesce overlapping status walks (overview, radar and save notifications) without
// retaining a settled result. A disk save must always be visible to the next request.
const pendingStatusReads = new Map();
function repoReadKey(repo) {
  let key;
  try { key = path.resolve(String(repo || '')); }
  catch { key = String(repo || ''); }
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function takeRepoReads(repo) {
  const key = repoReadKey(repo);
  const set = activeRepoReads.get(key);
  if (!set || !set.size) return [];
  activeRepoReads.delete(key);
  return [...set];
}
function trackRepoRead(repo, control) {
  const key = repoReadKey(repo);
  let set = activeRepoReads.get(key);
  if (!set) {
    set = new Set();
    activeRepoReads.set(key, set);
  }
  set.add(control);
  return () => {
    const current = activeRepoReads.get(key);
    if (!current) return;
    current.delete(control);
    if (!current.size) activeRepoReads.delete(key);
  };
}

/** Cancel stale read-only git work when the active repository changes. */
function cancelRepoReads(repo) {
  pendingStatusReads.delete(repoReadKey(repo));
  const controls = takeRepoReads(repo);
  for (const control of controls) control.stop('abort');
  return controls.length;
}

/** Stop current reads and wait until Windows has acknowledged every process-tree kill. */
async function cancelRepoReadsAndWait(repo) {
  const controls = takeRepoReads(repo);
  await Promise.allSettled(controls.map((control) => control.stop('abort')));
  return controls.length;
}

function repoWriteActive(repo) {
  return (activeRepoWrites.get(repoReadKey(repo)) || 0) > 0;
}

/**
 * Give an index writer exclusive priority over GitConnector's own disposable reads.
 *
 * The IPC mutation queue orders writers, while this barrier covers the other half of the
 * race: previews already running in git.exe and previews requested while the writer is in
 * flight. External IDE/Unity Git processes remain protected by runGitMut's bounded retry.
 */
async function withRepoWriteBarrier(repo, work) {
  const key = repoReadKey(repo);
  pendingStatusReads.delete(key);
  activeRepoWrites.set(key, (activeRepoWrites.get(key) || 0) + 1);
  try {
    await cancelRepoReadsAndWait(repo);
    return await work();
  } finally {
    const remaining = (activeRepoWrites.get(key) || 1) - 1;
    if (remaining > 0) activeRepoWrites.set(key, remaining);
    else activeRepoWrites.delete(key);
  }
}

function runGit(repo, args, {
  timeoutMs, readOnly = false, interactive = false, env: envOverride = null,
  input = null, inputFile = null, inputStream = null, progressPhase = null, signal = null, maxBuffer = 128 * 1024 * 1024, rawOutput = false,
  autoMaintenance = false, background = false, lowPriority = false,
} = {}) {
  // GIT_OPTIONAL_LOCKS=0 stops a pure READ (status) from rewriting the index stat
  // cache. That write needs .git/index.lock, and while we hold it every mutator in
  // any other process - our own worker, a Claude Code hook, or Fork - fails hard with
  // "Unable to create index.lock". Measured on git 2.51: it works for `status` but is
  // ignored by `git diff`, so it is a partial fix and the retry below is the other half.
  // Never wait for a human - unless a human is waiting for US.
  //
  // The background poll must never prompt: an expired credential left one blocked git per
  // poll, hundreds within a couple of hours, each with an orphaned credential helper
  // behind it. But the same rule applied to a push or a merge request, which nobody asked
  // for automatically, turned "sign in" into "fatal: could not read Username" - forbidding
  // the one moment when asking is exactly right, because the person is sitting in front of
  // the window that would open.
  //
  // So it is the caller who says which of the two this is. Silence is the default,
  // because most git in this app is nobody's idea.
  const noPrompt = interactive ? {} : { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const base = readOnly
    ? { ...process.env, ...noPrompt, GIT_OPTIONAL_LOCKS: '0' }
    : { ...process.env, ...noPrompt };
  // Callers may need their own variables - probing an unknown URL must set
  // GIT_TERMINAL_PROMPT=0, or git blocks on a credential prompt nobody can answer.
  const env = gitEnvironment(envOverride ? { ...base, ...envOverride } : base, { autoMaintenance });
  if (interactive && ['fetch','push','pull'].includes(args[0])) {
    env.LC_ALL = 'C'; env.LANG = 'C'; // stable machine progress, localized by the renderer
  }
  const deadline = commandTimeout(args, { timeoutMs, readOnly, interactive, background });
  signal = operationDeadline.signal(signal);
  // Do not start a disposable preview behind an index writer. This is intentionally an
  // aborted result rather than a wait: queued previews become stale while Stage/Pull runs,
  // retain renderer state, and all get refreshed by the normal repo-changed event anyway.
  if (readOnly && !interactive && repoWriteActive(repo)) {
    return Promise.resolve(cancelledResult('abort', deadline));
  }
  if (signal && signal.aborted) return Promise.resolve(cancelledResult('abort', deadline));
  return new Promise((resolve) => {
    let control;
    let untrack = null;
    let exitedAt = null, inputError = false, sourceStream = null;
    const step = stepOf(args), token = {};
    operationDeadline.processStep(step, 'start', {token});
    const progressArgs = interactive && ['fetch','push','pull'].includes(args[0]) && !args.includes('--quiet')
      ? [args[0], '--progress', ...args.slice(1)] : args;
    const child = execFile(
      gitCommand(),
      ['-c', 'protocol.ext.allow=never', ...progressArgs],
      {
        cwd: repo, env, encoding:rawOutput?'buffer':'utf8',
        // Large previews opt into a much smaller cap. Applying the cap in execFile means
        // Chromium never receives (and Node never retains) a 100 MB Unity text diff merely
        // to throw it away after measuring it.
        maxBuffer: Number.isFinite(maxBuffer) && maxBuffer > 0
          ? Math.floor(maxBuffer) : 128 * 1024 * 1024,
        windowsHide: true,
      },
      async (err, stdout, stderr) => {
        if (err && String(err.code) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          await control.stop('maxBuffer');
        }
        if (pipeRelease) clearTimeout(pipeRelease);
        control.cleanup();
        sourceStream?.destroy();
        if (untrack) untrack();
        await control.waitForKill();
        operationDeadline.processStep(step, 'end', {token,
          outputWaitMs:exitedAt == null ? 0 : Math.max(0,Date.now()-exitedAt)});
        const reason = control.reason();
        const launchDiagnostic = await require(path.join(require('./engine').base, 'git-launch')).diagnose(err, repo, gitCommand());
        const failure = processFailure(err, stderr, reason, deadline, launchDiagnostic);
        const tooLarge = !!(err && String(err.code) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
        resolve({
          ok: !err && !reason && !inputError,
          code: reason ? 1 : err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout: rawOutput?(stdout||Buffer.alloc(0)):(stdout || '').replace(/\s+$/, ''),
          ...failure,
          tooLarge,
          timedOut: reason === 'timeout',
          aborted: reason === 'abort',
        });
      }
    );
    control = controlProcess(child, { timeoutMs: deadline, signal });
    if (interactive && !background) repoMaintenance.yieldFor(repo);
    if (lowPriority && child.pid) {
      // Windows children inherit BELOW_NORMAL, so repack/prune helpers stay behind the UI.
      try { require('os').setPriority(child.pid, require('os').constants.priority.PRIORITY_BELOW_NORMAL); }
      catch { /* priority is a courtesy, never a reason to fail maintenance */ }
    }
    // Git has written everything it will write once it exits. A helper it left running -
    // a detached auto-maintenance, a credential helper - can inherit stdout/stderr and keep
    // them open for minutes, so a finished Sync sat on "waiting for helper output" until
    // its deadline. After a short drain, close our ends of the pipes and finish.
    let pipeRelease = null;
    child.once('exit', () => {
      exitedAt = Date.now();
      operationDeadline.processStep(step, 'exited', {token});
      pipeRelease = setTimeout(() => {
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* already closed */ }
      }, PIPE_DRAIN_MS);
      pipeRelease.unref?.();
    });
    if ((interactive && isNetworkGit(args)) || step === 'lfs' || progressPhase)
      require('./git-progress').attach(child, step, progressPhase);
    if (readOnly && !interactive) untrack = trackRepoRead(repo, control);
    // Commands that read their work from stdin - cat-file --batch-check, update-index
    // --index-info - sit there forever if nobody closes it. execFile leaves the pipe open,
    // so the caller's input is written here and the stream ended.
    if ((inputFile != null || inputStream != null) && child.stdin) {
      // Trusted backend-owned pack/import stream only. Stream binary input without
      // retaining or logging it.
      sourceStream = inputFile != null ? fs.createReadStream(inputFile) : inputStream;
      sourceStream.on('error', () => {inputError = true; control.stop('abort');});
      child.stdin.on('error', () => sourceStream.destroy());
      sourceStream.pipe(child.stdin);
    } else if (input != null && child.stdin) {
      try {
        child.stdin.end(input);
      } catch { /* the process may already be gone */ }
      child.stdin.on('error', () => { /* EPIPE when git exits early */ });
    } else if (!interactive && child.stdin) {
      // Headless hooks/filters must see EOF, not an open pipe they can read forever.
      child.stdin.on('error', () => {});
      child.stdin.end();
    }
  });
}

// Git's lockfile implementation retries only EEXIST. Keep the path and the operating-
// system diagnosis on the same line so ACL/read-only failures are never mislabeled as a
// stale lock merely because they also say "Unable to create ... index.lock".
const INDEX_LOCK_RE = /index\.lock[^\r\n]*\bFile exists\b/i;
const INDEX_LOCK_RETRY_DELAYS = [50, 100, 200, 400, 800, 1200, 1800];
const INDEX_LOCK_STALE_MS = 5 * 60 * 1000;
const INDEX_LOCK_QUIET_MS = 650;
const INDEX_LOCK_QUARANTINE_PREFIX = 'index.lock.gitconnector-stale-';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isIndexLockContention(stderr) {
  return INDEX_LOCK_RE.test(String(stderr || ''));
}

function indexLockSnapshotFromStat(stat) {
  const ns = (name, fallback) => stat[name] == null
    ? String(Math.round(Number(stat[fallback] || 0) * 1000000))
    : String(stat[name]);
  const identity = [
    stat.dev, stat.ino, stat.size, stat.mode,
    ns('mtimeNs', 'mtimeMs'), ns('ctimeNs', 'ctimeMs'), ns('birthtimeNs', 'birthtimeMs'),
  ].map(String).join(':');
  const fileIdentity = [
    stat.dev, stat.ino, stat.size, stat.mode,
    ns('mtimeNs', 'mtimeMs'), ns('birthtimeNs', 'birthtimeMs'),
  ].map(String).join(':');
  const mtimeNs = stat.mtimeNs == null
    ? BigInt(Math.round(Number(stat.mtimeMs || 0) * 1000000))
    : BigInt(stat.mtimeNs);
  return {
    token: crypto.createHash('sha256').update(identity).digest('hex'),
    fileId: crypto.createHash('sha256').update(fileIdentity).digest('hex'),
    mtimeMs: Number(mtimeNs / 1000000n),
    size: Number(stat.size),
    regular: stat.isFile() && !stat.isSymbolicLink(),
  };
}

function indexLockSnapshotSync(lockPath) {
  try {
    return indexLockSnapshotFromStat(fs.lstatSync(lockPath, { bigint: true }));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function indexLockSnapshot(lockPath) {
  try {
    return indexLockSnapshotFromStat(await fsp.lstat(lockPath, { bigint: true }));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Turn Git's wall of text into structured recovery data without throwing the original
 * stderr away. The renderer can translate the explanation and still keep the exact Git
 * response in the durable event log.
 *
 * The failure path never removes index.lock. It may belong to a live Git process in Unity,
 * an IDE, another client, or a hook. A separate explicit recovery path performs stronger
 * checks and quarantines only the exact stale file observed here.
 */
function annotateIndexLockFailure(repo, result, attempts, waitedMs) {
  const stderr = String((result && result.stderr) || '');
  if (!result || result.ok || !isIndexLockContention(stderr)) return result;
  const match = /['"]([^'"\r\n]*[\\/]index\.lock)['"]/i.exec(stderr);
  const lockPath = match && match[1] ? match[1] : path.join(repo, '.git', 'index.lock');
  let lockAgeMs = null;
  let lockToken = null;
  let cleanupEligible = false;
  try {
    const snapshot = indexLockSnapshotSync(lockPath);
    if (snapshot) {
      lockAgeMs = Math.max(0, Date.now() - snapshot.mtimeMs);
      lockToken = snapshot.token;
      // "Eligible" means the UI may offer a checked recovery attempt. The recovery path
      // still derives the Git directory itself and revalidates age, identity and processes.
      cleanupEligible = snapshot.regular && lockAgeMs >= INDEX_LOCK_STALE_MS;
    }
  } catch { /* unreadable locks remain retry-only */ }
  return {
    ...result,
    errorCode: 'GIT_INDEX_LOCKED',
    retryable: true,
    lockPath,
    lockAgeMs,
    lockToken,
    cleanupEligible,
    attempts,
    waitedMs,
  };
}

/** Resolve the private Git directory of this checkout (linked worktrees own an index). */
async function resolveIndexLockPath(repo) {
  const resolved = await runGit(repo, ['-c', 'core.quotePath=false', 'rev-parse', '--absolute-git-dir'], {
    readOnly: true,
    timeoutMs: 10000,
    maxBuffer: 1024 * 1024,
  });
  if (!resolved.ok || !String(resolved.stdout || '').trim()) {
    return { ok: false, stderr: resolved.stderr || 'could not resolve the Git directory' };
  }
  const raw = String(resolved.stdout).trim();
  const candidate = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(repo, raw);
  let gitDir = candidate;
  try { gitDir = await fsp.realpath(candidate); } catch { /* preserve Git's canonical answer */ }
  return { ok: true, gitDir, lockPath: path.join(gitDir, 'index.lock') };
}

function runProcessList(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, {
      windowsHide: true,
      timeout: 2500,
      maxBuffer: 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        return resolve({
          ok: false,
          active: null,
          stderr: String(stderr || (err && err.message) || 'process inspection failed').trim(),
        });
      }
      resolve({ ok: true, output: String(stdout || '') });
    });
  });
}

/**
 * A deliberately conservative cross-process check. On Windows only a git.exe that was
 * already alive when this lock was created can own it; short background Git reads started
 * many minutes later must not make a genuine orphan impossible to recover. An unreadable
 * process start time fails closed. Stable-file checks cover non-git/libgit clients.
 */
async function activeGitProcess(opts = {}, lockMtimeMs = 0) {
  if (typeof opts.processProbe === 'function') {
    try {
      const value = await opts.processProbe(lockMtimeMs);
      return typeof value === 'object' && value !== null
        ? { ok: value.ok !== false, active: value.active === true }
        : { ok: true, active: value === true };
    } catch { return { ok: false, active: null }; }
  }
  if (process.platform === 'win32') {
    const script = "$unknown=$false; Get-Process -Name 'git' -ErrorAction SilentlyContinue | " +
      "ForEach-Object { $p=$_; try { ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() } " +
      "catch { try { if (-not $p.HasExited) { $unknown=$true } } catch { $unknown=$true } } }; " +
      "if ($unknown) { 'UNKNOWN' }; exit 0";
    const listed = await runProcessList('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ]);
    if (!listed.ok) return listed;
    const lines = listed.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.includes('UNKNOWN')) return { ok: false, active: null };
    const ownerCutoff = Number(lockMtimeMs) + 2000;
    const active = lines.some((line) => {
      const startedMs = Number(line);
      return Number.isFinite(startedMs) && startedMs <= ownerCutoff;
    });
    return { ok: true, active };
  }
  const listed = await runProcessList('ps', ['-A', '-o', 'comm=']);
  if (!listed.ok) return listed;
  const active = listed.output.split(/\r?\n/).some((line) => /^git(?:$|-)/i.test(path.basename(line.trim())));
  return { ok: true, active };
}

function indexLockRecoveryFailure(errorCode, lockPath, extra = {}) {
  return {
    ok: false,
    errorCode,
    retryable: true,
    lockPath,
    ...extra,
  };
}

/** Keep recovery evidence bounded: the current quarantine plus two recent predecessors. */
async function pruneIndexLockQuarantines(gitDir, preservePath) {
  try {
    const entries = await fsp.readdir(gitDir, { withFileTypes: true });
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(INDEX_LOCK_QUARANTINE_PREFIX)) continue;
      const candidate = path.join(gitDir, entry.name);
      if (candidate === preservePath) continue;
      try {
        const stat = await fsp.lstat(candidate);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          candidates.push({ path: candidate, mtimeMs: stat.mtimeMs });
        }
      } catch { /* it was already removed */ }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of candidates.slice(2)) {
      try { await fsp.unlink(old.path); } catch { /* antivirus/open handle: keep it */ }
    }
  } catch { /* pruning must never turn a successful recovery into a failure */ }
}

/**
 * Explicit stale-lock recovery used by the error-card action.
 *
 * It never trusts a renderer-supplied path and never unlinks the canonical index.lock.
 * The exact old file is moved atomically to a same-directory quarantine after two stable
 * snapshots and two process checks. The caller then retries the original Git operation.
 */
async function recoverIndexLock(repo, expectedToken, opts = {}) {
  const located = await resolveIndexLockPath(repo);
  if (!located.ok) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHECK_FAILED', '', { stderr: located.stderr });
  }
  const { gitDir, lockPath } = located;
  let first;
  try { first = await indexLockSnapshot(lockPath); }
  catch (err) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHECK_FAILED', lockPath, {
      stderr: err && err.message ? err.message : String(err),
    });
  }
  if (!first) return { ok: true, removed: false, state: 'already-cleared', lockPath };
  const lockAgeMs = Date.now() - first.mtimeMs;
  if (!first.regular) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_UNSAFE', lockPath, { lockAgeMs });
  }
  if (!expectedToken || first.token !== String(expectedToken)) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHANGED', lockPath, { lockAgeMs, phase: 'initial' });
  }
  const minAgeMs = Number.isFinite(opts.minAgeMs)
    ? Math.max(0, Number(opts.minAgeMs)) : INDEX_LOCK_STALE_MS;
  if (!Number.isFinite(lockAgeMs) || lockAgeMs < minAgeMs) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_FRESH', lockPath, { lockAgeMs });
  }

  const beforeProcesses = await activeGitProcess(opts, first.mtimeMs);
  if (!beforeProcesses.ok) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHECK_FAILED', lockPath, {
      lockAgeMs, stderr: beforeProcesses.stderr,
    });
  }
  if (beforeProcesses.active) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_ACTIVE', lockPath, { lockAgeMs });
  }

  const quietMs = Number.isFinite(opts.quietMs)
    ? Math.max(0, Math.min(5000, Number(opts.quietMs))) : INDEX_LOCK_QUIET_MS;
  if (!(await cancellableSleep(quietMs, opts.signal))) {
    return cancelledResult('abort', quietMs || 1);
  }

  let second;
  try { second = await indexLockSnapshot(lockPath); }
  catch (err) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHECK_FAILED', lockPath, {
      lockAgeMs,
      stderr: err && err.message ? err.message : String(err),
    });
  }
  if (!second) return { ok: true, removed: false, state: 'already-cleared', lockPath };
  if (!second.regular || second.token !== first.token) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHANGED', lockPath, { lockAgeMs, phase: 'quiet-window' });
  }
  const afterProcesses = await activeGitProcess(opts, first.mtimeMs);
  if (!afterProcesses.ok) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHECK_FAILED', lockPath, {
      lockAgeMs, stderr: afterProcesses.stderr,
    });
  }
  if (afterProcesses.active) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_ACTIVE', lockPath, { lockAgeMs });
  }

  // One last identity read closes the process-probe window as tightly as JavaScript allows.
  const finalSnapshot = await indexLockSnapshot(lockPath).catch(() => null);
  if (!finalSnapshot || !finalSnapshot.regular || finalSnapshot.token !== first.token) {
    return indexLockRecoveryFailure('GIT_INDEX_LOCK_CHANGED', lockPath, { lockAgeMs, phase: 'pre-quarantine' });
  }
  const quarantinePath = path.join(gitDir,
    `${INDEX_LOCK_QUARANTINE_PREFIX}${Date.now()}-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
  try {
    await fsp.rename(lockPath, quarantinePath);
  } catch (err) {
    const code = err && err.code;
    return indexLockRecoveryFailure(
      code === 'ENOENT' ? 'GIT_INDEX_LOCK_CHANGED' : 'GIT_INDEX_LOCK_REMOVE_FAILED',
      lockPath,
      { lockAgeMs, stderr: err && err.message ? err.message : String(err) }
    );
  }

  const quarantined = await indexLockSnapshot(quarantinePath).catch(() => null);
  // Renaming changes ctime on Windows, so compare the stable file id/size/mtime identity
  // here. The stricter token (which includes ctime) is used for every pre-rename check.
  if (!quarantined || quarantined.fileId !== first.fileId) {
    // Extremely narrow replacement race. Restore only into an empty canonical path and
    // never overwrite a new Git operation's lock.
    let restored = false;
    try {
      if (!(await indexLockSnapshot(lockPath))) {
        await fsp.rename(quarantinePath, lockPath);
        restored = true;
      }
    } catch { /* fail closed; report that manual inspection is required */ }
    return indexLockRecoveryFailure(
      restored ? 'GIT_INDEX_LOCK_CHANGED' : 'GIT_INDEX_LOCK_MANUAL_REQUIRED',
      lockPath,
      { lockAgeMs }
    );
  }
  await pruneIndexLockQuarantines(gitDir, quarantinePath);
  return {
    ok: true,
    removed: true,
    state: 'quarantined',
    lockPath,
    lockAgeMs,
    quarantinePath,
  };
}

/** A retry backoff should be cancellable too, not just the git process after it. */
function cancellableSleep(ms, signal) {
  if (!signal) return sleep(ms).then(() => true);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Desynchronise separate GitConnector/IDE processes without changing test backoffs. */
function indexLockRetryDelay(delay, jitter) {
  const base = Math.max(0, Number(delay) || 0);
  if (!jitter || base === 0) return base;
  return Math.max(0, Math.round(base * (0.75 + Math.random() * 0.5)));
}

/**
 * Run an index-MUTATING git command, retrying briefly if someone else holds
 * .git/index.lock.
 *
 * We share this repo with processes we cannot serialise against: the coordination
 * worker, Claude Code hooks, and whatever other git client the user has open. Their
 * locks are held for milliseconds, so a short backoff turns a scary fatal error into
 * an imperceptible pause. Only the "index.lock exists" failure is retried - every
 * other git error is returned untouched.
 */
async function runGitMut(repo, args, opts = {}) {
  // The user is writing to this checkout: background maintenance gives the disk back.
  repoMaintenance.yieldFor(repo);
  opts = { ...opts, signal: operationDeadline.signal(opts.signal) };
  return withRepoWriteBarrier(repo, async () => {
    // Tests may shorten only the backoff, never bypass the same real Git execution.
    const customDelays = Array.isArray(opts.indexLockRetryDelays);
    const delays = customDelays
      ? opts.indexLockRetryDelays.filter((n) => Number.isFinite(n) && n >= 0).slice(0, 20)
      : INDEX_LOCK_RETRY_DELAYS;
    // The retry classifier consumes Git's EEXIST text, so keep mutator diagnostics stable
    // even on a Windows installation whose UI locale is not English.
    const gitOpts = {
      ...opts,
      env: { ...(opts.env || {}), LC_ALL: 'C', LANG: 'C' },
    };
    let attempts = 1;
    let waitedMs = 0;
    let r = await runGit(repo, args, gitOpts);
    if (!r.ok && isIndexLockContention(r.stderr)) {
      const observed = annotateIndexLockFailure(repo, r, attempts, waitedMs);
      // A minutes-old unchanged file will not disappear during a millisecond retry loop.
      // Surface the checked recovery action immediately instead of wasting another 4.5s.
      if (observed && observed.cleanupEligible) return observed;
    }
    for (let i = 0; i < delays.length && !r.ok && isIndexLockContention(r.stderr); i++) {
      const waitMs = indexLockRetryDelay(delays[i], !customDelays);
      if (!(await cancellableSleep(waitMs, opts.signal))) {
        return cancelledResult('abort', commandTimeout(args, opts));
      }
      waitedMs += waitMs;
      attempts++;
      r = await runGit(repo, args, gitOpts);
    }
    return annotateIndexLockFailure(repo, r, attempts, waitedMs);
  });
}

/**
 * Byte-level git read.
 *
 * runGit stringifies and out() strips trailing whitespace - both of which quietly
 * corrupt file content, so reading a blob needs its own runner.
 */
function runGitRaw(repo, args, {
  maxBuffer = 8 * 1024 * 1024, timeoutMs = GIT_TIMEOUTS.rawRead,
  signal = null, env: envOverride = null,
} = {}) {
  const deadline = operationDeadline.budget(timeoutMs || GIT_TIMEOUTS.rawRead);
  signal = operationDeadline.signal(signal);
  if (repoWriteActive(repo)) return Promise.resolve(cancelledResult('abort', deadline, true));
  if (signal && signal.aborted) return Promise.resolve(cancelledResult('abort', deadline, true));
  return new Promise((resolve) => {
    let control;
    let untrack = null;
    const child = execFile(gitCommand(), ['-c', 'protocol.ext.allow=never', ...args], {
      cwd: repo,
      env: gitEnvironment({ GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...(envOverride || {}) }),
      encoding: 'buffer', maxBuffer, windowsHide: true,
    }, async (err, stdout, stderr) => {
      if (err && String(err.code) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        await control.stop('maxBuffer');
      }
      control.cleanup();
      if (untrack) untrack();
      await control.waitForKill();
      const reason = control.reason();
      const launchDiagnostic = await require(path.join(require('./engine').base, 'git-launch')).diagnose(err, repo, gitCommand());
      const failure = processFailure(err, (stderr || Buffer.alloc(0)).toString('utf8'), reason, deadline, launchDiagnostic);
      resolve({
        ok: !err && !reason,
        tooLarge: !!(err && String(err.code) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'),
        buf: stdout || Buffer.alloc(0),
        ...failure,
        timedOut: reason === 'timeout',
        aborted: reason === 'abort',
      });
    });
    control = controlProcess(child, { timeoutMs: deadline, signal });
    untrack = trackRepoRead(repo, control);
  });
}

async function out(repo, args, opts) {
  const r = await runGit(repo, args, { readOnly: true, ...opts });
  return r.ok ? r.stdout : null;
}

/**
 * Read data that is about to become part of the repository model shown in the UI.
 *
 * `out()` deliberately turns cancellation into `null`: that is useful for disposable
 * previews, because a diff killed by Stage/Pull should simply stop painting. It is not
 * safe for authoritative model reads. `null` used to mean both "Git really returned no
 * rows" and "the write barrier cancelled this command"; callers then converted it into a
 * detached `HEAD`, an empty status, and empty branch/remote lists. A commit followed by
 * an ordinary `pack-refs` was therefore able to make a healthy repository look erased.
 *
 * Keep model reads fail-fast behind a writer (waiting here can deadlock with the mutation
 * whose renderer continuation requested the refresh), but preserve the distinction as a
 * structured rejection. IPC already propagates the rejection, so the renderer keeps its
 * last good model and the normal post-write/poll refresh retries it later.
 */
const modelOut = createModelReader({run:runGit, wait:cancellableSleep, writeActive:repoWriteActive,
  signal:value => operationDeadline.signal(value)});

async function branchInfo(repo) {
  // rev-parse has a normal non-zero answer before the first commit even though symbolic
  // HEAD already names the unborn branch. Keep that case useful without accepting an
  // aborted read as the old synthetic `(detached)` fallback.
  let head = await modelOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFailure: true });
  if (head === null) {
    head = await modelOut(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      allowFailure: true,
    });
  }
  if (head === null) {
    // Both probes failing is not a legitimate branch state. Repeat the authoritative
    // probe without allowFailure so a corrupt/non-repository path is surfaced to IPC.
    head = await modelOut(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  }
  const info = { branch: head === 'HEAD' ? '(detached)' : head, ahead: 0, behind: 0, upstream: null };
  const tracking = await modelOut(
    repo,
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    { allowFailure: true }
  );
  if (tracking) {
    info.upstream = tracking;
    const counts = await modelOut(
      repo,
      ['rev-list', '--left-right', '--count', `${tracking}...HEAD`],
      { allowFailure: true }
    );
    if (counts) {
      const [behind, ahead] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
      info.behind = behind;
      info.ahead = ahead;
    }
  } else if (head !== 'HEAD') {
    // No upstream yet - a fresh branch, or a repo before the first push. The commits are
    // still unpushed, and "Push 1" must say so; counting against every remote-tracking
    // ref finds what has not reached the server anywhere, without naming a remote.
    // Gated on a remote existing at all: in a repo with none, every commit ever made is
    // technically unpushed and the badge would just show the length of history.
    const remotes = await modelOut(repo, ['remote']);
    if (remotes) {
      const n = await modelOut(repo, ['rev-list', '--count', 'HEAD', '--not', '--remotes'], {
        allowFailure: true,
      });
      info.ahead = parseInt(n, 10) || 0;
    }
  }
  return info;
}

/**
 * How far HEAD is from an arbitrary ref - the one you are about to push to, or the shared
 * branch a feature branch was cut from.
 *
 * branchInfo only ever measures against the upstream, so a branch with none (or one that
 * pushes somewhere other than what it tracks) had nowhere to learn it was behind. That is
 * a state git will refuse to push from, and until it did there was nothing on screen
 * saying so.
 */
async function aheadBehind(repo, ref) {
  if (!ref) return null;
  const counts = await out(repo, ['rev-list', '--left-right', '--count', `${ref}...HEAD`]);
  if (!counts) return null;
  const [behind, ahead] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
  return { ref, behind, ahead };
}

/**
 * Files the shared branch has changed that this checkout has not taken yet.
 *
 * Someone pushes a scene; their claim releases, correctly, because the work reached
 * everyone. But a teammate who has not pulled still has the old bytes and nothing said
 * so - they open it, edit it, and the two versions cannot both survive. No lock can
 * express that: nobody is holding the file. Three dots asks git what the other side has
 * gained since the two parted, which is exactly the question.
 *
 * The registry sync already fetches the integration branch on every poll, so this needs
 * no network of its own - and it is memoised on the pair of tips, because the answer
 * cannot change while neither has moved. Measured on a real Unity checkout: 24 ms when
 * the tips are close, about a second when thirty commits behind, and zero on the poll
 * that follows.
 */
const staleMemo = new Map(); // repo -> { key, files }
const MAX_STALE_MEMO_REPOS = 48;
const MAX_STALE_MEMO_PATHS = 10000;
async function upstreamStale(repo, { remote = 'origin', integrationBranch = '' } = {}) {
  if (!integrationBranch) return [];
  const ref = `${remote}/${integrationBranch}`;
  const [head, tip] = await Promise.all([
    out(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    out(repo, ['rev-parse', '--verify', '--quiet', ref]),
  ]);
  if (!head || !tip) return [];
  const key = `${head}|${tip}`;
  const hit = staleMemo.get(repo);
  if (hit && hit.key === key) return hit.files;
  const raw = await modelOut(repo, ['diff', '--name-only', '-z', '--no-renames', `HEAD...${ref}`]);
  const files = raw ? raw.split(NUL).filter(Boolean) : [];
  staleMemo.delete(repo);
  // An unusually large answer remains complete for this request without pinning it
  // in memory for every repository ever visited during a long desktop session.
  if (files.length <= MAX_STALE_MEMO_PATHS && (!raw || raw.length <= 512 * 1024)) {
    staleMemo.set(repo, { key, files });
    while (staleMemo.size > MAX_STALE_MEMO_REPOS) {
      staleMemo.delete(staleMemo.keys().next().value);
    }
  }
  return files;
}

function emptyStatus() {
  return { staged: [], unstaged: [], untracked: [], conflicted: [] };
}

function parseStatusParts(parts) {
  const res = { staged: [], unstaged: [], untracked: [], conflicted: [] };
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    // A rename or copy is ONE status row but TWO index entries: the new path added and
    // the old path deleted. -z carries the old path as the next field. It is kept, not
    // just skipped, because anything acting on the row has to act on both halves -
    // resetting only the new path leaves the deletion of the old one staged, which is
    // how "Unstage all" used to leave rows behind that nothing could clear.
    const renamed = x === 'R' || y === 'R' || x === 'C' || y === 'C';
    const from = renamed ? parts[++i] : null;
    if (x === '?' && y === '?') { res.untracked.push(file); continue; }
    if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      res.conflicted.push(file);
      continue;
    }
    if (x !== ' ' && x !== '?') res.staged.push(from ? { path: file, code: x, from } : { path: file, code: x });
    if (y !== ' ' && y !== '?') res.unstaged.push(from ? { path: file, code: y, from } : { path: file, code: y });
  }
  return res;
}

async function status(repo) {
  const raw = await statusOutput(repo, false);
  return raw ? parseStatusParts(raw.split(NUL)) : emptyStatus();
}

function statusOutput(repo, includeBranch) {
  repoMaintenance.notice(repo); // O(1) after the first call; schedules one delayed check
  const key = repoReadKey(repo);
  let entry = pendingStatusReads.get(key);
  const kind = includeBranch ? 'branch' : 'files';
  if (entry && entry[kind] && !repoWriteActive(repo)) return entry[kind];
  if (!includeBranch && entry && entry.branch && !repoWriteActive(repo)) {
    return entry.branch.then((raw) => raw.slice(raw.indexOf(NUL) + 1));
  }
  if (!entry) {
    entry = {};
    pendingStatusReads.set(key, entry);
  }
  const args = ['status', '--porcelain=v1', '-z'];
  if (includeBranch) args.push('--branch');
  args.push('--untracked-files=all');
  const request = modelOut(repo, args).finally(() => {
    if (entry[kind] === request) delete entry[kind];
    if (pendingStatusReads.get(key) === entry && !entry.files && !entry.branch) {
      pendingStatusReads.delete(key);
    }
  });
  entry[kind] = request;
  return request;
}

/**
 * Branch counters and working-tree status from one git process.
 *
 * `git status --branch` already computes the current branch, upstream and ahead/behind while
 * walking the index. Asking branchInfo() and status() separately repeated that setup and used
 * three or four git.exe launches on every overview poll. The v1 -z body is exactly the format
 * status() already parses, prefixed by one NUL-terminated `##` record.
 */
async function statusAndBranch(repo) {
  const raw = await statusOutput(repo, true);
  const parts = raw ? raw.split(NUL) : [];
  let header = parts.shift() || '## HEAD (no branch)';
  header = header.replace(/^##\s*/, '')
    .replace(/^No commits yet on\s+/, '')
    .replace(/^Initial commit on\s+/, '');
  const info = { branch: '(detached)', ahead: 0, behind: 0, upstream: null };
  if (!/^HEAD \(no branch\)/.test(header)) {
    const tracking = /^(.*?)\.\.\.(.*?)(?: \[(.*?)\])?$/.exec(header);
    if (tracking) {
      info.branch = tracking[1];
      info.upstream = tracking[2];
      for (const bit of String(tracking[3] || '').split(',')) {
        if (/\bgone\b/.test(bit)) info.upstream = null;
        const m = /\b(ahead|behind)\s+(\d+)/.exec(bit);
        if (m) info[m[1]] = parseInt(m[2], 10) || 0;
      }
    } else {
      info.branch = header || '(detached)';
    }
  }
  // Match branchInfo's useful no-upstream badge. This is the uncommon path; repositories
  // with an upstream finish after the single status process above.
  if (info.branch === '(detached)') {
    info.head = await modelOut(repo, ['rev-parse', '--verify', 'HEAD']);
  } else if (!info.upstream) {
    const remotes = await modelOut(repo, ['remote']);
    if (remotes) {
      const n = await modelOut(repo, ['rev-list', '--count', 'HEAD', '--not', '--remotes'], {
        allowFailure: true,
      });
      info.ahead = parseInt(n, 10) || 0;
    }
  }
  return { branch: info, status: parseStatusParts(parts) };
}

/**
 * Commits on one side of the sync line but not the other.
 *
 *   unpushed - on a local branch, on no remote: yours, nobody else has it yet.
 *   incoming - on a remote, on no local branch: theirs, you have not pulled it.
 *
 * Both are empty when the repository has no remote refs at all: there, "unpushed" is
 * true of every commit and says nothing.
 */
async function syncState(repo) {
  const empty = { unpushed: new Set(), incoming: new Set() };
  // One small read, including the common case where origin/HEAD sorts first.
  const remotes = await modelOut(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes']);
  if (!remotes.split('\n').some(ref => ref && !/^refs\/remotes\/[^/]+\/(?:HEAD|claude-connector)$/.test(ref))) return empty;
  const toSet = (raw) => new Set(raw ? raw.split('\n').map((s) => s.trim()).filter(Boolean) : []);
  // Exclusions for --remotes/--branches are relative to their namespaces.
  const local = ['--exclude=claude-connector', '--branches'];
  const remote = ['--exclude=*/claude-connector', '--exclude=*/HEAD', '--remotes'];
  const [mine, theirs] = await Promise.all([
    modelOut(repo, ['rev-list', ...local, '--not', ...remote]),
    modelOut(repo, ['rev-list', ...remote, '--not', ...local]),
  ]);
  return { unpushed: toSet(mine), incoming: toSet(theirs) };
}

/**
 * How many commits this repository holds, across every branch.
 *
 * Counted rather than taken from the list, which is capped at 300 rows - the point of
 * showing it is to say how much history there is, and a capped list cannot.
 */
async function commitCount(repo) {
  // As with log(), exclusions must come before --all. Besides making the number correct,
  // this keeps coordination heartbeats from making an otherwise idle repository appear
  // to gain commits forever.
  const raw = await modelOut(repo, ['rev-list', '--count',
    '--exclude=refs/remotes/*/claude-connector', '--exclude=refs/claude-connector/*',
    '--exclude=refs/heads/claude-connector', '--exclude=refs/remotes/*/HEAD', '--exclude=refs/gitconnector/*', '--all']);
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Just the commit subjects, for checking a name against what already exists.
 *
 * Deliberately not `log()`: that carries graph data the caller does not need, and this is
 * asked for while somebody is typing. Reaches further back than the history view does, since
 * the duplicate being guarded against - "Arena Update #3" a second time - is usually older
 * than the last screenful.
 */
async function subjects(repo, limit = 2000) {
  const raw = await modelOut(repo, [
    'log',
    `--max-count=${limit}`,
    '--exclude=refs/remotes/*/claude-connector',
    '--exclude=refs/claude-connector/*',
    '--exclude=refs/gitconnector/*',
    '--exclude=refs/heads/claude-connector',
    '--exclude=refs/remotes/*/HEAD',
    '--all',
    '--pretty=format:%s',
  ]);
  return raw ? raw.split('\n').map((s) => s.trim()).filter(Boolean) : [];
}

async function log(repo, limit = 200) {
  const fmt = ['%H', '%h', '%P', '%an', '%ae', '%ct', '%s', '%D'].join(SEP);
  // Hide the coordination lock-registry from the history graph (excludes must precede --all).
  // refs/remotes/*/HEAD goes too. It is a symref, so it never reaches a commit some real
  // branch does not - except when it points AT an excluded branch, and then it drags the
  // registry back into the graph through the side door. Which is exactly what happened:
  // a stale origin/HEAD aimed at claude-connector put the lock registry in the history.
  // The commit walk and reachability badges are independent. Starting both here avoids
  // serialising two graph walks and several Windows process launches on first opening.
  const [raw, sync] = await Promise.all([modelOut(repo, [
    'log',
    `--max-count=${limit}`,
    '--exclude=refs/remotes/*/claude-connector',
    '--exclude=refs/claude-connector/*',
    '--exclude=refs/gitconnector/*',
    '--exclude=refs/heads/claude-connector',
    '--exclude=refs/remotes/*/HEAD',
    '--all',
    `--pretty=format:${fmt}${REC}`,
    '--date-order',
  ]), syncState(repo)]);
  if (!raw) return [];
  return raw
    .split(REC)
    .map((line) => line.replace(/^\n/, ''))
    .filter(Boolean)
    .map((line) => {
      const [sha, short, parents, author, email, ts, subject, refs] = line.split(SEP);
      return {
        sha,
        short,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        author,
        email,
        ts: parseInt(ts, 10) * 1000,
        subject,
        // Decorations are listed per commit regardless of what the walk excluded, so the
        // registry has to be dropped here too - and a remote's HEAD symref is only ever a
        // second name for a branch already in this list, so it is noise on every row.
        // "HEAD -> dev" is kept: that one says which branch you are on. "origin/HEAD" is
        // dropped - a second name for a branch already on this row.
        refs: refs
          ? refs.split(',').map((s) => s.trim()).filter(Boolean)
            .filter((r) => !/(^|\/)claude-connector$/.test(r) && !/\/HEAD$/.test(r) && !/^refs\/gitconnector\//.test(r))
          : [],
        // Which side of the sync line this commit sits on.
        unpushed: sync.unpushed.has(sha),
        incoming: sync.incoming.has(sha),
      };
    });
}

/** A cheap fingerprint of every branch ref and its tip - one git call, no per-branch work. */
async function refsSignature(repo) {
  const raw = (await modelOut(repo, [
    'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags', 'refs/stash',
  ])) || '';
  // The coordination registry advances for presence heartbeats even when no source ref
  // moved. Including it invalidated the branch sidebar, history and commit-count caches on
  // every sync, turning an eight-second heartbeat into several unnecessary Git processes.
  return raw.split('\n').filter((line) => {
    const ref = line.split(' ', 1)[0];
    return !/^refs\/heads\/claude-connector$/.test(ref) &&
      !/^refs\/remotes\/[^/]+\/(?:HEAD|claude-connector)$/.test(ref) &&
      !/^refs\/claude-connector\//.test(ref);
  }).join('\n');
}

async function branches(repo, {includePush = false} = {}) {
  const parse = (raw) =>
    (raw || '')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\t'));
  const [refsRaw, remoteVerbose] = await Promise.all([
    // Git calculates tracking counts in-process. Spawning one rev-list per local
    // branch costs hundreds of milliseconds on Windows and used to fan out without
    // a bound in repositories with dozens of branches.
    modelOut(repo, [
      'for-each-ref',
      '--format=%(refname)\t%(refname:short)\t%(objectname:short)\t%(HEAD)\t%(upstream:short)\t%(upstream:track,nobracket)',
      'refs/heads', 'refs/remotes',
    ], { env: { LC_ALL: 'C', LANG: 'C' } }),
    // The fetch URL of each remote, so the sidebar can say which repository a remote points
    // at on hover - and after a migration, tell origin from origin-old at a glance.
    modelOut(repo, ['remote', '-v']),
  ]);
  const remoteUrls = {};
  for (const line of (remoteVerbose || '').split('\n').filter(Boolean)) {
    const [name, rest] = line.split('\t');
    if (name && rest && !(name in remoteUrls)) remoteUrls[name] = displayRemoteUrl(rest);
  }
  const refs = parse(refsRaw);
  const local = refs.filter(([ref]) => ref.startsWith('refs/heads/'))
    .map(([, name, sha, head, upstream, tracking]) => {
      let ahead = 0;
      let behind = 0;
      for (const bit of String(tracking || '').split(',')) {
        const count = /\b(ahead|behind)\s+(\d+)/.exec(bit);
        if (count && count[1] === 'ahead') ahead = parseInt(count[2], 10) || 0;
        if (count && count[1] === 'behind') behind = parseInt(count[2], 10) || 0;
      }
      return { name, sha, current: head === '*', upstream: upstream || null, ahead, behind };
    });
  const remote = refs.filter(([ref]) => ref.startsWith('refs/remotes/'))
    .map(([, name, sha]) => ({ name, sha }))
    // A real remote branch is "<remote>/<branch>". Exclude the remote HEAD symref
    // whose short name is just "<remote>" (no slash) and any "*/HEAD". Also hide the
    // coordination registry branch: it is our own bookkeeping, nobody should check it
    // out or push to it, and `log` already excludes it from the graph.
    .filter((b) => b.name.includes('/') && !b.name.endsWith('/HEAD') && !b.name.endsWith('/claude-connector'));
  return { local, remote, remoteUrls, ...(includePush ? {pushRemotes: pushRemoteInfo(remoteVerbose)} : {}) };
}

async function diff(repo, file, { staged = false, full = false } = {}) {
  const relative = normalizeRepoRelative(file);
  const LIMIT = 400 * 1024;
  // "Is this file tracked?" via ls-files (one cheap index read) instead of a second
  // full `status --untracked-files=all`, which the caller already ran milliseconds ago
  // and which is itself an index.lock writer.
  const tracked = await modelOut(repo, ['ls-files', '--error-unmatch', '--', `:(literal)${relative}`], { allowFailure: true });
  if (tracked === null) {
    const resolved = await resolveWorkingFile(repo, relative);
    if (!resolved.ok) return { binary: true, text: '', error: resolved.error, code: resolved.code };
    // Match the explicit full-diff budget, but never load an ordinary untracked preview
    // synchronously or before checking its size. Generated Unity assets can be gigabytes.
    const max = full ? 128 * 1024 * 1024 : LIMIT;
    if (resolved.stat.size > max) return { untracked: true, text: '', truncated: true, bytes: resolved.stat.size, staged };
    try {
      const read = await readWorkingFileBytes(resolved, { max });
      if (read.buffer.includes(0)) return { binary: true, text: '' };
      return { untracked: true, text: read.buffer.toString('utf8') };
    } catch (error) {
      return { binary: true, text: '', error: error.message, code: error.code };
    }
  }
  const args = ["diff"];
  if (staged) args.push("--cached");
  args.push("--", `:(literal)${relative}`);
  const r = await runGit(repo, args, {
    readOnly: true,
    maxBuffer: full ? 128 * 1024 * 1024 : LIMIT,
  });
  const text = r.ok ? r.stdout : "";
  // Cut it here, not in the renderer.
  //
  // A Unity .asset with a texture baked into it produces megabytes of "0000000...", and
  // the renderer already refused to draw more than a few thousand lines - but only after
  // the whole thing had been produced by git, serialised across the process boundary and
  // split into an array. That is where the freeze was: the work happened in full and then
  // most of it was thrown away.
  // "full" is the person saying they want it anyway, having been told how big it is.
  if (!r.tooLarge && (full || Buffer.byteLength(text, 'utf8') <= LIMIT)) return { text, staged };
  // Nothing of the text is sent when it is over the limit. Half a megabyte of "0000000..."
  // is not a partial answer to "what changed here" - it is the same non-answer, only
  // slower. The size goes instead, so the pane can offer to fetch it on request.
  return {
    text: '', truncated: true,
    // execFile intentionally stops at the cap; this is a lower bound, which is all the
    // renderer needs to explain why it did not allocate/render the complete output.
    bytes: Math.max(LIMIT + 1, Buffer.byteLength(r.stdout || '', 'utf8')),
    staged,
  };
}

/**
 * One file's diff in one commit.
 *
 * A rename needs BOTH paths in the pathspec: limited to the destination alone, git sees
 * a path that did not exist in the parent and reports the whole file as a new addition
 * instead of "renamed, 2 lines changed".
 */
async function commitFileDiff(repo, sha, file, from) {
  const paths = from && from !== file ? [from, file] : [file];
  const r = await runGit(repo, ['diff', '-M', `${sha}~1`, sha, '--', ...paths]);
  if (r.ok) return { text: r.stdout };
  // The very first commit has no parent to diff against.
  const r2 = await runGit(repo, ['show', '--format=', '-M', sha, '--', ...paths]);
  return { text: r2.ok ? r2.stdout : '' };
}

/**
 * The files a commit changed.
 *
 * Uses diff-tree against the FIRST parent rather than `git show`, because `git show`
 * prints nothing at all for a merge commit - which on a team that merges after every
 * sync means the panel was simply empty for the most interesting commits.
 *
 * The status code carries a similarity score for renames and copies ("R100"), so the
 * old `code.length <= 3` test dropped every rename on the floor along with both of its
 * path fields.
 */
async function commitFiles(repo, sha, parents) {
  if (!Array.isArray(parents)) {
    parents = ((await out(repo, ['show', '-s', '--format=%P', sha])) || '').split(' ').filter(Boolean);
  }
  const args = parents.length
    ? ['diff-tree', '-r', '--name-status', '-z', '-M', sha + '^1', sha]
    : ['diff-tree', '-r', '--name-status', '-z', '--root', '-M', '--format=', sha];
  const raw = await out(repo, args);
  const files = [];
  if (!raw) return files;
  const p = raw.split(NUL).filter(Boolean);
  for (let i = 0; i < p.length; i++) {
    const code = p[i];
    if (!/^[A-Z]\d*$/.test(code)) continue;
    if (code[0] === 'R' || code[0] === 'C') {
      const from = p[++i];
      const to = p[++i];
      if (to) files.push({ path: to, from, code: code[0] });
    } else {
      const f = p[++i];
      if (f) files.push({ path: f, code: code[0] });
    }
  }
  return files;
}

/** Full metadata, message body and parents for one commit (the Commit tab). */
async function commitDetail(repo, sha) {
  const F = ['%H', '%h', '%P', '%an', '%ae', '%aI', '%ct', '%cn', '%ce', '%cI', '%D', '%s', '%B'].join(SEP);
  const raw = await out(repo, ['show', '-s', '--format=' + F, sha]);
  if (!raw) return null;
  const f = raw.split(SEP);
  const parentShas = f[2] ? f[2].split(' ').filter(Boolean) : [];
  let parents = parentShas.map((p) => ({ sha: p, short: p.slice(0, 7), subject: '' }));
  if (parentShas.length) {
    const praw = await out(repo, ['log', '--no-walk', '--format=%H' + SEP + '%h' + SEP + '%s', ...parentShas]);
    const bySha = new Map((praw || '').split('\n').filter(Boolean).map((l) => {
      const [s, sh, su] = l.split(SEP);
      return [s, { sha: s, short: sh, subject: su }];
    }));
    parents = parentShas.map((p) => bySha.get(p) || { sha: p, short: p.slice(0, 7), subject: '' });
  }
  // %B is the WHOLE message, subject included. Everything after the first blank line is
  // the description; a single-line message has none, and returning %B verbatim there
  // made the Commit tab print the subject twice.
  const full = f.slice(12).join(SEP) || '';
  const brk = full.indexOf('\n\n');
  const body = brk === -1 ? '' : full.slice(brk + 2).trim();
  return {
    sha: f[0], short: f[1], parents,
    author: f[3], email: f[4], authorDate: f[5], ts: (parseInt(f[6], 10) || 0) * 1000,
    committer: f[7], committerEmail: f[8], commitDate: f[9],
    refs: f[10] ? f[10].split(',').map((s) => s.trim()).filter(Boolean) : [],
    subject: f[11] || '', body,
  };
}

/**
 * Every path in the tree at <sha>, repo-root-relative.
 *
 * --full-tree is mandatory: without it ls-tree is relative to the process cwd and
 * silently returns a subset. -z stops non-ASCII paths coming back octal-escaped.
 */
async function treeFiles(repo, sha) {
  const raw = await out(repo, ['ls-tree', '-r', '-z', '--full-tree', '--name-only', sha]);
  return raw ? raw.split(NUL).filter(Boolean) : [];
}

/** One file's content as of <sha>. Never returns a Buffer across IPC. */
/**
 * A file as bytes, from a commit rather than the working tree.
 *
 * A deleted file is not on disk, so previewing it means reading the version being
 * deleted - which is also the more useful thing to look at: you are deciding whether to
 * remove THAT picture.
 */
async function blobBase64(repo, rev, file, max = 24 * 1024 * 1024) {
  const r = await runGitRaw(repo, ["show", rev + ":" + file], { maxBuffer: max });
  if (r.tooLarge) return { ok: false, tooBig: true };
  if (!r.ok) return { ok: false, error: r.stderr || "not in that commit" };
  return { ok: true, size: r.buf.length, base64: r.buf.toString("base64") };
}

async function fileAtCommit(repo, sha, file) {
  const r = await runGitRaw(repo, ['show', sha + ':' + file]);
  if (r.tooLarge) return { tooLarge: true, text: '' };
  if (!r.ok) return { error: r.stderr || 'not found', text: '' };
  // A NUL byte in the first few KB is the same heuristic git itself uses.
  if (r.buf.subarray(0, 8000).includes(0)) return { binary: true, size: r.buf.length, text: '' };
  return { text: r.buf.toString('utf8'), size: r.buf.length };
}

// ---- mutations -----------------------------------------------------------
/**
 * The whole file with its changes highlighted - a diff whose context is the entire file.
 *
 * Reading a change in isolation is often not enough: what the hunk touches only makes
 * sense next to the code around it. -U with an enormous number turns the diff into the
 * full file, so the renderer draws it with the same +/- colouring it already has.
 *
 * Two limits, both about the reader rather than the machine:
 *   - past REFUSE_LINES the pane is no longer a place anyone reads a file; the answer is
 *     "open it in a real editor", so that is what gets offered instead of text.
 *   - a byte cap catches the binary-ish assets whose "lines" are megabytes of data.
 */
const FULL_REFUSE_LINES = 3000;
async function fullFile(repo, file, { staged = false } = {}) {
  const args = ['diff', '-U999999', '--no-renames'];
  if (staged) args.push('--cached');
  args.push('--', file);
  const r = await runGit(repo, args, { readOnly: true });
  const text = r.ok ? r.stdout : '';
  if (!text) return { text: '', lines: 0, staged };
  if (text.length > 3 * 1024 * 1024) {
    return { refused: true, lines: text.split('\n').length, bytes: text.length, staged };
  }
  // Count what would be drawn: the body, not the git header.
  const body = text.split('\n');
  let start = 0;
  while (start < body.length && !body[start].startsWith('@@')) start++;
  const lines = Math.max(0, body.length - start - 1);
  if (lines > FULL_REFUSE_LINES) return { refused: true, lines, staged };
  return { text, lines, staged };
}

// A textarea is intentionally used for the built-in editor: unlike a DOM row per line it
// stays responsive for ordinary Unity YAML files. These caps cover scripts, .meta files,
// prefabs and most scenes, while keeping generated assets from being copied several times
// across Electron IPC and freezing the window.
const WORKING_FILE_MAX_BYTES = 2 * 1024 * 1024;
const WORKING_FILE_MAX_LINES = 50000;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

function workingFileFailure(reason, code, error, extra = {}) {
  return { ok: false, editable: false, reason, code, error, ...extra };
}

function isInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Resolve one existing working-tree path without ever following it outside the repository.
 *
 * A lexical `path.join(repo, file)` check is not sufficient: a directory inside the repo can
 * be a junction/symlink to somewhere else. We check both the lexical path (to reject `..`)
 * and the real path (to reject such an escape), and reject a symlink as the selected file.
 */
async function resolveWorkingFile(repo, file, requestContext = null) {
  const repoInput = typeof repo === 'string' ? repo : '';
  const fileInput = typeof file === 'string' ? file : '';
  if (!repoInput || !fileInput || fileInput.includes('\0')) {
    return workingFileFailure('invalid-path', 'INVALID_PATH', 'A repository-relative file path is required.');
  }
  // `C:foo` is drive-relative rather than absolute on Windows, but must not be interpreted
  // relative to the repository. Leading slash/backslash also catches UNC/rooted paths on
  // every platform, including when tests run on POSIX.
  if (path.isAbsolute(fileInput) || /^[a-zA-Z]:/.test(fileInput) || /^[\\/]/.test(fileInput)) {
    return workingFileFailure(
      'invalid-path', 'INVALID_PATH', 'Only repository-relative file paths can be edited.'
    );
  }
  if (fileInput.replace(/\\/g, '/').split('/').some((part) => part === '.' || part === '..')) {
    return workingFileFailure(
      'invalid-path', 'INVALID_PATH', 'Relative path traversal is not allowed in the built-in editor.'
    );
  }
  if (process.platform === 'win32' && fileInput.includes(':')) {
    return workingFileFailure(
      'invalid-path', 'INVALID_PATH', 'Windows alternate data streams cannot be edited here.'
    );
  }

  try { normalizeRepoRelative(fileInput); }
  catch (error) {
    return workingFileFailure(
      error.code === 'REPOSITORY_INTERNAL' ? 'repository-internal' : 'invalid-path',
      error.code || 'INVALID_PATH', error.message
    );
  }

  const root = path.resolve(repoInput);
  const target = path.resolve(root, fileInput);
  if (!isInside(root, target) || target === root) {
    return workingFileFailure(
      'outside-repository', 'OUTSIDE_REPOSITORY', 'The selected file is outside the repository.'
    );
  }
  const lexicalPath = path.relative(root, target).split(path.sep).join('/');
  const firstPart = lexicalPath.split('/')[0].toLowerCase();
  if (firstPart === '.git' || firstPart === '.claude-connector') {
    return workingFileFailure(
      'repository-internal', 'REPOSITORY_INTERNAL', 'Git administrative files cannot be edited here.'
    );
  }

  let realRoot;
  try {
    let rootInfo;
    if (requestContext) {
      if (requestContext.root !== root) {
        requestContext.root = root;
        requestContext.rootInfo = null;
        requestContext.components = new Map();
      }
      if (!requestContext.rootInfo) {
        requestContext.rootInfo = (async () => {
          const resolvedRoot = await fsp.realpath(root);
          return { realRoot: resolvedRoot, rootStat: await fsp.stat(resolvedRoot) };
        })();
      }
      rootInfo = await requestContext.rootInfo;
    } else {
      realRoot = await fsp.realpath(root);
      rootInfo = { realRoot, rootStat: await fsp.stat(realRoot) };
    }
    realRoot = rootInfo.realRoot;
    const rootStat = rootInfo.rootStat;
    if (!rootStat.isDirectory()) {
      return workingFileFailure(
        'invalid-repository', 'INVALID_REPOSITORY', 'The repository path is not a directory.'
      );
    }
  } catch (err) {
    return workingFileFailure(
      'invalid-repository',
      'INVALID_REPOSITORY',
      err && err.code === 'ENOENT' ? 'The repository no longer exists.' : `Cannot open the repository: ${err.message}`
    );
  }

  let realTarget;
  let stat;
  try {
    // A parent junction can redirect an innocent-looking child path. Even when it points
    // back inside this repository, editing through an alias makes status/coordination refer
    // to a different path than the bytes changed, so reject every reparse/symlink component.
    let cursor = root;
    const components = path.relative(root, target).split(path.sep).filter(Boolean);
    let targetLstat = null;
    for (let index = 0; index < components.length; index++) {
      const part = components[index];
      cursor = path.join(cursor, part);
      const isTarget = index === components.length - 1;
      let component;
      if (!isTarget && requestContext) {
        const componentKey = process.platform === 'win32' ? cursor.toLowerCase() : cursor;
        let pending = requestContext.components.get(componentKey);
        if (!pending) {
          pending = fsp.lstat(cursor);
          requestContext.components.set(componentKey, pending);
        }
        component = await pending;
      } else {
        component = await fsp.lstat(cursor);
      }
      if (component.isSymbolicLink()) {
        return workingFileFailure(
          'symlink', 'SYMLINK', 'Symbolic links and junctions cannot be edited in the built-in editor.'
        );
      }
      if (isTarget) targetLstat = component;
    }
    const lst = targetLstat || await fsp.lstat(target);
    if (lst.isSymbolicLink()) {
      return workingFileFailure(
        'symlink', 'SYMLINK', 'Symbolic links cannot be edited in the built-in editor.'
      );
    }
    realTarget = await fsp.realpath(target);
    if (!isInside(realRoot, realTarget)) {
      return workingFileFailure(
        'outside-repository', 'OUTSIDE_REPOSITORY', 'The selected file resolves outside the repository.'
      );
    }
    stat = await fsp.stat(realTarget);
    if (!stat.isFile()) {
      return workingFileFailure('not-file', 'NOT_FILE', 'Only regular files can be edited.');
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return workingFileFailure('missing', 'FILE_MISSING', 'The file no longer exists in the working tree.');
    }
    return workingFileFailure('read-failed', 'READ_FAILED', `Cannot open the file: ${err.message}`);
  }

  return {
    ok: true,
    root,
    realRoot,
    target,
    realTarget,
    stat,
    // Coordination and git status use forward-slash repository paths even on Windows.
    path: lexicalPath,
  };
}

// A fixed-size descriptor read cannot follow a replaced file or allocate an unbounded
// buffer when another program grows the file after the editor's initial stat.
async function readWorkingFileBytes(resolved, { signal, max = WORKING_FILE_MAX_BYTES } = {}) {
  const checkAborted = () => {
    if (signal && signal.aborted) throw Object.assign(new Error('read cancelled'), { name: 'AbortError' });
  };
  const changed = () => Object.assign(new Error('The file changed while reading. Reload it and try again.'), { code: 'FILE_CHANGED' });
  checkAborted();
  const handle = await fsp.open(resolved.realTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    checkAborted();
    const stat = await handle.stat();
    if (!stat.isFile()) throw changed();
    if (stat.size > max) throw Object.assign(new Error('The file grew beyond the safe editor limit.'), { code: 'FILE_TOO_LARGE' });
    const canonical = await fsp.realpath(resolved.target);
    const latest = await fsp.lstat(resolved.target);
    if (latest.isSymbolicLink() || canonical !== resolved.realTarget ||
        stat.dev !== resolved.stat.dev || stat.ino !== resolved.stat.ino ||
        latest.dev !== stat.dev || latest.ino !== stat.ino) throw changed();
    const buffer = Buffer.alloc(Math.min(stat.size + 1, max + 1));
    let length = 0;
    while (length < buffer.length) {
      checkAborted();
      const { bytesRead } = await handle.read(buffer, length, Math.min(64 * 1024, buffer.length - length), length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    checkAborted();
    const after = await handle.stat();
    if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw changed();
    return { buffer: buffer.subarray(0, length), stat };
  } finally { await handle.close(); }
}

function workingFileSnapshot(buf) {
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;
}

function lineEndingStyle(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 13) {
      if (text.charCodeAt(i + 1) === 10) { crlf++; i++; }
      else cr++;
    } else if (text.charCodeAt(i) === 10) {
      lf++;
    }
  }
  const kinds = Number(crlf > 0) + Number(lf > 0) + Number(cr > 0);
  if (kinds > 1) return { mixed: true, eol: '\n' };
  if (crlf > 0) return { mixed: false, eol: '\r\n' };
  if (cr > 0) return { mixed: false, eol: '\r' };
  return { mixed: false, eol: '\n' };
}

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function editorLineCount(text) {
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

/** Smallest current-file line range changed by replacing `before` with `after`. */
function workingFileEditRange(before, after) {
  const a = normalizeNewlines(before).split('\n');
  const b = normalizeNewlines(after).split('\n');
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  if (prefix >= a.length && prefix >= b.length) return null;
  let oldEnd = a.length - 1;
  let newEnd = b.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && a[oldEnd] === b[newEnd]) {
    oldEnd--;
    newEnd--;
  }
  // An insertion owns the line immediately before/at its landing point, matching the
  // Claude edit hook's coordinate rule so both editor routes reach the same verdict.
  return { s: prefix + 1, e: Math.max(prefix + 1, oldEnd + 1) };
}

function decodeWorkingFile(buf) {
  if (buf.includes(0)) {
    return workingFileFailure('binary', 'BINARY_FILE', 'Binary files cannot be edited as text.', {
      size: buf.length,
    });
  }
  const bom = buf.length >= UTF8_BOM.length && buf.subarray(0, UTF8_BOM.length).equals(UTF8_BOM);
  const body = bom ? buf.subarray(UTF8_BOM.length) : buf;
  let decoded;
  try {
    decoded = STRICT_UTF8.decode(body);
  } catch {
    return workingFileFailure(
      'encoding',
      'UNSUPPORTED_ENCODING',
      'The file is not valid UTF-8 and cannot be saved safely by the built-in editor.',
      { size: buf.length }
    );
  }
  const endings = lineEndingStyle(decoded);
  if (endings.mixed) {
    return workingFileFailure(
      'mixed-newlines',
      'MIXED_NEWLINES',
      'The file mixes line-ending formats and cannot be normalized silently.',
      { size: buf.length }
    );
  }
  const eol = endings.eol;
  const text = normalizeNewlines(decoded);
  const lines = editorLineCount(text);
  if (lines > WORKING_FILE_MAX_LINES) {
    return workingFileFailure(
      'too-many-lines',
      'TOO_MANY_LINES',
      `The file has ${lines} lines; the built-in editor limit is ${WORKING_FILE_MAX_LINES}.`,
      { size: buf.length, lines, maxLines: WORKING_FILE_MAX_LINES }
    );
  }
  return { ok: true, text, bom, eol, finalNewline: text.endsWith('\n'), lines };
}

async function readWorkingFile(repo, file) {
  const resolved = await resolveWorkingFile(repo, file);
  if (!resolved.ok) return resolved;
  if (resolved.stat.size > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure(
      'too-large',
      'FILE_TOO_LARGE',
      `The file is ${resolved.stat.size} bytes; the built-in editor limit is ${WORKING_FILE_MAX_BYTES}.`,
      { path: resolved.path, size: resolved.stat.size, maxBytes: WORKING_FILE_MAX_BYTES }
    );
  }

  let buf;
  let latestStat = resolved.stat;
  try {
    const read = await readWorkingFileBytes(resolved);
    buf = read.buffer;
    latestStat = read.stat;
  } catch (err) {
    return workingFileFailure('read-failed', 'READ_FAILED', `Cannot read the file: ${err.message}`, {
      path: resolved.path,
    });
  }
  // Size can change between stat and read. Apply the cap to the bytes actually retained.
  if (buf.length > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure(
      'too-large',
      'FILE_TOO_LARGE',
      `The file is ${buf.length} bytes; the built-in editor limit is ${WORKING_FILE_MAX_BYTES}.`,
      { path: resolved.path, size: buf.length, maxBytes: WORKING_FILE_MAX_BYTES }
    );
  }
  const decoded = decodeWorkingFile(buf);
  if (!decoded.ok) return { ...decoded, path: resolved.path };
  return {
    ok: true,
    editable: true,
    path: resolved.path,
    text: decoded.text,
    snapshot: workingFileSnapshot(buf),
    encoding: 'utf8',
    bom: decoded.bom,
    eol: decoded.eol,
    finalNewline: decoded.finalNewline,
    size: buf.length,
    lines: decoded.lines,
    mtimeMs: latestStat.mtimeMs,
    maxBytes: WORKING_FILE_MAX_BYTES,
    maxLines: WORKING_FILE_MAX_LINES,
  };
}

// Ctrl+click is deliberately scoped to changed C# files supplied by the renderer. This is a
// bounded declaration index, not a background project indexer: no Library/Packages walk, no
// Roslyn process, and no retained source text after the answer has been built.
const WORKING_SYMBOL_FILE_LIMIT = 200;
const WORKING_SYMBOL_FILE_BYTES = 768 * 1024;
const WORKING_SYMBOL_TOTAL_BYTES = 16 * 1024 * 1024;
const WORKING_SYMBOL_MATCH_LIMIT = 12;
const WORKING_SYMBOL_DEFINITIONS_PER_FILE = 512;
const WORKING_SYMBOL_CACHE_LIMIT = 96;
const WORKING_SYMBOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const WORKING_SYMBOL_ACTIVE_LIMIT = 2;
const workingSymbolCache = new Map();
const workingSymbolCachePins = new Map();
const workingSymbolSearchQueues = new Map();
const workingSymbolGlobalWaiters = [];
let workingSymbolActiveScans = 0;

function cancelledWorkingSymbol(symbol, scanned = 0) {
  return { ok: true, symbol, matches: [], scanned, limited: true, cancelled: true };
}

function workingSymbolToken() {
  const listeners = new Set();
  const controller = new AbortController();
  return {
    cancelled: false,
    signal: controller.signal,
    onCancel(listener) {
      if (this.cancelled) listener();
      else listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel() {
      if (this.cancelled) return;
      this.cancelled = true;
      controller.abort();
      for (const listener of [...listeners]) listener();
      listeners.clear();
    },
  };
}

function pumpWorkingSymbolScans() {
  // Cancelled waiters are physically removed even while both slots are occupied. Leaving
  // settled closures behind a busy head would turn repeated cancellation into a small but
  // unbounded queue until a slow filesystem call finally returned.
  for (let index = workingSymbolGlobalWaiters.length - 1; index >= 0; index--) {
    const waiter = workingSymbolGlobalWaiters[index];
    if (!waiter.settled && !waiter.token.cancelled) continue;
    workingSymbolGlobalWaiters.splice(index, 1);
    if (!waiter.settled) { waiter.settled = true; waiter.resolve(null); }
  }
  while (workingSymbolActiveScans < WORKING_SYMBOL_ACTIVE_LIMIT && workingSymbolGlobalWaiters.length) {
    const waiter = workingSymbolGlobalWaiters.shift();
    if (waiter.settled || waiter.token.cancelled) {
      if (!waiter.settled) { waiter.settled = true; waiter.resolve(null); }
      continue;
    }
    waiter.settled = true;
    waiter.stopListening();
    workingSymbolActiveScans++;
    let released = false;
    waiter.resolve(() => {
      if (released) return;
      released = true;
      workingSymbolActiveScans--;
      pumpWorkingSymbolScans();
    });
  }
}

function acquireWorkingSymbolScan(token) {
  if (token.cancelled) return Promise.resolve(null);
  return new Promise((resolve) => {
    const waiter = { token, resolve, settled: false, stopListening: () => {} };
    waiter.stopListening = token.onCancel(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      const index = workingSymbolGlobalWaiters.indexOf(waiter);
      if (index >= 0) workingSymbolGlobalWaiters.splice(index, 1);
      waiter.stopListening();
      resolve(null);
      pumpWorkingSymbolScans();
    });
    workingSymbolGlobalWaiters.push(waiter);
    pumpWorkingSymbolScans();
  });
}

/** One running search and only the newest pending request per repository. Superseded pending
 * payloads resolve immediately, so a burst cannot retain many editor strings while waiting. */
function scheduleWorkingSymbolSearch(repo, symbol, task) {
  const key = workingSymbolCacheKey(repo);
  let state = workingSymbolSearchQueues.get(key);
  if (!state) {
    state = { running: false, scheduled: false, activeToken: null, pending: null };
    workingSymbolSearchQueues.set(key, state);
  }
  return new Promise((resolve, reject) => {
    if (state.pending) {
      const stale = state.pending;
      state.pending = null;
      stale.task = null;
      stale.resolve(cancelledWorkingSymbol(stale.symbol));
    }
    if (state.activeToken) state.activeToken.cancel();
    state.pending = { symbol, task, resolve, reject };
    if (state.running || state.scheduled) return;
    state.scheduled = true;
    queueMicrotask(async () => {
      state.scheduled = false;
      if (state.running) return;
      state.running = true;
      try {
        while (state.pending) {
          const job = state.pending;
          state.pending = null;
          const token = workingSymbolToken();
          state.activeToken = token;
          try {
            const release = await acquireWorkingSymbolScan(token);
            if (!release) job.resolve(cancelledWorkingSymbol(job.symbol));
            else {
              try { job.resolve(await job.task(() => token.cancelled, token.signal)); }
              finally { release(); }
            }
          } catch (err) {
            job.reject(err);
          } finally {
            job.task = null;
            if (state.activeToken === token) state.activeToken = null;
          }
        }
      } finally {
        state.running = false;
        if (workingSymbolSearchQueues.get(key) === state) workingSymbolSearchQueues.delete(key);
      }
    });
  });
}

function cancelWorkingSymbolSearch(repo) {
  const key = workingSymbolCacheKey(repo);
  const state = workingSymbolSearchQueues.get(key);
  if (!state) return { ok: true, cancelled: false };
  let cancelled = false;
  if (state.pending) {
    const stale = state.pending;
    state.pending = null;
    stale.task = null;
    stale.resolve(cancelledWorkingSymbol(stale.symbol));
    cancelled = true;
  }
  if (state.activeToken) {
    state.activeToken.cancel();
    cancelled = true;
  }
  return { ok: true, cancelled };
}

function workingDefinitionPrefix(prefix, symbol, file, knownTypes) {
  let value = String(prefix || '').trim();
  const boundary = Math.max(value.lastIndexOf('{'), value.lastIndexOf('}'), value.lastIndexOf(';'));
  if (boundary >= 0) value = value.slice(boundary + 1).trim();
  while (/^\[[^\]\r\n]*\]\s*/.test(value)) value = value.replace(/^\[[^\]\r\n]*\]\s*/, '');
  // A constructor can legally omit access modifiers. A method cannot otherwise share its
  // enclosing file/class name, so this does not turn ordinary invocations into declarations.
  const isKnownType = () => path.basename(file, path.extname(file)) === symbol ||
    (knownTypes && knownTypes.has(symbol));
  if (!value) return isKnownType();
  if (/[=;{}"']/.test(value)) return false;
  if (/^(?:return|await|throw|yield|if|for|foreach|while|switch|catch|using|lock|nameof|typeof)\b/.test(value)) {
    return false;
  }
  const modifier = /^(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|new|partial|unsafe|readonly|ref)\b\s*/;
  let sawNew = false;
  while (modifier.test(value)) value = value.replace(modifier, '');
  sawNew = /(?:^|\s)new(?:\s|$)/.test(String(prefix || ''));
  if (!value) return !sawNew && isKnownType();
  // Explicit interface implementations put the interface qualifier immediately before the
  // method name: `void IFoo.Run()`. Strip that qualifier and validate the return type.
  const explicitInterface = /^(.+?)\s+[A-Za-z_][A-Za-z0-9_.:<>,?]*\.$/.exec(value);
  if (explicitInterface) value = explicitInterface[1].trim();
  if (/^\([^()]+\)$/.test(value)) return true; // tuple return type
  if (/[.?!)]\s*$/.test(value)) return false;
  if (value === 'function') return true;
  if (value.includes('(')) return false;
  return /^[A-Za-z_][A-Za-z0-9_:<>\[\],?.]*(?:\s*[<>\[\],?.]\s*[A-Za-z0-9_:<>\[\],?.]*)*$/.test(value);
}

/** Mask strings/comments with spaces so match columns stay exact and examples in comments do
 * not become navigation targets. Verbatim/raw strings and block comments carry across lines. */
function maskCsharpDefinitionLine(line, state) {
  const chars = line.split(''); // preserve UTF-16 offsets used by textarea.selectionStart
  const blank = (at, count = 1) => {
    for (let i = at; i < Math.min(chars.length, at + count); i++) chars[i] = ' ';
  };
  let i = 0;
  while (i < chars.length) {
    if (state.mode === 'block') {
      if (line.startsWith('*/', i)) { blank(i, 2); state.mode = ''; i += 2; }
      else { blank(i); i++; }
      continue;
    }
    if (state.mode === 'raw') {
      const close = '"'.repeat(state.rawQuotes || 3);
      if (line.startsWith(close, i)) { blank(i, close.length); state.mode = ''; i += close.length; }
      else { blank(i); i++; }
      continue;
    }
    if (state.mode === 'verbatim') {
      if (line[i] === '"' && line[i + 1] === '"') { blank(i, 2); i += 2; continue; }
      if (line[i] === '"') { blank(i); state.mode = ''; i++; continue; }
      blank(i); i++;
      continue;
    }
    if (state.mode === 'string') {
      const c = line[i];
      blank(i);
      if (c === '\\' && i + 1 < chars.length) { blank(i + 1); i += 2; continue; }
      if (c === state.quote) state.mode = '';
      i++;
      continue;
    }

    if (line.startsWith('//', i)) {
      blank(i, chars.length - i);
      break;
    }
    if (line.startsWith('/*', i)) {
      blank(i, 2); state.mode = 'block'; i += 2; continue;
    }
    const verbatimPrefix = line.startsWith('$@"', i) || line.startsWith('@$"', i) ? 3
      : line.startsWith('@"', i) ? 2 : 0;
    if (verbatimPrefix) {
      blank(i, verbatimPrefix); state.mode = 'verbatim'; i += verbatimPrefix; continue;
    }
    let rawStart = i;
    if (line[i] === '$') rawStart++;
    let rawQuotes = 0;
    while (line[rawStart + rawQuotes] === '"') rawQuotes++;
    if (rawQuotes >= 3) {
      blank(i, rawStart - i + rawQuotes);
      state.mode = 'raw';
      state.rawQuotes = rawQuotes;
      i = rawStart + rawQuotes;
      continue;
    }
    if (line[i] === '"' || line[i] === "'") {
      state.mode = 'string';
      state.quote = line[i];
      blank(i);
      i++;
      continue;
    }
    i++;
  }
  return chars.join('');
}

function collectCsharpDefinitions(text, file) {
  const definitions = [];
  const state = { mode: '', quote: '', rawQuotes: 0 };
  const candidate = /\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>\r\n]+>\s*)?\(/g;
  let previous = '';
  const knownTypes = new Set([path.basename(file, path.extname(file))]);
  const typeDeclaration = /\b(?:class|struct|record(?:\s+(?:class|struct))?)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  const lines = normalizeNewlines(String(text || '')).split('\n');
  for (let index = 0; index < lines.length; index++) {
    const code = maskCsharpDefinitionLine(lines[index], state);
    typeDeclaration.lastIndex = 0;
    let declaredType;
    while ((declaredType = typeDeclaration.exec(code))) knownTypes.add(declaredType[1]);
    candidate.lastIndex = 0;
    let match;
    while ((match = candidate.exec(code))) {
      const prefix = code.slice(0, match.index).trim() || previous;
      if (!workingDefinitionPrefix(prefix, match[1], file, knownTypes)) continue;
      definitions.push({
        symbol: match[1],
        file,
        line: index + 1,
        column: match.index + 1,
        preview: lines[index].trim().slice(0, 120),
      });
      if (definitions.length >= WORKING_SYMBOL_DEFINITIONS_PER_FILE) {
        definitions.truncated = true;
        return definitions;
      }
    }
    const trimmed = code.trim();
    if (trimmed) previous = trimmed;
  }
  return definitions;
}

function workingSymbolCacheKey(realPath) {
  const resolved = path.resolve(realPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function cachedWorkingDefinitions(resolved) {
  const key = workingSymbolCacheKey(resolved.realTarget);
  const entry = workingSymbolCache.get(key);
  if (!entry) return null;
  if (entry.size !== resolved.stat.size || entry.mtimeMs !== resolved.stat.mtimeMs ||
      entry.ctimeMs !== resolved.stat.ctimeMs) {
    workingSymbolCache.delete(key);
    return null;
  }
  workingSymbolCache.delete(key);
  workingSymbolCache.set(key, entry);
  entry.definitions.snapshot = entry.snapshot || '';
  return entry.definitions;
}

function pinWorkingSymbolCacheKey(budget, key) {
  if (!budget || budget.pinnedCacheKeys.has(key)) return;
  budget.pinnedCacheKeys.add(key);
  workingSymbolCachePins.set(key, (workingSymbolCachePins.get(key) || 0) + 1);
}

function pinWorkingSymbolCandidates(repo, files, budget) {
  const candidates = new Set(files.map((file) =>
    workingSymbolCacheKey(path.resolve(repo, file))));
  for (const [key, entry] of workingSymbolCache) {
    if (candidates.has(entry.targetKey)) pinWorkingSymbolCacheKey(budget, key);
  }
}

function releaseWorkingSymbolCachePins(budget) {
  for (const key of budget.pinnedCacheKeys) {
    const count = (workingSymbolCachePins.get(key) || 0) - 1;
    if (count > 0) workingSymbolCachePins.set(key, count);
    else workingSymbolCachePins.delete(key);
  }
  budget.pinnedCacheKeys.clear();
}

function rememberWorkingDefinitions(resolved, stat, definitions, budget) {
  const key = workingSymbolCacheKey(resolved.realTarget);
  const existed = workingSymbolCache.delete(key);
  if (!existed && workingSymbolCache.size >= WORKING_SYMBOL_CACHE_LIMIT) {
    let victim = '';
    for (const candidate of workingSymbolCache.keys()) {
      if (!workingSymbolCachePins.has(candidate)) { victim = candidate; break; }
    }
    // A bulk scan must not evict the useful entries it is about to revisit. The new index is
    // still used for this answer; it simply is not admitted when every cache slot is pinned.
    if (!victim) return;
    workingSymbolCache.delete(victim);
  }
  workingSymbolCache.set(key, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    targetKey: workingSymbolCacheKey(resolved.target),
    snapshot: definitions.snapshot || '',
    definitions,
  });
  pinWorkingSymbolCacheKey(budget, key);
}

async function definitionsForWorkingFile(repo, file, budget, cancelled, resolveContext, signal) {
  const resolved = await resolveWorkingFile(repo, file, resolveContext);
  if (!resolved.ok) return [];
  if (cancelled()) return [];
  if (resolved.stat.size > WORKING_SYMBOL_FILE_BYTES) {
    workingSymbolCache.delete(workingSymbolCacheKey(resolved.realTarget));
    budget.limited = true;
    return [];
  }
  const cached = cachedWorkingDefinitions(resolved);
  if (cached) {
    if (cached.truncated) budget.limited = true;
    return cached;
  }
  if (budget.bytes + resolved.stat.size > WORKING_SYMBOL_TOTAL_BYTES) {
    budget.limited = true;
    return [];
  }
  budget.bytes += resolved.stat.size;
  let buf;
  let stat;
  try {
    const read = await readWorkingFileBytes(resolved, { signal, max: WORKING_SYMBOL_FILE_BYTES });
    buf = read.buffer;
    if (cancelled()) return [];
    stat = read.stat;
  } catch {
    return [];
  }
  if (cancelled()) return [];
  if (buf.length > WORKING_SYMBOL_FILE_BYTES || buf.includes(0)) return [];
  const body = buf.length >= UTF8_BOM.length && buf.subarray(0, UTF8_BOM.length).equals(UTF8_BOM)
    ? buf.subarray(UTF8_BOM.length)
    : buf;
  let text;
  try {
    text = STRICT_UTF8.decode(body);
  } catch {
    return [];
  }
  if (cancelled()) return [];
  const definitions = collectCsharpDefinitions(text, resolved.path);
  definitions.snapshot = workingFileSnapshot(buf);
  if (definitions.truncated) budget.limited = true;
  // Cache only an index and only when the bytes still match the metadata we just observed.
  // A write racing this read still produces a usable one-shot answer but never a stale cache.
  if (stat.size === buf.length &&
      stat.size === resolved.stat.size &&
      stat.mtimeMs === resolved.stat.mtimeMs &&
      stat.ctimeMs === resolved.stat.ctimeMs) {
    rememberWorkingDefinitions(resolved, stat, definitions, budget);
  }
  return definitions;
}

async function findWorkingSymbol(repo, symbol, files, {
  currentFile = '', currentText, expectedSnapshot = '', scopeLimited = false,
} = {}) {
  if (!WORKING_SYMBOL_NAME_RE.test(String(symbol || ''))) {
    return { ok: false, code: 'INVALID_SYMBOL', matches: [], scanned: 0 };
  }
  const input = Array.isArray(files) ? files : [];
  const unique = [];
  const seen = new Set();
  for (const candidate of input) {
    if (typeof candidate !== 'string' || !/\.cs$/i.test(candidate)) continue;
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
    if (unique.length >= WORKING_SYMBOL_FILE_LIMIT) break;
  }
  return scheduleWorkingSymbolSearch(repo, symbol, async (cancelled, signal) => {
    const matches = [];
    const budget = {
      bytes: 0,
      limited: !!scopeLimited || input.length > unique.length,
      pinnedCacheKeys: new Set(),
    };
    const resolveContext = {};
    let scanned = 0;
    pinWorkingSymbolCandidates(repo, unique, budget);
    try {
      if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
      const currentKey = process.platform === 'win32'
        ? String(currentFile || '').toLowerCase()
        : String(currentFile || '');
      const currentIndex = unique.findIndex((file) =>
        (process.platform === 'win32' ? file.toLowerCase() : file) === currentKey);
      if (currentIndex >= 0) {
        const [safeCurrent] = unique.splice(currentIndex, 1);
        if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
        const bytes = typeof currentText === 'string' ? Buffer.byteLength(currentText, 'utf8') : Infinity;
        if (typeof currentText === 'string' && bytes <= WORKING_SYMBOL_FILE_BYTES && !currentText.includes('\0')) {
          const resolved = await resolveWorkingFile(repo, safeCurrent, resolveContext);
          if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
          if (resolved.ok) {
            scanned++;
            budget.bytes += bytes;
            const currentDefinitions = collectCsharpDefinitions(currentText, resolved.path);
            if (currentDefinitions.truncated) budget.limited = true;
            for (const definition of currentDefinitions) {
              if (definition.symbol === symbol) matches.push(definition);
              if (matches.length >= WORKING_SYMBOL_MATCH_LIMIT) break;
            }
          }
        } else if (typeof currentText !== 'string' &&
          /^sha256:[a-f0-9]{64}$/.test(String(expectedSnapshot || ''))) {
          const currentDefinitions = await definitionsForWorkingFile(
            repo, safeCurrent, budget, cancelled, resolveContext, signal).catch(() => []);
          if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
          scanned++;
          if (currentDefinitions.snapshot === expectedSnapshot) {
            for (const definition of currentDefinitions) {
              if (definition.symbol === symbol) matches.push(definition);
              if (matches.length >= WORKING_SYMBOL_MATCH_LIMIT) break;
            }
          } else {
            // The clean textarea belongs to the snapshot it opened. If Unity/Rider changed
            // the disk file meanwhile, never apply new disk coordinates to the old buffer.
            budget.limited = true;
          }
        } else {
          budget.limited = true;
        }
      }
      if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
      const concurrency = 6;
      for (let offset = 0; offset < unique.length && matches.length < WORKING_SYMBOL_MATCH_LIMIT; offset += concurrency) {
        if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
        const batch = unique.slice(offset, offset + concurrency);
        const definitions = await Promise.all(batch.map((file) =>
          definitionsForWorkingFile(repo, file, budget, cancelled, resolveContext, signal).catch(() => [])));
        if (cancelled()) return cancelledWorkingSymbol(symbol, scanned);
        scanned += batch.length;
        for (const list of definitions) {
          for (const definition of list) {
            if (definition.symbol === symbol) matches.push(definition);
            if (matches.length >= WORKING_SYMBOL_MATCH_LIMIT) break;
          }
          if (matches.length >= WORKING_SYMBOL_MATCH_LIMIT) break;
        }
        // Give Electron's main loop a turn between disk batches so window events stay prompt.
        if (offset + concurrency < unique.length) await new Promise((resolve) => setImmediate(resolve));
      }
      return {
        ok: true,
        symbol,
        matches,
        scanned,
        limited: budget.limited || matches.length >= WORKING_SYMBOL_MATCH_LIMIT,
      };
    } finally {
      releaseWorkingSymbolCachePins(budget);
    }
  });
}

function encodeWorkingFile(text, eol, bom) {
  const lf = normalizeNewlines(text);
  const withEol = eol === '\n' ? lf : lf.replace(/\n/g, eol);
  const body = Buffer.from(withEol, 'utf8');
  return bom ? Buffer.concat([UTF8_BOM, body]) : body;
}

/** Build an editor response from bytes we actually compared or wrote, never from a later
 * re-read whose contents may belong to Unity/Rider while the promise is resolving. */
function workingFileSuccess(resolved, decoded, text, snapshot, size, mtimeMs, written) {
  return {
    ok: true,
    editable: true,
    path: resolved.path,
    text,
    snapshot,
    encoding: 'utf8',
    bom: decoded.bom,
    eol: decoded.eol,
    finalNewline: text.endsWith('\n'),
    size,
    lines: editorLineCount(text),
    mtimeMs,
    maxBytes: WORKING_FILE_MAX_BYTES,
    maxLines: WORKING_FILE_MAX_LINES,
    written,
  };
}

/**
 * Save one working-tree text file with optimistic concurrency and an atomic replacement.
 *
 * `expectedSnapshot` is the SHA-256 of the bytes that were opened. The file is checked once
 * before preparing the temp file and again immediately before rename, so an IDE/Unity save
 * cannot silently be overwritten by a stale editor tab. EOL and BOM come from the current
 * bytes rather than renderer input.
 */
async function writeWorkingFile(repo, file, {
  text, expectedSnapshot, snapshot, token, editGuard = null,
} = {}) {
  if (typeof text !== 'string') {
    return workingFileFailure('invalid-text', 'INVALID_TEXT', 'Text content is required.');
  }
  // Refuse before newline normalization creates another large string. The final encoded
  // size is checked again after restoring CRLF, which can add one byte per line.
  const submittedBytes = Buffer.byteLength(text, 'utf8');
  if (text.length > WORKING_FILE_MAX_BYTES || submittedBytes > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure(
      'too-large', 'FILE_TOO_LARGE', 'The edited file is too large for the built-in editor.', {
        size: submittedBytes, maxBytes: WORKING_FILE_MAX_BYTES,
      }
    );
  }
  if (text.includes('\0')) {
    return workingFileFailure('invalid-text', 'BINARY_TEXT', 'Text saved by the built-in editor cannot contain NUL bytes.');
  }
  // The aliases make the service safe for an older renderer during a staged update; new
  // callers use expectedSnapshot exclusively.
  const wantedSnapshot = [expectedSnapshot, snapshot, token].find((v) => typeof v === 'string' && v);
  if (!wantedSnapshot) {
    return workingFileFailure('missing-snapshot', 'MISSING_SNAPSHOT', 'Reload the file before saving it.');
  }
  const normalizedText = normalizeNewlines(text);
  const lines = editorLineCount(normalizedText);
  if (lines > WORKING_FILE_MAX_LINES) {
    return workingFileFailure(
      'too-many-lines',
      'TOO_MANY_LINES',
      `The edited file has ${lines} lines; the built-in editor limit is ${WORKING_FILE_MAX_LINES}.`,
      { lines, maxLines: WORKING_FILE_MAX_LINES }
    );
  }

  const resolved = await resolveWorkingFile(repo, file);
  if (!resolved.ok) return resolved;
  if (resolved.stat.size > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure('too-large', 'FILE_TOO_LARGE', 'The file became too large to save safely.', {
      path: resolved.path, size: resolved.stat.size, maxBytes: WORKING_FILE_MAX_BYTES,
    });
  }

  let current;
  try {
    current = (await readWorkingFileBytes(resolved)).buffer;
  } catch (err) {
    return workingFileFailure(
      'read-failed', 'READ_FAILED', `Cannot re-read the file before saving: ${err.message}`, {
        path: resolved.path,
      }
    );
  }
  const currentSnapshot = workingFileSnapshot(current);
  if (currentSnapshot !== wantedSnapshot) {
    return workingFileFailure('stale', 'STALE_FILE', 'The file changed on disk. Reload it before saving.', {
      conflict: true,
      stale: true,
      path: resolved.path,
      currentSnapshot,
    });
  }
  const decoded = decodeWorkingFile(current);
  if (!decoded.ok) return { ...decoded, path: resolved.path };
  const editRange = workingFileEditRange(decoded.text, normalizedText);
  const output = encodeWorkingFile(normalizedText, decoded.eol, decoded.bom);
  if (output.length > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure(
      'too-large',
      'FILE_TOO_LARGE',
      `The edited file is ${output.length} bytes; the built-in editor limit is ${WORKING_FILE_MAX_BYTES}.`,
      { path: resolved.path, size: output.length, maxBytes: WORKING_FILE_MAX_BYTES }
    );
  }
  if (output.equals(current)) {
    // Keep the token tied to the textarea bytes. A second read here used to let an external
    // save race in and bind its hash to our older buffer, making the following Save unsafe.
    return workingFileSuccess(
      resolved, decoded, normalizedText, currentSnapshot, current.length,
      resolved.stat.mtimeMs, false
    );
  }

  const verifyEditGuard = async () => {
    if (!editRange || typeof editGuard !== 'function') return null;
    let guard;
    try {
      guard = await editGuard(resolved.path, editRange);
    } catch (err) {
      // Coordination being disabled is a normal { conflict:false } verdict. A crashed
      // worker or corrupt registry is not: fail closed instead of bypassing a lock merely
      // because its check could not complete.
      return workingFileFailure(
        'lock-check-failed', 'LOCK_CHECK_FAILED',
        `Cannot verify coordination locks before saving: ${err && err.message ? err.message : err}`,
        { path: resolved.path }
      );
    }
    if (!guard || !guard.conflict) return null;
    return workingFileFailure('locked', 'LOCKED', 'These lines are being edited by another participant.', {
      path: resolved.path,
      blocked: [{
        path: resolved.path,
        owner: guard.owner || '',
        regions: guard.at || guard.regions || null,
      }],
    });
  };

  const dir = path.dirname(resolved.target);
  const base = path.basename(resolved.target).replace(/[^a-zA-Z0-9._-]/g, '_');
  const temp = path.join(
    dir,
    `.${base}.gitconnector-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`
  );
  const tempRelative = path.relative(resolved.root, temp).split(path.sep).join('/');
  const realTemp = path.resolve(resolved.realRoot, tempRelative);
  let fh = null;
  try {
    fh = await fsp.open(temp, 'wx', resolved.stat.mode & 0o777);
    await fh.writeFile(output);
    await fh.sync();
    await fh.close();
    fh = null;

    // Close the largest race window: if Unity/Rider wrote after the first hash check but
    // while the temp file was being flushed, refuse and leave its newer bytes untouched.
    const latestResolved = await resolveWorkingFile(repo, resolved.path);
    if (!latestResolved.ok) {
      return workingFileFailure('stale', 'STALE_FILE', 'The file changed on disk. Reload it before saving.', {
        conflict: true, stale: true, path: resolved.path,
      });
    }
    const latest = (await readWorkingFileBytes(latestResolved)).buffer;
    const latestSnapshot = workingFileSnapshot(latest);
    if (latestSnapshot !== wantedSnapshot) {
      return workingFileFailure('stale', 'STALE_FILE', 'The file changed on disk. Reload it before saving.', {
        conflict: true,
        stale: true,
        path: resolved.path,
        currentSnapshot: latestSnapshot,
      });
    }
    // Check coordination as late as possible, after flushing the temp file and the second
    // content CAS. This narrows the window in which a newly published claim could appear.
    const guardFailure = await verifyEditGuard();
    if (guardFailure) return guardFailure;
    // A chmod between Open and Save is not text staleness; carry the newest mode forward.
    await fsp.chmod(temp, latestResolved.stat.mode & 0o777).catch(() => {});
    const retryDelays = [0, 25, 50, 100, 200];
    for (let attempt = 0; attempt < retryDelays.length; attempt++) {
      if (retryDelays[attempt]) {
        await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
        // Virus scanners and Unity can briefly hold the destination on Windows. Waiting is
        // safe only while the original snapshot is still there; otherwise the retry would
        // widen the race window into an overwrite of somebody else's newer save.
        const afterWait = (await readWorkingFileBytes(latestResolved)).buffer;
        const afterWaitSnapshot = workingFileSnapshot(afterWait);
        if (afterWaitSnapshot !== wantedSnapshot) {
          return workingFileFailure('stale', 'STALE_FILE', 'The file changed on disk. Reload it before saving.', {
            conflict: true,
            stale: true,
            path: resolved.path,
            currentSnapshot: afterWaitSnapshot,
          });
        }
        // A retry is rare, but it creates enough time for the coordination worker to pull
        // a newly published claim. Re-check it just as we re-check the content CAS.
        const retryGuardFailure = await verifyEditGuard();
        if (retryGuardFailure) return retryGuardFailure;
      }
      try {
        // Lock verification and Windows retry delays can yield long enough for another
        // editor to save or replace a parent directory. Recheck both the exact bytes and
        // both paths after those waits, immediately before the final replacement.
        const beforeRename = await resolveWorkingFile(repo, resolved.path);
        const tempCheck = await resolveWorkingFile(repo, tempRelative);
        if (!beforeRename.ok || beforeRename.realRoot !== resolved.realRoot ||
            !tempCheck.ok || tempCheck.realTarget !== realTemp) {
          return workingFileFailure('stale', 'STALE_FILE', 'The file path changed. Reload it before saving.', {
            conflict: true, stale: true, path: resolved.path,
          });
        }
        const finalSnapshot = workingFileSnapshot((await readWorkingFileBytes(beforeRename)).buffer);
        if (finalSnapshot !== wantedSnapshot) {
          return workingFileFailure('stale', 'STALE_FILE', 'The file changed on disk. Reload it before saving.', {
            conflict: true, stale: true, path: resolved.path, currentSnapshot: finalSnapshot,
          });
        }
        await fsp.rename(temp, latestResolved.target);
        break;
      } catch (err) {
        const transient = err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
        if (!transient || attempt === retryDelays.length - 1) throw err;
      }
    }
  } catch (err) {
    return workingFileFailure('write-failed', 'WRITE_FAILED', `Cannot save the file: ${err.message}`, {
      path: resolved.path,
    });
  } finally {
    if (fh) await fh.close().catch(() => {});
    try {
      const safeTemp = resolveRepoRelative(repo, tempRelative, { regularFile: true });
      if (safeTemp === realTemp) await fsp.unlink(safeTemp).catch(() => {});
    } catch { /* do not follow a replaced parent during cleanup */ }
  }

  const savedSnapshot = workingFileSnapshot(output);
  // Verify the replacement once, but return the hash of OUR output rather than adopting
  // whatever a later read happens to find. If Unity/Rider writes immediately after rename,
  // the textarea remains dirty and its next Save cannot overwrite those external bytes.
  const post = await resolveWorkingFile(repo, resolved.path);
  if (!post.ok || post.stat.size > WORKING_FILE_MAX_BYTES) {
    return workingFileFailure(
      'stale', 'STALE_FILE', 'The file changed again immediately after saving. Reload it before saving again.',
      { conflict: true, stale: true, postSaveConflict: true, written: true, path: resolved.path }
    );
  }
  let persisted;
  try {
    persisted = (await readWorkingFileBytes(post)).buffer;
  } catch (err) {
    return workingFileFailure(
      'stale', 'STALE_FILE', 'The file changed again immediately after saving. Reload it before saving again.',
      {
        conflict: true, stale: true, postSaveConflict: true, written: true,
        path: resolved.path, error: err.message,
      }
    );
  }
  const persistedSnapshot = workingFileSnapshot(persisted);
  if (persistedSnapshot !== savedSnapshot) {
    return workingFileFailure(
      'stale', 'STALE_FILE', 'The file changed again immediately after saving. Reload it before saving again.',
      {
        conflict: true, stale: true, postSaveConflict: true, written: true,
        path: resolved.path, currentSnapshot: persistedSnapshot,
      }
    );
  }
  return workingFileSuccess(
    resolved, decoded, normalizedText, savedSnapshot, output.length,
    post.stat.mtimeMs, true
  );
}

/**
 * Send an exact selection over stdin, never Windows' length-limited command line.
 * One Git process owns the complete index write and the normal lock retry/barrier.
 * NUL separators preserve spaces/quotes; literal matching keeps bracketed asset names
 * from selecting other files. An empty selection must never reset the entire index.
 */
async function runSelectedPathsMut(repo, args, files, opts = {}) {
  const selected = [...new Set(files.map(normalizeRepoRelative))];
  if (!selected.length) return { ok: true, code: 0, stdout: '', stderr: '' };
  let packed = null;
  if (args[0] === 'add') {
    // Preparation reads the same files the final add will read; previews only compete
    // with it for the disk and are refreshed after the mutation anyway.
    packed = await withRepoWriteBarrier(repo, () =>
      packStage(repo, selected, {...opts, signal: operationDeadline.signal(opts.signal)}));
    if (packed && packed.failure) return packed.failure;
    if (packed && packed.packed) repoMaintenance.schedule(repo);
  }
  // Batch fsync only matters for the loose objects the final add still has to create.
  const uncovered = selected.length - (packed ? packed.covered : 0);
  const policy = args[0] === 'add' ? await bulkWritePolicy.argsForStage(repo, uncovered) : [];
  const finalAdd = () => runGitMut(repo, [...policy, ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], {
    ...opts,
    input: selected.join(NUL) + NUL,
    env: {
      ...(opts.env || {}),
      GIT_LITERAL_PATHSPECS: '1', GIT_GLOB_PATHSPECS: '0',
      GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0',
    },
  });
  if (args[0] === 'add' && !packed) {
    const prepared = await bulkStage(repo, selected, {...opts, signal: operationDeadline.signal(opts.signal)}, finalAdd);
    if (prepared) return prepared;
  }
  if (packed) {
    try { opts.onBulkProgress?.({phase: 'index', completed: selected.length, total: selected.length}); } catch {}
  }
  return finalAdd();
}

async function stage(repo, files, opts = {}) {
  const selected = [...new Set(files.map(normalizeRepoRelative))];
  const result = await runSelectedPathsMut(repo, ['add'], selected, opts);
  if (result.ok || result.aborted || result.timedOut ||
      !/pathspec [^\r\n]*did not match any files/i.test(result.stderr || '')) return result;
  // Unity/generators can remove untracked files after the UI painted its list.
  // Reconcile only this failure; preserve tracked deletions and exact selection.
  const current = await status(repo).catch(() => null);
  if (!current) return { ...result, errorCode: 'GIT_STALE_SELECTION' };
  const pending = new Set(current.unstaged.map(f => f.path));
  const alreadyDeleted = new Set(current.staged.filter(f => f.code === 'D' && !pending.has(f.path)).map(f => f.path));
  const known = new Set([
    ...current.staged.filter(f => !alreadyDeleted.has(f.path)).map(f => f.path), ...current.unstaged.map(f => f.path),
    ...current.untracked, ...current.conflicted,
  ]);
  const kept = [], skipped = [], unchanged = [];
  for (const file of selected) {
    if (alreadyDeleted.has(file) && !(await fsp.lstat(path.join(repo, file)).then(() => true, error => !['ENOENT', 'ENOTDIR'].includes(error.code)))) {
      unchanged.push(file);
      continue;
    }
    const exists = known.has(file) || await fsp.lstat(path.join(repo, file)).then(
      () => true, error => !['ENOENT', 'ENOTDIR'].includes(error.code));
    (exists ? kept : skipped).push(file);
  }
  if (!skipped.length && !unchanged.length) return { ...result, errorCode: 'GIT_STALE_SELECTION' };
  const retried = kept.length ? await runSelectedPathsMut(repo, ['add'], kept, opts)
    : { ok: true, code: 0, stdout: '', stderr: '' };
  return { ...retried, skipped, unchanged, ...(retried.ok ? {} : { errorCode: 'GIT_STALE_SELECTION' }) };
}

/**
 * Take paths out of the index - including the half of a rename that has no row of its own.
 *
 * A staged rename shows as one row naming the NEW path, while the index holds two entries:
 * the new path added and the old path deleted. Resetting only the named path left the
 * deletion staged, and since no row named the old path, "Unstage all" appeared to ignore
 * those files and nothing in the UI could reach them. A Unity rename moves the .meta file
 * too, so they always turned up in pairs.
 */
async function unstage(repo, files, opts = {}) {
  const { renameSources = null } = opts;
  const wanted = new Set(files);
  if (!wanted.size) return { ok: true, code: 0, stdout: '', stderr: '' };
  const selectedTargets = new Set(wanted);
  if (Array.isArray(renameSources)) {
    // The Changes model already carries the old half of every rename. Reusing it avoids
    // a complete working-tree scan immediately before reset; the status refresh after the
    // mutation remains the authoritative result. Older callers omit this field and keep
    // the safe discovery fallback below.
    for (const from of renameSources) {
      if (typeof from === 'string' && from) wanted.add(from);
    }
  } else {
    const st = await status(repo).catch(() => null);
    if (st) {
      for (const f of st.staged) {
        if (f.from && selectedTargets.has(f.path)) wanted.add(f.from);
      }
    }
  }
  // The authoritative status refresh follows this mutation. Do not clean/hash
  // the same reset paths twice, especially large LFS and custom-filter files.
  return runSelectedPathsMut(repo, ['reset', '--no-refresh', '-q', 'HEAD'], [...wanted], opts);
}
/**
 * Throw local changes away.
 *
 * Both halves report what happened. The first version returned {ok:true} whatever
 * occurred - the git result was dropped and a failed unlink was caught and ignored -
 * so a file Unity was holding open stayed exactly where it was while the toast said
 * "Discarded".
 */
async function discard(repo, files) {
  let tracked = [];
  const result = await require('./discard-undo').executeDiscard(repo, files, async (prepared) => {
    const st = await status(repo);
    const selected = [...new Set(files.map(normalizeRepoRelative))];
    const untracked = selected.filter(file => st.untracked.includes(file));
    tracked = selected.filter(file => !st.untracked.includes(file));
    if (tracked.length) {
      // Produce index bytes in a private directory, never over a live editor save.
      // The durable Undo guard atomically displaces and adopts each leaf afterwards.
      const result = await runGitMut(repo, ['checkout-index', '--prefix=' + prepared + path.sep, '--', ...tracked], {
        env: { GIT_LITERAL_PATHSPECS: '1', GIT_GLOB_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' },
      });
      if (!result.ok) return result;
    }
    return { ok: true, untracked };
  });
  if (!result.ok || !tracked.length) return result;
  const refreshed = await refreshDiscardIndex(repo, tracked);
  return refreshed.ok ? result : refreshed;
}

async function refreshDiscardIndex(repo, files) {
  const located = await resolveIndexLockPath(repo);
  if (!located.ok) return located;
  return withRepoWriteBarrier(repo, async () => {
    const index = path.join(located.gitDir, 'index');
    const scratch = path.join(located.gitDir, 'gitconnector-discard-index-' + crypto.randomUUID());
    let lock;
    let adopted = false;
    try {
      lock = await fsp.open(located.lockPath, 'wx');
      await fsp.copyFile(index, scratch);
      const opts = { env: { GIT_INDEX_FILE: scratch, GIT_LITERAL_PATHSPECS: '1',
        GIT_GLOB_PATHSPECS: '0', GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' }, maxBuffer: 16 * 1024 * 1024 };
      const entries = await runGit(repo, ['ls-files', '--stage', '-z', '--', ...files], opts);
      if (!entries.ok) return entries;
      const flags = await runGit(repo, ['ls-files', '-v', '-z', '--', ...files], opts);
      if (!flags.ok) return flags;
      const ordinary = new Set(flags.stdout.split(NUL).filter(line => line.startsWith('H ')).map(line => line.slice(2)));
      const current = await runGit(repo, ['diff-files', '--name-only', '--diff-filter=A', '-z', '--', ...files], opts);
      if (!current.ok) return current;
      const intentToAdd = new Set(current.stdout.split(NUL));
      const records = entries.stdout.split(NUL).filter(line => {
        const match = /^(100644|100755) [a-f0-9]{40,64} 0\t([\s\S]+)$/.exec(line);
        return match && ordinary.has(match[2]) && !intentToAdd.has(match[2]);
      });
      if (!records.length) return { ok: true };
      // Prefix checkout writes converted bytes into recovery storage. Git's old
      // cached size can then differ (LF/CRLF, encodings or smudge filters), and
      // --refresh alone refuses to hash a nonzero, size-mismatched entry. Reinsert
      // the SAME mode/object/stage to invalidate only its stat cache, then refresh.
      // The real index lock preserves every external Stage made before this point.
      const reset = await runGit(repo, ['-c', 'core.ignorestat=false', 'update-index', '-z', '--index-info'], {
        ...opts, input: records.join(NUL) + NUL,
      });
      if (!reset.ok) return reset;
      const refreshed = await runGit(repo, ['update-index', '-q', '--refresh'], opts);
      if (!refreshed.ok) return refreshed;
      if ((await fsp.stat(scratch)).size > 64 * 1024 * 1024) throw new Error('Index metadata exceeds the refresh limit');
      await lock.writeFile(await fsp.readFile(scratch));
      await lock.sync();
      await lock.close();
      await fsp.rename(located.lockPath, index);
      adopted = true;
      return { ok: true };
    } catch (error) {
      return annotateIndexLockFailure(repo, { ok: false, code: 1,
        stderr: error.code === 'EEXIST' ? `Unable to create '${located.lockPath}': File exists.` :
          'Discard restored the files, but their index metadata could not be refreshed. ' + String(error.message || error) }, 1, 0);
    } finally {
      if (lock) {
        await lock.close().catch(() => {});
        if (!adopted) await fsp.unlink(located.lockPath).catch(() => {});
      }
      await fsp.unlink(scratch).catch(() => {});
      await fsp.unlink(scratch + '.lock').catch(() => {});
    }
  });
}

async function commit(repo, message, { amend = false } = {}) {
  const safety = await conflictChecks.checkIndex(repo);
  if (!safety.ok) return safety;
  // A GUI already reports completion and offers the commit diff separately. Native
  // commit's printable summary reads/counts the contents of every changed blob and
  // detects renames again; 15k Unity assets can spend longer here than writing the
  // commit. Quiet skips ONLY this successful summary, never hooks, signing or errors.
  const args = ['commit', '--quiet', '-m', message];
  if (amend) args.push('--amend');
  const result = await runGitMut(repo, args);
  if (result && result.ok) repoMaintenance.schedule(repo);
  return result;
}

/** Where native Git runs `maintenance run --auto`, schedule it in the background instead. */
function maintainedAfter(work) {
  return async function maintained(repo, ...rest) {
    const result = await work(repo, ...rest);
    if (result && result.ok) repoMaintenance.schedule(repo);
    return result;
  };
}
/**
 * Fetch. Named remote when one is given, every remote otherwise - the default stays
 * --all so a single-remote repository behaves exactly as it always has.
 */
/**
 * Two git processes updating the same remote-tracking ref.
 *
 * `git fetch` reads a ref's current value, then updates it with a compare-and-swap. When
 * anything else moves that ref in between - and something always might, because the
 * coordination sync runs every eight seconds and the Claude Code hooks fetch from a
 * separate process entirely - the swap is refused and git says so. Nothing is damaged:
 * the ref ends up at the right value either way. Reproduced 40 times out of 40, and the
 * ref was correct afterwards every time.
 */
const REF_RACE_RE = /incorrect old value provided|cannot lock ref|failed to lock/i;

/**
 * The one message that is provably harmless on its own.
 *
 * "incorrect old value provided" is fetch's batched compare-and-swap being refused
 * because the winner already wrote the value we were about to write. "cannot lock ref"
 * is a different animal: it is also what a stale .lock file left by a killed git looks
 * like, and that does not clear by itself. Retrying both is right; reporting success for
 * both is not.
 */
const REF_CAS_LOST_RE = /incorrect old value provided/i;

/**
 * The branch the lock registry lives on. Excluded from the user-facing fetch: it is this
 * app's own bookkeeping, the coordination sync keeps it current, and fetching it here is
 * what put the two processes on the same ref in the first place. Measured: with the
 * exclusion, 0 collisions in 30 rounds of the same race that failed 30 out of 30 before.
 *
 * Mirrors config.syncBranch, which has never been anything else; a repository that
 * renamed it simply keeps the old behaviour, and the retry below covers it.
 */
const REGISTRY_BRANCH = 'claude-connector';

async function fetch(repo, { remote = '', all = false } = {}) {
  const names = remote && !all
    ? [remote]
    : ((await out(repo, ['remote'])) || '').split('\n').map((s) => s.trim()).filter(Boolean);
  if (!names.length) names.push('origin');

  const once = async (name) => {
    // The repository's OWN refspecs, handed straight back, plus the exclusion.
    //
    // Not a synthesized "+refs/heads/*:refs/remotes/<name>/*": passing that replaces what
    // the repository is configured to fetch, and a single-branch clone would silently
    // start pulling every branch on the server. Measured: a clone made with
    // --single-branch went from one remote-tracking ref to three. Re-passing the
    // configured lines keeps a narrow clone narrow, keeps a hand-added second refspec
    // working, and still brings new branches and prunes deleted ones.
    const conf = ((await out(repo, ['config', '--get-all', 'remote.' + name + '.fetch'])) || '')
      .split('\n').map((x) => x.trim()).filter(Boolean);
    // Negative refspecs need git 2.29. On anything older the fetch fails on the argument
    // rather than on the network, so that failure falls back to the plain form.
    const excluding = conf.length
      ? ['fetch', '--prune', name, ...conf, '^refs/heads/' + REGISTRY_BRANCH]
      : ['fetch', '--prune', name];
    let r = await runGit(repo, excluding, { interactive: true });
    if (!r.ok && /negative refspec|unknown option|invalid refspec|Invalid refspec/i.test(r.stderr || '')) {
      r = await runGit(repo, ['fetch', '--prune', name], { interactive: true });
    }
    // Whatever is left - a collision on the integration branch, or another process
    // fetching at the same instant - is transient by nature. One retry, and only for
    // this: every other failure is the caller's to see.
    if (!r.ok && REF_RACE_RE.test(r.stderr || '')) {
      const again = await runGit(repo, ['fetch', '--prune', name], { interactive: true });
      if (again.ok) return again;
      // Still racing. Only the compare-and-swap message is reported as the no-op it is:
      // the loser read an old value, it did not write a wrong one, and the ref holds the
      // winner's - correct - value. A lock-file error is NOT swallowed, because the same
      // words come out of a stale .lock left by a killed git, and that needs a person.
      if (REF_CAS_LOST_RE.test(again.stderr || '')) {
        return { ok: true, code: 0, stdout: r.stdout || '', stderr: '', raced: true };
      }
      return again;
    }
    return r;
  };

  const results = [];
  for (const name of names) results.push(await once(name));
  const failed = results.find((r) => !r.ok);
  if (failed) return failed;
  return {
    ok: true,
    code: 0,
    stdout: results.map((r) => r.stdout).filter(Boolean).join('\n'),
    stderr: results.map((r) => r.stderr).filter(Boolean).join('\n'),
  };
}
/** Split out so the argument shaping is testable without a remote. */
function buildPullArgs(opts = {}) {
  const { remote = '', branch = '', rebase = false } = opts;
  const args = ['pull'];
  // Always explicit: relying on pull.rebase from the user's git config means the same
  // checkbox produces different results on different machines.
  args.push(rebase ? '--rebase' : '--no-rebase');
  if (!rebase) args.push('--ff');
  if (remote) args.push(remote);
  if (remote && branch) args.push(branch.startsWith(remote + '/') ? branch.slice(remote.length + 1) : branch);
  return args;
}
/**
 * Pull, optionally stashing local changes around it.
 *
 * The stash is only taken when the tree is actually dirty - `stash push` on a clean
 * tree stores nothing, and a later `pop` would then restore somebody else's stash.
 */
/**
 * Delete a branch ON the server. Not a local operation with a remote side effect - this is
 * the remote copy, gone for everyone who has not fetched yet and for everyone who has.
 *
 * The coordination branch is refused outright. It is not project history: it carries every
 * claim the team holds, and deleting it from the server would take the whole team's
 * coordination with it. Nobody reaches for that on purpose, which is exactly why it has to
 * be impossible by accident.
 */

/**
 * The diff between the shared branch's version of a file and a teammate's version of it.
 *
 * A claim says somebody is editing a file; it does not say what they are doing to it, and
 * "wait for it" is a much easier decision when you can see whether their change is near
 * yours. Their work is only readable once it is pushed somewhere this clone has fetched -
 * a blob that only exists on their disk cannot be shown, and saying so plainly beats an
 * empty pane.
 */
const LOCKED_DIFF_LIMIT = 400 * 1024;
async function lockedFileDiff(repo, { file, blob, ref } = {}) {
  const id = String(blob || '').trim();
  if (!file || !/^[0-9a-f]{7,64}$/.test(id)) return { ok: false, reason: 'no-blob' };
  // Do we actually have their object? Only if their branch reached us.
  const have = await out(repo, ['cat-file', '-e', id + '^{blob}']);
  if (have === null) return { ok: false, reason: 'not-fetched', ref: ref || '' };
  const base = (await out(repo, ['rev-parse', '--verify', '--quiet', 'HEAD:' + file])) || '';
  if (!base) {
    // New file on their side: show it whole rather than nothing.
    const raw = await runGitRaw(repo, ['cat-file', 'blob', id], { maxBuffer: LOCKED_DIFF_LIMIT });
    if (raw.tooLarge) return { ok: true, tooBig: true, bytes: LOCKED_DIFF_LIMIT + 1 };
    if (!raw.ok) return { ok: false, reason: 'not-fetched', ref: ref || '' };
    const text = raw.buf.toString('utf8');
    return { ok: true, added: true, text };
  }
  if (base === id) return { ok: true, same: true, text: '' };
  const d = await runGit(repo, ['diff', '--no-color', base, id], {
    readOnly: true,
    maxBuffer: LOCKED_DIFF_LIMIT,
  });
  if (d.tooLarge) return { ok: true, tooBig: true, bytes: LOCKED_DIFF_LIMIT + 1 };
  const text = (d && d.stdout) || '';
  // The same rule the ordinary diff pane uses, for the same reason: past this size the
  // content is embedded data, and half a megabyte of it answers "what changed here" no
  // better than the number does - only slower, and it takes the window down with it.
  if (text.length > LOCKED_DIFF_LIMIT) return { ok: true, tooBig: true, bytes: text.length };
  return { ok: true, text };
}

/**
 * A conflicted file, as two whole sides plus the difference between them.
 *
 * "Mine" and "theirs" are NOT fixed to git's --ours/--theirs: during a rebase your commits are
 * replayed ON TOP of the upstream, so HEAD is the server and --ours means the server's copy.
 * Labelling the buttons from the flag name would offer "keep mine" and hand back the other
 * side - the one mistake in this feature that silently destroys work. The operation in
 * progress is detected and the mapping flipped, and every caller goes through sideFlag().
 */
/**
 * Where this checkout keeps its own Git state. In a linked worktree and in a submodule
 * `.git` is a FILE naming that folder; looking for rebase-merge under it found nothing, so
 * a rebase there passed for a merge and "keep mine" handed back the server's copy.
 */
function gitDirOf(repo) {
  const dot = path.join(repo, '.git');
  try {
    if (fs.statSync(dot).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'));
      if (m) return path.resolve(repo, m[1]);
    }
  } catch { /* not a checkout: every probe below answers no */ }
  return dot;
}
const inGitDir = (repo, name) => fs.existsSync(path.join(gitDirOf(repo), name));
function rebaseInProgress(repo) {
  return inGitDir(repo, 'rebase-merge') || inGitDir(repo, 'rebase-apply');
}
/**
 * Conflicts left by bringing a stash back. No operation is recorded for these, and the
 * sides are the other way round, as in a rebase: HEAD holds what was pulled and the
 * stash holds the person's own edits.
 */
function stashConflictInProgress(repo) {
  return !['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'SQUASH_MSG', 'MERGE_MSG',
    'rebase-merge', 'rebase-apply'].some((name) => inGitDir(repo, name));
}
const mineIsTheirs = (repo) => rebaseInProgress(repo) || stashConflictInProgress(repo);

/** Which git flag actually means "the side the user calls mine" right now. */
function sideFlag(repo, side) {
  const swapped = mineIsTheirs(repo);
  if (side === 'mine') return swapped ? '--theirs' : '--ours';
  return swapped ? '--ours' : '--theirs';
}

async function conflictInfo(repo, file) {
  if (!file) return { ok: false, reason: 'no-file' };
  // Stage 2 is one side, stage 3 the other, both already in the index - no checkout needed.
  const raw = await out(repo, ['ls-files', '-u', '--', file]);
  if (!raw) return { ok: false, reason: 'not-conflicted' };
  const stages = {};
  for (const line of raw.split('\n')) {
    const m = /^\d+\s+([0-9a-f]{40})\s+(\d)\t/.exec(line);
    if (m) stages[m[2]] = m[1];
  }
  const rebase = rebaseInProgress(repo);
  const swapped = mineIsTheirs(repo);
  // Map the raw stages onto the words the person actually thinks in.
  const mineSha = swapped ? stages['3'] : stages['2'];
  const serverSha = swapped ? stages['2'] : stages['3'];
  const info = {
    ok: true, rebase, stash: swapped && !rebase, file,
    // A side missing means it was deleted there - a real and confusing case, so it is named.
    mineDeleted: !mineSha, serverDeleted: !serverSha,
  };
  if (!mineSha || !serverSha) return info;
  const both = await insertionMerge(repo, file, stages).catch(() => null);
  if (both && both.ok) info.both = { mine: both.mine, server: both.server };
  const d = await runGit(repo, ['diff', '--no-color', mineSha, serverSha], {
    readOnly: true,
    maxBuffer: LOCKED_DIFF_LIMIT,
  });
  if (d.tooLarge) return { ...info, tooBig: true, bytes: LOCKED_DIFF_LIMIT + 1 };
  const text = (d && d.stdout) || '';
  if (text.length > LOCKED_DIFF_LIMIT) return { ...info, tooBig: true, bytes: text.length };
  return { ...info, text };
}

/**
 * Resolve one conflicted file by taking a whole side, then marking it resolved.
 *
 * The file is staged afterwards on purpose: leaving it merely written back keeps git in a
 * conflicted state that looks resolved on screen, and the next commit refuses with a message
 * nobody connects to the button they just pressed.
 */
const CONFLICT_SIDE_MISSING_RE = /\bdoes not have (?:our|their) version\b/i;

/** Conflict stages of one file: { '1': base, '2': ours, '3': theirs } blob ids. */
async function conflictStages(repo, file) {
  const raw = await out(repo, ['ls-files', '-u', '--', file]);
  const stages = {};
  for (const line of String(raw || '').split('\n')) {
    const m = /^\d+\s+([0-9a-f]{40,64})\s+(\d)\t/.exec(line);
    if (m) stages[m[2]] = m[1];
  }
  return stages;
}

/**
 * Both sides of a C# conflict only added members: keep both (see insertion-merge.js).
 * "Mine" is placed first, mapped through the rebase rule exactly like the side buttons.
 */
async function insertionMerge(repo, file, stages) {
  if (!/\.cs$/i.test(file) || !stages['1'] || !stages['2'] || !stages['3']) return { ok: false, reason: 'not-applicable' };
  const swapped = mineIsTheirs(repo);
  const mine = swapped ? stages['3'] : stages['2'], server = swapped ? stages['2'] : stages['3'];
  const read = async (args) => {
    const r = await runGit(repo, args, { readOnly: true, maxBuffer: LOCKED_DIFF_LIMIT });
    if (!r || !r.ok || r.tooLarge) throw new Error('unreadable');
    return r.stdout || '';
  };
  const diff = (sha) => read(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-algorithm=histogram', stages['1'], sha]);
  const [base, mineDiff, serverDiff] = await Promise.all([read(['cat-file', 'blob', stages['1']]), diff(mine), diff(server)]);
  return require('./insertion-merge').mergeInsertions(base, mineDiff, serverDiff);
}

async function resolveBoth(repo, file, opts) {
  const merged = await insertionMerge(repo, file, await conflictStages(repo, file)).catch(() => null);
  if (!merged || !merged.ok) return { ok: false, error: 'Both sides cannot be kept automatically; choose a side or edit the file.' };
  const target = path.resolve(repo, file);
  if (!isInside(path.resolve(repo), target)) return { ok: false, error: 'bad request' };
  let current = '';
  try { current = fs.readFileSync(target, 'utf8'); } catch { /* deleted in the work tree */ }
  // Keep the work tree's line endings: the index holds LF under core.autocrlf.
  const text = current.includes('\r\n') ? merged.text.replace(/\r?\n/g, '\r\n') : merged.text;
  const temporary = `${target}.gitconnector-merge-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, target);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* not created */ }
    return { ok: false, error: 'Could not write ' + file + ': ' + (error.code || error.message) };
  }
  const added = await runGitMut(repo, ['add', '--', file], opts);
  return added && added.ok ? { ...added, both: { mine: merged.mine, server: merged.server } } : added;
}

async function resolveConflict(repo, file, side, opts = {}) {
  if (file && side === 'both') return resolveBoth(repo, file, opts);
  if (!file || (side !== 'mine' && side !== 'server')) return { ok: false, error: 'bad request' };
  const flag = sideFlag(repo, side);
  const r = await runGitMut(repo, ['checkout', flag, '--', file], opts);
  if (!r.ok) {
    // An index.lock, ACL failure or ordinary checkout error is not evidence that this side
    // deleted the path. Falling through to `git rm` for any of those can erase a live file.
    if (!CONFLICT_SIDE_MISSING_RE.test(String(r.stderr || ''))) return r;
    // Deleted on the side being taken: there is no content to check out, so the resolution is
    // the deletion itself.
    const rm = await runGitMut(repo, ['rm', '-f', '--', file], opts);
    return rm.ok ? { ...rm, deleted: true } : rm;
  }
  return runGitMut(repo, ['add', '--', file], opts);
}

async function deleteRemoteBranch(repo, remote, branch) {
  const r = String(remote || '').trim();
  const name = String(branch || '').replace(new RegExp('^' + r + '/'), '').trim();
  if (!r || !name) return { ok: false, stderr: 'name both the remote and the branch' };
  if (name === REGISTRY_BRANCH) {
    return { ok: false, stderr: 'that is the coordination branch GitConnector keeps the ' +
      'team\'s file claims on, not project history. Deleting it from the server would wipe ' +
      'every claim the team holds. It is not removed from here.' };
  }
  const res = await runGitMut(repo, ['push', r, '--delete', name]);
  // The server's refusal, said once instead of as a wall of push output. A default branch is
  // the common one - it is what "main" usually is - and the raw answer buries that sentence
  // between a pre-receive hook line and a failed-to-push line.
  if (res && res.ok === false && /default branch of a project cannot be deleted/i.test(res.stderr || '')) {
    return { ...res, stderr: `"${name}" is the default branch of that repository, so the server ` +
      'will not let it be deleted. Point the project at a different default branch first ' +
      '(on GitLab: Settings > Repository > Branch defaults), or leave it where it is.' };
  }
  return res;
}

/**
 * Which branch a pull should actually name.
 *
 * `git pull <remote>` with no branch falls back to the remote's HEAD symref, and that symref
 * is not trustworthy: on a repository where the coordination branch happened to be pushed
 * first, refs/remotes/<remote>/HEAD points at claude-connector. Pull then tries to merge an
 * orphan branch into the user's work and fails with "refusing to merge unrelated histories",
 * which reads as a catastrophe and is really a stale symref. So the branch is always named -
 * the one this branch tracks, or failing that the branch you are on.
 */
async function pullBranchFor(repo, remote) {
  const up = await out(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (up && up.includes('/')) {
    const [upRemote, ...rest] = up.split('/');
    if (upRemote === remote && rest.length) return rest.join('/');
  }
  return (await out(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])) || '';
}

async function pull(repo, opts = {}) {
  const { stash = false } = opts;
  // Stashing in the middle of a merge resets the index and silently ends that merge.
  const unfinished = pendingOperation(repo);
  if (unfinished) {
    return { ok: false, errorCode: 'OPERATION_IN_PROGRESS', pendingOperation: unfinished,
      stderr: `finish or cancel the ${unfinished} in progress first` };
  }
  if (opts.remote && !opts.branch) {
    const resolved = await pullBranchFor(repo, opts.remote);
    if (resolved && resolved !== 'HEAD') opts = { ...opts, branch: resolved };
  }
  // Merging the registry into working code is never what anyone meant.
  const wanted = String(opts.branch || '').replace(/^.*\//, '');
  if (wanted === REGISTRY_BRANCH) {
    return { ok: false, stderr: 'that is the coordination branch GitConnector keeps its ' +
      'locks on - it is not project history and must never be merged into your work. Pick a ' +
      'real branch, such as the one this branch tracks.' };
  }
  const saved = stash ? await parkWork(repo, 'GitConnector: before pull') : { ok: true, sha: '' };
  if (!saved.ok) return saved;
  let stashed = saved.sha;
  try {
    const res = await runGitMut(repo, buildPullArgs(opts), { interactive: true });
    const stopped = res.ok ? '' : pendingOperation(repo);
    if (stopped) {
      // Stopped on a conflict: nothing can be put back until it is finished or cancelled.
      if (stashed) rememberParked(repo, stashed);
      return { ...res, pendingOperation: stopped, stashKept: !!stashed };
    }
    if (stashed) {
      const pop = await restoreSnapshot(repo, stashed);
      if (pop && pop.ok === false && !res.ok) {
        rememberParked(repo, stashed);
        return { ...res, stashKept: true };
      }
      if (pop && pop.ok === false) {
        return { ...res, stashConflict: true, out: (res.stdout || '') +
          '\n\nPull succeeded. Check local changes and the saved stash before continuing. ' + (pop.stderr || '') };
      }
      stashed = ''; // A later status error must never restore this snapshot a second time.
      if (pop.dropWarning) res.dropWarning = pop.dropWarning;
    }
    if (res.ok) {
      const safety = await conflictChecks.inspect(repo);
      return { ...res, contentConflicts: safety.files,
        conflictScanFailed: !safety.ok&&!safety.deferred, conflictScanDeferred: safety.deferred===true };
    }
    return res;
  } catch (e) {
    // Never leave the user's work parked in a stash they do not know about.
    if (stashed) {
      const pop = pendingOperation(repo) ? null : await restoreSnapshot(repo, stashed);
      if (!pop || !pop.ok) rememberParked(repo, stashed);
    }
    throw e;
  }
}

// ── An operation Git stopped in the middle of ───────────────────────────────
// A conflict leaves a merge or rebase open. Choosing sides and pressing Commit does not
// end a rebase, so both ways out - continue and cancel - have to exist in the app.
const PENDING_OPERATIONS = [
  // Rebase first: a stopped rebase may also carry CHERRY_PICK_HEAD.
  ['rebase', 'rebase-merge'], ['rebase', 'rebase-apply'], ['merge', 'MERGE_HEAD'],
  ['cherry-pick', 'CHERRY_PICK_HEAD'], ['revert', 'REVERT_HEAD'],
];
/** '' or the operation this checkout is in. File probes only: it runs on every refresh. */
function pendingOperation(repo) {
  const dir = gitDirOf(repo);
  // rebase-apply/applying belongs to `git am`, which rebase commands cannot finish.
  if (fs.existsSync(path.join(dir, 'rebase-apply', 'applying'))) return 'am';
  const found = PENDING_OPERATIONS.find(([, name]) => fs.existsSync(path.join(dir, name)));
  return found ? found[0] : '';
}
const PARKED_FILE = 'gitconnector-pull-stash.json';
function readParked(repo) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(gitDirOf(repo), PARKED_FILE), 'utf8')).stashes;
    return Array.isArray(list) ? list.filter((x) => /^[0-9a-f]{40,64}$/i.test(x)) : [];
  } catch { return []; }
}
/** Best effort: without the record the work is still in the stash list, only not offered. */
function writeParked(repo, stashes) {
  const file = path.join(gitDirOf(repo), PARKED_FILE);
  try {
    if (stashes.length) fs.writeFileSync(file, JSON.stringify({ stashes }));
    else fs.rmSync(file, { force: true });
  } catch { /* see above */ }
}
function rememberParked(repo, sha) {
  writeParked(repo, [sha, ...readParked(repo).filter((x) => x !== sha)]);
}
/** Work a stopped Pull put aside and nobody has brought back or dropped since. */
async function parkedStashes(repo) {
  const known = readParked(repo);
  if (!known.length) return [];
  const raw = await out(repo, ['stash', 'list', '--format=%H']);
  if (raw === null) return known;
  const listed = new Set(raw.split('\n').map((x) => x.trim()));
  const left = known.filter((sha) => listed.has(sha));
  if (left.length !== known.length) writeParked(repo, left);
  return left;
}
async function operationState(repo) {
  const kind = pendingOperation(repo);
  const state = { kind, parked: (await parkedStashes(repo)).length };
  if (kind !== 'rebase') return state;
  const read = (...names) => {
    for (const name of names) {
      try { return fs.readFileSync(path.join(gitDirOf(repo), name), 'utf8').trim(); } catch { /* the other backend */ }
    }
    return '';
  };
  state.step = parseInt(read('rebase-merge/msgnum', 'rebase-apply/next'), 10) || 0;
  state.total = parseInt(read('rebase-merge/end', 'rebase-apply/last'), 10) || 0;
  return state;
}
const hasUnmerged = async (repo) => !!(await out(repo, ['ls-files', '-u']));
/** Bring back what Pull put aside. The stash entry is dropped only after a clean apply. */
async function restoreParked(repo) {
  if (pendingOperation(repo)) return { ok: false, stderr: 'finish or cancel the operation in progress first' };
  const [sha] = await parkedStashes(repo);
  if (!sha) return { ok: true, restored: false };
  const applied = await restoreSnapshot(repo, sha);
  if (!applied.ok) {
    // Conflicts in the files: the work is there to resolve and the entry stays as a copy.
    // Anything else changed nothing, so the offer to bring it back has to stay as well.
    if (!await hasUnmerged(repo)) return { ...applied, stashKept: true };
    writeParked(repo, readParked(repo).filter((x) => x !== sha));
    return { ok: true, restored: false, stashConflict: true };
  }
  writeParked(repo, readParked(repo).filter((x) => x !== sha));
  return { ok: true, restored: true, dropWarning: applied.dropWarning || '' };
}
/** The operation is over; a failure to restore is reported beside it, never instead of it. */
async function operationFinished(repo, result) {
  repoMaintenance.schedule(repo);
  const back = await restoreParked(repo).catch(() => ({ ok: false, stashKept: true }));
  return { ...result, ok: true, restored: !!back.restored, stashConflict: !!back.stashConflict, stashKept: !back.ok };
}
async function continueOperation(repo) {
  const kind = pendingOperation(repo);
  if (!kind) return { ok: false, stderr: 'there is no operation to continue' };
  if (await hasUnmerged(repo)) return { ok: false, errorCode: 'UNRESOLVED_CONFLICTS', stderr: 'resolve every conflicted file first' };
  const safety = await conflictChecks.checkIndex(repo);
  if (!safety.ok) return safety;
  // ':' is Git's own no-op editor: the prepared message is kept and no window can hang.
  const r = await runGitMut(repo, kind === 'merge' ? ['commit', '--quiet', '--no-edit'] : [kind, '--continue'],
    { env: { GIT_EDITOR: ':' } });
  if (!pendingOperation(repo)) return r.ok ? operationFinished(repo, r) : r;
  if (await hasUnmerged(repo)) return { ...r, ok: true, moreConflicts: true };
  return { ...r, ok: false };
}
async function abortOperation(repo) {
  const kind = pendingOperation(repo);
  if (!kind) return { ok: false, stderr: 'there is no operation to cancel' };
  const r = await runGitMut(repo, [kind, '--abort']);
  return r.ok ? operationFinished(repo, r) : r;
}
/** Is the last commit already on a remote? Amending it then rewrites shared history. */
async function headPushed(repo) {
  const own = await modelOut(repo, ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes']);
  return !own.trim();
}
/** Split out from push() so the argument shaping can be tested without a remote. */
function buildPushArgs(opts = {}) {
  const {
    remote = 'origin', branch, remoteBranch, force = false, tags = false, setUpstream = false,
    mergeRequest = false, mrTarget = '', mrTitle = '', mrRemoveSource = false,
  } = opts;
  const args = ['push'];
  if (setUpstream) args.push('-u');
  if (force) args.push('--force-with-lease'); // safer than --force
  if (tags) args.push('--tags');
  // GitLab push options: the server creates the merge request as part of the push, so
  // this needs no API token and no extra round trip.
  if (mergeRequest) {
    args.push('-o', 'merge_request.create');
    if (mrTarget) args.push('-o', `merge_request.target=${mrTarget}`);
    if (mrTitle) args.push('-o', `merge_request.title=${mrTitle}`);
    if (mrRemoveSource) args.push('-o', 'merge_request.remove_source_branch');
  }
  if (remote) args.push(remote);
  // A refspec lets you push a local branch onto a differently-named branch on the
  // server (same as Fork); a plain branch name when the two match. An MR is different:
  // the source must exist under its OWN name and the target travels only in the GitLab
  // push option. Enforce that here as well as in the UI so no caller can accidentally
  // turn "dev → main MR" into a direct `dev:main` overwrite.
  if (branch) {
    const destination = mergeRequest ? branch : remoteBranch;
    args.push(destination && destination !== branch ? `${branch}:${destination}` : branch);
  }
  return args;
}
/**
 * The merge request URL GitLab prints when a push creates one.
 *
 * The server answers on stderr, prefixed with "remote:", either with a link to the new
 * merge request or with one to open it by hand. Either way it is the next thing the
 * person is going to want, and it is right there in the output.
 */
function mergeRequestUrl(out) {
  const m = /https?:\/\/\S*\/-\/merge_requests\/\S*/.exec(String(out || ''));
  if (!m) return '';
  // git wraps long lines; strip anything the terminal added at the end.
  return m[0].replace(/[)\].,'"]+$/, '');
}

/**
 * A GitLab new-MR page when a successful no-op push prints no link at all.
 *
 * Push options are handled by receive-pack only when a ref actually moves. If the source
 * branch is already current, `git push -o merge_request.create` can answer merely
 * "Everything up-to-date": no MR is created and there is no URL for the renderer to
 * open. The web form is the only token-free continuation in that case. HTTPS and the two
 * common SSH spellings are accepted. Brandless self-hosted GitLab domains are allowed;
 * known non-GitLab SaaS hosts are rejected instead of receiving a GitLab-shaped URL.
 */
function mergeRequestCreateUrl(remoteUrl, sourceBranch, targetBranch, title = '') {
  const raw = String(remoteUrl || '').trim();
  const source = String(sourceBranch || '').trim();
  const target = String(targetBranch || '').trim();
  if (!raw || !source || !target) return '';

  let host = '';
  let repoPath = '';
  let protocol = 'https:';
  const scp = !raw.includes('://')
    ? /^(?:[^@\s]+@)?([^:\s/]+):(.+)$/.exec(raw)
    : null;
  if (scp && !/^[A-Za-z]:[\\/]/.test(raw)) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    try {
      const u = new URL(raw);
      // Preserve an HTTP(S) web port (GitLab is commonly hosted on :8443), but do not
      // mistake an SSH transport port such as :2222 for the browser port.
      host = (u.protocol === 'http:' || u.protocol === 'https:') ? u.host : u.hostname;
      repoPath = u.pathname;
      if (u.protocol === 'http:' || u.protocol === 'https:') protocol = u.protocol;
    } catch {
      return '';
    }
  }
  const providerHost = host.replace(/:\d+$/, '').toLowerCase();
  if (/(?:^|\.)github\.com$|(?:^|\.)bitbucket\.org$|^dev\.azure\.com$|^ssh\.dev\.azure\.com$/.test(providerHost)) {
    return '';
  }
  repoPath = repoPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!repoPath) return '';

  const q = new URLSearchParams();
  q.set('merge_request[source_branch]', source);
  q.set('merge_request[target_branch]', target);
  if (title) q.set('merge_request[title]', String(title));
  return `${protocol}//${host}/${repoPath}/-/merge_requests/new?${q.toString()}`;
}

async function push(repo, opts = {}) {
  const sourceRef = opts.branch ? 'refs/heads/'+opts.branch : 'HEAD';
  const source = await out(repo, ['rev-parse','--verify',sourceRef]);
  if (!source) return {ok:false, code:'PUSH_UNCONFIRMED', stderr:'Cannot read the local branch. Check the branch and its first commit.'};
  const safety = await conflictChecks.checkRevision(repo, source);
  if (!safety.ok) return safety;
  const destination = opts.mergeRequest ? opts.branch : opts.remoteBranch || opts.branch;
  const remote = opts.remote || 'origin';
  const [endpoints, expectedTags] = await Promise.all([
    out(repo, ['remote','get-url','--push','--all',remote]),
    opts.tags ? out(repo, ['for-each-ref','--format=%(objectname) %(refname)','refs/tags']) : '',
  ]);
  if (!endpoints || expectedTags == null) return {ok:false,code:'PUSH_UNCONFIRMED',
    stderr: !endpoints ? 'Cannot read the push destination. Check the selected remote.' : 'Cannot read local tags.'};
  const urls = endpoints.split('\n').filter(Boolean);
  if(opts.lfsProof&&(source!==opts.lfsProof.source||urls.length!==1||urls[0]!==opts.lfsProof.url||
      (opts.lfsProof.tags!==null&&expectedTags!==opts.lfsProof.tags)))
    return {ok:false,code:'LFS_PLAN_CHANGED',stderr:'LFS_PLAN_CHANGED'};
  if (!destination || urls.length !== 1 || expectedTags.length > 1024*1024)
    return {ok:false,code:'PUSH_UNCONFIRMED',stderr:'Cannot identify a single push destination for server verification.'};
  // Started by a click, so a credential window is help rather than a hang.
  let plan = await pushPlan.plan(repo, opts, {source, urls});
  let trackingBefore = '';
  if (plan) {
    const previous = await runGit(repo, ['rev-parse','--verify','--quiet',plan.trackingRef], {readOnly:true});
    if (previous.ok && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previous.stdout)) trackingBefore = previous.stdout;
    else if (previous.code !== 1 || previous.aborted || previous.timedOut || previous.stderr) plan = null;
  }
  const pushArgs = plan ? [...buildPushArgs({...opts, remote:plan.remote, branch:undefined}), plan.refspec] : buildPushArgs(opts);
  const r = await runGit(repo, pushArgs, { interactive: true, timeoutMs: operationDeadline.MAX_OPERATION_MS,
    env: {GIT_LFS_SKIP_PUSH: plan ? '1' : '0'} });
  if (r.ok) {
    // Exit code 0 is not enough: verify the intended server branch/tags, not a stale
    // tracking ref or an unrelated remote. Do not publish a success toast if uncertain.
    const advertised = await runGit(repo, ['ls-remote','--heads','--tags','--',urls[0],
      'refs/heads/'+destination, ...(opts.tags ? ['refs/tags/*'] : [])], {interactive:true, maxBuffer:2*1024*1024});
    const refs = new Map((advertised.stdout || '').split('\n').filter(Boolean).map(line=>line.trim().split(/\s+/).reverse()));
    const tagsMatch = expectedTags.split('\n').filter(Boolean).every(line=>{const [oid,ref]=line.split(' ');return refs.get(ref)===oid;});
    if (!advertised.ok || refs.get('refs/heads/'+destination)!==source || !tagsMatch)
      return {...r,ok:false,code:'PUSH_UNCONFIRMED',pushAccepted:true,
        stderr:[r.stderr,advertised.stderr,'Push completed, but the intended server tip could not be confirmed. Fetch before retrying.'].filter(Boolean).join('\n')};
    if (plan && trackingBefore !== source) {
      // URL-targeted pushes do not advance the named tracking ref themselves.
      // Preserve a concurrent Fetch rather than overwriting its newer observation.
      const updated = await runGit(repo, ['update-ref',plan.trackingRef,source,trackingBefore]);
      if (!updated.ok) {
        const current = await out(repo, ['rev-parse','--verify','--quiet',plan.trackingRef]);
        if (current === trackingBefore || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(current)) return {
          ...r, ok:false, code:'PUSH_UNCONFIRMED', pushAccepted:true,
          stderr:'The server accepted this snapshot, but the local tracking ref could not be refreshed. Fetch before retrying.',
        };
      }
    }
    r.verified = true;
    r.lfsFastPath = !!plan;
  }
  const pushOutput = `${r.stdout}\n${r.stderr}`;
  let mrUrl = mergeRequestUrl(pushOutput);
  let mrUrlFallback = false;
  if (r.ok !== false && !mrUrl && opts.mergeRequest) {
    // A fork can fetch from upstream but publish to a different project.
    const remoteUrl = urls[0];
    mrUrl = mergeRequestCreateUrl(
      remoteUrl,
      opts.branch,
      opts.mrTarget,
      opts.mrTitle,
    );
    mrUrlFallback = !!mrUrl;
  }
  const mrWarningLine = opts.mergeRequest
    ? pushOutput.split(/\r?\n/).map((line) => line.replace(/^remote:\s*/i, '').trim())
      .find((line) => /(?:warning|error).*push options|push options.*(?:warning|error)/i.test(line))
    : '';
  const extra = {
    ...(mrUrl ? { mrUrl, mrUrlFallback } : {}),
    ...(mrWarningLine ? { mrWarning: mrWarningLine } : {}),
  };
  return Object.keys(extra).length ? { ...r, ...extra } : r;
}
async function remotes(repo) {
  const raw = await modelOut(repo, ['remote']);
  return raw ? raw.split('\n').filter(Boolean) : [];
}
function displayRemoteUrl(rest) {
  const url = rest.replace(/\s+\(\w+\)$/, '');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  try {
    const parsed = new URL(url);
    parsed.username = parsed.password = parsed.search = parsed.hash = '';
    return parsed.href;
  } catch { return ''; }
}
async function remoteInfo(repo) {
  return pushRemoteInfo(await modelOut(repo, ['remote', '-v']));
}
function pushRemoteInfo(raw) {
  const seen = new Map();
  for (const line of (raw || '').split('\n').filter(Boolean)) {
    const [name, rest] = line.split('\t');
    if (!name || !rest) continue;
    if (seen.has(name) && !/\s+\(push\)$/.test(rest)) continue;
    seen.set(name, displayRemoteUrl(rest));
  }
  return [...seen].map(([name, url]) => ({ name, url }));
}
/** Branch names that exist on a given remote, e.g. remoteBranches(r,'origin') -> ['main','dev']. */
async function remoteBranches(repo, remote) {
  const raw = await modelOut(
    repo,
    ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${remote}`]
  );
  const prefix = `${remote}/`;
  return (raw || '')
    .split('\n')
    .filter((n) => n.startsWith(prefix) && !n.endsWith('/HEAD'))
    .map((n) => n.slice(prefix.length))
    .filter((n) => n && n !== 'claude-connector'); // hide the coordination registry branch
}
/**
 * Switch branches, deciding what happens to uncommitted work.
 *
 *   keep    - carry the changes across. git refuses when they would be overwritten,
 *             and that refusal is the right answer: it protects work.
 *   stash   - put them aside, switch, put them back.
 *   discard - throw them away (checkout --force). Tracked files only, which is what
 *             --force means; untracked files are never touched by it.
 */
/** Names git will accept for a remote. Checked here so the error is ours, not git's. */
function remoteNameProblem(name) {
  if (!name) return 'give the remote a name';
  if (/\s/.test(name)) return 'a remote name cannot contain spaces';
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return 'use letters, digits, dot, dash or underscore';
  return '';
}

async function addRemote(repo, name, url) {
  const bad = remoteNameProblem(name);
  if (bad) return { ok: false, stderr: bad };
  if (!url || !String(url).trim()) return { ok: false, stderr: 'give the repository URL' };
  return runGitMut(repo, ['remote', 'add', name, String(url).trim()]);
}

/**
 * Point an existing remote at a new URL, keeping the old one reachable.
 *
 * The old URL is preserved under a free name (origin-old, origin-old-2, ...) rather than
 * discarded: a teammate may have commits pushed only to the old host, and `git push
 * origin-old` still has to reach them. A fixed name would be overwritten on a SECOND move
 * and lose the first; the rotating name keeps every prior address.
 */
async function setRemoteUrl(repo, name, url) {
  const nm = String(name || '').trim();
  const badName = remoteNameProblem(nm);
  if (badName) return { ok: false, stderr: badName };
  const to = String(url || '').trim();
  if (!to) return { ok: false, stderr: 'give the repository URL' };

  const current = (await out(repo, ['remote', 'get-url', nm])) || '';
  if (current && current.trim() !== to) {
    const existing = new Set(((await out(repo, ['remote'])) || '').split('\n').map((s) => s.trim()).filter(Boolean));
    let keep = `${nm}-old`;
    for (let i = 2; existing.has(keep); i++) keep = `${nm}-old-${i}`;
    // Best effort: preserving the old address must never block the repoint itself.
    await runGitMut(repo, ['remote', 'add', keep, current.trim()]).catch(() => {});
  }
  const r = await runGitMut(repo, ['remote', 'set-url', nm, to]);
  if (!r.ok) return { ok: false, stderr: r.stderr || 'could not set the remote URL' };
  return { ok: true, url: to };
}

/**
 * Does the URL host a coordination registry? After a move, the owner must have pushed the
 * claude-connector branch too, or coordination silently dies when everyone repoints. This
 * is the pre-flight the reconnect uses to warn.
 */
async function remoteHasRegistry(repo, url) {
  const r = await runGit(repo, ['ls-remote', '--heads', String(url || '').trim(), 'claude-connector'],
    { timeoutMs: 15000, env: { GIT_TERMINAL_PROMPT: '0' } });
  if (!r.ok) return { ok: false, stderr: r.stderr || 'could not reach that repository' };
  return { ok: true, hasRegistry: /\bclaude-connector\b/.test(r.stdout || '') };
}

/**
 * Can git reach this URL, and is it a repository?
 *
 * ls-remote is the cheapest question that answers both, and it is capped: a wrong host
 * can otherwise hang on a credential prompt or a DNS timeout for minutes.
 */
async function testRemote(repo, url) {
  const r = await runGit(repo, ['ls-remote', '--heads', String(url || '').trim()],
    { timeoutMs: 15000, env: { GIT_TERMINAL_PROMPT: '0' } });
  if (r.ok) {
    const n = (r.stdout || '').split('\n').filter(Boolean).length;
    return { ok: true, branches: n };
  }
  return { ok: false, stderr: r.stderr || 'could not reach that repository' };
}

/**
 * Cheap bounded access probe for a repository whose coordination registry is not enabled.
 * An initialized repo gets the same answer from its normal Sync fetch, so this is not run
 * there and never adds a second round trip to the hot path.
 */
async function probeRemoteAccess(repo, remote = 'origin', timeoutMs = 4000) {
  // HEAD is enough to authenticate and avoids asking the host to enumerate every branch.
  return runGit(repo, ['ls-remote', String(remote || 'origin').trim(), 'HEAD'], {
    timeoutMs,
    readOnly: true,
  });
}

async function checkout(repo, branch, opts = {}) {
  const mode = opts.localChanges || 'keep';
  if (mode === 'discard') return runGitMut(repo, ['checkout', '--force', branch]);
  if (mode !== 'stash') return runGitMut(repo, ['checkout', branch]);

  // Only stash when something is actually there: `stash push` on a clean tree stores
  // nothing, and the `pop` afterwards would then restore somebody else's stash.
  const saved = await parkWork(repo, 'GitConnector: switching to ' + branch);
  if (!saved.ok) return saved;
  if (!saved.sha) return runGitMut(repo, ['checkout', branch]);
  const co = await runGitMut(repo, ['checkout', branch]);
  const pop = await restoreSnapshot(repo, saved.sha);
  if (!co.ok) {
    if (!pop.ok) return { ...co, stashKept:true, stderr: [co.stderr, 'Local work remains in the stash.', pop.stderr].filter(Boolean).join('\n') };
    return co;
  }
  if (!pop.ok) {
    return { ...co, stashConflict: true,
      out: 'Switched to ' + branch + '. Check local changes and the saved stash. ' + (pop.stderr || '') };
  }
  return pop.dropWarning ? { ...co, dropWarning: pop.dropWarning } : co;
}
/** `checkout: false` creates the branch without leaving the current one. */
function createBranch(repo, name, { checkout: co = true, from = '' } = {}) {
  const args = co ? ['checkout', '-b', name] : ['branch', name];
  if (from) args.push(from);
  return runGitMut(repo, args);
}

/**
 * Run a git command typed by the user and return its output.
 *
 * Deliberately git-only and non-interactive: this is a console for git, not a shell.
 * GIT_TERMINAL_PROMPT=0 matters - without it a command that wants credentials would
 * block forever on a prompt nobody can see or answer.
 */
function runUserGit(repo, argv, timeoutOrOptions) {
  // The third parameter used to be a number. Keep that form, while also accepting the
  // normal { timeoutMs, signal } shape used by every other runner.
  const opts = timeoutOrOptions && typeof timeoutOrOptions === 'object'
    ? timeoutOrOptions
    : { timeoutMs: timeoutOrOptions };
  const defaultMs = isNetworkGit(argv) ? GIT_TIMEOUTS.interactiveNetwork : GIT_TIMEOUTS.userCommand;
  const timeoutMs = operationDeadline.budget(opts.timeoutMs || defaultMs);
  const signal = operationDeadline.signal(opts.signal || null);
  if (signal && signal.aborted) return Promise.resolve(cancelledResult('abort', timeoutMs));
  return new Promise((resolve) => {
    let control;
    const child = execFile(
      'git',
      ['-c', 'protocol.ext.allow=never', ...argv],
      {
        cwd: repo,
        // The console has no terminal to prompt into, so git's own prompt stays off - but
        // the credential manager has its own window and can still ask, which is the only
        // way a typed `git push` in here could ever authenticate.
        env: gitEnvironment({ GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_OPTIONAL_LOCKS: '0' }),
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      async (err, stdout, stderr) => {
        if (err && String(err.code) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          await control.stop('maxBuffer');
        }
        control.cleanup();
        await control.waitForKill();
        const reason = control.reason();
        let errorText = stderr || '';
        if (reason === 'timeout' && !String(errorText).trim()) {
          errorText = `git command timed out after ${timeoutMs} ms`;
        }
        resolve({
          ok: !err && !reason,
          code: reason ? 1 : err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout: stdout || '',
          stderr: errorText,
          timedOut: reason === 'timeout',
          aborted: reason === 'abort',
        });
      }
    );
    control = controlProcess(child, { timeoutMs, signal });
  });
}

/**
 * Check out a remote branch by creating (or switching to) a local tracking branch.
 * `remoteRef` looks like "origin/Dani/feature-3" -> local "Dani/feature-3".
 */
async function checkoutRemote(repo, remoteRef) {
  const slash = remoteRef.indexOf('/');
  const local = slash >= 0 ? remoteRef.slice(slash + 1) : '';
  if (!local) return { ok: false, stderr: `"${remoteRef}" is not a remote branch (expected remote/branch).` };
  const localRef = 'refs/heads/' + local;
  const remoteName = 'refs/remotes/' + remoteRef;
  const rows = await modelOut(repo, ['for-each-ref','--format=%(refname)%09%(upstream)', localRef, remoteName]);
  const refs = new Map(rows.split('\n').map(line => line.split('\t')));
  if (!refs.has(remoteName)) return {ok:false, stderr:'Remote branch not found. Fetch and try again.'};
  if (refs.has(localRef)) {
    if (refs.get(localRef) !== remoteName) return {ok:false, code:'TRACKING_MISMATCH',
      stderr:'The local branch has a different upstream or none. Create a new local branch from the selected remote branch.'};
    return runGitMut(repo, ['checkout', local]);
  }
  return runGitMut(repo, ['checkout', '-b', local, '--track', remoteRef]);
}

/**
 * Look at an old commit and come back exactly where you were.
 *
 * `git checkout <sha>` alone leaves HEAD detached with no way back in the UI, and refuses
 * (or drags along) uncommitted work. Here the branch and any local work are recorded
 * first: work goes into a stash the app owns, the record lives in .git, and Return puts
 * the branch and the work back. Nothing is ever dropped unless it came back in full.
 */
const COMMIT_VIEW_FILE = 'gitconnector-commit-view.json';
async function commitViewPath(repo) {
  const p = await out(repo, ['rev-parse', '--path-format=absolute', '--git-path', COMMIT_VIEW_FILE]);
  return p ? p.trim() : '';
}
async function readCommitView(repo) {
  const file = await commitViewPath(repo);
  try {
    const view = JSON.parse(fs.readFileSync(file, 'utf8'));
    return view && typeof view === 'object' && /^[0-9a-f]{40,64}$/i.test(view.target || '') ? view : null;
  } catch { return null; }
}
async function operationInProgress(repo) {
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG']) {
    const p = await out(repo, ['rev-parse', '--path-format=absolute', '--git-path', name]);
    if (p && fs.existsSync(p.trim())) return name;
  }
  return '';
}
async function dirtyTree(repo) {
  const st = await status(repo);
  return !!(st.staged.length || st.unstaged.length || st.untracked.length);
}
/** Park anything uncommitted in an app-owned stash; '' when there was nothing to park. */
async function parkWork(repo, message) {
  if (!await dirtyTree(repo)) return { ok: true, sha: '' };
  const marker = crypto.randomUUID();
  const r = await runGitMut(repo, ['stash', 'push', '-u', '-m', message + ' [' + marker + ']']);
  if (!r.ok) return { ok: false, stderr: r.stderr || 'could not put local changes aside' };
  if (/No local changes to save/i.test(r.stdout || '')) return { ok: true, sha: '' };
  const recent = await out(repo, ['stash','list','-n','10','--format=%H %gs']);
  const sha = (recent || '').split('\n').find(line => line.endsWith('[' + marker + ']'))?.split(' ')[0];
  return sha ? { ok: true, sha } : { ok: false, stderr: 'Could not identify the new stash. Check the stash list before continuing.' };
}
// The stack can move during a network operation. Restore only our own entry,
// including the distinction between staged and unstaged edits to the same file.
async function restoreSnapshot(repo, sha) {
  const applied = await runGitMut(repo, ['stash', 'apply', '--index', sha]).catch(e => ({ok:false, stderr:String(e)}));
  if (!applied.ok) return applied;
  const dropped = await stashDrop(repo, sha).catch(e => ({ok:false, stderr:String(e)}));
  return {ok:true, dropWarning: dropped.ok ? '' : dropped.stderr || 'A backup remains in the stash.'};
}
async function commitView(repo) {
  const view = await readCommitView(repo);
  if (!view) return { active: false };
  const branch = await out(repo, ['symbolic-ref', '--short', '-q', 'HEAD']);
  // Switched to a branch some other way: the look at the old commit is over, but the
  // parked work is still owed back, so the record stays until Return restores it.
  return { active: true, onBranch: (branch || '').trim(), ...view };
}
async function checkoutCommit(repo, sha) {
  if (!/^[0-9a-f]{7,64}$/i.test(String(sha || ''))) return { ok: false, stderr: 'invalid commit id' };
  const busy = await operationInProgress(repo);
  if (busy) return { ok: false, stderr: `finish or abort the operation in progress first (${busy})` };
  const target = ((await out(repo, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])) || '').trim();
  if (!target) return { ok: false, stderr: 'that commit is not in this repository' };
  const existing = await readCommitView(repo);
  const short = target.slice(0, 8);
  let view = existing;
  let keptAside = '';
  if (existing) {
    // Already looking at an old commit: anything changed meanwhile is kept, never mixed
    // into the work that is owed back to the branch.
    const parked = await parkWork(repo, `GitConnector: changes made while viewing ${existing.target.slice(0, 8)}`);
    if (!parked.ok) return parked;
    keptAside = parked.sha;
  } else {
    const branch = ((await out(repo, ['symbolic-ref', '--short', '-q', 'HEAD'])) || '').trim();
    const head = ((await out(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])) || '').trim();
    const parked = await parkWork(repo, `GitConnector: kept while viewing ${short}${branch ? ' (from ' + branch + ')' : ''}`);
    if (!parked.ok) return parked;
    view = { branch, returnTo: head, stash: parked.sha, at: new Date().toISOString() };
  }
  view = { ...view, target };
  // Written before HEAD moves: a crash in between still leaves the way back on disk.
  const file = await commitViewPath(repo);
  try { fs.writeFileSync(file, JSON.stringify(view, null, 2)); }
  catch (e) {
    const restore = existing ? keptAside : view.stash;
    if (restore) await restoreSnapshot(repo, restore);
    return { ok: false, stderr: 'could not record the way back: ' + String(e.message || e) };
  }
  const co = await runGitMut(repo, ['checkout', '--detach', target]);
  if (!co.ok) {
    if (!existing) {
      try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
      if (view.stash) await restoreSnapshot(repo, view.stash);
    } else {
      try { fs.writeFileSync(file, JSON.stringify(existing, null, 2)); } catch { /* keep return metadata */ }
      if (keptAside) await restoreSnapshot(repo, keptAside);
    }
    return co;
  }
  return { ok: true, target, branch: view.branch, stashed: !!view.stash, keptAside };
}
async function returnFromCommit(repo) {
  const view = await readCommitView(repo);
  if (!view) return { ok: false, stderr: 'not viewing an old commit' };
  const busy = await operationInProgress(repo);
  if (busy) return { ok: false, stderr: `finish or abort the operation in progress first (${busy})` };
  const parked = await parkWork(repo, `GitConnector: changes made while viewing ${view.target.slice(0, 8)}`);
  if (!parked.ok) return parked;
  const back = view.branch ? ['checkout', view.branch] : ['checkout', '--detach', view.returnTo || 'HEAD'];
  const co = await runGitMut(repo, back);
  if (!co.ok) {
    if (parked.sha) await restoreSnapshot(repo, parked.sha);
    return co;
  }
  const file = await commitViewPath(repo);
  const result = { ok: true, branch: view.branch, keptAside: parked.sha, restored: false };
  if (view.stash) {
    const listed = ((await out(repo, ['stash', 'list', '--format=%H'])) || '').split('\n').map(x => x.trim());
    if (!listed.includes(view.stash)) {
      result.stashMissing = true;
    } else {
      let applied = await runGitMut(repo, ['stash', 'apply', '--index', view.stash]);
      // --index refuses when the staged half no longer applies; the work itself still can.
      if (!applied.ok && !await dirtyTree(repo)) applied = await runGitMut(repo, ['stash', 'apply', view.stash]);
      if (!applied.ok) {
        try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
        return { ...result, stashConflict: true, stash: view.stash,
          out: 'Back on ' + (view.branch || 'the previous commit') + ', but your changes did not apply cleanly. They are safe in the stash list.' };
      }
      result.restored = true;
      const dropped = await stashDrop(repo, view.stash);
      if (!dropped.ok) result.dropWarning = dropped.stderr;
    }
  }
  try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
  return result;
}

/** Delete a LOCAL branch (never a remote one). -d refuses unmerged; force uses -D. */
function deleteBranch(repo, name, { force = false } = {}) {
  return runGit(repo, ['branch', force ? '-D' : '-d', name]);
}

/**
 * Rename a LOCAL branch. Works on the current branch too - git moves HEAD with it.
 *
 * Plain -m, never -M: the forcing form overwrites an existing branch of the target name
 * and takes its commits with it. A name collision is something to report, not to resolve
 * by deleting someone's work.
 */
function renameBranch(repo, from, to) {
  return runGit(repo, ['branch', '-m', from, to]);
}

async function tags(repo) {
  const raw = await out(repo, ['tag', '--sort=-creatordate', '--format=%(refname:short)']);
  return raw ? raw.split('\n').filter(Boolean).slice(0, 200) : [];
}

async function stashes(repo) {
  const raw = await out(repo, ['stash', 'list', '--format=%gd: %gs']);
  return raw ? raw.split('\n').filter(Boolean) : [];
}

/**
 * The marker that says an entry was made by this app, and for which files.
 *
 * `git stash push -- <paths>` snapshots the WHOLE working tree and only resets the paths
 * given, so the entry itself cannot say which files it was made for - `stash show` lists
 * everything that happened to be dirty at the time. Measured: stashing a.txt while b.txt
 * was also modified produces an entry listing both. So the paths are written into the
 * message, which is the one part of an entry we control.
 */
// Its own word, not the plain product name: pull() writes "GitConnector: before pull"
// for its safety stash, and a prefix test on the name alone read that sentence as a
// one-item file list called "before pull" - an entry reported as ours, whose real
// contents were never looked at and whose Restore ran checkout on a path that does not
// exist.
const STASH_TAG = 'GitConnector-files:';

function stashMessageFor(files) {
  return `${STASH_TAG} ${files.join(' | ')}`;
}
function stashFilesFrom(message) {
  const at = String(message || '').indexOf(STASH_TAG);
  if (at < 0) return null; // somebody else's stash - we do not know its shape
  return String(message)
    .slice(at + STASH_TAG.length)
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Every stash entry with a stable identity.
 *
 * stash@{N} is a position in a reflog and shifts the moment another entry is pushed, so
 * anything that has to survive a round trip through the UI uses the commit id instead.
 */
async function stashList(repo) {
  const US = String.fromCharCode(31);
  const raw = await out(repo, ['stash', 'list', `--format=%H${US}%gd${US}%gs${US}%ct`]);
  if (!raw) return [];
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const [sha, ref, subject, ts] = line.split(US);
    const mine = stashFilesFrom(subject);
    rows.push({
      sha,
      ref,
      subject,
      at: Number(ts) * 1000 || 0,
      // Ours: exactly the files it was taken for. Somebody else's: whatever the snapshot
      // holds, which is the honest answer for an entry we did not shape.
      files: mine,
      ours: !!mine,
    });
  }
  // Everything else about every entry, in TWO processes rather than one per entry and
  // two more per file inside it. The sidebar rebuilds whenever the refs move - which the
  // coordination sync does about once a minute - so a fan-out here is paid all day.
  const foreign = rows.filter((r) => !r.files);
  if (foreign.length) {
    const named = await Promise.all(
      foreign.map((r) => out(repo, ['stash', 'show', '--name-only', '--no-color', r.sha]))
    );
    foreign.forEach((r, i) => {
      r.files = named[i] ? named[i].split('\n').map((x) => x.trim()).filter(Boolean) : [];
    });
  }

  // A stash holds up to three snapshots: the working tree, the index as it stood, and -
  // when it was taken with -u - the untracked files. Two of those matter here.
  //
  // The index one differs from the working tree when a file was staged and then edited
  // again ("MM"): a restore gives back the newer of the two, so the other exists only
  // inside the entry and deleting the entry is when it stops existing.
  //
  // The untracked one is invisible to `stash show`, so an entry made by `git stash -u`
  // elsewhere listed only its tracked files - and "Restore and delete" then threw the
  // untracked ones away without ever having shown them.
  const probes = [];
  for (const r of rows) {
    for (const f of r.files) probes.push(`${r.sha}:${f}`, `${r.sha}^2:${f}`);
  }
  const blob = new Map();
  if (probes.length) {
    const bc = await runGit(repo, ['cat-file', '--batch-check=%(objectname)'], { readOnly: true, input: probes.join('\n') + '\n' });
    const lines = bc.ok ? bc.stdout.split('\n') : [];
    probes.forEach((p, i) => {
      const v = (lines[i] || '').trim();
      blob.set(p, /^[0-9a-f]{40,64}$/.test(v) ? v : null);
    });
  }
  // Untracked files live on a third parent, which exists only when -u was used. One read
  // each, all at once: this list is rebuilt whenever the refs move, so a sequential loop
  // over twenty entries is a second of git on the background poll.
  const untracked = await Promise.all(
    rows.map((r) => out(repo, ['ls-tree', '-r', '--name-only', `${r.sha}^3`]))
  );
  rows.forEach((r, i) => {
    r.staged = r.files.filter((f) => {
      const w = blob.get(`${r.sha}:${f}`);
      const ix = blob.get(`${r.sha}^2:${f}`);
      return w && ix && w !== ix;
    });
    r.untracked = untracked[i] ? untracked[i].split('\n').map((x) => x.trim()).filter(Boolean) : [];
    if (r.untracked.length) r.files = r.files.concat(r.untracked.filter((f) => !r.files.includes(f)));
  });
  return rows;
}

/** Take the given paths out of the working tree and remember them. */
async function stashPush(repo, files) {
  if (!files || !files.length) return { ok: false, stderr: 'no files given' };
  const r = await runGitMut(repo, ['stash', 'push', '-m', stashMessageFor(files), '--', ...files]);
  if (!r.ok) return { ok: false, stderr: r.stderr || 'git stash failed' };
  // "No local changes to save" is an exit-0 no-op: there would be no entry, and a later
  // restore would take somebody else's. Say so instead.
  if (/No local changes to save/i.test(r.stdout || '')) {
    return { ok: false, stderr: 'nothing to stash - those files have no local changes' };
  }
  const sha = await out(repo, ['rev-parse', 'refs/stash']);
  return { ok: true, sha: sha || '' };
}

/**
 * Would restoring this entry overwrite work that is not in it?
 *
 * `git checkout <stash> -- <path>` does exactly what it is told and says nothing, so the
 * question has to be asked before, not after: for each file, does the copy on disk now
 * differ from what the stash holds AND from what HEAD holds? If it does, there is local
 * work that neither side knows about, and restoring would erase it.
 */
async function stashConflicts(repo, sha, files) {
  if (!/^[0-9a-f]{40,64}$/i.test(String(sha || ''))) return [];
  const at = [];
  for (const value of files || []) {
    let f;
    let full;
    try {
      f = normalizeRepoRelative(value);
      full = resolveRepoRelative(repo, f, { mustExist: false });
    } catch {
      // An unsafe path is a conflict by definition: restoring it must require the caller
      // to stop rather than treating it as clear and reaching the filesystem later.
      at.push(String(value || ''));
      continue;
    }
    // Three places the file can be, and the restore writes over two of them: checkout
    // replaces what is on disk, and the reset that follows replaces what is in the index.
    const [inStash, inIndex, inHead] = await Promise.all([
      out(repo, ['rev-parse', `${sha}:${f}`]),
      out(repo, ['rev-parse', `:0:${f}`]),
      out(repo, ['rev-parse', `HEAD:${f}`]),
    ]);
    let onDisk = null;
    try {
      if (fs.existsSync(full)) {
        onDisk = await out(repo, ['hash-object', '--', full]);
      }
    } catch { /* unreadable: treat as absent */ }
    // Content that is in NEITHER the stash nor the last commit exists only here, and the
    // restore is about to remove it. The first version of this asked git whether the file
    // was "dirty" - a working-tree-versus-index question - so work that had been STAGED
    // and not touched since read as clean, no warning appeared, and the restore wiped it
    // out of the index with nothing left pointing at it.
    const doomed = (blob) => blob && blob !== inStash && blob !== inHead;
    if (doomed(onDisk) || doomed(inIndex)) at.push(f);
  }
  return at;
}

/**
 * Put a stash entry's files back. Only the files the entry was taken FOR - a pathspec
 * stash snapshots the whole tree, and `git stash apply` would restore all of it, dragging
 * unrelated changes back with it.
 *
 * The restored change lands as an ordinary unstaged modification, which is what it was
 * before it was stashed. `checkout` stages it, so it is unstaged again afterwards.
 */
async function stashRestore(repo, sha, files, { drop = false } = {}) {
  if (!/^[0-9a-f]{40,64}$/i.test(String(sha || ''))) {
    return { ok: false, stderr: 'invalid stash id' };
  }
  let list = files && files.length ? files : null;
  if (!list) return { ok: false, stderr: 'nothing to restore' };
  try {
    list = list.map((value) => {
      const relative = normalizeRepoRelative(value);
      resolveRepoRelative(repo, relative, { mustExist: false });
      return relative;
    });
  } catch (error) {
    return { ok: false, stderr: `unsafe stash path: ${String(error && error.message || error)}` };
  }
  // Which snapshot holds each path. A file that was DELETED when the entry was made is
  // in none of them, and one such path used to fail the whole checkout - it is atomic,
  // so the ordinary modifications beside it were not restored either, and the entry
  // could never be opened at all.
  const where = new Map();
  for (const f of list) {
    /* eslint-disable no-await-in-loop */
    if (await out(repo, ['rev-parse', `${sha}:${f}`])) where.set(f, sha);
    else if (await out(repo, ['rev-parse', `${sha}^3:${f}`])) where.set(f, `${sha}^3`); // untracked half
    else where.set(f, null); // deleted in the entry
  }
  const restored = [];
  const failed = [];
  for (const [f, rev] of where) {
    if (rev) {
      const co = await runGitMut(repo, ['checkout', rev, '--', `:(literal)${f}`]);
      if (!co.ok) { failed.push(`${f}: ${co.stderr || 'checkout failed'}`); continue; }
      await runGitMut(repo, ['reset', '-q', 'HEAD', '--', `:(literal)${f}`]);
      restored.push(f);
      continue;
    }
    // The entry records this file as gone, so restoring it means removing it here.
    try {
      const full = resolveRepoRelative(repo, f, { mustExist: false });
      fs.rmSync(full, { force: true });
      await runGitMut(repo, ['reset', '-q', 'HEAD', '--', `:(literal)${f}`]);
      restored.push(f);
    } catch (e) {
      failed.push(`${f}: ${String(e.message || e)}`);
    }
  }
  if (failed.length && !restored.length) return { ok: false, stderr: failed.join('\n') };
  if (drop) {
    // Never delete an entry that did not fully come back. A partial restore followed by
    // a drop is the one sequence where the app itself loses the work.
    if (failed.length) {
      return { ok: true, restored, dropWarning: 'the entry was kept - some files did not come back:\n' + failed.join('\n') };
    }
    const d = await stashDrop(repo, sha);
    if (!d.ok) return { ok: true, restored, dropWarning: d.stderr };
  }
  return { ok: true, restored, warning: failed.length ? failed.join('\n') : undefined };
}

/**
 * Drop one entry by commit id.
 *
 * `git stash drop` only takes a stash@{N}, and N shifts, so the position is looked up
 * fresh against the commit id at the moment of dropping rather than trusted from
 * whenever the panel was drawn.
 */
async function stashDrop(repo, sha) {
  // `git stash drop` only takes a POSITION, and a position is not an identity: the moment
  // any other process pushes a stash - the CLI, a hook, Fork - every index shifts by one
  // and the drop lands on somebody else's entry. That was measured: with a few entries
  // made outside this app, resolving the position took about a second, and an external
  // push inside that second deleted the wrong work and reported success.
  //
  // The window cannot be closed with two processes, so it is made RECOVERABLE instead.
  // git prints what it deleted - "Dropped stash@{1} (7e4d67c...)" - and `git stash store`
  // puts a stash commit back on the stack. So: drop, read what actually went, and if it
  // was not the entry asked for, put it straight back and try again.
  const listShas = async () => {
    const raw = await out(repo, ['stash', 'list', '--format=%H']);
    return raw ? raw.split('\n').map((x) => x.trim()).filter(Boolean) : [];
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await listShas();
    const idx = before.indexOf(sha);
    if (idx < 0) {
      return attempt === 0
        ? { ok: false, stderr: 'that stash entry is no longer there' }
        : { ok: true }; // an earlier pass in this loop removed it
    }
    const r = await runGitMut(repo, ['stash', 'drop', `stash@{${idx}}`]);
    if (!r.ok) return { ok: false, stderr: r.stderr || 'could not drop the entry' };
    const said = /\(([0-9a-f]{7,64})\)/.exec(`${r.stdout || ''}\n${r.stderr || ''}`);
    const dropped = said ? said[1] : null;
    if (!dropped || dropped === sha || sha.startsWith(dropped)) return { ok: true };
    // The wrong one. Put it back before anything else happens - the content is still in
    // the object database, and `stash store` re-attaches it to the stack.
    const back = await runGitMut(repo, ['stash', 'store', '-m', 'restored by GitConnector', dropped]);
    if (!back.ok) {
      return {
        ok: false,
        stderr: `another program changed the stash at the same moment and git deleted the wrong entry (${dropped.slice(0, 8)}). ` +
          `It could not be put back automatically - recover it with:  git stash store ${dropped}`,
      };
    }
  }
  return { ok: false, stderr: 'the stash kept changing while this was running - nothing was deleted; try again' };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/** Parse enough of a git unified diff to give every +/- row a stable UI identifier. */
function parseUnifiedDiff(diffText) {
  const source = String(diffText == null ? '' : diffText);
  if (source.includes(NUL)) return { files: [], lines: [], error: 'a unified diff cannot contain NUL bytes' };
  const lines = source.split('\n');
  // A final newline is a delimiter, not an extra hunk row. Real blank content lines carry
  // a diff prefix (` `, `+` or `-`) and are therefore not lost here.
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const files = [];
  let file = null;
  let hunk = null;
  let nextHunkIndex = 0;
  const ensureFile = () => {
    if (!file) {
      file = { index: files.length, header: [], hunks: [] };
      files.push(file);
    }
    return file;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const meta = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (meta.startsWith('diff --git ')) {
      file = { index: files.length, header: [raw], hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    const hm = HUNK_HEADER_RE.exec(meta);
    if (hm) {
      const f = ensureFile();
      hunk = {
        index: nextHunkIndex++,
        fileIndex: f.index,
        lineIndex: i,
        oldStart: Number(hm[1]),
        oldCount: hm[2] == null ? 1 : Number(hm[2]),
        newStart: Number(hm[3]),
        newCount: hm[4] == null ? 1 : Number(hm[4]),
        suffix: hm[5] || '',
        rows: [],
      };
      f.hunks.push(hunk);
      continue;
    }
    if (hunk) {
      hunk.rows.push({ raw, lineIndex: i, hunkLineIndex: hunk.rows.length });
    } else {
      ensureFile().header.push(raw);
    }
  }
  return { files, lines, error: null };
}

/**
 * Rows the renderer may select. IDs are just positions in this exact diff (`L42`), so
 * duplicate text and duplicate line numbers remain unambiguous. If the diff changes
 * before the click arrives, git apply rejects the stale patch without touching the index.
 */
function selectableLinesFromParsed(parsed) {
  if (!parsed || parsed.error) return [];
  const result = [];
  for (const file of parsed.files) {
    for (const hunk of file.hunks) {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      for (const row of hunk.rows) {
        const kind = row.raw[0];
        if (kind === '-') {
          result.push({
            id: `L${row.lineIndex}`, lineIndex: row.lineIndex,
            fileIndex: file.index, hunkIndex: hunk.index, hunkLineIndex: row.hunkLineIndex,
            kind: 'delete', oldLine, newLine: null,
            text: row.raw.slice(1).replace(/\r$/, ''),
          });
          oldLine++;
        } else if (kind === '+') {
          result.push({
            id: `L${row.lineIndex}`, lineIndex: row.lineIndex,
            fileIndex: file.index, hunkIndex: hunk.index, hunkLineIndex: row.hunkLineIndex,
            kind: 'add', oldLine: null, newLine,
            text: row.raw.slice(1).replace(/\r$/, ''),
          });
          newLine++;
        } else if (kind === ' ') {
          oldLine++;
          newLine++;
        }
      }
    }
  }
  return result;
}

function selectableDiffLines(diffText) {
  return selectableLinesFromParsed(parseUnifiedDiff(diffText));
}

function selectedDiffIndexes(parsed, selections) {
  // Reuse the parse already paid for by the builder. A normal pane is capped at 400 KB,
  // but avoiding a second parse still matters when selections update on every click.
  const changes = selectableLinesFromParsed(parsed);
  const valid = new Set(changes.map((x) => x.lineIndex));
  const byHunkRow = new Map(changes.map((x) => [`${x.hunkIndex}:${x.hunkLineIndex}`, x.lineIndex]));
  const selected = new Set();
  const addGlobal = (n) => {
    const at = Number(n);
    if (Number.isInteger(at) && valid.has(at)) selected.add(at);
  };
  const addHunk = (h, row) => {
    const at = byHunkRow.get(`${Number(h)}:${Number(row)}`);
    if (at != null) selected.add(at);
  };
  const add = (item) => {
    if (Number.isInteger(item)) { addGlobal(item); return; }
    if (typeof item === 'string') {
      let m = /^L(\d+)$/.exec(item);
      if (m) { addGlobal(m[1]); return; }
      m = /^H?(\d+):(\d+)$/.exec(item);
      if (m) addHunk(m[1], m[2]);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (typeof item.id === 'string') {
      const m = /^L(\d+)$/.exec(item.id);
      if (m) { addGlobal(m[1]); return; }
    }
    if (item.hunkIndex != null) {
      if (item.start != null && item.end != null) {
        const from = Math.min(Number(item.start), Number(item.end));
        const to = Math.max(Number(item.start), Number(item.end));
        for (let n = from; n <= to; n++) addHunk(item.hunkIndex, n);
        return;
      }
      const row = item.hunkLineIndex != null ? item.hunkLineIndex : item.lineIndex;
      if (row != null) { addHunk(item.hunkIndex, row); return; }
    }
    if (item.start != null && item.end != null) {
      const from = Math.min(Number(item.start), Number(item.end));
      const to = Math.max(Number(item.start), Number(item.end));
      for (let n = from; n <= to; n++) addGlobal(n);
      return;
    }
    if (item.lineIndex != null) addGlobal(item.lineIndex);
  };
  for (const item of Array.isArray(selections) ? selections : [selections]) add(item);
  return selected;
}

function formatHunkRange(start, count) {
  return count === 1 ? String(start) : `${start},${count}`;
}

function generatedFileHeader(file, selected, { reverse }) {
  let header = file.header.slice();
  // A working-tree file that was deleted has /dev/null as its target. Staging only SOME
  // deleted rows means the target is a smaller ordinary file, not /dev/null. Remove the
  // deletion metadata and restore a b/... target. (For reverse/unstage, /dev/null is the
  // actual current index side and must stay.)
  const deletion = header.some((l) => /^deleted file mode /.test(l));
  if (!deletion || reverse) return header;
  const deletions = [];
  for (const h of file.hunks) {
    for (const row of h.rows) if (row.raw[0] === '-') deletions.push(row.lineIndex);
  }
  if (deletions.length && deletions.every((i) => selected.has(i))) return header;
  header = header.filter((l) => !/^deleted file mode /.test(l) && !/^index /.test(l));
  const oldHeader = header.find((l) => /^--- /.test(l)) || '';
  const sourcePath = oldHeader.slice(4);
  let targetPath = sourcePath;
  if (targetPath.startsWith('a/')) targetPath = 'b/' + targetPath.slice(2);
  else if (targetPath.startsWith('"a/')) targetPath = '"b/' + targetPath.slice(3);
  const plus = header.findIndex((l) => /^\+\+\+ /.test(l));
  if (plus >= 0 && /^\+\+\+ \/dev\/null\r?$/.test(header[plus])) {
    const cr = header[plus].endsWith('\r') ? '\r' : '';
    header[plus] = `+++ ${targetPath.replace(/\r$/, '')}${cr}`;
  }
  return header;
}

/**
 * Build a valid patch containing only the selected +/- rows.
 *
 * Forward (Stage): an unselected addition is omitted; an unselected deletion becomes
 * context so the old line stays in the index. Reverse (Unstage) is the mirror image: an
 * unselected addition becomes context and an unselected deletion is omitted. Treating
 * both directions alike is the common bug that makes partial unstage fail on replacements.
 *
 * `selections` accepts IDs returned by selectableDiffLines, global line indexes, those
 * descriptor objects, `{start,end}` global ranges, or `{hunkIndex,start,end}` ranges.
 */
function buildSelectedLinesPatch(diffText, selections, { reverse = false } = {}) {
  const parsed = parseUnifiedDiff(diffText);
  if (parsed.error) return { ok: false, patch: '', error: parsed.error, selectedCount: 0 };
  const selected = selectedDiffIndexes(parsed, selections);
  if (!selected.size) {
    return { ok: false, patch: '', error: 'no changed lines were selected', selectedCount: 0 };
  }

  const output = [];
  let hunkCount = 0;
  let selectedCount = 0;
  for (const file of parsed.files) {
    const wanted = file.hunks.filter((h) => h.rows.some((r) => selected.has(r.lineIndex)));
    if (!wanted.length) continue;
    output.push(...generatedFileHeader(file, selected, { reverse }));
    let deltaBefore = 0;
    for (const hunk of file.hunks) {
      const chosen = hunk.rows.some((r) => selected.has(r.lineIndex));
      if (!chosen) continue;
      const rows = [];
      let previousIncluded = false;
      for (const row of hunk.rows) {
        const kind = row.raw[0];
        if (kind === '\\') {
          if (previousIncluded) rows.push(row.raw);
          continue;
        }
        let include = false;
        let rendered = row.raw;
        if (kind === ' ') {
          include = true;
        } else if (kind === '+') {
          if (selected.has(row.lineIndex)) {
            include = true;
            selectedCount++;
          } else if (reverse) {
            include = true;
            rendered = ' ' + row.raw.slice(1);
          }
        } else if (kind === '-') {
          if (selected.has(row.lineIndex)) {
            include = true;
            selectedCount++;
          } else if (!reverse) {
            include = true;
            rendered = ' ' + row.raw.slice(1);
          }
        }
        if (include) rows.push(rendered);
        previousIncluded = include;
      }
      const contentRows = rows.filter((l) => l[0] !== '\\');
      const oldCount = contentRows.reduce((n, l) => n + (l[0] === '+' ? 0 : 1), 0);
      const newCount = contentRows.reduce((n, l) => n + (l[0] === '-' ? 0 : 1), 0);
      let oldStart;
      let newStart;
      if (!reverse) {
        oldStart = hunk.oldStart;
        newStart = oldStart + deltaBefore;
        if (oldCount === 0 && newCount > 0) newStart++;
        else if (newCount === 0 && oldCount > 0) newStart--;
      } else {
        newStart = hunk.newStart;
        oldStart = newStart - deltaBefore;
        if (newCount === 0 && oldCount > 0) oldStart++;
        else if (oldCount === 0 && newCount > 0) oldStart--;
      }
      output.push(
        `@@ -${formatHunkRange(oldStart, oldCount)} +${formatHunkRange(newStart, newCount)} @@${hunk.suffix}`,
        ...rows
      );
      deltaBefore += newCount - oldCount;
      hunkCount++;
    }
  }
  if (!hunkCount || !selectedCount) {
    return { ok: false, patch: '', error: 'the selected rows are not patch changes', selectedCount: 0 };
  }
  return { ok: true, patch: output.join('\n') + '\n', selectedCount, hunkCount };
}

async function stageSelectedLines(repo, diffText, selections, opts = {}) {
  const built = buildSelectedLinesPatch(diffText, selections, { reverse: false });
  if (!built.ok) return { ok: false, code: 1, stderr: built.error, selectedCount: 0 };
  const result = await applyPatch(repo, built.patch, { ...opts, reverse: false });
  return { ...result, selectedCount: result.ok ? built.selectedCount : 0 };
}

async function unstageSelectedLines(repo, diffText, selections, opts = {}) {
  const built = buildSelectedLinesPatch(diffText, selections, { reverse: true });
  if (!built.ok) return { ok: false, code: 1, stderr: built.error, selectedCount: 0 };
  const result = await applyPatch(repo, built.patch, { ...opts, reverse: true });
  return { ...result, selectedCount: result.ok ? built.selectedCount : 0 };
}

/**
 * Apply a patch to the index (used for hunk/line staging). `reverse` unstages.
 * The patch is fed on stdin and is always bounded/cancellable like every other git job.
 */
async function applyPatch(repo, patch, opts = {}) {
  opts = { ...opts, signal: operationDeadline.signal(opts.signal) };
  return withRepoWriteBarrier(repo, async () => {
    const customDelays = Array.isArray(opts.indexLockRetryDelays);
    const delays = customDelays
      ? opts.indexLockRetryDelays.filter((n) => Number.isFinite(n) && n >= 0).slice(0, 20)
      : INDEX_LOCK_RETRY_DELAYS;
    let attempts = 1;
    let waitedMs = 0;
    let r = await applyPatchOnce(repo, patch, opts);
    if (!r.ok && isIndexLockContention(r.stderr)) {
      const observed = annotateIndexLockFailure(repo, r, attempts, waitedMs);
      if (observed && observed.cleanupEligible) return observed;
    }
    for (let i = 0; i < delays.length && !r.ok && isIndexLockContention(r.stderr); i++) {
      const waitMs = indexLockRetryDelay(delays[i], !customDelays);
      if (!(await cancellableSleep(waitMs, opts.signal))) {
        return cancelledResult('abort', opts.timeoutMs || GIT_TIMEOUTS.patch);
      }
      waitedMs += waitMs;
      attempts++;
      r = await applyPatchOnce(repo, patch, opts);
    }
    return annotateIndexLockFailure(repo, r, attempts, waitedMs);
  });
}
function applyPatchOnce(repo, patch, {
  reverse = false, timeoutMs = GIT_TIMEOUTS.patch, signal = null,
} = {}) {
  const deadline = operationDeadline.budget(timeoutMs || GIT_TIMEOUTS.patch);
  signal = operationDeadline.signal(signal);
  if (signal && signal.aborted) return Promise.resolve(cancelledResult('abort', deadline));
  return new Promise((resolve) => {
    const args = ['apply', '--cached', '--recount', '--whitespace=nowarn'];
    if (reverse) args.push('--reverse');
    args.push('-');
    const ch = spawn(gitCommand(), ['-c', 'protocol.ext.allow=never', ...args], {
      cwd: repo,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: gitEnvironment({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' }),
    });
    const control = controlProcess(ch, { timeoutMs: deadline, signal });
    let err = '';
    let spawnError = null;
    let finished = false;
    const finish = async (code) => {
      if (finished) return;
      finished = true;
      control.cleanup();
      await control.waitForKill();
      const reason = control.reason();
      if (reason === 'timeout' && !err.trim()) err = `git command timed out after ${deadline} ms`;
      if (reason === 'abort' && !err.trim()) err = 'git command cancelled';
      if (spawnError && !err.trim()) err = String(spawnError.message || spawnError);
      resolve({
        ok: code === 0 && !reason && !spawnError,
        code: typeof code === 'number' && !reason ? code : 1,
        stderr: err.trim(),
        timedOut: reason === 'timeout',
        aborted: reason === 'abort',
      });
    };
    ch.stderr.on('data', (d) => (err += d));
    ch.on('error', (e) => { spawnError = e; finish(1); });
    ch.on('close', finish);
    ch.stdin.on('error', () => { /* EPIPE after timeout/cancel */ });
    try { ch.stdin.end(patch); }
    catch (e) { spawnError = e; control.stop('input'); finish(1); }
  });
}

function isRepo(dir) {
  try {
    if (!fs.existsSync(dir)) return false;
    // cheap sync check is fine here (used only when adding repos)
    return require('child_process').spawnSync(gitCommand(), ['-c', 'protocol.ext.allow=never', 'rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      env: gitEnvironment({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' }),
      windowsHide: true,
      timeout: GIT_TIMEOUTS.localRead,
    }).status === 0;
  } catch {
    return false;
  }
}

module.exports = {
  // Shared process lifetime/environment policy for the explicit clone workflow.
  gitEnvironment,
  controlProcess,
  withRepoWriteBarrier,
  // Exposed so the hidden-files store can ask git things without a second git layer.
  out,
  runGit,
  runGitRaw,
  cancelRepoReads,
  GIT_TIMEOUTS,
  branchInfo,
  aheadBehind,
  upstreamStale,
  status,
  statusAndBranch,
  log,
  subjects,
  branches,
  refsSignature,
  diff,
  fullFile,
  readWorkingFile,
  findWorkingSymbol,
  cancelWorkingSymbolSearch,
  writeWorkingFile,
  WORKING_FILE_MAX_BYTES,
  WORKING_FILE_MAX_LINES,
  workingFileEditRange,
  commitFileDiff,
  commitFiles,
  commitCount,
  commitDetail,
  treeFiles,
  fileAtCommit,
  blobBase64,
  stage,
  unstage,
  recoverIndexLock,
  INDEX_LOCK_STALE_MS,
  isIndexLockContention,
  commit,
  conflictMarkers: conflictChecks.inspect,
  checkConflictRevision: conflictChecks.checkRevision,
  keepConflictChecks: conflictChecks.persistTo,
  fetch: maintainedAfter(fetch),
  pull: maintainedAfter(pull),
  noticeRepository: repo => repoMaintenance.notice(repo),
  // The coordination engine runs Git in worker threads, not through this module, so its
  // network lane asks for the disk explicitly.
  yieldMaintenance: repo => repoMaintenance.yieldFor(repo),
  stopBackgroundMaintenance: () => repoMaintenance.stop(),
  push,
  buildPushArgs,
  mergeRequestUrl,
  mergeRequestCreateUrl,
  buildPullArgs,
  remotes,
  remoteInfo,
  remoteBranches,
  runUserGit,
  checkout,
  createBranch,
  addRemote,
  setRemoteUrl,
  deleteRemoteBranch,
  lockedFileDiff,
  conflictInfo,
  resolveConflict,
  sideFlag,
  remoteHasRegistry,
  testRemote,
  probeRemoteAccess,
  remoteNameProblem,
  checkoutRemote,
  checkoutCommit,
  returnFromCommit,
  operationState,
  continueOperation,
  abortOperation,
  restoreParked,
  headPushed,
  commitView,
  deleteBranch,
  renameBranch,
  tags,
  discard,
  stashes,
  stashList,
  stashPush,
  stashRestore,
  stashDrop,
  stashConflicts,
  stashFilesFrom,
  applyPatch,
  selectableDiffLines,
  buildSelectedLinesPatch,
  stageSelectedLines,
  unstageSelectedLines,
  isRepo,
};
