'use strict';

/**
 * RepoManager - the list of repositories the app knows about.
 * Can import the list straight from Fork's own config, and persists its own list
 * in the app's userData dir.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const gitSvc = require('./git-service');

function classifyHost(url) {
  const low = String(url || '').trim().toLowerCase();
  if (!low) return null;
  if (low.includes('github')) return 'github';
  if (low.includes('gitlab')) return 'gitlab';
  if (low.includes('bitbucket')) return 'bitbucket';
  return 'git';
}

/** Resolve .git for ordinary repositories, submodules and linked worktrees. */
function gitDirFor(repoPath) {
  try {
    if (!fs.statSync(repoPath).isDirectory()) return null;
    const dot = path.join(repoPath, '.git');
    const st = fs.statSync(dot);
    if (st.isDirectory()) return dot;
    if (!st.isFile()) return null;
    const m = /^gitdir:\s*(.+)$/im.exec(fs.readFileSync(dot, 'utf8'));
    return m ? path.resolve(repoPath, m[1].trim()) : null;
  } catch { return null; }
}

/** The shared config directory of a linked worktree, otherwise the git dir itself. */
function commonGitDir(gitDir) {
  try {
    const rel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    return rel ? path.resolve(gitDir, rel) : gitDir;
  } catch { return gitDir; }
}

/** Read origin.url from the tiny config file without spawning Git in Electron's main thread. */
function originHost(repoPath) {
  const gitDir = gitDirFor(repoPath);
  if (!gitDir) return null;
  try {
    const text = fs.readFileSync(path.join(commonGitDir(gitDir), 'config'), 'utf8');
    const section = /\[remote\s+"origin"\]([\s\S]*?)(?=\n\s*\[|$)/i.exec(text);
    const url = section && /^\s*url\s*=\s*(.*?)\s*$/im.exec(section[1]);
    return classifyHost(url && url[1]);
  } catch { return null; }
}

function quickRepoExists(repoPath) {
  const gitDir = gitDirFor(repoPath);
  if (!gitDir) return false;
  const common = commonGitDir(gitDir);
  return fs.existsSync(path.join(gitDir, 'HEAD')) || fs.existsSync(path.join(common, 'HEAD'));
}

/** Where Fork stores its settings on this OS (best effort). */
function forkSettingsPath() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'Fork', 'settings.json');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Fork', 'settings.json');
  }
  return path.join(os.homedir(), '.config', 'Fork', 'settings.json');
}

class RepoManager {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'repos.json');
    this.repos = this._load();
  }

  _load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(data.repos) ? data.repos : [];
    } catch {
      return [];
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ repos: this.repos }, null, 2));
  }

  list() {
    // This runs at startup and after every tab reorder. The old version synchronously
    // spawned TWO git.exe processes per repository (isRepo + config) on Electron's main
    // thread. Reading .git and its small config file answers the same display-only questions
    // without process creation or a frozen title bar.
    return this.repos.map((r) => ({
      ...r,
      exists: quickRepoExists(r.path),
      host: originHost(r.path),
    }));
  }

  /** Reorder the saved list to match `orderedPaths` (drag & drop of tabs). */
  reorder(orderedPaths) {
    const byPath = new Map(this.repos.map((r) => [r.path, r]));
    const next = [];
    for (const p of orderedPaths || []) {
      if (byPath.has(p)) { next.push(byPath.get(p)); byPath.delete(p); }
    }
    for (const r of byPath.values()) next.push(r); // keep any not listed at the end
    this.repos = next;
    this._save();
    return { ok: true };
  }

  add(repoPath, name) {
    const abs = path.resolve(repoPath);
    if (!gitSvc.isRepo(abs)) return { ok: false, error: 'Not a git repository' };
    if (!this.repos.some((r) => r.path === abs)) {
      this.repos.push({ name: name || path.basename(abs), path: abs, source: 'manual' });
      this._save();
    }
    return { ok: true };
  }

  remove(repoPath) {
    const before = this.repos.length;
    this.repos = this.repos.filter((r) => r.path !== repoPath);
    if (this.repos.length !== before) this._save();
    return { ok: true };
  }

  /** Read Fork's repository list without importing (for preview). */
  readForkRepos() {
    const p = forkSettingsPath();
    let json;
    try {
      json = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return { ok: false, error: `Fork settings not found at ${p}`, repos: [] };
    }
    const rm = json.RepositoryManager || {};
    const repos = (rm.Repositories || [])
      .filter((r) => r && r.Path)
      .map((r) => ({ name: r.Name || path.basename(r.Path), path: r.Path, lastAccess: r.LastAccessTime }));
    return { ok: true, path: p, repos };
  }

  /** Import Fork's repositories into our list (skips duplicates and missing dirs). */
  importFromFork() {
    const found = this.readForkRepos();
    if (!found.ok) return { ok: false, error: found.error, imported: 0 };
    let imported = 0;
    for (const r of found.repos) {
      const abs = path.resolve(r.path);
      if (this.repos.some((x) => x.path === abs)) continue;
      if (!gitSvc.isRepo(abs)) continue;
      this.repos.push({ name: r.name, path: abs, source: 'fork' });
      imported++;
    }
    if (imported) this._save();
    return { ok: true, imported, total: this.repos.length };
  }
}

module.exports = { RepoManager, forkSettingsPath };
