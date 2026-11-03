'use strict';

/**
 * Last proven access state for each open repository.
 *
 * Kept in the Electron main process: the coordination engine runs in workers, while both
 * the background poller and repo:overview live here. An unknown/network failure never
 * overwrites a previous verdict. Missing/expired credentials are separate from an
 * explicit repository denial; only a successful remote operation proves access.
 */
const states = new Map();
const lastProbeAt = new Map();
const PROBE_EVERY_MS = 2 * 60 * 1000;

/** The engine owns the host-error vocabulary; reuse it so Sync and ordinary Fetch agree. */
function isDeniedDetail(detail) {
  try {
    return require('./engine').gitstore.fetchAccessDenied(String(detail || ''));
  } catch {
    return false;
  }
}

function isAuthenticationRequiredDetail(detail) {
  try {
    return require('./engine').auth.needsSignIn(String(detail || ''));
  } catch {
    return false;
  }
}

function note(repo, result) {
  if (!repo || !result || !result.access) return get(repo);
  const access = typeof result.access === 'string' ? { state: result.access } : result.access;
  if (!['granted', 'denied', 'auth-required'].includes(access.state)) return get(repo);
  const next = {
    state: access.state,
    checkedAt: access.checkedAt || new Date().toISOString(),
    detail: access.state !== 'granted' ? String(access.detail || '').slice(0, 500) : '',
  };
  states.set(repo, next);
  return next;
}

function grant(repo) {
  if (!repo) return get(repo);
  return note(repo, { access: { state: 'granted' } });
}

/** Record a raw git result without treating timeout/DNS/offline as revoked access. */
function noteGit(repo, result) {
  if (!result) return get(repo);
  if (result.ok) return grant(repo);
  const detail = String(result.stderr || result.detail || result.error || '');
  if (isAuthenticationRequiredDetail(detail)) return note(repo, { access: { state: 'auth-required', detail } });
  if (!isDeniedDetail(detail)) return get(repo);
  return note(repo, { access: { state: 'denied', detail } });
}

function clear(repo) {
  if (repo) {
    states.delete(repo);
    lastProbeAt.delete(repo);
  }
}

/** Uninitialized repositories have no Sync fetch, but must not hit ls-remote every poll. */
function shouldProbe(repo, now = Date.now(), everyMs = PROBE_EVERY_MS) {
  if (!repo) return false;
  const last = lastProbeAt.get(repo) || 0;
  if (last && now - last < everyMs) return false;
  lastProbeAt.set(repo, now);
  return true;
}

function get(repo) {
  return states.get(repo) || { state: 'unknown', checkedAt: null, detail: '' };
}

module.exports = {
  note, noteGit, grant, clear, get, isDeniedDetail, isAuthenticationRequiredDetail,
  shouldProbe, PROBE_EVERY_MS,
};
