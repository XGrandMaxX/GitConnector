'use strict';
const { localReadFailure } = require('./coordination-read-error');
const { needsSignIn } = require('./git-auth');
const { summary } = require('../renderer/push-diagnostics');

function coordinationFailureResult(error) {
  // Stage/Pull deliberately cancel disposable local status reads. This is not a
  // failed registry fetch and must not reset freshness, warn, or back off networking.
  if (error?.code === 'GIT_MODEL_READ_TRANSIENT' && error.aborted === true) return null;
  return { hasRemote: true, synchronized: false, registryFetched: false,
    ...(localReadFailure(error) ? { syncIssue: 'local-read-timeout' } : {}) };
}

// A skipped poll says nothing about recovery. Reset only after an actual successful
// publication; otherwise auth failures were announced again on every other poll.
function createCoordinationPushTracker(maxRepos = 48) {
  const failures = new Map();
  return {
    note(repo, result) {
      if (result?.syncIssue === 'local-read-timeout') {
        if (failures.get(repo) === 'local-read-timeout') return null;
        failures.delete(repo); failures.set(repo, 'local-read-timeout');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, localReadTimeout: true, detail: '' };
      }
      const p = result && result.pushed;
      if ((result?.synchronized === true && p?.ok !== false) ||
          (p?.ok === true && !p.skipped && result?.synchronized !== false)) {
        return failures.delete(repo) ? {repo, recovered: true} : null;
      }
      // Fetch denials used to become generic "unverified" warnings before reaching
      // the push-only sign-in check. Never send raw server output with this notice.
      const authDetail = result?.access?.detail || p?.detail || '';
      if (needsSignIn(authDetail)) {
        if (failures.get(repo) === 'auth') return null;
        failures.delete(repo); failures.set(repo, 'auth');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, authRequired: true, detail: '' };
      }
      const verified = result?.registryVerified ?? result?.registryFetched;
      if (result?.synchronized === false && result?.hasRemote && !verified &&
          (p?.ok !== false || !['rejected', 'exhausted-retries', 'access-denied'].includes(p.reason))) {
        if (failures.get(repo) === 'unverified') return null;
        failures.delete(repo); failures.set(repo, 'unverified');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, syncUnverified: true, detail: '' };
      }
      if (result?.syncIssue === 'publish-failed' && p?.ok === false && (p.contended || !['rejected', 'exhausted-retries'].includes(p.reason))) {
        if (failures.get(repo) === 'publish') return null;
        failures.delete(repo); failures.set(repo, 'publish');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, syncPublishFailed: true, detail: summary(p.detail) };
      }
      if (!p || p.ok !== false || !['rejected', 'exhausted-retries', 'failed'].includes(p.reason)) return null;
      const detail = summary(p.detail);
      const protectedBranch = /protected branch|protected branches/i.test(detail);
      const refused = protectedBranch || /pre-receive hook declined|\[remote rejected\]|not allowed|\b403\b|access denied|permission denied/i.test(detail);
      const kind = refused ? protectedBranch ? 'protected' : 'rejected' : 'publish';
      if (failures.get(repo) === kind) return null;
      failures.delete(repo);
      failures.set(repo, kind);
      while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
      return { repo, protectedBranch, ...(!refused ? {syncPublishFailed: true} : {}), detail };
    },
    get size() { return failures.size; },
  };
}

module.exports = { createCoordinationPushTracker, coordinationFailureResult };
