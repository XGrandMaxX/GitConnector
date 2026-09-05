'use strict';

/**
 * Recoverable Discard.
 *
 * Git can restore tracked bytes, but an untracked file has no object to come back from and
 * `checkout -- path` also throws away the exact working copy. Before Discard, copy only the
 * selected paths under this worktree's private git directory. Nothing is staged, committed,
 * stashed or published, and the copy survives a renderer refresh or an application restart.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { normalizeRepoRelative, resolveRepoRelative, readRepoFile, writeRepoFileAtomic } = require('./ipc-security');

const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOTS = 20;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const EMPTY_POST_HASH = '0'.repeat(64);
const TOKEN_RE = /^[a-f0-9-]{20,80}$/i;

function gitDirFor(repo) {
  const dot = path.join(path.resolve(repo), '.git');
  const st = fs.statSync(dot);
  if (st.isDirectory()) return dot;
  if (!st.isFile()) throw new Error('Repository has no git directory');
  const m = /^gitdir:\s*(.+)$/im.exec(fs.readFileSync(dot, 'utf8'));
  if (!m) throw new Error('Cannot resolve repository git directory');
  return path.resolve(repo, m[1].trim());
}

function undoRoot(repo) {
  return resolveRepoRelative(gitDirFor(repo), 'gitconnector/undo');
}

function relativeFile(value) {
  return normalizeRepoRelative(value);
}

// A selected symlink may be backed up/restored as a symlink, but no parent may redirect
// an operation. In particular, Undo after an editor replaced a parent with a junction
// must refuse before deleting any destination.
function safeLeaf(root, relative) {
  const rel = relativeFile(relative);
  const parts = rel.split('/');
  const parent = parts.length > 1
    ? resolveRepoRelative(root, parts.slice(0, -1).join('/'))
    : fs.realpathSync(root);
  const target = path.join(parent, parts[parts.length - 1]);
  let st;
  try { st = fs.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!st || !st.isSymbolicLink()) return resolveRepoRelative(root, rel);
  return target;
}

function normalizeTargets(files) {
  const unique = [...new Set((Array.isArray(files) ? files : []).map(relativeFile))];
  // If both a directory and one of its children were supplied, keep the parent once.
  unique.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const kept = [];
  const parents = new Set();
  for (const rel of unique) {
    let nested = false;
    for (let slash = rel.indexOf('/'); slash >= 0; slash = rel.indexOf('/', slash + 1)) {
      if (parents.has(rel.slice(0, slash))) { nested = true; break; }
    }
    if (!nested) { kept.push(rel); parents.add(rel); }
  }
  return kept;
}

async function lstatOrNull(file) {
  try { return await fsp.lstat(file); } catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
}

async function copyToBackup(src, dest, st) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  if (st.isSymbolicLink()) {
    const target = await fsp.readlink(src);
    await fsp.symlink(target, dest);
    return { kind: 'symlink', target };
  }
  if (st.isDirectory()) {
    await fsp.cp(src, dest, { recursive: true, errorOnExist: true, preserveTimestamps: true });
    return { kind: 'directory', mode: st.mode, mtimeMs: st.mtimeMs };
  }
  if (!st.isFile()) throw new Error(`Unsupported file type: ${src}`);
  await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  await fsp.chmod(dest, st.mode).catch(() => {});
  await fsp.utimes(dest, st.atime, st.mtime).catch(() => {});
  return { kind: 'file', mode: st.mode, mtimeMs: st.mtimeMs, size: st.size };
}

async function fingerprint(file) {
  const st = await lstatOrNull(file);
  if (!st) return 'missing';
  if (st.isSymbolicLink()) return `link:${await fsp.readlink(file)}`;
  if (st.isFile()) return `file:${st.size}:${Math.round(st.mtimeMs * 1000)}`;
  if (st.isDirectory()) {
    // Directory targets are uncommon (the UI normally expands folders to file paths), but
    // when one arrives, include every child's name/stat so Undo will not erase a new child.
    const rows = [];
    const walk = async (dir, prefix) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const cs = await fsp.lstat(abs);
        if (cs.isSymbolicLink()) rows.push(`l:${rel}:${await fsp.readlink(abs)}`);
        else if (cs.isDirectory()) { rows.push(`d:${rel}`); await walk(abs, rel); }
        else rows.push(`f:${rel}:${cs.size}:${Math.round(cs.mtimeMs * 1000)}`);
      }
    };
    await walk(file, '');
    return 'dir:' + crypto.createHash('sha256').update(rows.join('\n')).digest('hex');
  }
  return `other:${st.mode}:${st.size}`;
}

async function writeManifest(dir, manifest) {
  const json = JSON.stringify(manifest, null, 2);
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw manifestTooLarge();
  writeRepoFileAtomic(dir, 'manifest.json', json);
}

function manifestTooLarge() {
  return Object.assign(new Error('The selection is too large to preserve Undo safely. Discard fewer files at a time; nothing was discarded.'),
    { code: 'UNDO_MANIFEST_TOO_LARGE' });
}

function postHash(fingerprintValue) {
  return crypto.createHash('sha256').update(fingerprintValue).digest('hex');
}

async function createSnapshot(repo, files) {
  const targets = normalizeTargets(files);
  if (!targets.length) return null;
  // Each path occurs in both targets and records. Reject a clearly oversized selection
  // before making even the backup, then check the exact serialized manifest before Git.
  let minimumBytes = 0;
  for (const rel of targets) {
    minimumBytes += Buffer.byteLength(JSON.stringify(rel)) * 2 + EMPTY_POST_HASH.length;
    if (minimumBytes > MAX_MANIFEST_BYTES) throw manifestTooLarge();
  }
  const root = undoRoot(repo);
  const token = crypto.randomUUID();
  const dir = path.join(root, token);
  await fsp.mkdir(path.join(dir, 'files'), { recursive: true });
  const records = [];
  try {
    for (const rel of targets) {
      const src = safeLeaf(repo, rel);
      const st = await lstatOrNull(src);
      if (!st) { records.push({ path: rel, kind: 'missing', postHash: EMPTY_POST_HASH }); continue; }
      const dest = path.join(dir, 'files', ...rel.split('/'));
      records.push({ path: rel, ...(await copyToBackup(src, dest, st)), postHash: EMPTY_POST_HASH });
    }
    const createdAt = Date.now();
    const manifest = {
      version: 1,
      token,
      repo: path.resolve(repo),
      createdAt,
      expiresAt: createdAt + KEEP_MS,
      targets,
      records,
    };
    await writeManifest(dir, manifest);
    return { root, dir, manifest };
  } catch (err) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function readSnapshot(repo, token) {
  if (!TOKEN_RE.test(String(token || ''))) throw new Error('Invalid undo token');
  const root = undoRoot(repo);
  const dir = resolveRepoRelative(root, String(token), { mustExist: true });
  if (path.dirname(dir) !== path.resolve(root)) throw new Error('Invalid undo snapshot path');
  const stored = readRepoFile(dir, 'manifest.json', { max: MAX_MANIFEST_BYTES });
  if (stored.tooBig) throw new Error('Undo manifest is too large');
  const manifest = JSON.parse(stored.buffer.toString('utf8'));
  if (!manifest || manifest.version !== 1 || typeof manifest.repo !== 'string' ||
      path.resolve(manifest.repo) !== path.resolve(repo) || manifest.token !== token) {
    throw new Error('Undo snapshot belongs to another repository');
  }
  if (!Array.isArray(manifest.records) || !Array.isArray(manifest.targets) ||
      manifest.records.length > 100000 || manifest.records.length !== manifest.targets.length) {
    throw new Error('Invalid undo manifest');
  }
  const targets = normalizeTargets(manifest.targets);
  if (targets.length !== manifest.targets.length) throw new Error('Invalid undo targets');
  const targetSet = new Set(targets);
  const found = new Set();
  for (const rec of manifest.records) {
    if (!rec || typeof rec.path !== 'string' || relativeFile(rec.path) !== rec.path ||
        !targetSet.has(rec.path) || found.has(rec.path) ||
        !['missing', 'file', 'directory', 'symlink'].includes(rec.kind) ||
        (rec.postHash !== undefined && (typeof rec.postHash !== 'string' || !/^[a-f0-9]{64}$/.test(rec.postHash))) ||
        (rec.kind === 'symlink' && (typeof rec.target !== 'string' || rec.target.includes('\0')))) {
      throw new Error('Invalid undo record');
    }
    found.add(rec.path);
    safeLeaf(repo, rec.path);
    if (rec.kind !== 'missing') safeLeaf(dir, `files/${rec.path}`);
  }
  return { root, dir, manifest };
}

async function restoreRecord(repo, dir, rec) {
  const dest = safeLeaf(repo, rec.path);
  const src = rec.kind === 'missing' ? null : safeLeaf(dir, `files/${rec.path}`);
  // Validate the saved type BEFORE removal. A substituted link must never be followed
  // by copyFile/cp after newer working bytes have already been removed.
  if (src && rec.kind !== 'symlink') {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || (rec.kind === 'file' ? !st.isFile() : !st.isDirectory())) {
      throw new Error('Undo backup file was replaced');
    }
  }
  await fsp.rm(dest, { recursive: true, force: true });
  if (rec.kind === 'missing') return;
  safeLeaf(repo, rec.path);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  if (rec.kind === 'symlink') {
    await fsp.symlink(rec.target, dest);
  } else if (rec.kind === 'directory') {
    await fsp.cp(src, dest, { recursive: true, errorOnExist: true, preserveTimestamps: true });
  } else {
    await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    if (rec.mode) await fsp.chmod(dest, rec.mode).catch(() => {});
    if (rec.mtimeMs) {
      const when = new Date(rec.mtimeMs);
      await fsp.utimes(dest, when, when).catch(() => {});
    }
  }
}

async function undo(repo, token, { force = false } = {}) {
  let snap;
  try { snap = await readSnapshot(repo, token); }
  catch (err) { return { ok: false, error: err && err.code === 'ENOENT' ? 'Undo has expired' : String(err.message || err) }; }
  const conflicts = [];
  if (!force) {
    for (const rec of snap.manifest.records) {
      const current = await fingerprint(safeLeaf(repo, rec.path));
      if (rec.postHash ? postHash(current) !== rec.postHash : current !== rec.post) conflicts.push(rec.path);
    }
  }
  if (conflicts.length) {
    return {
      ok: false,
      conflict: true,
      conflicts,
      error: 'These files changed after Discard, so Undo did not overwrite them.',
    };
  }
  try {
    for (const rec of snap.manifest.records) await restoreRecord(repo, snap.dir, rec);
    await fsp.rm(snap.dir, { recursive: true, force: true });
    return { ok: true, restored: snap.manifest.targets };
  } catch (err) {
    // Keep the snapshot after a partial failure so the operation remains recoverable.
    return { ok: false, error: String(err.message || err), undoToken: token };
  }
}

async function cleanup(repo) {
  const root = undoRoot(repo);
  let dirs;
  try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  const snapshots = [];
  for (const entry of dirs) {
    if (!entry.isDirectory() || !TOKEN_RE.test(entry.name)) continue;
    let dir;
    try { dir = resolveRepoRelative(root, entry.name, { mustExist: true }); } catch { continue; }
    let createdAt = 0;
    try {
      const stored = readRepoFile(dir, 'manifest.json', { max: MAX_MANIFEST_BYTES });
      const m = stored.tooBig ? {} : JSON.parse(stored.buffer.toString('utf8'));
      createdAt = Number(m.createdAt) || 0;
    } catch { /* an incomplete snapshot is safe to clean */ }
    snapshots.push({ dir, createdAt });
  }
  snapshots.sort((a, b) => b.createdAt - a.createdAt);
  const now = Date.now();
  for (let i = 0; i < snapshots.length; i++) {
    if (i < MAX_SNAPSHOTS && now - snapshots[i].createdAt <= KEEP_MS) continue;
    // Exact child of the validated undo root; never a computed broad directory.
    if (path.dirname(path.resolve(snapshots[i].dir)) === path.resolve(root)) {
      await fsp.rm(snapshots[i].dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function discard(repo, files, discardFn) {
  let snap;
  try { snap = await createSnapshot(repo, files); }
  catch (error) {
    if (error.code !== 'UNDO_MANIFEST_TOO_LARGE') throw error;
    return { ok: false, code: error.code, error: error.message };
  }
  if (!snap) return { ok: true, discarded: [] };
  let result;
  try { result = await discardFn(repo, snap.manifest.targets); }
  catch (err) { result = { ok: false, stderr: String(err.message || err) }; }
  if (!result || result.ok === false) {
    const rolledBack = await undo(repo, snap.manifest.token, { force: true });
    return { ...(result || { ok: false }), rolledBack: rolledBack.ok === true };
  }
  for (const rec of snap.manifest.records) {
    // Fixed-size fingerprints were reserved in the initial manifest: finalizing the
    // snapshot after Discard cannot push it beyond the Undo reader's byte limit.
    rec.postHash = postHash(await fingerprint(safeLeaf(repo, rec.path)));
  }
  await writeManifest(snap.dir, snap.manifest);
  cleanup(repo).catch(() => {});
  return {
    ...result,
    ok: true,
    discarded: snap.manifest.targets,
    undoToken: snap.manifest.token,
    undoExpiresAt: snap.manifest.expiresAt,
  };
}

module.exports = {
  discard,
  undo,
  normalizeTargets,
  fingerprint,
  KEEP_MS,
};
