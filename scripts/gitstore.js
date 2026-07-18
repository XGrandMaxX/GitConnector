'use strict';

/**
 * GitStore - a tiny key/value store persisted on a dedicated git branch
 * (default: "claude-connector"), synchronised across machines via a shared remote.
 *
 * Design goals:
 *  - Never touches the user's working tree or index (uses git plumbing + a temp index).
 *  - Works no matter which feature branch the user currently has checked out.
 *  - Concurrency-safe: local writes use compare-and-swap on the ref; pushes retry
 *    with a union merge so two machines never clobber each other's locks.
 *
 * The store holds one file per record, e.g.:
 *    locks/<sha1(path)>.json     -> a lock record (JSON)
 *    rules/RULES.md              -> shared project rules
 * One-file-per-record means two machines editing *different* files never conflict.
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { runGit, gitOut } = require('./util');

const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'claude-connector',
  GIT_AUTHOR_EMAIL: 'connector@claude.invalid',
  GIT_COMMITTER_NAME: 'claude-connector',
  GIT_COMMITTER_EMAIL: 'connector@claude.invalid',
};

class GitStore {
  constructor(root, cfg) {
    this.root = root;
    this.remote = cfg.remote;
    this.branch = cfg.syncBranch;
    this.integrationBranch = cfg.integrationBranch;
    // Local ref lives OUTSIDE refs/heads so it is NOT shown as a branch in git
    // clients (Fork, GitHub Desktop). The registry is a single rolling orphan
    // commit - no growing history to clutter the graph.
    this.localRef = `refs/claude-connector/registry`;
    // The legacy location we migrate away from (and delete to declutter).
    this.legacyLocalRef = `refs/heads/${this.branch}`;
    // On the remote we still must use refs/heads/* (GitHub only accepts heads/tags).
    this.remotePushRef = `refs/heads/${this.branch}`;
    this.remoteRef = `refs/remotes/${this.remote}/${this.branch}`;
    // Default bound for any network git call (used by hooks so nothing hangs).
    this.netTimeoutMs = cfg.hookNetTimeoutMs || 0;
  }

  // ---- ref helpers -------------------------------------------------------

  _rev(ref) {
    return gitOut(['rev-parse', '--verify', '--quiet', ref], { cwd: this.root });
  }
  localTip() {
    return this._rev(this.localRef);
  }
  remoteTip() {
    return this._rev(this.remoteRef);
  }
  hasRemote() {
    return runGit(['remote', 'get-url', this.remote], { cwd: this.root }).ok;
  }

  // ---- network -----------------------------------------------------------

  /**
   * Fetch the sync branch + integration branch. Best-effort, tolerant of a branch
   * not existing yet on the remote (each refspec is fetched independently so a
   * missing sync branch doesn't stop the integration branch from refreshing).
   * Returns true if at least one refspec fetched.
   */
  fetch(timeoutMs) {
    if (!this.hasRemote()) return false;
    const t = timeoutMs != null ? timeoutMs : this.netTimeoutMs;
    let any = false;
    const one = (refspec) => {
      const r = runGit(['fetch', '--quiet', this.remote, refspec], { cwd: this.root, timeoutMs: t });
      if (r.ok) any = true;
      return r.ok;
    };
    one(`+${this.branch}:${this.remoteRef}`);
    if (this.integrationBranch) {
      one(`+${this.integrationBranch}:refs/remotes/${this.remote}/${this.integrationBranch}`);
    }
    return any;
  }

  /**
   * Push the single rolling registry commit to the remote heads branch.
   * Because the registry is a rewritten orphan commit (not fast-forwardable), we
   * push with --force-with-lease against the remote sha we last saw - that keeps
   * the same race safety as a fast-forward: if someone pushed in between, the lease
   * fails, we fetch + union + retry, so no one's locks are lost.
   */
  push(timeoutMs, attempts = 5) {
    if (!this.hasRemote()) return { ok: false, reason: 'no-remote' };
    const t = timeoutMs != null ? timeoutMs : this.netTimeoutMs;
    for (let i = 0; i < attempts; i++) {
      const tip = this.localTip();
      if (!tip) return { ok: true, reason: 'nothing-to-push' };
      const remoteExpected = this.remoteTip();
      const args = ['push', '--quiet'];
      if (remoteExpected) args.push(`--force-with-lease=${this.remotePushRef}:${remoteExpected}`);
      args.push(this.remote, `${this.localRef}:${this.remotePushRef}`);
      const r = runGit(args, { cwd: this.root, timeoutMs: t });
      if (r.ok) return { ok: true };
      if (r.timedOut) return { ok: false, reason: 'timeout' };
      // Lease failed or rejected: pull the other side in, union, and retry.
      this.fetch(t);
      const merged = this.reconcile();
      if (!merged.changed && i > 0) {
        return { ok: false, reason: 'rejected', detail: r.stderr };
      }
    }
    return { ok: false, reason: 'exhausted-retries' };
  }

  // ---- reconciliation ----------------------------------------------------

  _treeOf(commit) {
    return gitOut(['rev-parse', `${commit}^{tree}`], { cwd: this.root });
  }

  /**
   * Bring the local registry into agreement with the remote by comparing TREES
   * (the orphan commits have no shared ancestry, so we reason about content only).
   * Produces a new orphan commit with the union of both sides when they differ.
   * Returns { changed: bool }.
   */
  reconcile() {
    const local = this.localTip();
    const remote = this.remoteTip();
    if (!remote) return { changed: false };
    if (!local) {
      runGit(['update-ref', this.localRef, remote], { cwd: this.root });
      return { changed: true };
    }
    const localTree = this._treeOf(local);
    const remoteTree = this._treeOf(remote);
    if (localTree === remoteTree) return { changed: false };
    const unionTree = this._unionTrees(local, remote);
    if (unionTree === localTree) return { changed: false }; // remote adds nothing new
    const commit = this._commitTree(unionTree, [], 'connector: registry');
    runGit(['update-ref', this.localRef, commit, local], { cwd: this.root });
    return { changed: true };
  }

  /** List "<mode> <type> <sha>\t<path>" tree entries recursively for a commit. */
  _lsTree(commit) {
    const out = gitOut(['ls-tree', '-r', '-z', commit], { cwd: this.root });
    if (!out) return new Map();
    const map = new Map();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const meta = rec.slice(0, tab).split(' ');
      const p = rec.slice(tab + 1);
      map.set(p, { mode: meta[0], type: meta[1], sha: meta[2] });
    }
    return map;
  }

  _commitTime(commit) {
    const t = gitOut(['show', '-s', '--format=%ct', commit], { cwd: this.root });
    return t ? parseInt(t, 10) : 0;
  }

  /**
   * Merge two commits' trees into one, entry by entry.
   *  - path in only one side  -> take it
   *  - same blob on both      -> take it
   *  - different blob (conflict):
   *      * lock records -> keep the one with the newer `updatedAt`
   *      * anything else -> keep the side from the newer commit (last-writer-wins)
   * Returns a tree sha.
   */
  _unionTrees(a, b) {
    const ta = this._lsTree(a);
    const tb = this._lsTree(b);
    const aNewer = this._commitTime(a) >= this._commitTime(b);
    const entries = new Map();
    const allPaths = new Set([...ta.keys(), ...tb.keys()]);
    for (const p of allPaths) {
      const ea = ta.get(p);
      const eb = tb.get(p);
      if (ea && !eb) entries.set(p, ea);
      else if (eb && !ea) entries.set(p, eb);
      else if (ea.sha === eb.sha) entries.set(p, ea);
      else entries.set(p, this._resolveConflict(p, ea, eb, aNewer));
    }
    return this._buildTree(entries);
  }

  _resolveConflict(p, ea, eb, aNewer) {
    if (p.startsWith('locks/') && p.endsWith('.json')) {
      const ra = this._readBlobJson(ea.sha);
      const rb = this._readBlobJson(eb.sha);
      const ua = ra && ra.updatedAt ? Date.parse(ra.updatedAt) : 0;
      const ub = rb && rb.updatedAt ? Date.parse(rb.updatedAt) : 0;
      return ub > ua ? eb : ea;
    }
    return aNewer ? ea : eb;
  }

  _readBlobJson(sha) {
    const raw = gitOut(['cat-file', '-p', sha], { cwd: this.root });
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /** Build a tree object from a Map<path, {mode, sha}> using a temp index. */
  _buildTree(entries) {
    const idx = this._tempIndexPath();
    const env = { GIT_INDEX_FILE: idx };
    try {
      runGit(['read-tree', '--empty'], { cwd: this.root, env });
      for (const [p, e] of entries) {
        runGit(
          ['update-index', '--add', '--cacheinfo', `${e.mode || '100644'},${e.sha},${p}`],
          { cwd: this.root, env, mustSucceed: true }
        );
      }
      return gitOut(['write-tree'], { cwd: this.root, env });
    } finally {
      try { fs.unlinkSync(idx); } catch { /* ignore */ }
    }
  }

  _tempIndexPath() {
    GitStore._idxCounter = (GitStore._idxCounter || 0) + 1;
    return path.join(os.tmpdir(), `cc-index-${process.pid}-${GitStore._idxCounter}`);
  }

  _commitTree(tree, parents, message) {
    const args = ['commit-tree', tree];
    for (const p of parents.filter(Boolean)) args.push('-p', p);
    args.push('-m', message);
    return gitOut(args, { cwd: this.root, env: COMMIT_IDENTITY });
  }

  // ---- reads -------------------------------------------------------------

  /** Read a file from the store tip. Returns string content or null. */
  read(storePath) {
    const tip = this.localTip();
    if (!tip) return null;
    return gitOut(['cat-file', '-p', `${tip}:${storePath}`], { cwd: this.root });
  }

  /** List store paths under a prefix (e.g. "locks/"). */
  listPrefix(prefix) {
    const tip = this.localTip();
    if (!tip) return [];
    const out = gitOut(['ls-tree', '-r', '--name-only', '-z', tip], { cwd: this.root });
    if (!out) return [];
    return out.split('\0').filter((p) => p && p.startsWith(prefix));
  }

  // ---- writes ------------------------------------------------------------

  /**
   * Apply a batch of changes to the store as one commit, updating the local ref
   * with compare-and-swap so concurrent writers on the same machine can't lose data.
   * changes: Array<{ path, content } | { path, remove:true }>
   * Returns the new commit sha.
   */
  write(changes, message) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const tip = this.localTip(); // may be null on first ever write
      const idx = this._tempIndexPath();
      const env = { GIT_INDEX_FILE: idx };
      try {
        if (tip) runGit(['read-tree', tip], { cwd: this.root, env, mustSucceed: true });
        else runGit(['read-tree', '--empty'], { cwd: this.root, env, mustSucceed: true });

        for (const ch of changes) {
          if (ch.remove) {
            runGit(['update-index', '--force-remove', ch.path], { cwd: this.root, env });
          } else {
            const blob = gitOut(['hash-object', '-w', '--stdin'], {
              cwd: this.root,
              input: ch.content,
            });
            runGit(
              ['update-index', '--add', '--cacheinfo', `100644,${blob},${ch.path}`],
              { cwd: this.root, env, mustSucceed: true }
            );
          }
        }

        const tree = gitOut(['write-tree'], { cwd: this.root, env });
        // Orphan commit: no parent -> the registry never accumulates history.
        const commit = this._commitTree(tree, [], message);

        // Compare-and-swap: only move the ref if it still points at `tip`
        // (empty oldvalue = "must not exist yet" for the first-ever write).
        const casArgs = ['update-ref', this.localRef, commit, tip || ''];
        const cas = runGit(casArgs, { cwd: this.root });
        if (cas.ok) return commit;
        // Someone else moved the ref; retry on the new tip.
      } finally {
        try { fs.unlinkSync(idx); } catch { /* ignore */ }
      }
    }
    throw new Error('GitStore.write: could not update ref after retries');
  }

  // ---- lifecycle ---------------------------------------------------------

  /** Ensure the local registry ref exists (seed from remote or an empty root commit). */
  ensureBranch() {
    this._migrateLegacyBranch();
    if (!this.localTip()) {
      this.fetch();
      if (this.remoteTip()) {
        runGit(['update-ref', this.localRef, this.remoteTip()], { cwd: this.root });
      } else {
        const emptyTree = gitOut(['hash-object', '-t', 'tree', '--stdin', '-w'], {
          cwd: this.root,
          input: '',
        });
        const commit = this._commitTree(emptyTree, [], 'connector: registry');
        runGit(['update-ref', this.localRef, commit], { cwd: this.root });
      }
    }
    this._collapseToOrphan();
  }

  /** If the current tip carries history, rewrite it to a single parent-less orphan. */
  _collapseToOrphan() {
    const tip = this.localTip();
    if (!tip) return;
    const line = gitOut(['rev-list', '--parents', '-n', '1', tip], { cwd: this.root });
    if (line && line.split(' ').length > 1) {
      const orphan = this._commitTree(this._treeOf(tip), [], 'connector: registry');
      runGit(['update-ref', this.localRef, orphan, tip], { cwd: this.root });
    }
  }

  /**
   * Older versions stored the registry at refs/heads/<branch>, which shows up as a
   * local branch in Fork/GitHub Desktop. Adopt its content into the hidden ref and
   * DELETE the local branch so it stops cluttering the UI. Best-effort.
   */
  _migrateLegacyBranch() {
    const legacy = this._rev(this.legacyLocalRef);
    if (!legacy) return;
    if (!this.localTip()) runGit(['update-ref', this.localRef, legacy], { cwd: this.root });
    // Don't delete a branch that is currently checked out.
    const head = gitOut(['symbolic-ref', '--quiet', 'HEAD'], { cwd: this.root });
    if (head !== this.legacyLocalRef) {
      runGit(['update-ref', '-d', this.legacyLocalRef, legacy], { cwd: this.root });
    }
  }
}

module.exports = { GitStore };
