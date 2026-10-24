'use strict';
const { localReadFailure } = require('./coordination-read-error');

function coordinationFailureResult(error) {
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
      const verified = result?.registryVerified ?? result?.registryFetched;
      if (result?.synchronized === false && result?.hasRemote && !verified &&
          (p?.ok !== false || !['rejected', 'exhausted-retries', 'access-denied'].includes(p.reason))) {
        if (failures.get(repo) === 'unverified') return null;
        failures.delete(repo); failures.set(repo, 'unverified');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, syncUnverified: true, detail: '' };
      }
      if (result?.syncIssue === 'publish-failed' && p?.ok === false && !['rejected', 'exhausted-retries'].includes(p.reason)) {
        if (failures.get(repo) === 'publish') return null;
        failures.delete(repo); failures.set(repo, 'publish');
        while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
        return { repo, syncPublishFailed: true, detail: '' };
      }
      if ((result?.synchronized === true) || (p && p.ok === true && !p.skipped && result?.synchronized !== false)) { failures.delete(repo); return null; }
      if (!p || p.ok !== false || !['rejected', 'exhausted-retries'].includes(p.reason)) return null;
      const detail = String(p.detail || '').slice(0, 400);
      const authRequired = /cannot prompt|terminal prompts? (?:have been |are )?disabled|could not read username|authentication failed|http basic.*access denied/i.test(detail);
      const protectedBranch = !authRequired && /protected branch|pre-receive hook declined/i.test(detail);
      const kind = authRequired ? 'auth' : protectedBranch ? 'protected' : 'rejected';
      if (failures.get(repo) === kind) return null;
      failures.delete(repo);
      failures.set(repo, kind);
      while (failures.size > maxRepos) failures.delete(failures.keys().next().value);
      return { repo, authRequired, protectedBranch, detail };
    },
    get size() { return failures.size; },
  };
}

module.exports = { createCoordinationPushTracker, coordinationFailureResult };
