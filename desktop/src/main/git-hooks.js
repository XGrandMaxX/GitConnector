'use strict';

/**
 * Install the coordination hook into a repository.
 *
 * The point of this hook is the people who never open this app: someone working in Fork
 * or the command line sees no locks at all, so nothing stops them committing over a
 * claimed scene. A git hook is the one thing every client runs.
 *
 * It is installed per repository, into .git/hooks, which is NOT versioned - so each
 * person installs it once, and it cannot be pushed onto anyone. That is a real limit and
 * the honest way to describe the feature: it protects the machines where it is enabled.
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

function gitDir(repo) {
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--git-dir'], { cwd: repo, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const d = String(stdout).trim();
      resolve(path.isAbsolute(d) ? d : path.join(repo, d));
    });
  });
}

async function hookPath(repo) {
  const gd = await gitDir(repo);
  return gd ? path.join(gd, 'hooks', HOOK_NAME) : null;
}

/** installed | foreign | absent - "foreign" means someone else's hook is already there. */
async function status(repo) {
  const target = await hookPath(repo);
  if (!target) return { ok: false, error: 'not a git repository' };
  if (!fs.existsSync(target)) return { ok: true, state: 'absent', path: target };
  let body = '';
  try { body = fs.readFileSync(target, 'utf8'); } catch { /* unreadable */ }
  return { ok: true, state: body.includes(MARKER) ? 'installed' : 'foreign', path: target };
}

/**
 * Write the hook. An existing hook that is not ours is never overwritten - it might be
 * the thing that runs their tests - and is reported instead.
 */
async function install(repo) {
  const src = sourceHookPath();
  if (!src) return { ok: false, error: 'the hook file is missing from this build' };
  const st = await status(repo);
  if (!st.ok) return st;
  if (st.state === 'foreign') {
    return { ok: false, error: 'this repository already has its own pre-commit hook. ' +
      'Removing it might break something, so it was left alone: ' + st.path };
  }
  try {
    fs.mkdirSync(path.dirname(st.path), { recursive: true });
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

module.exports = { status, install, uninstall, HOOK_NAME, MARKER };
