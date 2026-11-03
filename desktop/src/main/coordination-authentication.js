'use strict';

const crypto = require('crypto');

function target(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'gitlab.com' || url.port || url.username || url.password ||
        url.search || url.hash || !/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(url.pathname) ||
        url.pathname.split('/').some(part => part === '.' || part === '..')) return null;
    return url.href;
  } catch { return null; }
}

// Only an already-confirmed app OAuth session is eligible. Git's own saved
// credentials remain independent: never overwrite another client's login or give
// our account token to a repository-supplied credential helper.
function createProvider({ remote, oauthSession, token, withAccount, isOffline, now = Date.now }) {
  const proofs = new Map(), jobs = new Map();
  return async repo => {
    try {
      if (isOffline() || !oauthSession()) return null;
      const url = target(await remote(repo));
      if (!url || isOffline() || !oauthSession()) return null;
      const secret = await token();
      if (typeof secret !== 'string' || secret.length < 8 || secret.length > 2048 || /[^\x21-\x7e]/.test(secret)) return null;
      const fingerprint = crypto.createHash('sha256').update(secret).digest('hex');
      const key = repo + '\0' + url + '\0' + fingerprint;
      const proof = proofs.get(key);
      if (!proof || now() >= proof) {
        if (!jobs.has(key)) {
          const job = withAccount(repo, async account => account.provider === 'gitlab' && account.token === secret &&
            Number.isSafeInteger(account.user?.id) && account.user.id > 0 &&
            account.project?.label === new URL(url).pathname.slice(1).replace(/\.git$/, ''));
          jobs.set(key, Promise.resolve(job).finally(() => jobs.delete(key)));
        }
        if (!await jobs.get(key)) return null;
        proofs.set(key, now() + 60000);
        while (proofs.size > 48) proofs.delete(proofs.keys().next().value);
      }
      if (isOffline() || !oauthSession() || target(await remote(repo)) !== url || await token() !== secret ||
          isOffline() || !oauthSession()) return null;
      return { url, token: secret };
    } catch {
      // An API outage must not break a working SSH/GCM login. A failed existing
      // Git session still reports its actual error and keeps saved claims intact.
      return null;
    }
  };
}

module.exports = { createProvider, target };
