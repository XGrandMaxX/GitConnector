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

function load(root) {
  const data = readJson(deferredPath(root), { items: [] });
  if (!data.items) data.items = [];
  return data;
}

function save(root, data) {
  writeJson(deferredPath(root), data);
}

/** Add or refresh a deferred entry for a path. */
function add(root, entry) {
  const data = load(root);
  const existing = data.items.find((i) => i.path === entry.path && i.status !== 'done');
  if (existing) {
    existing.updatedAt = nowIso();
    existing.waitingOn = entry.waitingOn || existing.waitingOn;
    existing.count = (existing.count || 1) + 1;
    if (entry.note) existing.note = entry.note;
  } else {
    data.items.push({
      path: entry.path,
      waitingOn: entry.waitingOn || null,
      note: entry.note || '',
      status: 'waiting',
      count: 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
  }
  save(root, data);
}

function markResolved(root, paths) {
  const data = load(root);
  const set = new Set(paths);
  for (const item of data.items) {
    if (set.has(item.path) && item.status !== 'done') {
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
  return load(root).items.filter((i) => i.status !== 'done');
}

module.exports = { deferredPath, load, save, add, markResolved, markWaiting, remove, pending };
