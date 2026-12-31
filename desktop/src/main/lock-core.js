'use strict';

/**
 * lock-core - the coordination logic (reuses the git-connector engine in ../../scripts).
 * This is SYNCHRONOUS and may do network git calls, so in the app it runs inside a
 * worker thread (see lock-worker.js) and is NEVER called on the main/UI thread directly.
 * The headless test imports it directly.
 */

const fs = require('fs');
const path = require('path');
const eng = require('./engine');
const engine = eng.connector;
const {
  loadConfig, invalidateConfig, isInitialized, saveConfig, dataDir, SETTINGS_STORE_PATH,
  REMOTE_MOVE_STORE_PATH, sharedOwner, sharedRemoteMove, urlProblem,
  redactRemoteCredentials,
} = eng.config;

/** The current fetch URL of a remote, or '' - read straight from git, not from a cache. */
function currentRemoteUrl(repo, remote) {
  // Keep this on the shared git runner: the read worker's per-process and aggregate
  // deadlines must cover every git.exe reachable from coordination code.  Direct
  // execFileSync here used to be the sole unbounded escape hatch.
  return eng.util.remoteUrl(repo, remote || 'origin') || '';
}
function participantTransport(repo, cfg) {
  const remote = cfg.remote || 'origin';
  const fetch = eng.util.gitOut(['remote', 'get-url', '--all', remote], { cwd: repo });
  const push = eng.util.gitOut(['remote', 'get-url', '--push', '--all', remote], { cwd: repo });
  if (!fetch || !push) return null;
  // Only a digest crosses the worker boundary/persists in recovery intent. Remote
  // URLs can contain credentials, and must never become renderer/shared metadata.
  return require('crypto').createHash('sha256').update(JSON.stringify([remote, cfg.syncBranch, fetch, push])).digest('hex');
}

/** A registry owner string ("name@machine#id") shown to a person as just the name. */
function displayName(owner) {
  return String(owner || '').split('@')[0].split('#')[0] || String(owner || '');
}

/**
 * Hooks must return a supported decision quickly, but these operations are explicit clicks
 * isolated in the network worker. Reusing the 4s hook ceiling here caused healthy local
 * pushes to be rolled back on busy/virus-scanned Windows machines. A larger ceiling does
 * not slow a successful command; it only stops a transiently slow one being called a
 * network failure while the UI remains responsive.
 */
function interactiveNetTimeout(cfg) {
  return Math.max(Number(cfg && cfg.hookNetTimeoutMs) || 0, 15000);
}

/**
 * Two git URLs that address the same repository, compared as strings, differ over a
 * trailing slash, a trailing .git, or scp-vs-ssh form. Normalise those away so an origin
 * that is ALREADY at the new address is recognised and the banner does not nag.
 */
function sameUrl(a, b) {
  return normUrl(a) === normUrl(b);
}
/**
 * Canonical form of a git URL for equality only (not for use). scp `user@host:path` and
 * `ssh://user@host/path` are the same remote, so both collapse to `ssh://host/path` - the
 * userinfo is dropped from BOTH forms (an earlier version dropped it from scp but kept it on
 * ssh://, so the two spellings of one GitHub/GitLab remote compared as different and the
 * banner nagged a teammate already on the new host). Scheme is NOT unified: https and ssh
 * are genuinely different endpoints. The trailing `.git` is stripped case-insensitively.
 *
 * Only the scheme+host is lowercased - DNS is case-insensitive, but the PATH is not: a
 * self-hosted host on a case-sensitive filesystem serves `TeamA/project` and `teama/project`
 * as DIFFERENT repositories, so folding path case would equate two different repos and block
 * a legitimate case-only move. This must stay byte-identical to sameUrlClient in app.js.
 */
function normUrl(u) {
  return String(u || '').trim()
    .replace(/^[\w.-]+@([^:/]+):/, 'ssh://$1/') // scp user@host:path -> ssh://host/path
    .replace(/^(ssh:\/\/)[^/@]+@/, '$1')        // ssh://user@host -> ssh://host
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/^[a-z]+:\/\/[^/]+/i, (m) => m.toLowerCase()); // lowercase scheme+host only
}
const { GitStore } = eng.gitstore;
const locks = eng.locks;
const queue = eng.queue;
const deferred = eng.deferred;
const transfer = eng.transfer;
const { nowIso } = eng.util;

// Machine-local set of paths the user manually UNLOCKED. Auto-claim skips these so a
// hand-unlocked file is not immediately re-locked; a manual Lock (or a fresh session)
// clears them.
function exceptionsFile(repo) {
  return path.join(dataDir(repo), 'autoclaim-exceptions.json');
}
/**
 * Paths auto-claim skips, and the version of each they were skipped AT.
 *
 * Unlocking a file by hand has to stop the next poll re-claiming it a second later. But
 * the exception used to be permanent and invisible: a scene handed over months ago stayed
 * un-claimable forever, with nothing in the interface saying why it alone never locked -
 * which is exactly how GameSandbox.unity sat among eleven claimed files with no badge.
 *
 * So it lasts only while the file is untouched. Edit it again and you have plainly said
 * you are working on it, so the exception is spent and the claim comes back.
 */
function readUnlocked(repo) {
  try {
    const raw = JSON.parse(fs.readFileSync(exceptionsFile(repo), 'utf8'));
    // `taken`: which releases made by a teammate have been noticed (see noteTakenAway).
    const taken = raw && raw.taken && typeof raw.taken === 'object' ? raw.taken : {};
    if (raw && raw.at && typeof raw.at === 'object') return { at: raw.at, taken };
    // Older file: a bare list, with no version to compare against. Honour it once more
    // and let the first edit clear it.
    const at = {};
    for (const p of raw.paths || []) at[p] = null;
    return { at, taken };
  } catch {
    return { at: {}, taken: {} };
  }
}
const readExceptions = repo => readUnlocked(repo).at;

/** True if `rel` should still be skipped: it has not changed since it was excepted. */
function exceptionHolds(repo, at, rel) {
  if (!Object.prototype.hasOwnProperty.call(at, rel)) return false;
  const when = at[rel];
  if (when === null) return true; // migrated entry: one more pass, then it ages out
  return eng.util.workingBlobHash(repo, rel) === when;
}

/** Locking a file by hand is the clearest possible "claim this one" - the exception goes. */
function dropExceptions(repo, paths) {
  try {
    const { at, taken } = readUnlocked(repo);
    for (const p of paths) delete at[p];
    eng.util.writeJson(exceptionsFile(repo), { at, taken });
  } catch {
    /* best effort */
  }
}

function writeExceptions(repo, paths, noticed = null) {
  try {
    const { at, taken } = readUnlocked(repo);
    for (const p of paths) at[p] = eng.util.workingBlobHash(repo, p);
    eng.util.writeJson(exceptionsFile(repo), { at, taken: noticed || taken });
  } catch {
    /* best effort */
  }
}

/**
 * Our files that a teammate unlocked or took over: { path, by, taken, key, mark }.
 *
 * The change is still in this working copy, so without this the next automatic pass claimed
 * such a file back within seconds - and to the person who pressed "Force unlock" it looked as
 * if the button did nothing.
 */
function takenAway(cfg, store) {
  const mine = new Set([cfg.owner, ...(Array.isArray(cfg.formerOwners) ? cfg.formerOwners : [])]);
  const out = [];
  for (const rec of locks.allLocks(store)) {
    const by = rec.status === 'released'
      ? rec.releaseReason === 'forced' && mine.has(rec.owner) && rec.forcedBy
      : rec.status === 'active' && rec.origin === 'override' && rec.displaced && mine.has(rec.displaced.owner) && rec.owner;
    if (!by || mine.has(by)) continue;
    out.push({ path: rec.path, by, taken: rec.status === 'active', key: queue.storePathFor(rec), mark: rec.createdAt + ' ' + (rec.status === 'released' ? rec.updatedAt : '') });
  }
  return out;
}
/**
 * Notice each of them once: leave the file alone until it is edited again, and return the new
 * ones so the person can be told who did it.
 */
function noteTakenAway(repo, cfg, store) {
  const seen = readUnlocked(repo).taken, now = takenAway(cfg, store);
  const news = now.filter(row => seen[row.key] !== row.mark);
  const live = Object.fromEntries(now.map(row => [row.key, row.mark]));
  if (news.length || Object.keys(seen).length !== now.length) {
    writeExceptions(repo, news.filter(row => !row.taken).map(row => row.path), live);
  }
  return news.map(({ path: file, by, taken }) => ({ path: file, by, byName: core._nameOf(store, cfg, by), taken }));
}

/**
 * One GitStore per repo, reused for the life of the process.
 *
 * ensureBranch() migrates the legacy branch and collapses history to an orphan commit
 * - once-per-repo concerns that were being paid on EVERY coordination call. Worse, it
 * starts by dropping the registry snapshot, so building a fresh store per op meant the
 * snapshot cache could never survive even a single overview (which reads the registry
 * twice). The store is rebuilt if the identity or the branch/remote it points at changes.
 */
const storeCache = new Map();
// When each project last had its claims compared with the working tree (see sync).
const fullPassAt = new Map(), FULL_PASS_MS = 20000;
const MAX_STORE_CACHE_REPOS = 48;
const unpublishedCache = new Map();
/**
 * @param {boolean} [allowFetch=true] whether building the store may hit the network to
 *   seed the registry ref. The read worker passes false so a first open never blocks first
 *   paint on a fetch; the net worker passes true so the ref actually gets its real content.
 */
function ctx(repo, allowFetch = true) {
  const cfg = loadConfig(repo);
  const key = `${cfg.remote}|${cfg.syncBranch}|${cfg.integrationBranch}`;
  let entry = storeCache.get(repo);
  if (!entry || entry.key !== key) {
    const store = locks.attachIndex(new GitStore(repo, cfg));
    store.ensureBranch({ allowFetch });
    // A store seeded local-only (empty orphan, no fetch yet) is cached so reads are fast,
    // but marked so the next net-lane use fetches the real registry into it.
    entry = { key, store, seeded: allowFetch };
  } else if (allowFetch && !entry.seeded) {
    entry.store.fetch(cfg.hookNetTimeoutMs);
    entry.store.reconcile();
    entry.seeded = true;
  }
  // Each store retains its parsed registry snapshot. Keep recent projects warm without
  // retaining every project visited in a long-running Team Radar session forever.
  storeCache.delete(repo);
  storeCache.set(repo, entry);
  while (storeCache.size > MAX_STORE_CACHE_REPOS) {
    storeCache.delete(storeCache.keys().next().value);
  }
  return { cfg, store: entry.store };
}

/** Convert a simple glob (with * and **) to a RegExp. */
function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*';
    } else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$');
}

/** True if `relPath` matches any ignore pattern (basename match if the pattern has no "/"). */
function matchesIgnore(relPath, patterns) {
  const base = relPath.split('/').pop();
  for (const p of patterns || []) {
    const re = globToRe(p);
    if (re.test(relPath)) return true;
    if (!p.includes('/') && re.test(base)) return true;
  }
  return false;
}

/** Owners explicitly retired from the shared access roster. */
function inactiveOwners(store) {
  const records = eng.presence.allRecords(store);
  const redirects = eng.presence.redirects(records);
  return new Set(
    records
      .filter((p) => p && p.owner && p.active === false && !redirects.has(p.owner))
      .map((p) => p.owner)
  );
}

/** A record timestamp, rejecting missing/invalid values instead of treating them as now. */
function recordTime(...values) {
  for (const value of values) {
    const n = Date.parse(value || 0);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function normalizeRanges(value) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const s = Math.max(1, Math.floor(Number(raw && raw.s)) || 1);
    const e = Math.max(s, Math.floor(Number(raw && raw.e)) || s);
    if (!out.some((r) => r.s === s && r.e === e)) out.push({ s, e });
  }
  return out.sort((a, b) => a.s - b.s || a.e - b.e);
}

/** Unity's asset and its .meta sidecar are one logical edit even though git sees two files. */
function unityInfo(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  const lower = rel.toLowerCase();
  const inAssets = lower === 'assets' || lower.startsWith('assets/');
  const meta = lower.endsWith('.meta');
  const assetPath = meta ? rel.slice(0, -5) : rel;
  const ext = path.posix.extname(assetPath).toLowerCase();
  let kind = 'file';
  if (ext === '.unity') kind = 'unity-scene';
  else if (ext === '.prefab') kind = 'unity-prefab';
  else if (ext === '.asset') kind = 'unity-asset';
  else if (meta && inAssets) kind = 'unity-meta';
  return {
    kind,
    isUnity: inAssets && (meta || ['.unity', '.prefab', '.asset'].includes(ext)),
    assetPath,
    metaPath: meta ? rel : `${rel}.meta`,
    relatedPaths: inAssets ? [meta ? assetPath : `${rel}.meta`] : [],
  };
}

function unityRelation(a, b) {
  if (!a || !b || a === b) return null;
  const ai = unityInfo(a);
  if (ai.relatedPaths.includes(b)) return 'unity-meta-sidecar';
  const bi = unityInfo(b);
  return bi.relatedPaths.includes(a) ? 'unity-meta-sidecar' : null;
}

function incomingRecordFor(store, cfg, relPath, blob) {
  return locks.allLocks(store).find((rec) =>
    rec &&
    !transfer.isExpired(rec, cfg) &&
    rec.path === relPath &&
    (
      (rec.handoffTo === cfg.owner && rec.transferBlob && (!blob || rec.transferBlob === blob)) ||
      (rec.owner === cfg.owner && rec.receivedTransferBlob && (!blob || rec.receivedTransferBlob === blob))
    )
  ) || null;
}

function severityRank(value) {
  return ({ critical: 4, high: 3, medium: 2, low: 1, info: 0 })[value] || 0;
}

const core = {
  /** Committed but not yet shared paths must not disappear between watcher events. */
  unpublishedPaths(repo) {
    if (!isInitialized(repo)) return [];
    const cfg = loadConfig(repo);
    const head = eng.util.gitOut(['rev-parse', '--verify', 'HEAD'], { cwd: repo });
    if (!/^[a-f0-9]{40,64}$/.test(head || '')) return [];
    const shared = eng.util.gitOut(['rev-parse', '--verify', '--quiet', `${cfg.remote}/${cfg.integrationBranch}`], { cwd: repo });
    // Without a shared branch nothing can be "not yet received by peers". Listing every
    // tracked file here made auto-claim take thousands of unchanged files in batches of
    // 32, and gc released each batch on its next pass, forever: a registry commit every
    // few seconds that kept a slow disk saturated in a project without a remote.
    if (!shared) return [];
    const key = repo + '|' + head + '|' + shared;
    if (unpublishedCache.has(key)) return unpublishedCache.get(key);
    const result = eng.util.runGit(['diff', '--name-only', '--no-renames', '-z', shared + '...' + head], { cwd: repo });
    if (!result.ok) return [];
    const paths = result.stdout.split('\0').filter(Boolean);
    unpublishedCache.set(key, paths);
    while (unpublishedCache.size > 48) unpublishedCache.delete(unpublishedCache.keys().next().value);
    return paths;
  },
  /** Clear this worker's local view after another worker changed shared registry state. */
  invalidateContext(repo) {
    invalidateConfig(repo);
    return { ok: true };
  },
  isInitialized(repo) {
    return isInitialized(repo);
  },

  init(repo, opts = {}) {
    // Two background callers may both observe an uninitialised repository. Keep
    // the ownership key minted by the first caller when the queued second runs.
    if (isInitialized(repo)) {
      const cfg = eng.config.loadLocalConfig(repo);
      return { ok: true, owner: cfg.owner, policy: cfg.policy };
    }
    const { cfg } = engine.initRepo(repo, opts);
    return { ok: true, owner: cfg.owner, policy: cfg.policy };
  },

  /** path -> {state, owner, branch, note} for active locks (local read, no network). */
  lockMap(repo) {
    if (!isInitialized(repo)) return {};
    const { cfg, store } = ctx(repo, false);
    const inactive = inactiveOwners(store);
    const map = {};
    for (const l of locks.allLocks(store)) {
      if (l.status !== 'active') continue;
      if (inactive.has(l.owner)) continue;
      const mine = l.owner === cfg.owner;
      // A teammate's LINE ranges are information, not a wall: you can still edit other
      // parts of the file. Only a deliberate whole-file lock actually blocks you, and
      // the UI has to say which one it is looking at.
      // The same rule the PreToolUse hook applies, so the app and the hook cannot say
      // different things about the same file. On a mergeable file - code, shaders, json -
      // only a deliberate Full Lock actually blocks anyone; a plain claim says "someone is
      // working here". On a scene or a prefab there is no such distinction: git cannot
      // merge them, so any claim is a wall.
      const mergeable = locks.lockModeFor(l.path, cfg) === 'lite';
      const advisoryOnly = !mine && (l.mode === 'lite' || (mergeable && l.escalated !== true));
      const state = mine
        ? 'self'
        : locks.isExpired(l, cfg.ttlHours)
        ? 'stale'
        : advisoryOnly
        ? 'lines'
        : 'busy';
      const cur = map[l.path];
      // A real block outranks an advisory line range, which outranks our own record.
      const rank = { self: 0, lines: 1, stale: 1, busy: 2 };
      // Our own file has TWO records - the whole-file claim and the line-level one - and
      // both rank 'self', so whichever git listed first won and the other was discarded.
      // The whole-file record carries `escalated`, the line-level one carries the lines,
      // so a first-wins pick threw away half the answer: Full Lock could report itself as
      // not escalated, which is why switching back to Lite Lock looked like it did
      // nothing. Merge them the way the Coordination summary already does.
      if (cur && mine && cur.state === 'self') {
        map[l.path] = {
          ...cur,
          mode: l.mode === 'lite' || cur.mode === 'lite' ? 'lite' : cur.mode,
          regions: cur.regions || l.regions || null,
          escalated: cur.escalated === true || l.escalated === true,
        };
        continue;
      }
      if (!cur || rank[state] > rank[cur.state]) {
        map[l.path] = {
          state,
          owner: l.owner,
          branch: l.branch,
          note: l.note || '',
          mode: l.mode || 'file',
          regions: l.regions || null,
          // A lock we got handed by the queue reads differently in the UI ("yours now")
          // than one we took ourselves.
          granted: mine && l.origin === 'queue-turn',
          handoffTo: l.handoffTo || null,
          // Whether this claim shuts the file to everyone, and whether it could be
          // otherwise - the menu needs both to offer the right switch.
          escalated: l.escalated === true,
          mergeable,
          claimPath: l.path,
          related: false,
        };
      }
    }
    // A published receipt protects only checkouts that have not received that work.
    // It is not an active editing claim, and fetching refs alone cannot clear it.
    const incomingPublished = eng.delivery.pending(repo, cfg, store);
    const applying = incomingPublished.length && locks.inProgressOperation(repo);
    if (!applying) for (const rec of incomingPublished) {
      if (map[rec.path]?.state === 'busy') continue;
      map[rec.path] = { state: 'busy', owner: rec.owner, branch: rec.integrationBranch, note: '',
        mode: 'file', regions: null, mergeable: false, escalated: true, claimPath: rec.path, related: false,
        requiresPull: true, phase: 'published' };
    }
    // Project Unity ownership onto the adjacent asset/.meta row. This is enforcement,
    // not merely forecast decoration: staging and other main-process guards consume this
    // map, so exact-path-only entries would let the unrecorded half bypass the claim.
    const rank = { self: 0, lines: 1, stale: 1, busy: 2 };
    for (const [claimPath, entry] of Object.entries({ ...map })) {
      for (const relatedPath of locks.relatedCoordinationPaths(claimPath)) {
        const projectedState = entry.state === 'lines' ? 'busy' : entry.state;
        const cur = map[relatedPath];
        if (cur && rank[cur.state] >= rank[projectedState]) continue;
        map[relatedPath] = {
          ...entry,
          state: projectedState,
          mode: 'file',
          regions: null,
          escalated: projectedState === 'busy',
          mergeable: locks.lockModeFor(relatedPath, cfg) === 'lite',
          claimPath,
          related: true,
        };
      }
    }
    // Overlay the queue so a row can show "#2 in line" and "N waiting behind you".
    for (const rec of queue.allRecords(store)) {
      if (!queue.isLive(rec, cfg)) continue;
      const entry = map[rec.path] || (map[rec.path] = { state: 'free', owner: null, branch: '', note: '', mode: rec.mode || 'file', regions: null });
      if (rec.owner === cfg.owner) {
        entry.queued = true;
        entry.queuePos = queue.positionOf(store, cfg, rec.path, cfg.owner);
      } else {
        entry.waiters = (entry.waiters || 0) + 1;
      }
    }
    return map;
  },

  /**
   * Apply the same line-aware edit verdict as the Claude hook to the built-in editor.
   * The input range is measured in the current working file; shared region records use
   * integration-branch coordinates, so map it before checking overlap.
   */
  editGuard(repo, relPath, workingRange) {
    if (!isInitialized(repo)) return { conflict: false };
    const rel = String(relPath || '').replace(/\\/g, '/');
    const { cfg, store } = ctx(repo, false);
    const inactive = inactiveOwners(store);
    if (locks.isSelfOwned(rel)) {
      return { conflict: false };
    }
    const incoming = eng.delivery.pending(repo, cfg, store, locks.coordinationUnitPaths(rel));
    if (incoming.length && !locks.inProgressOperation(repo)) return {
      conflict: true, owner: incoming[0].owner, kind: 'published', requiresPull: true, at: null,
    };
    for (const related of locks.relatedCoordinationPaths(rel)) {
      const held = locks.foreignClaimOnPath(store, cfg, related, repo, inactive);
      if (held) {
        return {
          conflict: true,
          owner: held.owner,
          kind: 'unity-pair',
          at: null,
          claimPath: related,
        };
      }
    }
    if (locks.lockModeFor(rel, cfg) === 'lite') {
      // Mapping working lines onto the integration branch may invoke git. Most saves have
      // no foreign record at all, so answer from the registry snapshot before paying for it.
      const whole = locks.getLock(store, rel);
      const possibleFull = whole && whole.status === 'active' && whole.owner !== cfg.owner &&
        !inactive.has(whole.owner) && whole.escalated === true &&
        !locks.isExpired(whole, cfg.ttlHours);
      const possibleRegions = locks.otherRegionRecords(store, rel, cfg.owner, inactive)
        .some((record) => !locks.isExpired(record, cfg.ttlHours));
      if (!possibleFull && !possibleRegions) return { conflict: false };
      const range = locks.workingRangeToBase(repo, cfg, rel, workingRange);
      return { ...locks.classifyRegionEdit(store, cfg, rel, range, repo, inactive), range };
    }
    const verdict = locks.classify(store, cfg, rel, repo, inactive);
    return {
      conflict: verdict.state === 'busy',
      owner: verdict.lock && verdict.lock.owner,
      kind: 'file',
      at: null,
    };
  },

  /** Full coordination summary (local read, no network). */
  summary(repo) {
    if (!isInitialized(repo)) return { initialized: false };
    const { cfg, store } = ctx(repo, false);
    const inactive = inactiveOwners(store);
    const all = locks.allLocks(store)
      .filter((l) => l.status === 'active' && !inactive.has(l.owner));
    // One row per file, not one per record.
    //
    // A claimed .cs has two records under locks/: the whole-file claim, and the
    // line-level record for the lines actually edited. Both are ours and both were
    // listed, so Entity.cs appeared twice and the count said 2 for one file. The
    // line-level record is the more specific of the two, so it wins - it carries the
    // lines - while the whole-file one contributes anything the other lacks.
    const byPath = new Map();
    const publishedRecords = store.publishedRecords();
    const hintRevision = cfg.aiHints === true ? store.publishedPrefix('hints/', publishedRecords, 512).version : '';
    const presenceOf = new Map();
    const seenOf = l => {
      if (!presenceOf.has(l.owner)) presenceOf.set(l.owner, eng.presence.seenAt(store, l.owner));
      return Math.max(Date.parse(l.updatedAt || 0) || 0, presenceOf.get(l.owner));
    };
    for (const l of all) {
      if (l.owner !== cfg.owner) continue;
      const publicationPending = !publishedRecords.has(locks.recordStorePath(l));
      const cur = byPath.get(l.path);
      if (!cur) { byPath.set(l.path, { ...l, publicationPending }); continue; }
      const better = l.mode === 'lite' && cur.mode !== 'lite' ? l : cur;
      const other = better === l ? cur : l;
      byPath.set(l.path, { ...other, ...better, escalated: cur.escalated === true || l.escalated === true,
        publicationPending: cur.publicationPending || publicationPending });
    }
    const mineLocks = [...byPath.values()];
    const incomingPublished = eng.delivery.pending(repo, cfg, store);
    const incomingPaths = new Set(incomingPublished.flatMap(rec => locks.coordinationUnitPaths(rec.path)));
    // Who is stuck behind each lock we hold - this is what makes "you are blocking
    // someone" discoverable instead of something the other person has to come and ask about.
    const waitersByPath = {};
    for (const l of mineLocks) {
      const w = queue.waitersFor(store, cfg, l.path).filter((r) => r.owner !== cfg.owner);
      if (w.length) waitersByPath[l.path] = w.map((r) => ({ owner: r.owner, since: r.createdAt, note: r.note || '' }));
    }
    return {
      initialized: true,
      owner: cfg.owner,
      ownerName: cfg.displayName || displayName(cfg.owner),
      policy: cfg.policy,
      integrationBranch: cfg.integrationBranch,
      // Named so callers can build the remote-tracking ref without guessing at origin.
      remote: cfg.remote,
      integrationBranchShared: !!cfg.integrationBranchShared,
      integrationBranchSetBy: cfg.integrationBranchSetBy || '',
      // The repo owner and any pending "origin moved" announcement (see config.buildConfig).
      // remoteMoveTrusted is the only one the banner acts on; the rest are for the owner-only
      // announce control and the "owner changed" notice.
      isOwner: !!cfg.isOwner,
      remoteMoveOwnerId: cfg.remoteMoveOwnerId || '',
      remoteMoveOwnerName: cfg.remoteMoveOwnerName || '',
      remoteMove: cfg.remoteMove || null,
      remoteMoveTrusted: !!cfg.remoteMoveTrusted,
      // The origin URL as it stands on this machine, so the renderer can tell whether the
      // move is already applied here without a round trip of its own.
      originUrl: redactRemoteCredentials(currentRemoteUrl(repo, cfg.remote)),
      // What we are waiting for, with our place in each line.
      queue: queue.myEntries(store, cfg).map((r) => {
        const { holder, eligible } = queue.nextFor(store, cfg, r.path);
        return {
          path: r.path,
          position: queue.positionOf(store, cfg, r.path, cfg.owner),
          total: queue.waitersFor(store, cfg, r.path).length,
          holder,
          holderAway: holder ? core._isAway(store, cfg, r.path) : false,
          ready: !incomingPaths.has(r.path) && !holder && eligible.some((e) => e.owner === cfg.owner),
          requiresPull: incomingPaths.has(r.path),
          since: r.createdAt,
          mode: r.mode,
          note: r.note || '',
        };
      }),
      waitersByPath,
      // Locks the queue claimed for us since we last looked, plus hand-offs aimed at us.
      grantedToMe: mineLocks.filter((l) => l.origin === 'queue-turn').map((l) => l.path),
      // Why each of your own claims is still held. A lock that will not release is the
      // one thing about this system a person cannot debug from the outside: the file looks
      // identical to the shared branch, so "still locked" reads as broken rather than as
      // "your work is on a branch nobody has merged". Naming the branch turns a bug report
      // into a decision.
      // Read straight off the records. This used to re-derive "why is this still held"
      // with two or three git invocations PER CLAIM, on every summary - and a summary runs
      // after every stage, commit, push and checkout. At 130 changed files that was
      // hundreds of processes per action, which is precisely the "ten seconds to stage,
      // thirty to commit" report. gc now stamps unmergedOn onto the record when it
      // evaluates the claim (under its own change-detection cache), so the UI's question
      // costs a registry read and nothing else.
      mine: mineLocks,
      published: eng.delivery.allRecords(store).filter(rec => rec.owner === cfg.owner)
        .map(rec => ({ ...rec, publicationPending: !publishedRecords.has(eng.delivery.storePath(rec.path, rec.owner)) })),
      incomingPublished,
      others: all
        .filter((l) => l.owner !== cfg.owner)
        .map((l) => ({
          path: l.path,
          owner: l.owner,
          branch: l.branch,
          note: l.note || '',
          mode: l.mode || 'file',
          phase: l.phase || 'working',
          regions: l.regions || null,
          stale: locks.isExpired(l, cfg.ttlHours),
          away: Date.now() - seenOf(l) > (cfg.awayMinutes || 12) * 60000,
          // How long since their app last said anything, so the interface can name the gap
          // instead of only flagging it.
          lastSeen: seenOf(l) ? new Date(seenOf(l)).toISOString() : '',
          // What their work produced, and where it lives. Carried so the file can be READ
          // from here when they have pushed it somewhere - a claim you can look inside is
          // the difference between "wait for it" and knowing whether you need to.
          divergedBlob: l.divergedBlob || '',
          workBranch: l.workBranch || '',
        })),
      deferred: deferred.pending(repo),
      members: core._members(store, cfg),
      autoClaimLocalChanges: true,
      autoClaimNewFiles: true,
      // Content publication remains a separate, explicit consent after upgrading.
      publishWorkingCopy: cfg.publishWorkingCopy === true && cfg.publishWorkingCopyConsent === true,
      aiHints: cfg.aiHints === true,
      // The summary already has the published paths. Only request the separate
      // hint payload when published hints exist and the snapshot changed.
      hintRevision,
      notifications: cfg.notifications !== false,
      lockIgnore: cfg.lockIgnore || [],
      // Still a plain list of paths for anything reading the summary - the version each
      // was excepted at is bookkeeping, not something a caller needs.
      exceptions: Object.keys(readExceptions(repo)),
    };
  },

  /**
   * Normalised coordination facts for a pre-flight Conflict Forecast.
   *
   * This is deliberately local-only: the caller decides when to sync, then combines this
   * snapshot with its own working-tree and incoming-branch paths. `paths` scopes the risk
   * list; `localRanges[path]` makes lite-lock overlap exact instead of merely possible.
   * Claims themselves are returned even without a scope so a multi-repo dashboard can cache
   * and join the data without reverse-engineering summary().
   */
  conflictForecast(repo, options = {}) {
    if (!isInitialized(repo)) {
      return {
        schemaVersion: 1, initialized: false, generatedAt: nowIso(), owner: '',
        integrationBranch: '', targets: [], team: [], claims: [], handoffs: [], relations: [], risks: [],
        counts: { critical: 0, high: 0, medium: 0, low: 0, info: 0, blocking: 0 },
      };
    }
    const { cfg, store } = ctx(repo, false);
    const inactive = inactiveOwners(store);
    const members = core._members(store, cfg);
    const memberByOwner = new Map(members.flatMap(m => [m.owner, ...(m.aliases || [])].map(owner => [owner, m])));
    const includeSelf = options.includeSelf === true;
    const localRanges = {};
    for (const [p, ranges] of Object.entries(options.localRanges || options.rangesByPath || {})) {
      localRanges[String(p).replace(/\\/g, '/')] = normalizeRanges(ranges);
    }
    const explicitTargets = Array.isArray(options.paths) ? options.paths : [];
    const targets = [...new Set([...explicitTargets, ...Object.keys(localRanges)]
      .filter(Boolean).map((p) => String(p).replace(/\\/g, '/')))];

    // A lite file commonly has an advisory whole-file record plus a line record. Merge by
    // owner+path so consumers never double-count one person's work.
    const grouped = new Map();
    for (const rec of locks.allLocks(store)) {
      if (!rec || rec.status !== 'active' || inactive.has(rec.owner)) continue;
      if (!includeSelf && rec.owner === cfg.owner) continue;
      const key = `${rec.owner}\0${rec.path}`;
      const cur = grouped.get(key) || null;
      const regions = normalizeRanges([...(cur && cur.regions || []), ...(rec.regions || [])]);
      const newer = !cur || recordTime(rec.updatedAt, rec.createdAt) >= recordTime(cur.updatedAt, cur.createdAt) ? rec : cur;
      grouped.set(key, {
        ...(cur || {}),
        ...newer,
        regions,
        escalated: !!((cur && cur.escalated) || rec.escalated),
      });
    }

    const claims = [...grouped.values()].map((rec) => {
      const mergeable = locks.lockModeFor(rec.path, cfg) === 'lite';
      const regions = normalizeRanges(rec.regions);
      const wholeFile = !mergeable || rec.escalated === true;
      const member = memberByOwner.get(rec.owner) || null;
      const stale = locks.isExpired(rec, cfg.ttlHours);
      const lastSeen = member && member.lastSeen
        ? new Date(member.lastSeen).toISOString()
        : rec.updatedAt || rec.createdAt || null;
      const away = member ? !!member.away : Date.now() - recordTime(lastSeen) > (cfg.awayMinutes || 12) * 60000;
      const unity = unityInfo(rec.path);
      return {
        path: rec.path,
        owner: rec.owner,
        ownerName: member?.ownerName || displayName(rec.owner),
        branch: rec.branch || '',
        integrationBranch: rec.integrationBranch || null,
        integrationMismatch: !!(member && member.integrationMismatch),
        note: rec.note || '',
        scope: wholeFile ? 'whole-file' : regions.length ? 'line-ranges' : 'advisory-file',
        mode: rec.mode === 'lite' ? 'lite' : 'file',
        mergeable,
        escalated: rec.escalated === true,
        regions,
        stale,
        away,
        lastSeen,
        unity,
        wip: {
          state: rec.transferBlob ? 'handoff' : rec.divergedBlob ? 'advertised' : 'unknown',
          blob: rec.transferBlob || rec.divergedBlob || null,
          branch: rec.workBranch || rec.branch || '',
          // A divergedBlob says what their work produced. It does not prove this checkout
          // has fetched the optional WIP ref, so consumers must not label it downloaded.
          availableLocally: !!(rec.transferBlob && eng.util.refExists(repo, rec.transferRef || transfer.refFor(rec.path))),
        },
        handoff: rec.handoffTo ? {
          to: rec.handoffTo,
          note: rec.handoffNote || '',
          at: rec.transferAt || rec.handoffAt || null,
          blob: rec.transferBlob || null,
        } : null,
      };
    }).sort((a, b) => a.path.localeCompare(b.path) || a.owner.localeCompare(b.owner));

    const relations = [];
    const relationKeys = new Set();
    for (const claim of claims) {
      for (const related of claim.unity.relatedPaths) {
        const key = [claim.path, related].sort().join('\0');
        if (relationKeys.has(key)) continue;
        relationKeys.add(key);
        relations.push({ from: claim.path, to: related, kind: 'unity-meta-sidecar' });
      }
    }

    const risks = [];
    const scope = targets.length ? targets : claims.map((c) => c.path);
    for (const claim of claims) {
      for (const target of scope) {
        const relation = claim.path === target ? 'direct' : unityRelation(target, claim.path);
        if (!relation) continue;
        const ours = localRanges[target] || [];
        const overlaps = relation === 'direct' && claim.scope === 'line-ranges' && ours.length
          ? claim.regions.filter((theirs) => ours.some((mine) => locks.rangesOverlap(theirs, mine)))
          : [];
        let kind;
        let severity;
        let blocking;
        if (claim.stale) {
          kind = 'stale-claim'; severity = 'low'; blocking = false;
        } else if (relation !== 'direct') {
          kind = 'unity-related-claim'; severity = 'high'; blocking = true;
        } else if (claim.scope === 'whole-file') {
          kind = claim.unity.kind === 'unity-scene' || claim.unity.kind === 'unity-prefab'
            ? 'unity-whole-file-claim'
            : 'whole-file-claim';
          severity = claim.unity.isUnity ? 'critical' : 'high';
          blocking = true;
        } else if (overlaps.length) {
          kind = 'overlapping-lines'; severity = 'critical'; blocking = true;
        } else if (claim.scope === 'line-ranges' && ours.length) {
          kind = 'non-overlapping-lines'; severity = 'info'; blocking = false;
        } else {
          kind = 'claimed-lines'; severity = 'medium'; blocking = false;
        }
        risks.push({
          targetPath: target,
          claimPath: claim.path,
          relation,
          kind,
          severity,
          blocking,
          owner: claim.owner,
          ownerName: claim.ownerName,
          branch: claim.branch,
          note: claim.note,
          scope: claim.scope,
          regions: claim.regions,
          localRanges: ours,
          overlapRegions: overlaps,
          stale: claim.stale,
          away: claim.away,
          lastSeen: claim.lastSeen,
          wip: claim.wip,
          unity: claim.unity,
        });
      }
    }

    const handoffs = [];
    for (const rec of locks.allLocks(store)) {
      if (!rec || rec.handoffTo !== cfg.owner || !rec.transferBlob) continue;
      const state = transfer.inspect(repo, rec.path, rec.transferBlob);
      const row = {
        path: rec.path,
        from: rec.transferFrom || rec.owner,
        fromName: memberByOwner.get(rec.transferFrom || rec.owner)?.ownerName || displayName(rec.transferFrom || rec.owner),
        note: rec.handoffNote || '',
        at: rec.transferAt || rec.handoffAt || null,
        blob: rec.transferBlob,
        size: rec.transferSize || 0,
        binary: rec.transferBinary === true,
        additions: rec.transferAdditions ?? null,
        deletions: rec.transferDeletions ?? null,
        localState: state.localState || 'unknown',
        wouldOverwrite: !!state.wouldOverwrite,
      };
      handoffs.push(row);
      if (targets.includes(rec.path) && state.wouldOverwrite) {
        risks.push({
          targetPath: rec.path,
          claimPath: rec.path,
          relation: 'direct',
          kind: 'incoming-handoff-overwrite',
          severity: 'critical',
          blocking: true,
          owner: row.from,
          ownerName: row.fromName,
          branch: '', note: row.note, scope: 'handoff', regions: [], localRanges: localRanges[rec.path] || [],
          overlapRegions: [], stale: false, away: false, lastSeen: row.at, wip: { state: 'handoff', blob: row.blob },
          unity: unityInfo(rec.path),
        });
      }
    }

    risks.sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || a.targetPath.localeCompare(b.targetPath));
    const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, blocking: 0 };
    for (const risk of risks) {
      counts[risk.severity]++;
      if (risk.blocking) counts.blocking++;
    }
    return {
      schemaVersion: 1,
      initialized: true,
      generatedAt: nowIso(),
      owner: cfg.owner,
      integrationBranch: cfg.integrationBranch,
      targets,
      team: members,
      claims,
      handoffs,
      relations,
      risks,
      counts,
    };
  },

  /**
   * Auto-claim every changed path that isn't already claimed by us and isn't ignored.
   * One batched write + push. Returns the list actually claimed.
   */
  autoClaimChanges(repo, changedPaths) {
    if (eng.coordinationMode.isOffline()) return { ok: false, offline: true, claimed: [], regioned: [], errorCode: 'COORDINATION_OFFLINE' };
    if (!Array.isArray(changedPaths) || !changedPaths.length) return { ok: true, claimed: [], skipped: [] };
    // Looking at an old commit is not work on the shared branch (the Claude hook agrees).
    if (eng.util.currentBranch(repo) === 'DETACHED') return { ok: true, claimed: [], skipped: changedPaths, reason: 'detached' };
    if (!isInitialized(repo)) core.init(repo);
    const cfg = { ...loadConfig(repo), _registryOnlyPreflight: true };
    const netTimeout = interactiveNetTimeout(cfg);
    const eligible = locks.eligibleAutomaticPaths(repo, changedPaths, cfg);
    if (!eligible.ok) return { ok: false, claimed: [], skipped: changedPaths, reason: 'local-paths-unverified' };
    const allowed = eligible.paths;
    const withheld = changedPaths.filter((p) => !allowed.has(p));
    changedPaths = [...new Set(changedPaths.filter((p) => allowed.has(p)))];
    if (!changedPaths.length) return { ok: true, claimed: [], skipped: withheld };
    const { store } = ctx(repo, false);
    const ignore = cfg.lockIgnore || [];
    const exceptions = readExceptions(repo);
    // One batch of git answers for the whole change set. Minting a claim costs about
    // ten git processes on its own; at 130 modified files that was over a thousand,
    // all of it behind the busy spinner after a discard or a branch switch.
    const pre = locks.gcPrecomp(repo, cfg, changedPaths, {
      regionPaths: changedPaths.filter(rel => locks.lockModeFor(rel, cfg) === 'lite'),
    });
    const changes = [];
    const claimed = [];
    // Paths we will never claim. Reported back so the caller can stop offering them:
    // otherwise it re-sends the same list forever and every pass costs a network round
    // trip for zero claims.
    const skipped = [...withheld];
    // The subset of  that can never change: safe for the caller to cache.
    const permanent = [];
    // Kept apart from `changes`: whole-file claims are re-checked against teammates
    // after the fetch below, while a region record just states which lines YOUR working
    // tree touches - it never needs to win a race with anyone.
    const regionChanges = [];
    const regioned = [];
    for (const rel of changedPaths) {
      // .claude-connector/ is this machine's own settings. It is not user-ignorable,
      // because claiming it is always wrong: every machine's copy legitimately differs
      // from the shared branch, so the claim can never resolve and has to be cleared by
      // hand. Both people in the field report were holding config.json.
      // Two different kinds of "no", and the caller must not treat them alike.
      //
      // Self-owned and ignore-matched are facts about the path: they will be true next
      // time too, so the caller can stop offering them. An expired hand-unlock is a fact
      // about RIGHT NOW - the file becomes claimable again the moment it is edited. The
      // caller used to remember every refusal for the life of the session, so a file
      // refused once was never offered again, and a text asset walked into a merge
      // unclaimed because of a "no" from an hour earlier.
      if (locks.isSelfOwned(rel) || matchesIgnore(rel, ignore)) {
        skipped.push(rel);
        permanent.push(rel);
        continue;
      }
      if (exceptionHolds(repo, exceptions, rel)) { skipped.push(rel); continue; }
      // Mergeable code ("lite") is never whole-file locked - git merges non-overlapping
      // line edits. It used to be skipped entirely, which meant a file edited by hand in
      // Rider registered nothing at all and only Claude's edits were visible to the team.
      // Now the app publishes the same line ranges the Claude hook does.
      if (locks.lockModeFor(rel, cfg) === 'lite') {
        let hunks = locks.fileHunks(repo, cfg, rel, pre);
        const mine = locks.ownRegionRecord(store, rel, cfg.owner);
        // A diff-driver/filter failure says nothing about whether the edit vanished.
        // Preserve an existing claim; for a new known-local change use whole-file range.
        if (hunks === null) {
          if (mine && mine.status === 'active') continue;
          hunks = [{ s: 1, e: 1e9 }];
        }
        if (!hunks.length) continue; // identical to base: nothing to claim
        // No-op guard: re-publishing identical ranges would commit on every poll.
        if (mine && mine.status === 'active' &&
            JSON.stringify(mine.regions) === JSON.stringify(hunks) &&
            (mine.baselineBlob || null) === (hunks.baselineBlob || null) &&
            mine.workingHash === pre.working.get(rel)) continue;
        const rec = locks.makeRegionRecord(repo, cfg, rel, hunks, {
          origin: 'auto-desktop',
          createdAt: mine ? mine.createdAt : undefined,
        });
        regionChanges.push({ path: locks.regionStorePath(rel, cfg.owner), content: JSON.stringify(rec, null, 2) + '\n' });
        regioned.push(rel);
        continue;
      }
      const cl = locks.classify(store, cfg, rel);
      if (cl.state === 'self' || cl.state === 'busy') continue; // already ours / someone else's
      const rec = locks.makeClaimRecord(repo, cfg, rel, { note: 'local change', origin: 'auto-desktop' }, pre);
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(rec, null, 2) + '\n' });
      claimed.push(rel);
    }
    // Network only when there is actually something to publish. This used to fetch
    // unconditionally, up front, so a pass that claimed nothing still paid two fetches.
    if (!changes.length && !regionChanges.length) return { ok: true, claimed, skipped, permanent, regioned };

    store.fetch(netTimeout, { registryOnly: true });
    store.reconcile();
    if (eng.coordinationMode.isOffline() || !require(path.join(eng.base, 'coordination-safety')).freshness(store).registry) {
      return { ok: false, claimed: [], regioned: [], skipped: changedPaths, errorCode: 'COORDINATION_UNAVAILABLE', hasRemote: store.hasRemote(), synchronized: false };
    }
    const decisionTip = store.captureSnapshotTip();
    const incoming = eng.delivery.pendingByPath(repo, cfg, store, changedPaths);
    // Taken from us in the very list that has just arrived: the next sync records it and says so.
    const seenTaken = readUnlocked(repo).taken;
    for (const row of takenAway(cfg, store)) if (!row.taken && seenTaken[row.key] !== row.mark) incoming.set(row.path, null);
    // All ownership decisions use this verified, guarded snapshot.
    const final = [];
    const kept = [];
    for (let i = 0; i < claimed.length; i++) {
      if (incoming.has(claimed[i]) || locks.coordinationConflict(store, cfg, claimed[i], repo).conflict) continue;
      final.push(changes[i]);
      kept.push(claimed[i]);
    }
    const safeRegions = regionChanges.filter(ch => {
      const rec = JSON.parse(ch.content);
      if (incoming.has(rec.path)) return false;
      return rec.regions.every(range => !locks.classifyRegionEdit(store, cfg, rec.path, range, repo).conflict) &&
        !locks.relatedCoordinationPaths(rec.path).some(p => locks.foreignClaimOnPath(store, cfg, p, repo));
    });
    const safeRegionByPath = new Map(safeRegions.map(ch => { const record = JSON.parse(ch.content); return [record.path, record]; }));
    const batch = [...final, ...safeRegions].map(ch => ({ ...ch, expectedTip: decisionTip }));
    let pushed = { ok: true };
    if (batch.length) {
      if (eng.coordinationMode.isOffline()) return { ok: false, offline: true, claimed: [], regioned: [], errorCode: 'COORDINATION_OFFLINE' };
      store.write(batch, `connector: auto-claim ${kept.length} lock(s), ${safeRegions.length} region(s) by ${cfg.owner}`);
      pushed = store.hasRemote() ? store.push(netTimeout, {
        claimGuards: final.map((ch) => ({ path: ch.path, owner: cfg.owner })),
      }) : { ok: true, skipped: true, reason: 'local-only' };
      // The server's successful lease-protected push is the acquisition receipt.
      // Re-fetch only an ambiguous/skipped outcome, not every successful batch.
      if (pushed?.ok !== true || pushed.skipped) {
        store.fetch(netTimeout, { registryOnly: true });
        store.reconcile();
      }
    }
    const finalFetchVerified = !store.hasRemote() || require(path.join(eng.base, 'coordination-safety')).freshness(store).registry;
    const verified = finalFetchVerified ? kept.filter((rel) => {
      const rec = locks.getLock(store, rel);
      return rec && rec.status === 'active' && rec.owner === cfg.owner;
    }) : [];
    for (const rel of kept) if (!verified.includes(rel)) skipped.push(rel);
    const verifiedRegions = finalFetchVerified && pushed?.ok ? regioned.filter(rel => {
      const rec = locks.ownRegionRecord(store, rel, cfg.owner), expected = safeRegionByPath.get(rel);
      return expected && rec?.status === 'active' && JSON.stringify(rec.regions) === JSON.stringify(expected.regions) &&
        (rec.baselineBlob || null) === (expected.baselineBlob || null);
    }) : [];
    return { ok: finalFetchVerified && pushed?.ok === true, claimed: pushed?.ok ? verified : [], skipped, permanent, regioned: verifiedRegions,
      hasRemote: store.hasRemote(), synchronized: finalFetchVerified && pushed?.ok === true, pushed };
  },

  /** Has the holder of `rel` stopped giving signs of life? (surfaced, never acted on automatically) */
  _isAway(store, cfg, rel) {
    const rec = queue.lockRecordFor(store, rel, null);
    if (!rec || rec.status !== 'active') return false;
    const seen = Math.max(Date.parse(rec.updatedAt || 0) || 0, eng.presence.seenAt(store, rec.owner));
    return Date.now() - seen > (cfg.awayMinutes || 12) * 60000;
  },

  /** The name a person chose, for a message; falls back to what their key says. */
  _nameOf(store, cfg, owner) {
    const member = core._members(store, cfg).find(m => m.owner === owner || m.aliases?.includes(owner));
    return member?.ownerName || displayName(owner);
  },

  /**
   * The team roster, derived from the registry itself (every owner that ever held a
   * lock or queued for one) - there is no server to ask, and this is what populates
   * the "hand off to..." picker.
   */
  _members(store, cfg) {
    // The anonymous key a desktop uses for the seconds before its profile is read is not a
    // person. A never-verified heartbeat under it reached the shared registry with the first
    // successful Sync and showed every machine a second "GrandMax". Such a heartbeat is no
    // roster row; locks or queue entries under that key still are, so nothing is hidden.
    const presenceRecords = eng.presence.allRecords(store)
      .filter(p => !(/^participant#[a-f0-9]{8,64}$/i.test(String(p.owner || '')) && !p.verifiedAt && !p.redirectTo));
    const redirects = eng.presence.redirects(presenceRecords);
    const ownIds = eng.presence.localIds(cfg);
    const preferred = new Map();
    for (const p of presenceRecords) {
      if (p.active === false) continue;
      const id = eng.presence.installationId(redirects.get(p.owner) || p.owner);
      const at = Date.parse(p.displayNameUpdatedAt || p.at || 0) || 0;
      if (id && (!preferred.has(id) || preferred.get(id).at < at)) preferred.set(id, { owner: redirects.get(p.owner) || p.owner, at });
    }
    const groups = new Map();
    const groupFor = owner => {
      const redirected = redirects.get(owner) || owner;
      const id = eng.presence.installationId(redirected);
      const self = redirected === cfg.owner || owner === cfg.owner || (id && ownIds.has(id));
      const key = self ? cfg.owner : id ? '#' + id : redirected;
      if (!groups.has(key)) groups.set(key, { owner: self ? cfg.owner : preferred.get(id)?.owner || redirected, ownerName: '', aliases: new Set(), self, nameAt: 0, style: null });
      const group = groups.get(key);
      group.aliases.add(owner);
      return group;
    };
    const seen = new Map();
    const branchOf = new Map(); // owner -> the integration branch THEIR machine uses
    const inactive = inactiveOwners(store);
    const note = (owner, ts, integ) => {
      if (!owner || inactive.has(owner)) return;
      owner = groupFor(owner).owner;
      const t = Date.parse(ts || 0) || 0;
      if (!seen.has(owner) || seen.get(owner) < t) {
        seen.set(owner, t);
        if (integ) branchOf.set(owner, integ);
      }
    };
    // Historical tombstones are not teammates. They only prove that this installation
    // existed once, which is the exact roster leak this access lease replaces.
    for (const l of locks.allLocks(store)) {
      if (l.status === 'active') note(l.owner, l.updatedAt, l.integrationBranch);
    }
    for (const q of queue.allRecords(store)) {
      if (queue.isLive(q, cfg)) note(q.owner, q.updatedAt, q.integrationBranch);
    }
    // The only one of the three that answers "are they here". The other two answer "when did
    // they last claim or release something", which stops moving the moment somebody holds
    // nothing - and then reads as an absence that was never real.
    for (const p of presenceRecords) {
      if (p.active === false) continue;
      const group = groupFor(p.owner);
      const nameAt = Date.parse(p.displayNameUpdatedAt || p.updatedAt || p.at || 0) || 0;
      if (typeof p.displayName === 'string' && p.displayName && nameAt >= group.nameAt) {
        group.ownerName = p.displayName;
        group.nameAt = nameAt;
        group.style = eng.presence.compactStyle(p.style);
      }
      note(p.owner, p.at, p.integrationBranch);
    }
    const byOwner = new Map([...groups.values()].map(g => [g.owner, g]));
    const awayMs = (cfg.awayMinutes || 12) * 60000;
    return [...seen]
      .map(([owner, ts]) => ({
        owner,
        ownerName: byOwner.get(owner)?.self && cfg.displayName ? cfg.displayName : byOwner.get(owner)?.ownerName || displayName(owner),
        aliases: [...(byOwner.get(owner)?.aliases || [])],
        style: byOwner.get(owner)?.style || null,
        lastSeen: ts || null,
        away: !ts || Date.now() - ts > awayMs,
        self: byOwner.get(owner)?.self || owner === cfg.owner,
        // Their integration branch, and whether it matches ours. A machine resolving
        // against a branch the team does not merge into holds every claim forever, and
        // the only symptom used to be somebody else asking why a file never freed.
        integrationBranch: branchOf.get(owner) || null,
        integrationMismatch: !!branchOf.get(owner) && branchOf.get(owner) !== cfg.integrationBranch,
      }))
      .sort((a, b) => (a.away === b.away ? b.lastSeen - a.lastSeen : a.away ? 1 : -1));
  },

  /**
   * Retire every coordination task owned by the named users in one registry commit.
   * Tombstones are mandatory: deleting a blob lets an older clone resurrect it on union.
   */
  _retireOwners(store, cfg, owners, reason, options = {}) {
    const targets = new Set((owners || []).filter(Boolean));
    if (!targets.size) return { owners: [], released: [], dequeued: [] };
    // Pin the whole decision before reading any individual record. If the registry moves
    // while those reads are in progress (including before owner-set capture), every change
    // is cancelled. Owner-set guards then provide the narrower second line of defence on
    // each ref-CAS retry.
    const hasExpectedTip = Object.prototype.hasOwnProperty.call(options, 'expectedTip');
    const expectedTip = hasExpectedTip
      ? options.expectedTip
      : (typeof store.captureSnapshotTip === 'function' ? store.captureSnapshotTip() : undefined);
    const lockRecords = locks.allLocks(store);
    const queueRecords = queue.allRecords(store);
    const presenceRecords = eng.presence.allRecords(store);
    const presenceByOwner = new Map(presenceRecords.map((p) => [p.owner, p]));
    // Retirement is one decision per owner, not a bag of independent tombstones. Every
    // change carries the same snapshot conditions: if that owner renews presence, changes
    // a known record, OR creates/re-owns a brand-new lock/queue path before our ref CAS
    // lands, the whole stale retirement is skipped.
    const conditionsByOwner = new Map();
    for (const owner of targets) {
      const expected = [];
      const add = (path, oid) => {
        if (!path || expected.some((x) => x.path === path)) return;
        expected.push({ path, oid: oid || null });
      };
      const presencePath = eng.presence.presenceStorePath(owner);
      const presence = presenceByOwner.get(owner);
      if (presence && presence._storeOid) add(presencePath, presence._storeOid);
      else if (typeof store.readVersioned === 'function') {
        add(presencePath, store.readVersioned(presencePath).oid);
      }
      for (const l of lockRecords) {
        if (l.owner === owner && l.status === 'active' && l._storeOid) {
          add(queue.storePathFor(l), l._storeOid);
        }
      }
      for (const q of queueRecords) {
        if (q.owner === owner && q.status !== 'released' && q._storeOid) {
          add(queue.queueStorePath(q.path, q.owner), q._storeOid);
        }
      }
      const expectedOwnerSets = typeof store.captureOwnerRecordSet === 'function'
        ? [store.captureOwnerRecordSet(owner, ['locks/', 'queue/'])]
        : [];
      conditionsByOwner.set(owner, { expectedOids: expected, expectedOwnerSets });
    }
    const changes = [];
    const pathsByOwner = new Map();
    const released = new Map();
    const dequeued = new Map();
    const append = (owner, change) => {
      const conditions = conditionsByOwner.get(owner) || {};
      if (expectedTip !== undefined) change.expectedTip = expectedTip;
      const expectedOids = conditions.expectedOids || [];
      if (expectedOids.length) change.expectedOids = expectedOids;
      const expectedOwnerSets = conditions.expectedOwnerSets || [];
      if (expectedOwnerSets.length) change.expectedOwnerSets = expectedOwnerSets;
      changes.push(change);
      if (!pathsByOwner.has(owner)) pathsByOwner.set(owner, []);
      pathsByOwner.get(owner).push(change.path);
      return change;
    };
    for (const l of lockRecords) {
      if (l.status !== 'active' || !targets.has(l.owner)) continue;
      const change = append(l.owner, {
        path: queue.storePathFor(l),
        content: JSON.stringify(locks.tombstoneRecord(l), null, 2) + '\n',
      });
      released.set(change.path, l.path);
    }
    for (const q of queueRecords) {
      // Retire even an already-TTL-expired waiting record. It is not currently surfaced,
      // but leaving a non-tombstone behind lets an older clone resurrect the task during a
      // later union and fails the stronger guarantee that every departed owner's task is
      // explicitly unlocked.
      if (!targets.has(q.owner) || q.status === 'released') continue;
      const tomb = { ...q, status: 'released', updatedAt: nowIso(), releaseReason: reason };
      const change = append(q.owner, {
        path: queue.queueStorePath(q.path, q.owner),
        content: JSON.stringify(tomb, null, 2) + '\n',
      });
      dequeued.set(change.path, q.path);
    }
    for (const owner of targets) {
      const prev = presenceByOwner.get(owner);
      // Repeated denied polls must settle to a no-op, not mint a new local registry commit
      // every time. Active locks/queue entries were already filtered above.
      if (prev && prev.active === false) continue;
      const ch = eng.presence.deactivate(prev || owner, reason);
      if (ch) append(owner, ch);
    }
    let result = null;
    if (changes.length) {
      result = store.write(changes, `connector: retire ${targets.size} inactive member(s)`, { details: true });
    }
    const applied = result && Array.isArray(result.applied) ? new Set(result.applied) : null;
    const didApply = (path) => !applied || applied.has(path);
    return {
      owners: [...targets].filter((owner) =>
        (pathsByOwner.get(owner) || []).some((path) => didApply(path))),
      released: [...released].filter(([path]) => didApply(path)).map(([, repoPath]) => repoPath),
      dequeued: [...dequeued].filter(([path]) => didApply(path)).map(([, repoPath]) => repoPath),
    };
  },

  /**
   * Expire repository-access leases after `ttlHours` (72 hours by default).
   *
   * There is intentionally no host-specific members API here: GitConnector supports any
   * Git remote and stores no account-wide API token. A successful sync renews verifiedAt;
   * a revoked client cannot push that renewal. Legacy records without verifiedAt fall
   * back to their heartbeat/active-task timestamp until every client has upgraded.
   */
  _expireAccessLeases(store, cfg, now = Date.now()) {
    const expectedTip = typeof store.captureSnapshotTip === 'function'
      ? store.captureSnapshotTip()
      : undefined;
    const latest = new Map();
    const ownIds = eng.presence.localIds(cfg);
    const note = (owner, ts) => {
      if (!owner || owner === cfg.owner || ownIds.has(eng.presence.installationId(owner)) || !ts) return;
      latest.set(owner, Math.max(latest.get(owner) || 0, ts));
    };
    const presenceRecords = eng.presence.allRecords(store);
    for (const p of presenceRecords) {
      if (!p || p.active === false || !p.owner) continue;
      if (p.verifiedAt) {
        note(p.owner, recordTime(p.verifiedAt));
      } else {
        // Upgrade bridge: older clients wrote only `at`.
        note(p.owner, recordTime(p.at, p.updatedAt));
      }
    }
    // Active lock/queue heartbeats remain a safety floor even after verified presence exists.
    // This pass runs only after a successful fetch and ignores our own owner, so a fresh
    // timestamp for somebody else reached this registry through a remote push - an offline
    // or revoked client cannot renew it merely by changing its local clone. This also keeps
    // CLI hook users safe when an older hook did not yet write verified presence.
    for (const l of locks.allLocks(store)) {
      if (l.status === 'active') {
        note(l.owner, recordTime(l.updatedAt, l.createdAt));
      }
    }
    for (const q of queue.allRecords(store)) {
      if (queue.isLive(q, cfg)) {
        note(q.owner, recordTime(q.updatedAt, q.createdAt));
      }
    }
    const presenceByOwner = new Map(presenceRecords.map(p => [p.owner, p]));
    for (const [alias, canonical] of eng.presence.redirects(presenceRecords)) {
      const p = presenceByOwner.get(canonical);
      note(alias, recordTime(p?.verifiedAt, p?.at, p?.updatedAt));
    }
    // awayMinutes is only "show them as away". Using it here would unlock real work over
    // lunch, sleep or a short VPN outage. ttlHours is the deliberately conservative bound
    // already used for stale claims.
    const leaseMs = Math.max(1, Number(cfg.ttlHours) || 72) * 3600000;
    const expired = [...latest]
      .filter(([, ts]) => ts && now - ts > leaseMs)
      .map(([owner]) => owner);
    return core._retireOwners(store, cfg, expired, 'access-lease-expired', { expectedTip });
  },

  /** Fold the lock-list folder when it has grown (local work, no network). */
  compact(repo) {
    if (isInitialized(repo)) ctx(repo).store.compact();
    return { ok: true };
  },

  /**
   * Publish whatever is in the local registry. Split out so the interactive write ops
   * can return the moment the LOCAL write lands and let the push happen on the network
   * worker: clicking "Wait for it" should not wait for a round trip to the git host.
   */
  pushNow(repo) {
    if (!isInitialized(repo)) return { ok: false };
    const { cfg, store } = ctx(repo);
    return { ok: true, pushed: store.push(interactiveNetTimeout(cfg)) };
  },

  /** Join the shared line for files someone else holds. */
  enqueue(repo, files, note, opts) {
    const publish = !opts || opts.push !== false;
    if (!isInitialized(repo)) {
      if (!publish) return { ok: false, error: 'not initialised', queued: [] };
      core.init(repo);
    }
    const { cfg, store } = ctx(repo, publish);
    const changes = [];
    const queued = [];
    for (const rel of files) {
      const holder = queue.lockRecordFor(store, rel, null);
      const mode = locks.lockModeFor(rel, cfg);
      const res = queue.enqueue(repo, cfg, store, rel, {
        note: note || '',
        origin: 'manual',
        waitingOn: holder && holder.status === 'active' ? holder.owner : null,
        mode,
        regions: mode === 'lite' ? (locks.fileHunks(repo, cfg, rel) || [{ s: 1, e: 1e9 }]) : null,
      });
      changes.push(...res.changes);
      queued.push({ path: rel, position: res.position });
    }
    if (changes.length) {
      store.write(changes, `connector: queue ${queued.length} file(s) by ${cfg.owner}`);
      if (publish) store.push(cfg.hookNetTimeoutMs);
      // Position has to be read back AFTER the write - before it, our own entry is
      // still only a pending change and we would report null for a brand-new waiter.
      for (const q of queued) q.position = queue.positionOf(store, cfg, q.path, cfg.owner);
    }
    return { ok: true, queued };
  },

  /** Leave the line (also declines a hand-off addressed to us). */
  dequeue(repo, files, opts) {
    if (!isInitialized(repo)) return { ok: true, left: [] };
    const publish = !opts || opts.push !== false;
    const { cfg, store } = ctx(repo, publish);
    const changes = [];
    const left = [];
    for (const rel of files) {
      const ch = queue.decline(cfg, store, rel);
      if (ch.length) {
        changes.push(...ch);
        left.push(rel);
      }
    }
    if (changes.length) {
      store.write(changes, `connector: unqueue by ${cfg.owner}`);
      if (publish) store.push(cfg.hookNetTimeoutMs);
    }
    return { ok: true, left };
  },

  /**
   * Hand a lock we hold to a named teammate - the polite alternative to Force Unlock,
   * and the only one that can't yank work out from under someone.
   *
   * If the file still diverges we do NOT release it (that would hand over a merge
   * conflict): the lock is tagged instead and completes on its own once our work is
   * merged or reverted.
   */
  /**
   * Hand a file over AND send the work with it.
   *
   * The claim alone was never the thing the other person wanted. This puts the current
   * working copy on a ref of our own, hands the claim over with a pointer to it, and takes
   * the file out of the sender's Local Changes - so the work is in one place, theirs, the
   * way handing something over is supposed to feel. Nothing is written to any branch.
   *
   * If it cannot be sent, nothing is handed over either: a claim without the work is the
   * exact confusion this replaces.
   */
  handoffSend(repo, files, toOwner, note) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    if (!toOwner) return { ok: false, error: 'no recipient' };
    const { cfg, store } = ctx(repo);
    // Best-effort cleanup of abandoned refs created by this checkout.  It only deletes a
    // remote ref when its SHA still equals our old local ref, so a newer hand-off can never
    // be removed by a stale sender.
    transfer.pruneStale(repo, cfg);
    const sent = [];
    const registryChanges = [];
    const deliverable = [];
    for (const rel of files) {
      const rec = queue.lockRecordFor(store, rel, cfg.owner);
      if (!rec || rec.status !== 'active' || rec.owner !== cfg.owner) {
        sent.push({ path: rel, ok: false, error: "you don't hold this lock" });
        continue;
      }
      const out = transfer.send(repo, cfg, rel, { message: `handover ${rel} -> ${toOwner}` });
      if (!out.ok) { sent.push({ path: rel, ...out }); continue; }
      const stamp = {
        handoffTo: toOwner,
        handoffNote: note || '',
        handoffAt: nowIso(),
        transferRef: out.ref,
        transferBlob: out.blob,
        transferSize: out.size,
        transferFrom: cfg.owner,
        transferAt: out.sentAt,
        // Additive v2 fields. Old clients ignore them and still use transferBlob/ref.
        transferVersion: 2,
        transferBaseBlob: out.baseBlob || null,
        transferBinary: out.binary === true,
        transferAdditions: out.additions ?? null,
        transferDeletions: out.deletions ?? null,
        transferFileMode: out.fileMode || '100644',
        transferMode: rec.mode || 'file',
        transferRegions: rec.regions || null,
        transferEscalated: rec.escalated === true,
      };
      // A lite claim lives at its per-owner region path. Writing the tombstone at the
      // whole-file path left the real region active, so the sender still appeared to own it.
      registryChanges.push({
        path: queue.storePathFor(rec),
        content: JSON.stringify({ ...locks.tombstoneRecord(rec), ...stamp }, null, 2) + '\n',
      });
      const row = {
        path: rel,
        ok: true,
        packaged: true,
        delivered: false,
        pending: true,
        to: toOwner,
        size: out.size,
        binary: out.binary === true,
        additions: out.additions ?? null,
        deletions: out.deletions ?? null,
        blob: out.blob,
        ref: out.ref,
        cleared: false,
      };
      sent.push(row);
      deliverable.push({ row, out });
    }
    if (!registryChanges.length) return { ok: false, sent, pushed: false };

    // One registry commit for the whole hand-off. The previous per-file loop made a large
    // transfer rewrite and re-index the registry N times before it even began to push.
    store.write(registryChanges, `connector: handover ${deliverable.length} file(s) to ${toOwner}`);
    const pushResult = store.push(interactiveNetTimeout(cfg));
    const delivered = !!(pushResult && pushResult.ok);
    const given = [];
    for (const item of deliverable) {
      item.row.delivered = delivered;
      item.row.pending = !delivered;
      if (!delivered) {
        item.row.error = `work uploaded, coordination pending${pushResult && pushResult.reason ? `: ${pushResult.reason}` : ''}`;
        continue;
      }
      // Publication never cleans the sender's working copy. An editor may save at any
      // instant; even a hash check followed by checkout has a destructive TOCTOU gap.
      const cleared = transfer.clearAfterSend(repo, item.row.path, item.out.blob);
      item.row.cleared = !!cleared.restored;
      item.row.kept = cleared.kept || null;
      item.row.changedAfterSend = !!cleared.changed;
      if (!cleared.changed) given.push(item.row.path);
    }
    // Keep every sender copy, but do not auto-reclaim the unchanged bytes we gave away.
    if (given.length) writeExceptions(repo, given);
    return {
      ok: deliverable.length > 0 && delivered && sent.every((s) => s.ok),
      partial: sent.some((s) => s.ok) && sent.some((s) => !s.ok),
      sent,
      pushed: delivered,
      pushResult,
    };
  },

  /** Transfers addressed to us that have not been taken yet. */
  incoming(repo) {
    if (!isInitialized(repo)) return [];
    const { cfg, store } = ctx(repo, false);
    const out = [];
    for (const rec of locks.allLocks(store)) {
      if (rec.handoffTo !== cfg.owner || !rec.transferBlob) continue;
      if (transfer.isExpired(rec, cfg)) continue;
      const state = transfer.inspect(repo, rec.path, rec.transferBlob);
      if (state.identical) continue; // already taken
      out.push({
        path: rec.path,
        from: rec.transferFrom || rec.owner,
        note: rec.handoffNote || '',
        size: rec.transferSize || 0,
        at: rec.transferAt || rec.handoffAt || null,
        blob: rec.transferBlob,
        conflict: state.localModified,
        wouldOverwrite: !!state.wouldOverwrite,
        localState: state.localState || 'unknown',
        previewAvailable: rec.transferBinary !== true,
        metadata: {
          version: rec.transferVersion || 1,
          baseBlob: rec.transferBaseBlob || null,
          binary: rec.transferBinary === true,
          additions: rec.transferAdditions ?? null,
          deletions: rec.transferDeletions ?? null,
          fileMode: rec.transferFileMode || '100644',
          mode: rec.transferMode || rec.mode || 'file',
          regions: rec.transferRegions || rec.regions || null,
          escalated: rec.transferEscalated === true,
        },
      });
    }
    return out;
  },

  /** Take one, or say why it cannot be taken without a decision. */
  receive(repo, relPath, blob, opts) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const { cfg, store } = ctx(repo);
    const rec = incomingRecordFor(store, cfg, relPath, blob);
    if (!rec) return { ok: false, error: 'this hand-off is no longer addressed to this machine' };
    const result = transfer.receive(repo, cfg, relPath, blob, {
      force: !!(opts && opts.force),
      expectedLocalBlob: opts && Object.prototype.hasOwnProperty.call(opts, 'expectedLocalBlob')
        ? opts.expectedLocalBlob
        : undefined,
      ref: rec.transferRef || rec.receivedTransferRef,
      fileMode: rec.transferFileMode || rec.receivedTransferFileMode || '100644',
    });
    if (!result.ok) return result;

    // Content and ownership arrive together from the recipient's point of view. The write
    // is already safely backed up; now publish a fresh claim under the recipient identity.
    const sourceOwner = rec.transferFrom || rec.receivedTransferFrom || rec.owner;
    const note = rec.handoffNote ? `hand-off: ${rec.handoffNote}` : `hand-off from ${displayName(sourceOwner)}`;
    const changes = [];
    const lite = (rec.transferMode || rec.mode) === 'lite' && rec.transferEscalated !== true &&
      locks.lockModeFor(relPath, cfg) === 'lite';
    if (lite) {
      const regions = locks.fileHunks(repo, cfg, relPath);
      // Sender ranges have no trustworthy coordinate system unless a baseline identity
      // travels with them. A local diff failure therefore expands to the whole file.
      const usable = regions === null ? [{ s: 1, e: 1e9 }] : regions;
      const claim = locks.makeRegionRecord(repo, cfg, relPath, usable.length ? usable : [{ s: 1, e: 1e9 }], {
        note,
        origin: 'handoff-received',
      });
      claim.receivedTransferBlob = rec.transferBlob || rec.receivedTransferBlob;
      claim.receivedTransferRef = rec.transferRef || rec.receivedTransferRef || transfer.refFor(relPath);
      claim.receivedTransferFrom = sourceOwner;
      claim.receivedTransferFileMode = rec.transferFileMode || rec.receivedTransferFileMode || '100644';
      changes.push({ path: locks.regionStorePath(relPath, cfg.owner), content: JSON.stringify(claim, null, 2) + '\n' });
    } else {
      const claim = locks.makeClaimRecord(repo, cfg, relPath, {
        note,
        origin: 'handoff-received',
        escalated: rec.transferEscalated === true || locks.lockModeFor(relPath, cfg) === 'file',
      });
      claim.receivedTransferBlob = rec.transferBlob || rec.receivedTransferBlob;
      claim.receivedTransferRef = rec.transferRef || rec.receivedTransferRef || transfer.refFor(relPath);
      claim.receivedTransferFrom = sourceOwner;
      claim.receivedTransferFileMode = rec.transferFileMode || rec.receivedTransferFileMode || '100644';
      changes.push({ path: locks.lockStorePath(relPath), content: JSON.stringify(claim, null, 2) + '\n' });
    }
    store.write(changes, `connector: receive handover ${relPath} by ${cfg.owner}`);
    const pushed = store.push(interactiveNetTimeout(cfg));
    // Receiving is the acknowledgement.  Delete the transport ref only after the fresh
    // ownership record reached the registry; a force-with-lease protects a newer transfer
    // of the same path from being deleted by this older receive.
    const acknowledged = pushed && pushed.ok
      ? transfer.acknowledge(repo, cfg, relPath, result.ref, result.transferCommit)
      : { ok: false, deferred: true, error: 'claim was not published' };
    dropExceptions(repo, [relPath]);
    return {
      ...result,
      claimed: true,
      claimMode: lite ? 'lite' : 'file',
      claimPushed: !!(pushed && pushed.ok),
      claimPushResult: pushed,
      transferAcknowledged: acknowledged.ok === true,
      transferAckResult: acknowledged,
    };
  },

  /** Fetch a verified hand-off and build a diff/overwrite preview without applying it. */
  handoffPreview(repo, relPath, blob) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const { cfg, store } = ctx(repo);
    const rec = incomingRecordFor(store, cfg, relPath, blob);
    if (!rec) return { ok: false, error: 'this hand-off is no longer addressed to this machine' };
    const result = transfer.preview(repo, cfg, relPath, blob, { ref: rec.transferRef || rec.receivedTransferRef });
    return result.ok ? {
      ...result,
      from: rec.transferFrom || rec.receivedTransferFrom || rec.owner,
      note: rec.handoffNote || '',
      at: rec.transferAt || rec.handoffAt || null,
    } : result;
  },

  /** Undo a receive and retire the claim that receive created. */
  undoReceive(repo, undoToken, opts = {}) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const publish = opts.push !== false;
    const { cfg, store } = ctx(repo, publish);
    const result = transfer.undo(repo, undoToken, { force: opts.force === true });
    if (!result.ok || result.already || !result.path) return result;
    const changes = [];
    for (const rec of locks.allLocks(store)) {
      if (rec.status !== 'active' || rec.owner !== cfg.owner || rec.path !== result.path) continue;
      if (rec.origin !== 'handoff-received') continue;
      changes.push({ path: queue.storePathFor(rec), content: JSON.stringify(locks.tombstoneRecord(rec), null, 2) + '\n' });
    }
    if (changes.length) {
      store.write(changes, `connector: undo received handover ${result.path}`);
      if (publish) store.push(interactiveNetTimeout(cfg));
    }
    return { ...result, releasedClaim: changes.length > 0 };
  },

  handoff(repo, files, toOwner, note, opts) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    if (!toOwner) return { ok: false, error: 'no recipient' };
    const publish = !opts || opts.push !== false;
    const { cfg, store } = ctx(repo, publish);
    const changes = [];
    const offered = [];
    for (const rel of files) {
      const rec = queue.lockRecordFor(store, rel, cfg.owner);
      if (!rec || rec.status !== 'active' || rec.owner !== cfg.owner) {
        offered.push({ path: rel, ok: false, reason: "you don't hold this lock" });
        continue;
      }
      // Hand off means hand off - now.
      //
      // This used to keep the lock when the file still differed, and only tag it, so the
      // recipient got it "when I'm done". The intent behind the click is the opposite: you
      // are giving the file away, and having it stay in your name while the other person
      // sits in a queue looks like the hand-off simply did not work. The reason for the
      // old behaviour - that a dirty hand-off can produce a merge conflict - is real, but
      // it is the sender's call to make, so it belongs in what the button says, not in
      // quietly doing something else.
      const dirty = locks.divergesFromShared(repo, cfg, rel);
      changes.push(queue.makeHandoff(rec, toOwner, note || '', { release: true }));
      offered.push({ path: rel, ok: true, immediate: true, dirty, to: toOwner });
    }
    if (changes.length) {
      store.write(changes, `connector: handoff to ${toOwner} by ${cfg.owner}`);
      if (publish) store.push(cfg.hookNetTimeoutMs);
      // Don't let our own auto-claimer immediately re-lock what we just gave away.
      const given = offered.filter((o) => o.ok && o.immediate).map((o) => o.path);
      if (given.length) writeExceptions(repo, given);
    }
    return { ok: true, offered };
  },

  claim(repo, files, note, opts) {
    if (!isInitialized(repo)) core.init(repo);
    const { cfg, store } = ctx(repo);
    const publish = !opts || opts.push !== false;
    // Manual acquisition is a distributed decision, not a local UI toggle. Refresh
    // before deciding so a stale desktop cannot overwrite a claim already on the server.
    if (publish) {
      store.fetch(interactiveNetTimeout(cfg));
      store.reconcile();
    }
    const changes = [];
    const result = [];
    const inactive = inactiveOwners(store);
    const incoming = eng.delivery.pendingByPath(repo, cfg, store, files);
    for (const rel of files) {
      if (incoming.has(rel)) {
        result.push({ path: rel, ok: false, requiresPull: true, reason: 'published changes must be received before claiming' });
        continue;
      }
      const unit = locks.coordinationConflict(store, cfg, rel, repo, inactive);
      if (unit.conflict) {
        result.push({
          path: rel,
          ok: false,
          verified: publish,
          reason: `locked by ${unit.owner}${unit.related ? ` via ${unit.claimPath}` : ''}`,
        });
        continue;
      }
      const cl = locks.classify(store, cfg, rel);
      if (cl.state === 'busy') {
        result.push({ path: rel, ok: false, reason: `locked by ${cl.lock.owner}` });
        continue;
      }
      // The shared Unity unit may already be anchored to its other half. Refresh that
      // record in place so clicking Lock on .meta cannot forget unmerged asset work.
      const recordPath = cl.state === 'self' && cl.lock ? cl.lock.path : rel;
      const rec = locks.makeClaimRecord(repo, cfg, recordPath, {
        note: note || '',
        origin: cl.state === 'stale' ? 'takeover' : 'manual',
        // Whether this claim shuts the whole file to everyone else.
        //
        // For a scene, a prefab or a texture there is no other option: git cannot merge
        // them, so two people editing one is lost work either way.
        //
        // For code it is a choice, and the default is no. Locking Player.cs because you
        // are changing three lines of it should not stop a teammate touching line 900 -
        // git merges non-overlapping edits by itself, and the line-level records already
        // protect the lines you actually touched. Full Lock is the deliberate opt-in for
        // "nobody else in this file at all", and it can be handed back with Lite Lock.
        escalated: opts && opts.full === true ? true : locks.lockModeFor(rel, cfg) === 'file',
        everDiverged: cl.state === 'self' && cl.lock ? cl.lock.everDiverged : false,
        workBranch: cl.state === 'self' && cl.lock ? cl.lock.workBranch : null,
        divergedBlob: cl.state === 'self' && cl.lock ? cl.lock.divergedBlob : null,
        createdAt: cl.state === 'self' && cl.lock ? cl.lock.createdAt : undefined,
      });
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(rec, null, 2) + '\n' });
      result.push({ path: rel, ok: true, verified: false });
    }
    let pushed = { ok: true, skipped: true };
    if (changes.length) {
      store.write(changes, `connector: claim by ${cfg.owner}`);
      if (publish) {
        pushed = store.push(interactiveNetTimeout(cfg), {
          claimGuards: changes.map((ch) => ({ path: ch.path, owner: cfg.owner })),
        });
        // The push is serialised with a ref lease; fetch its final answer and verify
        // ownership rather than trusting a local LWW candidate that may have lost.
        store.fetch(interactiveNetTimeout(cfg));
        store.reconcile();
        const finalFetchVerified = !!(store.lastFetchResult && store.lastFetchResult.registryFetched);
        for (const row of result) {
          if (!row.ok) continue;
          if (!finalFetchVerified) {
            row.ok = false;
            row.verified = false;
            row.reason = 'could not verify the final remote owner';
            continue;
          }
          const final = locks.getLock(store, row.path);
          row.verified = true;
          if (!final || final.status !== 'active' || final.owner !== cfg.owner) {
            row.ok = false;
            row.reason = final && final.owner
              ? `claim won by ${final.owner}`
              : 'claim was not published';
          } else if (!pushed.ok && pushed.reason !== 'claim-conflict') {
            row.ok = false;
            row.verified = false;
            row.reason = `claim publish failed: ${pushed.reason || 'unknown'}`;
          }
        }
      }
    }
    // Manual Lock re-enables auto-claim for these files.
    const claimedOk = result.filter((r) => r.ok).map((r) => r.path);
    if (claimedOk.length) {
      dropExceptions(repo, claimedOk);
    }
    return { ok: result.every((r) => r.ok), result, pushed };
  },

  release(repo, files, opts) {
    if (!isInitialized(repo)) return { ok: true, released: [] };
    const publish = !opts || opts.push !== false;
    const { cfg, store } = ctx(repo, publish);
    // No pre-fetch: releasing our own known locks. push() reconciles on conflict,
    // so we save a network round-trip and the button feels ~2x faster.
    const changes = [];
    const released = [];
    const unitPaths = new Set((files || []).flatMap((rel) => locks.coordinationUnitPaths(rel)));
    const seenStorePaths = new Set();
    for (const l of locks.allLocks(store)) {
      if (!unitPaths.has(l.path) || l.status !== 'active' || l.owner !== cfg.owner) continue;
      const spath = queue.storePathFor(l);
      if (seenStorePaths.has(spath)) continue;
      seenStorePaths.add(spath);
      changes.push({ path: spath, content: JSON.stringify(locks.tombstoneRecord(l), null, 2) + '\n' });
      released.push(l.path);
    }
    if (changes.length) {
      store.write(changes, `connector: release by ${cfg.owner}`);
      if (publish) store.push(cfg.hookNetTimeoutMs);
      deferred.remove(repo, released);
    }
    // Remember the manual unlock so auto-claim doesn't immediately re-lock these files.
    if (released.length) {
      writeExceptions(repo, released);
    }
    return { ok: true, released };
  },

  /**
   * Clear somebody else's lock, and optionally take the file in the same breath.
   *
   * `takeOver` exists because forcing a lock open and then waiting for the file is not a
   * sequence anybody wants: the person forcing it wants to work on it now, and until this the
   * claim only came back round on the next sync - if a teammate's machine did not take it
   * first. Releasing and claiming are written as ONE registry commit, so there is no moment
   * in between for anyone to slip into. Their queue entry for the path goes too: they are no
   * longer waiting, they are holding it.
   */
  forceRelease(repo, paths, opts) {
    const wanted = new Set((paths || []).flatMap(rel => locks.coordinationUnitPaths(rel)));
    return core._forceRelease(repo, rec => wanted.has(rec.path), opts && opts.takeOver ? paths : []);
  },

  /** ADMIN: force-release every active lock held by `owner` (e.g. a departed member). */
  forceReleaseOwner(repo, owner) {
    return { ...core._forceRelease(repo, (rec, sameOwner) => sameOwner(owner, rec.owner), []), owner };
  },

  /**
   * The answer is what the SERVER holds afterwards, never what this computer wrote. The old
   * version wrote a local release, ignored whether it had been delivered and always said "ok":
   * the file then came back as locked with the next sync, and nothing explained why.
   */
  _forceRelease(repo, matches, take) {
    if (!isInitialized(repo)) return { ok: true, released: [], taken: [], still: [] };
    const { cfg, store } = ctx(repo);
    const hasRemote = store.hasRemote(), timeout = interactiveNetTimeout(cfg);
    const refresh = () => {
      store.fetch(timeout, { hasRemote, registryOnly: true });
      const known = require(path.join(eng.base, 'coordination-safety')).freshness(store).registry;
      if (known) store.reconcile();
      return known;
    };
    // Nothing is written without the current list: a release nobody receives only makes the
    // file look free here while its holder keeps working on it.
    if (hasRemote && !refresh()) {
      return { ok: false, released: [], taken: [], still: [], errorCode: 'COORDINATION_UNAVAILABLE',
        authenticationRequired: store.lastFetchResult?.authenticationRequired === true };
    }
    const member = owner => core._members(store, cfg).find(m => m.owner === owner || m.aliases?.includes(owner));
    const sameOwner = (a, b) => a === b || !!member(a)?.aliases?.includes(b);
    // Every record of the file, not only the whole-file one: a script is held by LINES, in a
    // record of its own per person, and looking up "the lock of this path" never found it.
    const held = () => locks.allLocks(store).filter(rec => rec.status === 'active' && rec.owner !== cfg.owner && matches(rec, sameOwner));
    const targets = held(), changes = [];
    for (const rec of targets) {
      changes.push({ path: queue.storePathFor(rec), content: JSON.stringify({
        ...locks.tombstoneRecord(rec), releaseReason: 'forced', forcedBy: cfg.owner }, null, 2) + '\n' });
    }
    for (const rel of take) {
      const holder = targets.find(rec => rec.path === rel);
      const rec = locks.makeClaimRecord(repo, cfg, rel, {
        note: 'taken over',
        origin: 'override',
        escalated: locks.lockModeFor(rel, cfg) === 'file',
      });
      if (holder) rec.displaced = { owner: holder.owner, branch: holder.branch || null };
      const at = queue.storePathFor(rec), same = changes.findIndex(change => change.path === at);
      if (same >= 0) changes.splice(same, 1);
      // No longer waiting for what is now held; rides in the same commit.
      changes.push({ path: at, content: JSON.stringify(rec, null, 2) + '\n' }, ...queue.dequeue(cfg, store, rel));
    }
    const released = [...new Set(targets.map(rec => rec.path))];
    if (!changes.length) return { ok: true, released, taken: [], still: [] };
    store.write(changes, `connector: force-release ${targets.length} lock(s)` +
      (take.length ? ` and take ${take.length}` : '') + ` by ${cfg.owner}`);
    let pushed = { ok: true, localOnly: true };
    if (hasRemote) {
      pushed = store.push(timeout, { hasRemote });
      // A slow answer may hide a delivery that succeeded: look once, and send again if it did not.
      if (pushed?.ok !== true && refresh()) pushed = store.push(timeout, { hasRemote });
    }
    if (take.length) dropExceptions(repo, take);
    const still = held().map(rec => ({ path: rec.path, owner: rec.owner, ownerName: core._nameOf(store, cfg, rec.owner) }));
    const taken = take.filter(rel => { const rec = locks.getLock(store, rel); return rec && rec.status === 'active' && rec.owner === cfg.owner; });
    const delivered = pushed?.ok === true;
    return { ok: delivered && !still.length && taken.length === take.length, released, taken, still, pushed,
      ...(!delivered ? { errorCode: 'COORDINATION_PUBLISH_PENDING' }
        : still.length || taken.length !== take.length ? { errorCode: 'COORDINATION_STILL_HELD' } : {}) };
  },

  /** Main-process membership manager only; no renderer permission is inferred here. */
  participantSnapshot(repo, owner, emptyOnly = false) {
    if (typeof owner !== 'string' || owner.length > 512 || !isInitialized(repo)) return { ok: false };
    const { cfg, store } = ctx(repo);
    const transport = participantTransport(repo, cfg);
    if (!transport) return { ok: false };
    store.fetch(interactiveNetTimeout(cfg), { registryOnly: true });
    store.reconcile();
    if (eng.coordinationMode.isOffline() || !store.hasRemote() ||
        !require(path.join(eng.base, 'coordination-safety')).freshness(store).registry) return { ok: false };
    const expectedTip = store.captureSnapshotTip();
    const member = core._members(store, cfg).find(m => m.owner === owner || m.aliases?.includes(owner));
    if (!member || member.self) return { ok: false };
    const owners = [...new Set([member.owner, ...member.aliases])].sort();
    const target = new Set(owners);
    const activeLocks = locks.allLocks(store).filter(l => l.status === 'active' && target.has(l.owner));
    const activeQueue = queue.allRecords(store).filter(q => q.status !== 'released' && target.has(q.owner));
    if (emptyOnly && (activeLocks.length || activeQueue.length)) return { ok: false };
    const records = [
      ...activeLocks.map(l => [queue.storePathFor(l), l._storeOid]),
      ...activeQueue.map(q => [queue.queueStorePath(q.path, q.owner), q._storeOid]),
      ...eng.presence.allRecords(store).filter(p => target.has(p.owner))
        .map(p => [eng.presence.presenceStorePath(p.owner), p._storeOid]),
    ].sort((a, b) => a[0].localeCompare(b[0]));
    if (store.captureSnapshotTip() !== expectedTip || records.some(r => !r[1]) || participantTransport(repo, cfg) !== transport) return { ok: false };
    const fingerprint = require('crypto').createHash('sha256').update(JSON.stringify([transport, owners, records])).digest('hex');
    return { ok: true, owner: member.owner, owners, transport, fingerprint, expectedTip, empty: !activeLocks.length && !activeQueue.length };
  },

  retireParticipant(repo, plan, emptyOnly = false) {
    if (!plan || !Array.isArray(plan.owners) || !/^[a-f0-9]{64}$/.test(plan.fingerprint || '')) return { ok: false };
    const { cfg, store } = ctx(repo);
    if (!plan.transport || plan.transport !== participantTransport(repo, cfg)) return { ok: false };
    const fresh = core.participantSnapshot(repo, plan.owner, emptyOnly);
    if (!fresh.ok || fresh.fingerprint !== plan.fingerprint) {
      // An earlier verified revoke can have tombstoned locally but failed its push.
      // Retry ONLY that empty tombstone set, never renewed or expanded ownership.
      const records = eng.presence.allRecords(store);
      const targets = new Set(plan.owners);
      const retired = plan.owners.every(o => records.some(p => p.owner === o && p.active === false && p.reason === 'gitlab-member-removed'));
      if (emptyOnly || !retired || locks.allLocks(store).some(l => l.status === 'active' && targets.has(l.owner)) ||
          queue.allRecords(store).some(q => q.status !== 'released' && targets.has(q.owner)) ||
          !require(path.join(eng.base, 'coordination-safety')).freshness(store).registry) return { ok: false };
    } else {
      const result = core._retireOwners(store, cfg, fresh.owners,
        emptyOnly ? 'obsolete-profile-retired' : 'gitlab-member-removed', { expectedTip: fresh.expectedTip });
      if (result.owners.length !== fresh.owners.length) return { ok: false };
    }
    const pushed = store.push(interactiveNetTimeout(cfg));
    if (!pushed?.ok) return { ok: false, pending: true };
    store.fetch(interactiveNetTimeout(cfg), { registryOnly: true }); store.reconcile();
    const targets = new Set(plan.owners);
    const remaining = core._members(store, cfg).some(m => [m.owner, ...m.aliases].some(o => targets.has(o)));
    return { ok: !remaining && require(path.join(eng.base, 'coordination-safety')).freshness(store).registry };
  },

  /** Compatibility API: a nickname changes the profile label, never an ownership key. */
  renameOwner(repo, newOwner) {
    if (!isInitialized(repo)) return { ok: true, migrated: 0 };
    const profile = eng.config.updateProfile(repo, { displayName: displayName(newOwner) });
    if (!profile.ok) return profile;
    const { cfg, store } = ctx(repo);
    store.fetch(cfg.hookNetTimeoutMs, { registryOnly: true });
    store.reconcile();
    if (!require(path.join(eng.base, 'coordination-safety')).freshness(store).registry) return { ok: false, error: 'profile publication unverified' };
    const repair = core._syncProfile(store, cfg);
    const beat = eng.presence.touch(store, cfg, undefined, { aliases: repair.aliases });
    if (beat) store.write([beat], 'connector: profile label');
    const pushed = store.push(cfg.hookNetTimeoutMs);
    return { ok: pushed.ok, migrated: repair.migrated, pushed };
  },

  setProfile(repo, profile) { return eng.config.updateProfile(repo, profile); },

  /** Repair ONLY aliases proven by this installation's saved IDs. No mail/name guesses. */
  _syncProfile(store, cfg) {
    const ids = eng.presence.localIds(cfg);
    // The anonymous key the desktop uses before a profile exists. Its presence record is
    // provably this machine's when no other machine has ever published it: records from
    // teammates only ever arrive through the remote registry. Seen in the field as a second
    // "GrandMax" row, still resolving against the default branch.
    let remotePaths = null;
    const localPlaceholder = owner => {
      if (!/^participant#[a-f0-9]{8,64}$/i.test(String(owner || ''))) return false;
      if (remotePaths === null) {
        try { const tip = store.remoteTip(); remotePaths = tip ? store._lsTree(tip) : new Map(); }
        catch { remotePaths = undefined; }
      }
      return !!remotePaths && !remotePaths.has(eng.presence.presenceStorePath(owner));
    };
    const isMine = owner => owner === cfg.owner || (eng.presence.installationId(owner) && ids.has(eng.presence.installationId(owner))) ||
      localPlaceholder(owner);
    const tip = store.captureSnapshotTip();
    const entries = [
      ...locks.allLocks(store).filter(r => r.status === 'active').map(r => [queue.storePathFor(r), r]),
      ...queue.allRecords(store).filter(r => r.status !== 'released').map(r => [queue.queueStorePath(r.path, r.owner), r]),
      ...eng.delivery.allRecords(store).map(r => [eng.delivery.storePath(r.path, r.owner), r]),
    ];
    for (const p of [eng.config.OWNER_STORE_PATH, REMOTE_MOVE_STORE_PATH, SETTINGS_STORE_PATH]) {
      try { const r = JSON.parse(store.read(p) || 'null'); if (r && typeof r === 'object') entries.push([p, r]); } catch { /* no profile data */ }
    }
    const changes = new Map(), aliases = new Set();
    const at = nowIso();
    const fields = ['owner', 'handoffTo', 'transferFrom', 'receivedTransferFrom', 'waitingOn', 'ownerId', 'announcedBy', 'setBy'];
    let migrated = 0;
    const add = (p, r) => changes.set(p, { path: p, content: JSON.stringify(r, null, 2) + '\n', expectedTip: tip });
    for (const [oldPath, rec] of entries) {
      const moved = { ...rec };
      let changed = false;
      for (const key of fields) if (rec[key] && rec[key] !== cfg.owner && isMine(rec[key])) {
        aliases.add(rec[key]); moved[key] = cfg.owner; changed = true;
      }
      if (!changed) continue;
      // Changing metadata must not renew somebody's heartbeat, claim or queue age.
      moved.identityUpdatedAt = at;
      let target = oldPath;
      if (rec.owner !== moved.owner) {
        if (oldPath.startsWith('delivery/')) target = eng.delivery.storePath(rec.path, cfg.owner);
        else if (oldPath.startsWith('queue/')) target = queue.queueStorePath(rec.path, cfg.owner);
        else if (rec.mode === 'lite') target = locks.regionStorePath(rec.path, cfg.owner);
      }
      if (target !== oldPath) {
        let existing = changes.get(target)?.content || store.read(target);
        try { existing = JSON.parse(existing || 'null'); } catch { existing = null; }
        if (existing) {
          // Never resurrect a release or discard a different in-flight transfer.
          if (existing.status === 'released' || (existing.transferBlob && moved.transferBlob && existing.transferBlob !== moved.transferBlob)) continue;
          moved.createdAt = [existing.createdAt, rec.createdAt].filter(Boolean).sort()[0];
          if (!oldPath.startsWith('delivery/') && rec.mode === 'lite') moved.regions = existing.baselineSha !== rec.baselineSha
            ? [{ s: 1, e: 1e9 }] : [...(existing.regions || []), ...(rec.regions || [])];
        }
        add(oldPath, { ...rec, status: 'released', updatedAt: at, identityUpdatedAt: at, reason: 'identity-renamed' });
      }
      add(target, moved);
      if (rec.owner !== moved.owner) migrated++;
    }
    for (const rec of eng.presence.allRecords(store)) {
      if (rec.owner === cfg.owner || !isMine(rec.owner)) continue;
      aliases.add(rec.owner);
      // A redirect only groups UI rows. It NEVER deactivates a lease or hides locks.
      if (rec.redirectTo !== cfg.owner || rec.reason !== 'identity-renamed') {
        add(eng.presence.presenceStorePath(rec.owner), { ...rec, redirectTo: cfg.owner, reason: 'identity-renamed', identityUpdatedAt: at });
      }
    }
    if (changes.size) store.write([...changes.values()], 'connector: repair local profile aliases');
    return { migrated, aliases: [...aliases].slice(-128) };
  },

  /** Fresh registry proof for a local agent: no work-tree scan or destructive GC. */
  verifyRegistry(repo, timeout = 6000) {
    if (!isInitialized(repo)) return { ok: false, registryVerified: false };
    // A proof must not initialize/migrate/merge the full registry or read shared
    // UI settings. Agents reconcile their pinned snapshot after this answer.
    const cfg = eng.config.loadLocalConfig(repo);
    const store = new GitStore(repo, cfg);
    const hasRemote = store.hasRemote();
    if (!hasRemote) return { ok: false, registryVerified: false };
    store.fetch(timeout, { hasRemote: true, registryOnly: true, verifyUnchanged: true });
    const result = store.lastFetchResult || {};
    let registryVerified = result.registryFetched === true || result.registryVerified === true || result.registryMissing === true;
    const registryTip = result.registryTip || (registryVerified ? store.remoteTip() : null);
    if (registryVerified) {
      // Another local fetch can advance the tracking ref during verification.
      registryVerified = store.remoteTip() === registryTip;
    }
    return {
      ok: registryVerified,
      registryVerified,
      registryMissing: result.registryMissing === true,
      registryTip: registryVerified ? registryTip : null,
      remote: cfg.remote,
      syncBranch: cfg.syncBranch,
    };
  },

  /** Fetch -> publish pending claims -> cleanup -> publish cleanup. timeout bounds network. */
  sync(repo, timeout = 0, opts = {}) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    // Fetch explicitly below: seeding a read-worker cache must not hide an extra fetch.
    let { cfg, store } = ctx(repo, false);
    const fetchedIntegrationBranch = cfg.integrationBranch;
    const hasRemote = store.hasRemote();
    const fetched = store.fetch(timeout, { hasRemote });
    let fetchResult = store.lastFetchResult || null;
    // A split fallback can prove repository access by refreshing the integration branch
    // while the coordination ref is missing or locally locked. That is enough to renew our
    // own verified presence, but NOT enough to retire other owners from a stale registry.
    let accessProven = fetchResult && typeof fetchResult.accessProven === 'boolean'
      ? fetchResult.accessProven
      : !!fetched;
    let registryFetched = fetchResult && typeof fetchResult.registryFetched === 'boolean'
      ? fetchResult.registryFetched
      : !!fetched;
    let registryVerified = registryFetched || fetchResult?.registryMissing === true;
    let integrationFetched = fetchResult && typeof fetchResult.integrationFetched === 'boolean'
      ? fetchResult.integrationFetched
      : !!fetched;
    // Combined fetch may spend its ceiling downloading integration history. Retry only
    // the tiny registry; a slow/missing work branch must not hide current team locks.
    if (hasRemote && !registryVerified && !fetchResult?.accessDenied && !fetchResult?.authenticationRequired) {
      store.fetch(timeout, { hasRemote: true, registryOnly: true });
      const retry = store.lastFetchResult;
      registryFetched = registryFetched || retry?.registryFetched === true;
      registryVerified = registryFetched || retry?.registryMissing === true;
      accessProven = accessProven || retry?.accessProven === true;
      fetchResult = retry || fetchResult;
    }
    // An explicit credential error needs authentication, not a revoked-membership
    // verdict. DNS, timeout and an offline laptop keep the last proven UI verdict.
    if (!accessProven && fetchResult && (fetchResult.accessDenied || fetchResult.authenticationRequired)) {
      const authenticationRequired = fetchResult.authenticationRequired === true ||
        eng.auth.needsSignIn(fetchResult.detail);
      // Do not rewrite our own shared records while we cannot publish the rewrite. If the
      // denial is temporary (credential rotation, classifier ambiguity), a later reconcile
      // must not upload destructive tombstones for still-live work. Other clients retire
      // this owner only after the conservative verified-access lease expires.
      const retired = { owners: [], released: [], dequeued: [] };
      return {
        ok: false,
        hasRemote,
        fetched: false,
        synchronized: false,
        registryVerified: false,
        syncIssue: authenticationRequired ? 'authentication-required' : 'access-denied',
        freed: retired.released,
        granted: [],
        pushed: { ok: false, skipped: true, reason: authenticationRequired ? 'authentication-required' : 'access-denied' },
        retired,
        access: {
          state: authenticationRequired ? 'auth-required' : 'denied',
          checkedAt: nowIso(),
          detail: String(fetchResult.detail || '').slice(0, 500),
        },
      };
    }
    // The timer asks every few seconds. When the server has nothing new and nothing of ours is
    // waiting to be sent, that question was the whole job; re-examining every claim against the
    // working tree is left to the fuller pass a few times a minute.
    if (opts.idle === true && hasRemote && fetchResult?.unchanged && registryVerified && integrationFetched &&
        Date.now() - (fullPassAt.get(repo) || 0) < FULL_PASS_MS && store.localTip() === store.remoteTip()) {
      return { ok: true, idle: true, hasRemote, fetched: true, synchronized: true, registryVerified: true, syncIssue: null,
        cleanupDeferred: false, registryFetched, integrationFetched, freed: [], granted: [], takenAway: [],
        pushed: { ok: true, skipped: true, reason: 'up-to-date' }, retired: { owners: [], released: [], dequeued: [] },
        access: { state: 'granted', checkedAt: nowIso(), detail: '' } };
    }
    store.reconcile();
    // Visibility of already-saved claims must not wait for optional profile repair,
    // lease retirement or a large work-tree GC. Publish only after this pass has
    // verified the registry; GitStore retains its native lease/union/CAS checks.
    let pendingPublished = false;
    if (hasRemote && registryVerified) {
      const pushed = store.push(timeout, { hasRemote });
      if (pushed?.ok !== true) {
        return {
          ok: true,
          hasRemote,
          fetched: accessProven,
          synchronized: false,
          registryVerified,
          syncIssue: 'publish-failed',
          cleanupDeferred: true,
          registryFetched,
          integrationFetched,
          freed: [],
          granted: [],
          pushed,
          retired: { owners: [], released: [], dequeued: [] },
          access: { state: accessProven ? 'granted' : 'unknown', checkedAt: accessProven ? nowIso() : null, detail: '' },
        };
      }
      pendingPublished = !pushed.skipped;
    }
    // A fetch can replace shared coordination settings. loadConfig intentionally keeps a
    // short UI cache, but using its pre-fetch value here would run GC against yesterday's
    // integration branch and make the immediately following summary stale as well.
    invalidateConfig(repo);
    cfg = loadConfig(repo);
    store.integrationBranch = cfg.integrationBranch;
    // The first fetch used the setting that was known before it downloaded the registry.
    // If that registry changes the integration branch, its remote-tracking ref was NOT in
    // the first fetch. Refresh the new ref before GC decides that a claim was integrated.
    // This second round trip happens only on an actual team setting change.
    if (hasRemote && cfg.integrationBranch !== fetchedIntegrationBranch) {
      integrationFetched = false;
      store.fetch(timeout, { hasRemote: true });
      const branchFetch = store.lastFetchResult || null;
      if (branchFetch) {
        accessProven = accessProven || !!branchFetch.accessProven;
        registryFetched = registryFetched || !!branchFetch.registryFetched;
        registryVerified = registryVerified || branchFetch.registryMissing === true || !!branchFetch.registryFetched;
        integrationFetched = !!branchFetch.integrationFetched;
        if (branchFetch.registryFetched) {
          store.reconcile();
          // The retry fetched the registry too. If it changed the setting AGAIN, dev's
          // successfully refreshed ref is no proof that release is fresh. Stop after two
          // network rounds and defer destructive GC to the next poll instead of chasing
          // an unbounded stream of setting changes in one synchronous operation.
          invalidateConfig(repo);
          const afterRetry = loadConfig(repo);
          if (afterRetry.integrationBranch !== cfg.integrationBranch) integrationFetched = false;
          cfg = afterRetry;
          store.integrationBranch = cfg.integrationBranch;
        }
        fetchResult = branchFetch;
      }
    }
    // Do not act on a stale local registry after a network failure. Cleanup is safe only
    // after this pass has actually read the remote.
    const profile = cfg.displayName && (!hasRemote || registryVerified) ? core._syncProfile(store, cfg) : { aliases: [] };
    const retired = registryFetched
      ? core._expireAccessLeases(store, cfg)
      : { owners: [], released: [], dequeued: [] };
    // runGc writes release tombstones and refreshDeferred can promote a queued task into a
    // lock. If a remote is configured but its coordination ref was NOT fetched, either can
    // make a destructive decision from stale state and later beat a newer remote claim.
    // A genuinely local/no-remote repository has no unseen peer state, so local GC remains
    // useful and safe there.
    let freed = [];
    let granted = [];
    if (!hasRemote || (registryFetched && integrationFetched)) {
      ({ freed, granted } = engine.runGc(repo, cfg, store));
      engine.refreshDeferred(repo, cfg, store);
      fullPassAt.set(repo, Date.now());
    }
    // "Somebody is at this machine", written down rather than inferred from their claims -
    // a teammate holding nothing used to have no timestamp at all and read as long gone.
    // Rate-limited inside touch(), and it rides the push below.
    const beat = eng.presence.touch(store, cfg, undefined, { verified: accessProven, aliases: profile.aliases });
    if (beat) store.write([beat], `connector: presence ${cfg.owner}`);
    const pushed = store.push(timeout, { hasRemote });
    // A lease retry can fetch the registry successfully after the initial read failed.
    // Report that actual final proof, not the stale flags from the first network call.
    registryFetched = registryFetched || store.lastFetchResult?.registryFetched === true;
    registryVerified = registryVerified || registryFetched || store.lastFetchResult?.registryMissing === true;
    const grantedAccess = accessProven || pendingPublished || !!(pushed && pushed.ok && !pushed.skipped);
    return {
      ok: true,
      hasRemote,
      fetched: accessProven,
      // Integration freshness gates destructive GC above, NOT visibility of team claims.
      synchronized: !hasRemote || (registryVerified && pushed?.ok === true),
      registryVerified,
      syncIssue: !hasRemote ? null : !registryVerified ? 'registry-unverified' : pushed?.ok !== true ? 'publish-failed' : null,
      cleanupDeferred: hasRemote && !(registryFetched && integrationFetched),
      registryFetched,
      integrationFetched,
      freed: [...new Set([...(freed || []), ...(retired.released || [])])],
      granted,
      takenAway: !hasRemote || registryVerified ? noteTakenAway(repo, cfg, store) : [],
      pushed,
      retired,
      access: {
        state: grantedAccess ? 'granted' : 'unknown',
        checkedAt: grantedAccess ? nowIso() : null,
        detail: '',
      },
    };
  },

  teamHints(repo) {
    if (!isInitialized(repo) || eng.coordinationMode.isOffline() || eng.config.loadLocalConfig(repo).aiHints !== true) return [];
    const {store} = ctx(repo, false);
    const published = store.publishedRecords();
    const rows = [];
    for (const [name,raw] of store.publishedPrefix('hints/',published,512,true).rows) {
      if (!/^hints\/[a-f0-9]{64}\.json$/.test(name)) continue;
      if (!raw || raw.length > 4096) continue;
      try {
        const hint = eng.hints.record(JSON.parse(raw));
        if (hint && eng.hints.sharedPath(hint) === name) rows.push(hint);
      } catch { /* Ignore malformed metadata, never interpret it as code. */ }
    }
    return rows;
  },

  // Only the exact local entry approved in the UI may be shared. Paths and
  // text from the renderer are never passed through to the registry.
  shareHint(repo, id) {
    if (!isInitialized(repo) || eng.coordinationMode.isOffline() || eng.config.loadLocalConfig(repo).aiHints !== true) return {ok:false};
    const hint = eng.hints.readLocal(repo).find(h => eng.hints.id(h) === id);
    if (!hint) return {ok:false};
    const privacy = require('./wip');
    if (!privacy.allowedTextPath(hint.file) || privacy.containsLikelySecret(JSON.stringify(hint)) ||
        !eng.util.runGit(['ls-files','--error-unmatch','--',':(literal)' + hint.file], {cwd:repo}).ok) {
      return {ok:false, reason:'private'};
    }
    const {cfg,store} = ctx(repo);
    const transport = participantTransport(repo,cfg);
    if (!transport) return {ok:false};
    const timeout = interactiveNetTimeout(cfg);
    store.fetch(timeout,{registryOnly:true});
    store.reconcile();
    if (!require(path.join(eng.base,'coordination-safety')).freshness(store).registry ||
        eng.coordinationMode.isOffline() || transport !== participantTransport(repo,cfg)) return {ok:false};
    const name = eng.hints.sharedPath(hint);
    const published = store.publishedRecords();
    if (!published.has(name) && store.publishedPrefix('hints/',published,512).rows.length >= 512)
      return {ok:false,reason:'full'};
    const before = store.readVersioned(name);
    const source = eng.hints.readSource(repo,hint.file);
    if (eng.hints.digest(source) !== hint.hash) return {ok:false, reason:'stale'};
    if (privacy.containsLikelySecret(source)) return {ok:false, reason:'private'};
    const content = JSON.stringify({...hint,updatedAt:new Date().toISOString()});
    const write = store.write([{path:name,content,expectedOid:before.oid}], 'connector: share code hint', {details:true});
    if (!write.applied.includes(name)) return {ok:false};
    const pushed = store.push(timeout);
    const ok = pushed.ok === true && store.read(name) === content && store.publishedRecords().has(name);
    return {ok, pending:!ok};
  },

  /** Local read only - never blocks on the network. */
  rulesGet(repo) {
    if (!isInitialized(repo)) return '';
    const { store } = ctx(repo, false);
    return store.read(engine.RULES_STORE_PATH) || '';
  },

  rulesSet(repo, text) {
    if (!isInitialized(repo)) core.init(repo);
    const { cfg, store } = ctx(repo);
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    const content = text.endsWith('\n') ? text : text + '\n';
    store.write([{ path: engine.RULES_STORE_PATH, content }], `connector: rules update by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
    return { ok: true };
  },

  getConfig(repo) {
    return isInitialized(repo) ? loadConfig(repo) : null;
  },

  /**
   * Publish the integration branch to the whole team.
   *
   * Setting it on one machine only was the original mistake: everyone else kept resolving
   * claims against whatever their own clone happened to detect, so a teammate whose config
   * said "main" while the team merged into "dev" held every lock forever.
   */
  setIntegrationBranch(repo, name) {
    if (!isInitialized(repo)) core.init(repo);
    const { cfg, store } = ctx(repo);
    const netTimeout = interactiveNetTimeout(cfg);
    store.fetch(netTimeout);
    store.reconcile();
    const now = new Date().toISOString();
    const body = JSON.stringify({ integrationBranch: name, setBy: cfg.owner, setAt: now, updatedAt: now }, null, 2);
    // Where the registry stood before this write, so a failed push can be undone. write()
    // lands locally first, and loadConfig reads the shared value from the LOCAL ref - so
    // without this, a push that never left the machine still changed that machine.
    const beforeTip = store.localTip();
    store.write([{ path: SETTINGS_STORE_PATH, content: body + '\n' }], `connector: integration branch -> ${name} (by ${cfg.owner})`);
    const pushed = store.push(netTimeout);
    // A project has ONE integration branch. If the team could not be told, this machine
    // does not get to change its own either - that is precisely how two machines end up
    // disagreeing about when a claim is finished, and the one that is wrong holds every
    // lock forever. Refusing is the only answer that keeps the setting a team fact.
    // push() answers with an object, not a boolean - `if (!pushed)` was never true, which
    // is how a guard can read correctly and do nothing at all.
    if (!pushed || pushed.ok !== true) {
      store.resetLocal(beforeTip);
      storeCache.delete(repo);
      invalidateConfig(repo);
      return {
        ok: false,
        pushed,
        error: `could not reach ${cfg.remote} to tell the team, so nothing was changed. ` +
          'The integration branch is one setting for the whole project - it cannot be set ' +
          'on one machine only. Check the connection and try again.',
      };
    }
    // The local copy is kept in step only as an offline fallback; the shared value always
    // wins on read (see loadConfig).
    const local = loadConfig(repo);
    local.integrationBranch = name;
    delete local.integrationBranchShared;
    saveConfig(repo, local);
    storeCache.delete(repo);
    return { ok: true, pushed };
  },

  /**
   * Announce that origin has moved to a new URL.
   *
   * A team fact, published the same all-or-nothing way as the integration branch: it
   * reaches everyone through the registry or it does not happen. It has to be announced
   * while the OLD origin is still reachable, because that is where the registry is pushed.
   *
   * Ownership: the first machine to announce claims it, IN THE SAME RECORD as the move, so
   * the union merge can never split owner from move. After that only the owner may announce.
   * This is advisory - anyone with push could forge the record - so the real protection is
   * downstream: a move is only ever ACTED on when its announcer is the recorded owner, and
   * only ever applied by a person clicking a button that shows the URL in full.
   */
  announceRemoteMove(repo, newUrlRaw) {
    if (!isInitialized(repo)) core.init(repo);
    const { cfg, store } = ctx(repo);
    const newUrl = String(newUrlRaw || '').trim();
    const bad = urlProblem(newUrl);
    if (bad) return { ok: false, error: bad };

    const netTimeout = interactiveNetTimeout(cfg);
    store.fetch(netTimeout);
    store.reconcile();
    const owner = sharedOwner(repo);
    if (owner && owner.ownerId && owner.ownerId !== cfg.owner) {
      return { ok: false, error: `only the repo owner (${owner.ownerName || displayName(owner.ownerId)}) can announce a move.` };
    }
    // A configured HTTPS remote may contain legacy inline credentials.  They are never
    // copied into the shared registry (or returned to the renderer).
    const oldUrl = redactRemoteCredentials(currentRemoteUrl(repo, cfg.remote));
    if (!oldUrl) return { ok: false, error: 'could not read a credential-free current remote URL.' };
    if (sameUrl(oldUrl, newUrl)) return { ok: false, error: 'origin already points at that URL.' };

    const now = new Date().toISOString();
    // Keep the original claim time on a re-announce by the same owner; a first announce
    // stamps it now. Owner and move go in ONE record, so they cannot land on opposite sides
    // of a merge tie (which would make the move untrusted and silently ignored).
    const prior = sharedRemoteMove(repo);
    const claimedAt = (owner && owner.ownerId === cfg.owner && prior && prior.ownerClaimedAt) || now;
    const record = {
      ownerId: cfg.owner, ownerName: displayName(cfg.owner), ownerClaimedAt: claimedAt,
      oldUrl, newUrl, announcedBy: cfg.owner, announcedByName: displayName(cfg.owner),
      setAt: now, updatedAt: now,
    };
    const changes = [{ path: REMOTE_MOVE_STORE_PATH, content: JSON.stringify(record, null, 2) + '\n' }];

    const beforeTip = store.localTip();
    store.write(changes, `connector: origin moved -> ${newUrl} (by ${cfg.owner})`);
    const pushed = store.push(netTimeout);
    if (!pushed || pushed.ok !== true) {
      store.resetLocal(beforeTip);
      storeCache.delete(repo);
      invalidateConfig(repo);
      return {
        ok: false,
        pushed,
        error: 'could not reach the current origin to tell the team, so nothing was announced. ' +
          'A move has to be announced while the OLD origin is still reachable - that is where the ' +
          'coordination data lives. Check the connection and try again.',
      };
    }
    storeCache.delete(repo);
    invalidateConfig(repo);
    return { ok: true, oldUrl, newUrl };
  },

  /** Withdraw the announcement once everyone has reconnected. Owner only. */
  clearRemoteMove(repo) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const { cfg, store } = ctx(repo);
    const netTimeout = interactiveNetTimeout(cfg);
    store.fetch(netTimeout);
    store.reconcile();
    const owner = sharedOwner(repo);
    if (owner && owner.ownerId && owner.ownerId !== cfg.owner) {
      return { ok: false, error: `only the repo owner (${owner.ownerName || displayName(owner.ownerId)}) can withdraw it.` };
    }
    // Keep the owner half so ownership persists between moves; only the move is cleared.
    const now = new Date().toISOString();
    const prior = sharedRemoteMove(repo);
    const record = {
      ownerId: (owner && owner.ownerId) || cfg.owner,
      ownerName: (owner && owner.ownerName) || displayName(cfg.owner),
      ownerClaimedAt: (prior && prior.ownerClaimedAt) || now,
      cleared: true, updatedAt: now,
    };
    const beforeTip = store.localTip();
    store.write([{ path: REMOTE_MOVE_STORE_PATH, content: JSON.stringify(record, null, 2) + '\n' }],
      `connector: origin move withdrawn (by ${cfg.owner})`);
    const pushed = store.push(netTimeout);
    if (!pushed || pushed.ok !== true) {
      store.resetLocal(beforeTip);
      storeCache.delete(repo);
      invalidateConfig(repo);
      return { ok: false, error: 'could not reach origin to tell the team; nothing changed.' };
    }
    storeCache.delete(repo);
    invalidateConfig(repo);
    return { ok: true };
  },

  /**
   * A machine-local setting: one JSON file, no network.
   *
   * integrationBranch is deliberately NOT accepted here. It belongs to the whole team,
   * so writing it publishes to the shared registry and pushes - and routing that
   * through this operation is what put every ordinary setting on the network lane,
   * where saving Settings waited out whatever sync was already running.
   */
  setConfig(repo, key, value) {
    if (!eng.config.coordinationSettingAllowed(key, value)) return { ok: false, error: 'Online coordination is automatic. Use Offline mode in the profile to pause it.' };
    if (['identityOwner', 'displayName', 'displayNameUpdatedAt', 'profileInstallId', 'installId'].includes(key)) {
      return { ok: false, error: 'identity metadata requires the dedicated profile operation' };
    }
    if (key === 'integrationBranch') {
      return { ok: false, error: 'use setIntegrationBranch: this setting is shared with the team' };
    }
    // This operation lives on the local read lane.  Initialisation may fetch and push,
    // so it must remain an explicit network-lane operation instead of hiding here.
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const cfg = loadConfig(repo);
    if (key === 'owner' && cfg.identityOwner && value !== cfg.identityOwner) {
      return { ok: false, error: 'ownership key is stable; use profile display name' };
    }
    if (key === 'presenceStyle' && JSON.stringify(cfg.presenceStyle || null) === JSON.stringify(value || null)) return { ok: true };
    if (key === 'owner' && cfg.owner && cfg.owner !== value) {
      cfg.formerOwners = [...new Set([...(cfg.formerOwners || []), cfg.owner])].slice(-16);
    }
    cfg[key] = value;
    saveConfig(repo, cfg);
    return { ok: true };
  },
};

module.exports = { core };
