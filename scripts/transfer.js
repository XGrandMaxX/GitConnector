'use strict';

/**
 * Sending a file to a teammate without putting anything in the project's history.
 *
 * A claim is permission; it never moved bytes. Delivering by committing to the shared
 * branch was the obvious shortcut and the wrong one - it wrote "wip: handing over ..."
 * into dev, and receiving one file meant pulling a branch.
 *
 * git already has a way to move objects without touching any branch: a ref of our own.
 * The file is written as a blob, wrapped in a single-entry tree and commit, and pushed to
 * refs/gitconnector/transfer/<key>. That ref is not a branch, so it appears in no branch
 * list, no log, and no merge. The recipient fetches that one ref and writes the blob into
 * their working tree, where it shows up as an ordinary uncommitted change - which is
 * exactly where the person expects the work to be.
 *
 * Nothing here consults the network except send() and receive(), and both name the single
 * ref they touch.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runGit, gitOut, pathKey, nowIso, workingBlobHash } = require('./util');

const REF_ROOT = 'refs/gitconnector/transfer';

function refFor(relPath) {
  return `${REF_ROOT}/${pathKey(relPath)}`;
}

/**
 * Build a commit holding exactly one file, without disturbing the real index.
 *
 * GIT_INDEX_FILE points update-index at a scratch file, so the user's staged work is
 * untouched - building this must never show up as something they staged.
 */
function commitSingleFile(root, relPath, blob, message) {
  const idx = path.join(os.tmpdir(), `gc-xfer-${process.pid}-${Date.now()}`);
  try {
    const env = { GIT_INDEX_FILE: idx };
    const add = runGit(['update-index', '--add', '--cacheinfo', `100644,${blob},${relPath}`], { cwd: root, env });
    if (!add.ok) return null;
    const tree = gitOut(['write-tree'], { cwd: root, env });
    if (!tree) return null;
    return gitOut(['commit-tree', tree, '-m', message], { cwd: root, env });
  } finally {
    try { fs.unlinkSync(idx); } catch { /* never existed, or already gone */ }
  }
}

/**
 * Put the current working copy of `relPath` on the wire.
 *
 * Returns what the registry needs to describe the transfer: the ref, the blob, and the
 * size, so the other side can show what is coming before it arrives.
 */
function send(root, cfg, relPath, { message } = {}) {
  const abs = path.join(root, relPath);
  if (!fs.existsSync(abs)) return { ok: false, error: 'no such file here' };
  const blob = gitOut(['hash-object', '-w', '--', abs], { cwd: root });
  if (!blob) return { ok: false, error: 'could not read the file into git' };

  const commit = commitSingleFile(root, relPath, blob, message || `transfer ${relPath}`);
  if (!commit) return { ok: false, error: 'could not package the file' };

  const ref = refFor(relPath);
  const upd = runGit(['update-ref', ref, commit], { cwd: root });
  if (!upd.ok) return { ok: false, error: 'could not record the transfer locally' };

  // Only this ref. --force because a second hand-off of the same file replaces the first:
  // what is on the wire is the current version, not a history of attempts.
  const push = runGit(['push', '--force', cfg.remote, `${ref}:${ref}`], { cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000 });
  if (!push.ok) return { ok: false, error: `could not send it: ${(push.stderr || '').trim().split('\n').pop()}` };

  let size = 0;
  try { size = fs.statSync(abs).size; } catch { /* size is decoration */ }
  return { ok: true, ref, blob, commit, size, sentAt: nowIso() };
}

/** What the recipient would be overwriting, if anything. */
function inspect(root, relPath, blob) {
  const abs = path.join(root, relPath);
  const here = fs.existsSync(abs) ? workingBlobHash(root, relPath) : null;
  const head = gitOut(['rev-parse', `HEAD:${relPath}`], { cwd: root });
  return {
    path: relPath,
    incomingBlob: blob,
    // Same bytes: there is nothing to decide, whatever the file's history.
    identical: here !== null && here === blob,
    // Present and locally modified: taking the transfer would throw that away, so it is a
    // choice the person has to make rather than something to do quietly.
    localModified: here !== null && head !== null && here !== head,
    exists: here !== null,
  };
}

/**
 * Fetch the transfer and write it into the working tree.
 *
 * `force` is the answer to "keep theirs"; without it a locally modified file is refused
 * and reported, so the choice happens in the interface instead of in a lost afternoon.
 */
function receive(root, cfg, relPath, blob, { force = false } = {}) {
  const ref = refFor(relPath);
  const fetched = runGit(['fetch', '--force', cfg.remote, `${ref}:${ref}`], { cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000 });
  if (!fetched.ok) return { ok: false, error: 'could not fetch the transfer' };

  const state = inspect(root, relPath, blob);
  if (state.identical) return { ok: true, already: true, ...state };
  if (state.localModified && !force) return { ok: false, conflict: true, ...state };

  const content = require('./util').runGitBuffer(['cat-file', 'blob', blob], { cwd: root });
  if (!content.ok) return { ok: false, error: 'the transferred file is not here yet' };
  const abs = path.join(root, relPath);
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content.stdout);
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
  return { ok: true, ...state, written: true };
}

/** Drop the sender's copy once it is safely on the wire, so it stops being in two places. */
function clearAfterSend(root, relPath) {
  const head = gitOut(['rev-parse', `HEAD:${relPath}`], { cwd: root });
  // Tracked: restore the committed version. Untracked: it only ever existed here, and the
  // transfer ref is now the only copy - removing it would be destroying the sole original.
  if (head === null) return { ok: true, kept: 'untracked' };
  const r = runGit(['checkout', '--', relPath], { cwd: root });
  return r.ok ? { ok: true, restored: true } : { ok: false, error: (r.stderr || '').trim() };
}

module.exports = { REF_ROOT, refFor, send, receive, inspect, clearAfterSend };
