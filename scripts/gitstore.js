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
const crypto = require('crypto');
const { runGit, gitOut, runGitBuffer } = require('./util');
const registryPush = require('./registry-push');
const { needsSignIn } = require('./auth-status');
const refLockRecovery = require('./ref-lock-recovery');
// root -> time of the last failed repair of a locked local registry ref.
const localLockedAt = new Map();
const LOCAL_LOCK_RETRY_MS = 5 * 60 * 1000;

// Fallback reuse window, used only when the registry ref is packed and the cheap
// mtime check below is unavailable. Long enough to cover one burst of reads.
const SNAPSHOT_TTL_MS = 300;
// Verified immutable blobs are shared by consecutive unions and metadata proofs.
// One process-wide budget, including stores for previously opened repositories.
const blobReads = new Map();
const BLOB_CACHE_BYTES = 8 * 1024 * 1024;
let blobReadBytes = 0, blobStoreSequence = 0;

/**
 * Registry paths must round-trip on every supported OS and through update-index's
 * line-oriented input. Rejecting a hostile remote path is safer than building a union
 * that silently drops it on Windows and thereby deletes somebody else's record.
 */
function registryPathProblem(value) {
  const p = String(value || '');
  // Every path this registry generates is ASCII (fixed prefixes plus SHA-1 keys). Git
  // itself permits arbitrary bytes in a tree name, while our ls-tree parser decodes UTF-8;
  // rejecting non-ASCII also rejects U+FFFD produced by an invalid-byte hostile path
  // before a rebuild can silently replace or drop it.
  if (!p || !/^[\x20-\x7e]+$/.test(p) || p.startsWith('/') || p.includes('\\')) return 'unsafe path';
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
  for (const part of p.split('/')) {
    if (!part || part === '.' || part === '..') return 'unsafe component';
    if (/[<>:"|?*]/.test(part) || /[ .]$/.test(part) || reserved.test(part)) {
      return 'non-portable component';
    }
  }
  return '';
}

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

/** A combined fetch only needs splitting when one requested branch is genuinely absent. */
function fetchMissingRemoteRef(detail) {
  return /couldn['’]?t find remote ref|remote ref .* not found|no such ref was fetched/i
    .test(String(detail || ''));
}

/** A local remote-tracking ref lost a race or is temporarily locked by another Git process. */
function fetchRefLockFailure(detail) {
  return /incorrect old value provided|cannot lock ref|failed to lock/i.test(String(detail || ''));
}

// An OID compare-and-swap race is transient. A File-exists failure for this exact
// registry destination can instead be an orphan left behind by a killed Git.
function registryLockFileExists(detail, ref) {
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp("cannot lock ref ['\u2018]" + escaped + "['\u2019]:[^\\r\\n]*Unable to create[^\\r\\n]*File exists", 'i').test(String(detail || ''));
}

/** Legacy blocking flag for authentication/authorisation failures, not membership proof. */
function fetchAccessDenied(detail) {
  const text = String(detail || '');
  // SSH appends the generic "Could not read from remote repository / correct access
  // rights" footer to DNS and transport failures too. Those are reachability failures,
  // not evidence that somebody's repository membership was revoked, so the allowlist
  // below deliberately does not include that footer. Do not reject a combined log just
  // because it also contains a network error: a later retry can contain a definitive
  // authentication failure, which must win.
  return [
    /authentication failed|access denied|not authorized|unauthorized/i,
    /permission denied\s*\([^)]*(?:publickey|password|keyboard-interactive)[^)]*\)/i,
    /remote:.*permission denied/i,
    // Bare numbers are not auth verdicts: SSH can report "port 403: Connection timed
    // out". Require an HTTP/error/status context (or the standard reason phrase).
    /(?:\bhttp(?:\/[\d.]+)?(?:\s+status)?|\b(?:status(?:\s+code)?|response\s+code|returned\s+error|error))\s*[:=]?\s*40[13]\b/i,
    /\b(?:401\s+unauthorized|403\s+forbidden)\b|could not read username|repository not found|project not found/i,
    /project .* could not be found|could not be found.*permission/i,
    /does not exist or you do not have access|not allowed to download/i,
  ].some((re) => re.test(text));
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

// Beyond this a store needs real maintenance, and one more pack is no longer the lesser
// evil; below it, a pack always beats a pile of loose objects.
const PACK_FILE_LIMIT = 512;
const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'claude-connector',
  GIT_AUTHOR_EMAIL: 'connector@claude.invalid',
  GIT_COMMITTER_NAME: 'claude-connector',
  GIT_COMMITTER_EMAIL: 'connector@claude.invalid',
};

class GitStore {
  constructor(root, cfg) {
    this._blobCacheId = ++blobStoreSequence;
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
    // Commit objects are immutable. Once every path in a registry tree has passed the
    // portable-path gate, later idle reconciles can reuse that verdict without another
    // ls-tree process. A newly fetched commit necessarily has a different id.
    this._portableTrees = new Set();
    this._treeReads = new Map();
    this._treeReadEntries = 0;
    this._treeReadBytes = 0;
  }

  // ---- ref helpers -------------------------------------------------------

  enablePreflightRefReads() { this._preflightRefReads = true; }

  _preflightRefPath(ref) {
    if (!this._preflightRefPaths) this._preflightRefPaths = new Map();
    if (!this._preflightRefPaths.has(ref)) {
      // Ask Git once: linked worktrees, common dirs and repository environment
      // overrides must use Git's actual path, not an assumed root/.git layout.
      const refs = [this.localRef, this.remoteRef];
      if (refs.includes(ref) && refs.every(validRefName)) {
        const resolved = gitOut(['rev-parse', ...refs.flatMap(name => ['--git-path', name])], { cwd: this.root });
        const paths = resolved.split(/\r?\n/);
        if (paths.length === refs.length && paths.every(Boolean)) {
          refs.forEach((name, index) => this._preflightRefPaths.set(name, path.resolve(this.root, paths[index])));
        }
      }
      if (!this._preflightRefPaths.has(ref)) {
        const resolved = gitOut(['rev-parse', '--git-path', ref], { cwd: this.root });
        this._preflightRefPaths.set(ref, resolved ? path.resolve(this.root, resolved) : null);
      }
    }
    return this._preflightRefPaths.get(ref);
  }

  _rev(ref) {
    if (this._preflightRefReads && !process.env.GIT_NAMESPACE &&
        (ref === this.localRef || ref === this.remoteRef) && validRefName(ref)) {
      const file = this._preflightRefPath(ref);
      let fd;
      try {
        // Read the live pointer EVERY time, never an mtime hint or a cached SHA.
        // Symbolic/packed/reftable refs and unusual files retain Git's parser.
        if (file && fs.lstatSync(file).isFile()) {
          fd = fs.openSync(file, 'r');
          const stat = fs.fstatSync(fd);
          if (stat.isFile() && stat.size >= 40 && stat.size <= 66) {
            const buffer = Buffer.alloc(67);
            const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
            const raw = buffer.subarray(0, size).toString('utf8');
            if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n)?$/.test(raw)) return raw.trim();
          }
        }
      } catch { /* missing/changing loose pointer: let Git resolve it */ }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    const resolved = runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: this.root });
    if (resolved.ok && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resolved.stdout)) return resolved.stdout;
    // Only Git's ordinary, silent absent-ref result means an empty registry.
    // Resource failures must not seed an empty snapshot or display files as free.
    if (resolved.code === 1 && !resolved.error && !resolved.stderr && !resolved.stdout) return null;
    const error = new Error('GitStore: registry reference could not be read; its state was preserved' +
      (resolved.launchDiagnostic ? '. ' + resolved.launchDiagnostic : ''));
    error.code = 'COORDINATION_READ_UNVERIFIED';
    error.command = 'rev-parse';
    throw error;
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
    // The two refs normally name the same immutable commit. Verify its object
    // once per repair pass; never retain this proof across subsequent passes.
    const verifiedCommits = new Set();
    const gitDir = (this._preflightRefReads && this._preflightGitDir) ||
      gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root });
    if (this._preflightRefReads && gitDir) this._preflightGitDir = gitDir;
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
      const named = this._rev(ref);
      if (!named || !/^[0-9a-f]{7,64}$/.test(named)) continue;         // absent entirely: fine
      if (verifiedCommits.has(named)) continue;
      if (runGit(['cat-file', '-e', `${named}^{commit}`], { cwd: this.root }).ok) {
        verifiedCommits.add(named);
        continue;
      }
      // A failed process/read is not evidence that an object is gone. Confirm
      // absence with Git's complete object protocol before deleting any ref.
      // A transient spawn failure may recover here; persistent failures preserve
      // the only local handle to unpublished claims and stop the repair.
      const probe = runGit(['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
        cwd: this.root, input: named + '\n', maxBuffer: 8192,
      });
      if (probe.ok && !probe.stderr && probe.stdout === `${named} commit`) {
        verifiedCommits.add(named);
        continue;
      }
      const confirmedInvalid = probe.ok && !probe.stderr &&
        (probe.stdout === `${named} missing` || probe.stdout === `${named} blob` || probe.stdout === `${named} tree`);
      if (!confirmedInvalid) {
        const error = new Error('GitStore: registry object could not be verified; its reference was preserved');
        error.code = 'COORDINATION_READ_UNVERIFIED';
        error.command = 'cat-file';
        throw error;
      }
      // With the value just read, and without following a symref: if another machine's claim
      // landed in the moment between the two questions, this fails instead of taking it.
      const removed = runGit(['update-ref', '--no-deref', '-d', ref, named], { cwd: this.root });
      if (!removed.ok) continue;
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
    const ok = runGit(['update-ref', this.localRef, sha], { cwd: this.root }).ok;
    if (ok) this._invalidate();
    return ok;
  }

  /** Compare-and-swap the local registry ref. Kept separate for deterministic race tests. */
  _casLocal(commit, expected) {
    return runGit(['update-ref', this.localRef, commit, expected || ''], { cwd: this.root });
  }

  /**
   * Throw at once while the local registry ref is held by a lock file that cannot be
   * repaired. An orphan older than a minute with no Git process alive is quarantined
   * (same checks as the fetch path). Repair attempts are throttled per repository.
   */
  _ensureLocalRefUnlocked() {
    const ref = this._refFile();
    let lock = null;
    try { lock = ref ? fs.statSync(ref + '.lock') : null; } catch { lock = null; }
    if (!lock) { localLockedAt.delete(this.root); return; }
    // A young lock belongs to a concurrent writer; the CAS retries handle it.
    if (Date.now() - lock.mtimeMs < refLockRecovery.MIN_AGE_MS) return;
    const last = localLockedAt.get(this.root);
    if (!last || Date.now() - last >= LOCAL_LOCK_RETRY_MS) {
      const recovered = refLockRecovery.recoverRegistryRefLock(this.root, this.localRef, { runGit });
      if (recovered && recovered.ok) { localLockedAt.delete(this.root); this._invalidate(); return; }
      localLockedAt.set(this.root, Date.now());
    }
    const error = new Error('GitStore.write: the local registry ref is locked by another Git process');
    error.code = 'REGISTRY_REF_LOCKED';
    throw error;
  }

  remoteTip() {
    return this._rev(this.remoteRef);
  }
  hasRemote() {
    return runGit(['remote', 'get-url', this.remote], { cwd: this.root }).ok;
  }

  // ---- network -----------------------------------------------------------

  /** Kept as a method so the failure/retry policy can be tested without touching a server. */
  _runFetch(argv, opts) {
    // Registry updates are often small orphan packs. Unpacking each heartbeat into
    // loose files stalls busy disks. Keep Git's verified pack while the existing
    // common-object pack budget permits it; native maintenance/durability remain on.
    return runFetch(this._canPackBlobs() ? ['--keep', ...argv] : argv, opts);
  }

  _runRegistryProbe(timeoutMs) {
    return runGit(['ls-remote', '--refs', '--', this.remote, this.remotePushRef], { cwd: this.root, timeoutMs });
  }

  /**
   * Fetch the sync branch + integration branch. Best-effort, tolerant of a branch
   * not existing yet on the remote (each refspec is fetched independently so a
   * missing sync branch doesn't stop the integration branch from refreshing).
   * Returns true when the remote accepted at least one refspec (proof that repository
   * access still exists). `lastFetchResult.registryFetched` is stricter: it is true only
   * when this pass actually refreshed the coordination ref, which destructive cleanup
   * must require before acting on the registry snapshot.
   */
  fetch(timeoutMs, opts = {}) {
    if (typeof opts === 'boolean') opts = { hasRemote: opts };
    const hasRemote = typeof opts.hasRemote === 'boolean' ? opts.hasRemote : this.hasRemote();
    if (!hasRemote) {
      this.lastFetchResult = {
        ok: false,
        accessProven: false,
        registryFetched: false,
        integrationFetched: false,
        reason: 'no-remote',
        accessDenied: false,
        authenticationRequired: false,
        detail: '',
      };
      return false;
    }
    this.lastFetchResult = { ok: false, accessProven: false, registryFetched: false, registryVerified: false,
      integrationFetched: false, reason: 'pending', accessDenied: false, authenticationRequired: false, detail: '' };
    const t = timeoutMs != null ? timeoutMs : this.netTimeoutMs;
    const sync = `+${this.branch}:${this.remoteRef}`;
    // AI preflight only needs current claims, never a potentially huge game history.
    const integ = !opts.registryOnly && this.integrationBranch
      ? `+${this.integrationBranch}:refs/remotes/${this.remote}/${this.integrationBranch}`
      : null;
    const tried = [];
    let recoveryAttempted = false;
    let localRefLocked = false;
    const attempt = (refspecs) => {
      let r = this._runFetch([this.remote, ...refspecs], { cwd: this.root, timeoutMs: t });
      tried.push(r);
      if (!r.ok && registryLockFileExists(r.stderr, this.remoteRef)) {
        localRefLocked = true;
        if (!recoveryAttempted) {
          recoveryAttempted = true;
          const recovered = refLockRecovery.recoverRegistryRefLock(this.root, this.remoteRef, { runGit });
          if (recovered.ok) {
            // Never use the old lock's bytes as proof. Only a successful new fetch
            // can grant access; normal reconciliation still enforces foreign claims.
            r = this._runFetch([this.remote, ...refspecs], { cwd: this.root, timeoutMs: t });
            tried.push(r);
            localRefLocked = !r.ok && registryLockFileExists(r.stderr, this.remoteRef);
          }
        }
      }
      if (r.ok && refspecs.includes(sync)) localRefLocked = false;
      return r;
    };
    let registryFetched = false;
    let registryVerified = false;
    let registryTip = null;
    let registryMissing = false;
    let integrationFetched = false;
    const finish = (accessProven, reason) => {
      const detail = tried.map((r) => r.stderr || '').filter(Boolean).join('\n');
      const accessDenied = !accessProven && fetchAccessDenied(detail);
      // Missing/expired credentials do not prove that repository membership was
      // revoked. Keep the legacy accessDenied flag for fail-closed hook callers,
      // but give desktop clients an honest, recoverable authentication state.
      const authenticationRequired = !accessProven && needsSignIn(detail);
      this.lastFetchResult = {
        // `ok` remains the broad, backwards-compatible reachability verdict. Callers that
        // mutate coordination state use the two explicit fields below.
        ok: accessProven,
        accessProven,
        registryFetched,
        registryVerified,
        registryTip,
        registryMissing,
        integrationFetched,
        reason: authenticationRequired ? 'authentication-required' : accessDenied ? 'access-denied' : localRefLocked ? 'local-ref-lock' : reason,
        accessDenied,
        authenticationRequired,
        detail,
      };
      return accessProven;
    };
    if (opts.registryOnly && opts.verifyUnchanged) {
      // Current server proof, not cached ownership. An unchanged tip needs no pack/index work.
      const probe = this._runRegistryProbe(t); tried.push(probe);
      if (!probe.ok) return finish(false, 'failed');
      const rows = String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      if (rows.length) {
        const row = /^([a-f0-9]{40}|[a-f0-9]{64})\t([^\r\n\t]+)$/.exec(rows[0]);
        if (rows.length !== 1 || !row || row[2] !== this.remotePushRef) throw new Error('GitStore: invalid registry advertisement');
        if (this.remoteTip() === row[1]) {
          registryVerified = true; registryTip = row[1];
          return finish(true, 'registry-tip-verified');
        }
      }
      // Changed/absent: fetch actual records; the hook deadline covers both operations.
    }
    // One connection instead of two. Measured on this project's real remote, two
    // sequential fetches cost ~5s and a single combined one ~2.5s - and this runs on
    // every poll, so it is half the delay before you see a teammate's lock.
    // --no-tags: with explicit refspecs git still auto-follows any tag pointing into the
    // fetched history, and on a repository that tags releases that is real extra
    // negotiation and objects on every poll. The registry has no tags to miss.
    if (integ) {
      let both = attempt([sync, integ]);
      // A lost ref race is not a reason to give up on the combined form. It used to be
      // read as "the combined fetch failed", which sent the pass down the fallback path
      // and spent TWO more fetches on work the first one had already done - a race
      // costing three round trips instead of one, on a poll that runs every eight
      // seconds. One retry first; only a real failure falls through.
      if (!both.ok && fetchRefLockFailure(both.stderr) && !registryLockFileExists(both.stderr, this.remoteRef)) {
        both = attempt([sync, integ]);
      }
      if (both.ok) {
        registryFetched = true;
        integrationFetched = true;
        return finish(true, 'ok');
      }
      // A branch that does not exist on the remote yet fails the whole combined fetch,
      // so fall back to fetching each independently (the original behaviour). Every
      // OTHER failure applies to the whole remote: retrying both refspecs separately only
      // turns one authentication error or network timeout into three sequential waits.
      // A persistent lock belongs to one local destination ref, not to the remote. Split
      // after the combined retry too: the integration ref can still refresh even while the
      // registry ref is held by a concurrent app/hook process. Treating that as a total
      // fetch failure would stop the verified-access lease despite a healthy repository.
      if (!fetchMissingRemoteRef(both.stderr) && !fetchRefLockFailure(both.stderr)) {
        return finish(false, 'failed');
      }
    }
    let any = false;
    const one = (refspec, kind) => {
      let r = attempt([refspec]);
      // Somebody else moved the same remote-tracking ref between git reading it and
      // writing it. Somebody else is the desktop app's Fetch button, or a Claude Code
      // hook in its own process - nothing an in-process lock can reach. Nothing is
      // damaged either way; the loser simply read a stale value. One more go.
      if (!r.ok && fetchRefLockFailure(r.stderr) && !registryLockFileExists(r.stderr, this.remoteRef)) {
        r = attempt([refspec]);
      }
      if (r.ok) {
        any = true;
        if (kind === 'registry') registryFetched = true;
        if (kind === 'integration') integrationFetched = true;
      } else if (kind === 'registry' && fetchMissingRemoteRef(r.stderr)) {
        // An explicit refspec fetch does not prune a destination when the source branch
        // was deleted. Leaving that stale tracking ref makes the next first push use a
        // force-with-lease expectation for an object the server no longer has, which can
        // never succeed. Missing is a definitive server answer, so mirror it locally.
        registryMissing = runGit(['update-ref', '-d', this.remoteRef], { cwd: this.root }).ok;
        this._invalidate();
      }
      return r.ok;
    };
    if (!localRefLocked) one(sync, 'registry');
    if (integ) one(integ, 'integration');
    return finish(any, any ? 'ok' : 'failed');
  }

  /**
   * Publish the complete registry with an exact lease. append-v1 commits extend the
   * verified remote parent and work with protected branches; legacy rolling snapshots
   * use the same lease/union guard. A changed lease requires a fresh reconcile.
   */
  push(timeoutMs, attempts = 5, opts = {}) {
    // Options may be supplied as the second argument by ordinary callers; keep the numeric
    // retry argument for the internal/testing API that predates it.
    if (attempts && typeof attempts === 'object') { opts = attempts; attempts = 5; }
    if (typeof opts === 'boolean') opts = { hasRemote: opts };
    const claimGuards = Array.isArray(opts.claimGuards)
      ? opts.claimGuards.filter((g) => g && g.path && g.owner)
      : [];
    const claimConflicts = new Map();
    const unverifiedClaims = new Set();
    const inspectClaimGuards = (tip) => {
      if (!claimGuards.length) return;
      // A concurrent writer can defeat reconciliation's local CAS. Verify the
      // immutable outgoing/server snapshot, never a newer unpublished local ref.
      const entries = tip ? this._lsTree(tip) : new Map();
      const records = this._readBlobJsonBatch(claimGuards.flatMap(g => {
        const entry = entries.get(g.path); return entry ? [entry.sha] : [];
      }));
      for (const guard of claimGuards) {
        const entry = entries.get(guard.path);
        const rec = entry ? records.get(entry.sha) : null;
        if (rec && rec.status === 'active' && rec.owner && rec.owner !== guard.owner) {
          claimConflicts.set(guard.path, { path: guard.path, owner: rec.owner });
        } else if (!rec || rec.status !== 'active' || rec.owner !== guard.owner) {
          unverifiedClaims.add(guard.path);
        }
      }
    };
    const guardFailure = () => {
      if (claimConflicts.size) {
        return {
          ok: false,
          reason: 'claim-conflict',
          conflicts: [...claimConflicts.values()],
        };
      }
      return unverifiedClaims.size ? { ok: false, reason: 'verification' } : null;
    };
    const success = (extra = {}, tip = null) => {
      inspectClaimGuards(tip);
      return { ok: true, ...extra, ...guardFailure() };
    };
    const hasRemote = typeof opts.hasRemote === 'boolean' ? opts.hasRemote : this.hasRemote();
    if (!hasRemote) return { ok: false, reason: 'no-remote' };
    const t = timeoutMs != null ? timeoutMs : this.netTimeoutMs;
    // Nothing of ours to publish: skip the network entirely. Two local rev-parse calls
    // replace a ~2s push on every idle poll. `skipped` matters to the caller - a skipped
    // push must not be counted as "the remote is reachable", or an offline machine would
    // look healthy forever and never back off.
    let tip = this.localTip();
    if (!tip) return success({ reason: 'nothing-to-push' });
    let remoteExpected = this.remoteTip();
    let contended = false, lastDetail = '';
    if (tip === remoteExpected) return success({ reason: 'up-to-date', skipped: true }, tip);
    // A different worker or ordinary Fetch can advance the tracking ref after the
    // caller's reconciliation. Bind the outgoing union to the EXACT lease snapshot;
    // using an old local tree with a newer lease silently erased other owners.
    if (this._reconciled !== `${tip}|${remoteExpected}`) {
      tip = this.reconcile({ remoteTip: remoteExpected, captureTip: true }).tip;
    }
    if (!tip) return success({ reason: 'nothing-to-push' });
    if (tip === remoteExpected) {
      return success({ reason: 'up-to-date', skipped: true }, tip);
    }
    let appendOnly = this._appendOnlyRemote === true;
    for (let i = 0; i < attempts; i++) {
      const protocol = this._lsTree(tip).get('settings/registry-protocol.json');
      if (!appendOnly && protocol) {
        const record = this._readBlobJsonBatch([protocol.sha]).get(protocol.sha);
        appendOnly = record?.version === 1 && record?.mode === 'append-v1';
      }
      if (appendOnly && remoteExpected) {
        // Opt-in server protection rejects orphan rewrites. Publish the complete
        // union as a direct child of the EXACT lease, preserving shared history.
        const publication = this._commitTree(this._treeOf(tip), [remoteExpected],
          'connector: registry', [tip, remoteExpected]);
        const cas = this._casLocal(publication, tip);
        if (cas.ok) {
          this._invalidate(); this._reconciled = `${publication}|${remoteExpected}`;
        }
        tip = publication;
      }
      const args = ['push', '--quiet'];
      args.push(`--force-with-lease=${this.remotePushRef}:${remoteExpected || ''}`);
      // Pin the exact object that was inspected. A parallel worker may move localRef
      // while a pre-push hook is running; that newer object needs its own proof/receipt.
      const lfsFree = registryPush.metadataOnly(this, tip, appendOnly ? remoteExpected : null);
      args.push(this.remote, `${tip}:${this.remotePushRef}`);
      const r = runGit(args, { cwd: this.root, timeoutMs: t,
        env: { GIT_LFS_SKIP_PUSH: lfsFree ? '1' : '0' } });
      if (r.ok) {
        // Single-branch clones need not have a fetchspec covering this ref.
        // Never overwrite a tracking ref concurrently advanced by another Fetch.
        try {
          if (this.remoteTip() === remoteExpected) {
            runGit(['update-ref', this.remoteRef, tip, remoteExpected || ''], { cwd: this.root });
          }
        } catch { /* native server acceptance remains true if local bookkeeping fails */ }
        return success({ publishedTip: tip }, tip);
      }
      lastDetail = r.stderr || r.error?.message || '';
      if (r.timedOut) return { ok: false, reason: 'timeout', detail: lastDetail };
      contended = registryPush.leaseConflict(r.stderr);
      // Credentials and branch policy do not improve by re-fetching the same
      // registry five times. Keep the actual refusal for the sign-in/policy UI.
      const forceDenied = !appendOnly && /not allowed to force push|force.push[^\r\n]*protected branch/i.test(r.stderr || '');
      if (forceDenied) { appendOnly = true; this._appendOnlyRemote = true; }
      else if (fetchAccessDenied(r.stderr) || /protected branch|pre-receive hook declined|not allowed.*force push|force push.*not allowed/i.test(r.stderr || '')) {
        return { ok: false, reason: 'rejected', detail: r.stderr };
      }
      // Only a changed lease benefits from fetching/reconciling the same registry.
      // DNS/TLS/local Git failures are not evidence that the server rejected a branch.
      if (!forceDenied && !contended) return { ok: false, reason: 'failed', detail: lastDetail };
      // Lease failed or rejected: pull the other side in, union, and retry.
      this.fetch(t, { hasRemote: true, registryOnly: true });
      remoteExpected = this.remoteTip();
      const merged = this.reconcile({ remoteTip: remoteExpected, captureTip: true });
      // Whole-file conflicts are resolved remote-incumbent-first below. Inspect the
      // reconciled snapshot before retrying so callers get an explicit losing owner,
      // rather than a nominally successful push whose claim silently disappeared.
      inspectClaimGuards(merged.tip);
      // The incumbent is already known. Re-pushing its snapshot cannot acquire our
      // claim and used to spend the hook's remaining deadline on a redundant push.
      const failure = guardFailure();
      if (failure) return failure;
      if (!merged.changed && i > 0 && !contended) {
        return { ok: false, reason: 'rejected', detail: r.stderr, contended };
      }
      tip = merged.tip;
      if (!tip) return success({ reason: 'nothing-to-push' });
    }
    return { ok: false, reason: 'exhausted-retries', contended, detail: lastDetail };
  }

  // ---- reconciliation ----------------------------------------------------

  _treeOf(commit) {
    const resolved = runGit(['rev-parse', `${commit}^{tree}`], { cwd: this.root });
    if (resolved.ok && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(resolved.stdout)) return resolved.stdout;
    // Two failed reads must never compare equal and adopt an incomplete remote.
    const error = new Error('GitStore: registry tree could not be read; its state was preserved');
    error.code = 'COORDINATION_READ_UNVERIFIED';
    error.command = 'rev-parse';
    throw error;
  }

  /**
   * Bring the local registry into agreement with the remote by comparing TREES
   * (the orphan commits have no shared ancestry, so we reason about content only).
   * Produces a new orphan commit with the union of both sides when they differ.
   * Returns { changed: bool }.
   */
  reconcile(options = {}) {
    // A fetch need not change either tip. Keep the immutable snapshot until a real
    // local-ref change; _snapshot checks its tip/stamp before reuse. Dropping it on
    // every idle sync re-read the entire registry and every blob for no new data.
    // Not only at startup. ensureBranch runs once per repo per process, so a registry that
    // breaks while the app is open would stay broken until a restart - and in that state the
    // app reports success while doing nothing: localTip() returns the dead sha, every lock
    // reads as absent, and push() answers "up-to-date". Healing here means the next sync
    // notices. It costs two git calls, and only when a ref is actually present.
    this.healBrokenRefs();
    const local = this.localTip();
    const remote = Object.prototype.hasOwnProperty.call(options, 'remoteTip') ? options.remoteTip : this.remoteTip();
    const result = (changed, tip) => options.captureTip ? { changed, tip } : { changed };
    if (!remote) return result(false, local);
    const adoptRemote = changed => {
      if (local !== remote) {
        const adopted = this._casLocal(remote, local);
        this._invalidate();
        this._reconciled = adopted.ok ? `${remote}|${remote}` : null;
      } else this._reconciled = `${remote}|${remote}`;
      return result(changed, remote);
    };
    // Validate BEFORE every fast path below. In particular, adopting a remote commit into
    // an empty local ref and returning an identical/one-sided tree used to bypass
    // _buildTree(), which is where this check previously lived. A hostile `con`, newline,
    // or traversal path could therefore enter the registry without ever being rebuilt.
    this._assertPortableTree(remote);
    if (local) this._assertPortableTree(local);
    if (!local) {
      this._assertNoFutureRecords(remote);
      return adoptRemote(true);
    }
    // The same two commits produce the same union, so having answered once is having
    // answered. Without this every poll re-ran the whole merge just to conclude that
    // nothing had happened since the previous poll concluded the same thing. Keyed on
    // both tips - a write() moves the local one, a fetch moves the remote one, and
    // either changes the key.
    const pair = `${local}|${remote}`;
    if (this._reconciled === pair) return result(false, local);
    if (local === remote) {
      this._assertNoFutureRecords(remote);
      this._reconciled = pair;
      return result(false, local);
    }
    const localTree = this._treeOf(local);
    const remoteTree = this._treeOf(remote);
    if (localTree === remoteTree) {
      this._assertNoFutureRecords(remote);
      // Equal contents with different orphan IDs must converge on the server ID.
      // Re-pushing equivalent local commits made idle clients bounce the lease forever.
      return adoptRemote(false);
    }
    this._timeResolved = false;
    const unionTree = this._unionTrees(local, remote);
    // A union that leaned on commit time is not a settled answer - clocks move, and the
    // next look at the same pair may legitimately pick the other side. Lock records all
    // carry updatedAt and never take that path; this mainly leaves legacy rules/settings conflicts
    // re-examined, which is what the pre-memo code always did.
    const settled = !this._timeResolved;
    if (unionTree === remoteTree) return adoptRemote(true);
    if (unionTree === localTree) {
      if (settled) this._reconciled = pair;
      return result(false, local);
    }
    const commit = this._commitTree(unionTree, [], 'connector: registry', [local, remote]);
    runGit(['update-ref', this.localRef, commit, local], { cwd: this.root });
    this._invalidate();
    // The new local tip already contains the union with THIS remote tip.
    if (settled) this._reconciled = `${commit}|${remote}`;
    return result(true, commit);
  }

  /** List "<mode> <type> <sha>\t<path>" tree entries recursively for a commit. */
  _lsTree(commit) {
    // Object IDs are immutable; refs are not. Reuse only small, verified complete
    // parses, never a timed-out/partial read or a symbolic revision such as HEAD.
    const immutable = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit || '');
    const cached = immutable && this._treeReads.get(commit);
    if (cached) return new Map(cached.entries);
    const out = runGit(['ls-tree', '-r', '-z', commit], { cwd: this.root, mustSucceed: true }).stdout;
    if (!out) return new Map();
    const map = new Map();
    for (const rec of out.split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) throw new Error('GitStore: invalid registry tree entry');
      const meta = rec.slice(0, tab).split(' ');
      const p = rec.slice(tab + 1);
      if (meta.length !== 3 || !/^[0-7]{6}$/.test(meta[0]) || !/^(?:blob|commit)$/.test(meta[1]) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(meta[2]) || !p)
        throw new Error('GitStore: invalid registry tree entry');
      map.set(p, Object.freeze({ mode: meta[0], type: meta[1], sha: meta[2] }));
    }
    const bytes = [...map.keys()].reduce((total, name) => total + name.length * 2 + 128, 0);
    if (immutable && map.size <= 5000 && bytes <= 2 * 1024 * 1024) {
      while (this._treeReads.size >= 4 || this._treeReadEntries + map.size > 20000 || this._treeReadBytes + bytes > 2 * 1024 * 1024) {
        const first = this._treeReads.keys().next().value;
        const prior = this._treeReads.get(first);
        this._treeReadEntries -= prior.entries.size; this._treeReadBytes -= prior.bytes; this._treeReads.delete(first);
      }
      this._treeReads.set(commit, { entries: new Map(map), bytes }); this._treeReadEntries += map.size; this._treeReadBytes += bytes;
    }
    return map;
  }

  /** Refuse a registry commit containing a path that cannot round-trip on every client. */
  _assertPortableTree(commit) {
    if (!commit || this._portableTrees.has(commit)) return;
    const unsafe = [...this._lsTree(commit).keys()].find((p) => registryPathProblem(p));
    if (unsafe) {
      throw new Error(
        `GitStore.reconcile: refusing non-portable registry path ${JSON.stringify(unsafe)}`
      );
    }
    this._portableTrees.add(commit);
    // The desktop keeps a store alive while the repository is open. Every sync can
    // introduce a new orphan commit; retain a bounded set of immutable verdicts.
    while (this._portableTrees.size > 256) this._portableTrees.delete(this._portableTrees.values().next().value);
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
    // Every timestamp/conflict decision reads immutable blobs from these two trees.
    // Read them together: a per-record cat-file process cost tens of seconds on
    // Windows once a team accumulated hundreds of claims/tombstones.
    const records = this._readBlobJsonBatch([...ta, ...tb]
      .filter(([p]) => p.endsWith('.json')).map(([, entry]) => entry.sha));
    const horizon = Math.floor(Date.now() / 1000) + 5 * 60;
    const rawTimeA = this._commitTime(a);
    const rawTimeB = this._commitTime(b);
    // A forged/faulty far-future commit must not become an immortal LWW winner.
    const timeA = rawTimeA <= horizon ? rawTimeA : 0;
    const timeB = rawTimeB <= horizon ? rawTimeB : 0;
    // A causal write receives a logical commit time greater than the registry tip it
    // observed (see _commitTree). Truly concurrent writes may still have the same time;
    // use the commit id as a stable final tie-break so both machines choose the same side.
    const aNewer = timeA === timeB ? a < b : timeA > timeB;
    const entries = new Map();
    const allPaths = new Set([...ta.keys(), ...tb.keys()]);
    for (const p of allPaths) {
      const ea = ta.get(p);
      const eb = tb.get(p);
      if (ea && !eb) {
        this._assertEntryNotFuture(p, ea, records);
        entries.set(p, ea);
      } else if (eb && !ea) {
        this._assertEntryNotFuture(p, eb, records);
        entries.set(p, eb);
      } else if (ea.sha === eb.sha) {
        this._assertEntryNotFuture(p, ea, records);
        entries.set(p, ea);
      }
      else entries.set(p, this._resolveConflict(p, ea, eb, aNewer, records));
    }
    // This is derived data, not a last-writer-wins document. A newer presence
    // heartbeat can carry an older table even when its JSON union is complete.
    // Rebuild from the selected immutable records so native hooks see that union too.
    const locks = require('./locks');
    if (entries.has(locks.INDEX_PATH)) {
      const view = {
        ttlHours: this.ttlHours,
        listPrefix: prefix => [...entries.keys()].filter(name => name.startsWith(prefix)),
        readVersioned: name => {
          const entry = entries.get(name);
          return { content: entry ? JSON.stringify(records.get(entry.sha) || null) : null, oid: entry?.sha || null };
        },
      };
      const index = locks.locksIndexChange(view, []);
      const body = Buffer.from(index.content, 'utf8');
      // The derived table often already exists on one side. Even rewriting that
      // identical loose blob can wait on a filesystem flush. Native reads verify
      // its presence/type and exact bytes before reusing an existing object ID.
      const candidates = [entries.get(locks.INDEX_PATH), ta.get(locks.INDEX_PATH), tb.get(locks.INDEX_PATH)];
      const inspected = new Set();
      let candidateBodies;
      try { candidateBodies = this._readBlobBatch(candidates.filter(Boolean).map(entry => entry.sha)); }
      catch (error) {
        if (error.code) throw error;
        throw new Error('GitStore: failed to read the complete derived lock index');
      }
      let sha = null;
      for (const existing of candidates) {
        if (!existing || inspected.has(existing.sha)) continue;
        inspected.add(existing.sha);
        const found = candidateBodies.get(existing.sha);
        if (typeof found !== 'string') {
          throw new Error('GitStore: failed to read the complete derived lock index');
        }
        if (Buffer.from(found, 'utf8').equals(body)) { sha = existing.sha; break; }
      }
      if (!sha) sha = runGit(['hash-object', '-w', '--stdin'], {
        cwd: this.root, input: index.content, mustSucceed: true,
      }).stdout.trim();
      entries.set(locks.INDEX_PATH, { mode: '100644', sha });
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
  _resolveConflict(p, ea, eb, aNewer, records) {
    if (p.endsWith('.json')) {
      const ra = records ? records.get(ea.sha) : this._readBlobJson(ea.sha);
      const rb = records ? records.get(eb.sha) : this._readBlobJson(eb.sha);
      // A whole-file claim has one shared store path. If two owners acquired from the
      // same stale snapshot, timestamp LWW let both report success and the later clock
      // silently erased the first. The remote side is the already-serialised incumbent:
      // keep it when acquisitions race. Only an explicit admin override may replace a
      // different active owner after losing the observed-ref lease.
      if (/^locks\/[^/]+\.json$/.test(p) && ra && rb &&
          ra.status === 'active' && rb.status === 'active' &&
          ra.owner && rb.owner && ra.owner !== rb.owner) {
        // A stale takeover is still an ordinary acquisition after its initial fresh
        // lease. If the lease loses to a holder heartbeat, the remote incumbent wins.
        // Only an explicit administrative override may replace it during reconciliation.
        const forced = (r) => r.origin === 'override';
        if (forced(ra) !== forced(rb)) return forced(ra) ? ea : eb;
        return eb;
      }
      // Presence records from 0.31.x predate `updatedAt` and heartbeat with `at` only.
      // A newer legacy active heartbeat must be able to beat an inactive lease tombstone
      // written by a new client; otherwise an upgraded teammate can permanently erase a
      // still-authorised old client from the team roster on every union.
      const recordStamp = (record) => {
        if (!record) return 0;
        const raw = record.updatedAt || (p.startsWith('presence/') ? record.at : null);
        return Math.max(raw ? Date.parse(raw) || 0 : 0, Date.parse(record.identityUpdatedAt || '') || 0);
      };
      let ua = recordStamp(ra);
      let ub = recordStamp(rb);
      // No registry record dated well into the future can be allowed to WIN the merge.
      // A future release tombstone could otherwise mask a genuine active lock forever;
      // a future active claim/presence/queue item could be made impossible to expire.
      // A real record beats one dated past the horizon; two future records use a stable
      // content tie-break until wall time catches up enough to evaluate them normally.
      //
      // The horizon is THIS machine's wall clock, so a clamp is not a settled answer - like
      // commit-time resolution, another machine (or this one a minute later) may clamp
      // differently until real time passes the future date. Flag _timeResolved so reconcile
      // re-examines it instead of memoising a clock-dependent winner as final; it converges
      // for everyone once the date is no longer in the future.
      const horizon = Date.now() + 5 * 60 * 1000;
      const futureA = ua > horizon;
      const futureB = ub > horizon;
      if (futureA || futureB) this._timeResolved = true;
      // Reject the bad-clock/forged side before the legacy-settings fallback below.
      // Merely zeroing it would make a future setting indistinguishable from an honest
      // unstamped legacy setting and could hand the choice back to commit time.
      if (futureA !== futureB) return futureA ? eb : ea;
      if (futureA && futureB) {
        throw new Error(`GitStore.reconcile: refusing two future-dated records at ${JSON.stringify(p)}`);
      }
      // Settings written by deployed pre-upgrade clients have no updatedAt. Treating
      // "missing" as timestamp zero lets an older stamped local copy resurrect over a
      // later legacy write. When either side is unstamped, commit order is the only
      // compatibility signal available; aNewer includes a stable sha tie-break.
      if (p.startsWith('settings/') && (!ua || !ub)) {
        this._timeResolved = true;
        return aNewer ? ea : eb;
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

  /** Timestamp used by LWW records; presence from 0.31.x used `at` only. */
  _entryStamp(p, entry, records) {
    if (!p.endsWith('.json') || !entry) return 0;
    const record = records ? records.get(entry.sha) : this._readBlobJson(entry.sha);
    if (!record) return 0;
    const raw = record.updatedAt || (p.startsWith('presence/') ? record.at : null);
    return Math.max(raw ? Date.parse(raw) || 0 : 0, Date.parse(record.identityUpdatedAt || '') || 0);
  }

  _assertEntryNotFuture(p, entry, records) {
    if (this._entryStamp(p, entry, records) > Date.now() + 5 * 60 * 1000) {
      throw new Error(`GitStore.reconcile: refusing future-dated registry record ${JSON.stringify(p)}`);
    }
  }

  _assertNoFutureRecords(commit) {
    const entries = this._lsTree(commit);
    const records = this._readBlobJsonBatch([...entries]
      .filter(([p]) => p.endsWith('.json')).map(([, entry]) => entry.sha));
    for (const [p, entry] of entries) this._assertEntryNotFuture(p, entry, records);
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

  /** Read many JSON blobs with one git process (owner-set CAS guards can cover hundreds). */
  _readBlobJsonBatch(shas) {
    const out = new Map();
    for (const [sha,raw] of this._readBlobBatch(shas)) {
      try { out.set(sha, JSON.parse(raw)); } catch { out.set(sha, null); }
    }
    return out;
  }

  _readBlobBatch(shas) {
    const wanted = [...new Set((shas || []).filter(Boolean))];
    const out = new Map();
    if (!wanted.length) return out;
    const missing = [];
    for (const sha of wanted) {
      const key = `${this._blobCacheId}:${sha}`, cached = blobReads.get(key);
      if (!cached) missing.push(sha);
      else {
        blobReads.delete(key); blobReads.set(key, cached);
        out.set(sha, cached.raw);
      }
    }
    if (!missing.length) return out;
    const r = runGitBuffer(['cat-file', '--batch'], {
      cwd: this.root,
      input: missing.join('\n') + '\n',
    });
    // A failed/truncated batch is unknown, never an empty registry. In particular,
    // accepting the prefix could hide a future-dated record or an owner-set guard.
    if (!r.ok || !Buffer.isBuffer(r.stdout)) throw new Error('GitStore: failed to read the complete registry JSON batch');
    const buf = r.stdout;
    let off = 0;
    for (const sha of missing) {
      const nl = buf.indexOf(0x0a, off);
      if (nl < 0) throw new Error('GitStore: truncated registry JSON batch header');
      const header = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(buf.subarray(off, nl).toString('ascii'));
      if (!header || header[1] !== sha) throw new Error('GitStore: missing or invalid registry JSON batch object');
      const size = Number(header[2]);
      const start = nl + 1;
      if (!Number.isSafeInteger(size) || size < 0 || size >= buf.length - start || buf[start + size] !== 0x0a) {
        throw new Error('GitStore: truncated registry JSON batch content');
      }
      const raw = buf.subarray(start, start + size).toString('utf8');
      out.set(sha, raw);
      off = start + size + 1;
    }
    if (off !== buf.length) throw new Error('GitStore: unexpected trailing registry JSON batch content');
    // Admit nothing from a partial/malformed batch. Never share an existence proof
    // across stores: another repository may not contain an otherwise identical OID.
    for (const sha of missing) {
      const raw = out.get(sha), key = `${this._blobCacheId}:${sha}`;
      const bytes = raw.length * 2 + key.length * 2 + 96;
      if (bytes > 512 * 1024) continue;
      while (blobReads.size >= 8192 || blobReadBytes + bytes > BLOB_CACHE_BYTES) {
        const first = blobReads.keys().next().value;
        blobReadBytes -= blobReads.get(first).bytes;
        blobReads.delete(first);
      }
      blobReads.set(key, { raw, bytes }); blobReadBytes += bytes;
    }
    return out;
  }

  /** Build a tree object from a Map<path, {mode, sha}> using a temp index. */
  _buildTree(entries) {
    const idx = this._tempIndexPath();
    const env = { GIT_INDEX_FILE: idx };
    try {
      runGit(['read-tree', '--empty'], { cwd: this.root, env, mustSucceed: true });
      // One process for the whole tree, not one per entry. The per-entry form cost a
      // spawn per registry file - measured at 553 processes and ~25 seconds per
      // reconcile on a 500-record registry, which was most of what "Sync locks is slow"
      // meant. --index-info reads every entry from stdin.
      //
      // Sorted, so both machines feed identical input and cannot build different trees
      // from the same two commits when entries collide.
      const paths = [...entries.keys()].sort();
      const unsafe = paths.find((p) => registryPathProblem(p));
      if (unsafe) {
        throw new Error(
          `GitStore._buildTree: refusing a merge that would drop non-portable path ${JSON.stringify(unsafe)}`
        );
      }
      const lines = paths.map((p) => {
        const e = entries.get(p);
        return `${e.mode || '100644'} ${e.sha} 0\t${p}`;
      });
      if (lines.length) {
        runGit(['update-index', '--index-info'], {
          cwd: this.root, env, input: lines.join('\n') + '\n', mustSucceed: true,
        });
      }
      const tree = this._writeTree(env);
      // update-index can silently omit an unrepresentable path. Exact identity also
      // catches an equal-sized replacement of this private index by another writer.
      this._assertWrittenTree(tree, entries);
      return tree;
    } finally {
      // git writes the new index into <file>.lock and renames it. A process killed by a
      // deadline, a quit or a timeout between those two steps leaves the lock behind, and
      // nothing ever removed it: found in the field as eight orphans up to 256 KB each,
      // accumulating in .git for weeks.
      for (const file of [idx, idx + '.lock']) {
        try { fs.unlinkSync(file); } catch { /* ignore */ }
      }
    }
  }

  /** Remove temporary indexes a killed process left behind. Bounded, and never ours. */
  _sweepTempIndexes(maxAgeMs = 60 * 60 * 1000) {
    if (this._sweptTempIndexes) return 0;
    this._sweptTempIndexes = true;
    if (this._gitDir === undefined) this._refFile();
    if (!this._gitDir) return 0;
    let removed = 0;
    try {
      const cutoff = Date.now() - maxAgeMs;
      for (const name of fs.readdirSync(this._gitDir)) {
        if (!/^cc-index-[A-Za-z0-9-]{1,64}(?:\.lock)?$/.test(name) || removed >= 256) continue;
        const file = path.join(this._gitDir, name);
        try {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
          fs.unlinkSync(file);
          removed++;
        } catch { /* in use by another writer: next time */ }
      }
    } catch { /* ignore */ }
    return removed;
  }

  _tempIndexPath() {
    // Some managed Windows installations allow the app to create ordinary files in
    // %TEMP% but prevent git.exe from creating the adjacent lock file used for an
    // alternate index. The repository's own administration directory is necessarily
    // writable whenever update-ref can work, keeps the temporary index off the working
    // tree, and also avoids cross-volume/security-product surprises.
    if (this._gitDir === undefined) this._refFile();
    const base = this._gitDir || os.tmpdir();
    // Worker threads share a PID but have independent module counters. Timestamp + PID
    // + counter can therefore select the SAME index in two lanes; a delayed read-tree
    // can replace another write's base even when its own ref CAS later fails. Random
    // allocation also keeps crash leftovers isolated across process/clock reuse.
    return path.join(base, `cc-index-${crypto.randomUUID()}`);
  }

  /** Require a complete native tree result before inspecting or publishing it. */
  _writeTree(env) {
    return this._writeObject(['write-tree'], { env });
  }

  _writeObject(args, options) {
    const result = runGit(args, { cwd: this.root, ...options });
    if (result.ok && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stdout)) return result.stdout;
    // Preserve the failed step. Passing gitOut's null to ls-tree hid a write
    // timeout behind an unrelated empty-revision error at the shared deadline.
    const error = new Error(`GitStore: ${args[0]} ${result.timedOut ? 'timed out' : 'failed'}; the registry reference was preserved`);
    error.code = result.timedOut ? 'GIT_PROCESS_TIMEOUT' : 'COORDINATION_WRITE_UNVERIFIED';
    error.command = args[0];
    error.gitResult = result;
    throw error;
  }

  /** Verify private index output before a commit can become a CAS/push candidate. */
  _assertWrittenTree(tree, expected) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree || '')) {
      const error = new Error('GitStore: invalid written tree; the registry reference was preserved');
      error.code = 'COORDINATION_WRITE_UNVERIFIED';
      throw error;
    }
    const actual = this._lsTree(tree);
    if (actual.size !== expected.size || [...expected].some(([p, entry]) => {
      const written = actual.get(p);
      return !written || written.sha !== entry.sha || written.mode !== String(entry.mode || '100644');
    })) {
      throw new Error('GitStore: temporary index changed; refusing an incomplete registry tree');
    }
  }

  _commitTree(tree, parents, message, observed = []) {
    const args = ['commit-tree', tree];
    for (const p of parents.filter(Boolean)) args.push('-p', p);
    args.push('-m', message);
    // Git timestamps have one-second resolution. Two machines initialising and then
    // updating RULES.md inside that second used to produce an ambiguous LWW result. Use
    // a Lamport-style second: later than every tip this write observed, while concurrent
    // unseen writes remain deterministic through the commit-id tie-break above.
    const seen = [...new Set([...parents, ...observed].filter(Boolean))];
    const wall = Math.floor(Date.now() / 1000);
    const horizon = wall + 5 * 60;
    const newest = seen.reduce((n, sha) => {
      const t = this._commitTime(sha);
      return t > horizon ? n : Math.max(n, t);
    }, 0);
    const logical = Math.max(wall, newest + 1);
    const date = `${logical} +0000`;
    return this._writeObject(args, {
      env: { ...COMMIT_IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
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
    if (this._preflightRefReads && !process.env.GIT_NAMESPACE) return this._preflightRefPath(this.localRef);
    if (this._refPath === undefined) {
      const gitDir = gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root });
      this._gitDir = gitDir || null;
      this._refPath = gitDir ? path.join(gitDir, ...this.localRef.split('/')) : null;
    }
    return this._refPath;
  }

  /**
   * Cheap change detector for the registry ref: the loose ref file's mtime+size, read
   * with a stat (no process spawn). update-ref always writes a loose ref, so this
   * catches ordinary writes from OTHER processes immediately. It is still only a hint:
   * equal-size replacement plus a restored/coarse timestamp is possible, so _snapshot()
   * never trusts it beyond the short TTL. Returns null when the ref is packed or missing.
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
      // mtime+size is a cheap hint, not an identity: coarse filesystems and an attacker
      // can replace a 41-byte loose ref and restore the same timestamp. Trust the hint
      // only for the short TTL, then read the actual ref SHA.
      if (stamp && this._snap.stamp === stamp && now - this._snap.at < SNAPSHOT_TTL_MS) {
        return this._snap.map;
      }
      // Packed/missing ref: fall back to a short time window.
      if (!stamp && !this._snap.stamp && now - this._snap.at < SNAPSHOT_TTL_MS) return this._snap.map;
    }
    const tip = this.localTip();
    if (!tip) {
      this._snap = { tip: null, at: Date.now(), stamp, map: new Map(), entries: new Map() };
      return this._snap.map;
    }
    if (this._snap && this._snap.tip === tip) {
      this._snap.at = Date.now(); // Same immutable content, validated just now.
      this._snap.stamp = stamp;
      return this._snap.map;
    }
    const entries = this._lsTree(tip);
    const map = new Map();
    const shas = [...new Set([...entries.values()].map((e) => e.sha))];
    if (shas.length) {
      const bySha = this._readBlobBatch(shas);
      for (const [p, e] of entries) {
        const content = bySha.get(e.sha);
        if (p.startsWith('locks/') && p.endsWith('.json')) {
          let record;
          try { record = JSON.parse(content); } catch { throw new Error('GitStore: invalid lock record'); }
          if (!record || typeof record !== 'object' || Array.isArray(record) ||
              (record.status === 'active' && (typeof record.path !== 'string' || !record.path || typeof record.owner !== 'string' || !record.owner)))
            throw new Error('GitStore: invalid lock record');
        }
        if (content != null) map.set(p, content.replace(/\s+$/, '')); // match gitOut's trim
      }
    }
    // Start the short reuse window after validation finishes. Keep the PRE-read
    // ref stamp: a pointer moved during the read must invalidate the next lookup.
    this._snap = { tip, at: Date.now(), stamp, map, entries };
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

  /**
   * Read content together with the tree object id that versions it.
   *
   * A caller can pass the oid back as `expectedOid` on a write. write() checks it inside
   * every compare-and-swap attempt, so a decision made from an old GC snapshot can never
   * overwrite a newer claim that appeared while the decision was being computed.
   */
  readVersioned(storePath) {
    const map = this._snapshot();
    const entry = this._snap && this._snap.entries && this._snap.entries.get(storePath);
    const content = map.get(storePath);
    return {
      content: content === undefined ? null : content,
      oid: entry && entry.sha ? entry.sha : null,
    };
  }

  /** Last observed server copy contains this exact record (local read only). */
  publishedRecords() {
    const remote = this.remoteTip();
    if (!remote) return new Set();
    this._snapshot();
    if (remote === this._snap?.tip) return new Set(this._snap.map.keys());
    if (!this._publicationEntries || this._publicationEntries.tip !== remote) {
      this._publicationEntries = { tip: remote, entries: this._lsTree(remote) };
    }
    const result = new Set();
    for (const [p, entry] of this._snap.entries) {
      if (this._publicationEntries.entries.get(p)?.sha === entry.sha) result.add(p);
    }
    return result;
  }

  /** Tip backing the current coherent snapshot, for whole-decision CAS guards. */
  captureSnapshotTip() {
    this._snapshot();
    return this._snap ? this._snap.tip : null;
  }

  /**
   * Capture the exact set of JSON records owned by `owner` under the supplied prefixes.
   *
   * This is a predicate/set guard, not just a list of paths the caller already knows.
   * Access-lease retirement uses it so a brand-new or re-owned lock path created after
   * the stale-owner snapshot is visible on the next ref-CAS attempt and cancels the WHOLE
   * retirement. A list of expected OIDs alone cannot notice a path that did not exist yet.
   */
  captureOwnerRecordSet(owner, prefixes) {
    const map = this._snapshot();
    const wanted = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean);
    const entries = [];
    for (const [p, content] of map) {
      if (!wanted.some((prefix) => p.startsWith(prefix))) continue;
      let record = null;
      try { record = JSON.parse(content); } catch { /* a corrupt record is not activity */ }
      if (!record || record.owner !== owner) continue;
      const entry = this._snap && this._snap.entries && this._snap.entries.get(p);
      entries.push({ path: p, oid: entry && entry.sha ? entry.sha : null });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { owner, prefixes: wanted, entries };
  }

  /** List store paths under a prefix (e.g. "locks/"). */
  listPrefix(prefix) {
    const out = [];
    for (const p of this._snapshot().keys()) if (p.startsWith(prefix)) out.push(p);
    return out;
  }

  /**
   * One pack, or hundreds of loose objects.
   *
   * This used to refuse the pack path above 32 packs, which sent a large batch to
   * `hash-object -w` instead: one new loose file per record, 50+ ms each on Windows, in
   * exactly the repositories whose object store was already too big to maintain. Field
   * state when that was measured: two projects with roughly 1.2M and 2.2M loose objects,
   * holding 71 and 32 packs - both permanently in the loose-object mode, each write
   * making the next one slower. A pack is one file and Git reads many of them through a
   * multi-pack index; loose objects are what made those stores unmaintainable. The
   * ceiling stays only as a guard against unbounded growth where maintenance never runs.
   */
  _canPackBlobs() {
    try {
      if (this._packDir === undefined) {
        // --git-path honours worktree/common directories and GIT_OBJECT_DIRECTORY.
        // Resolved once per store: this is asked on every sizeable registry write.
        const result = runGit(['rev-parse', '--git-path', 'objects/pack'], { cwd: this.root });
        this._packDir = result.ok && result.stdout ? path.resolve(this.root, result.stdout) : null;
      }
      if (!this._packDir) return false;
      return fs.readdirSync(this._packDir).filter((name) => name.endsWith('.pack')).length < PACK_FILE_LIMIT;
    } catch { return false; }
  }

  /** Store raw blobs without changing any ref; the caller still owns tree/ref CAS. */
  _writeBlobBatch(writes) {
    if (!writes.length) return [];
    if (writes.some((write) => typeof write.content !== 'string' && !ArrayBuffer.isView(write.content))) {
      throw new Error('GitStore.write: registry blob content must be text or bytes');
    }
    if (writes.length === 1) {
      return [gitOut(['hash-object', '-w', '--stdin'], {
        cwd: this.root, input: writes[0].content, mustSucceed: true,
      })];
    }
    // On Windows each loose-object creation can cost 50+ ms. A 300-claim batch
    // spent 16 seconds in hash-object even though it already used one Git process.
    // A blob-only fast-import writes one pack and no branch, commit, tree or index.
    // Exact byte-counted data prevents registry text from becoming import commands.
    const streamLimit = 16 * 1024 * 1024;
    let bytes = 5; // final done command
    if (writes.length >= 64) {
      for (const write of writes) {
        bytes += Buffer.byteLength(write.content) + 128; // bounded command/framing overhead
        if (bytes > streamLimit) break;
      }
    }
    if (writes.length >= 64 && bytes <= streamLimit && this._canPackBlobs()) {
      const chunks = [];
      for (const [i, write] of writes.entries()) {
        const content = typeof write.content === 'string' ? Buffer.from(write.content)
          : Buffer.from(write.content.buffer, write.content.byteOffset, write.content.byteLength);
        chunks.push(Buffer.from(`blob\nmark :${i + 1}\ndata ${content.length}\n`), content,
          Buffer.from(`\nget-mark :${i + 1}\n`));
      }
      chunks.push(Buffer.from('done\n'));
      const result = runGit(['-c', 'fastimport.unpackLimit=0', 'fast-import', '--quiet', '--done'], {
        cwd: this.root, input: Buffer.concat(chunks), mustSucceed: true,
      });
      return result.stdout.split('\n').map((sha) => sha.trim()).filter(Boolean);
    }
    // Keep large payloads streaming via files instead of building an unbounded
    // import buffer. Small batches keep ordinary loose objects to avoid tiny packs.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcstore-'));
    try {
      const files = writes.map((write, i) => {
        const file = path.join(tmpDir, String(i));
        fs.writeFileSync(file, write.content);
        return file;
      });
      const result = runGit(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
        cwd: this.root, input: files.join('\n') + '\n', mustSucceed: true,
      });
      return result.stdout.split('\n').map((sha) => sha.trim()).filter(Boolean);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ---- writes ------------------------------------------------------------

  /**
   * Apply a batch of changes to the store as one commit, updating the local ref
   * with compare-and-swap so concurrent writers on the same machine can't lose data.
   * changes: Array<{ path, content } | { path, remove:true }>, optionally with
   * `expectedTip` for the snapshot backing an entire decision,
   * `expectedOid` for a compare-and-swap guard on that individual record,
   * `expectedOids: [{path, oid}]` for a multi-record decision guard, and/or
   * `expectedOwnerSets` containing snapshots returned by captureOwnerRecordSet().
   * Returns the new commit sha, or `{sha, applied, skipped}` with `details:true`.
   */
  write(changes, message, options = {}) {
    const requested = Array.isArray(changes) ? changes.slice() : [];
    const detailed = !!(options && options.details);
    this._invalidate();
    // A stale <ref>.lock makes every update-ref fail. Detect it before hashing and
    // committing a large batch, otherwise each background pass redoes all of that work.
    this._ensureLocalRefUnlocked();
    this._sweepTempIndexes();
    for (let attempt = 0; attempt < 8; attempt++) {
      const tip = this.localTip(); // may be null on first ever write
      // Record-level guards close the gap between a GC decision and this write. They are
      // checked AGAIN on every ref-CAS retry: if another process replaces claim X with a new
      // claim Y, the failed ref CAS moves us to Y's tip and its different blob oid causes the
      // stale tombstone for X to be skipped. One ls-tree covers the whole guarded batch.
      const ownerSetGuards = requested.flatMap((ch) =>
        Array.isArray(ch.expectedOwnerSets) ? ch.expectedOwnerSets : []);
      let guardedEntries = null;
      if (requested.some((ch) =>
        Object.prototype.hasOwnProperty.call(ch, 'expectedOid') ||
        (Array.isArray(ch.expectedOids) && ch.expectedOids.length) ||
        (Array.isArray(ch.expectedOwnerSets) && ch.expectedOwnerSets.length))) {
        guardedEntries = tip ? this._lsTree(tip) : new Map();
      }
      // Build one parsed view for every owner-set guard in this attempt. The descriptor
      // deliberately selects records by JSON owner rather than by known paths: whole-file
      // locks are keyed only by file, so a newly claimed path cannot be predicted from the
      // stale-owner snapshot. cat-file --batch keeps this at one Git process even for a
      // large registry.
      let guardedOwnerRecords = [];
      if (ownerSetGuards.length) {
        const prefixes = [...new Set(ownerSetGuards.flatMap((set) =>
          Array.isArray(set && set.prefixes) ? set.prefixes : []))].filter(Boolean);
        const candidates = [...(guardedEntries || new Map())]
          .filter(([p]) => prefixes.some((prefix) => p.startsWith(prefix)));
        const parsed = this._readBlobJsonBatch(candidates.map(([, entry]) => entry && entry.sha));
        guardedOwnerRecords = candidates.map(([p, entry]) => ({
          path: p,
          oid: entry && entry.sha ? entry.sha : null,
          record: entry && entry.sha ? parsed.get(entry.sha) : null,
        }));
      }
      const ownerSetMatches = new Map();
      const matchesOwnerSet = (set) => {
        if (ownerSetMatches.has(set)) return ownerSetMatches.get(set);
        const prefixes = Array.isArray(set && set.prefixes) ? set.prefixes.filter(Boolean) : [];
        if (!set || !set.owner || !prefixes.length || !Array.isArray(set.entries)) {
          ownerSetMatches.set(set, false);
          return false;
        }
        const expected = new Map(set.entries
          .filter((entry) => entry && entry.path)
          .map((entry) => [entry.path, entry.oid || null]));
        const current = new Map(guardedOwnerRecords
          .filter((entry) => entry.record && entry.record.owner === set.owner &&
            prefixes.some((prefix) => entry.path.startsWith(prefix)))
          .map((entry) => [entry.path, entry.oid]));
        const matches = expected.size === current.size &&
          [...expected].every(([p, oid]) => current.get(p) === oid);
        ownerSetMatches.set(set, matches);
        return matches;
      };
      const active = [];
      const skipped = [];
      for (const ch of requested) {
        if (Object.prototype.hasOwnProperty.call(ch, 'expectedTip') && tip !== ch.expectedTip) {
          skipped.push(ch.path);
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(ch, 'expectedOid')) {
          const entry = guardedEntries && guardedEntries.get(ch.path);
          const currentOid = entry && entry.sha ? entry.sha : null;
          if (currentOid !== ch.expectedOid) { skipped.push(ch.path); continue; }
        }
        let relatedChanged = false;
        for (const expected of Array.isArray(ch.expectedOids) ? ch.expectedOids : []) {
          if (!expected || !expected.path) continue;
          const entry = guardedEntries && guardedEntries.get(expected.path);
          const currentOid = entry && entry.sha ? entry.sha : null;
          if (currentOid !== expected.oid) { relatedChanged = true; break; }
        }
        if (!relatedChanged) {
          for (const expectedSet of Array.isArray(ch.expectedOwnerSets) ? ch.expectedOwnerSets : []) {
            if (!matchesOwnerSet(expectedSet)) { relatedChanged = true; break; }
          }
        }
        if (relatedChanged) { skipped.push(ch.path); continue; }
        active.push(ch);
      }
      if (!active.length) {
        const result = { sha: tip, applied: [], skipped };
        return detailed ? result : tip;
      }

      // A domain on top of this store may need to keep a derived file in step with what is
      // being written. Augment AFTER filtering guards and on every retry, so the derived
      // index describes the actual new tip rather than a stale tombstone that was skipped.
      let attemptChanges = active;
      if (typeof this.augment === 'function') {
        try { attemptChanges = this.augment(active) || active; } catch { /* never block a write */ }
      }
      const unsafe = attemptChanges.find((ch) => registryPathProblem(ch && ch.path));
      if (unsafe) {
        throw new Error(`GitStore.write: unsafe registry path ${JSON.stringify(unsafe.path)}`);
      }

      const idx = this._tempIndexPath();
      const env = { GIT_INDEX_FILE: idx };
      const expectedEntries = tip ? this._lsTree(tip) : new Map();
      try {
        if (tip) runGit(['read-tree', tip], { cwd: this.root, env, mustSucceed: true });
        else runGit(['read-tree', '--empty'], { cwd: this.root, env, mustSucceed: true });

        // One blob batch plus one index update, irrespective of record count. The
        // blob writer creates no refs; guarded tree publication below is unchanged.
        const writes = attemptChanges.filter((ch) => !ch.remove);
        let shas = [];
        if (writes.length) {
          shas = this._writeBlobBatch(writes);
          if (shas.length !== writes.length || shas.some((sha) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha))) {
            throw new Error(`GitStore.write: hashed ${shas.length} of ${writes.length} blobs`);
          }
        }
        if (attemptChanges.length) {
          const lines = [];
          let w = 0;
          for (const ch of attemptChanges) {
            if (ch.remove) {
              lines.push(`0 0000000000000000000000000000000000000000\t${ch.path}`);
              expectedEntries.delete(ch.path);
            } else {
              const sha = shas[w++];
              lines.push(`100644 ${sha} 0\t${ch.path}`);
              expectedEntries.set(ch.path, { mode: '100644', sha });
            }
          }
          runGit(['update-index', '--index-info'], {
            cwd: this.root,
            env,
            input: lines.join('\n') + '\n',
            mustSucceed: true,
          });
        }

        const tree = this._writeTree(env);
        this._assertWrittenTree(tree, expectedEntries);
        // Orphan commit: no parent -> the registry never accumulates history.
        const commit = this._commitTree(tree, [], message, [tip]);
        // Carry the exact observed lease through deliberate local edits. Re-merging
        // against that same already-observed snapshot would undo a valid handoff.
        // A concurrent Fetch changes the lease and invalidates this proof at push.
        const observedRemote = this.remoteTip();
        const observed = tip === observedRemote || this._reconciled === `${tip}|${observedRemote}`;

        // Compare-and-swap: only move the ref if it still points at `tip`
        // (empty oldvalue = "must not exist yet" for the first-ever write).
        const cas = this._casLocal(commit, tip);
        if (cas.ok) {
          this._invalidate(); // the very next read must see what we just wrote
          this._reconciled = observed ? `${commit}|${observedRemote}` : null;
          const result = { sha: commit, applied: active.map((ch) => ch.path), skipped };
          return detailed ? result : commit;
        }
        if (registryLockFileExists(cas.stderr, this.localRef)) {
          localLockedAt.delete(this.root);
          this._ensureLocalRefUnlocked();
        }
        // Someone else moved the ref; retry on the new tip.
        this._invalidate();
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
        this._casLocal(seed, null);
      } else {
        const emptyTree = gitOut(['hash-object', '-t', 'tree', '--stdin', '-w'], {
          cwd: this.root,
          input: '',
        });
        const commit = this._commitTree(emptyTree, [], 'connector: registry');
        this._casLocal(commit, null);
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
      const orphan = this._commitTree(this._treeOf(tip), [], 'connector: registry', [tip]);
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
    if (!this.localTip()) this._casLocal(legacy, null);
    // Don't delete a branch that is currently checked out.
    const head = gitOut(['symbolic-ref', '--quiet', 'HEAD'], { cwd: this.root });
    if (head !== this.legacyLocalRef) {
      runGit(['update-ref', '-d', this.legacyLocalRef, legacy], { cwd: this.root });
    }
  }
}

module.exports = { GitStore, fetchAccessDenied, fetchMissingRemoteRef, PACK_FILE_LIMIT };
