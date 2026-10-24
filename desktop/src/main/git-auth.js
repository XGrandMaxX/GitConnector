'use strict';

const { needsSignIn } = require('./engine').auth;

function gitLabUrl(value) {
  try {
    const u = new URL(String(value || ''));
    if (u.protocol !== 'https:' || u.hostname !== 'gitlab.com' || u.port || u.username || u.password || u.search || u.hash ||
        !/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(u.pathname) || u.pathname.split('/').some(x => x === '..' || x === '.')) return null;
    return u;
  } catch { return null; }
}

// Interactive only after the explicit sign-in button. Credentials remain between
// Git and its configured credential helper, never in IPC, settings or app logs.
function createAuthentication({ runGit, config, sync, isOffline, onVerified = () => {} }) {
  let active = null;
  const failure = errorCode => ({ ok: false, errorCode });
  async function target(repo, signal) {
    const cfg = await config(repo);
    const remote = cfg?.remote || 'origin';
    if (!/^[\w][\w./-]{0,255}$/.test(remote)) return null;
    const r = await runGit(repo, ['remote', 'get-url', remote], { readOnly: true, interactive: true, timeoutMs: 5000, maxBuffer: 8192, signal });
    const url = r.ok && gitLabUrl(r.stdout);
    return url ? { remote, url: url.href } : null;
  }
  async function authenticate(repo, controller) {
    const signal = controller.signal;
    const stopped = () => signal.aborted || isOffline();
    const stopResult = () => failure(isOffline() ? 'AUTH_OFFLINE' : 'AUTH_CANCELLED');
    try {
      if (stopped()) return stopResult();
      const before = await target(repo, signal);
      if (stopped()) return stopResult();
      if (!before) return failure('AUTH_UNSUPPORTED');
      const helpers = await runGit(repo, ['config', '--get-urlmatch', 'credential.helper', before.url], {
        readOnly: true, interactive: true, timeoutMs: 5000, maxBuffer: 8192, signal,
      });
      if (stopped()) return stopResult();
      if (!helpers.ok || !String(helpers.stdout || '').trim()) return failure('AUTH_HELPER_UNAVAILABLE');
      const options = { readOnly: true, interactive: true, timeoutMs: 180000, maxBuffer: 65536, signal,
        env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'true', GCM_GUI_PROMPT: 'true', GCM_GITLAB_AUTHMODES: 'browser',
          GCM_TRACE: '0', GCM_TRACE_SECRETS: '0', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GIT_CURL_VERBOSE: '0' } };
      const credential = await runGit(repo, ['-c', 'credential.interactive=true', '-c', 'credential.guiPrompt=true',
        '-c', 'credential.gitLabAuthModes=browser', 'credential', 'fill'], { ...options, input: 'url=' + before.url + '\n\n' });
      if (stopped()) return stopResult();
      if (!credential.ok) {
        const missingHelper = /not a git command|cannot (?:spawn|run)[^\r\n]*credential|credential[^\r\n]*(?:not found|no such file|not recognized)/i.test(String(credential.stderr || ''));
        return failure(credential.timedOut ? 'AUTH_TIMEOUT' : missingHelper ? 'AUTH_HELPER_UNAVAILABLE' : 'AUTH_NOT_COMPLETED');
      }
      const fields = new Map();
      for (const line of String(credential.stdout || '').split(/\r?\n/)) {
        const at = line.indexOf('=');
        if (at < 0) continue;
        const key = line.slice(0, at), value = line.slice(at + 1);
        if (!['username', 'password'].includes(key)) continue;
        if (fields.has(key) || !value || value.length > 8192 || /[\x00-\x1f\x7f]/.test(value)) return failure('AUTH_NOT_COMPLETED');
        fields.set(key, value);
      }
      if (!fields.has('username') || !fields.has('password')) return failure('AUTH_NOT_COMPLETED');
      const current = await target(repo, signal);
      if (stopped()) return stopResult();
      if (!current || current.url !== before.url || current.remote !== before.remote) return failure('AUTH_CHANGED');
      const url = new URL(before.url);
      // Ignore any helper-supplied URL/host. Approval is bound to the saved remote.
      const approved = await runGit(repo, ['credential', 'approve'], { ...options, interactive: false, timeoutMs: 10000,
        env: { ...options.env, GCM_INTERACTIVE: 'never' }, input: 'protocol=https\nhost=gitlab.com\npath=' + url.pathname.slice(1) +
          '\nusername=' + fields.get('username') + '\npassword=' + fields.get('password') + '\n\n' });
      fields.clear(); credential.stdout = '';
      if (stopped()) return stopResult();
      if (!approved.ok) return failure('AUTH_NOT_COMPLETED');
      const result = await sync(repo);
      if (stopped()) return stopResult();
      const after = await target(repo, signal);
      if (stopped()) return stopResult();
      if (!after || after.url !== before.url || after.remote !== before.remote) return failure('AUTH_CHANGED');
      if (result?.synchronized !== true) {
        const detail = String(result?.access?.detail || result?.pushed?.detail || '');
        return failure(needsSignIn(detail) ? 'AUTH_NOT_COMPLETED' : 'AUTH_SYNC_UNVERIFIED');
      }
      onVerified(repo);
      return { ok: true, synchronized: true };
    } catch { return failure(stopped() ? (isOffline() ? 'AUTH_OFFLINE' : 'AUTH_CANCELLED') : 'AUTH_NOT_COMPLETED'); }
  }
  return {
    async describe(repo) {
      if (isOffline()) return { supported: false };
      try { const r = await target(repo); return { supported: !isOffline() && !!r }; }
      catch { return { supported: false }; }
    },
    start(repo) {
      if (isOffline()) return Promise.resolve(failure('AUTH_OFFLINE'));
      if (active) return active.repo === repo ? active.promise : Promise.resolve(failure('AUTH_BUSY'));
      const controller = new AbortController();
      const attempt = { repo, controller, promise: null };
      active = attempt;
      attempt.promise = authenticate(repo, controller).finally(() => { if (active === attempt) active = null; });
      return attempt.promise;
    },
    cancel(repo) { if (active && (!repo || active.repo === repo)) active.controller.abort(); return { ok: true }; },
  };
}

module.exports = { createAuthentication, gitLabUrl, needsSignIn };
