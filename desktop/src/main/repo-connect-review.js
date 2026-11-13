'use strict';

const fs = require('fs').promises, nativeFs = require('fs');
const path = require('path'), os = require('os'), crypto = require('crypto');
const fail = code => { throw Object.assign(Error(code), { code }); };
const MAX_FILES = 20000, PREVIEW_BYTES = 65536;
function safeName(name) {
  return typeof name === 'string' && !/[\\\x00-\x1f\x7f:<>"|?*]/.test(name) &&
    name.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^\.git$/i.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part));
}
async function checkedPath(root, name, createParents = false) {
  if (!safeName(name)) fail('UNSAFE_PATH');
  const parts = name.split('/'); let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (createParents && i < parts.length - 1) { await fs.mkdir(current); stat = await fs.lstat(current); }
      else return path.join(root, ...parts);
    }
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) fail('UNSAFE_PATH');
  }
  return current;
}
async function snapshot(root, name, algorithm = 'sha1') {
  const file = await checkedPath(root, name);
  let handle;
  try {
    handle = await fs.open(file, nativeFs.constants.O_RDONLY | (nativeFs.constants.O_NOFOLLOW || 0));
  } catch (e) { if (e.code === 'ENOENT') return { missing: true }; throw e; }
  try {
    const before = await handle.stat(); if (!before.isFile()) fail('UNSAFE_PATH');
    const hash = crypto.createHash(algorithm).update('blob ' + before.size + '\0');
    const buffer = Buffer.alloc(Math.min(1024 * 1024, Math.max(4096, before.size))); let total = 0, read;
    while ((read = (await handle.read(buffer, 0, buffer.length, null)).bytesRead)) { hash.update(buffer.subarray(0, read)); total += read; }
    const after = await handle.stat();
    if (before.size !== total || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail('PLAN_STALE');
    return { hash: hash.digest('hex'), size: before.size, dev: before.dev, ino: before.ino };
  } finally { await handle.close(); }
}
function same(a, b) { return a.missing === b.missing && a.hash === b.hash && a.dev === b.dev && a.ino === b.ino; }
async function command(run, folder, args, signal, options) {
  const result = await run(folder, args, signal, options);
  if (!result.ok) fail(result.errorCode || 'FAILED');
  return String(result.stdout || '');
}
async function prepare({ folder, url, run, signal, progress }) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'gc-connect-review-'));
  const plan = { temporary, checkout: path.join(temporary, 'repository'), folder, url,
    token: crypto.randomBytes(24).toString('hex'), rows: [], committed: false };
  try {
    progress('compare');
    await command(run, temporary, ['clone', '--no-checkout', '--template=', '--', url, plan.checkout], signal);
    plan.branch = (await command(run, plan.checkout, ['symbolic-ref', '--short', 'HEAD'], signal)).trim();
    plan.commit = (await command(run, plan.checkout, ['rev-parse', 'HEAD'], signal)).trim();
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(plan.commit)) fail('REMOTE_BRANCH');
    const tree = await command(run, plan.checkout, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], signal, { maxBuffer: 8 * 1024 * 1024 });
    const entries = tree.split('\0').filter(Boolean);
    if (entries.length > MAX_FILES) fail('TOO_MANY_FILES');
    const seen = new Set();
    for (const entry of entries) {
      if (signal?.aborted) fail('CANCELLED');
      const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([\s\S]+)$/.exec(entry);
      if (!match || !safeName(match[3])) fail('UNSAFE_PATH');
      const name = match[3], key = process.platform === 'win32' ? name.toLowerCase() : name;
      if (seen.has(key)) fail('UNSAFE_PATH'); seen.add(key);
      const algorithm = match[2].length === 64 ? 'sha256' : 'sha1';
      const local = await snapshot(folder, name, algorithm);
      plan.rows.push({ index: plan.rows.length, name, oid: match[2], mode: match[1], algorithm, local,
        kind: local.missing ? 'add' : local.hash === match[2] ? 'same' : 'conflict' });
    }
    await command(run, plan.checkout, ['read-tree', 'HEAD'], signal);
    return plan;
  } catch (e) { await dispose(plan); throw e; }
}
function publicPlan(plan) {
  return { token: plan.token, branch: plan.branch, commit: plan.commit.slice(0, 12),
    files: plan.rows.map(({ index, name, kind }) => ({ index, name, kind })),
    conflicts: plan.rows.filter(row => row.kind === 'conflict').length,
    additions: plan.rows.filter(row => row.kind === 'add').length,
    unchanged: plan.rows.filter(row => row.kind === 'same').length };
}
async function filePreview(plan, index, run, signal) {
  if (!Number.isSafeInteger(index) || !plan.rows[index]) fail('INVALID_SELECTION');
  const row = plan.rows[index], file = await checkedPath(plan.folder, row.name);
  let local = '', localUnavailable = false;
  if (!row.local.missing) {
    const handle = await fs.open(file, nativeFs.constants.O_RDONLY | (nativeFs.constants.O_NOFOLLOW || 0));
    try {
      const stat = await handle.stat();
      if (stat.size > PREVIEW_BYTES) localUnavailable = true;
      else {
        const bytes = Buffer.alloc(PREVIEW_BYTES + 1), count = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
        localUnavailable = count > PREVIEW_BYTES || bytes.subarray(0, count).includes(0);
        if (!localUnavailable) local = bytes.subarray(0, count).toString('utf8');
      }
    } finally { await handle.close(); }
  }
  const remote = await run(plan.checkout, ['cat-file', 'blob', row.oid], signal, { maxBuffer: PREVIEW_BYTES, rawOutput: true });
  return { name: row.name, local, remote: remote.ok && !String(remote.stdout).includes('\0') ? String(remote.stdout) : '',
    localUnavailable, remoteUnavailable: !remote.ok || String(remote.stdout).includes('\0'), localMissing: row.local.missing === true };
}
async function apply(plan, payload, { run, signal, validate, initialize, progress }) {
  const conflicts = plan.rows.filter(row => row.kind === 'conflict');
  if (conflicts.length > 50 && payload.manualMany !== true) fail('MANY_CONFIRM');
  if (!Array.isArray(payload.choices) || payload.choices.length !== conflicts.length) fail('INVALID_SELECTION');
  const choices = new Map();
  for (const item of payload.choices) {
    if (!item || !Number.isSafeInteger(item.index) || plan.rows[item.index]?.kind !== 'conflict' ||
        !['local', 'remote'].includes(item.keep) || choices.has(item.index)) fail('INVALID_SELECTION');
    choices.set(item.index, item.keep);
  }
  const head = await command(run, plan.checkout, ['ls-remote', '--refs', '--', plan.url, 'refs/heads/' + plan.branch], signal);
  if (head.trim().split(/\s+/)[0] !== plan.commit) fail('REMOTE_CHANGED');
  const incoming = plan.rows.filter(row => row.kind === 'add' || choices.get(row.index) === 'remote');
  if (incoming.length) {
    progress('prepareFiles');
    const paths = incoming.map(row => row.name).join('\0') + '\0';
    const attributes = await command(run, plan.checkout, ['check-attr', '--cached', '-z', '--stdin', 'filter'], signal, { input: paths, maxBuffer: 8 * 1024 * 1024 });
    if (attributes.split('\0').some((part, i) => i % 3 === 2 && part === 'lfs')) {
      await command(run, plan.checkout, ['-c', 'core.hooksPath=.git/hooks', 'lfs', 'install', '--local'], signal);
    }
    await command(run, plan.checkout, ['checkout-index', '--stdin', '-z'], signal, { input: paths, smudge: true });
  }
  await validate();
  for (const row of plan.rows) {
    if (!same(row.local, await snapshot(plan.folder, row.name, row.algorithm))) fail('PLAN_STALE');
  }
  await validate();
  if (signal?.aborted) fail('CANCELLED');
  initialize();
  const metadata = path.join(plan.folder, '.git');
  await fs.mkdir(metadata); plan.committed = true;
  for (const name of await fs.readdir(path.join(plan.checkout, '.git'))) {
    await fs.cp(path.join(plan.checkout, '.git', name), path.join(metadata, name), { recursive: true, force: false, errorOnExist: true,
      filter: async source => { if ((await fs.lstat(source)).isSymbolicLink()) fail('UNSAFE_PATH'); return true; } });
  }
  const staging = path.join(metadata, 'gitconnector-import-' + crypto.randomBytes(8).toString('hex'));
  await fs.mkdir(staging);
  let replacement;
  try {
    if (conflicts.some(row => choices.get(row.index) === 'remote')) {
      replacement = await require('./atomic-file-replace').createReplacementSession();
      if (!replacement) fail('ATOMIC_REPLACE_UNAVAILABLE');
    }
    for (const row of incoming) {
      const target = await checkedPath(plan.folder, row.name, true);
      if (!same(row.local, await snapshot(plan.folder, row.name, row.algorithm))) fail('PLAN_STALE');
      const prepared = path.join(staging, row.index + '.incoming');
      await fs.copyFile(await checkedPath(plan.checkout, row.name), prepared);
      const handle = await fs.open(prepared, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
      if (row.local.missing) {
        // Create-only: a concurrent creator wins. Never replace its new file.
        await fs.link(prepared, target); await fs.unlink(prepared);
      } else {
        const backup = path.join(staging, row.index + '.local-backup');
        const result = await replacement.replace(prepared, target, backup);
        if (!result.ok) fail(result.errorCode || 'FAILED');
        plan.backupPath = staging;
        const displaced = await snapshot(staging, row.index + '.local-backup', row.algorithm);
        if (displaced.hash !== row.local.hash) fail('PLAN_STALE'); // concurrent bytes remain in the native backup
      }
      if (process.platform !== 'win32') await fs.chmod(target, row.mode === '100755' ? 0o755 : 0o644);
    }
  } finally { await replacement?.close(); }
  // Empty import staging is disposable; displaced local versions remain recoverable.
  if (!plan.backupPath) await fs.rmdir(staging).catch(() => {});
  return { ok: true, path: plan.folder, ...(plan.backupPath ? { backupPath: plan.backupPath } : {}) };
}
async function dispose(plan) {
  if (!plan?.temporary) return;
  const target = path.resolve(plan.temporary);
  if (path.dirname(target) !== path.resolve(os.tmpdir()) || !path.basename(target).startsWith('gc-connect-review-') ||
      (await fs.lstat(target)).isSymbolicLink()) fail('UNSAFE_PATH');
  await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
module.exports = { prepare, publicPlan, filePreview, apply, dispose, snapshot, safeName };
