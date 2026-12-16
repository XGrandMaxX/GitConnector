'use strict';

/**
 * Machine-local "deferred" queue: files Claude wanted to edit but couldn't,
 * because they were locked by someone else and policy = "defer".
 * Stored (and .gitignored) at <repo>/.claude-connector/deferred.json.
 * This is per-machine backlog, not shared.
 */

const path = require('path');
const { readJson, writeJson, nowIso } = require('./util');
const { dataDir } = require('./config');

function deferredPath(root) {
  return path.join(dataDir(root), 'deferred.json');
}

// A timed-out wait stays visible for the rest of the day (todo --retry, same-session
// budget); after that it is history, not work, and is dropped from the local queue.
const SKIPPED_KEEP_MS = 24 * 60 * 60 * 1000;

function load(root) {
  const data = readJson(deferredPath(root), { items: [] });
  if (!data.items) data.items = [];
  data.items = data.items.filter(item => !(item.waitTimeoutMs && ['waiting', 'skipped'].includes(item.status) &&
    Date.now() >= Date.parse(item.createdAt || 0) + item.waitTimeoutMs + SKIPPED_KEEP_MS));
  for (const item of data.items) {
    if (item.waitTimeoutMs && item.status === 'waiting' &&
        Date.now() >= Date.parse(item.createdAt || 0) + item.waitTimeoutMs) {
      item.status = 'skipped'; item.skipReason = 'wait-timeout';
    }
  }
  return data;
}

function save(root, data) {
  writeJson(deferredPath(root), data);
}

/** Add or refresh a deferred entry for a path. */
function add(root, entry) {
  const data = load(root);
  // A skipped task must not reserve the file forever. Only a different host
  // session starts a new budget; repeated attempts in the same session do not.
  data.items = data.items.filter(i => !(i.path === entry.path && i.status === 'skipped' &&
    entry.sessionId && i.sessionId && entry.sessionId !== i.sessionId));
  const existing = data.items.find((i) => i.path === entry.path && i.status !== 'done');
  if (existing) {
    existing.updatedAt = nowIso();
    existing.waitingOn = entry.waitingOn || existing.waitingOn;
    existing.count = (existing.count || 1) + 1;
    if (entry.note) existing.note = entry.note;
    if (entry.waitTimeoutMs) existing.waitTimeoutMs = entry.waitTimeoutMs;
    if (entry.sessionId) existing.sessionId = entry.sessionId;
  } else {
    data.items.push({
      path: entry.path,
      waitingOn: entry.waitingOn || null,
      note: entry.note || '',
      status: 'waiting',
      ...(entry.sessionId ? {sessionId:entry.sessionId} : {}),
      ...(entry.waitTimeoutMs ? {waitTimeoutMs:entry.waitTimeoutMs} : {}),
      count: 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
  }
  save(root, data);
  return data.items.find(i => i.path === entry.path && i.status !== 'done');
}

function markResolved(root, paths) {
  const data = load(root);
  const set = new Set(paths);
  for (const item of data.items) {
    if (set.has(item.path) && !['done','skipped'].includes(item.status)) {
      item.status = 'ready';
      item.updatedAt = nowIso();
    }
  }
  save(root, data);
}

/** Demote items back to 'waiting' (e.g. a file that became free got re-locked). */
function markWaiting(root, paths) {
  const data = load(root);
  const set = new Set(paths);
  for (const item of data.items) {
    if (set.has(item.path) && item.status === 'ready') {
      item.status = 'waiting';
      item.updatedAt = nowIso();
    }
  }
  save(root, data);
}

function remove(root, paths) {
  const data = load(root);
  const set = new Set(paths);
  data.items = data.items.filter((i) => !set.has(i.path));
  save(root, data);
}

function pending(root) {
  return load(root).items.filter((i) => !['done','skipped'].includes(i.status));
}

module.exports = { deferredPath, load, save, add, markResolved, markWaiting, remove, pending };
