#!/usr/bin/env node
'use strict';

/**
 * git-connector - cross-machine soft file-locking for Claude Code sessions.
 *
 * Usage (run from anywhere inside the target repo):
 *   node connector.js <command> [args]
 *
 * Commands:
 *   init                         Set up config, sync branch, .gitignore, seed rules
 *   whoami                       Print this machine's owner id
 *   claim <paths...> [--note s]  Claim files you are about to edit
 *   release <paths...> [--all]   Release your claims (or --all of your own)
 *   status [--json]              Show locks (yours/others), deferred queue, config
 *   check <paths...> [--json]    Report free/busy + recommended action per file
 *   sync                         Fetch, auto-release resolved locks, push
 *   gc                           Auto-release your resolved locks (no push)
 *   todo [--recheck] [--json] [--retry <path>]  Show/refresh deferred work; retry an expired task
 *   queue [paths...] [--json]    Join the shared line for busy files (no paths = show your place)
 *   unqueue <paths...>           Leave the line / decline a hand-off
 *   handoff <paths...> --to <o>  Give a lock you hold to a named teammate
 *   rules show                   Print shared project rules
 *   rules append <text...>       Append a line/block to shared project rules
 *   config get [key]             Show config
 *   config set <key> <value>     Update a config value
 *
 * Exit code 0 unless a hard error occurs. `check`/`status`/`todo` also emit JSON
 * with --json for programmatic use by hooks and the model.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const util = require('./util');
const { loadConfig, saveConfig, isInitialized, dataDir, configPath, DATA_DIR } = require('./config');
const { GitStore } = require('./gitstore');
const locks = require('./locks');
const queue = require('./queue');
const presence = require('./presence');
const delivery = require('./delivery');
const deferred = require('./deferred');

const RULES_STORE_PATH = 'rules/RULES.md';

function fail(msg, code = 1) {
  process.stderr.write(msg + '\n');
  process.exit(code);
}

function getRoot() {
  const root = util.repoRoot(process.cwd());
  if (!root) fail('Not inside a git repository. `git-connector` needs a git repo.');
  return root;
}

/** Parse "--flag" and "--key value" style options out of argv, return {opts, positionals}. */
function parseArgs(argv, valueFlags = []) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (valueFlags.includes(key)) {
        opts[key] = argv[++i];
      } else {
        opts[key] = true;
      }
    } else {
      positionals.push(a);
    }
  }
  return { opts, positionals };
}

// --------------------------------------------------------------------------
// Commands
// --------------------------------------------------------------------------

function cmdInit(argv) {
  const root = getRoot();
  const { opts } = parseArgs(argv, ['policy', 'branch', 'remote', 'owner']);
  const { cfg, store, genericIdentity } = initRepo(root, opts);

  process.stdout.write(
    [
      'git-connector initialised.',
      `  repo:               ${root}`,
      `  owner:              ${cfg.owner}`,
      `  policy:             ${cfg.policy}`,
      `  integration branch: ${cfg.integrationBranch}`,
      `  remote:             ${cfg.remote}`,
      `  sync branch:        ${cfg.syncBranch}`,
      '',
      store.hasRemote()
        ? `Run "sync" to publish the registry to ${cfg.remote}.`
        : `No "${cfg.remote}" remote yet - locks stay local until you add one and run "sync".`,
      genericIdentity
        ? '\nNote: your git user.email/name is unset, so your owner id is generic. ' +
          'Consider `git config user.email you@example.com` or `config set owner <name>` ' +
          'so teammates can tell machines apart.'
        : '',
    ].join('\n') + '\n'
  );
}

/**
 * Idempotent initialisation used by both `init` and auto-init (SessionStart hook).
 * Creates the machine-local config, .gitignore entry, the sync branch, and seeds
 * shared rules. Safe to call repeatedly. Returns {cfg, store, genericIdentity, created}.
 */
function initRepo(root, opts = {}) {
  const created = !isInitialized(root);
  const cfg = loadConfig(root);
  if (opts.policy && !require('./config').coordinationSettingAllowed('policy', opts.policy)) {
    throw new Error('Online coordination always defers to foreign locks. Use Offline mode to pause coordination.');
  }
  if (opts.branch) cfg.integrationBranch = opts.branch;
  if (opts.remote) cfg.remote = opts.remote;

  // Mint a stable per-install id and bake it into the owner so two clones on the
  // same host with the same git identity can never collide.
  if (!cfg.installId) cfg.installId = util.randomId(4);
  if (opts.owner && cfg.owner && cfg.owner !== opts.owner && !created) {
    // The same installation under a new key. Without this anchor its earlier presence
    // record stays a second, unlinked person in the team list.
    cfg.formerOwners = [...new Set([...(cfg.formerOwners || []), cfg.owner])].slice(-16);
  }
  if (opts.owner) cfg.owner = opts.owner;
  else if (!/#/.test(cfg.owner)) cfg.owner = `${cfg.owner}#${cfg.installId}`;
  const genericIdentity = /^user@/.test(cfg.owner);
  saveConfig(root, cfg);

  // .gitignore the local data dir so config/deferred/stamps never get committed.
  ensureGitignore(root);

  // Ensure the sync branch exists (local; pushed on first sync).
  const store = locks.attachIndex(new GitStore(root, cfg));
  store.ensureBranch();

  // Seed shared rules if absent.
  if (store.read(RULES_STORE_PATH) == null) {
    store.write([{ path: RULES_STORE_PATH, content: defaultRules() }], 'connector: seed project rules');
  }
  return { cfg, store, genericIdentity, created };
}

function ensureGitignore(root) {
  const gi = path.join(root, '.gitignore');
  const line = `${DATA_DIR}/`;
  let content = '';
  try {
    content = fs.readFileSync(gi, 'utf8');
  } catch {
    /* no gitignore yet */
  }
  if (!content.split(/\r?\n/).some((l) => l.trim() === line || l.trim() === DATA_DIR)) {
    const prefix = content && !content.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(gi, `${prefix}# Claude git-connector (machine-local state)\n${line}\n`);
  }
}

function defaultRules() {
  return [
    '# Project rules (shared via git-connector)',
    '',
    'These rules are shared across every machine that works on this repo through',
    'Claude Code. Edit them by hand or ask Claude to update them. Changes sync on',
    '`sync` and are shown to Claude at the start of each session.',
    '',
    '## Conventions',
    '- (add coding conventions here)',
    '',
    '## Coordination',
    '- Claim files before large edits so other Claudes defer instead of colliding.',
    '',
  ].join('\n');
}

function withStore(cfg, root) {
  const store = locks.attachIndex(new GitStore(root, cfg));
  store.ensureBranch();
  return store;
}

function cmdWhoami() {
  const root = getRoot();
  const cfg = loadConfig(root);
  process.stdout.write(cfg.owner + '\n');
}

function cmdClaim(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, ['note', 'session']);
  if (positionals.length === 0) fail('claim: give at least one file path.');
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();

  const results = [];
  const changes = [];
  const incoming = delivery.pendingByPath(root, cfg, store, positionals.map(p => util.toRepoRel(root,p)));
  for (const p of positionals) {
    const rel = util.toRepoRel(root, p);
    if (incoming.has(rel)) {
      results.push({ path: rel, action: 'skipped', reason: 'published changes must be received with Pull before claiming' });
      continue;
    }
    const unit = locks.coordinationConflict(store, cfg, rel, root);
    if (unit.conflict) {
      results.push({
        path: rel,
        action: 'skipped',
        reason: `locked by ${unit.owner}${unit.related ? ` via ${unit.claimPath}` : ''}`,
      });
      continue;
    }
    const { state, lock } = locks.classify(store, cfg, rel);
    if (state === 'busy') {
      results.push({ path: rel, action: 'skipped', reason: `locked by ${lock.owner}` });
      continue;
    }
    // Re-locking the other half of a Unity pair refreshes the existing unit; it must not
    // move the lifecycle anchor from the asset work to an unchanged .meta (or vice versa).
    const recordPath = state === 'self' && lock ? lock.path : rel;
    const rec = locks.makeClaimRecord(root, cfg, recordPath, {
      note: opts.note || (state === 'self' && lock ? lock.note : ''),
      sessionId: opts.session || null,
      origin: state === 'stale' ? 'takeover' : 'manual',
      // `claim` is an explicit act ("I am taking this file"), so it escalates even a
      // mergeable file to a whole-file lock. Automatic claims never do.
      escalated: true,
      createdAt: state === 'self' && lock ? lock.createdAt : undefined,
      everDiverged: state === 'self' && lock ? lock.everDiverged : false,
      // Clicking Lock on a file you already hold used to mint a fresh record: everDiverged
      // survived, so neither repair path ever ran again, and the claim released itself with
      // the work still on a branch.
      workBranch: state === 'self' && lock ? lock.workBranch : null,
      divergedBlob: state === 'self' && lock ? lock.divergedBlob : null,
    });
    changes.push({ path: locks.lockStorePath(rel), content: JSON.stringify(rec, null, 2) + '\n' });
    results.push({ path: rel, action: state === 'self' ? 'refreshed' : 'claimed' });
  }
  let pushed = { ok: true, skipped: true };
  if (changes.length) {
    store.write(changes, `connector: claim by ${cfg.owner}`);
    pushed = store.push(cfg.hookNetTimeoutMs, {
      claimGuards: changes.map((ch) => ({ path: ch.path, owner: cfg.owner })),
    });
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    const finalFetchVerified = !!(store.lastFetchResult && store.lastFetchResult.registryFetched);
    for (const r of results) {
      if (r.action === 'skipped') continue;
      if (!finalFetchVerified) {
        r.action = 'pending';
        r.reason = 'could not verify the final remote owner';
        continue;
      }
      const final = locks.getLock(store, r.path);
      if (!final || final.status !== 'active' || final.owner !== cfg.owner) {
        r.action = 'conflict';
        r.reason = final && final.owner ? `claim won by ${final.owner}` : 'claim was not published';
      } else if (!pushed.ok && pushed.reason !== 'claim-conflict') {
        r.action = 'pending';
        r.reason = `local only; publish ${pushed.reason || 'failed'}`;
      }
    }
  }
  for (const r of results) {
    process.stdout.write(`  ${r.action.padEnd(9)} ${r.path}${r.reason ? '  (' + r.reason + ')' : ''}\n`);
  }
}

function cmdRelease(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, []);
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();

  let targets = [];
  if (opts.all) {
    targets = locks.allLocks(store).filter((l) => l.owner === cfg.owner).map((l) => l.path);
  } else {
    if (positionals.length === 0) fail('release: give file paths or use --all.');
    targets = positionals.flatMap((p) => locks.coordinationUnitPaths(util.toRepoRel(root, p)));
  }

  const changes = [];
  const done = [];
  const wanted = new Set(targets);
  const seen = new Set();
  for (const lock of locks.allLocks(store)) {
    const rel = lock.path;
    if (!wanted.has(rel) || lock.status !== 'active') continue;
    if (lock.owner !== cfg.owner && !opts.force) {
      process.stdout.write(`  skipped   ${rel}  (owned by ${lock.owner}; use --force)\n`);
      continue;
    }
    const tomb = locks.tombstoneRecord(lock);
    const spath = queue.storePathFor(lock);
    if (seen.has(spath)) continue;
    seen.add(spath);
    changes.push({ path: spath, content: JSON.stringify(tomb, null, 2) + '\n' });
    done.push(rel);
  }
  if (changes.length) {
    store.write(changes, `connector: release by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
    deferred.remove(root, done);
  }
  for (const rel of done) process.stdout.write(`  released  ${rel}\n`);
  if (!done.length) process.stdout.write('  nothing to release.\n');
}

/** `queue <paths...>` - join the shared line for busy files. */
function cmdQueue(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, ['note']);
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();

  if (positionals.length === 0) {
    // No paths: report where we stand.
    const mine = queue.myEntries(store, cfg);
    if (opts.json) {
      const rows = mine.map((r) => ({
        ...r,
        position: queue.positionOf(store, cfg, r.path, cfg.owner),
        holder: queue.nextFor(store, cfg, r.path).holder,
      }));
      process.stdout.write(JSON.stringify({ queue: rows }, null, 2) + '\n');
      return;
    }
    if (!mine.length) {
      process.stdout.write('You are not waiting for anything.\n');
      return;
    }
    for (const r of mine) {
      const { holder } = queue.nextFor(store, cfg, r.path);
      const pos = queue.positionOf(store, cfg, r.path, cfg.owner);
      process.stdout.write(`  #${pos}  ${r.path}${holder ? '  (held by ' + holder + ')' : '  (free - claiming next sync)'}\n`);
    }
    return;
  }

  const changes = [];
  const lines = [];
  const incoming = delivery.pendingByPath(root, cfg, store, positionals.map(p => util.toRepoRel(root,p)));
  for (const p of positionals) {
    const rel = util.toRepoRel(root, p);
    const unit = locks.coordinationConflict(store, cfg, rel, root);
    const direct = locks.classify(store, cfg, rel);
    const state = incoming.has(rel) || unit.conflict ? 'busy' : direct.state;
    const lock = incoming.get(rel) || (unit.conflict ? unit.lock : direct.lock);
    const mode = locks.lockModeFor(rel, cfg);
    const res = queue.enqueue(root, cfg, store, rel, {
      note: opts.note || '',
      origin: 'manual',
      waitingOn: lock ? lock.owner : null,
      mode,
      regions: mode === 'lite' ? (locks.fileHunks(root, cfg, rel) || [{ s: 1, e: 1e9 }]) : null,
    });
    changes.push(...res.changes);
    lines.push({ rel, state, pos: res.position });
  }
  if (changes.length) {
    store.write(changes, `connector: queue by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
  }
  for (const l of lines) {
    const pos = queue.positionOf(store, cfg, l.rel, cfg.owner);
    process.stdout.write(`  queued    ${l.rel}  (#${pos || l.pos || 1}${l.state === 'busy' ? '' : ' - free, will be claimed on the next sync'})\n`);
  }
}

/** `unqueue <paths...>` - leave the line (also declines a pending hand-off). */
function cmdUnqueue(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { positionals } = parseArgs(argv, []);
  if (positionals.length === 0) fail('unqueue: give at least one file path.');
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();
  const changes = [];
  const done = [];
  for (const p of positionals) {
    const rel = util.toRepoRel(root, p);
    const ch = queue.decline(cfg, store, rel);
    if (ch.length) {
      changes.push(...ch);
      done.push(rel);
    }
  }
  if (changes.length) {
    store.write(changes, `connector: unqueue by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
  }
  for (const rel of done) process.stdout.write(`  left      ${rel}\n`);
  if (!done.length) process.stdout.write('  not queued for any of those.\n');
}

/** `handoff <paths...> --to <owner> [--note ...]` - give a lock you hold to a teammate. */
function cmdHandoff(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, ['to', 'note']);
  if (!opts.to) fail('handoff: --to <owner> is required.');
  if (positionals.length === 0) fail('handoff: give at least one file path.');
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();

  const changes = [];
  const out = [];
  for (const p of positionals) {
    const rel = util.toRepoRel(root, p);
    const rec = queue.lockRecordFor(store, rel, cfg.owner);
    if (!rec || rec.status !== 'active' || rec.owner !== cfg.owner) {
      out.push(`  skipped   ${rel}  (you don't hold this)`);
      continue;
    }
    // Still diverging? Keep the lock and tag it - releasing now would hand the
    // recipient a merge conflict. runGc completes the hand-off once it resolves.
    const dirty = locks.divergesFromShared(root, cfg, rel);
    changes.push(queue.makeHandoff(rec, opts.to, opts.note || '', { release: !dirty }));
    out.push(
      dirty
        ? `  pending   ${rel}  -> ${opts.to} (once your changes are merged or reverted)`
        : `  handed    ${rel}  -> ${opts.to}`
    );
  }
  if (changes.length) {
    store.write(changes, `connector: handoff by ${cfg.owner} -> ${opts.to}`);
    store.push(cfg.hookNetTimeoutMs);
  }
  for (const l of out) process.stdout.write(l + '\n');
}

function cmdCheck(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, []);
  if (positionals.length === 0) fail('check: give at least one file path.');
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();
  const incoming = delivery.pendingByPath(root, cfg, store, positionals.map(p => util.toRepoRel(root,p)));

  const report = positionals.map((p) => {
    const rel = util.toRepoRel(root, p);
    if (incoming.has(rel)) return { path: rel, state: 'busy', owner: incoming.get(rel).owner,
      branch: incoming.get(rel).integrationBranch, requiresPull: true, recommendation: 'PULL: receive the published changes before editing' };
    const unit = locks.coordinationConflict(store, cfg, rel, root);
    const direct = locks.classify(store, cfg, rel);
    const state = unit.conflict ? 'busy' : direct.state;
    const lock = unit.conflict ? unit.lock : direct.lock;
    return {
      path: rel,
      state, // free | self | busy | stale
      owner: lock ? lock.owner : null,
      branch: lock ? lock.branch : null,
      note: lock ? lock.note : null,
      recommendation: recommend(state, cfg.policy),
    };
  });

  if (opts.json) {
    process.stdout.write(JSON.stringify({ policy: cfg.policy, files: report }, null, 2) + '\n');
    return;
  }
  process.stdout.write(`policy: ${cfg.policy}\n`);
  for (const r of report) {
    const tag =
      r.state === 'busy'
        ? `BUSY (by ${r.owner} on ${r.branch})`
        : r.state === 'self'
        ? 'yours'
        : r.state === 'stale'
        ? `stale lock by ${r.owner} - treat as free`
        : 'free';
    process.stdout.write(`  ${r.state === 'busy' ? '✗' : '✓'} ${r.path.padEnd(40)} ${tag}\n`);
    if (r.state === 'busy') process.stdout.write(`      -> ${r.recommendation}\n`);
  }
}

function recommend(state, policy) {
  if (state !== 'busy') return 'proceed';
  return 'DEFER: ask the user: edit anyway (not recommended; explicit takeover in Coordination and a fresh guard check), '+
    'or wait up to 10 minutes using the engine\'s wait-for-file.js with this path. '+
    'On timeout skip the file for this task. Never bypass the guard or restart the timer automatically.';
}

function cmdStatus(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts } = parseArgs(argv, []);
  const store = withStore(cfg, root);
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();

  const all = locks.allLocks(store).filter((l) => l.status === 'active');
  const mine = all.filter((l) => l.owner === cfg.owner);
  const others = all.filter((l) => l.owner !== cfg.owner);
  const pend = deferred.pending(root);
  // Shared queue: what we are waiting for, and who is waiting behind our locks.
  const waiting = queue.myEntries(store, cfg).map((r) => ({
    ...r,
    position: queue.positionOf(store, cfg, r.path, cfg.owner),
    holder: queue.nextFor(store, cfg, r.path).holder,
  }));
  const behindMe = mine
    .map((l) => ({ path: l.path, waiters: queue.waitersFor(store, cfg, l.path).filter((w) => w.owner !== cfg.owner) }))
    .filter((x) => x.waiters.length);

  if (opts.json) {
    process.stdout.write(
      JSON.stringify({ config: publicConfig(cfg), mine, others, deferred: pend, waiting, behindMe }, null, 2) + '\n'
    );
    return;
  }

  process.stdout.write(`git-connector - owner ${cfg.owner}, policy ${cfg.policy}\n\n`);
  process.stdout.write(`Your active claims (${mine.length}):\n`);
  for (const l of mine) process.stdout.write(`  • ${l.path}  [${l.branch}]${l.note ? '  - ' + l.note : ''}\n`);
  if (!mine.length) process.stdout.write('  (none)\n');
  process.stdout.write(`\nLocked by others (${others.length}):\n`);
  for (const l of others) {
    const exp = locks.isExpired(l, cfg.ttlHours) ? ' (STALE)' : '';
    process.stdout.write(`  • ${l.path}  by ${l.owner} [${l.branch}]${exp}\n`);
  }
  if (!others.length) process.stdout.write('  (none)\n');
  process.stdout.write(`\nYou are waiting for (${waiting.length}):\n`);
  for (const w of waiting) {
    const where = w.holder ? `held by ${w.holder}` : 'free - claiming on next sync';
    process.stdout.write(`  • #${w.position}  ${w.path}  (${where})\n`);
  }
  if (!waiting.length) process.stdout.write('  (none)\n');
  if (behindMe.length) {
    process.stdout.write(`\nWaiting on YOUR locks (${behindMe.length}):\n`);
    for (const b of behindMe) {
      process.stdout.write(`  • ${b.path}  <- ${b.waiters.map((w) => w.owner).join(', ')}\n`);
    }
  }
  process.stdout.write(`\nDeferred queue (${pend.length}):\n`);
  for (const d of pend) {
    process.stdout.write(`  • ${d.path}  [${d.status}]${d.waitingOn ? '  waiting on ' + d.waitingOn : ''}\n`);
  }
  if (!pend.length) process.stdout.write('  (none)\n');
}

function publicConfig(cfg) {
  const { hookNetTimeoutMs, fetchThrottleSec, ...rest } = cfg;
  return rest;
}

/**
 * Promote OURSELVES when we reach the front of the queue for a file that is now free.
 *
 * Two-phase, because two machines can decide they are first in the same poll window:
 *   pass N   - write our own claim AND flip our queue entry to status:'claiming'
 *   pass N+1 - re-read the lock. Ours -> tombstone the queue entry (we're in).
 *              Someone else's -> back to 'waiting' with the ORIGINAL createdAt, so
 *              losing the race costs us nothing but a poll.
 * Never tombstone the queue entry optimistically: that is what would turn a lost
 * race into a silently dropped place in line.
 */
function runQueue(root, cfg, store) {
  const changes = [];
  const granted = [];
  if (cfg.autoPromote === false) return { granted, changes };
  const entries = queue.myEntries(store, cfg);
  const incoming = delivery.pendingByPath(root, cfg, store, entries.map(rec => rec.path));
  for (const rec of entries) {
    if (incoming.has(rec.path)) continue;
    if (rec.status === 'claiming') {
      const held = queue.lockRecordFor(store, rec.path, cfg.owner);
      const isMine = held && held.status === 'active' && held.owner === cfg.owner;
      if (isMine) {
        changes.push(...queue.dequeue(cfg, store, rec.path));
        granted.push(rec.path);
      } else {
        changes.push(queue.markWaiting(cfg, rec));
      }
      continue;
    }
    const { holder, eligible } = queue.nextFor(store, cfg, rec.path);
    if (holder) continue;
    if (!eligible.some((r) => r.owner === cfg.owner)) continue;
    if (!queue.isReadyFor(store, cfg, rec)) continue;
    // The claim is minted HERE, against OUR working tree - never copied from the
    // person who released it (their blobs/branch would make our next gc think the
    // work was already merged and drop the lock immediately).
    const isLite = rec.mode === 'lite' || locks.lockModeFor(rec.path, cfg) === 'lite';
    let claim;
    if (isLite) {
      // Recompute against OUR tree rather than reusing the ranges we queued with -
      // and if we have nothing to claim there, drop the queue entry instead of
      // falling through to a whole-file lock, which is what used to happen.
      const regions = locks.fileHunks(root, cfg, rec.path);
      if (regions === null) continue; // diff failed: unknown is held, never released
      if (!regions.length) {
        changes.push(...queue.dequeue(cfg, store, rec.path));
        continue;
      }
      claim = locks.makeRegionRecord(root, cfg, rec.path, regions, { origin: 'queue-turn', note: rec.note });
    } else {
      claim = locks.makeClaimRecord(root, cfg, rec.path, { origin: 'queue-turn', note: rec.note, escalated: true });
    }
    changes.push({ path: queue.storePathFor(claim), content: JSON.stringify(claim, null, 2) + '\n' });
    changes.push(queue.markClaiming(cfg, rec));
  }
  return { granted, changes };
}

const LANDED_CLOCK_SKEW_MS = 10 * 60000;
/**
 * Every blob the integration branch wrote to the given claims' files since the oldest of
 * them began, as "path\0blob" -> newest commit time (ms). One git process per 100 paths.
 */
function landedBlobs(root, intRef, recs) {
  const out = new Map();
  const since = Math.min(...recs.map(r => Date.parse(r.createdAt || r.updatedAt || '') || Infinity));
  if (!Number.isFinite(since)) return out;
  const paths = [...new Set(recs.map(r => r.path))];
  for (let i = 0; i < paths.length; i += 100) {
    const log = util.gitOut(['-c', 'core.quotepath=false', 'log', '--no-abbrev', '--no-renames', '--raw',
      '--format=%x01%ct', '--since=' + Math.floor((since - LANDED_CLOCK_SKEW_MS) / 1000), intRef, '--',
      ...paths.slice(i, i + 100)], { cwd: root, env: { GIT_LITERAL_PATHSPECS: '1' } });
    if (log == null) return null; // unknown is never proof
    let when = 0;
    for (const line of log.split('\n')) {
      if (line.startsWith('\x01')) { when = Number(line.slice(1)) * 1000 || 0; continue; }
      const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]{40,64}) [AMT]\t(.+)$/.exec(line);
      if (!m) continue;
      const key = m[2] + '\0' + m[1];
      if (!(out.get(key) >= when)) out.set(key, when);
    }
  }
  return out;
}

/**
 * Auto-release any of OUR locks whose files are no longer diverging, then take our
 * turn on anything we are queued for. Returns { freed, granted }.
 */
function runGc(root, cfg, store) {
  // Parse the registry once for the whole pass. Having the complete set up front also lets
  // the git-backed checks below stay completely idle when there is no relevant claim.
  const all = locks.allLocks(store);
  const mine = all.filter((l) => l.owner === cfg.owner && l.status === 'active');
  // Line claims count too. Unity scripts are claimed by line, and excluding them left a
  // teammate's pushed work blocking everybody until their own machine next ran - they
  // pushed, switched the computer off, and the team saw 52 "committed, not pushed" claims.
  const foreignPublished = all.filter((l) =>
    l.status === 'active' && l.owner !== cfg.owner && l.divergedBlob
  );
  const changes = [];
  const freed = [];
  const guarded = (rec, change) => rec && rec._storeOid
    ? Object.assign(change, { expectedOid: rec._storeOid })
    : change;
  // Foreign releases are reported only after GitStore confirms their version guard applied.
  // A tiny fake store used by callers/tests has no detailed result and is treated as applying
  // everything, matching the historical write contract.
  const pendingFreed = new Map();
  const now = Date.now();
  const hbMs = (cfg.heartbeatMinutes || 3) * 60000;
  const heartbeatStale = (rec) => now - Date.parse(rec.updatedAt || 0) > hbMs;
  const automatic = mine.filter(rec => String(rec.origin || '').startsWith('auto'));
  const eligible = locks.eligibleAutomaticPaths(root, [...new Set(automatic.map(rec => rec.path))]);
  const settle = (rec, evaluation, spath = locks.recordStorePath(rec)) => {
    const published = delivery.publication(root, cfg, rec, evaluation);
    if (published) {
      changes.push({ path: delivery.storePath(rec.path, rec.owner), content: JSON.stringify(published, null, 2) + '\n',
        ...(rec._storeOid ? { expectedOids: [{ path: spath, oid: rec._storeOid }] } : {}) });
    }
    const change = guarded(rec, { path: spath, content: JSON.stringify(locks.tombstoneRecord(rec), null, 2) + '\n' });
    changes.push(change); pendingFreed.set(spath, rec.path);
  };
  // Whole-file verdicts need repository-wide git state. A repository with no whole-file
  // claims needs none of it: the former eager setup paid several git processes even when
  // there was not a single claim to inspect. Lite claims calculate their own hunks.
  let intTip = '';
  let headTip = '';
  let remoteFingerprint = '';
  let whAll = new Map();
  let pre = null;
  let foreignPre = null;
  if (mine.length || foreignPublished.length) {
    // Where the integration branch points. The same answer for every claim in this pass, so
    // it is read once here rather than once per claim - at fifty claims that alone was fifty
    // git processes per tick, asking the same question fifty times.
    intTip = util.gitOut(
      ['rev-parse', '--verify', '--quiet', `${cfg.remote}/${cfg.integrationBranch}`], { cwd: root }
    ) || '';
  }
  if (mine.length) {
    // One line summarising every remote-tracking ref: name and object id. One git call for
    // the whole pass, and it changes exactly when somebody pushes - which is the event the
    // cache above has to notice.
    headTip = util.gitOut(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root }) || '';
    // The registry's own remote ref is EXCLUDED, and that exclusion is load-bearing.
    //
    // The registry lives at refs/remotes/<remote>/<syncBranch>, inside the very namespace
    // this fingerprint scans. Persisting a verdict stamp writes the registry and pushes it,
    // which moves that ref, which changes the fingerprint, which invalidates the stamp that
    // was just written - a cache falsified by the act of saving it. Every tick would
    // re-evaluate every claim, rewrite every record and push again, forever, on every
    // machine. The same refs workIsShared refuses to count as "shared" are the ones that
    // must not key the cache either: they say nothing about whether anyone's code arrived.
    remoteFingerprint = (util.gitOut(
      ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/remotes/' + cfg.remote], { cwd: root }
    ) || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => {
        const ref = l.split(' ')[0];
        return !ref.endsWith('/HEAD') && !ref.endsWith('/' + cfg.syncBranch);
      })
      .join('\n');
    // Every working hash in ONE spawn. The fast-path needs a hash per record just to ask
    // "did this file move", and paying a process per file made a pass over 130 held claims
    // cost seconds before it had decided anything.
    whAll = util.workingBlobHashBatch(root, mine.map((r) => r.path));
    // Batch answers for the full evaluation too. The fast-path only helps while nothing
    // moves - a commit moves HEAD, HEAD keys the cache, so one commit re-evaluates every
    // claim, and per-claim git spawns made that 36 seconds at 130 files.
    // Keep this precomputation scoped to OUR claims. Its blobAt cache is consulted for many
    // remote/local/stash refs; including every teammate path would multiply foreign work by
    // every ref in the repository in a mixed workload.
    const evalPaths = [...new Set(mine.map((r) => r.path))];
    pre = locks.gcPrecomp(root, cfg, evalPaths, {
      intTip, headTip, remoteFingerprint, working: whAll,
      regionPaths: mine.filter(rec => rec.mode === 'lite').map(rec => rec.path),
    });
  }
  if (foreignPublished.length && intTip) {
    // Foreign cleanup asks exactly one question: which bytes are on the integration ref.
    // A separate precomp keeps these paths out of every ref queried for our own claims.
    foreignPre = locks.gcPrecomp(root, cfg, [...new Set(foreignPublished.map((r) => r.path))], {
      intTip, remoteFingerprint: '', working: new Map(),
    });
  }
  for (const rec of mine) {
    // Retire only OUR automatic records proven ineligible by Git. Explicit
    // reservations and every foreign record remain untouched.
    if (String(rec.origin || '').startsWith('auto') && eligible.ok && !eligible.paths.has(rec.path)) {
      const change = guarded(rec, { path: locks.recordStorePath(rec), content: JSON.stringify(locks.tombstoneRecord(rec), null, 2) + '\n' });
      changes.push(change); pendingFreed.set(change.path, rec.path); continue;
    }
    if (rec.mode === 'lite') {
      // Line-level claim: regions = current hunks vs base; empty -> reverted/merged -> release.
      const hunks = locks.fileHunks(root, cfg, rec.path, pre);
      const spath = locks.regionStorePath(rec.path, rec.owner);
      if (hunks === null) continue; // a failed diff is not proof that the edit vanished
      if (!hunks.length) {
        settle(rec, pre, spath);
      } else if (JSON.stringify(hunks) !== JSON.stringify(rec.regions) ||
          (hunks.baselineBlob || null) !== (rec.baselineBlob || null) ||
          rec.workingHash !== whAll.get(rec.path) || rec.checkedHead !== headTip || heartbeatStale(rec)) {
        rec.regions = hunks;
        rec.baselineRef = hunks.baselineRef || rec.baselineRef || null;
        rec.baselineSha = hunks.baselineSha || rec.baselineSha || null;
        rec.baselineBlob = hunks.baselineBlob || null;
        rec.workingHash = whAll.get(rec.path);
        rec.divergedBlob = rec.workingHash;
        rec.everDiverged = true;
        rec.checkedHead = headTip;
        rec.phase = pre.blobAt('HEAD', rec.path) === rec.workingHash ? 'committed' : 'working';
        rec.updatedAt = util.nowIso();
        changes.push(guarded(rec, { path: spath, content: JSON.stringify(rec, null, 2) + '\n' }));
      }
      continue;
    }
    // Nothing moved since we last looked at this claim, so the answer cannot have changed.
    //
    // Deciding whether a claim is finished costs a handful of git invocations, and it was
    // paid for every held claim on every tick. On a repository with fifty claims that is
    // several hundred processes every eight seconds - measured at 7-9 per claim - which is
    // most of the wait behind "Sync locks", and it grows with the size of the team's work.
    //
    // The answer depends on three things: the bytes of the file here, where the
    // integration branch points, and what is on the server. All three are cheap to read.
    // When none has moved since the last pass, the previous verdict still stands.
    //
    // The third one was missing, and pushing moves ONLY the third. So a claim could never
    // be released by a push: the file on disk had not changed, the integration branch had
    // not changed, and the cache said there was nothing to reconsider. Claims outlived
    // the branch they were made on because of a shortcut that never looked at the server.
    const wh0 = whAll.get(rec.path) != null ? whAll.get(rec.path) : null;
    // `unmergedOn !== undefined` forces one full pass for records stamped by an older
    // build - the UI now reads that field instead of deriving it, so a record that
    // predates it must be evaluated once even though nothing has moved.
    if (rec.checkedWorking === wh0 && rec.checkedInt === intTip && rec.checkedHead === headTip
        && rec.checkedRemotes === remoteFingerprint && rec.checkedHeld === true
        && rec.unmergedOn !== undefined && rec.checkedDiverging !== undefined && rec.phase !== undefined) {
      // Same gate as the slow path below, and for the same reason: a heartbeat on a claim
      // whose file already matches the shared branch pushes updatedAt forward every few
      // minutes against a 72-hour expiry, so a claim stuck for any other reason can never
      // age out. The slow path has always refused to do that; this path had no gate, and
      // it went unnoticed while the verdict stamps were not persisted and it was rarely
      // reached. Persisting them made it the common path.
      if (heartbeatStale(rec) && rec.checkedDiverging === true) {
        rec.updatedAt = util.nowIso();
        changes.push(guarded(rec, {
          path: locks.recordStorePath(rec), content: JSON.stringify(rec, null, 2) + '\n',
        }));
      }
      continue;
    }

    // Worked out once and handed to both users of it.
    const diverging = locks.divergesFromShared(root, cfg, rec.path, pre);
    if (locks.isResolved(root, cfg, rec, diverging, pre)) {
      settle(rec, pre);
    } else {
      // Refresh workingHash + everDiverged, and re-stamp updatedAt as a heartbeat so
      // teammates can tell we're still around (a lock that still holds real work is
      // never auto-released - offline is only surfaced, not resolved).
      // Remember what this verdict was based on, so the next pass can skip the work when
      // neither input has moved. Only stamped on a claim that stays held - a released one
      // is gone, and a claim we did not evaluate must never look evaluated.
      const wh = wh0;
      let restamped = false;
      if (rec.checkedWorking !== wh0 || rec.checkedInt !== intTip || rec.checkedHead !== headTip
          || rec.checkedRemotes !== remoteFingerprint || rec.checkedHeld !== true
          || rec.checkedDiverging !== diverging) {
        rec.checkedWorking = wh0;
        rec.checkedInt = intTip;
        rec.checkedRemotes = remoteFingerprint;
        rec.checkedHead = headTip;
        rec.checkedHeld = true;
        // Carried so the fast path can apply the heartbeat rule without recomputing it.
        rec.checkedDiverging = diverging;
        restamped = true;
      }
      let changed = false;
      const phase = !rec.everDiverged && !diverging ? 'reserved' : pre.blobAt('HEAD', rec.path) === wh ? 'committed' : 'working';
      if (rec.phase !== phase) { rec.phase = phase; changed = true; }
      if (wh !== rec.workingHash) {
        rec.workingHash = wh;
        changed = true;
      }
      if (!rec.everDiverged && diverging) {
        rec.everDiverged = true;
        changed = true;
      }
      // While the work is still ours, keep a handle on it. A branch name for the UI; the
      // commit for the decision. Recorded now because once the file matches the shared
      // branch again, why it matches is exactly what the working tree can no longer say.
      // DETACHED is never written: a rebase or a bisect passes through it, and one tick
      // landing there would erase the only pointer to the work.
      // Why this claim is still held, written onto the record so the UI can read it
      // without running git. Meaningful only when the working tree matches the shared
      // branch but the work has not landed anywhere shared. A reservation that never
      // diverged is held because its owner asked, not because work is parked somewhere -
      // naming a branch on it would be an invention.
      const unmerged = !diverging && rec.everDiverged
        ? (locks.unmergedRefFor(root, cfg, rec, pre) || rec.workBranch || rec.branch || '')
        : '';
      if (rec.unmergedOn !== unmerged) { rec.unmergedOn = unmerged; changed = true; }
      if (diverging) {
        // Lazy inside gcPrecomp: an all-cache-hit pass never asks for the branch.
        const br = pre.branch;
        if (br && br !== 'DETACHED' && br !== rec.workBranch) { rec.workBranch = br; changed = true; }
        // The content itself, while it still exists to be recorded. Once the working tree
        // matches the shared branch again there is nothing left to take a copy of.
        if (wh && wh !== rec.divergedBlob) { rec.divergedBlob = wh; changed = true; }
      }
      // Only re-stamp a claim that still holds real, diverging work. Heartbeating one whose
      // file already matches the shared branch pushed updatedAt forward every 3 minutes
      // against a 72-hour expiry, so a claim stuck for any other reason could never age
      // out - it just blocked the file until somebody went and asked.
      if (changed || (heartbeatStale(rec) && diverging)) {
        rec.updatedAt = util.nowIso();
        changes.push(guarded(rec, {
          path: locks.recordStorePath(rec), content: JSON.stringify(rec, null, 2) + '\n',
        }));
      } else if (restamped) {
        // The verdict cache moved but the claim itself did not. Persist WITHOUT touching
        // updatedAt - these stamps are what lets the next pass skip this claim, and losing
        // them meant every pass after a commit re-evaluated all 130 records from scratch.
        // updatedAt stays put because nothing about the claim's life happened: bumping it
        // here would reset the 72-hour expiry on every commit anyone makes.
        changes.push(guarded(rec, {
          path: locks.recordStorePath(rec), content: JSON.stringify(rec, null, 2) + '\n',
        }));
      }
    }
  }
  // Somebody else's claim whose work has demonstrably landed.
  //
  // A claim could only ever be retired by the machine that made it, because only that
  // machine can see its working tree. But a claim records the bytes its work produced, and
  // "are those bytes on the integration branch" is a fact about the SHARED repository that
  // any machine can check. When they are, the work is everyone's and the claim is finished
  // - whether or not its owner's app is running, or recent enough to notice.
  //
  // This is what makes a teammate on an old version survivable: they merge, and the rest
  // of the team stops being blocked by claims their machine will never retire. Nothing is
  // guessed - a claim with no recorded content, or content not on the shared branch, is
  // left strictly alone.
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (intTip && foreignPre) {
    const notAtTip = [];
    for (const rec of foreignPublished) {
      // All paths at this ref are answered by one cat-file process. The former
      // blobAtRev() call spawned once per teammate claim.
      if (foreignPre.blobAt(intRef, rec.path) !== rec.divergedBlob) { notAtTip.push(rec); continue; }
      settle(rec, foreignPre);
    }
    // Landed, then moved on: somebody merged into the same file after the push. The bytes
    // are still provably shared if a commit on the integration branch, made after the claim
    // began, wrote exactly them. Older history is not consulted: a working copy that merely
    // went back to an earlier version is real unpublished work, not a landed one.
    const landed = notAtTip.length ? landedBlobs(root, intRef, notAtTip) : null;
    for (const rec of notAtTip) {
      const at = landed && landed.get(rec.path + '\0' + rec.divergedBlob);
      const began = Date.parse(rec.createdAt || rec.updatedAt || '') || 0;
      if (at && began && at >= began - LANDED_CLOCK_SKEW_MS) settle(rec, foreignPre);
    }
  }

  // Taking our turn rides in the SAME commit as the releases above, so a file that
  // frees and is immediately re-claimed by the next in line costs one registry write.
  const q = runQueue(root, cfg, store);
  changes.push(...q.changes);
  let writeResult = null;
  if (changes.length) writeResult = store.write(changes, `connector: gc by ${cfg.owner}`, { details: true });
  const applied = writeResult && Array.isArray(writeResult.applied)
    ? new Set(writeResult.applied)
    : null;
  for (const [storePath, repoPath] of pendingFreed) {
    if (!applied || applied.has(storePath)) freed.push(repoPath);
  }
  return { freed, granted: q.granted };
}

function cmdGc() {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const store = withStore(cfg, root);
  const hasRemote = store.hasRemote();
  store.fetch(cfg.hookNetTimeoutMs, { hasRemote });
  store.reconcile();
  const { freed, granted } = require('./coordination-safety').maintenanceAllowed(store, hasRemote)
    ? runGc(root, cfg, store) : { freed: [], granted: [] };
  for (const f of freed) process.stdout.write(`  freed  ${f}\n`);
  for (const g of granted) process.stdout.write(`  yours  ${g}  (claimed for you from the queue)\n`);
  if (!freed.length && !granted.length) process.stdout.write('  nothing to free.\n');
}

function cmdSync() {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const store = withStore(cfg, root);

  // Interactive sync: allow unbounded network (the user is waiting on purpose).
  // The remote is local configuration, not network state. Read it once for this pass
  // instead of spawning `git remote get-url` independently in fetch and push.
  const hasRemote = store.hasRemote();
  const fetched = store.fetch(0, { hasRemote });
  store.reconcile();
  const cleanupAllowed = require('./coordination-safety').maintenanceAllowed(store, hasRemote);
  const { freed, granted } = cleanupAllowed ? runGc(root, cfg, store) : { freed: [], granted: [] };

  // Recheck deferred queue: are the files we were waiting on now free?
  if (cleanupAllowed) refreshDeferred(root, cfg, store);

  // Say we were here, rate-limited, riding the push below rather than starting its own.
  const beat = presence.touch(store, cfg, undefined, { verified: fetched });
  if (beat) store.write([beat], `connector: presence ${cfg.owner}`);

  const pushed = store.push(0, { hasRemote });
  process.stdout.write(
    [
      `sync: fetch ${fetched ? 'ok' : 'skipped/offline'}, ` +
        `push ${pushed.ok ? 'ok' : 'skipped (' + pushed.reason + ')'}`,
      freed.length ? `freed: ${freed.join(', ')}` : 'freed: none',
      granted.length ? `now yours: ${granted.join(', ')}` : null,
    ].filter(Boolean).join('\n') + '\n'
  );
}

function refreshDeferred(root, cfg, store) {
  const pend = deferred.pending(root);
  const incoming = delivery.pendingByPath(root, cfg, store, pend.map(rec => rec.path));
  const nowFree = [];
  const nowBusy = [];
  for (const d of pend) {
    const { state } = incoming.has(d.path) ? { state: 'busy' } : locks.classify(store, cfg, d.path);
    const free = state === 'free' || state === 'stale' || state === 'self';
    if (free && d.status !== 'ready') nowFree.push(d.path);
    else if (!free && d.status === 'ready') nowBusy.push(d.path); // re-locked -> demote
  }
  if (nowFree.length) deferred.markResolved(root, nowFree);
  if (nowBusy.length) deferred.markWaiting(root, nowBusy);
  return nowFree;
}

function cmdTodo(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const { opts, positionals } = parseArgs(argv, []);
  if (opts.retry) {
    if (!positionals.length) fail('todo --retry: provide skipped file paths for a new user task.');
    const skipped = new Set(deferred.load(root).items.filter(item => item.status === 'skipped').map(item => item.path));
    const paths = positionals.map(p => util.toRepoRel(root, p));
    if (paths.some(p => !p || util.isOutsideRepo(p))) fail('todo --retry: invalid repository path.');
    // Only clear expired local task state. This never releases a claim, changes
    // policy, or grants permission: the next edit still runs the normal guard.
    deferred.remove(root, paths.filter(p => skipped.has(p)));
  }
  const store = withStore(cfg, root);
  if (opts.recheck) {
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    refreshDeferred(root, cfg, store);
  }
  const pend = deferred.pending(root);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ deferred: pend }, null, 2) + '\n');
    return;
  }
  if (!pend.length) {
    process.stdout.write('Deferred queue is empty.\n');
    return;
  }
  const ready = pend.filter((d) => d.status === 'ready');
  const waiting = pend.filter((d) => d.status !== 'ready');
  process.stdout.write(`Ready to resume (${ready.length}):\n`);
  for (const d of ready) process.stdout.write(`  ✓ ${d.path}${d.note ? '  - ' + d.note : ''}\n`);
  process.stdout.write(`\nStill waiting (${waiting.length}):\n`);
  for (const d of waiting) {
    process.stdout.write(`  … ${d.path}${d.waitingOn ? '  (on ' + d.waitingOn + ')' : ''}\n`);
  }
}

function cmdRules(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const store = withStore(cfg, root);
  const sub = argv[0];
  if (sub === 'append') {
    const text = argv.slice(1).join(' ');
    if (!text) fail('rules append: provide text to append.');
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    const current = store.read(RULES_STORE_PATH) || defaultRules();
    const updated = current.replace(/\s*$/, '') + '\n' + text + '\n';
    store.write([{ path: RULES_STORE_PATH, content: updated }], `connector: rules update by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
    process.stdout.write('Rules updated and queued for sync.\n');
    return;
  }
  if (sub === 'set') {
    // Full rewrite from a file: `rules set --file <path>`. Lets Claude edit/restructure.
    const { opts } = parseArgs(argv.slice(1), ['file']);
    if (!opts.file) fail('rules set: use --file <path> pointing at the new full rules.');
    let content;
    try {
      content = fs.readFileSync(opts.file, 'utf8');
    } catch (e) {
      fail(`rules set: cannot read ${opts.file}: ${e.message}`);
    }
    if (!content.endsWith('\n')) content += '\n';
    store.fetch(cfg.hookNetTimeoutMs);
    store.reconcile();
    store.write([{ path: RULES_STORE_PATH, content }], `connector: rules rewrite by ${cfg.owner}`);
    store.push(cfg.hookNetTimeoutMs);
    process.stdout.write('Rules replaced and queued for sync.\n');
    return;
  }
  // default: show
  store.fetch(cfg.hookNetTimeoutMs);
  store.reconcile();
  const current = store.read(RULES_STORE_PATH);
  process.stdout.write((current || '(no rules yet - run `rules append` or edit them)') + '\n');
}

function cmdConfig(argv) {
  const root = getRoot();
  requireInit(root);
  const cfg = loadConfig(root);
  const sub = argv[0];
  if (sub === 'set') {
    const key = argv[1];
    let value = argv[2];
    if (!key || value === undefined) fail('config set <key> <value>');
    if (value === 'true') value = true;
    else if (value === 'false') value = false;
    else if (/^\d+$/.test(value)) value = parseInt(value, 10);
    if (!require('./config').coordinationSettingAllowed(key, value)) fail('Online coordination is automatic. Use Offline mode in the profile to pause it.');
    cfg[key] = value;
    saveConfig(root, cfg);
    process.stdout.write(`set ${key} = ${JSON.stringify(value)}\n`);
    return;
  }
  const key = argv[1];
  if (key) {
    process.stdout.write(JSON.stringify(cfg[key]) + '\n');
  } else {
    process.stdout.write(JSON.stringify(publicConfig(cfg), null, 2) + '\n');
  }
}

function requireInit(root) {
  if (!isInitialized(root)) {
    fail('git-connector is not initialised in this repo. Run `init` first.');
  }
}

// --------------------------------------------------------------------------
// Dispatch
// --------------------------------------------------------------------------

function main() {
  const [, , command, ...rest] = process.argv;
  try {
    switch (command) {
      case 'init': return cmdInit(rest);
      case 'whoami': return cmdWhoami();
      case 'claim': return cmdClaim(rest);
      case 'release': return cmdRelease(rest);
      case 'check': return cmdCheck(rest);
      case 'status': return cmdStatus(rest);
      case 'sync': return cmdSync();
      case 'gc': return cmdGc();
      case 'todo': return cmdTodo(rest);
      case 'queue': return cmdQueue(rest);
      case 'unqueue': return cmdUnqueue(rest);
      case 'handoff': return cmdHandoff(rest);
      case 'rules': return cmdRules(rest);
      case 'config': return cmdConfig(rest);
      case undefined:
      case 'help':
      case '--help':
        process.stdout.write(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, '') + '\n');
        return;
      default:
        fail(`Unknown command: ${command}. Run \`help\`.`);
    }
  } catch (err) {
    fail(`git-connector error: ${err && err.message ? err.message : err}`);
  }
}

// Export internals so hooks can reuse them without shelling out.
module.exports = {
  loadConfig,
  isInitialized,
  initRepo,
  GitStore,
  locks,
  queue,
  deferred,
  util,
  runGc,
  runQueue,
  refreshDeferred,
  recommend,
  RULES_STORE_PATH,
  defaultRules,
  withStore,
};

if (require.main === module) main();
