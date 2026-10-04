'use strict';

/**
 * Watch the working tree of the active repository, so an edit made in Rider or Unity
 * shows up in Local Changes the moment it lands on disk - not at the next poll.
 *
 * The poll exists for the SHARED state (teammates' locks travel over the network and
 * have to be fetched), but the file list is local: waiting up to eight seconds to show
 * a save that happened on this machine is a delay with no reason behind it. One
 * ReadDirectoryChangesW handle per repository covers the whole tree on Windows.
 */

const fs = require('fs');

/**
 * Paths whose churn is nobody's news.
 *
 * Unity rewrites Library/ and Temp/ constantly, compilers fill obj/, and .git moves on
 * every operation this app itself performs - reacting to those would refresh the list in
 * a loop about nothing. Top-level segment match, so "Library2/" or a nested
 * "Assets/Library" (which IS content) are not swallowed by accident.
 */
const NOISE = new Set([
  '.git', '.claude-connector', 'Library', 'Temp', 'Logs', 'obj', 'bin',
  'UserSettings', 'MemoryCaptures', 'Recordings', 'node_modules',
]);

function ignored(rel) {
  if (!rel) return true;
  const norm = String(rel).replace(/\\/g, '/');
  const top = norm.split('/', 1)[0];
  if (NOISE.has(top)) return true;
  // Editor scratch: lock files and temp saves that appear and vanish between two frames.
  if (/\.(tmp|TMP)$|~$|\.swp$/.test(norm)) return true;
  return false;
}

/**
 * Start watching. Returns a disposer; never throws - a filesystem that cannot be
 * watched (a network share, an unplugged drive) just means the poll stays the only
 * source of refreshes, exactly as before this file existed.
 *
 * @param {string} repo      absolute path of the repository
 * @param {(repo: string, paths: string[]|null) => void} onChange  debounced; null invalidates all metadata
 */
function watchRepo(repo, onChange, { debounceMs = 400 } = {}) {
  let watcher = null;
  let timer = null;
  let closed = false;
  const changed = new Set();
  let overflow = false;
  try {
    watcher = fs.watch(repo, { recursive: true }, (_event, filename) => {
      if (closed || ignored(filename)) return;
      if(changed.size<4096)changed.add(String(filename).replace(/\\/g,'/'));
      else overflow=true;
      // One refresh per burst: a save in Unity is dozens of events (asset + meta +
      // import artifacts), and the list only needs to be told once.
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const paths=overflow?null:[...changed];changed.clear();overflow=false;
        if (!closed) onChange(repo,paths);
      }, debounceMs);
    });
    watcher.on('error', () => { /* drive gone, share dropped - the poll still runs */ });
  } catch {
    return () => {};
  }
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    changed.clear();
    try { watcher.close(); } catch { /* already closed */ }
  };
}

module.exports = { watchRepo, ignored };
