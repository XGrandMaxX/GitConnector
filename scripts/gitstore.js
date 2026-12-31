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
const { runGit, gitOut, runGitBuffer, loosePointer, remoteUrl } = require('./util');
const registryPush = require('./registry-push');
const registryObjects = require('./registry-objects');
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
// Sized for a whole busy registry: below that every sync read all of it from disk again.
const BLOB_CACHE_BYTES = 32 * 1024 * 1024;
const BLOB_CACHE_RECORDS = 32768;
// Few enough misses to look for them as single files before starting a Git process.
const LOOSE_READ_LIMIT = 64;
const HOUR_MS = 60 * 60 * 1000;
// A release must outlive every stale copy of the claim it retired; copies stop counting
// after one ttl. A delivery receipt protects a checkout that has not pulled for two weeks.
const RELEASE_KEEP_MS = 3 * 24 * HOUR_MS, RECEIPT_KEEP_MS = 14 * 24 * HOUR_MS;
const PRUNE_EVERY_MS = HOUR_MS;
// folder -> time of the last damage check, so a persistent fault cannot repeat it in a loop.
const repairedAt = new Map();
const REPAIR_RETRY_MS = 10 * 60 * 1000;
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

const COMMIT_AUTHOR = 'claude-connector <connector@claude.invalid>';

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
    this._commitFacts = new Map();
    this._treeRows = new Map();
    this._builtTree = null;
    this._prunedAt = 0;
    this._looseRefPaths = new Map();
  }

  // ---- ref helpers -------------------------------------------------------

  _looseRefPath(ref) {
    if (!this._looseRefPaths.has(ref)) {
      // Ask Git once: linked worktrees, common dirs and repository environment
      // overrides must use Git's actual path, not an assumed root/.git layout.
      const refs = [this.localRef, this.remoteRef];
      if (refs.includes(ref) && refs.every(validRefName)) {
        const resolved = gitOut(['rev-parse', ...[...refs, 'objects'].flatMap(name => ['--git-path', name])], { cwd: this.root });
        const paths = String(resolved || '').split(/\r?\n/);
        if (paths.length === refs.length + 1 && paths.every(Boolean)) {
          refs.forEach((name, index) => this._looseRefPaths.set(name, path.resolve(this.root, paths[index])));
          this._objectsPath = path.resolve(this.root, paths[refs.length]);
        }
      }
      if (!this._looseRefPaths.has(ref)) {
        const resolved = gitOut(['rev-parse', '--git-path', ref], { cwd: this.root });
        // A failed answer is not remembered: a store lives as long as the repository is open.
        if (!resolved) return null;
        this._looseRefPaths.set(ref, path.resolve(this.root, resolved));
      }
    }
    return this._looseRefPaths.get(ref);
  }

  // ---- object folder -----------------------------------------------------

  /** Where registry objects are written; see registry-objects.js for why it is separate. */
  _objects() {
    if (this._objectStore && fs.existsSync(path.join(this._objectStore.folder, 'pack'))) return this._objectStore;
    if (!this._objectsPath) this._looseRefPath(this.localRef);
    if (!this._objectsPath) {
      const resolved = gitOut(['rev-parse', '--git-path', 'objects'], { cwd: this.root });
      if (!resolved) throw this._writeError(null);
      this._objectsPath = path.resolve(this.root, resolved);
    }
    return this._objectStore = registryObjects.open(this._objectsPath);
  }

  _writeError(cause) {
    const error = new Error('GitStore: registry objects could not be saved' + (cause?.code ? ` (${cause.code})` : '') +
      '; the registry reference was preserved');
    error.code = 'COORDINATION_WRITE_UNVERIFIED';
    if (cause) error.cause = cause;
    return error;
  }

  _algorithm() {
    if (!this._hashName) {
      // A brand new repository has no registry id to measure yet.
      const id = gitOut(['hash-object', '-t', 'tree', '--stdin'], { cwd: this.root, input: '' }) || '';
      if (id.length !== 40 && id.length !== 64) throw this._writeError(null);
      this._hashName = id.length === 64 ? 'sha256' : 'sha1';
    }
    return this._hashName;
  }

  _writeObject(type, content) {
    const algorithm = this._algorithm(), objects = this._objects();
    try { return objects.write(algorithm, type, content); }
    catch (cause) { throw this._writeError(cause); }
  }

  /** Bytes of one object straight from the registry folder, or null: then Git answers. */
  _looseObject(id, type) {
    if (!this._objectStore && this._objectsPath) this._objectStore = registryObjects.existing(this._objectsPath);
    const found = this._objectStore ? this._objectStore.read(id.length === 64 ? 'sha256' : 'sha1', id) : null;
    return found && found.type === type ? found.body : null;
  }

  /**
   * The registry refs keep no journal. Git records every move of a remote-tracking ref, and
   * each line of that journal kept one complete dead registry on disk for months: 7859 of
   * them in ten days in one real project, which is what its cleanup could never get through.
   */
  _dropRefLogs() {
    for (const ref of [this.localRef, this.remoteRef]) {
      const name = path.join(...ref.split('/')), file = validRefName(ref) && this._looseRefPath(ref);
      if (!file || !file.endsWith(path.sep + name)) continue;
      try { fs.rmSync(path.join(file.slice(0, -name.length), 'logs', name), { force: true }); } catch { /* being appended to: next time */ }
    }
  }

  /**
   * Bring the registry back after a crash left damaged objects behind.
   *
   * Only for a failed READ, never for a timeout, and never twice in a row. Damaged files are
   * set aside; a ref whose snapshot is still incomplete is dropped so that the next fetch
   * downloads it again. Returns true when something changed and the caller should retry.
   */
  _repairObjects(error) {
    if (!/could not be (?:read|verified)|registry JSON batch|derived lock index|git (?:ls-tree|rev-list|cat-file)|registry tree entry/i.test(error?.message || '') ||
        error.code === 'GIT_PROCESS_TIMEOUT' || error.gitResult?.timedOut) return false;
    let objects;
    try { objects = this._objects(); } catch { return false; }
    const last = repairedAt.get(objects.folder);
    if (!objects.separate || (last && Date.now() - last < REPAIR_RETRY_MS)) return false;
    repairedAt.set(objects.folder, Date.now());
    const damaged = objects.repair(this._algorithm());
    const complete = tip => {
      const walk = runGit(['rev-list', '--objects', '--quiet', tip], { cwd: this.root });
      if (walk.ok) return true;
      // An unanswered question is not proof of loss.
      return !/missing|bad object|bad tree|corrupt|unable to (?:read|parse|unpack)|could not (?:read|parse)|not a valid/i.test(walk.stderr || '') || !!walk.error;
    };
    const dropped = [];
    const remote = this.remoteTip(), remoteWhole = !!remote && complete(remote);
    if (remote && !remoteWhole && runGit(['update-ref', '--no-deref', '-d', this.remoteRef, remote], { cwd: this.root }).ok) dropped.push(this.remoteRef);
    const local = this.localTip();
    if (local && !complete(local)) {
      const args = remoteWhole ? ['update-ref', this.localRef, remote, local] : ['update-ref', '--no-deref', '-d', this.localRef, local];
      if (runGit(args, { cwd: this.root, env: registryObjects.quietEnvironment() }).ok) dropped.push(this.localRef);
    }
    if (!damaged && !dropped.length) return false;
    this.lastRepair = { ...(this.lastRepair || {}), what: 'registry-objects', damaged, refs: dropped };
    this._treeReads.clear(); this._treeReadEntries = 0; this._commitFacts.clear(); this._treeRows.clear();
    this._reconciled = null; this._invalidate();
    return true;
  }

  /** Fold the registry folder when it has grown. Local work only; safe to call any time. */
  compact(options = {}) {
    try { return this._objects().compact(this.root, { algorithm: this._algorithm(), branch: this.branch, ...options }); }
    catch { return null; }
  }

  _rev(ref) {
    if (!process.env.GIT_NAMESPACE && (ref === this.localRef || ref === this.remoteRef) && validRefName(ref)) {
      // Read the live pointer EVERY time, never an mtime hint or a cached SHA.
      // Symbolic/packed/reftable refs and unusual files retain Git's parser.
      const loose = loosePointer(this._looseRefPath(ref));
      if (loose) { this._hashName = loose.length === 64 ? 'sha256' : 'sha1'; return loose; }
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
    const gitDir = this._absoluteGitDir();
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
      if (this._looseObject(named, 'commit') || runGit(['cat-file', '-e', `${named}^{commit}`], { cwd: this.root }).ok) {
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
    return runGit(['update-ref', this.localRef, commit, expected || ''], { cwd: this.root, env: registryObjects.quietEnvironment() });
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
    return !!remoteUrl(this.root, this.remote);
  }

  // ---- network -----------------------------------------------------------

  /** Kept as a method so the failure/retry policy can be tested without touching a server. */
  _runFetch(argv, opts) {
    return runFetch(argv, opts);
  }

  _runRemoteProbe(names, timeoutMs) {
    return runGit(['ls-remote', '--refs', '--', this.remote, ...names], { cwd: this.root, timeoutMs });
  }

  /**
   * Refresh the sync branch + integration branch.
   *
   * Asks the server once where both branches are and downloads only what moved, each into its
   * own place: registry objects into the registry folder, the team's work into the project.
   * An idle poll is therefore one question, with nothing unpacked or written.
   * Returns true when the server answered with at least one of them (proof that repository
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
    const branches = [{ kind: 'registry', name: this.remotePushRef, ref: this.remoteRef, spec: `+${this.branch}:${this.remoteRef}` }];
    // AI preflight only needs current claims, never a potentially huge game history.
    if (!opts.registryOnly && this.integrationBranch) {
      const ref = `refs/remotes/${this.remote}/${this.integrationBranch}`;
      branches.push({ kind: 'integration', name: `refs/heads/${this.integrationBranch}`, ref, spec: `+${this.integrationBranch}:${ref}` });
    }
    const tried = [];
    const fetched = { registry: false, integration: false };
    let registryVerified = false, registryTip = null, registryMissing = false, localRefLocked = false, moved = false;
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
        registryFetched: fetched.registry,
        registryVerified,
        registryTip,
        registryMissing,
        integrationFetched: fetched.integration,
        // The server answered and holds exactly what this computer already has.
        unchanged: accessProven && !moved && !registryMissing,
        reason: authenticationRequired ? 'authentication-required' : accessDenied ? 'access-denied' : localRefLocked ? 'local-ref-lock' : reason,
        accessDenied,
        authenticationRequired,
        detail,
      };
      return accessProven;
    };
    const download = branch => {
      let recoveryAttempted = false;
      moved = true;
      const attempt = () => {
        const run = () => {
          const r = this._runFetch([this.remote, branch.spec], { cwd: this.root, timeoutMs: t,
            ...(branch.kind === 'registry' ? { env: this._objects().environment() } : {}) });
          tried.push(r);
          return r;
        };
        let r = run();
        const locked = () => !r.ok && registryLockFileExists(r.stderr, this.remoteRef);
        if (locked() && !recoveryAttempted) {
          recoveryAttempted = true;
          const recovered = refLockRecovery.recoverRegistryRefLock(this.root, this.remoteRef, { runGit });
          // Never use the old lock's bytes as proof. Only a successful new fetch
          // can grant access; normal reconciliation still enforces foreign claims.
          if (recovered.ok) r = run();
        }
        localRefLocked = locked();
        return r;
      };
      if (branch.kind === 'registry') this._dropRefLogs();
      let r = attempt();
      // Somebody else moved the same remote-tracking ref between git reading it and
      // writing it. Somebody else is the desktop app's Fetch button, or a Claude Code
      // hook in its own process - nothing an in-process lock can reach. Nothing is
      // damaged either way; the loser simply read a stale value. One more go.
      if (!r.ok && !localRefLocked && fetchRefLockFailure(r.stderr)) r = attempt();
      // Git cannot even ask for a new copy while ours is damaged (a power cut): set it aside.
      if (!r.ok && branch.kind === 'registry' && /corrupt|bad object|is empty|unable to (?:read|unpack|parse)|missing (?:blob|tree|commit)/i.test(r.stderr || '') &&
          this._repairObjects(new Error('registry objects could not be read'))) r = attempt();
      return r;
    };
    if (opts.registryOnly && !opts.verifyUnchanged) {
      // Somebody is about to decide about a file and wants the newest list, moved or not. One
      // request answers that; asking first and downloading second would make an edit wait twice.
      const r = download(branches[0]);
      fetched.registry = r.ok;
      if (!r.ok && fetchMissingRemoteRef(r.stderr)) registryMissing = this._forgetRemoteTip();
      return finish(r.ok, r.ok ? 'ok' : 'failed');
    }
    const probe = this._runRemoteProbe(branches.map(branch => branch.name), t); tried.push(probe);
    if (!probe.ok) return finish(false, 'failed');
    const advertised = new Map();
    for (const line of String(probe.stdout || '').trim().split(/\r?\n/).filter(Boolean)) {
      const row = /^([a-f0-9]{40}|[a-f0-9]{64})\t([^\r\n\t]+)$/.exec(line);
      if (!row || advertised.has(row[2])) throw new Error('GitStore: invalid registry advertisement');
      // Git matches the end of a name: another branch's folder may answer as well.
      advertised.set(row[2], row[1]);
    }
    let any = false;
    for (const branch of branches) {
      const tip = advertised.get(branch.name);
      if (!tip) {
        // Fetching one branch does not prune its local copy when the server lost it. Leaving
        // that stale tracking ref makes the next first push use a lease for an object the
        // server no longer has, which can never succeed. Missing is a definitive answer.
        if (branch.kind === 'registry') registryMissing = this._forgetRemoteTip();
        continue;
      }
      if (this._trackingTip(branch, tip)) {
        any = true;
        // A caller that asked only for proof is told "unchanged", not "downloaded".
        if (branch.kind === 'registry') { registryVerified = true; registryTip = tip; }
        if (branch.kind !== 'registry' || !opts.verifyUnchanged) fetched[branch.kind] = true;
        continue;
      }
      const r = download(branch);
      if (r.ok) { any = true; fetched[branch.kind] = true; }
      else if (branch.kind === 'registry' && fetchMissingRemoteRef(r.stderr)) registryMissing = this._forgetRemoteTip();
      // The server has just answered, so a branch that could not be saved is a local or a
      // passing fault. A dead connection or a refusal applies to the other branch too.
      else if (!fetchMissingRemoteRef(r.stderr) && !fetchRefLockFailure(r.stderr)) return finish(any, any ? 'ok' : 'failed');
    }
    return finish(any, any ? (registryVerified && opts.verifyUnchanged ? 'registry-tip-verified' : 'ok') : 'failed');
  }

  _forgetRemoteTip() {
    const removed = runGit(['update-ref', '-d', this.remoteRef], { cwd: this.root }).ok;
    this._invalidate();
    return removed;
  }

  /** Does our copy of a server branch already stand at `tip`, with its commit really here? */
  _trackingTip(branch, tip) {
    if (branch.kind === 'registry') {
      if (this.remoteTip() !== tip) return false;
      return !!this._looseObject(tip, 'commit') || runGit(['cat-file', '-e', `${tip}^{commit}`], { cwd: this.root }).ok;
    }
    return validRefName(branch.ref) && gitOut(['rev-parse', '--verify', '--quiet', branch.ref + '^{commit}'], { cwd: this.root }) === tip;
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
      // Opt-in server protection rejects orphan rewrites. Publish the complete
      // union as a direct child of the EXACT lease, preserving shared history.
      const parent = !remoteExpected ? null : appendOnly ? remoteExpected : this._sharedBase(tip, remoteExpected);
      if (this._treeOf(tip) && this._commitInfo(tip).parents.join() !== (parent || '')) {
        const publication = this._commitTree(this._treeOf(tip), [parent],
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
      const lfsFree = registryPush.metadataOnly(this, tip, parent);
      args.push(this.remote, `${tip}:${this.remotePushRef}`);
      const r = runGit(args, { cwd: this.root, timeoutMs: t,
        env: { ...registryObjects.quietEnvironment(), GIT_LFS_SKIP_PUSH: lfsFree ? '1' : '0' } });
      if (r.ok) {
        // Single-branch clones need not have a fetchspec covering this ref.
        // Never overwrite a tracking ref concurrently advanced by another Fetch.
        try {
          if (this.remoteTip() === remoteExpected) {
            runGit(['update-ref', this.remoteRef, tip, remoteExpected || ''], { cwd: this.root, env: registryObjects.quietEnvironment() });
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

  /**
   * The complete snapshot a publication is described against, or null to publish a new one.
   *
   * Unrelated snapshots share nothing in Git's eyes: every push and every fetch carried the
   * whole registry, about a megabyte in a busy project, for one changed claim. Snapshots with
   * a common parent travel as the difference to it. The parent itself never has a parent, so
   * the registry still keeps no history: at most two commits are reachable at any time.
   */
  _sharedBase(tip, remoteTip) {
    const remote = this._commitInfo(remoteTip);
    if (!remote || remote.parents.length > 1) return null;
    const base = remote.parents[0] || remoteTip;
    try {
      if (base !== remoteTip && this._commitInfo(base)?.parents.length !== 0) return null;
      const old = this._lsTree(base), next = this._lsTree(tip);
      let changed = 0;
      for (const [p, entry] of next) if (old.get(p)?.sha !== entry.sha) changed++;
      return changed <= Math.max(200, next.size / 4) ? base : null;
    } catch { return null; }
  }

  // ---- reconciliation ----------------------------------------------------

  /** An answer about one exact commit id never changes; failures and symbolic names are not kept. */
  _immutable(kind, commit, value) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit || '')) return value;
    const key = `${kind} ${commit}`;
    if (value === undefined) return this._commitFacts.get(key);
    this._commitFacts.set(key, value);
    while (this._commitFacts.size > 256) this._commitFacts.delete(this._commitFacts.keys().next().value);
    return value;
  }

  /** Tree, parents and time of a commit, from our folder or from one Git process. */
  _commitInfo(commit) {
    const known = this._immutable('info', commit);
    if (known) return known;
    let body = this._looseObject(commit || '', 'commit');
    if (!body) {
      const result = runGitBuffer(['cat-file', 'commit', commit], { cwd: this.root });
      if (!result.ok) return null;
      body = result.stdout;
    }
    const head = body.toString('utf8').split('\n\n', 1)[0];
    const tree = /^tree ([a-f0-9]{40}|[a-f0-9]{64})$/m.exec(head), time = /^committer .* (\d+) [+-]\d{4}$/m.exec(head);
    if (!tree) return null;
    return this._immutable('info', commit, { tree: tree[1], time: time ? Number(time[1]) : 0,
      parents: [...head.matchAll(/^parent ([a-f0-9]+)$/gm)].map(match => match[1]) });
  }

  _treeOf(commit) {
    const info = this._commitInfo(commit);
    if (info) return info.tree;
    // Two failed reads must never compare equal and adopt an incomplete remote.
    const error = new Error('GitStore: registry tree could not be read; its state was preserved');
    error.code = 'COORDINATION_READ_UNVERIFIED';
    error.command = 'cat-file';
    throw error;
  }

  /**
   * Bring the local registry into agreement with the remote by comparing TREES
   * (the orphan commits have no shared ancestry, so we reason about content only).
   * Produces a new orphan commit with the union of both sides when they differ.
   * Returns { changed: bool }.
   */
  reconcile(options = {}) {
    try { return this._reconcile(options); }
    catch (error) {
      if (!this._repairObjects(error)) throw error;
      // The damaged copy is gone; only the server's can say which files are taken.
      if (!this.remoteTip() && this.lastFetchResult?.accessProven) this.fetch(undefined, { registryOnly: true });
      return this._reconcile(options);
    }
  }

  _reconcile(options) {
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
    this._casLocal(commit, local);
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
    const loose = immutable && this._looseTree(commit);
    if (loose) { this._rememberEntries(commit, loose); return new Map(loose); }
    const out = runGit(['ls-tree', '-r', '-z', commit], { cwd: this.root, mustSucceed: true }).stdout;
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
    if (immutable) {
      this._rememberEntries(commit, map);
      // The folder lists of this snapshot, so that the next one, which usually shares all but
      // one of them, can be read without a Git process.
      try { this._rememberTrees(registryObjects.buildTrees(map, commit.length === 64 ? 'sha256' : 'sha1').trees); } catch { /* unusual tree: Git reads the next one too */ }
    }
    return map;
  }

  _rememberTrees(trees) {
    if (this._treeRows.size + trees.size > 60000) this._treeRows.clear();
    for (const [id, tree] of trees) this._treeRows.set(id, tree.rows);
  }

  _rememberEntries(commit, map) {
    this._treeReads.delete(commit);
    if (map.size > 40000) return;
    while (this._treeReads.size >= 6 || (this._treeReads.size && this._treeReadEntries + map.size > 60000)) {
      const first = this._treeReads.keys().next().value;
      this._treeReadEntries -= this._treeReads.get(first).entries.size; this._treeReads.delete(first);
    }
    this._treeReads.set(commit, { entries: new Map(map) }); this._treeReadEntries += map.size;
  }

  /** The same listing from our own folder; null as soon as any part has to come from Git. */
  _looseTree(commit) {
    const info = this._commitInfo(commit);
    if (!info) return null;
    const map = new Map(), read = new Map(), width = commit.length / 2;
    const walk = (id, prefix) => {
      let rows = this._treeRows.get(id);
      if (!rows) {
        const body = this._looseObject(id, 'tree');
        rows = body && registryObjects.parseTree(body, width);
        if (!rows) return false;
        read.set(id, { rows });
      }
      return rows.every(row => {
        if (row.mode === '040000') return walk(row.sha, prefix + row.name + '/');
        map.set(prefix + row.name, Object.freeze({ mode: row.mode, type: row.mode === '160000' ? 'commit' : 'blob', sha: row.sha }));
        return true;
      });
    };
    if (!walk(info.tree, '')) return null;
    this._rememberTrees(read);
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
    return this._commitInfo(commit)?.time || 0;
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
    // Finished business is dropped here, on both sides at once: a plain deletion on one
    // machine would be brought back from the next one.
    for (const p of this._finishedRecords(entries, records)) entries.delete(p);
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
      entries.set(locks.INDEX_PATH, Object.freeze({ mode: '100644', type: 'blob', sha: this._writeObject('blob', index.content) }));
    }
    // The union that IS one side needs no new tree at all - and this is the common case:
    // the other machine has nothing we lack. Decided here in JS, where it costs nothing,
    // rather than by building the tree and comparing shas afterwards.
    const sameAs = (t, spare = new Set()) => [...t.keys()].filter(p => entries.has(p) || !spare.has(p)).length === entries.size &&
      [...entries].every(([p, e]) => {
        const o = t.get(p);
        return o && o.sha === e.sha && o.mode === e.mode;
      });
    // A server copy that only still carries finished records is as good as ours. Pushing it
    // without them would start a tug-of-war with an older client that keeps restoring them;
    // the next real change publishes the shorter list.
    if (sameAs(tb, new Set(this._finishedRecords(tb, records)))) return this._treeOf(b);
    if (sameAs(ta)) return this._treeOf(a);
    return this._buildTree(entries, [a, b]);
  }

  /** Releases every client has seen or outlived, and receipts nobody can still need. */
  _finishedRecords(entries, records) {
    const now = Date.now(), releaseKeep = Math.max(RELEASE_KEEP_MS, 2 * this.ttlHours * HOUR_MS);
    const finished = [];
    for (const [p, entry] of entries) {
      const keep = p.startsWith('locks/') ? releaseKeep : p.startsWith('delivery/') ? RECEIPT_KEEP_MS : 0;
      if (!keep || !p.endsWith('.json')) continue;
      const record = records.get(entry.sha), at = Date.parse(record?.updatedAt || '');
      if (record && record.status !== 'active' && Number.isFinite(at) && now - at > keep) finished.push(p);
    }
    return finished;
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
    // What we or a small fetch just wrote is a plain file next to us.
    if (missing.length <= LOOSE_READ_LIMIT) {
      for (const sha of missing.splice(0)) {
        const body = this._looseObject(sha, 'blob');
        if (!body) { missing.push(sha); continue; }
        const raw = body.toString('utf8');
        out.set(sha, raw); this._rememberBlob(sha, raw);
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
    for (const sha of missing) this._rememberBlob(sha, out.get(sha));
    return out;
  }

  _rememberBlob(sha, raw) {
    const key = `${this._blobCacheId}:${sha}`, bytes = raw.length * 2 + key.length * 2 + 96;
    if (bytes > 512 * 1024 || blobReads.has(key)) return;
    while (blobReads.size >= BLOB_CACHE_RECORDS || blobReadBytes + bytes > BLOB_CACHE_BYTES) {
      const first = blobReads.keys().next().value;
      blobReadBytes -= blobReads.get(first).bytes;
      blobReads.delete(first);
    }
    blobReads.set(key, { raw, bytes }); blobReadBytes += bytes;
  }

  /**
   * Store the tree for a Map<path, {mode, sha}> and return its id.
   *
   * `bases` are commits our refs point at: folders identical to theirs are already stored.
   */
  _buildTree(entries, bases = []) {
    const unsafe = [...entries.keys()].find((p) => registryPathProblem(p));
    if (unsafe) {
      throw new Error(
        `GitStore._buildTree: refusing a merge that would drop non-portable path ${JSON.stringify(unsafe)}`
      );
    }
    const built = registryObjects.buildTrees(entries, this._algorithm());
    const stored = new Set();
    const collect = id => {
      if (stored.has(id)) return;
      stored.add(id);
      for (const row of this._treeRows.get(id) || []) if (row.mode === '040000') collect(row.sha);
    };
    for (const base of bases.filter(Boolean)) collect(this._treeOf(base));
    for (const [id, tree] of built.trees) {
      if (!stored.has(id) && this._writeObject('tree', tree.body) !== id) throw this._writeError(null);
    }
    this._rememberTrees(built.trees);
    this._builtTree = { id: built.root, entries: new Map(entries) };
    return built.root;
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

  _commitTree(tree, parents, message, observed = []) {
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
    const author = `${COMMIT_AUTHOR} ${logical} +0000`;
    const parentIds = parents.filter(Boolean);
    const commit = this._writeObject('commit', [`tree ${tree}`, ...parentIds.map(p => `parent ${p}`),
      `author ${author}`, `committer ${author}`, '', message, ''].join('\n'));
    this._immutable('info', commit, { tree, time: logical, parents: parentIds });
    if (this._builtTree?.id === tree) this._rememberEntries(commit, this._builtTree.entries);
    return commit;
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
    if (!process.env.GIT_NAMESPACE) return this._looseRefPath(this.localRef);
    const gitDir = this._absoluteGitDir();
    return gitDir ? path.join(gitDir, ...this.localRef.split('/')) : null;
  }

  _absoluteGitDir() {
    return this._gitDir ||= gitOut(['rev-parse', '--absolute-git-dir'], { cwd: this.root }) || null;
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
    try { return this._readSnapshot(); }
    catch (error) {
      if (!this._repairObjects(error)) throw error;
      return this._readSnapshot();
    }
  }

  _readSnapshot() {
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

  // Use the snapshot already validated by publishedRecords(). No extra ref
  // reads per item, and presence or lock traffic cannot invalidate this key.
  publishedPrefix(prefix, published, limit, includeText = false) {
    const rows = [];
    let digest;
    for (const name of published) {
      if (!name.startsWith(prefix)) continue;
      const entry = this._snap?.entries.get(name);
      if (!entry) continue;
      digest ||= crypto.createHash('sha256');
      digest.update(name).update('\0').update(entry.sha);
      rows.push([name, includeText ? this._snap.map.get(name) : null]);
      if (rows.length >= limit) break;
    }
    return {rows, version:digest ? digest.digest('hex') : ''};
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

  /** Store raw blobs without changing any ref; the caller still owns tree/ref CAS. */
  _writeBlobBatch(writes) {
    if (writes.some((write) => typeof write.content !== 'string' && !ArrayBuffer.isView(write.content))) {
      throw new Error('GitStore.write: registry blob content must be text or bytes');
    }
    return writes.map(({ content }) => {
      const body = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      const sha = this._writeObject('blob', body);
      this._rememberBlob(sha, body.toString('utf8'));
      return sha;
    });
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
    try { return this._write(changes, message, options); }
    catch (error) {
      if (!this._repairObjects(error)) throw error;
      return this._write(changes, message, options);
    }
  }

  _write(changes, message, options) {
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

      const entries = tip ? this._lsTree(tip) : new Map();
      const writes = attemptChanges.filter((ch) => !ch.remove);
      const shas = this._writeBlobBatch(writes);
      for (const ch of attemptChanges) if (ch.remove) entries.delete(ch.path);
      writes.forEach((ch, i) => entries.set(ch.path, Object.freeze({ mode: '100644', type: 'blob', sha: shas[i] })));
      if (Date.now() - this._prunedAt > PRUNE_EVERY_MS) {
        const touched = new Set(attemptChanges.map(ch => ch.path));
        const dated = [...entries].filter(([p]) => /^(?:locks|delivery)\//.test(p) && !touched.has(p));
        const records = this._readBlobJsonBatch(dated.map(([, entry]) => entry.sha));
        for (const p of this._finishedRecords(new Map(dated), records)) entries.delete(p);
        this._prunedAt = Date.now();
      }
      const tree = this._buildTree(entries, [tip]);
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
    this._dropRefLogs();
    this._migrateLegacyBranch();
    if (!this.localTip()) {
      if (allowFetch) this.fetch();
      const seed = allowFetch && this.remoteTip() ? this.remoteTip() : null;
      if (seed) {
        this._casLocal(seed, null);
      } else {
        const commit = this._commitTree(this._buildTree(new Map()), [], 'connector: registry');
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
    // The server's own snapshot may name its base; only leftovers of old versions are rewritten.
    if (tip !== this.remoteTip() && this._commitInfo(tip)?.parents.length) {
      const orphan = this._commitTree(this._treeOf(tip), [], 'connector: registry', [tip]);
      this._casLocal(orphan, tip);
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

module.exports = { GitStore, fetchAccessDenied, fetchMissingRemoteRef };
