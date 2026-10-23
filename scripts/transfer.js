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
const crypto = require('crypto');
const {
  runGit, runGitBuffer, gitOut, pathKey, nowIso, workingBlobHash, isOutsideRepo,
} = require('./util');

const REF_ROOT = 'refs/gitconnector/transfer';
const UNDO_ROOT = '.claude-connector/handoff-undo';
const UNDO_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_UNDO_SNAPSHOTS = 30;
const MAX_PREVIEW_BYTES = 400 * 1024;
const BLOB_RE = /^[0-9a-f]{40,64}$/i;

function refFor(relPath) {
  return `${REF_ROOT}/${pathKey(relPath)}`;
}

function ttlMs(cfg) {
  return Math.max(1, Number(cfg && cfg.handoffTransferTtlHours) || 168) * 60 * 60 * 1000;
}

/** Whether a registry pointer is too old to offer as a live transfer. */
function isExpired(record, cfg, now = Date.now()) {
  const at = Date.parse((record && (record.transferAt || record.handoffAt)) || '');
  return Number.isFinite(at) && now - at > ttlMs(cfg);
}

/**
 * Resolve an untrusted registry path without ever letting it escape the checkout.
 *
 * A hand-off record is shared data. Treating its `path` as trusted made `path.join(root,
 * "../../file")` a write outside the repository, and an in-repo symlink could do the same
 * thing indirectly. Both are refused here, before fetch, inspect, backup, or write.
 */
function targetFor(root, relPath, { allowMissing = true, privatePath = false } = {}) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!rel || rel.includes('\0') || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    return { ok: false, error: 'unsafe transfer path' };
  }
  const segments = rel.split('/');
  if (segments.some((part) => /[\x00-\x1f:]/.test(part) || /[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    return { ok: false, error: 'non-portable transfer path' };
  }
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, ...rel.split('/'));
  const back = path.relative(rootAbs, abs);
  if (isOutsideRepo(back) || back.split(path.sep).join('/') !== rel) {
    return { ok: false, error: 'transfer path leaves the repository' };
  }
  if (segments.some((part) => /^\.git$/i.test(part) || /^git~[1-9]$/i.test(part)) ||
      (!privatePath && segments[0].toLowerCase() === '.claude-connector')) {
    return { ok: false, error: 'connector internals cannot be transferred' };
  }

  // Refuse a symlink at the destination or in any existing parent. Writing through one
  // could modify a file outside the checkout even though the lexical path above is safe.
  let cursor = abs;
  while (cursor !== rootAbs) {
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) return { ok: false, error: 'symlink transfer targets are not supported' };
    } catch (error) {
      if (error.code !== 'ENOENT') return { ok: false, error: 'transfer target cannot be checked safely' };
      if (!allowMissing && cursor === abs) return { ok: false, error: 'no such file here' };
    }
    const parent = path.dirname(cursor);
    // Fail closed even if a malformed path or an unexpected platform path rule
    // evaded the lexical check. dirname(root) === root must never spin forever.
    if (parent === cursor) return { ok: false, error: 'transfer path leaves the repository' };
    cursor = parent;
  }
  return { ok: true, rel, abs };
}

function blobSize(root, blob) {
  const n = Number(gitOut(['cat-file', '-s', blob], { cwd: root }));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function blobBytes(root, blob) {
  if (!BLOB_RE.test(String(blob || ''))) return null;
  const out = runGitBuffer(['cat-file', 'blob', blob], { cwd: root });
  return out.ok ? out.stdout : null;
}

function binaryBuffer(buf) {
  return !!buf && buf.slice(0, Math.min(buf.length, 8000)).indexOf(0) >= 0;
}

function diffStats(root, before, after) {
  if (!before || !after) return { additions: null, deletions: null };
  const r = runGit(['diff', '--no-ext-diff', '--numstat', before, after], { cwd: root });
  if (!r.ok || !r.stdout) return { additions: null, deletions: null };
  const fields = r.stdout.trim().split(/\s+/);
  if (fields[0] === '-' || fields[1] === '-') return { additions: null, deletions: null };
  const additions = Number(fields[0]);
  const deletions = Number(fields[1]);
  return {
    additions: Number.isFinite(additions) ? additions : null,
    deletions: Number.isFinite(deletions) ? deletions : null,
  };
}

function emptyBlob(root) {
  return gitOut(['hash-object', '-w', '--stdin'], { cwd: root, input: '' });
}

/** Metadata cheap enough to publish in the additive v2 fields of the registry record. */
function describe(root, relPath, blob) {
  const target = targetFor(root, relPath, { allowMissing: false });
  if (!target.ok || !BLOB_RE.test(String(blob || ''))) return { ok: false, error: target.error || 'invalid blob' };
  const bytes = blobBytes(root, blob);
  if (!bytes) return { ok: false, error: 'could not inspect transferred content' };
  const baseBlob = gitOut(['rev-parse', `HEAD:${target.rel}`], { cwd: root });
  const stats = diffStats(root, baseBlob || emptyBlob(root), blob);
  let fileMode = '100644';
  const index = gitOut(['ls-files', '--stage', '--', target.rel], { cwd: root });
  const modeMatch = /^(100644|100755)\s/.exec(index || '');
  if (modeMatch) fileMode = modeMatch[1];
  return {
    ok: true,
    baseBlob: baseBlob || null,
    size: bytes.length,
    binary: binaryBuffer(bytes),
    fileMode,
    ...stats,
  };
}

/**
 * Build a commit holding exactly one file, without disturbing the real index.
 *
 * GIT_INDEX_FILE points update-index at a scratch file, so the user's staged work is
 * untouched - building this must never show up as something they staged.
 */
function commitSingleFile(root, relPath, blob, message, fileMode = '100644') {
  const idx = path.join(os.tmpdir(), `gc-xfer-${process.pid}-${Date.now()}`);
  try {
    const env = { GIT_INDEX_FILE: idx };
    const add = runGit(['update-index', '--add', '--cacheinfo', `${fileMode},${blob},${relPath}`], { cwd: root, env });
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
  const target = targetFor(root, relPath, { allowMissing: false });
  if (!target.ok) return target;
  let stat;
  try { stat = fs.lstatSync(target.abs); } catch { return { ok: false, error: 'no such file here' }; }
  if (!stat.isFile()) return { ok: false, error: 'only regular files can be handed off' };

  const blob = gitOut(['hash-object', '-w', '--', target.abs], { cwd: root });
  if (!blob) return { ok: false, error: 'could not read the file into git' };
  const metadata = describe(root, target.rel, blob);
  if (!metadata.ok) return metadata;

  const commit = commitSingleFile(root, target.rel, blob, message || `transfer ${target.rel}`, metadata.fileMode);
  if (!commit) return { ok: false, error: 'could not package the file' };

  const ref = refFor(target.rel);
  const upd = runGit(['update-ref', ref, commit], { cwd: root });
  if (!upd.ok) return { ok: false, error: 'could not record the transfer locally' };

  // Only this ref. --force because a second hand-off of the same file replaces the first:
  // what is on the wire is the current version, not a history of attempts.
  const push = runGit(['push', '--force', cfg.remote, `${ref}:${ref}`], { cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000 });
  if (!push.ok) return { ok: false, error: `could not send it: ${(push.stderr || '').trim().split('\n').pop()}` };

  return { ok: true, ref, blob, commit, ...metadata, sentAt: nowIso() };
}

/** What the recipient would be overwriting, if anything. */
function inspect(root, relPath, blob) {
  const target = targetFor(root, relPath);
  if (!target.ok) {
    return {
      path: String(relPath || ''), incomingBlob: blob, safe: false, unsafe: true,
      error: target.error, identical: false, localModified: true, wouldOverwrite: true,
    };
  }
  let exists = false;
  try { exists = fs.lstatSync(target.abs).isFile(); } catch { exists = false; }
  const here = exists ? workingBlobHash(root, target.rel) : null;
  const head = gitOut(['rev-parse', `HEAD:${target.rel}`], { cwd: root });
  const index = gitOut(['rev-parse', `:${target.rel}`], { cwd: root });
  const identical = here !== null && here === blob;
  const deleted = here === null && head !== null;
  const untracked = here !== null && head === null;
  const modified = here !== null && head !== null && here !== head;
  const wouldOverwrite = !identical && (deleted || untracked || modified);
  const localState = identical
    ? 'identical'
    : deleted
    ? 'deleted'
    : untracked
    ? 'untracked'
    : modified
    ? 'modified'
    : here !== null
    ? 'clean'
    : 'missing';
  return {
    path: target.rel,
    incomingBlob: blob,
    localBlob: here,
    headBlob: head,
    indexBlob: index,
    indexModified: index !== head,
    safe: true,
    // Same bytes: there is nothing to decide, whatever the file's history.
    identical,
    // Kept for old renderer clients. It now correctly includes untracked files and a
    // locally deleted tracked file, both of which contain a decision that must not vanish.
    localModified: wouldOverwrite,
    wouldOverwrite,
    localState,
    deleted,
    untracked,
    modified,
    exists: here !== null,
  };
}

function fetchAndVerify(root, cfg, relPath, blob, expectedRef) {
  const target = targetFor(root, relPath);
  if (!target.ok) return target;
  if (!BLOB_RE.test(String(blob || ''))) return { ok: false, error: 'invalid transfer blob' };
  const ref = expectedRef || refFor(target.rel);
  // Never let a forged registry record turn this into an arbitrary-ref fetch.
  if (ref !== refFor(target.rel)) return { ok: false, error: 'invalid transfer ref' };
  const fetched = runGit(['fetch', '--force', cfg.remote, `${ref}:${ref}`], {
    cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000,
  });
  if (!fetched.ok) return { ok: false, error: 'could not fetch the transfer' };
  const actual = gitOut(['rev-parse', `${ref}:${target.rel}`], { cwd: root });
  if (!actual || actual.toLowerCase() !== String(blob).toLowerCase()) {
    return {
      ok: false,
      changed: true,
      error: 'the transfer changed on the server; refresh before applying it',
      expectedBlob: blob,
      actualBlob: actual || null,
    };
  }
  const commit = gitOut(['rev-parse', ref], { cwd: root });
  return { ok: true, target, ref, blob: actual, commit: commit || null };
}

/** Fetch and describe a transfer without touching the worktree. */
function preview(root, cfg, relPath, blob, opts = {}) {
  const fetched = fetchAndVerify(root, cfg, relPath, blob, opts.ref);
  if (!fetched.ok) return fetched;
  const state = inspect(root, fetched.target.rel, fetched.blob);
  if (!state.safe) return { ok: false, ...state };
  const bytes = blobBytes(root, fetched.blob);
  if (!bytes) return { ok: false, error: 'the transferred content is unavailable' };
  const binary = binaryBuffer(bytes);
  let before = state.headBlob || emptyBlob(root);
  if (state.exists) {
    // Store the current bytes as an unreachable git object so diff can compare the exact
    // worktree version, including an unstaged edit. This never touches the index or a ref.
    before = gitOut(['hash-object', '-w', '--', fetched.target.abs], { cwd: root }) || before;
  }
  const stats = diffStats(root, before, fetched.blob);
  let diff = '';
  let truncated = false;
  if (!binary && before && before !== fetched.blob) {
    const d = runGit(['diff', '--no-color', '--no-ext-diff', '--unified=3', before, fetched.blob], { cwd: root });
    diff = d.stdout || '';
    if (Buffer.byteLength(diff, 'utf8') > MAX_PREVIEW_BYTES) {
      diff = Buffer.from(diff, 'utf8').subarray(0, MAX_PREVIEW_BYTES).toString('utf8');
      truncated = true;
    }
  }
  return {
    ok: true,
    verified: true,
    ref: fetched.ref,
    path: fetched.target.rel,
    incomingBlob: fetched.blob,
    transferCommit: fetched.commit,
    size: bytes.length,
    binary,
    additions: stats.additions,
    deletions: stats.deletions,
    diff,
    truncated,
    canApply: !state.wouldOverwrite,
    needsConfirmation: state.wouldOverwrite,
    ...state,
  };
}

function undoDir(root, token) {
  return privateTarget(root, `${UNDO_ROOT}/${token}`);
}

function privateTarget(root, relative) {
  const checked = targetFor(root, relative, { privatePath: true });
  if (!checked.ok) throw new Error(checked.error);
  return checked.abs;
}

function withPrivateFile(root, token, name, limit, read) {
  const rel = `${UNDO_ROOT}/${token}/${name}`;
  const file = privateTarget(root, rel);
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.size > limit) throw new Error('invalid or oversized undo backup');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    const latest = fs.lstatSync(privateTarget(root, rel));
    if (!st.isFile() || st.size > limit || before.dev !== st.dev || before.ino !== st.ino ||
        latest.dev !== st.dev || latest.ino !== st.ino) throw new Error('undo backup changed while opening');
    const result = read(fd, st.size);
    const after = fs.fstatSync(fd);
    const finalPath = fs.lstatSync(privateTarget(root, rel));
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs ||
        finalPath.dev !== st.dev || finalPath.ino !== st.ino) {
      throw new Error('undo backup changed while reading');
    }
    return result;
  } finally { fs.closeSync(fd); }
}

function readPrivateFile(root, token, name, limit) {
  return withPrivateFile(root, token, name, limit, (fd, size) => {
    const bytes = Buffer.alloc(size);
    let length = 0;
    while (length < bytes.length) {
      const n = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (!n) throw new Error('undo backup changed while reading');
      length += n;
    }
    return bytes;
  });
}

// The original Unity asset may be much larger than the incoming hand-off. Restore
// through checked descriptors with constant memory instead of limiting Undo to 64MiB.
function streamPrivateFileTo(root, token, name, destination) {
  return withPrivateFile(root, token, name, Infinity, (fd, size) => {
    const chunk = Buffer.alloc(64 * 1024);
    const deadline = Date.now() + 60000;
    let position = 0;
    while (position < size) {
      if (Date.now() >= deadline) throw new Error('undo restore timed out; the backup is retained, retry when the disk is available');
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - position), position);
      if (!n) throw new Error('undo backup changed while reading');
      let written = 0;
      while (written < n) {
        const count = fs.writeSync(destination, chunk, written, n - written, position + written);
        if (!count) throw new Error('could not write the restored file');
        written += count;
      }
      position += n;
    }
  });
}

function pruneUndo(root) {
  let base;
  let entries = [];
  try { base = privateTarget(root, UNDO_ROOT); entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return; }
  const now = Date.now();
  const live = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{32}$/i.test(entry.name)) continue;
    let dir;
    try { dir = undoDir(root, entry.name); } catch { continue; }
    try {
      const manifest = JSON.parse(readPrivateFile(root, entry.name, 'manifest.json', 1024 * 1024).toString('utf8'));
      const createdAt = Date.parse(manifest.createdAt || '');
      if (!Number.isFinite(createdAt) || now - createdAt > UNDO_TTL_MS) {
        fs.rmSync(dir, { recursive: true, force: true });
      } else live.push({ dir, createdAt });
    } catch {
      try {
        const createdAt = fs.statSync(dir).mtimeMs;
        if (now - createdAt > UNDO_TTL_MS) fs.rmSync(dir, { recursive: true, force: true });
        else live.push({ dir, createdAt });
      } catch { /* best effort */ }
    }
  }
  // A tray app may run for weeks and receive hundreds of files. Keep a bounded recovery
  // window rather than letting ignored backup folders grow for the life of the checkout.
  live.sort((a, b) => b.createdAt - a.createdAt);
  for (const old of live.slice(MAX_UNDO_SNAPSHOTS)) {
    try { fs.rmSync(old.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// A rename is atomic, not necessarily durable: the new name can outlive bytes still in
// the OS write cache after a power loss. Flush recovery data before adopting new bytes.
// Windows cannot open directory handles through fs.openSync; other filesystem errors
// remain failures rather than silently claiming that a recovery point was persisted.
function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    const unsupported = ['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error.code) ||
      process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code);
    if (!unsupported) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function syncParents(root, directory) {
  const boundary = path.resolve(root);
  let current = path.resolve(directory);
  if (isOutsideRepo(path.relative(boundary, current))) throw new Error('unsafe recovery directory');
  while (true) {
    syncDirectory(current);
    if (current === boundary) break;
    current = path.dirname(current);
  }
}

function writeManifest(file, value) {
  const tmp = `${file}.tmp-${crypto.randomUUID()}`;
  let created = false;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) { try { fs.unlinkSync(tmp); } catch { /* renamed or already removed */ } }
  }
}

/** Persist the exact pre-apply state. The token survives a restart. */
function createBackup(root, target, incomingBlob, state) {
  pruneUndo(root);
  const token = crypto.randomBytes(16).toString('hex');
  let dir;
  try { dir = undoDir(root, token); }
  catch (error) { return { ok: false, error: error.message }; }
  const contentFile = path.join(dir, 'content.bin');
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.mkdirSync(dir, { recursive: false });
  try {
    let mode = null;
    if (state.exists) {
      const st = fs.lstatSync(target.abs);
      mode = st.mode;
      fs.copyFileSync(target.abs, contentFile);
      const backupFd = fs.openSync(contentFile, 'r+');
      try { fs.fsyncSync(backupFd); } finally { fs.closeSync(backupFd); }
      // If an editor replaced the file while it was being copied, do not accept a backup
      // that is neither the before nor after version.
      const copiedBlob = gitOut(['hash-object', '--', contentFile], { cwd: root });
      const afterBlob = workingBlobHash(root, target.rel);
      if (!copiedBlob || copiedBlob !== afterBlob || afterBlob !== state.localBlob) {
        throw Object.assign(new Error('the local file changed while the hand-off was being applied'), { changed: true });
      }
    } else if (workingBlobHash(root, target.rel) !== null) {
      throw Object.assign(new Error('the local file appeared while the hand-off was being applied'), { changed: true });
    }
    const createdAt = nowIso();
    const manifest = {
      version: 1,
      token,
      path: target.rel,
      createdAt,
      expiresAt: new Date(Date.parse(createdAt) + UNDO_TTL_MS).toISOString(),
      existed: state.exists,
      originalBlob: state.localBlob || null,
      originalMode: mode,
      appliedBlob: incomingBlob,
    };
    writeManifest(path.join(dir, 'manifest.json'), manifest);
    syncParents(root, path.dirname(dir));
    return { ok: true, token, dir, manifest };
  } catch (err) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, changed: !!err.changed, error: err.message || String(err) };
  }
}

function atomicWrite(root, relative, content, mode) {
  let target = targetFor(root, relative);
  if (!target.ok) throw new Error(target.error);
  const abs = target.abs;
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.gitconnector-receive-${crypto.randomUUID()}.tmp`);
  let created = false;
  let fd;
  try {
    target = targetFor(root, relative);
    if (!target.ok) throw new Error(target.error);
    fd = fs.openSync(tmp, 'wx', 0o644);
    created = true;
    if (typeof content === 'function') content(fd);
    else fs.writeFileSync(fd, content);
    const permissions = Number.isInteger(mode) ? mode : mode === '100755' ? 0o755 : null;
    if (permissions != null) {
      try { fs.fchmodSync(fd, permissions); } catch { /* Windows / filesystem without modes */ }
    }
    fs.fsyncSync(fd);
    const written = fs.fstatSync(fd);
    fs.closeSync(fd); fd = undefined;
    target = targetFor(root, relative);
    if (!target.ok) throw new Error(target.error);
    const tempInfo = fs.lstatSync(tmp);
    if (!tempInfo.isFile() || tempInfo.dev !== written.dev || tempInfo.ino !== written.ino) {
      throw new Error('temporary hand-off file changed before saving');
    }
    fs.renameSync(tmp, abs);
    created = false;
    syncParents(root, path.dirname(abs));
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created && targetFor(root, relative).ok) {
      try { fs.unlinkSync(tmp); } catch { /* renamed, or cleanup */ }
    }
  }
}

/**
 * Fetch the transfer and write it into the working tree.
 *
 * `force` is the answer to "keep theirs"; without it a locally modified file is refused
 * and reported, so the choice happens in the interface instead of in a lost afternoon.
 */
function receive(root, cfg, relPath, blob, opts = {}) {
  const force = opts.force === true;
  const fetched = fetchAndVerify(root, cfg, relPath, blob, opts.ref);
  if (!fetched.ok) return fetched;
  const state = inspect(root, fetched.target.rel, fetched.blob);
  if (!state.safe) return { ok: false, ...state };
  if (state.identical) {
    return { ok: true, already: true, ...state, ref: fetched.ref, transferCommit: fetched.commit };
  }
  if (opts.expectedLocalBlob !== undefined && opts.expectedLocalBlob !== state.localBlob) {
    return { ok: false, conflict: true, changed: true, error: 'the local file changed after preview', ...state };
  }
  if (state.wouldOverwrite && !force) return { ok: false, conflict: true, ...state };

  const backup = createBackup(root, fetched.target, fetched.blob, state);
  if (!backup.ok) return { ok: false, conflict: !!backup.changed, changed: !!backup.changed, error: backup.error, ...state };
  const content = blobBytes(root, fetched.blob);
  if (!content) return { ok: false, error: 'the transferred file is not here yet' };
  try {
    atomicWrite(root, fetched.target.rel, content, opts.fileMode);
  } catch (e) {
    return {
      ok: false,
      error: String(e.message || e),
      // The backup is deliberately retained even if applying failed: if a platform's
      // replace operation partially touched the destination, Undo can still recover it.
      undoToken: backup.token,
      undoExpiresAt: backup.manifest.expiresAt,
    };
  }
  return {
    ok: true,
    ...state,
    written: true,
    ref: fetched.ref,
    transferCommit: fetched.commit,
    undoToken: backup.token,
    undoExpiresAt: backup.manifest.expiresAt,
  };
}

/**
 * A successful receive is the acknowledgement for its transport ref.
 *
 * The ref name is derived from the path, never trusted from the registry.  Deletion uses
 * force-with-lease against the commit that was verified before applying, so a newer send of
 * the same path wins the race and remains available.
 */
function acknowledge(root, cfg, relPath, expectedRef, expectedCommit) {
  const target = targetFor(root, relPath);
  if (!target.ok) return target;
  const ref = refFor(target.rel);
  if (expectedRef && expectedRef !== ref) return { ok: false, error: 'invalid transfer ref' };
  if (!BLOB_RE.test(String(expectedCommit || ''))) return { ok: false, error: 'missing verified transfer commit' };
  const lease = `--force-with-lease=${ref}:${expectedCommit}`;
  const pushed = runGit(['push', lease, cfg.remote, `:${ref}`], {
    cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000,
  });
  if (!pushed.ok) {
    return {
      ok: false,
      changed: /stale info|rejected|fetch first/i.test(pushed.stderr || ''),
      error: `could not acknowledge transfer: ${(pushed.stderr || '').trim().split('\n').pop()}`,
    };
  }
  runGit(['update-ref', '-d', ref, expectedCommit], { cwd: root });
  return { ok: true, ref, deleted: true };
}

/**
 * Best-effort TTL cleanup for refs this checkout created.
 *
 * Only a local ref with an old commit is considered, and the remote SHA must still match it.
 * A lease on deletion closes the final race.  Thus this cannot delete a newer hand-off or a
 * ref which merely happens to share the same path on another machine.
 */
function pruneStale(root, cfg, now = Date.now()) {
  const rows = String(gitOut([
    'for-each-ref', '--format=%(objectname) %(committerdate:unix) %(refname)', REF_ROOT,
  ], { cwd: root }) || '').split('\n').filter(Boolean);
  const old = rows.map((line) => {
    const m = /^([0-9a-f]{40,64})\s+(\d+)\s+(refs\/gitconnector\/transfer\/.+)$/.exec(line.trim());
    return m ? { sha: m[1], at: Number(m[2]) * 1000, ref: m[3] } : null;
  }).filter((row) => row && now - row.at > ttlMs(cfg));
  if (!old.length) return { ok: true, deleted: 0 };

  const listed = runGit(['ls-remote', '--refs', cfg.remote, `${REF_ROOT}/*`], {
    cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000,
  });
  if (!listed.ok) return { ok: false, deleted: 0, error: 'could not inspect stale transfer refs' };
  const remote = new Map(String(listed.stdout || '').split('\n').map((line) => {
    const m = /^([0-9a-f]{40,64})\s+(.+)$/.exec(line.trim());
    return m ? [m[2], m[1]] : null;
  }).filter(Boolean));

  let deleted = 0;
  for (const row of old) {
    if (remote.get(row.ref) !== row.sha) continue;
    const pushed = runGit(['push', `--force-with-lease=${row.ref}:${row.sha}`, cfg.remote, `:${row.ref}`], {
      cwd: root, timeoutMs: cfg.hookNetTimeoutMs || 20000,
    });
    if (!pushed.ok) continue;
    runGit(['update-ref', '-d', row.ref, row.sha], { cwd: root });
    deleted++;
  }
  return { ok: true, deleted };
}

/** Restore a received file, unless it has been edited again since receipt. */
function undo(root, token, { force = false } = {}) {
  if (!/^[0-9a-f]{32}$/i.test(String(token || ''))) return { ok: false, error: 'invalid undo token' };
  let dir;
  let manifest;
  try {
    dir = undoDir(root, token);
    manifest = JSON.parse(readPrivateFile(root, token, 'manifest.json', 1024 * 1024).toString('utf8'));
  }
  catch { return { ok: false, error: 'undo backup not found or expired' }; }
  if (manifest.token !== token || manifest.version !== 1) return { ok: false, error: 'invalid undo backup' };
  const target = targetFor(root, manifest.path);
  if (!target.ok) return target;
  const current = workingBlobHash(root, target.rel);
  if (manifest.undoneAt) return { ok: true, already: true, path: target.rel };
  if (current === manifest.originalBlob || (!manifest.existed && current === null)) {
    manifest.undoneAt = nowIso();
    writeManifest(path.join(dir, 'manifest.json'), manifest);
    return { ok: true, already: true, path: target.rel };
  }
  if (current !== manifest.appliedBlob && !force) {
    return {
      ok: false,
      conflict: true,
      changed: true,
      path: target.rel,
      error: 'the received file was edited after applying; force is required to undo',
      currentBlob: current,
      appliedBlob: manifest.appliedBlob,
    };
  }
  try {
    if (manifest.existed) {
      atomicWrite(root, target.rel, (fd) => streamPrivateFileTo(root, token, 'content.bin', fd),
        manifest.originalMode);
    } else {
      fs.rmSync(target.abs, { force: true });
    }
    manifest.undoneAt = nowIso();
    writeManifest(path.join(dir, 'manifest.json'), manifest);
    return { ok: true, path: target.rel, restored: true, removed: !manifest.existed };
  } catch (err) {
    return { ok: false, path: target.rel, error: err.message || String(err) };
  }
}

/** Keep the sender's recovery copy; delivering a hand-off is never a local Discard. */
function clearAfterSend(root, relPath, expectedBlob) {
  const target = targetFor(root, relPath);
  if (!target.ok) return target;
  const current = workingBlobHash(root, target.rel);
  // Sending and publishing can take seconds. If the editor saved again during that time,
  // those NEW bytes were never transferred and must stay exactly where they are.
  if (expectedBlob && current !== expectedBlob) {
    return { ok: false, changed: true, kept: 'changed-after-send', currentBlob: current };
  }
  // A hash check followed by checkout cannot be made conditional on a concurrent IDE
  // save. Keeping the local bytes avoids both that race and reliance on a remote-only
  // recovery copy. Explicit Discard has its own durable Undo and confirmation path.
  return { ok: true, kept: 'sender-copy', restored: false };
}

module.exports = {
  REF_ROOT,
  UNDO_ROOT,
  MAX_UNDO_SNAPSHOTS,
  MAX_PREVIEW_BYTES,
  refFor,
  send,
  receive,
  preview,
  inspect,
  undo,
  describe,
  clearAfterSend,
  acknowledge,
  pruneStale,
  isExpired,
};
