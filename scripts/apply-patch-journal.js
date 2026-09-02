'use strict';

/**
 * Machine-local pre-image journal for Codex apply_patch calls.
 *
 * The patch engine is not atomic: an early file can be written before a later hunk fails,
 * and current runtimes need not emit PostToolUse for that failed call. PreToolUse therefore
 * records the target pre-images. PostToolUse, Stop, or the next SessionStart compares them
 * and claims only paths whose bytes actually changed.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dataDir } = require('./config');
const { nowIso, readJson, writeJson, workingBlobHashBatch, isOutsideRepo } = require('./util');

function journalDir(root) {
  return path.join(dataDir(root), 'apply-patch-journal');
}

function identity(input) {
  const command = input && input.tool_input && input.tool_input.command || '';
  const raw = JSON.stringify([input && input.session_id || null, input && input.turn_id || null,
    input && (input.tool_use_id || input.call_id) || null, command]);
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function journalPath(root, input) {
  return path.join(journalDir(root), identity(input) + '.json');
}

function record(root, input, rels) {
  const paths = [...new Set((rels || []).filter((rel) => typeof rel === 'string' && rel.length))];
  if (!paths.length) return true;
  const hashes = workingBlobHashBatch(root, paths);
  const before = Object.fromEntries(paths.map((rel) => [rel, hashes.get(rel) ?? null]));
  try {
    writeJson(journalPath(root, input), {
      version: 1,
      createdAt: nowIso(),
      sessionId: input && input.session_id || null,
      toolUseId: input && (input.tool_use_id || input.call_id) || null,
      rels: paths,
      before,
    });
    return true;
  } catch {
    return false;
  }
}

function valid(entry) {
  return !!entry && entry.version === 1 && Array.isArray(entry.rels) && entry.before &&
    entry.rels.length <= 64 && entry.rels.every((rel) => typeof rel === 'string' && rel &&
      !isOutsideRepo(rel) && !rel.includes('\\') && path.posix.normalize(rel) === rel &&
      Object.prototype.hasOwnProperty.call(entry.before, rel));
}

function load(root, input) {
  const entry = readJson(journalPath(root, input), null);
  return valid(entry) ? entry : null;
}

function list(root) {
  let names = [];
  try { names = fs.readdirSync(journalDir(root)); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    const file = path.join(journalDir(root), name);
    const entry = readJson(file, null);
    if (valid(entry)) out.push({ file, entry });
    else { try { fs.rmSync(file, { force: true }); } catch {} }
  }
  return out;
}

function changed(root, entry) {
  if (!valid(entry)) return [];
  const now = workingBlobHashBatch(root, entry.rels);
  return entry.rels.filter((rel) => (now.get(rel) ?? null) !== entry.before[rel]);
}

function removeFile(file) {
  try { fs.rmSync(file, { force: true }); } catch {}
}

function remove(root, input) {
  removeFile(journalPath(root, input));
}

module.exports = { journalDir, journalPath, record, load, list, changed, remove, removeFile };
