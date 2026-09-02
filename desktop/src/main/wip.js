'use strict';

/**
 * Letting teammates READ the work you have not committed yet.
 *
 * A claim says "I am on this file"; it never carried the bytes, so opening someone's locked
 * file answered "they have claimed it but have not changed it yet - there is nothing to read"
 * even while they were typing into it. The bytes existed, just nowhere anyone else could
 * reach.
 *
 * HOW. Exactly the trick transfer.js already uses to hand a file over: the working copy is
 * written as a blob, wrapped in a one-entry commit, and pushed to a ref of our own -
 * refs/gitconnector/wip/<owner>/<path>. That is not a branch, so it shows up in no branch
 * list, no log, no merge and no history. A reader fetches that ONE ref when they open the
 * file, and never otherwise.
 *
 * WHY NOT THE REGISTRY. The lock registry is read whole on every sync; putting file contents
 * in it would make every heartbeat pay for them. A ref costs nothing until someone looks.
 *
 * WHY NOT THE HOOKS. This runs in the desktop app, not in the engine the Claude Code hooks
 * execute. The engine runs on every teammate's machine inside their editing loop, and a fault
 * there breaks claiming for the whole team; publishing is a convenience and must not be able
 * to do that. An older build simply publishes nothing, and readers see what they see today.
 *
 * WHAT IS NOT PUBLISHED: untracked files, binaries, credential-like paths/content, unknown
 * file types, or anything over the size limit.  Publishing is also a separate explicit
 * opt-in from claiming; this module never decides consent for the caller.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pathKey } = require('../../../scripts/util');

/**
 * Async git. Deliberately NOT scripts/util's runGit: that one is spawnSync, and this module
 * pushes over the network from the main process - a synchronous push would freeze the window
 * for as long as the remote takes to answer.
 */
function killTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else child.kill('SIGKILL');
  } catch { /* already gone */ }
}

function runGit(args, cwd, timeout, extraEnv = {}) {
  return new Promise((resolve) => {
    let timer = null;
    const child = execFile('git', args, {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...extraEnv },
    }, (err, stdout, stderr) => {
      if (timer) clearTimeout(timer);
      resolve({ code: err ? (err.code === undefined ? 1 : err.code) : 0, stdout: stdout || '', stderr: stderr || '' });
    });
    timer = setTimeout(() => killTree(child), timeout);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

function git(args, cwd, timeout = 20000) { return runGit(args, cwd, timeout); }

/** Same, with extra environment - used to build a commit against a scratch index. */
function gitEnv(args, cwd, extra) {
  return runGit(args, cwd, 20000, extra);
}

/** stdout of a git command, trimmed, or '' when it failed. */
async function out(args, cwd) {
  const r = await git(args, cwd);
  return r.code === 0 ? r.stdout.trim() : '';
}

const REF_ROOT = 'refs/gitconnector/wip';
const LEDGER_REL = '.claude-connector/wip-ledger.json';
/**
 * Two ceilings, because they answer two different questions.
 *
 * PUBLISH_MAX is how big a file may be to be worth sending at all. It is larger than the
 * diff-pane ceiling so ordinary text scenes/prefabs can travel, but remains a conservative
 * 1 MiB privacy/bandwidth cap. The binary and secret checks below still apply first.
 */
const PUBLISH_MAX = 1024 * 1024;
/** How much DIFF is worth drawing. Past this it stops answering "what changed here". */
const MAX_BYTES = 400 * 1024;
// Stat identity is an excellent hot-path signal, but not an eternal proof: a tool can restore
// timestamps after replacing a file. Re-hash periodically so the optimisation can delay no
// real edit indefinitely even on a filesystem that drops watcher events.
const CACHE_VERIFY_MS = 5 * 60 * 1000;

const TEXT_EXTENSIONS = new Set([
  '.asmdef', '.asset', '.c', '.cc', '.cfg', '.cginc', '.cpp', '.cs', '.css', '.gd',
  '.gdshader', '.go', '.h', '.hlsl', '.hpp', '.htm', '.html', '.ini', '.java', '.js',
  '.json', '.jsonc', '.jsx', '.md', '.meta', '.prefab', '.py', '.rs', '.scss', '.shader',
  '.toml', '.tres', '.ts', '.tscn', '.tsx', '.txt', '.unity', '.uss', '.uxml', '.xml',
  '.yaml', '.yml',
]);
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'readme', 'license', 'changelog']);
const SENSITIVE_NAME = /(^|\/)(\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|.*\.(?:pem|p12|pfx|key|keystore|jks))$/i;
const SENSITIVE_CONTENT = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:glpat-|gldt-|github_pat_|ghp_|sk-proj-|sk-live-)[A-Za-z0-9_-]{12,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /(?:^|[\s,{])(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_+\/=.-]{16,}/im,
  /https?:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/i,
];

function normalizedPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Resolve a claimed path without following an out-of-tree symlink or reading internals. */
function sourceFor(root, relPath) {
  const rel = normalizedPath(relPath);
  if (!rel || rel.includes('\0') || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  if (rel === '.git' || rel.startsWith('.git/') || rel === '.claude-connector' || rel.startsWith('.claude-connector/')) return null;
  const abs = path.resolve(root, ...rel.split('/'));
  const lexical = path.relative(path.resolve(root), abs);
  if (!lexical || lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) return null;
  try {
    if (fs.lstatSync(abs).isSymbolicLink()) return null;
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(abs);
    const back = path.relative(realRoot, real);
    if (!back || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) return null;
    return { rel, abs: real };
  } catch { return null; }
}

function allowedTextPath(relPath) {
  const rel = normalizedPath(relPath);
  if (SENSITIVE_NAME.test(rel)) return false;
  const base = path.posix.basename(rel).toLowerCase();
  const ext = path.posix.extname(base);
  return TEXT_EXTENSIONS.has(ext) || TEXT_NAMES.has(base) || [...TEXT_NAMES].some((n) => base.startsWith(`${n}.`));
}

function containsLikelySecret(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  return SENSITIVE_CONTENT.some((pattern) => pattern.test(text));
}

/** A stable, filesystem-safe piece of an owner id ("GrandMax#21ca0a9f" -> "GrandMax-21ca0a9f"). */
function ownerKey(ownerId) {
  return String(ownerId || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

function refFor(ownerId, relPath) {
  return `${REF_ROOT}/${ownerKey(ownerId)}/${pathKey(relPath)}`;
}

function inspectPublishable(root, relPath, previous = null) {
  const source = sourceFor(root, relPath);
  if (!source) return null;
  let st;
  try { st = fs.statSync(source.abs); } catch { return null; }
  if (!st.isFile()) return null;
  const sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  if (!allowedTextPath(source.rel)) return { sig, st, source, publishable: false, reason: 'file-type' };
  if (st.size > PUBLISH_MAX) return { sig, st, source, publishable: false, reason: 'too-large' };
  // Most polls see the same locked files. A stable stat identity means the first 8 KB was
  // already classified and the blob hash below was already computed; avoid opening it again.
  if (previous && previous.sig === sig && Date.now() - (previous.checkedAt || 0) < CACHE_VERIFY_MS) {
    return { sig, st, source, publishable: previous.publishable !== false, checkedAt: previous.checkedAt };
  }
  // A NUL byte in the first block is git's own test for "binary", and it is the right one:
  // a diff of binary content is noise at any size.
  try {
    const fd = fs.openSync(source.abs, 'r');
    try {
      const buf = Buffer.allocUnsafe(st.size);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const bytes = buf.slice(0, n);
      const binary = bytes.slice(0, Math.min(8000, n)).indexOf(0) >= 0;
      const secret = !binary && containsLikelySecret(bytes);
      return {
        sig, st, source, publishable: !binary && !secret,
        reason: binary ? 'binary' : secret ? 'likely-secret' : '', checkedAt: Date.now(),
      };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

/** Text-ish and small enough to be worth publishing at all. */
function publishable(root, relPath) {
  const info = inspectPublishable(root, relPath);
  return !!(info && info.publishable);
}

/**
 * Build a commit holding exactly one file, without disturbing the real index.
 *
 * GIT_INDEX_FILE points update-index at a scratch file, so what the person has staged is
 * untouched - publishing must never show up as something they staged.
 */
async function commitSingleFile(root, relPath, blob) {
  const idx = path.join(os.tmpdir(), `gc-wip-${process.pid}-${Date.now()}`);
  try {
    const idxEnv = { GIT_INDEX_FILE: idx };
    const add = await gitEnv(['update-index', '--add', '--cacheinfo', `100644,${blob},${relPath}`], root, idxEnv);
    if (add.code !== 0) return null;
    const tree = (await gitEnv(['write-tree'], root, idxEnv)).stdout.trim();
    if (!tree) return null;
    const c = await gitEnv(['commit-tree', tree, '-m', `gitconnector: work in progress on ${relPath}`], root, idxEnv);
    return c.code === 0 ? c.stdout.trim() : null;
  } finally {
    try { fs.rmSync(idx, { force: true }); } catch { /* scratch file */ }
  }
}

// repo+owner -> Map<relPath, blob> already published, so an unchanged file costs nothing.
const published = new Map();
const ledgers = new Map();
const remoteInventories = new Map();
const withdrawn = new Set();
// repo -> Map<relPath, {sig, blob, base, matchesBase, commit, publishable}>.
// This turns an idle poll into stats plus one base-tip read instead of hash-object and
// rev-parse per claimed file. It is bounded because the app may stay in the tray for weeks.
const fileState = new Map();
const flights = new Map();
const withdrawalFlights = new Map();
const queued = new Map();
const MAX_CACHED_REPOS = 24;

function publicationKey(root, owner) { return `${root}\0${ownerKey(owner)}`; }
function ledgerPath(root) { return path.join(root, LEDGER_REL); }

function loadLedger(root) {
  if (ledgers.has(root)) return ledgers.get(root);
  let value = { version: 1, owners: {} };
  try {
    const read = JSON.parse(fs.readFileSync(ledgerPath(root), 'utf8'));
    if (read && read.version === 1 && read.owners && typeof read.owners === 'object') value = read;
  } catch { /* first run, or an unreadable old ledger */ }
  ledgers.set(root, value);
  return value;
}

function writeLedger(root, value) {
  const file = ledgerPath(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  } catch { /* cleanup still works in memory when the local ledger cannot be persisted */ }
}

function seenFor(root, owner) {
  const key = publicationKey(root, owner);
  if (published.has(key)) return new Map(published.get(key));
  const rec = loadLedger(root).owners[ownerKey(owner)];
  const seen = new Map(Object.entries((rec && rec.files) || {}).map(([rel, row]) => [rel, row && row.blob]).filter(([, blob]) => blob));
  if (seen.size) published.set(key, seen);
  return new Map(seen);
}

function persistSeen(root, owner, remote, seen) {
  const key = publicationKey(root, owner);
  const ledger = loadLedger(root);
  if (seen.size) {
    published.set(key, new Map(seen));
    ledger.owners[ownerKey(owner)] = {
      ownerKey: ownerKey(owner), remote, updatedAt: new Date().toISOString(),
      files: Object.fromEntries([...seen].map(([rel, blob]) => [rel, { blob, ref: refFor(owner, rel) }])),
    };
  } else {
    published.delete(key);
    delete ledger.owners[ownerKey(owner)];
  }
  writeLedger(root, ledger);
}

async function remoteRefs(root, remote, owner) {
  const key = `${root}\0${remote}\0${ownerKey(owner)}`;
  if (remoteInventories.has(key)) return remoteInventories.get(key);
  const prefix = `${REF_ROOT}/${ownerKey(owner)}/`;
  const r = await git(['ls-remote', '--refs', remote, `${prefix}*`], root, 20000);
  if (r.code !== 0) return null;
  const refs = new Set(String(r.stdout || '').split('\n').map((line) => {
    const m = /^[0-9a-f]{40,64}\s+(.+)$/.exec(line.trim());
    return m && m[1].startsWith(prefix) ? m[1] : null;
  }).filter(Boolean));
  remoteInventories.set(key, refs);
  return refs;
}

function stateFor(root) {
  const state = fileState.get(root) || new Map();
  fileState.delete(root);
  fileState.set(root, state);
  while (fileState.size > MAX_CACHED_REPOS) {
    const oldest = fileState.keys().next().value;
    fileState.delete(oldest);
    queued.delete(oldest);
  }
  return state;
}

/**
 * Publish the current bytes of every file this person holds that differs from HEAD.
 *
 * @param root    repository path
 * @param owner   this machine's owner id
 * @param mine    the caller's own active claims ([{ path }])
 * @param remote  where to push
 */
async function publishOnce(root, owner, mine, remote = 'origin', integrationBranch = '') {
  const seen = seenFor(root, owner);
  const nextSeen = new Map(seen);
  const cached = stateFor(root);
  const specs = [];
  const live = new Set();
  const wantedRefs = new Set();
  const cacheLive = new Set();
  const ledger = loadLedger(root);
  const retiredOwnerKeys = [];
  const claimPaths = [...new Set((mine || []).map((lock) => normalizedPath(lock && lock.path)).filter(Boolean))];
  const hasClaimPaths = claimPaths.length > 0;

  // `mine` comes from coordination records, not from git status.  Ask git which of those
  // paths are tracked before opening any content: an untracked .env must never become a WIP
  // object merely because a stale/forged claim names it.
  const tracked = new Set();
  if (claimPaths.length) {
    const listed = await git(['ls-files', '-z', '--', ...claimPaths], root);
    if (listed.code === 0) {
      for (const rel of String(listed.stdout || '').split('\0').filter(Boolean)) tracked.add(normalizedPath(rel));
    }
  }

  /**
   * What "unchanged" is measured against: the branch the TEAM shares, not this machine's HEAD.
   *
   * Comparing with local HEAD was wrong in the most ordinary case there is. Commit your work
   * without pushing it and the working copy matches your own HEAD exactly - so nothing was
   * published, while a teammate still had the old bytes and was told there was nothing to
   * read. Which is precisely the report: "their branch: dev, only they have it". Measured
   * against the shared branch, work that has left neither your editor nor your machine both
   * count as work in progress, because to everybody else they are the same thing.
   */
  const base = hasClaimPaths && integrationBranch
    ? (await out(['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${integrationBranch}`], root)) ||
      (await out(['rev-parse', '--verify', '--quiet', integrationBranch], root)) || 'HEAD'
    : 'HEAD';

  for (const lock of mine || []) {
    const rel = normalizedPath(lock && lock.path);
    if (!rel) continue;
    if (!tracked.has(rel)) { cached.delete(rel); continue; }
    const previous = cached.get(rel) || null;
    const info = inspectPublishable(root, rel, previous);
    if (!info) { cached.delete(rel); continue; }
    cacheLive.add(rel);
    if (!info.publishable) {
      cached.set(rel, { sig: info.sig, publishable: false, checkedAt: info.checkedAt || Date.now() });
      continue;
    }
    live.add(rel);
    const sameBytes = previous && previous.sig === info.sig &&
      Date.now() - (previous.hashedAt || 0) < CACHE_VERIFY_MS;
    const blob = sameBytes && previous.blob
      ? previous.blob
      : await out(['hash-object', '-w', '--', info.source.abs], root);
    if (!blob) continue;
    const rec = {
      sig: info.sig,
      blob,
      base,
      matchesBase: !!(sameBytes && previous.base === base && previous.matchesBase),
      commit: sameBytes ? previous.commit : null,
      publishable: true,
      checkedAt: info.checkedAt || Date.now(),
      hashedAt: sameBytes ? previous.hashedAt : Date.now(),
    };
    cached.set(rel, rec);
    // A previous comparison proved the bytes equal to this exact base. If a WIP ref still
    // exists, retry its withdrawal; otherwise this path is an all-filesystem no-op.
    if (rec.matchesBase) {
      if (seen.has(rel)) {
        specs.push(`:${refFor(owner, rel)}`);
        nextSeen.delete(rel);
      }
      continue;
    }
    // Identical to what is already on the server: nothing to say.
    if (seen.get(rel) === blob) {
      wantedRefs.add(refFor(owner, rel));
      continue;
    }
    // Identical to what the team already has: there is no work in progress to show, and
    // publishing it would be noise. Any previously published copy is withdrawn below.
    const head = await out(['rev-parse', '--verify', '--quiet', `${base}:${rel}`], root);
    if (head === blob) {
      rec.matchesBase = true;
      if (seen.has(rel)) {
        nextSeen.delete(rel);
        specs.push(`:${refFor(owner, rel)}`);
      }
      continue;
    }
    const commit = rec.commit || await commitSingleFile(root, rel, blob);
    if (!commit) continue;
    rec.commit = commit;
    const ref = refFor(owner, rel);
    specs.push(`+${commit}:${ref}`);
    wantedRefs.add(ref);
    nextSeen.set(rel, blob);
  }

  // Claims that are gone take their published copy with them: leaving it up would show a
  // teammate work that is no longer being done.
  for (const rel of [...seen.keys()]) {
    if (live.has(rel)) continue;
    specs.push(`:${refFor(owner, rel)}`);
    nextSeen.delete(rel);
    cached.delete(rel);
  }
  for (const rel of [...cached.keys()]) {
    if (!cacheLive.has(rel)) cached.delete(rel);
  }

  // Reconcile refs left by pre-ledger versions or a process killed before it saved the
  // ledger.  This query happens once per repo/owner/session.  Unknown refs under OUR stable
  // owner prefix are deleted unless this exact pass still wants them.
  const inventory = await remoteRefs(root, remote, owner);
  if (inventory) {
    for (const ref of inventory) {
      if (!wantedRefs.has(ref)) specs.push(`:${ref}`);
    }
  }

  // An identity rename changes the owner namespace.  The ledger is the proof that this
  // installation created the old namespace; retire it after confirming what still exists
  // remotely, without ever sweeping another teammate's refs.
  for (const oldKey of Object.keys(ledger.owners || {})) {
    if (oldKey === ownerKey(owner)) continue;
    const oldRefs = await remoteRefs(root, remote, oldKey);
    if (!oldRefs) continue;
    for (const ref of oldRefs) specs.push(`:${ref}`);
    retiredOwnerKeys.push(oldKey);
  }

  // Multiple reasons can request the same deletion (ledger + inventory). Keep one refspec.
  const uniqueSpecs = [...new Set(specs)];

  if (!uniqueSpecs.length) {
    if (retiredOwnerKeys.length) {
      for (const key of retiredOwnerKeys) delete ledger.owners[key];
      writeLedger(root, ledger);
    }
    if (!hasClaimPaths) cached.clear();
    return { ok: true, pushed: 0 };
  }
  // One push for everything, because a push per file on a busy claim list is a stall the
  // person feels. Failure is not worth reporting: this is a convenience, and the next poll
  // tries again.
  const r = await git(['push', '--porcelain', remote, ...uniqueSpecs], root, 25000);
  // Only call something "published" after the server accepted it. Remembering a failed
  // attempt made every later poll skip the retry until the file changed again.
  if (r.code === 0) {
    // Persist the minimum ownership ledger needed to withdraw refs after a crash/restart.
    // It changes only after the server accepted the same refspecs.
    for (const key of retiredOwnerKeys) delete ledger.owners[key];
    persistSeen(root, owner, remote, nextSeen);
    const inventoryKey = `${root}\0${remote}\0${ownerKey(owner)}`;
    remoteInventories.set(inventoryKey, new Set(wantedRefs));
  }
  return { ok: r.code === 0, pushed: uniqueSpecs.length, stderr: r.code === 0 ? '' : (r.stderr || '').trim() };
}

/**
 * Coalesce overlapping poll publications per repository.
 *
 * The main poll intentionally does not await WIP publishing. Without this gate, a slow push
 * could still be running when the next poll launched another full hash/commit/push pass. The
 * latest request is retained and runs once after the current one, so no file change is lost.
 */
function publish(root, owner, mine, remote = 'origin', integrationBranch = '') {
  const withdrawing = withdrawalFlights.get(root);
  if (withdrawing) {
    return withdrawing.catch(() => {}).then(() => publish(root, owner, mine, remote, integrationBranch));
  }
  withdrawn.delete(`${root}\0${remote}`);
  const args = [root, owner, mine, remote, integrationBranch];
  const active = flights.get(root);
  if (active) {
    queued.set(root, args);
    return active;
  }
  const flight = (async () => {
    let current = args;
    let result = { ok: true, pushed: 0 };
    while (current) {
      queued.delete(root);
      result = await publishOnce(...current);
      current = queued.get(root) || null;
    }
    return result;
  })().finally(() => {
    if (flights.get(root) === flight) flights.delete(root);
    queued.delete(root);
  });
  flights.set(root, flight);
  return flight;
}

/**
 * Withdraw every WIP ref this installation can prove it owns.
 *
 * Called while sharing is disabled.  The persistent ledger covers normal restarts; listing
 * only the ledger/current owner prefixes also removes legacy pre-ledger refs without ever
 * touching a teammate's namespace.
 */
async function withdrawOnce(root, owner, remote = 'origin') {
  // If the setting was switched off while an upload was already in flight, let that exact
  // attempt finish, then delete what it accepted. Running both pushes concurrently could
  // leave the upload as the last writer and falsely mark cleanup complete.
  const active = flights.get(root);
  if (active) await active.catch(() => {});
  const once = `${root}\0${remote}`;
  if (withdrawn.has(once)) return { ok: true, pushed: 0, already: true };
  const ledger = loadLedger(root);
  const ownerKeys = new Set([ownerKey(owner), ...Object.keys(ledger.owners || {})]);
  const refs = new Set();
  for (const key of ownerKeys) {
    const r = await git(['ls-remote', '--refs', remote, `${REF_ROOT}/${key}/*`], root, 20000);
    if (r.code !== 0) return { ok: false, pushed: 0, stderr: (r.stderr || '').trim() };
    for (const line of String(r.stdout || '').split('\n')) {
      const m = /^[0-9a-f]{40,64}\s+(.+)$/.exec(line.trim());
      if (m && m[1].startsWith(`${REF_ROOT}/${key}/`)) refs.add(m[1]);
    }
  }
  if (refs.size) {
    const r = await git(['push', '--porcelain', remote, ...[...refs].map((ref) => `:${ref}`)], root, 25000);
    if (r.code !== 0) return { ok: false, pushed: 0, stderr: (r.stderr || '').trim() };
  }
  ledger.owners = {};
  writeLedger(root, ledger);
  for (const key of [...published.keys()]) if (key.startsWith(`${root}\0`)) published.delete(key);
  for (const key of [...remoteInventories.keys()]) if (key.startsWith(`${root}\0${remote}\0`)) remoteInventories.delete(key);
  withdrawn.add(once);
  return { ok: true, pushed: refs.size };
}

function withdraw(root, owner, remote = 'origin') {
  const active = withdrawalFlights.get(root);
  if (active) return active;
  const flight = withdrawOnce(root, owner, remote).finally(() => {
    if (withdrawalFlights.get(root) === flight) withdrawalFlights.delete(root);
  });
  withdrawalFlights.set(root, flight);
  return flight;
}

/**
 * Read what a teammate currently has in a file, fetching their one ref on demand.
 *
 * Called when somebody opens a locked file, and at no other time - so the network cost lands
 * where a person is waiting for an answer, not on every poll.
 */

async function read(root, ownerId, relPath, remote = 'origin') {
  const ref = refFor(ownerId, relPath);
  const key = root + '\0' + ref;
  // ALWAYS ASKED, EVERY TIME. Two ways of not asking were tried here and both were taken back
  // out, because each one broke the thing this feature exists for.
  //
  // Skipping the fetch after a recent SUCCESS saved most of a second and went on showing work
  // that had since been withdrawn - finished work presented as work in progress.
  //
  // Skipping it briefly after a FAILURE was worse in the opposite direction: a teammate whose
  // copy came back a second later stayed unreadable, because the back-off refused to look.
  //
  // What is left is one network call per open. It happens when somebody clicks a file and at
  // no other time, and being right is what they clicked for.
  const r = await git(['fetch', '--no-tags', '--quiet', remote, `+${ref}:${ref}`], root, 20000);
  // TWO KINDS OF FAILURE, and they mean opposite things.
  //
  // "couldn't find remote ref" is an ANSWER: the publisher withdrew it, because the work was
  // reverted or the claim released. Our copy is then out of date by definition, so it goes
  // too - showing it would be presenting finished work as work in progress.
  //
  // Anything else - no network, expired credentials, a server having a moment - is not an
  // answer about the file at all, and the copy already here is still the best thing anyone
  // can offer. It is labelled with when it was published, so it says for itself how old it is.
  if (r.code !== 0 && /couldn't find remote ref|no such ref|unable to find remote ref/i.test(r.stderr || '')) {
    await git(['update-ref', '-d', ref], root);
    return { ok: false, reason: 'not-published', ref };
  }
  // A FAILED FETCH IS NOT AN ANSWER ABOUT THE FILE. It says the network, or the credentials,
  // or the server did not cooperate - and the copy fetched an hour ago is still sitting in
  // this repository, perfectly readable. Refusing to show it because the refresh failed is
  // how "reading a teammate's file stopped working" happens on a machine whose GitLab login
  // has lapsed: every locked file answers "nothing to read", which is both wrong and
  // impossible to tell apart from the truth. So the fetch is best effort, and what follows
  // reads whatever is here. The panel already labels the content with when it was published,
  // so a slightly old copy says so itself.
  // Three independent questions, asked together. On Windows every git process costs about
  // 65 ms before it does anything, so three in a row is a fifth of a second of pure waiting
  // in front of somebody who has just clicked a file.
  const [theirs, base, when] = await Promise.all([
    out(['rev-parse', '--verify', '--quiet', `${ref}:${relPath}`], root),
    out(['rev-parse', '--verify', '--quiet', `HEAD:${relPath}`], root),
    out(['log', '-1', '--format=%cI', ref], root),
  ]);
  // NOTHING PUBLISHED IS NOT THE SAME AS NOTHING TO PUBLISH, and saying the second when the
  // first is true is a lie the window has no way to detect. Both cases used to come back as
  // "none", which the window turned into "this file matches the shared branch, no work is in
  // progress on it" - stated as fact about somebody else's machine, on the strength of a ref
  // that was never there. Measured on the real repository: eleven of twenty held files had a
  // claim carrying no record of any divergence at all, so nothing had been published for them
  // and every one of them said that sentence.
  //
  // The honest answer is the one the window already had a string for and could never reach:
  // their app has not published this file. It might be an older build, publishing might have
  // failed, or the work might really not exist - from here those are indistinguishable, and
  // the message now says what is actually known.
  if (!theirs) return { ok: false, reason: 'not-published', ref };
  if (!base) {
    const text = await out(['cat-file', 'blob', theirs], root);
    return { ok: true, added: true, text, at: when };
  }
  if (base === theirs) return { ok: true, same: true, text: '', at: when };
  const d = await git(['diff', '--no-color', base, theirs], root);
  const text = (d && d.stdout) || '';
  if (text.length > MAX_BYTES) return { ok: true, tooBig: true, bytes: text.length, at: when };
  return { ok: true, text, at: when };
}

module.exports = {
  publish, withdraw, read, refFor, ownerKey, publishable, allowedTextPath, containsLikelySecret,
  REF_ROOT, LEDGER_REL, MAX_BYTES, PUBLISH_MAX,
};
