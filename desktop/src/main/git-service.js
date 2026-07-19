'use strict';

/**
 * GitService - ASYNC wrapper over the `git` CLI for the desktop client.
 * Everything is async (execFile) so the Electron main process never blocks and
 * the UI stays responsive even on large repositories / slow operations.
 */

const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');

const NUL = String.fromCharCode(0); // separator in git -z OUTPUT
const SEP = String.fromCharCode(31); // unit separator between log fields (US)
const REC = String.fromCharCode(30); // record separator between commits (RS)
// NUL must never be passed as an ARG (Node rejects null bytes), so `log` uses REC.

function runGit(repo, args, { timeoutMs = 0, readOnly = false } = {}) {
  // GIT_OPTIONAL_LOCKS=0 stops a pure READ (status) from rewriting the index stat
  // cache. That write needs .git/index.lock, and while we hold it every mutator in
  // any other process - our own worker, a Claude Code hook, or Fork - fails hard with
  // "Unable to create index.lock". Measured on git 2.51: it works for `status` but is
  // ignored by `git diff`, so it is a partial fix and the retry below is the other half.
  const env = readOnly ? { ...process.env, GIT_OPTIONAL_LOCKS: '0' } : process.env;
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repo, env, maxBuffer: 128 * 1024 * 1024, windowsHide: true, timeout: timeoutMs || undefined },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout: (stdout || '').replace(/\s+$/, ''),
          stderr: (stderr || '').trim(),
        });
      }
    );
  });
}

const INDEX_LOCK_RE = /index\.lock.*File exists|Unable to create.*index\.lock/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const delays = [40, 90, 180, 350, 700];
  let r = await runGit(repo, args, opts);
  for (let i = 0; i < delays.length && !r.ok && INDEX_LOCK_RE.test(r.stderr); i++) {
    await sleep(delays[i]);
    r = await runGit(repo, args, opts);
  }
  return r;
}

async function out(repo, args, opts) {
  const r = await runGit(repo, args, { readOnly: true, ...opts });
  return r.ok ? r.stdout : null;
}

async function branchInfo(repo) {
  const head = (await out(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])) || 'HEAD';
  const info = { branch: head === 'HEAD' ? '(detached)' : head, ahead: 0, behind: 0, upstream: null };
  const tracking = await out(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (tracking) {
    info.upstream = tracking;
    const counts = await out(repo, ['rev-list', '--left-right', '--count', `${tracking}...HEAD`]);
    if (counts) {
      const [behind, ahead] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
      info.behind = behind;
      info.ahead = ahead;
    }
  }
  return info;
}

async function status(repo) {
  const raw = await out(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const res = { staged: [], unstaged: [], untracked: [], conflicted: [] };
  if (!raw) return res;
  const parts = raw.split(NUL);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const x = entry[0];
    const y = entry[1];
    const file = entry.slice(3);
    if (x === 'R' || y === 'R') i++; // rename: consume "from" path chunk
    if (x === '?' && y === '?') { res.untracked.push(file); continue; }
    if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
      res.conflicted.push(file);
      continue;
    }
    if (x !== ' ' && x !== '?') res.staged.push({ path: file, code: x });
    if (y !== ' ' && y !== '?') res.unstaged.push({ path: file, code: y });
  }
  return res;
}

async function log(repo, limit = 200) {
  const fmt = ['%H', '%h', '%P', '%an', '%ae', '%ct', '%s', '%D'].join(SEP);
  // Hide the coordination lock-registry from the history graph (excludes must precede --all).
  const raw = await out(repo, [
    'log',
    `--max-count=${limit}`,
    '--exclude=refs/remotes/*/claude-connector',
    '--exclude=refs/claude-connector/*',
    '--all',
    `--pretty=format:${fmt}${REC}`,
    '--date-order',
  ]);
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
        refs: refs ? refs.split(',').map((s) => s.trim()).filter(Boolean) : [],
      };
    });
}

async function branches(repo) {
  const parse = (raw) =>
    (raw || '')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('\t'));
  const localRaw = await out(repo, [
    'for-each-ref',
    '--format=%(refname:short)\t%(objectname:short)\t%(HEAD)\t%(upstream:short)',
    'refs/heads',
  ]);
  const remoteRaw = await out(repo, ['for-each-ref', '--format=%(refname:short)\t%(objectname:short)', 'refs/remotes']);
  // Compute per-branch ahead/behind in PARALLEL (was sequential -> slow with many branches).
  const local = await Promise.all(
    parse(localRaw).map(async ([name, sha, head, upstream]) => {
      let ahead = 0;
      let behind = 0;
      if (upstream) {
        const counts = await out(repo, ['rev-list', '--left-right', '--count', `${upstream}...${name}`]);
        if (counts) {
          const [b, a] = counts.split(/\s+/).map((n) => parseInt(n, 10) || 0);
          behind = b;
          ahead = a;
        }
      }
      return { name, sha, current: head === '*', upstream: upstream || null, ahead, behind };
    })
  );
  const remote = parse(remoteRaw)
    .map(([name, sha]) => ({ name, sha }))
    // A real remote branch is "<remote>/<branch>". Exclude the remote HEAD symref
    // whose short name is just "<remote>" (no slash) and any "*/HEAD". Also hide the
    // coordination registry branch: it is our own bookkeeping, nobody should check it
    // out or push to it, and `log` already excludes it from the graph.
    .filter((b) => b.name.includes('/') && !b.name.endsWith('/HEAD') && !b.name.endsWith('/claude-connector'));
  return { local, remote };
}

async function diff(repo, file, { staged = false } = {}) {
  // "Is this file tracked?" via ls-files (one cheap index read) instead of a second
  // full `status --untracked-files=all`, which the caller already ran milliseconds ago
  // and which is itself an index.lock writer.
  const tracked = await out(repo, ['ls-files', '--error-unmatch', '--', file]);
  if (tracked === null) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(repo, file), 'utf8');
    } catch {
      return { binary: true, text: '' };
    }
    return { untracked: true, text };
  }
  const args = ['diff'];
  if (staged) args.push('--cached');
  args.push('--', file);
  const r = await runGit(repo, args);
  return { text: r.ok ? r.stdout : '', staged };
}

async function commitFileDiff(repo, sha, file) {
  const r = await runGit(repo, ['diff', `${sha}~1`, sha, '--', file]);
  if (r.ok) return { text: r.stdout };
  const r2 = await runGit(repo, ['show', '--format=', sha, '--', file]);
  return { text: r2.ok ? r2.stdout : '' };
}

async function commitFiles(repo, sha) {
  const raw = await out(repo, ['show', '--name-status', '--format=', '-z', sha]);
  const files = [];
  if (raw) {
    const parts = raw.split(NUL).filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const code = parts[i];
      if (/^[A-Z]/.test(code) && code.length <= 3) {
        const f = parts[++i];
        if (f) files.push({ path: f, code: code[0] });
      }
    }
  }
  return files;
}

// ---- mutations -----------------------------------------------------------
const stage = (repo, files) => runGitMut(repo, ['add', '--', ...files]);
const unstage = (repo, files) => runGitMut(repo, ['reset', '-q', 'HEAD', '--', ...files]);
async function discard(repo, files) {
  const st = await status(repo);
  const untracked = files.filter((f) => st.untracked.includes(f));
  const tracked = files.filter((f) => !st.untracked.includes(f));
  if (tracked.length) await runGitMut(repo, ['checkout', '--', ...tracked]);
  for (const f of untracked) {
    try { fs.rmSync(path.join(repo, f), { force: true }); } catch { /* ignore */ }
  }
  return { ok: true };
}
function commit(repo, message, { amend = false } = {}) {
  const args = ['commit', '-m', message];
  if (amend) args.push('--amend');
  return runGitMut(repo, args);
}
const fetch = (repo) => runGit(repo, ['fetch', '--all', '--prune']);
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
async function pull(repo, opts = {}) {
  const { stash = false } = opts;
  let stashed = false;
  if (stash) {
    const st = await status(repo);
    const dirty = st.staged.length || st.unstaged.length || st.untracked.length;
    if (dirty) {
      await runGitMut(repo, ['stash', 'push', '-u', '-m', 'GitConnector: before pull']);
      stashed = true;
    }
  }
  try {
    const res = await runGitMut(repo, buildPullArgs(opts));
    if (stashed) {
      const pop = await runGitMut(repo, ['stash', 'pop']).catch((e) => ({ ok: false, error: String(e) }));
      if (pop && pop.ok === false) {
        return { ...res, stashConflict: true, out: (res.stdout || '') +
          '\n\nPull succeeded, but reapplying your changes hit a conflict. They are safe in ' +
          'the stash - resolve the conflict, or run: git stash pop' };
      }
    }
    return res;
  } catch (e) {
    // Never leave the user's work parked in a stash they do not know about.
    if (stashed) await runGitMut(repo, ['stash', 'pop']).catch(() => {});
    throw e;
  }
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
  // server (same as Fork); a plain branch name when the two match.
  if (branch) args.push(remoteBranch && remoteBranch !== branch ? `${branch}:${remoteBranch}` : branch);
  return args;
}
function push(repo, opts = {}) {
  return runGit(repo, buildPushArgs(opts));
}
async function remotes(repo) {
  const raw = await out(repo, ['remote']);
  return raw ? raw.split('\n').filter(Boolean) : [];
}
/** Remote names with their fetch URL, for a dropdown that shows where you are pushing. */
async function remoteInfo(repo) {
  const raw = await out(repo, ['remote', '-v']);
  const seen = new Map();
  for (const line of (raw || '').split('\n').filter(Boolean)) {
    const [name, rest] = line.split('\t');
    if (!name || !rest) continue;
    if (!seen.has(name)) seen.set(name, rest.replace(/\s+\(\w+\)$/, ''));
  }
  return [...seen].map(([name, url]) => ({ name, url }));
}
/** Branch names that exist on a given remote, e.g. remoteBranches(r,'origin') -> ['main','dev']. */
async function remoteBranches(repo, remote) {
  const raw = await out(repo, ['for-each-ref', '--format=%(refname:short)', `refs/remotes/${remote}`]);
  const prefix = `${remote}/`;
  return (raw || '')
    .split('\n')
    .filter((n) => n.startsWith(prefix) && !n.endsWith('/HEAD'))
    .map((n) => n.slice(prefix.length))
    .filter((n) => n && n !== 'claude-connector'); // hide the coordination registry branch
}
const checkout = (repo, branch) => runGitMut(repo, ['checkout', branch]);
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
function runUserGit(repo, argv, timeoutMs = 120000) {
  return new Promise((resolve) => {
    execFile(
      'git',
      argv,
      {
        cwd: repo,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', GIT_OPTIONAL_LOCKS: '0' },
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        timeout: timeoutMs,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
          stdout: stdout || '',
          stderr: stderr || '',
          timedOut: !!(err && err.killed),
        });
      }
    );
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
  // If the local branch already exists, just switch to it.
  const exists = await runGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${local}`], { readOnly: true });
  if (exists.ok) return runGitMut(repo, ['checkout', local]);
  return runGitMut(repo, ['checkout', '-b', local, '--track', remoteRef]);
}

/** Delete a LOCAL branch (never a remote one). -d refuses unmerged; force uses -D. */
function deleteBranch(repo, name, { force = false } = {}) {
  return runGit(repo, ['branch', force ? '-D' : '-d', name]);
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
 * Apply a patch to the index (used for hunk-level staging). `reverse` unstages.
 * The patch is fed on stdin; a single reconstructed hunk (with its file header).
 */
async function applyPatch(repo, patch, opts = {}) {
  const delays = [40, 90, 180, 350, 700];
  let r = await applyPatchOnce(repo, patch, opts);
  for (let i = 0; i < delays.length && !r.ok && INDEX_LOCK_RE.test(r.stderr || ''); i++) {
    await sleep(delays[i]);
    r = await applyPatchOnce(repo, patch, opts);
  }
  return r;
}
function applyPatchOnce(repo, patch, { reverse = false } = {}) {
  return new Promise((resolve) => {
    const args = ['apply', '--cached', '--whitespace=nowarn'];
    if (reverse) args.push('--reverse');
    args.push('-');
    const ch = spawn('git', args, { cwd: repo, windowsHide: true });
    let err = '';
    ch.stderr.on('data', (d) => (err += d));
    ch.on('error', (e) => resolve({ ok: false, stderr: String(e) }));
    ch.on('close', (code) => resolve({ ok: code === 0, code, stderr: err.trim() }));
    ch.stdin.end(patch);
  });
}

function isRepo(dir) {
  try {
    if (!fs.existsSync(dir)) return false;
    // cheap sync check is fine here (used only when adding repos)
    return require('child_process').spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: dir,
      windowsHide: true,
    }).status === 0;
  } catch {
    return false;
  }
}

module.exports = {
  branchInfo,
  status,
  log,
  branches,
  diff,
  commitFileDiff,
  commitFiles,
  stage,
  unstage,
  discard,
  commit,
  fetch,
  pull,
  push,
  buildPushArgs,
  buildPullArgs,
  remotes,
  remoteInfo,
  remoteBranches,
  runUserGit,
  checkout,
  createBranch,
  checkoutRemote,
  deleteBranch,
  tags,
  stashes,
  applyPatch,
  isRepo,
};
