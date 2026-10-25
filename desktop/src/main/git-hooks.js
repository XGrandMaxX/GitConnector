'use strict';

/**
 * Install the coordination hook into a repository.
 *
 * The point of this hook is the people who never open this app: someone working in Fork
 * or the command line sees no locks at all, so nothing stops them committing over a
 * claimed scene. A git hook is the one thing every client runs.
 *
 * It is installed per repository, into the repository's hooks directory, which is NOT
 * versioned - so each person installs it once, and it cannot be pushed onto anyone. That
 * is a real limit and the honest way to describe the feature: it protects the machines
 * where it is enabled.
 *
 * Finding that directory is the whole difficulty. `--git-dir` is the wrong question in two
 * common setups, and both fail the same silent way: the file is written, the app reports
 * "installed", and git never runs it.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const HOOK_NAME = 'pre-commit';
const MARKER = 'GitConnector: warn before committing a file somebody else has claimed';

/** The hook body ships with the app; find it whether packaged or running from source. */
function sourceHookPath() {
  const candidates = [
    // packaged: resources/app.asar/../scripts, and the plugin copy beside it
    path.join(__dirname, '..', '..', '..', 'scripts', 'hooks', HOOK_NAME),
    path.join(__dirname, '..', '..', 'scripts', 'hooks', HOOK_NAME),
    path.join(__dirname, '..', '..', '..', '..', 'scripts', 'hooks', HOOK_NAME),
  ];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* keep looking */ }
  }
  return null;
}

function git(repo, args) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: repo,
        windowsHide: true,
        // Never wait for a human, and never wait forever. These are pure local queries,
        // so a second is generous; without either guard a stuck one is invisible and the
        // poll starts four more eight seconds later.
        timeout: 5000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
      (err, stdout) => resolve(err ? null : String(stdout).trim())
    );
  });
}

/**
 * Where git will look for hooks in THIS repository.
 *
 * `git rev-parse --git-path hooks` is the only reliable answer:
 *
 *   - In a linked worktree, `--git-dir` returns the worktree's private directory
 *     (.git/worktrees/<name>), but hooks are read from the COMMON directory. Writing to
 *     the private one produces a file git will never execute.
 *   - When core.hooksPath is set - husky, lefthook, and most monorepos set it - git reads
 *     hooks from there and ignores .git/hooks entirely.
 *
 * The second case is reported rather than written to: a configured hooks directory is
 * usually inside the repository and tracked, so installing there would commit our hook
 * onto everyone else's machine. That is exactly the thing this feature promises not to do.
 */
async function hooksDir(repo) {
  const top = await git(repo, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  let dir = await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (!dir) {
    // git < 2.31 has no --path-format; resolve the relative answer against the cwd it was
    // relative to, which is the directory the command ran in.
    const raw = await git(repo, ['rev-parse', '--git-path', 'hooks']);
    if (!raw) return null;
    dir = path.isAbsolute(raw) ? raw : path.resolve(repo, raw);
  }
  // Only a value set FOR THIS REPOSITORY means "the team routes hooks elsewhere". A global
  // core.hooksPath is one person's dotfiles, points outside any repository, and would
  // otherwise disable this feature on that machine in every project while claiming the
  // directory was shared with their team.
  const local = await git(repo, ['config', '--local', '--get', 'core.hooksPath']);
  const worktree = await git(repo, ['config', '--worktree', '--get', 'core.hooksPath']);
  return { dir, top, configured: worktree || local || '' };
}

async function hookPath(repo) {
  const h = await hooksDir(repo);
  return h ? path.join(h.dir, HOOK_NAME) : null;
}

/**
 * installed | foreign | absent | elsewhere
 *
 * "foreign" means someone else's hook is already there. "elsewhere" means this repository
 * routes hooks through core.hooksPath, so there is nothing useful this app can install -
 * said plainly instead of writing a file that would never run.
 */
async function status(repo) {
  const h = await hooksDir(repo);
  if (!h) return { ok: false, error: 'not a git repository' };
  const target = path.join(h.dir, HOOK_NAME);
  if (fs.existsSync(target)) {
    let body = '';
    try { body = fs.readFileSync(target, 'utf8'); } catch { /* unreadable */ }
    if (body.includes(MARKER)) {
      // Only an exact shipped legacy hook may be refreshed automatically. A user-edited
      // hook (or a team's configured hooks directory) is never overwritten on startup.
      const hash = require('crypto').createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex');
      const outdated = !h.configured && [
        '56cb23c7fb3d1ff569a378507e923eb05cab7f44c5540c4ad42e64d2718b5c45',
        '6b1d6c9f340ba1a37c94a111becce4c656dfd14a7a2f010c26b860be2927d28d',
        '988fa434b8620f7f122b8c389492cf89cf9afedfe25224162ea0d38f1c2234b6',
      ].includes(hash);
      return { ok: true, state: 'installed', path: target, outdated };
    }
  }
  if (h.configured) {
    return {
      ok: true,
      state: 'elsewhere',
      path: target,
      hooksPath: h.configured,
      error: `this repository reads hooks from "${h.configured}" (core.hooksPath), which is usually ` +
        'shared with the team through git. Installing there would push the hook onto everyone, so ' +
        'it was not touched - add it to that directory by hand if you want it.',
    };
  }
  if (!fs.existsSync(target)) return { ok: true, state: 'absent', path: target };
  let body = '';
  try { body = fs.readFileSync(target, 'utf8'); } catch { /* unreadable */ }
  return { ok: true, state: body.includes(MARKER) ? 'installed' : 'foreign', path: target };
}

/**
 * Write the hook. An existing hook that is not ours is never overwritten - it might be
 * the thing that runs their tests - and is reported instead.
 */
async function install(repo, { refreshOnly = false } = {}) {
  const src = sourceHookPath();
  if (!src) return { ok: false, error: 'the hook file is missing from this build' };
  const st = await status(repo);
  if (!st.ok) return st;
  if (refreshOnly && !st.outdated) return { ok: false, error: 'The hook changed since it was checked; automatic refresh was skipped.' };
  if (st.state === 'elsewhere') return { ok: false, error: st.error };
  if (st.state === 'foreign') {
    return { ok: false, error: 'this repository already has its own pre-commit hook. ' +
      'Removing it might break something, so it was left alone: ' + st.path };
  }
  try {
    fs.mkdirSync(path.dirname(st.path), { recursive: true });
    let existing = null;
    try { existing = fs.lstatSync(st.path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1)) {
      return { ok: false, error: 'Linked or non-file hooks are never overwritten.' };
    }
    // 0o755: git will not run a hook that is not executable, and on a POSIX checkout
    // this is the difference between working and silently doing nothing.
    fs.writeFileSync(st.path, fs.readFileSync(src, 'utf8'), { mode: 0o755 });
    try { fs.chmodSync(st.path, 0o755); } catch { /* Windows ignores this */ }
    return { ok: true, path: st.path };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/** Remove it, but only if it is ours. */
async function uninstall(repo) {
  const st = await status(repo);
  if (!st.ok) return st;
  if (st.state !== 'installed') return { ok: true, state: st.state };
  try {
    fs.unlinkSync(st.path);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { status, install, uninstall, hookPath, HOOK_NAME, MARKER };
