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
 * WHAT IS NOT PUBLISHED: binaries and anything over the size limit (a Unity .asset is
 * megabytes of embedded data that answers nothing), and files the project's ignore list
 * already keeps out of automatic claiming.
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
/**
 * Two ceilings, because they answer two different questions.
 *
 * PUBLISH_MAX is how big a file may be to be worth sending at all. It used to be the same
 * 400 KB the diff panes use, which quietly excluded exactly the files this exists for: a Unity
 * scene or prefab is text, runs to megabytes, and is the thing two people most need not to
 * collide over. Raised so scenes actually travel - the binary test below still keeps textures
 * out, and a file is only sent when its bytes changed.
 */
const PUBLISH_MAX = 3 * 1024 * 1024;
/** How much DIFF is worth drawing. Past this it stops answering "what changed here". */
const MAX_BYTES = 400 * 1024;
// Stat identity is an excellent hot-path signal, but not an eternal proof: a tool can restore
// timestamps after replacing a file. Re-hash periodically so the optimisation can delay no
// real edit indefinitely even on a filesystem that drops watcher events.
const CACHE_VERIFY_MS = 5 * 60 * 1000;

/** A stable, filesystem-safe piece of an owner id ("GrandMax#21ca0a9f" -> "GrandMax-21ca0a9f"). */
function ownerKey(ownerId) {
  return String(ownerId || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}

function refFor(ownerId, relPath) {
  return `${REF_ROOT}/${ownerKey(ownerId)}/${pathKey(relPath)}`;
}

function inspectPublishable(root, relPath, previous = null) {
  let st;
  try { st = fs.statSync(path.join(root, relPath)); } catch { return null; }
  if (!st.isFile()) return null;
  const sig = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  if (st.size > PUBLISH_MAX) return { sig, st, publishable: false };
  // Most polls see the same locked files. A stable stat identity means the first 8 KB was
  // already classified and the blob hash below was already computed; avoid opening it again.
  if (previous && previous.sig === sig && Date.now() - (previous.checkedAt || 0) < CACHE_VERIFY_MS) {
    return { sig, st, publishable: previous.publishable !== false, checkedAt: previous.checkedAt };
  }
  // A NUL byte in the first block is git's own test for "binary", and it is the right one:
  // a diff of binary content is noise at any size.
  try {
    const fd = fs.openSync(path.join(root, relPath), 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(8000, st.size));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return { sig, st, publishable: buf.slice(0, n).indexOf(0) < 0, checkedAt: Date.now() };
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

// repo -> Map<relPath, blob> already published, so an unchanged file costs nothing.
const published = new Map();
// repo -> Map<relPath, {sig, blob, base, matchesBase, commit, publishable}>.
// This turns an idle poll into stats plus one base-tip read instead of hash-object and
// rev-parse per claimed file. It is bounded because the app may stay in the tray for weeks.
const fileState = new Map();
const flights = new Map();
const queued = new Map();
const MAX_CACHED_REPOS = 24;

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
  const seen = published.get(root) || new Map();
  const nextSeen = new Map(seen);
  const cached = stateFor(root);
  const specs = [];
  const live = new Set();
  const cacheLive = new Set();
  const hasClaimPaths = (mine || []).some((lock) => lock && lock.path);
  if (!hasClaimPaths && !seen.size) {
    cached.clear();
    return { ok: true, pushed: 0 };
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
    const rel = lock && lock.path;
    if (!rel) continue;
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
      : await out(['hash-object', '-w', '--', rel], root);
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
    if (seen.get(rel) === blob) continue;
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
    specs.push(`+${commit}:${refFor(owner, rel)}`);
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

  if (!specs.length) return { ok: true, pushed: 0 };
  // One push for everything, because a push per file on a busy claim list is a stall the
  // person feels. Failure is not worth reporting: this is a convenience, and the next poll
  // tries again.
  const r = await git(['push', '--porcelain', remote, ...specs], root, 25000);
  // Only call something "published" after the server accepted it. Remembering a failed
  // attempt made every later poll skip the retry until the file changed again.
  if (r.code === 0) {
    // `published` is not a speculative cache: it is the minimum ownership ledger needed
    // to withdraw remote WIP refs later. Never evict a live entry merely because another
    // repository displaced its heavier stat/hash cache; drop it exactly after the remote
    // accepted the deletion.
    if (nextSeen.size) published.set(root, nextSeen);
    else published.delete(root);
  }
  return { ok: r.code === 0, pushed: specs.length, stderr: r.code === 0 ? '' : (r.stderr || '').trim() };
}

/**
 * Coalesce overlapping poll publications per repository.
 *
 * The main poll intentionally does not await WIP publishing. Without this gate, a slow push
 * could still be running when the next poll launched another full hash/commit/push pass. The
 * latest request is retained and runs once after the current one, so no file change is lost.
 */
function publish(root, owner, mine, remote = 'origin', integrationBranch = '') {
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

module.exports = { publish, read, refFor, ownerKey, publishable, REF_ROOT, MAX_BYTES, PUBLISH_MAX };
