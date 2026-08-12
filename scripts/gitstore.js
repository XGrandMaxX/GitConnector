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
const { runGit, gitOut, runGitBuffer } = require('./util');

// Fallback reuse window, used only when the registry ref is packed and the cheap
// mtime check below is unavailable. Long enough to cover one burst of reads.
const SNAPSHOT_TTL_MS = 300;

/**
 * A fetch that leaves FETCH_HEAD alone.
 *
 * FETCH_HEAD is a side effect this store never reads - it wants remote-tracking refs and
 * nothing else - but leaving one behind hijacks the person's next `git pull`. Pull merges
 * the FIRST entry in FETCH_HEAD, and ours is the coordination registry: an orphan branch
 * with no ancestor in common with anything, so the merge is refused as "unrelated
 * histories". Read straight out of a real repository mid-complaint:
 *
 *     6c8080c1  branch 'claude-connector' of .../ashen-swarm
 *     152ddd99  branch 'dev' of .../ashen-swarm
 *
 * Neither marked not-for-merge, the registry first. The person's own branch was a clean
 * fast-forward behind origin; every failed pull was this file, written by us, eight seconds
 * before they pressed the button. Hence "it happens all the time" - it is a race with a
 * poll, not a state of their repository.
 *
 * --no-write-fetch-head arrived in git 2.29. Older git is told once and then not asked again.
 */
let writesFetchHead = true;
function runFetch(argv, opts) {
  if (writesFetchHead) {
    const r = runGit(['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', ...argv], opts);
    if (r.ok || !/unknown option|unrecognized option|not a git command/i.test(r.stderr || '')) return r;
    writesFetchHead = false; // this git is too old for it; stop paying for the attempt
  }
  return runGit(['fetch', '--quiet', '--no-tags', ...argv], opts);
}

/**
 * Is this a well-formed ref name, by git's own rules?
 *
 * Used for two different jobs, and the second is the one that matters: a ref name gets turned
 * into a path on disk further down, and ref names come from configuration - a text file a
 * person can mistype. "../../Assets/Player.cs" is a perfectly good string; it is not a ref.
 */
const REF_BAD = /(^|\/)\.|\.\.|@\{|\.lock(\/|$)|\/\/|\/$|\.$|[\x00-\x20~^:?*[\\\x7f]/;
function validRefName(name) {
  return typeof name === 'string' && /^refs\/./.test(name) && !REF_BAD.test(name);
}

/**
 * Read packed-refs into entries, keeping a list of everything that could not be understood.
 *
 * The line that matters most is the LAST one when the file has no closing newline. That is
 * literally what git means by "unterminated line", and a name cut short is still a legal name -
 * `refs/heads/zz-work` truncated to `refs/heads/zz-wor` passes every validity test there is.
 * So the tail is never trusted on its own merits, only dropped.
 */
function parsePackedRefs(raw) {
  const dropped = [];
  const entries = [];
  const terminated = /\n$/.test(raw);
  let header = '';
  const lines = raw.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (line === '') continue;
    if (i === lines.length - 1 && !terminated) { dropped.push(line); continue; }
    if (line[0] === '#') {
      if (!header && !entries.length) header = line;
      else dropped.push(line);
      continue;
    }
    if (line[0] === '^') {
      const peel = /^\^([0-9a-f]{40,64})$/.exec(line);
      if (peel && entries.length) entries[entries.length - 1].peel = peel[1];
      else dropped.push(line);
      continue;
    }
    const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line);
    if (m && validRefName(m[2])) entries.push({ sha: m[1], ref: m[2], peel: '' });
    else dropped.push(line);
  }
  return { header, entries, dropped, hadCR: /\r/.test(raw), terminated };
}

/**
 * Write the entries back out. Sorted, because the packed backend binary-searches this file and
 * a file it believes is sorted but is not makes git abort with an internal error. The header
 * advertises only what is still true: once a line has been dropped, the promise that every tag
 * carries its peeled value no longer holds, and claiming otherwise hides a tag from git.
 */
function serializePackedRefs(p) {
  const sorted = p.entries.slice().sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const intact = !p.dropped.length && !p.hadCR && p.header;
  const out = [intact ? p.header : '# pack-refs with: sorted '];
  for (const e of sorted) {
    out.push(e.sha + ' ' + e.ref);
    if (e.peel) out.push('^' + e.peel);
  }
  return out.join('\n') + '\n';
}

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
    // Carried so the flat index can publish an expiry a shell script can compare against.
    this.ttlHours = cfg.ttlHours || 72;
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

  /**
   * Repair a registry ref that names an object this repository no longer has.
   *
   * Seen in the field: `fatal: bad object refs/claude-connector/registry`, then
   * `did not send all necessary objects` on every fetch, then `task 'gc' failed`. One dangling
   * ref stops git packing the repository, and once gc cannot run, pull stops working - so the
   * person cannot use git at all until it is cleared.
   *
   * HOW IT GETS THERE IS NOT ESTABLISHED. The obvious guesses do not survive testing: git
   * updates refs only after a pack is indexed and connectivity-checked, so an interrupted
   * fetch leaves no ref behind; a force-push on the server does not delete a local object; and
   * `update-ref` refuses a sha that is not present, so this code cannot write one. Every
   * registry commit is an orphan, though, so its ref is the ONLY thing keeping it reachable -
   * anything that loses the object loses it for good. Rather than guess the cause, this
   * repairs the state whenever it is found.
   *
   * WHY DELETING IS SAFE HERE, AND ONLY HERE. This ref is the only local handle on the
   * registry, so unpushed claims live nowhere else - deleting a HEALTHY one would lose them.
   * That is why the test is not "does the ref look odd" but "is its object actually gone": in
   * that state the records are already unrecoverable, and the ref is doing nothing except
   * breaking git. The next sync fetches the registry back from the remote.
   *
   * The test has to be object existence, asked directly. `rev-parse --verify` is not enough:
   * it resolves the ref and prints the sha even when that object is not in the database, so a
   * check built on it calls a broken registry healthy and repairs nothing - which is exactly
   * what the first version of this did. `cat-file -e` is the question that actually matters.
   * A ref that does not exist at all - an ordinary first run - names nothing and is left alone.
   */
  /**
   * Repair `.git/packed-refs` when it has been left half-written.
   *
   * Seen on a teammate's machine as `fatal: unterminated line in .git/packed-refs`, which
   * stops EVERY git command - status, checkout, stash, the lot - so there is no way out
   * through git itself. The file is git's own, not ours, and rewriting another program's core
   * state is not something to do lightly; it earns its place because we contribute to the
   * exposure. Every registry write mints an orphan commit and abandons the previous one, so
   * git's automatic packing runs often, and a machine dying mid-pack truncates this file.
   *
   * FIVE RULES, each of them written after watching this go wrong.
   *
   * 1. Ask git first. The repair runs only once git itself refuses to read the refs. Deciding
   *    from the file's contents alone means deciding against a format this code may not know -
   *    and a parser that understands nothing "repairs" a healthy repository down to an empty
   *    one. Object ids are not 40 hex characters everywhere, and will not be forever.
   * 2. Never trust the tail. An unterminated last line is dropped whether or not it looks
   *    valid, because a truncated ref name is a valid ref name and keeping it leaves git just
   *    as broken - while renaming somebody's branch.
   * 3. Never write nothing. If the file plainly held refs and this parser found none, the
   *    parser is what is wrong; refusing costs an error message, guessing costs every branch.
   * 4. Keep the first rescue. The backup is written exclusively, so a second corruption cannot
   *    overwrite the copy taken before the first one.
   * 5. Rename, don't overwrite. Through git's own lock file, so a concurrent `pack-refs` waits
   *    rather than races, and any other program reading the file sees the old bytes or the new
   *    ones - never the half-written prefix that started all this.
   *
   * Nothing here touches the working tree, and the ref this drops comes back on the next fetch.
   */
  healPackedRefs(gitDir) {
    if (!gitDir) return false;
    const file = path.join(gitDir, 'packed-refs');
    let raw = null;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return false; }
    if (!raw.length) return false;                 // git reads an empty file perfectly happily
    const p = parsePackedRefs(raw);
    if (!p.dropped.length && !p.hadCR && p.terminated) return false;
    if (!p.entries.length && /^[0-9a-f]{7,} +refs\//m.test(raw)) return false;   // rule 3
    const body = serializePackedRefs(p);
    if (body === raw) return false;
    const lock = file + '.lock';
    let fd = null;
    try { fd = fs.openSync(lock, 'wx'); } catch { return false; }   // someone is packing: later
    try {
      this._backup(file, raw);
      fs.writeSync(fd, body);
      try { fs.fsyncSync(fd); } catch { /* the rename is the guarantee that matters */ }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(lock, file);
    } catch {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      try { fs.rmSync(lock, { force: true }); } catch {}
      return false;
    }
    this.lastRepair = { what: 'packed-refs', dropped: p.dropped.slice(0, 20), kept: p.entries.length };
    return true;
  }

  /** Copy the original aside, without ever replacing a copy already there. */
  _backup(file, raw) {
    for (let i = 0; i < 10; i++) {
      const name = file + '.gitconnector-bak' + (i ? '-' + i : '');
      try { fs.writeFileSync(name, raw, { flag: 'wx' }); return name; } catch { /* next name */ }
    }
    return '';
  }

  /**
   * Does git itself refuse to read this repository's refs?
   *
   * The gate for rule 1. A broken name is reported as a warning rather than an error - git
   * carries on and silently pretends the ref does not exist - so the message matters as much
   * as the exit code. Anything else, including a git too old for this question, answers no.
   */
  /**
   * Has packed-refs changed since it was last found to be fine?
   *
   * A stat rather than a git process. This runs on every sync, and asking git a question it
   * already answered - about a file that has not moved since - is a spawn every eight seconds
   * for nothing.
   */
  _packedRefsMoved(gitDir) {
    try {
      const st = fs.statSync(path.join(gitDir, 'packed-refs'));
      this._prTag = st.mtimeMs + ':' + st.size;
    } catch { return false; }              // no such file: nothing to repair
    return this._prTag !== this._prSeen;
  }

  _refsUnreadable() {
    const r = runGit(['for-each-ref', '--format=%(refname)', '--count=1'], { cwd: this.root });
    const err = String(r.stderr || '');
    if (/broken name|unterminated|dangerous|packed-refs/i.test(err)) return true;
    return !r.ok && /\bref\b|packed/i.test(err);
  }

  healBrokenRefs() {
    const healed = [];
    const gitDir = gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root });
    // First: while this file is malformed git cannot answer any question at all, so every
    // check below would fail for the wrong reason.
    if (gitDir && this._packedRefsMoved(gitDir)) {
      if (this._refsUnreadable()) {
        if (this.healPackedRefs(gitDir)) healed.push('packed-refs');
      } else {
        this._prSeen = this._prTag;    // git is happy with it; don't ask again until it moves
      }
    }
    for (const ref of [this.localRef, this.remoteRef]) {
      // A ref FILE holding something that is not an object id at all. Reported by Fork as
      // "parse oid ...: OID length must be 40", and by git as "warning: ignoring broken ref"
      // followed by `gc` dying on "bad object". This has to be tested first and on disk:
      // git cannot parse the file, so `rev-parse` answers nothing, and a check that asks git
      // where the ref points concludes the ref is simply absent and repairs nothing - which
      // is what the previous version of this did.
      //
      // This is also the one place a ref name becomes a path, so it is checked twice: the name
      // obeys git's rules, and the path it produces really is inside the git directory. A
      // mistyped branch in the config file is otherwise a delete of whatever it points at.
      if (gitDir && validRefName(ref)) {
        const file = path.join(gitDir, ...ref.split('/'));
        let raw = null;
        if (path.resolve(file).startsWith(path.resolve(gitDir) + path.sep)) {
          try { raw = fs.readFileSync(file, 'utf8').trim(); } catch { raw = null; }
        }
        // Valid contents are an object id or a symbolic "ref: refs/...".
        if (raw !== null && !/^[0-9a-f]{40,64}$/.test(raw) && !/^ref:\s+\S+$/.test(raw)) {
          try { fs.rmSync(file, { force: true }); } catch { /* nothing else to try */ }
          try { fs.rmSync(path.join(gitDir, 'logs', ...ref.split('/')), { force: true }); } catch {}
          healed.push(ref);
          // Deliberately NOT done here. Removing the loose file can uncover an older PACKED
          // value of the same ref, which then answers every question as though nothing were
          // wrong. Fall through and put it through the object-existence test like any other.
        }
      }
      const named = gitOut(['rev-parse', ref], { cwd: this.root });
      if (!named || !/^[0-9a-f]{7,64}$/.test(named)) continue;         // absent entirely: fine
      if (runGit(['cat-file', '-e', `${named}^{commit}`], { cwd: this.root }).ok) continue; // healthy
      // With the value just read, and without following a symref: if another machine's claim
      // landed in the moment between the two questions, this fails instead of taking it.
      runGit(['update-ref', '--no-deref', '-d', ref, named], { cwd: this.root });
      // A corrupt reflog outlives the ref it belonged to, and git reads it during gc - their
      // second error named this file directly.
      try {
        const gitDir = gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root });
        if (gitDir) fs.rmSync(path.join(gitDir, 'logs', ...ref.split('/')), { force: true });
      } catch { /* best effort - the ref itself is already gone */ }
      if (!healed.includes(ref)) healed.push(ref);
    }
    if (healed.length) this.lastRepair = Object.assign({ refs: healed }, this.lastRepair || {});
    if (healed.length) this._invalidate();
    return healed;
  }

  /**
   * Move the local registry back to an earlier commit.
   *
   * For the one case where a write must be all-or-nothing across the team: publishing the
   * integration branch. write() lands locally first, so a failed push would otherwise
   * leave this machine using a value nobody else has - the exact disagreement that setting
   * exists to prevent.
   */
  resetLocal(sha) {
    if (!sha) return false;
    return runGit(['update-ref', this.localRef, sha], { cwd: this.root }).ok;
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
    const sync = `+${this.branch}:${this.remoteRef}`;
    const integ = this.integrationBranch
      ? `+${this.integrationBranch}:refs/remotes/${this.remote}/${this.integrationBranch}`
      : null;
    // One connection instead of two. Measured on this project's real remote, two
    // sequential fetches cost ~5s and a single combined one ~2.5s - and this runs on
    // every poll, so it is half the delay before you see a teammate's lock.
    // --no-tags: with explicit refspecs git still auto-follows any tag pointing into the
    // fetched history, and on a repository that tags releases that is real extra
    // negotiation and objects on every poll. The registry has no tags to miss.
    if (integ) {
      let both = runFetch([this.remote, sync, integ], { cwd: this.root, timeoutMs: t });
      // A lost ref race is not a reason to give up on the combined form. It used to be
      // read as "the combined fetch failed", which sent the pass down the fallback path
      // and spent TWO more fetches on work the first one had already done - a race
      // costing three round trips instead of one, on a poll that runs every eight
      // seconds. One retry first; only a real failure falls through.
      if (!both.ok && /incorrect old value provided|cannot lock ref|failed to lock/i.test(both.stderr || '')) {
        both = runFetch([this.remote, sync, integ], { cwd: this.root, timeoutMs: t });
      }
      if (both.ok) return true;
      // A branch that does not exist on the remote yet fails the whole combined fetch,
      // so fall back to fetching each independently (the original behaviour).
    }
    let any = false;
    const one = (refspec) => {
      let r = runFetch([this.remote, refspec], { cwd: this.root, timeoutMs: t });
      // Somebody else moved the same remote-tracking ref between git reading it and
      // writing it. Somebody else is the desktop app's Fetch button, or a Claude Code
      // hook in its own process - nothing an in-process lock can reach. Nothing is
      // damaged either way; the loser simply read a stale value. One more go.
      if (!r.ok && /incorrect old value provided|cannot lock ref|failed to lock/i.test(r.stderr || '')) {
        r = runFetch([this.remote, refspec], { cwd: this.root, timeoutMs: t });
      }
      if (r.ok) any = true;
      return r.ok;
    };
    one(sync);
    if (integ) one(integ);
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
    // Nothing of ours to publish: skip the network entirely. Two local rev-parse calls
    // replace a ~2s push on every idle poll. `skipped` matters to the caller - a skipped
    // push must not be counted as "the remote is reachable", or an offline machine would
    // look healthy forever and never back off.
    if (this.localTip() && this.localTip() === this.remoteTip()) {
      return { ok: true, reason: 'up-to-date', skipped: true };
    }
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
    this._invalidate();
    // Not only at startup. ensureBranch runs once per repo per process, so a registry that
    // breaks while the app is open would stay broken until a restart - and in that state the
    // app reports success while doing nothing: localTip() returns the dead sha, every lock
    // reads as absent, and push() answers "up-to-date". Healing here means the next sync
    // notices. It costs two git calls, and only when a ref is actually present.
    this.healBrokenRefs();
    const local = this.localTip();
    const remote = this.remoteTip();
    if (!remote) return { changed: false };
    if (!local) {
      runGit(['update-ref', this.localRef, remote], { cwd: this.root });
      this._invalidate();
      return { changed: true };
    }
    // The same two commits produce the same union, so having answered once is having
    // answered. Without this every poll re-ran the whole merge just to conclude that
    // nothing had happened since the previous poll concluded the same thing. Keyed on
    // both tips - a write() moves the local one, a fetch moves the remote one, and
    // either changes the key.
    const pair = `${local}|${remote}`;
    if (this._reconciled === pair) return { changed: false };
    const localTree = this._treeOf(local);
    const remoteTree = this._treeOf(remote);
    if (localTree === remoteTree) { this._reconciled = pair; return { changed: false }; }
    this._timeResolved = false;
    const unionTree = this._unionTrees(local, remote);
    // A union that leaned on commit time is not a settled answer - clocks move, and the
    // next look at the same pair may legitimately pick the other side. Lock records all
    // carry updatedAt and never take that path; this only leaves rules/settings conflicts
    // re-examined, which is what the pre-memo code always did.
    const settled = !this._timeResolved;
    if (unionTree === localTree) {
      if (settled) this._reconciled = pair;
      return { changed: false };
    }
    const commit = this._commitTree(unionTree, [], 'connector: registry');
    runGit(['update-ref', this.localRef, commit, local], { cwd: this.root });
    this._invalidate();
    // The new local tip already contains the union with THIS remote tip.
    if (settled) this._reconciled = `${commit}|${remote}`;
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
    // The union that IS one side needs no new tree at all - and this is the common case:
    // the other machine has nothing we lack. Decided here in JS, where it costs nothing,
    // rather than by building the tree and comparing shas afterwards.
    const sameAs = (t) => entries.size === t.size && [...entries].every(([p, e]) => {
      const o = t.get(p);
      return o && o.sha === e.sha && o.mode === e.mode;
    });
    if (sameAs(ta)) return this._treeOf(a);
    if (sameAs(tb)) return this._treeOf(b);
    return this._buildTree(entries);
  }

  /**
   * Conflict = the same store path with different content on the two sides.
   * Any record carrying `updatedAt` (locks, region claims, queue entries) is resolved
   * by newest-wins on that field rather than by commit time, because the two orphan
   * commits are minted on different machines whose clocks and commit order say nothing
   * useful. Equal timestamps fall back to the blob sha so both machines pick the SAME
   * side - an arbitrary but deterministic winner beats a split-brain tree.
   */
  _resolveConflict(p, ea, eb, aNewer) {
    if (p.endsWith('.json')) {
      const ra = this._readBlobJson(ea.sha);
      const rb = this._readBlobJson(eb.sha);
      let ua = ra && ra.updatedAt ? Date.parse(ra.updatedAt) : 0;
      let ub = rb && rb.updatedAt ? Date.parse(rb.updatedAt) : 0;
      // A shared-settings record dated well into the future cannot be allowed to WIN the
      // merge: that is precisely how a bad clock or a forged record shrugs off every later
      // retraction (config.sharedFile refuses such a record on read - the merge has to
      // agree, or the read guard is defeated on the path that actually decides what ships).
      // Scoped to settings/ so lock and region records, which live under locks/, keep the
      // plain newest-wins they rely on. A real record simply beats one dated past the
      // horizon; two future records fall through to the deterministic tie-break below.
      //
      // The horizon is THIS machine's wall clock, so a clamp is not a settled answer - like
      // commit-time resolution, another machine (or this one a minute later) may clamp
      // differently until real time passes the future date. Flag _timeResolved so reconcile
      // re-examines it instead of memoising a clock-dependent winner as final; it converges
      // for everyone once the date is no longer in the future.
      if (p.startsWith('settings/')) {
        const horizon = Date.now() + 5 * 60 * 1000;
        if (ua > horizon) { ua = 0; this._timeResolved = true; }
        if (ub > horizon) { ub = 0; this._timeResolved = true; }
      }
      if (ua || ub) {
        if (ub !== ua) return ub > ua ? eb : ea;
        return ea.sha < eb.sha ? ea : eb;
      }
    }
    // Commit-time resolution is not stable across time: the union commit is minted NOW,
    // so re-running the same merge later can pick the other side when clocks disagree.
    // Marked so reconcile() knows this answer must not be memoized as final.
    this._timeResolved = true;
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
      // One process for the whole tree, not one per entry. The per-entry form cost a
      // spawn per registry file - measured at 553 processes and ~25 seconds per
      // reconcile on a 500-record registry, which was most of what "Sync locks is slow"
      // meant. --index-info reads every entry from stdin.
      //
      // Sorted, so both machines feed identical input and cannot build different trees
      // from the same two commits when entries collide.
      const paths = [...entries.keys()].sort();
      const lines = paths.map((p) => {
        const e = entries.get(p);
        return `${e.mode || '100644'} ${e.sha} 0\t${p}`;
      });
      if (lines.length) {
        runGit(['update-index', '--index-info'], {
          cwd: this.root, env, input: lines.join('\n') + '\n', mustSucceed: true,
        });
      }
      const tree = gitOut(['write-tree'], { cwd: this.root, env });
      // --index-info DROPS what it cannot take and still exits 0 - a path Windows cannot
      // verify ("con", a trailing dot), or a file/directory collision - where the old
      // per-entry form exited 128 and mustSucceed threw. A registry merge that silently
      // omits a record is this system's stated worst failure: the pushed union would
      // delete somebody's lock for the whole team. So the tree is counted, and any
      // shortfall reproduces the old behaviour: a loud stop with the ref unmoved.
      const written = (gitOut(['ls-tree', '-r', '-z', '--name-only', tree], { cwd: this.root }) || '')
        .split('\0').filter(Boolean).length;
      if (written !== entries.size) {
        throw new Error(
          `GitStore._buildTree: ${entries.size} entries in, ${written} written - ` +
          'refusing a merge that would silently drop records'
        );
      }
      return tree;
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

  /**
   * Read the WHOLE registry in two git processes (ls-tree + cat-file --batch) and
   * memoise it briefly.
   *
   * This matters a lot: callers read the registry record by record (every lock, every
   * region claim, every queue entry, and queue positions re-read the line per entry).
   * One `git cat-file -p` per record means one process spawn per record - on Windows
   * that is tens of milliseconds each, and it showed up as the UI feeling sluggish.
   * The snapshot is keyed on the tip sha and expires quickly, so a change made by
   * another process (a Claude Code hook) is picked up on the next poll. Writes go
   * through compare-and-swap on the real ref, so a briefly stale READ can never cause
   * a lost update.
   */
  /** Path of the loose ref file backing the registry, resolved once per store. */
  _refFile() {
    if (this._refPath === undefined) {
      const gitDir = gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root });
      this._refPath = gitDir ? path.join(gitDir, ...this.localRef.split('/')) : null;
    }
    return this._refPath;
  }

  /**
   * Cheap change detector for the registry ref: the loose ref file's mtime+size, read
   * with a stat (no process spawn). update-ref always writes a loose ref, so this
   * catches writes from OTHER processes too - a Claude Code hook claiming a file is
   * visible to the app immediately, not after a timeout. Returns null when the ref is
   * packed or missing, in which case we fall back to the short TTL.
   */
  _refStamp() {
    const f = this._refFile();
    if (!f) return null;
    try {
      const st = fs.statSync(f);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  _snapshot() {
    const now = Date.now();
    const stamp = this._refStamp();
    if (this._snap) {
      // Exact match on the ref file: the registry provably has not changed.
      if (stamp && this._snap.stamp === stamp) return this._snap.map;
      // Packed/missing ref: fall back to a short time window.
      if (!stamp && !this._snap.stamp && now - this._snap.at < SNAPSHOT_TTL_MS) return this._snap.map;
    }
    const tip = this.localTip();
    if (!tip) {
      this._snap = { tip: null, at: now, stamp, map: new Map() };
      return this._snap.map;
    }
    if (this._snap && this._snap.tip === tip) {
      this._snap.at = now; // same content, just re-stamp
      this._snap.stamp = stamp;
      return this._snap.map;
    }
    const entries = this._lsTree(tip);
    const map = new Map();
    const shas = [...new Set([...entries.values()].map((e) => e.sha))];
    if (shas.length) {
      const r = runGitBuffer(['cat-file', '--batch'], { cwd: this.root, input: shas.join('\n') + '\n' });
      const buf = r.stdout;
      const bySha = new Map();
      let off = 0;
      while (off < buf.length) {
        const nl = buf.indexOf(0x0a, off);
        if (nl < 0) break;
        const header = buf.slice(off, nl).toString('utf8').split(' ');
        // "<sha> missing" has no size; anything unparseable ends the scan.
        if (header.length < 3) break;
        const size = parseInt(header[2], 10);
        if (!Number.isFinite(size)) break;
        const start = nl + 1;
        bySha.set(header[0], buf.slice(start, start + size).toString('utf8'));
        off = start + size + 1; // skip the trailing LF git adds after each object
      }
      for (const [p, e] of entries) {
        const content = bySha.get(e.sha);
        if (content != null) map.set(p, content.replace(/\s+$/, '')); // match gitOut's trim
      }
    }
    // Re-stamp AFTER reading: if the ref moved while we were reading, the stamp we
    // store is the old one and the next call re-reads rather than trusting a torn view.
    this._snap = { tip, at: now, stamp, map };
    return map;
  }

  /** Drop the memoised snapshot (call after anything that moves the local ref). */
  _invalidate() {
    this._snap = null;
  }

  /** Read a file from the store tip. Returns string content or null. */
  read(storePath) {
    const v = this._snapshot().get(storePath);
    return v === undefined ? null : v;
  }

  /** List store paths under a prefix (e.g. "locks/"). */
  listPrefix(prefix) {
    const out = [];
    for (const p of this._snapshot().keys()) if (p.startsWith(prefix)) out.push(p);
    return out;
  }

  // ---- writes ------------------------------------------------------------

  /**
   * Apply a batch of changes to the store as one commit, updating the local ref
   * with compare-and-swap so concurrent writers on the same machine can't lose data.
   * changes: Array<{ path, content } | { path, remove:true }>
   * Returns the new commit sha.
   */
  write(changes, message) {
    // A domain on top of this store may need to keep a derived file in step with what is
    // being written. Doing it here means it rides in the SAME commit and cannot be
    // forgotten by one of the many call sites.
    if (typeof this.augment === 'function') {
      try { changes = this.augment(changes) || changes; } catch { /* never block a write */ }
    }
    this._invalidate();
    for (let attempt = 0; attempt < 8; attempt++) {
      const tip = this.localTip(); // may be null on first ever write
      const idx = this._tempIndexPath();
      const env = { GIT_INDEX_FILE: idx };
      try {
        if (tip) runGit(['read-tree', tip], { cwd: this.root, env, mustSucceed: true });
        else runGit(['read-tree', '--empty'], { cwd: this.root, env, mustSucceed: true });

        // Two processes for the whole batch, not two per entry. A gc pass that restamps
        // 130 records, or the auto-claim burst when 130 modified files get claimed at
        // once, used to pay hash-object + update-index per record - 260 spawns, most of
        // the multi-second "everything to do with locks is slow at 130 files" complaint.
        // hash-object reads paths from stdin (contents go through temp files, --no-filters
        // so the bytes stay exactly what --stdin used to hash), and --index-info applies
        // every add and removal in one process. Removing an absent path is a no-op, same
        // as --force-remove was.
        const writes = changes.filter((ch) => !ch.remove);
        let shas = [];
        if (writes.length) {
          const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcstore-'));
          try {
            const files = writes.map((ch, i) => {
              const f = path.join(tmpDir, String(i));
              fs.writeFileSync(f, ch.content);
              return f;
            });
            const r = runGit(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
              cwd: this.root,
              input: files.join('\n') + '\n',
              mustSucceed: true,
            });
            shas = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
          } finally {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
          }
          if (shas.length !== writes.length) {
            throw new Error(`GitStore.write: hashed ${shas.length} of ${writes.length} blobs`);
          }
        }
        if (changes.length) {
          const lines = [];
          let w = 0;
          for (const ch of changes) {
            if (ch.remove) lines.push(`0 0000000000000000000000000000000000000000\t${ch.path}`);
            else lines.push(`100644 ${shas[w++]} 0\t${ch.path}`);
          }
          runGit(['update-index', '--index-info'], {
            cwd: this.root,
            env,
            input: lines.join('\n') + '\n',
            mustSucceed: true,
          });
        }

        const tree = gitOut(['write-tree'], { cwd: this.root, env });
        // Orphan commit: no parent -> the registry never accumulates history.
        const commit = this._commitTree(tree, [], message);

        // Compare-and-swap: only move the ref if it still points at `tip`
        // (empty oldvalue = "must not exist yet" for the first-ever write).
        const casArgs = ['update-ref', this.localRef, commit, tip || ''];
        const cas = runGit(casArgs, { cwd: this.root });
        if (cas.ok) {
          this._invalidate(); // the very next read must see what we just wrote
          return commit;
        }
        // Someone else moved the ref; retry on the new tip.
      } finally {
        try { fs.unlinkSync(idx); } catch { /* ignore */ }
      }
    }
    throw new Error('GitStore.write: could not update ref after retries');
  }

  // ---- lifecycle ---------------------------------------------------------

  /** Ensure the local registry ref exists (seed from remote or an empty root commit). */
  /**
   * Make sure the registry ref exists and is an orphan.
   *
   * `allowFetch` decides whether this may touch the network. The read worker passes false:
   * on a repo whose ref does not exist yet, the old unconditional `git fetch` here blocked
   * first paint for up to the network timeout (~4 s, unbounded with no timeout) - on a lane
   * that is documented never to wait on the network. With it false, an empty orphan is
   * seeded locally so reads have something to return immediately, and the net worker's next
   * sync fetches and reconciles the real registry into it. The gap is one poll, on the very
   * first open of a repo only.
   */
  ensureBranch({ allowFetch = true } = {}) {
    this._invalidate();
    // BEFORE anything else touches the registry. A dangling ref makes git refuse to pack the
    // repository, and once gc cannot run neither can fetch or pull - so this has to be cleared
    // ahead of the migration and the seeding below, both of which run git commands that would
    // hit the same fault. Clearing it also puts the person's ordinary git back in working
    // order, which is what they actually notice.
    this.healBrokenRefs();
    this._migrateLegacyBranch();
    if (!this.localTip()) {
      if (allowFetch) this.fetch();
      const seed = allowFetch && this.remoteTip() ? this.remoteTip() : null;
      if (seed) {
        runGit(['update-ref', this.localRef, seed], { cwd: this.root });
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

  /** Does this commit hold a registry, rather than somebody's work? */
  _looksLikeRegistry(sha) {
    const subj = gitOut(['log', '-1', '--format=%s', sha], { cwd: this.root });
    if (/^connector: registry/.test(subj || '')) return true;
    const names = gitOut(['ls-tree', '--name-only', sha], { cwd: this.root }) || '';
    return /(^|\n)(locks|rules)(\/|$)/.test(names);
  }

  /** If the current tip carries history, rewrite it to a single parent-less orphan. */
  _collapseToOrphan() {
    const tip = this.localTip();
    if (!tip) return;
    const line = gitOut(['rev-list', '--parents', '-n', '1', tip], { cwd: this.root });
    if (line && line.split(' ').length > 1) {
      const orphan = this._commitTree(this._treeOf(tip), [], 'connector: registry');
      runGit(['update-ref', this.localRef, orphan, tip], { cwd: this.root });
      this._invalidate();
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
    // Only if it really is an old registry. The name comes from configuration, so it can be
    // set - or mistyped - to a branch somebody actually works on, and adopting one of those
    // would delete it. Leaving a stale branch visible is a blemish; this would be a loss.
    if (!this._looksLikeRegistry(legacy)) return;
    if (!this.localTip()) runGit(['update-ref', this.localRef, legacy], { cwd: this.root });
    // Don't delete a branch that is currently checked out.
    const head = gitOut(['symbolic-ref', '--quiet', 'HEAD'], { cwd: this.root });
    if (head !== this.legacyLocalRef) {
      runGit(['update-ref', '-d', this.legacyLocalRef, legacy], { cwd: this.root });
    }
  }
}

module.exports = { GitStore };
