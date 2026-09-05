'use strict';

const fs = require('fs');
const CHUNK_BYTES = 1024 * 1024;
const MAX_RECORD_BYTES = 8 * CHUNK_BYTES;
const MAX_PASS_BYTES = 8 * CHUNK_BYTES;

function readBytes(fd, length, position) {
  const buffer = Buffer.allocUnsafe(length);
  const count = fs.readSync(fd, buffer, 0, length, position);
  // Log rotation/truncation may happen after fstat(). Never parse the unused heap
  // tail as a prompt, a repository identity, or token usage.
  return buffer.subarray(0, count);
}

function appendLines(fd, record, end, accept) {
  let remaining = MAX_PASS_BYTES;
  while (record.size < end && remaining > 0) {
    const bytes = readBytes(fd, Math.min(CHUNK_BYTES, end - record.size, remaining), record.size);
    if (!bytes.length) break;
    record.size += bytes.length;
    remaining -= bytes.length;
    let start = 0;
    for (let newline = bytes.indexOf(10); newline >= 0; newline = bytes.indexOf(10, start)) {
      const part = bytes.subarray(start, newline);
      const carry = record.appendCarry;
      if (!record.skipAppendLine && (carry ? carry.length : 0) + part.length <= MAX_RECORD_BYTES) {
        const line = carry && carry.length ? Buffer.concat([carry, part]) : part;
        accept(line.toString('utf8'));
      }
      record.appendCarry = null;
      record.skipAppendLine = false;
      start = newline + 1;
    }
    const tail = bytes.subarray(start);
    if (record.skipAppendLine || !tail.length) continue;
    const carry = record.appendCarry;
    if ((carry ? carry.length : 0) + tail.length > MAX_RECORD_BYTES) {
      record.appendCarry = null;
      record.skipAppendLine = true;
    } else {
      record.appendCarry = carry && carry.length ? Buffer.concat([carry, tail]) : Buffer.from(tail);
    }
  }
}

/** Resume a reverse JSONL scan without ever retaining an oversized boundary record. */
function primeLines(fd, record, end, { chunkBytes = CHUNK_BYTES, deadline = Infinity, cutoff, accept }) {
  let remaining = MAX_PASS_BYTES;
  let carry = record.backCarry || null;
  let skipping = record.skipBackLine === true;
  let oldest = Infinity;
  const finish = (part) => {
    const oversized = skipping || (carry?.length || 0) + part.length > MAX_RECORD_BYTES;
    const line = oversized ? null : (carry?.length ? Buffer.concat([part, carry]) : part);
    if (record.backAtEof) {
      record.backAtEof = false;
      // A live logger can stop halfway through its final record. Preserve those exact bytes
      // for the forward reader; starting at the later suffix would silently lose the turn.
      if (oversized) record.skipAppendLine = true;
      else if (line.length) {
        const text = line.toString('utf8');
        let complete = false;
        try { JSON.parse(text); complete = true; } catch { /* wait for the rest */ }
        if (complete) {
          oldest = Math.min(oldest, accept(text));
          record.skipAppendLine = true; // do not recount when its newline arrives
        } else record.appendCarry = Buffer.from(line);
      }
    } else if (line?.length) oldest = Math.min(oldest, accept(line.toString('utf8')));
    carry = null;
    skipping = false;
  };
  while (end > 0 && remaining > 0 && Date.now() <= deadline) {
    const start = Math.max(0, end - Math.min(chunkBytes, remaining));
    const bytes = readBytes(fd, end - start, start);
    remaining -= end - start;
    // A concurrent truncate cannot turn bytes separated by a missing range into one record.
    if (bytes.length !== end - start) { carry = null; skipping = true; }
    let stop = bytes.length;
    for (let newline = bytes.lastIndexOf(10); newline >= 0; newline = bytes.lastIndexOf(10, stop - 1)) {
      finish(bytes.subarray(newline + 1, stop));
      stop = newline;
      if (!stop) break;
    }
    const prefix = bytes.subarray(0, stop);
    if (!start) finish(prefix);
    else if (!skipping) {
      if ((carry?.length || 0) + prefix.length > MAX_RECORD_BYTES) {
        carry = null;
        skipping = true;
      } else carry = carry?.length ? Buffer.concat([prefix, carry]) : Buffer.from(prefix);
    }
    end = start;
    if (oldest < cutoff) { end = 0; break; }
  }
  record.backCarry = end ? carry : null;
  record.skipBackLine = end && skipping;
  return end;
}

module.exports = { readBytes, appendLines, primeLines };
