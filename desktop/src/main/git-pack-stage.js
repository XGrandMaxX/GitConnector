'use strict';

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const {Readable} = require('stream');

// Below this a handful of loose objects costs less than the three helper processes.
const MIN_FILES = 8;
// Git also holds a converted blob in memory while hashing it; keep one stream bounded.
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const STAT_CONCURRENCY = 16;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const nulInput = files => files.join('\0') + '\0';
const passthrough = result => !!(result && (result.aborted || result.timedOut));

function objectId(algorithm, data) {
  return crypto.createHash(algorithm).update('blob ' + data.length + '\0').update(data).digest('hex');
}

// Git's CRLF clean conversion turns every CRLF pair into LF and leaves lone CRs alone.
function withoutCrlf(data) {
  let at = data.indexOf('\r\n');
  if (at < 0) return null;
  const out = Buffer.allocUnsafe(data.length);
  let from = 0, length = 0;
  while (at >= 0) {
    length += data.copy(out, length, from, at);
    out[length++] = 0x0a;
    from = at + 2;
    at = data.indexOf('\r\n', from);
  }
  length += data.copy(out, length, from);
  return out.subarray(0, length);
}

async function mapLimit(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index], index);
    }
  }));
  return results;
}

/**
 * Write the blobs of a Stage selection as ONE pack before the ordinary `git add`.
 *
 * `git add` creates one loose file per new blob. On a busy Windows disk with real-time
 * scanning, and in an object store that already holds many loose files, each create can
 * cost tens to hundreds of milliseconds. Git first asks the clean conversion (hash-object
 * with filters, exactly as add does) which object each file becomes. Only bytes whose own
 * hash equals that object id are sent to fast-import, so the pack can never hold content
 * other than what Git computed. The final native add still re-reads the live index and
 * files and owns every index entry; it simply finds the objects already present. Files
 * changed meanwhile, filter drivers (LFS), encodings and anything unverifiable keep the
 * normal path. Nothing here edits configuration, refs or the index.
 */
function createPackStage({runGit} = {}) {
  return async function packStage(repo, files, opts = {}) {
    if (!Array.isArray(files) || files.length < MIN_FILES || opts.signal?.aborted) return null;
    const started = performance.now();
    const report = (phase, completed) => {
      try {opts.onBulkProgress?.({phase, completed, total: files.length, elapsedMs: Math.round(performance.now() - started)});} catch {}
    };
    // hash-object --stdin-paths is line based and unquotes a leading double quote.
    const named = files.filter(file => typeof file === 'string' && file && !/[\r\n]/.test(file) && !file.startsWith('"'));
    if (named.length < MIN_FILES) return null;
    const stats = await mapLimit(named, STAT_CONCURRENCY, async file => {
      try {
        const stat = await fsp.lstat(path.join(repo, file));
        return stat.isFile() && stat.size <= MAX_FILE_BYTES ? file : null;
      } catch {return null;}
    });
    let candidates = stats.filter(Boolean);
    if (candidates.length < MIN_FILES || opts.signal?.aborted) return null;
    const gitOpts = {signal: opts.signal, env: opts.env};
    // Filter drivers may have side effects (LFS stores objects) and must run exactly once,
    // in the final add. Unknown attribute output means this optimisation steps aside.
    const attributes = await runGit(repo, ['check-attr', '-z', '--stdin', 'filter'], {
      ...gitOpts, input: nulInput(candidates), maxBuffer: 16 * 1024 * 1024,
    });
    if (!attributes.ok) return passthrough(attributes) ? {failure: attributes} : null;
    const values = attributes.stdout.split('\0');
    if (values.length !== candidates.length * 3 + 1 || values[values.length - 1] !== '') return null;
    const unfiltered = [];
    for (let i = 0; i < candidates.length; i++) {
      if (values[i * 3] !== candidates[i] || values[i * 3 + 1] !== 'filter') return null;
      if (['unspecified', 'unset'].includes(values[i * 3 + 2])) unfiltered.push(candidates[i]);
    }
    candidates = unfiltered;
    if (candidates.length < MIN_FILES) return null;
    report('prepare', 0);
    const hashed = await runGit(repo, ['hash-object', '--stdin-paths'], {
      ...gitOpts, input: candidates.join('\n') + '\n', maxBuffer: 16 * 1024 * 1024,
    });
    if (!hashed.ok) return passthrough(hashed) ? {failure: hashed} : null;
    const ids = hashed.stdout ? hashed.stdout.split(/\r?\n/) : [];
    if (ids.length !== candidates.length || ids.some(id => !OID.test(id))) return null;
    const algorithm = ids[0].length === 64 ? 'sha256' : 'sha1';
    if (ids.some(id => id.length !== ids[0].length)) return null;
    // Re-staging (for example after Unstage) needs no new objects at all.
    const unique = [...new Set(ids)];
    const known = await runGit(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      ...gitOpts, input: unique.join('\n') + '\n', maxBuffer: 16 * 1024 * 1024,
    });
    if (!known.ok) return passthrough(known) ? {failure: known} : null;
    const lines = known.stdout ? known.stdout.split(/\r?\n/) : [];
    if (lines.length !== unique.length) return null;
    const present = new Set();
    for (let i = 0; i < lines.length; i++) {
      const [id, kind] = lines[i].split(' ');
      if (id !== unique[i]) return null;
      if (kind === 'blob') present.add(id);
      else if (kind !== 'missing') return null;
    }
    const missing = [];
    for (let i = 0; i < candidates.length; i++) if (!present.has(ids[i])) missing.push(i);
    report('prepare', candidates.length - missing.length);
    if (!missing.length) return {covered: candidates.length, packed: 0, bytes: 0, elapsedMs: Math.round(performance.now() - started)};

    const sent = new Set();
    let bytes = 0, verified = candidates.length - missing.length;
    const signal = opts.signal;
    async function* stream() {
      report('pack', verified);
      for (const index of missing) {
        if (signal?.aborted) break;
        const id = ids[index];
        if (sent.has(id)) {verified++; continue;}
        let data;
        try {data = await fsp.readFile(path.join(repo, candidates[index]));} catch {continue;}
        if (data.length > MAX_FILE_BYTES) continue;
        if (objectId(algorithm, data) !== id) {
          data = withoutCrlf(data);
          if (!data || objectId(algorithm, data) !== id) continue;
        }
        sent.add(id);
        bytes += data.length;
        verified++;
        yield 'blob\ndata ' + data.length + '\n';
        yield data;
        yield '\n';
        if (verified % 32 === 0) report('pack', verified);
      }
      // --done makes a truncated stream fail instead of publishing a partial import.
      yield 'done\n';
    }
    // unpackLimit=0 keeps even a small import as one pack instead of exploding it back
    // into loose files. depth=0 skips pointless deltas against an unrelated previous file;
    // later repacks may still deltify. Compression and fsync stay the repository's own.
    const imported = await runGit(repo, ['-c', 'fastimport.unpackLimit=0', 'fast-import', '--quiet', '--done', '--depth=0'], {
      ...gitOpts, inputStream: Readable.from(stream(), {highWaterMark: 4}), maxBuffer: 1024 * 1024,
    });
    if (!imported.ok) return passthrough(imported) ? {failure: imported} : null;
    let covered = candidates.length - missing.length;
    for (const index of missing) if (sent.has(ids[index])) covered++;
    return {covered, packed: sent.size, bytes, elapsedMs: Math.round(performance.now() - started)};
  };
}

module.exports = {createPackStage, withoutCrlf, MIN_FILES, MAX_FILE_BYTES};
