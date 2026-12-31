#!/usr/bin/env node
'use strict';

/**
 * PostToolUse hook (matches Claude edit tools and Codex apply_patch).
 * After an edit lands, record our claim so others coordinate:
 *   - "lite" files: store the line ranges we changed (git hunks vs base). Others only
 *     block if THEIR edit overlaps these lines. Cleared when the file returns to base.
 *   - "file" files: whole-file claim (create / refresh / take over a stale lock).
 * Publish immediately, with bounded automatic recovery. An unconfirmed publication
 * retains its local claim/journal for Stop and the desktop recovery loop.
 */

const H = require('./hook-common');
const patchJournal = require('./apply-patch-journal');
const POST_BUDGET_MS = 20000;
const POST_GIT_DEADLINE_MS = 25000;
const REASONS = {
  timeout: 'the server did not answer in time',
  'local-timeout': 'a local Git step ran out of time (busy disk)',
  'hook-budget': 'the edit hook ran out of its time budget',
  failed: 'Git could not reach the server',
  'exhausted-retries': 'the registry kept changing during publication',
  verification: 'the published registry did not contain this claim',
  pending: 'publication did not finish',
};
/** One short, value-free line: why publication was not confirmed. */
function reasonText(reason, detail) {
  const exit = /exit(?:ed)? (?:code |with )?(\d+)/i.exec(String(detail || ''));
  return (REASONS[reason] || String(reason || 'unknown')) + (exit ? ` (git exit ${exit[1]})` : '');
}
function unconfirmed(reason = 'pending', detail = '') {
  const action = reason === 'claim-conflict'
    ? 'A competing claim was confirmed. Defer further edits to the affected files; do not bypass coordination.'
    : reason === 'rejected'
      ? 'The server refused publication. Check repository write access or sign-in if this persists.'
      : 'Automatic retries continue at the end of the turn and while GitConnector is open. ' +
        'Do not ask the user to click Synchronize locks for a single timeout; report a persistent failure.';
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse',
    additionalContext: 'GitConnector saved the edit locally but could not confirm publication of its claims after automatic recovery. ' +
      'Reason: ' + reasonText(reason, detail) + '. ' +
      (reason === 'claim-conflict' ? '' : 'This is not a foreign-lock denial and does not undo the edit. ') +
      'Do not assume protection on other machines yet. ' + action } }));
}

/** The remote registry already holds exactly our local tip: the timed-out push landed. */
function landedAfterTimeout(store, timeoutMs) {
  try {
    const tip = store.localTip();
    if (!tip) return null;
    const probe = store._runRemoteProbe([store.remotePushRef], timeoutMs);
    const remote = probe && probe.ok ? (/^([0-9a-f]{40,64})\s/.exec(probe.stdout || '') || [])[1] : null;
    if (remote !== tip) return null;
    const previous = store.remoteTip();
    H.util.runGit(['update-ref', store.remoteRef, tip, previous || ''], { cwd: store.root });
    if (typeof store._invalidate === 'function') store._invalidate();
    return { ok: true, publishedTip: tip, confirmedAfterTimeout: true };
  } catch { return null; }
}

/** One shared deadline for push, lease recovery and a transient retry, never per file. */
function publishClaims({ cfg, store }, applied, { now = () => performance.now(), deadline = now() + POST_BUDGET_MS,
  isOffline = () => require('./coordination-mode').isOffline() } = {}) {
  if (isOffline()) return { ok: false, reason: 'offline' };
  const remaining = () => Math.floor(deadline - now());
  if (!Number.isFinite(deadline) || remaining() < 750) return { ok: false, reason: 'hook-budget' };
  if (!store.hasRemote()) return { ok: true, localOnly: true };
  const claimGuards = applied.filter(p => /^locks\/[^/]+\.json$/.test(p)).flatMap(p => {
    try { const rec = JSON.parse(store.read(p)); return rec.status === 'active' && rec.owner === cfg.owner ? [{ path: p, owner: cfg.owner }] : []; }
    catch { return []; }
  });
  let pushed = { ok: false, reason: 'hook-budget' };
  for (let attempt = 0; attempt < 2; attempt++) {
    if (isOffline()) return { ok: false, reason: 'offline' };
    const available = remaining();
    if (available < 750) break;
    // A push is two HTTPS round trips plus a credential-helper call; measured at 3-7s on
    // healthy connections, so a 6s cap killed pushes the server had already accepted and
    // reported them unconfirmed. Allow 12s; the shared deadline still bounds the hook.
    const timeout = Math.min(12000, available);
    try {
      // A Git network call has its own timeout. Lease recovery also needs local
      // verification/reconciliation, within the remaining shared hook budget.
      pushed = H.util.withGitDeadline(available, () => store.push(timeout, 2, { claimGuards, hasRemote: true }));
    } catch (error) {
      if (error.code === 'GIT_DEADLINE_EXPIRED') return { ok: false, reason: 'hook-budget' };
      if (error.code !== 'GIT_PROCESS_TIMEOUT') {
        return { ok: false, reason: 'verification' };
      }
      // Readback may time out after an upload. Retry its guarded proof, never the edit.
      pushed = { ok: false, reason: ['push', 'fetch', 'ls-remote'].includes(error.command) ? 'timeout' : 'local-timeout' };
    }
    if (pushed.ok) return pushed;
    // A push cut off by its timeout may still have landed. One cheap read of the remote
    // ref answers that before anything is retried or reported as unconfirmed.
    if (pushed.reason === 'timeout' && remaining() >= 3000 && !isOffline()) {
      const landed = landedAfterTimeout(store, Math.min(8000, remaining() - 500));
      if (landed) return landed;
    }
    if (require('./auth-status').needsSignIn(pushed.detail) || pushed.reason === 'timeout') {
      const available = remaining();
      if (available >= 750 && !isOffline()) {
        const recovered = require('./desktop-coordination').publish({ cfg, store }, available, claimGuards);
        if (recovered.ok || recovered.reason === 'claim-conflict') return recovered;
      }
    }
    // Store.push already handles lease races. Credentials, policy and competing
    // ownership must never be retried as if they were a slow connection.
    const transient = ['timeout', 'local-timeout'].includes(pushed.reason) ||
      (['rejected', 'exhausted-retries', 'failed'].includes(pushed.reason) &&
        !require('./auth-status').needsSignIn(pushed.detail) &&
        !/access denied|forbidden|not allowed|protected branch|pre-receive hook declined/i.test(pushed.detail || '') &&
        /connection (?:reset|closed)|remote end hung up|TLS connection was non-properly terminated|timed? out|timeout/i.test(pushed.detail || ''));
    if (!transient) break;
  }
  return pushed;
}

function sendGuidance(root, cfg, input) {
  if (cfg.aiHints !== true || H.applyPatchFailed(input) || input.tool_response?.isError ||
      input.tool_response?.success === false || input.tool_response?.error) return;
  const additionalContext = require('./ai-hints').guidance(root,cfg,input);
  if (additionalContext) process.stdout.write(JSON.stringify({
    hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext}
  }));
}

// A chat started above the checkout has no registry context. Only infer local
// hint consent for one existing file inside a direct child checkout. Never
// retarget a lock decision, publish, or execute anything from that directory.
function childProjectHint(input) {
  if (require('./coordination-mode').isOffline() || !input.cwd || !input.session_id) return;
  const path = require('path'), fs = require('fs');
  const parsed = H.targetPaths(input);
  if (!parsed.ok || parsed.environmentId || parsed.targets.length !== 1) return;
  const cwd = fs.realpathSync(input.cwd);
  const target = path.resolve(cwd,parsed.targets[0].path);
  const relative = path.relative(cwd,target);
  if (path.isAbsolute(relative) || relative.startsWith('..'+path.sep)) return;
  const root = path.join(cwd,relative.split(path.sep)[0]);
  if (!fs.lstatSync(root).isDirectory() || !fs.existsSync(path.join(root,'.git')) ||
      !fs.lstatSync(target).isFile() || !H.targetRepoRels(root,input,H.isApplyPatch(input) ? parsed.targets[0].path : target).ok) return;
  const config = require('./config');
  if (config.isInitialized(root)) sendGuidance(root,config.loadLocalConfig(root),input);
}

function main() {
  const started = performance.now();
  const input = H.readInput();
  // PreToolUse already verified and seeded the registry. Repeating initialization
  // here spent much of the observation hook's budget on unrelated Git processes.
  // Like edit preflight, publication needs identity/shared integration settings,
  // not the UI-only remote-move announcement. Keep that extra Git read outside
  // the observation hook's shared recovery budget.
  const ctx = H.activeContext(input, { ensure: false, preflight: true });
  if (!ctx) {
    try { childProjectHint(input); } catch { /* No verified local project. */ }
    return;
  }
  const { root, cfg, store } = ctx;

  const parsed = H.targetPaths(input);
  if (!parsed.ok) process.exit(0); // PreToolUse rejects malformed apply_patch payloads
  if (H.isApplyPatch(input) && parsed.environmentId) process.exit(0); // PreToolUse cannot verify this environment
  const handled = new Map();
  for (const target of parsed.targets) {
    const resolved = H.targetRepoRels(root, input, target.path);
    if (!resolved.ok) continue; // PreToolUse rejects unsafe paths before they run
    for (const rel of resolved.rels) {
      if (handled.has(rel)) continue;
      if (rel.startsWith('.claude-connector/')) continue;
      if (H.locks.isSelfOwned(rel) || H.locks.matchesIgnore(rel, cfg.lockIgnore)) continue;
      handled.set(rel, target);
    }
  }
  let rels = [...handled.keys()];
  const journalEntry = H.isApplyPatch(input) ? patchJournal.load(root, input) : null;
  // Older/untrusted installations may run Post without our corresponding Pre journal. In
  // that case an explicit failure gives us no safe pre-image comparison, so retain the old
  // no-claim behavior. With a journal, partial writes are measurable and must be recovered.
  if (H.applyPatchFailed(input) && !journalEntry) process.exit(0);
  if (journalEntry) {
    const handledSet = new Set(rels);
    rels = patchJournal.changed(root, journalEntry).filter((rel) => handledSet.has(rel));
  }
  const result = commitTargets(root, cfg, store, rels);
  let publicationConfirmed = true;
  // Publish immediately after a real edit, not only when a long AI turn stops.
  // A failure keeps the local record for the desktop's bounded recovery loop.
  if (result.applied?.length) {
    const pushed = publishClaims(ctx, result.applied, { deadline: started + POST_BUDGET_MS });
    publicationConfirmed = pushed.ok === true;
    if (!pushed.ok && pushed.reason !== 'offline') unconfirmed(pushed.reason, pushed.detail);
  }
  if (journalEntry && publicationConfirmed && !result.error && !result.skipped.length) patchJournal.remove(root, input);
  if (cfg.aiHints === true && rels.length && publicationConfirmed && !result.error) {
    try {
      sendGuidance(root,cfg,input);
      return;
    } catch { /* Optional hints must never change the coordination result. */ }
  }
  process.exit(0);
}

/** Build and publish one coherent PostToolUse target set. */
function commitTargets(root, cfg, store, rels) {
  for (let attempt = 0; attempt < 2; attempt++) {
    // Guard only the deterministic records that informed this target decision. GitStore checks
    // these OIDs again on every ref-CAS retry, so unrelated desktop writes can coexist while a
    // new owner/queue state on one of OUR targets restarts the complete classification.
    const decisionOids = captureTargetOids(store, cfg, rels);
    // Unity asset/.meta ownership includes legacy records whose exact paths cannot all be
    // predicted. For those targets, guard the complete registry snapshot as well.
    const decisionTip = rels.some((rel) => H.locks.relatedCoordinationPaths(rel).length)
      ? store.captureSnapshotTip()
      : null;
    const { pending, unresolved } = buildPending(root, cfg, store, rels);
    if (!pending.size) {
      if (sameTargetOids(decisionOids, captureTargetOids(store, cfg, rels)) &&
          (!decisionTip || store.localTip() === decisionTip)) {
        return { applied: [], skipped: unresolved.slice(), unresolved };
      }
      continue;
    }
    try {
      const result = writeBatch(store, pending, cfg, decisionOids, decisionTip);
      if (!result.skipped.length || result.applied.length) {
        return unresolved.length
          ? { ...result, skipped: [...result.skipped, ...unresolved], unresolved }
          : result;
      }
    } catch {
      return { applied: [], skipped: [...pending.keys()], error: true };
    }
  }
  return { applied: [], skipped: rels.slice(), aborted: 'target-state-changed' };
}

function buildPending(root, cfg, store, rels) {
  const pending = new Map();
  const unresolved = [];
  const eligible = H.locks.eligibleAutomaticPaths(root, rels);
  if (!eligible.ok) return { pending, unresolved: rels.slice() };
  rels = rels.filter(rel => eligible.paths.has(rel));
  const incoming = require('./delivery').pendingByPath(root, cfg, store, rels);
  // The batch precomputation turns the file-mode path from several git processes per target
  // into a handful for the complete apply_patch call. It also gives us an observable post-
  // condition: a free/stale path is auto-claimed only when it actually diverges from the
  // shared branch. Codex versions that provide no reliable success bit can therefore not
  // phantom-claim a clean target after a failed patch.
  const pre = H.locks.gcPrecomp(root, cfg, rels);
  for (const rel of rels) {
    if (incoming.has(rel)) { unresolved.push(rel); continue; }
    // Never create split ownership across a Unity asset/.meta pair. PreToolUse already
    // refused this under defer; overwrite/ask may have proceeded, but the foreign claim
    // remains authoritative until an explicit takeover/release.
    const paired = H.locks.relatedCoordinationPaths(rel).some((related) =>
      H.locks.foreignClaimOnPath(store, cfg, related, root));
    if (paired) {
      unresolved.push(rel);
      continue;
    }
    const changes = H.locks.lockModeFor(rel, cfg) === 'lite'
      ? liteUpdate(root, cfg, store, rel, pre)
      : fileUpdate(root, cfg, store, rel, pre);
    if (changes === null) {
      unresolved.push(rel);
      continue;
    }
    for (const change of changes) pending.set(change.path, change);
  }
  return { pending, unresolved };
}

function captureTargetOids(store, cfg, rels) {
  const paths = new Set();
  for (const rel of rels) {
    paths.add(H.locks.lockStorePath(rel));
    paths.add(H.queue.queueStorePath(rel, cfg.owner));
    paths.add(H.locks.regionStorePath(rel, cfg.owner));
  }
  return [...paths].sort().map((p) => ({ path: p, oid: store.readVersioned(p).oid }));
}

function sameTargetOids(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Recover partial failed patches for which Codex emitted no PostToolUse event. */
function recoverJournals(root, cfg, store, { sessionId = null, minAgeMs = 0 } = {}) {
  const now = Date.now();
  for (const { file, entry } of patchJournal.list(root)) {
    // Stops are session-scoped: a second Codex session must not consume a journal while
    // the first session's patch is still running. SessionStart has no predecessor identity,
    // so it recovers only entries old enough that they cannot plausibly be in flight.
    if (sessionId && entry.sessionId !== sessionId) continue;
    if (!sessionId && now - Date.parse(entry.createdAt || 0) < minAgeMs) continue;
    const rels = patchJournal.changed(root, entry);
    const result = commitTargets(root, cfg, store, rels);
    if (!result.error && !result.skipped.length) patchJournal.removeFile(file);
}
}

function liteUpdate(root, cfg, store, rel, pre) {
  const hunks = H.locks.fileHunks(root, cfg, rel);
  const existing = H.locks.ownRegionRecord(store, rel, cfg.owner);
  const spath = H.locks.regionStorePath(rel, cfg.owner);
  if (hunks === null) return null; // diff error: preserve any existing claim, publish the rest
  if (!hunks.length) {
    // back to base -> retire our region claim (tombstone survives union merge)
    if (existing && existing.status === 'active') {
      const changes = changesFor(cfg, store, spath, H.locks.tombstoneRecord(existing));
      const published = require('./delivery').publication(root, cfg, existing, pre);
      if (published) changes.push({ path: require('./delivery').storePath(rel, cfg.owner), content: JSON.stringify(published, null, 2) + '\n' });
      return changes;
    }
    return [];
  }
  if (existing && existing.status === 'active' && JSON.stringify(existing.regions) === JSON.stringify(hunks) &&
      existing.workingHash === pre.working.get(rel)) {
    return []; // unchanged
  }
  const rec = H.locks.makeRegionRecord(root, cfg, rel, hunks, {
    createdAt: existing ? existing.createdAt : undefined,
  });
  return changesFor(cfg, store, spath, rec);
}

function fileUpdate(root, cfg, store, rel, pre) {
  const { state, lock } = H.locks.classify(store, cfg, rel, root);
  if (state === 'self') {
    return refresh(root, cfg, store, rel, lock, pre);
  } else if (state === 'busy') {
    return null; // respect it, but keep the pre-image journal until that path can be claimed
  } else if (cfg.autoClaimOnEdit && H.locks.divergesFromShared(root, cfg, rel, pre)) {
    const displaced = state === 'stale' && lock ? { owner: lock.owner, branch: lock.branch } : null;
    return write(root, cfg, store, rel, null, state === 'stale' ? 'takeover' : 'auto-edit', displaced, pre);
  }
  return [];
}

function refresh(root, cfg, store, rel, lock, pre) {
  const wh = pre && pre.working.has(rel) ? pre.working.get(rel) : H.util.workingBlobHash(root, rel);
  const diverged = !lock.everDiverged && H.locks.divergesFromShared(root, cfg, rel, pre);
  if (wh === lock.workingHash && !diverged) return [];
  lock.workingHash = wh;
  if (wh) lock.divergedBlob = wh;
  if (diverged) {
    lock.everDiverged = true;
    const br = H.util.currentBranch(root);
    if (br && br !== 'DETACHED') lock.workBranch = br;
    if (wh) lock.divergedBlob = wh;
  }
  lock.updatedAt = H.util.nowIso();
  return changesFor(cfg, store, H.locks.lockStorePath(rel), lock);
}

function write(root, cfg, store, rel, existing, origin, displaced, pre) {
  const rec = H.locks.makeClaimRecord(root, cfg, rel, {
    origin,
    createdAt: existing ? existing.createdAt : undefined,
    note: existing ? existing.note : '',
    everDiverged: existing ? existing.everDiverged : false,
  }, pre);
  if (displaced) rec.displaced = displaced;
  return changesFor(cfg, store, H.locks.lockStorePath(rel), rec);
}

function changesFor(cfg, store, spath, rec) {
  const changes = [{ path: spath, content: JSON.stringify(rec, null, 2) + '\n' }];
  // We are editing the file, so we are no longer waiting for it - retire our queue entry
  // in the SAME batch as every claim made by this tool call.
  if (rec.status === 'active') {
    try {
      changes.push(...H.queue.dequeue(cfg, store, rec.path));
    } catch { /* queue is best effort */ }
  }
  return changes;
}

function writeBatch(store, pending, cfg, decisionOids, decisionTip = null) {
  const guarded = [...pending.values()].map((change) => ({
    ...change,
    expectedOids: decisionOids,
    ...(decisionTip ? { expectedTip: decisionTip } : {}),
  }));
  return store.write(guarded, `connector: auto-claim ${pending.size} change(s) by ${cfg.owner}`, { details: true });
}

if (require.main === module) {
  try {
    H.util.withGitDeadline(POST_GIT_DEADLINE_MS, () => main());
  } catch {
    unconfirmed();
    process.exit(0);
  }
}

module.exports = { main, reasonText, landedAfterTimeout, writeBatch, commitTargets, captureTargetOids, recoverJournals, publishClaims, POST_BUDGET_MS, POST_GIT_DEADLINE_MS };
