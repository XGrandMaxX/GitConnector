'use strict';

const fs = require('fs').promises;
const path = require('path');
const { normalizeRepoRelative } = require('./ipc-security');
const MAX_PATHS = 50000, MAX_METADATA = 16 * 1024 * 1024;
const POINTER_LIMIT = 1024, POINTER_BATCH_BYTES = 1024 * 1024;
const unknown = count => ({ bytes: null, known: 0, missing: count, complete: false });
const summary = (bytes, known, total) => ({ bytes: known === total ? bytes : null, known, missing: total - known, complete: known === total });
const comparePath = value => process.platform === 'win32' ? value.toLowerCase() : value;

function assertRunning(signal) {
  if (signal?.aborted) throw Object.assign(Error('Size measurement cancelled'), { name: 'AbortError', code: 'ABORT_ERR' });
}
function safeRelative(value) {
  try { normalizeRepoRelative(value); return true; } catch { return false; }
}
function pointerSize(body) {
  const text = body.toString('utf8').replace(/\r\n/g, '\n').trim();
  const ext = '(?:ext-[0-9]-\\w[^ \\n]* sha256:[a-f0-9]{64}\\n|\\n)*';
  const match = new RegExp('^' + ext + 'version (?:https://git-lfs\\.github\\.com/spec/v1|https://hawser\\.github\\.com/spec/v1|http://git-media\\.io/v/2)\\n' + ext + 'oid sha256:[a-f0-9]{64}\\n' + ext + 'size ([+-]?[0-9]+)\\n*$').exec(text);
  if (!match) return undefined;
  const bytes = Number(match[1]);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

// Index bytes come from immutable blob metadata. Only possible LFS pointer bodies
// (<=1 KiB) are read, in bounded batches. Working files are never opened or hashed.
function createChangeSizes({ runGit, stat = value => fs.lstat(value), realpath = value => fs.realpath(value) } = {}) {
  if (typeof runGit !== 'function') throw Error('Size measurement requires a Git reader');
  async function git(repo, args, options = {}) {
    assertRunning(options.signal);
    const result = await runGit(repo, args, { readOnly: true, rawOutput: true, maxBuffer: MAX_METADATA, ...options,
      env: { ...options.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' } });
    if (!result?.ok || result.aborted || result.timedOut || result.tooLarge) throw Error('Size metadata unavailable');
    const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '', 'utf8');
    if (bytes.length > (options.maxBuffer || MAX_METADATA)) throw Error('Size metadata exceeds limit');
    return bytes;
  }
  async function staged(repo, files, signal) {
    if (!files.length) return summary(0, 0, 0);
    const selected = new Set(files), entries = new Map();
    const listing = (await git(repo, ['ls-files', '--stage', '-z'], { signal })).toString('utf8');
    if (listing && !listing.endsWith('\0')) throw Error('Incomplete index metadata');
    for (const row of listing.split('\0').filter(Boolean)) {
      const tab = row.indexOf('\t'), match = /^(100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])$/.exec(row.slice(0, tab));
      if (tab < 0 || !match) throw Error('Invalid index metadata');
      const file = row.slice(tab + 1);
      if (selected.has(file)) entries.set(file, match[3] === '0' && match[1] !== '160000' ? { mode: match[1], oid: match[2] } : null);
    }
    const ids = [...new Set([...entries.values()].filter(Boolean).map(entry => entry.oid))];
    const sizes = new Map();
    if (ids.length) {
      const metadata = (await git(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { signal, input: ids.join('\n') + '\n' })).toString('ascii').trimEnd().split('\n');
      if (metadata.length !== ids.length) throw Error('Incomplete blob metadata');
      for (let i = 0; i < ids.length; i++) {
        const match = /^([a-f0-9]{40}|[a-f0-9]{64}) blob ([0-9]+)$/.exec(metadata[i]);
        const bytes = match ? Number(match[2]) : NaN;
        if (!match || match[1] !== ids[i] || !Number.isSafeInteger(bytes) || bytes < 0) throw Error('Invalid blob metadata');
        sizes.set(ids[i], bytes);
      }
    }
    const candidates = ids.filter(id => sizes.get(id) <= POINTER_LIMIT), pointers = new Map();
    for (let offset = 0; offset < candidates.length;) {
      const batch = []; let expected = 0;
      while (offset < candidates.length && expected + sizes.get(candidates[offset]) + 128 <= POINTER_BATCH_BYTES) {
        const id = candidates[offset++]; batch.push(id); expected += sizes.get(id) + 128;
      }
      const contents = await git(repo, ['cat-file', '--batch'], { signal, input: batch.join('\n') + '\n', maxBuffer: POINTER_BATCH_BYTES });
      let cursor = 0;
      for (const id of batch) {
        const end = contents.indexOf(10, cursor), header = end < 0 ? null : /^([a-f0-9]{40}|[a-f0-9]{64}) blob ([0-9]+)$/.exec(contents.subarray(cursor, end).toString('ascii'));
        const size = sizes.get(id), start = end + 1, stop = start + size;
        if (!header || header[1] !== id || Number(header[2]) !== size || stop >= contents.length || contents[stop] !== 10) throw Error('Incomplete small-blob metadata');
        const logical = pointerSize(contents.subarray(start, stop));
        if (logical !== undefined) pointers.set(id, logical);
        cursor = stop + 1;
      }
      if (cursor !== contents.length) throw Error('Unexpected small-blob metadata');
    }
    const pointerPaths = files.filter(file => entries.get(file)?.mode !== '120000' && pointers.has(entries.get(file)?.oid));
    const lfsPaths = new Set();
    if (pointerPaths.length) {
      const fields = (await git(repo, ['check-attr', '--cached', '-z', '--stdin', 'filter'], { signal, input: pointerPaths.join('\0') + '\0' })).toString('utf8').split('\0');
      if (fields.length !== pointerPaths.length * 3 + 1 || fields.at(-1) !== '') throw Error('Incomplete pointer attributes');
      for (let i = 0; i < pointerPaths.length; i++) {
        if (fields[i * 3] !== pointerPaths[i] || fields[i * 3 + 1] !== 'filter') throw Error('Invalid pointer attributes');
        if (fields[i * 3 + 2] === 'lfs') lfsPaths.add(pointerPaths[i]);
      }
    }
    let bytes = 0, known = 0;
    for (const file of files) {
      const entry = entries.get(file); if (!entry) continue;
      const size = lfsPaths.has(file) ? pointers.get(entry.oid) : sizes.get(entry.oid);
      if (!Number.isSafeInteger(size) || size < 0) continue;
      if (!Number.isSafeInteger(bytes + size)) throw Error('Size total exceeds limit');
      bytes += size; known++;
    }
    return summary(bytes, known, files.length);
  }
  async function unstaged(repo, files, signal) {
    if (!files.length) return summary(0, 0, 0);
    const root = await realpath(repo), boundary = comparePath(root.endsWith(path.sep) ? root : root + path.sep);
    const parents = new Map(); let cursor = 0, bytes = 0, known = 0;
    await Promise.allSettled(Array.from({ length: Math.min(16, files.length) }, async () => {
      while (true) {
        assertRunning(signal);
        const file = files[cursor++]; if (file === undefined) return;
        if (!safeRelative(file)) continue;
        const lexical = path.resolve(root, file);
        if (!comparePath(lexical).startsWith(boundary)) continue;
        try {
          const directory = path.dirname(lexical);
          if (!parents.has(directory)) parents.set(directory, realpath(directory));
          const parent = await parents.get(directory);
          if (comparePath(parent) !== comparePath(root) && !comparePath(parent + path.sep).startsWith(boundary)) continue;
          const info = await stat(path.join(parent, path.basename(lexical)));
          assertRunning(signal);
          if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) continue;
          if (!Number.isSafeInteger(bytes + info.size)) throw Error('Size total exceeds limit');
          bytes += info.size; known++;
        } catch (error) {
          assertRunning(signal);
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') known++;
        }
      }
    }));
    assertRunning(signal);
    return summary(bytes, known, files.length);
  }
  return {
    async measure(repo, { staged: stagedFiles = [], unstaged: workingFiles = [], signal } = {}) {
      const selected = value => Array.isArray(value) ? [...new Set(value)] : null;
      const a = selected(stagedFiles), b = selected(workingFiles);
      const valid = files => files && files.length <= MAX_PATHS && files.every(safeRelative);
      const result = await Promise.allSettled([
        valid(a) ? staged(repo, a, signal) : Promise.resolve(unknown(a?.length || 1)),
        valid(b) ? unstaged(repo, b, signal) : Promise.resolve(unknown(b?.length || 1)),
      ]);
      return {
        staged: result[0].status === 'fulfilled' ? result[0].value : unknown(a?.length || 0),
        unstaged: result[1].status === 'fulfilled' ? result[1].value : unknown(b?.length || 0),
        ...(signal?.aborted ? { aborted: true } : {}),
      };
    },
  };
}

module.exports = { createChangeSizes, pointerSize, MAX_PATHS, MAX_METADATA, POINTER_LIMIT };
