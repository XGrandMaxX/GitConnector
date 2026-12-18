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
const { AsyncLocalStorage } = require('async_hooks');
const { normalizeRepoRelative, resolveRepoRelative, readRepoFile, writeRepoFileAtomic } = require('./ipc-security');

const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_SNAPSHOTS = 20;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const EMPTY_POST_HASH = '0'.repeat(64);
const TOKEN_RE = /^[a-f0-9-]{20,80}$/i;
const discardContext = new AsyncLocalStorage();
const MAX_HASH_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_HASH_ENTRIES = 100000;
const HASH_DEADLINE_MS = 30000;
const INTENT_FILE = 'operation.pending';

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

// Flushes run side by side: a spinning disk serves a batch of them in about the time of
// one, while one after another each waits a full round trip - over half a second apiece
// while background work held the disk, which made a five-file Discard take a minute.
async function eachLimited(items, limit, work) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  });
  await Promise.all(lanes);
}

async function syncDirectory(directory) {
  // Windows cannot flush a directory handle: the call always ends in EPERM and persists
  // nothing (NTFS journals the entry itself). Opening and closing it was pure delay.
  if (process.platform === 'win32') return;
  let handle;
  try {
    handle = await fsp.open(directory, 'r');
    await handle.sync();
  } catch (error) {
    const unsupported = ['EINVAL', 'ENOTSUP', 'EISDIR'].includes(error.code) ||
      process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code);
    if (!unsupported) throw error;
  } finally { if (handle) await handle.close(); }
}

async function syncBackupTree(file, { directoriesOnly = false } = {}) {
  const st = await fsp.lstat(file);
  if (st.isSymbolicLink()) return; // Persist the link's directory entry, never its target.
  if (st.isDirectory()) {
    await eachLimited(await fsp.readdir(file), 8, name => syncBackupTree(path.join(file, name), { directoriesOnly }));
    await syncDirectory(file);
    return;
  }
  if (directoriesOnly) return;
  if (!st.isFile()) throw new Error('Unsupported backup file type');
  // FlushFileBuffers requires a writable handle on Windows. A copied read-only source
  // keeps its original mode in the manifest; temporarily make only the private copy writable.
  let changedMode = false;
  if (!(st.mode & 0o200)) { await fsp.chmod(file, st.mode | 0o200); changedMode = true; }
  let handle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
    await handle.sync();
  } finally {
    if (handle) await handle.close();
    if (changedMode) await fsp.chmod(file, st.mode);
  }
}

async function syncParents(boundary, directory) {
  let current = path.resolve(directory);
  const stop = path.resolve(boundary);
  const relative = path.relative(stop, current);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Unsafe recovery directory');
  }
  while (true) {
    await syncDirectory(current);
    if (current === stop) break;
    current = path.dirname(current);
  }
}

async function copyToBackup(src, dest, st, { flush = true } = {}) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  if (st.isSymbolicLink()) {
    const target = await fsp.readlink(src);
    await fsp.symlink(target, dest);
    return { kind: 'symlink', target };
  }
  if (st.isDirectory()) {
    await fsp.cp(src, dest, { recursive: true, errorOnExist: true, preserveTimestamps: true });
    await syncBackupTree(dest);
    return { kind: 'directory', mode: st.mode, mtimeMs: st.mtimeMs };
  }
  if (!st.isFile()) throw new Error(`Unsupported file type: ${src}`);
  await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  await fsp.chmod(dest, st.mode).catch(() => {});
  await fsp.utimes(dest, st.atime, st.mtime).catch(() => {});
  if (flush) await syncBackupTree(dest);
  return { kind: 'file', mode: st.mode, mtimeMs: st.mtimeMs, size: st.size };
}

function unreadable(message = 'The file changed or could not be read safely; no newer bytes were overwritten.') {
  return Object.assign(new Error(message), { code: 'UNDO_UNVERIFIED' });
}
function sameIdentity(a, b) { return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode; }
function sameRead(a, b) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
async function fingerprint(file, budget = { bytes: 0, entries: 0, deadline: Date.now() + HASH_DEADLINE_MS }) {
  if (++budget.entries > MAX_HASH_ENTRIES || Date.now() > budget.deadline) throw unreadable('The safe content-check limit was reached; select fewer files.');
  let st;
  try { st = await fsp.lstat(file, { bigint: true }); }
  catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return 'missing'; throw unreadable(); }
  if (st.isSymbolicLink()) {
    const target = await fsp.readlink(file);
    if (!sameRead(st, await fsp.lstat(file, { bigint: true }))) throw unreadable();
    return 'v2:link:' + crypto.createHash('sha256').update(target).digest('hex');
  }
  if (st.isFile()) {
    if (st.size > BigInt(MAX_HASH_BYTES - budget.bytes)) throw unreadable('The safe content-check size limit was reached; nothing was overwritten.');
    let handle;
    try {
      handle = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || !sameRead(st, opened)) throw unreadable();
      const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        if (Date.now() > budget.deadline) throw unreadable('The safe content-check deadline was reached; nothing was overwritten.');
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead; budget.bytes += bytesRead;
        if (budget.bytes > MAX_HASH_BYTES || BigInt(position) > opened.size) throw unreadable();
        hash.update(buffer.subarray(0, bytesRead));
      }
      if (BigInt(position) !== opened.size || !sameRead(opened, await handle.stat({ bigint: true })) ||
          !sameRead(opened, await fsp.lstat(file, { bigint: true }))) throw unreadable();
      return `v2:file:${position}:${hash.digest('hex')}`;
    } catch (error) { throw error.code === 'UNDO_UNVERIFIED' ? error : unreadable(); }
    finally { if (handle) await handle.close(); }
  }
  if (st.isDirectory()) {
    const hash = crypto.createHash('sha256');
    const entries = await fsp.readdir(file, { withFileTypes: true });
    if (entries.length > MAX_HASH_ENTRIES - budget.entries) throw unreadable('The safe directory-check limit was reached.');
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) hash.update(JSON.stringify([entry.name, await fingerprint(path.join(file, entry.name), budget)]) + '\n');
    if (!sameRead(st, await fsp.lstat(file, { bigint: true }))) throw unreadable();
    return 'v2:dir:' + hash.digest('hex');
  }
  throw unreadable('Unsupported file type; nothing was overwritten.');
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
  const records = [], unflushed = [];
  try {
    for (const rel of targets) {
      const src = safeLeaf(repo, rel);
      const st = await lstatOrNull(src);
      if (!st) { records.push({ path: rel, kind: 'missing', preHash: postHash('missing'), postHash: EMPTY_POST_HASH }); continue; }
      const dest = path.join(dir, 'files', ...rel.split('/'));
      const copied = await copyToBackup(src, dest, st, { flush: false });
      if (copied.kind === 'file') unflushed.push(dest);
      records.push({ path: rel, ...copied, preHash: postHash(await fingerprint(dest)), postHash: EMPTY_POST_HASH });
    }
    // Every copy is durable before the manifest names it, and before any source is touched.
    await eachLimited(unflushed, 8, file => syncBackupTree(file));
    const createdAt = Date.now();
    const manifest = {
      version: 1,
      fingerprintVersion: 2,
      token,
      repo: path.resolve(repo),
      createdAt,
      expiresAt: createdAt + KEEP_MS,
      targets,
      records,
    };
    await writeManifest(dir, manifest);
    // Persist the nested backup names and snapshot entry before deleting any source.
    await syncBackupTree(path.join(dir, 'files'), { directoriesOnly: true });
    await syncParents(gitDirFor(repo), root);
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
  if (!manifest || manifest.version !== 1 || manifest.fingerprintVersion !== undefined && manifest.fingerprintVersion !== 2 || typeof manifest.repo !== 'string' ||
      manifest.completedAt !== undefined && (!Number.isSafeInteger(manifest.completedAt) || manifest.completedAt < 1) ||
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
        (rec.preHash !== undefined && !/^[a-f0-9]{64}$/.test(rec.preHash)) ||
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

function recoveryInfo(snap) {
  return { recoveryToken: snap.manifest.token, recoveryDirectory: snap.dir,
    recoveryPaths: [...snap.manifest.records.map(rec => path.join(snap.dir, 'displaced', ...rec.path.split('/'))),
      path.join(snap.dir, 'undo-displaced')].filter(file => fs.existsSync(file)) };
}
async function keepIntent(snap) {
  const marker = resolveRepoRelative(snap.dir, INTENT_FILE);
  let handle;
  try { handle = await fsp.open(marker, 'wx'); await handle.sync(); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { if (handle) await handle.close(); }
  await syncParents(gitDirFor(snap.manifest.repo), snap.dir);
}
async function clearIntent(snap) {
  await fsp.unlink(resolveRepoRelative(snap.dir, INTENT_FILE)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await syncDirectory(snap.dir);
}
async function installNoClobber(source, destination) {
  const st = await fsp.lstat(source);
  if (st.isSymbolicLink()) return fsp.symlink(await fsp.readlink(source), destination);
  if (!st.isFile()) throw unreadable('Select individual files rather than a whole directory.');
  // link() fails if a writer created any destination after quarantine. Unlike
  // rename()/copyFile(), it cannot overwrite that new file or its hardlink target.
  return fsp.link(source, destination);
}
async function restoreDisplaced(source, destination) {
  try { await installNoClobber(source, destination); return true; }
  catch { return false; } // A newer destination always wins; the displaced copy remains.
}
async function replacementSession(operation) {
  if (!operation.session) operation.session = require('./atomic-file-replace').createReplacementSession();
  return operation.session;
}
async function closeReplacement(operation) {
  try { if (operation.session) { const session = await operation.session; if (session) await session.close(); } }
  catch { /* Closing a helper never destroys the durable recovery record. */ }
}

/** Exact-snapshot implementation used by GitService, including legacy callback wrappers. */
async function executeDiscard(repo, files, prepare) {
  const context = discardContext.getStore();
  const targets = normalizeTargets(files);
  if (!context || !context.active || path.resolve(context.snap.manifest.repo) !== path.resolve(repo) ||
      JSON.stringify(targets) !== JSON.stringify(context.snap.manifest.targets)) {
    return discard(repo, targets, () => executeDiscard(repo, targets, prepare));
  }
  const { snap } = context;
  if (context.executing) throw unreadable('The discard operation was already started.');
  context.executing = true;
  if (snap.manifest.records.some(rec => rec.kind === 'directory')) {
    return { ok: false, conflict: true, errorCode: 'DISCARD_DIRECTORY',
      error: 'Select individual files rather than a whole directory; nothing was discarded.' };
  }
  const prepared = resolveRepoRelative(snap.dir, 'prepared');
  await fsp.mkdir(prepared);
  const preparation = await prepare(prepared);
  if (!preparation || preparation.ok === false) return preparation || { ok: false };
  await syncBackupTree(prepared);
  const untracked = new Set(preparation.untracked || []);
  const posts = new Map();
  for (const rec of snap.manifest.records) {
    posts.set(rec.path, untracked.has(rec.path) ? 'missing' : await fingerprint(safeLeaf(prepared, rec.path)));
    if (!untracked.has(rec.path) && posts.get(rec.path) === 'missing') throw unreadable('Git did not prepare the selected file; nothing was discarded.');
  }
  await keepIntent(snap);
  for (const rec of snap.manifest.records) {
    const destination = safeLeaf(repo, rec.path);
    const displaced = safeLeaf(snap.dir, 'displaced/' + rec.path);
    await fsp.mkdir(path.dirname(displaced), { recursive: true });
    let moved = false;
    try {
      const live = await fingerprint(destination);
      if (postHash(live) !== rec.preHash) throw unreadable('The file changed after its Undo copy was created; the newer working bytes were not overwritten.');
      if (!untracked.has(rec.path) && live !== 'missing') {
        const session = await replacementSession(context);
        if (!session) return { ok: false, errorCode: 'ATOMIC_REPLACE_UNAVAILABLE',
          error: 'Safe replacement of an existing file is unavailable on this system; nothing was overwritten.', ...recoveryInfo(snap) };
        context.mutationPossible = true;
        const replaced = await session.replace(safeLeaf(prepared, rec.path), destination, displaced);
        moved = !!(await lstatOrNull(displaced));
        if (!replaced.ok) throw unreadable('Atomic file replacement did not complete; the working file and recovery copy were retained.');
      } else {
        context.mutationPossible = true;
        try { await fsp.rename(destination, displaced); moved = true; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      // The atomic rename captures all bytes that existed at mutation time,
      // including saves after the initial durable copy. Never destroy this copy.
      const current = moved ? await fingerprint(displaced) : 'missing';
      if (postHash(current) !== rec.preHash) throw unreadable('The file changed after its Undo copy was created; the newer bytes are preserved.');
      // No flush of the displaced file here: it was just proven byte-identical to the Undo
      // copy, which was made durable before anything was touched. Flushing it again cost a
      // disk round trip per file inside the loop the person watches.
      safeLeaf(repo, rec.path);
      if (!untracked.has(rec.path) && live === 'missing') await installNoClobber(safeLeaf(prepared, rec.path), destination);
      context.posts.set(rec.path, posts.get(rec.path));
      if (await fingerprint(destination) !== posts.get(rec.path) ||
          moved && postHash(await fingerprint(displaced)) !== rec.preHash) throw unreadable();
    } catch (error) {
      if (moved) await restoreDisplaced(displaced, safeLeaf(repo, rec.path));
      return { ok: false, conflict: true, errorCode: 'DISCARD_CHANGED', recoveryRequired: true,
        error: error.code === 'UNDO_UNVERIFIED' ? error.message : 'The file changed or could not be replaced safely; recovery bytes are preserved.',
        ...recoveryInfo(snap) };
    }
  }
  return { ok: true };
}

async function restoreRecord(repo, dir, rec, expected, operation) {
  const dest = safeLeaf(repo, rec.path);
  const displaced = safeLeaf(dir, `displaced/${rec.path}`);
  const src = await lstatOrNull(displaced) ? displaced : rec.kind === 'missing' ? null : safeLeaf(dir, `files/${rec.path}`);
  // Validate the saved type BEFORE removal. A substituted link must never be followed
  // by copyFile/cp after newer working bytes have already been removed.
  if (src && rec.kind !== 'symlink') {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink() || (rec.kind === 'file' ? !st.isFile() : !st.isDirectory())) {
      throw new Error('Undo backup file was replaced');
    }
  }
  safeLeaf(repo, rec.path);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const before = await fingerprint(dest);
  if (expected !== undefined && before !== expected) throw unreadable();
  const sourceBefore = src ? await fingerprint(src) : 'missing';
  // Private recovery storage keeps an interrupted prepared copy out of Stage all.
  const temporary = path.join(dir, `.gitconnector-undo-${crypto.randomUUID()}.tmp`);
  let created = false;
  let moved = false;
  let adopted = false;
  const displacedCurrent = safeLeaf(dir, `undo-displaced/${crypto.randomUUID()}/${rec.path}`);
  try {
    if (rec.kind === 'missing' && !src) {
      // Absence is adopted by retaining the displaced leaf, never by recursive rm.
    } else if (rec.kind === 'symlink') {
      await fsp.symlink(rec.target, temporary);
      created = true;
    } else if (rec.kind === 'directory') {
      // Node has no portable atomic replace for a non-empty directory. Refuse rather
      // than remove existing work before the restored tree can be adopted.
      if (before !== 'missing') throw new Error('Cannot atomically replace an existing directory; the Undo backup is retained.');
      await fsp.mkdir(temporary);
      created = true;
      await fsp.cp(src, temporary, { recursive: true, errorOnExist: false, preserveTimestamps: true });
      await syncBackupTree(temporary);
    } else {
      await fsp.copyFile(src, temporary, fs.constants.COPYFILE_EXCL);
      created = true;
      if (rec.mode) await fsp.chmod(temporary, rec.mode).catch(() => {});
      if (rec.mtimeMs) {
        const when = new Date(rec.mtimeMs);
        await fsp.utimes(temporary, when, when).catch(() => {});
      }
      await syncBackupTree(temporary);
    }
    if (safeLeaf(repo, rec.path) !== dest || src &&
        (await fingerprint(src) !== sourceBefore || await fingerprint(temporary) !== sourceBefore)) {
      throw new Error('The working file changed while Undo was being prepared; the backup is retained.');
    }
    await fsp.mkdir(path.dirname(displacedCurrent), { recursive: true });
    if (created && before !== 'missing') {
      const session = await replacementSession(operation);
      if (!session) throw unreadable('Safe replacement of an existing file is unavailable on this system; nothing was overwritten.');
      const replaced = await session.replace(temporary, dest, displacedCurrent);
      moved = !!(await lstatOrNull(displacedCurrent));
      if (!replaced.ok) throw unreadable('Atomic file replacement did not complete; recovery bytes were retained.');
      created = false;
      adopted = true;
    } else if (!created) {
      try { await fsp.rename(dest, displacedCurrent); moved = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (moved && await fingerprint(displacedCurrent) !== before) throw unreadable();
    if (moved) await syncBackupTree(displacedCurrent);
    safeLeaf(repo, rec.path);
    if (created) {
      if (rec.kind === 'directory') {
        // Only legacy snapshots can contain a directory. GitConnector never
        // recursively deletes a destination to make this adoption succeed.
        await fsp.rename(temporary, dest);
        created = false;
      } else await installNoClobber(temporary, dest);
    } else if (!adopted && await fingerprint(dest) !== 'missing') throw unreadable();
    if (moved && await fingerprint(displacedCurrent) !== before) throw unreadable();
    await syncParents(repo, path.dirname(dest));
  } catch (error) {
    if (moved) await restoreDisplaced(displacedCurrent, safeLeaf(repo, rec.path));
    throw error;
  } finally {
    if (created && safeLeaf(repo, rec.path) === dest) {
      // Only the unique temporary created by this restore, never the working path.
      await fsp.rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function undo(repo, token, { force = false } = {}) {
  let snap;
  try { snap = await readSnapshot(repo, token); }
  catch (err) { return { ok: false, error: err && err.code === 'ENOENT' ? 'Undo has expired' : String(err.message || err) }; }
  if (snap.manifest.completedAt) return { ok: false, alreadyRestored: true,
    error: 'This Undo token was already used; its recovery copies remain available until retention expires.', ...recoveryInfo(snap) };
  const conflicts = [];
  const expected = new Map();
  try {
    if (!force) {
      for (const rec of snap.manifest.records) {
        const current = await fingerprint(safeLeaf(repo, rec.path));
        expected.set(rec.path, current);
        // Metadata-only tokens remain available for explicit forced recovery, but
        // cannot safely prove that same-size/same-mtime working bytes are unchanged.
        const legacy = snap.manifest.fingerprintVersion !== 2 && !String(rec.post || '').startsWith('v2:');
        if (legacy || (rec.postHash ? postHash(current) !== rec.postHash : current !== rec.post)) conflicts.push(rec.path);
      }
    }
  } catch (error) {
    return { ok: false, conflict: true, unreadable: true, errorCode: 'UNDO_UNVERIFIED', error: unreadable().message,
      undoToken: token, ...recoveryInfo(snap) };
  }
  if (conflicts.length) {
    return {
      ok: false,
      conflict: true,
      conflicts,
      error: 'These files changed after Discard, so Undo did not overwrite them.',
      undoToken: token, ...recoveryInfo(snap),
    };
  }
  try {
    await keepIntent(snap);
    const operation = {};
    try { for (const rec of snap.manifest.records) await restoreRecord(repo, snap.dir, rec, expected.get(rec.path), operation); }
    finally { await closeReplacement(operation); }
    // An old editor handle can still write to undo-displaced after replacement.
    // Spend the token durably, but keep all displaced versions for normal bounded
    // retention instead of unlinking the last copy before returning to the user.
    snap.manifest.completedAt = Date.now();
    snap.manifest.expiresAt = snap.manifest.completedAt + KEEP_MS;
    await writeManifest(snap.dir, snap.manifest);
    await clearIntent(snap);
    cleanup(repo).catch(() => {});
    return { ok: true, restored: snap.manifest.targets, recoveryExpiresAt: snap.manifest.expiresAt, ...recoveryInfo(snap) };
  } catch (err) {
    // Keep the snapshot after a partial failure so the operation remains recoverable.
    return { ok: false, error: String(err.message || err), undoToken: token, ...recoveryInfo(snap) };
  }
}

const cleanupJobs = new Map();
async function cleanup(repo) {
  const root = undoRoot(repo);
  // Discard starts retention in the background. Another Discard/Undo or an explicit
  // sweep must wait for that pass: observing its partially removed manifest is not
  // evidence that cleanup has finished. Queue a fresh pass so new snapshots count too.
  const key = process.platform === 'win32' ? root.toLowerCase() : root;
  const previous = cleanupJobs.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => cleanupRoot(root));
  cleanupJobs.set(key, current);
  try { await current; }
  finally { if (cleanupJobs.get(key) === current) cleanupJobs.delete(key); }
}

async function cleanupRoot(root) {
  let dirs;
  try { dirs = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  const snapshots = [];
  for (const entry of dirs) {
    if (!entry.isDirectory() || !TOKEN_RE.test(entry.name)) continue;
    let dir;
    try { dir = resolveRepoRelative(root, entry.name, { mustExist: true }); } catch { continue; }
    // A process interruption or rejected concurrent save may hold the only newer
    // bytes in displaced/. Never expire that unfinished recovery automatically.
    if (fs.existsSync(path.join(dir, INTENT_FILE))) continue;
    let createdAt = 0;
    try {
      const stored = readRepoFile(dir, 'manifest.json', { max: MAX_MANIFEST_BYTES });
      if (stored.tooBig) continue;
      const m = JSON.parse(stored.buffer.toString('utf8'));
      createdAt = Number(m.completedAt || m.createdAt) || 0;
      if (!Number.isSafeInteger(createdAt) || createdAt < 1) continue;
    } catch { continue; } // Unknown metadata is not proof that the only recovery bytes expired.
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
  // The replacement helper is a PowerShell process; starting it only at the first file put
  // its start-up on the critical path. It starts while the Undo copy is being made.
  const early = { session: process.platform === 'win32' ? require('./atomic-file-replace').createReplacementSession() : null };
  try { snap = await createSnapshot(repo, files); }
  catch (error) {
    await closeReplacement(early);
    if (error.code !== 'UNDO_MANIFEST_TOO_LARGE') throw error;
    return { ok: false, code: error.code, error: error.message };
  }
  if (!snap) { await closeReplacement(early); return { ok: true, discarded: [] }; }
  let result;
  const context = { snap, active: true, executing: false, mutationPossible: false, posts: new Map(), session: early.session };
  try { result = await discardContext.run(context, () => discardFn(repo, snap.manifest.targets)); }
  catch (err) { result = { ok: false, stderr: String(err.message || err) }; }
  finally { context.active = false; await closeReplacement(context); }
  if (!result || result.ok === false) {
    if (!context.mutationPossible) {
      // A pre-mutation refusal has no displaced newer bytes to protect forever.
      // Keep its ordinary Undo copy under the same bounded retention policy.
      await clearIntent(snap).catch(() => {});
      cleanup(repo).catch(() => {});
    }
    // Failure is not permission to overwrite a save made by an external editor. Keep the
    // durable snapshot for an explicit Undo instead of running an automatic force restore.
    return { ...(result || { ok: false }), rolledBack: false,
      undoToken: snap.manifest.token, undoExpiresAt: snap.manifest.expiresAt, ...recoveryInfo(snap) };
  }
  try {
    for (const rec of snap.manifest.records) {
      // Fixed-size fingerprints were reserved in the initial manifest: finalizing the
      // snapshot after Discard cannot push it beyond the Undo reader's byte limit.
      const expected = context.posts.get(rec.path);
      const current = await fingerprint(safeLeaf(repo, rec.path));
      if (expected !== undefined && current !== expected) throw unreadable();
      rec.postHash = postHash(expected === undefined ? current : expected);
    }
    await writeManifest(snap.dir, snap.manifest);
    await clearIntent(snap);
  } catch {
    return { ok: false, code: 'UNDO_FINALIZE_FAILED',
      error: 'Discard finished, but its recovery record could not be finalized. The saved copy is retained.',
      undoToken: snap.manifest.token, undoExpiresAt: snap.manifest.expiresAt, recoveryRequired: true, ...recoveryInfo(snap) };
  }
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
  executeDiscard,
  cleanup,
};
