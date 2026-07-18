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

function runGit(repo, args, { timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repo, maxBuffer: 128 * 1024 * 1024, windowsHide: true, timeout: timeoutMs || undefined },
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
async function out(repo, args, opts) {
  const r = await runGit(repo, args, opts);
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
    // whose short name is just "<remote>" (no slash) and any "*/HEAD".
    .filter((b) => b.name.includes('/') && !b.name.endsWith('/HEAD'));
  return { local, remote };
}

async function diff(repo, file, { staged = false } = {}) {
  const st = await status(repo);
  if (st.untracked.includes(file)) {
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
const stage = (repo, files) => runGit(repo, ['add', '--', ...files]);
const unstage = (repo, files) => runGit(repo, ['reset', '-q', 'HEAD', '--', ...files]);
async function discard(repo, files) {
  const st = await status(repo);
  const untracked = files.filter((f) => st.untracked.includes(f));
  const tracked = files.filter((f) => !st.untracked.includes(f));
  if (tracked.length) await runGit(repo, ['checkout', '--', ...tracked]);
  for (const f of untracked) {
    try { fs.rmSync(path.join(repo, f), { force: true }); } catch { /* ignore */ }
  }
  return { ok: true };
}
function commit(repo, message, { amend = false } = {}) {
  const args = ['commit', '-m', message];
  if (amend) args.push('--amend');
  return runGit(repo, args);
}
const fetch = (repo) => runGit(repo, ['fetch', '--all', '--prune']);
const pull = (repo) => runGit(repo, ['pull', '--ff']);
function push(repo, opts = {}) {
  const { remote = 'origin', branch, force = false, tags = false, setUpstream = false } = opts;
  const args = ['push'];
  if (setUpstream) args.push('-u');
  if (force) args.push('--force-with-lease'); // safer than --force
  if (tags) args.push('--tags');
  if (remote) args.push(remote);
  if (branch) args.push(branch);
  return runGit(repo, args);
}
async function remotes(repo) {
  const raw = await out(repo, ['remote']);
  return raw ? raw.split('\n').filter(Boolean) : [];
}
const checkout = (repo, branch) => runGit(repo, ['checkout', branch]);
const createBranch = (repo, name) => runGit(repo, ['checkout', '-b', name]);

/**
 * Check out a remote branch by creating (or switching to) a local tracking branch.
 * `remoteRef` looks like "origin/Dani/feature-3" -> local "Dani/feature-3".
 */
async function checkoutRemote(repo, remoteRef) {
  const slash = remoteRef.indexOf('/');
  const local = slash >= 0 ? remoteRef.slice(slash + 1) : '';
  if (!local) return { ok: false, stderr: `"${remoteRef}" is not a remote branch (expected remote/branch).` };
  // If the local branch already exists, just switch to it.
  const exists = await runGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${local}`]);
  if (exists.ok) return runGit(repo, ['checkout', local]);
  return runGit(repo, ['checkout', '-b', local, '--track', remoteRef]);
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
function applyPatch(repo, patch, { reverse = false } = {}) {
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
  remotes,
  checkout,
  createBranch,
  checkoutRemote,
  deleteBranch,
  tags,
  stashes,
  applyPatch,
  isRepo,
};
