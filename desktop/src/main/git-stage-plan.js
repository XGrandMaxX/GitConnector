'use strict';

const fs = require('fs').promises;
const path = require('path');

const MAX_STAT_CONCURRENCY = 16;
const MAX_PATHS = 512;
const MAX_BYTES = 64 * 1024 * 1024;

function cancelled(signal) {
  if (signal?.aborted) throw Object.assign(new Error('Stage planning cancelled'), {
    name: 'AbortError', code: 'ABORT_ERR', aborted: true,
  });
}

// Metadata only. Never read file contents or follow a leaf symlink. Unknown/deleted
// paths remain selected: the final native Git operation owns their diagnosis.
function createStagePlan({ stat = file => fs.lstat(file), concurrency = MAX_STAT_CONCURRENCY,
  maxPaths = MAX_PATHS, maxBytes = MAX_BYTES } = {}) {
  const workers = Math.max(1, Math.min(MAX_STAT_CONCURRENCY, Math.floor(concurrency) || MAX_STAT_CONCURRENCY));
  const pathLimit = Math.max(1, Math.min(MAX_PATHS, Math.floor(maxPaths) || MAX_PATHS));
  const byteLimit = Math.max(1, Math.min(MAX_BYTES, Math.floor(maxBytes) || MAX_BYTES));
  return async function stagePlan(repo, files, { signal } = {}) {
    cancelled(signal);
    const root = path.resolve(repo), prefix = root.endsWith(path.sep) ? root : root + path.sep;
    const records = files.map((file, index) => ({ file, index, size: 0 }));
    let cursor = 0, totalBytes = 0, measuredFiles = 0, missingFiles = 0, unknownFiles = 0;
    const results = await Promise.allSettled(Array.from({ length: Math.min(workers, records.length) }, async () => {
      while (true) {
        cancelled(signal);
        const record = records[cursor++];
        if (!record) return;
        const file = record.file;
        // The caller normally supplies normalized paths. Keep malformed selections
        // for Git's rejection, without probing arbitrary paths outside the checkout.
        if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file) || path.win32.isAbsolute(file)) {
          unknownFiles++; continue;
        }
        const target = path.resolve(root, file);
        if (!target.startsWith(prefix)) { unknownFiles++; continue; }
        try {
          const info = await stat(target);
          cancelled(signal);
          if (info.isFile() && Number.isSafeInteger(info.size) && info.size >= 0) {
            record.size = info.size;
            totalBytes = Math.min(Number.MAX_SAFE_INTEGER, totalBytes + info.size);
            measuredFiles++;
          } else unknownFiles++;
        } catch (error) {
          cancelled(signal);
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') missingFiles++;
          else unknownFiles++;
        }
      }
    }));
    // In-flight filesystem requests are drained even on cancellation. No background
    // stat work or Promise rejection outlives the operation/updater gate.
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    cancelled(signal);
    records.sort((a, b) => b.size - a.size || a.index - b.index);
    const groups = [];
    let group = [], bytes = 0;
    for (const record of records) {
      if (group.length && (group.length >= pathLimit || bytes + record.size > byteLimit)) {
        groups.push(group); group = []; bytes = 0;
      }
      group.push(record.file); bytes += record.size;
      if (record.size > byteLimit) { groups.push(group); group = []; bytes = 0; }
    }
    if (group.length) groups.push(group);
    return { groups, totalBytes, measuredFiles, missingFiles, unknownFiles };
  };
}

module.exports = { createStagePlan, MAX_STAT_CONCURRENCY, MAX_PATHS, MAX_BYTES };
