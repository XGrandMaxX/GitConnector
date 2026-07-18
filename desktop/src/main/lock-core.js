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
const { loadConfig, isInitialized, saveConfig, dataDir } = eng.config;
const { GitStore } = eng.gitstore;
const locks = eng.locks;
const deferred = eng.deferred;

// Machine-local set of paths the user manually UNLOCKED. Auto-claim skips these so a
// hand-unlocked file is not immediately re-locked; a manual Lock (or a fresh session)
// clears them.
function exceptionsFile(repo) {
  return path.join(dataDir(repo), 'autoclaim-exceptions.json');
}
function readExceptions(repo) {
  try {
    return JSON.parse(fs.readFileSync(exceptionsFile(repo), 'utf8')).paths || [];
  } catch {
    return [];
  }
}
function writeExceptions(repo, paths) {
  try {
    fs.mkdirSync(dataDir(repo), { recursive: true });
    fs.writeFileSync(exceptionsFile(repo), JSON.stringify({ paths: [...new Set(paths)] }, null, 2));
  } catch {
    /* best effort */
  }
}

function ctx(repo) {
  const cfg = loadConfig(repo);
  const store = new GitStore(repo, cfg);
  store.ensureBranch();
  return { cfg, store };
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

const core = {
  isInitialized(repo) {
    return isInitialized(repo);
  },

  init(repo, opts = {}) {
    const { cfg } = engine.initRepo(repo, opts);
    return { ok: true, owner: cfg.owner, policy: cfg.policy };
  },

  /** path -> {state, owner, branch, note} for active locks (local read, no network). */
  lockMap(repo) {
    if (!isInitialized(repo)) return {};
    const { cfg, store } = ctx(repo);
    const map = {};
    for (const l of locks.allLocks(store)) {
      if (l.status !== 'active') continue;
      const mine = l.owner === cfg.owner;
      const state = mine ? 'self' : locks.isExpired(l, cfg.ttlHours) ? 'stale' : 'busy';
      const cur = map[l.path];
      // Someone else's lock/region takes precedence over our own for the badge.
      if (!cur || (cur.state === 'self' && state !== 'self')) {
        map[l.path] = { state, owner: l.owner, branch: l.branch, note: l.note || '', mode: l.mode || 'file', regions: l.regions || null };
      }
    }
    return map;
  },

  /** Full coordination summary (local read, no network). */
  summary(repo) {
    if (!isInitialized(repo)) return { initialized: false };
    const { cfg, store } = ctx(repo);
    const all = locks.allLocks(store).filter((l) => l.status === 'active');
    return {
      initialized: true,
      owner: cfg.owner,
      policy: cfg.policy,
      integrationBranch: cfg.integrationBranch,
      mine: all.filter((l) => l.owner === cfg.owner),
      others: all
        .filter((l) => l.owner !== cfg.owner)
        .map((l) => ({
          path: l.path,
          owner: l.owner,
          branch: l.branch,
          note: l.note || '',
          mode: l.mode || 'file',
          regions: l.regions || null,
          stale: locks.isExpired(l, cfg.ttlHours),
          away: Date.now() - Date.parse(l.updatedAt || 0) > (cfg.awayMinutes || 12) * 60000,
        })),
      deferred: deferred.pending(repo),
      autoClaimLocalChanges: cfg.autoClaimLocalChanges !== false,
      notifications: cfg.notifications !== false,
      lockIgnore: cfg.lockIgnore || [],
      exceptions: readExceptions(repo),
    };
  },

  /**
   * Auto-claim every changed path that isn't already claimed by us and isn't ignored.
   * One batched write + push. Returns the list actually claimed.
   */
  autoClaimChanges(repo, changedPaths) {
    if (!Array.isArray(changedPaths) || !changedPaths.length) return { ok: true, claimed: [] };
    if (!isInitialized(repo)) core.init(repo);
    const cfg = loadConfig(repo);
    if (cfg.autoClaimLocalChanges === false) return { ok: true, claimed: [] };
    const { store } = ctx(repo);
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    const ignore = cfg.lockIgnore || [];
    const exceptions = new Set(readExceptions(repo));
    const changes = [];
    const claimed = [];
    for (const rel of changedPaths) {
      if (matchesIgnore(rel, ignore) || exceptions.has(rel)) continue;
      // Mergeable code ("lite") is NOT whole-file-locked for humans - git merges
      // non-overlapping line edits. (Line-level coordination is a Claude-side feature.)
      if (locks.lockModeFor(rel, cfg) === 'lite') continue;
      const cl = locks.classify(store, cfg, rel);
      if (cl.state === 'self' || cl.state === 'busy') continue; // already ours / someone else's
      const rec = locks.makeClaimRecord(repo, cfg, rel, { note: 'local change', origin: 'auto-desktop' });
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(rec, null, 2) + '\n' });
      claimed.push(rel);
    }
    if (changes.length) {
      store.write(changes, `connector: auto-claim ${claimed.length} local change(s) by ${cfg.owner}`);
      store.push(cfg.hookNetTimeoutMs);
    }
    return { ok: true, claimed };
  },

  claim(repo, files, note) {
    if (!isInitialized(repo)) core.init(repo);
    const { cfg, store } = ctx(repo);
    // No pre-fetch: manual Lock acts on the file the user already sees as free.
    // push() reconciles on conflict, so we save a network round-trip (Lock ~= Unlock speed).
    const changes = [];
    const result = [];
    for (const rel of files) {
      const cl = locks.classify(store, cfg, rel);
      if (cl.state === 'busy') {
        result.push({ path: rel, ok: false, reason: `locked by ${cl.lock.owner}` });
        continue;
      }
      const rec = locks.makeClaimRecord(repo, cfg, rel, {
        note: note || '',
        origin: 'manual',
        everDiverged: cl.state === 'self' && cl.lock ? cl.lock.everDiverged : false,
        createdAt: cl.state === 'self' && cl.lock ? cl.lock.createdAt : undefined,
      });
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(rec, null, 2) + '\n' });
      result.push({ path: rel, ok: true });
    }
    if (changes.length) {
      store.write(changes, `connector: claim by ${cfg.owner}`);
      store.push(cfg.hookNetTimeoutMs);
    }
    // Manual Lock re-enables auto-claim for these files.
    const claimedOk = result.filter((r) => r.ok).map((r) => r.path);
    if (claimedOk.length) {
      const ex = readExceptions(repo).filter((p) => !claimedOk.includes(p));
      writeExceptions(repo, ex);
    }
    return { ok: true, result };
  },

  release(repo, files) {
    if (!isInitialized(repo)) return { ok: true, released: [] };
    const { cfg, store } = ctx(repo);
    // No pre-fetch: releasing our own known locks. push() reconciles on conflict,
    // so we save a network round-trip and the button feels ~2x faster.
    const changes = [];
    const released = [];
    for (const rel of files) {
      const l = locks.getLock(store, rel);
      if (!l || l.status !== 'active' || l.owner !== cfg.owner) continue;
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(locks.tombstoneRecord(l), null, 2) + '\n' });
      released.push(rel);
    }
    if (changes.length) {
      store.write(changes, `connector: release by ${cfg.owner}`);
      store.push(cfg.hookNetTimeoutMs);
      deferred.remove(repo, released);
    }
    // Remember the manual unlock so auto-claim doesn't immediately re-lock these files.
    if (released.length) {
      writeExceptions(repo, [...readExceptions(repo), ...released]);
    }
    return { ok: true, released };
  },

  /**
   * ADMIN: force-release specific locks regardless of owner (cleanup after someone who
   * left or lost access). Advisory only - it clears their lock so files aren't blocked;
   * real access removal is done on the git host.
   */
  forceRelease(repo, paths) {
    if (!isInitialized(repo)) return { ok: true, released: [] };
    const { cfg, store } = ctx(repo);
    // No pre-fetch (see release): push() reconciles on conflict; keeps it snappy.
    const changes = [];
    const released = [];
    for (const rel of paths) {
      const l = locks.getLock(store, rel);
      if (!l || l.status !== 'active') continue;
      changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(locks.tombstoneRecord(l), null, 2) + '\n' });
      released.push(rel);
    }
    if (changes.length) {
      store.write(changes, `connector: force-release ${released.length} lock(s) by ${cfg.owner}`);
      store.push(cfg.hookNetTimeoutMs);
    }
    return { ok: true, released };
  },

  /** ADMIN: force-release every active lock held by `owner` (e.g. a departed member). */
  forceReleaseOwner(repo, owner) {
    if (!isInitialized(repo)) return { ok: true, released: [] };
    const { cfg, store } = ctx(repo);
    // No pre-fetch (see release): operates on the locks already shown in the UI;
    // push() reconciles on conflict. Poller keeps the local view fresh.
    const changes = [];
    const released = [];
    for (const l of locks.allLocks(store)) {
      if (l.status === 'active' && l.owner === owner) {
        changes.push({ path: locks.lockStorePath(l.path), content: JSON.stringify(locks.tombstoneRecord(l), null, 2) + '\n' });
        released.push(l.path);
      }
    }
    if (changes.length) {
      store.write(changes, `connector: force-release all of ${owner} by ${cfg.owner}`);
      store.push(cfg.hookNetTimeoutMs);
    }
    return { ok: true, released, owner };
  },

  /**
   * Rename identity: move every active lock that belongs to THIS user (current owner, or
   * an auto-derived id starting with our git-email local part) to `newOwner`, so a display
   * name change doesn't orphan our own locks as if they were someone else's.
   */
  renameOwner(repo, newOwner) {
    if (!isInitialized(repo)) return { ok: true, migrated: 0 };
    const { cfg, store } = ctx(repo);
    const email = eng.util.gitOut(['config', 'user.email'], { cwd: repo }) || '';
    const emailLocal = email.includes('@') ? email.split('@')[0] : email;
    const isMine = (o) => o !== newOwner && (o === cfg.owner || (emailLocal && o.startsWith(emailLocal + '@')));
    const changes = [];
    let migrated = 0;
    for (const rec of locks.allLocks(store)) {
      if (rec.status !== 'active' || !isMine(rec.owner)) continue;
      const moved = { ...rec, owner: newOwner, updatedAt: eng.util.nowIso() };
      if (rec.mode === 'lite') {
        changes.push({ path: locks.regionStorePath(rec.path, newOwner), content: JSON.stringify(moved, null, 2) + '\n' });
        changes.push({ path: locks.regionStorePath(rec.path, rec.owner), content: JSON.stringify(locks.tombstoneRecord(rec), null, 2) + '\n' });
      } else {
        changes.push({ path: locks.lockStorePath(rec.path), content: JSON.stringify(moved, null, 2) + '\n' });
      }
      migrated++;
    }
    if (changes.length) {
      store.write(changes, `connector: rename to ${newOwner}`);
      store.push(cfg.hookNetTimeoutMs);
    }
    return { ok: true, migrated };
  },

  /** fetch -> auto-release resolved -> refresh deferred -> push. timeout bounds network. */
  sync(repo, timeout = 0) {
    if (!isInitialized(repo)) return { ok: false, error: 'not initialised' };
    const { cfg, store } = ctx(repo);
    const fetched = store.fetch(timeout);
    store.reconcile();
    const freed = engine.runGc(repo, cfg, store);
    engine.refreshDeferred(repo, cfg, store);
    const pushed = store.push(timeout);
    return { ok: true, fetched, freed, pushed };
  },

  /** Local read only - never blocks on the network. */
  rulesGet(repo) {
    if (!isInitialized(repo)) return '';
    const { store } = ctx(repo);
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

  setConfig(repo, key, value) {
    if (!isInitialized(repo)) core.init(repo);
    const cfg = loadConfig(repo);
    cfg[key] = value;
    saveConfig(repo, cfg);
    return { ok: true };
  },
};

module.exports = { core };
