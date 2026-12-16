'use strict';

// Native public-client OAuth: GitLab PKCE with a brief loopback callback and
// GitHub device flow. No embedded passwords, client secret, renderer-supplied
// external URL, or tokens returned to the UI.
const https = require('https');
const crypto = require('crypto');
const CLIENTS = require('./oauth-clients.json');
const { createLoopback } = require('./oauth-loopback');
const fail = code => { throw new Error('ACCOUNT_' + code); };
const PROVIDERS = {
  gitlab: { host: 'gitlab.com', device: '/oauth/authorize_device', token: '/oauth/token', verify: '/oauth/device', scope: 'api' },
  github: { host: 'github.com', device: '/login/device/code', token: '/login/oauth/access_token', verify: '/login/device',
    scope: 'read:user read:org repo' },
};
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{8,160}$/.test(value) && !/^(?:glpat-|github_pat_|gh[pousr]_)/i.test(value);
const validToken = value => typeof value === 'string' && /^[\x21-\x7e]{8,2048}$/.test(value);
function location(value) {
  const input = String(value || '').trim().replace(/^(?:https:\/\/|ssh:\/\/git@)(gitlab\.com|github\.com)\//, '$1/').replace(/^git@(gitlab\.com|github\.com):/, '$1/');
  if (input === String(value || '').trim()) fail('UNSUPPORTED');
  const match = /^(gitlab\.com|github\.com)\/([\w.-]+(?:\/[\w.-]+)+?)(?:\.git)?$/.exec(input);
  if (!match || match[2].split('/').some(x => x === '.' || x === '..') || match[1] === 'github.com' && match[2].split('/').length !== 2) fail('UNSUPPORTED');
  return { provider: match[1] === 'gitlab.com' ? 'gitlab' : 'github', path: match[2] };
}
function createRemote({ getConfig, runGit }) {
  return async repo => {
    const name = (await getConfig(repo))?.remote || 'origin';
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(name)) fail('REMOTE');
    const opts = { readOnly: true, timeoutMs: 5000, maxBuffer: 8192 };
    const [fetch, push] = await Promise.all([
      runGit(repo, ['remote', 'get-url', '--all', name], opts),
      runGit(repo, ['remote', 'get-url', '--push', '--all', name], opts),
    ]);
    const urls = r => r.code === 0 ? String(r.stdout || '').trim().split(/\r?\n/).filter(Boolean) : [];
    const a = urls(fetch), b = urls(push);
    if (a.length !== 1 || b.length !== 1) fail('REMOTE');
    const from = location(a[0]), to = location(b[0]);
    if (from.provider !== to.provider || from.path !== to.path) fail('REMOTE');
    return from;
  };
}
function request(provider, endpoint, values, token, signal) {
  const p = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : null;
  const api = provider === 'github' && token && /^\/(?:user(?:$|\/memberships\/orgs\/[\w.-]+$)|repos\/[\w.-]+\/[\w.-]+$)/.test(endpoint);
  if (!p || !(api || endpoint === p.device || endpoint === p.token)) fail('REQUEST');
  const body = values ? new URLSearchParams(values).toString() : null;
  return new Promise((resolve, reject) => {
    let done = false, timer;
    const finish = (error, data) => { if (done) return; done = true; clearTimeout(timer); error ? reject(new Error('ACCOUNT_' + error)) : resolve(data); };
    const req = https.request({ hostname: api ? 'api.github.com' : p.host, port: 443, path: endpoint,
      method: body ? 'POST' : 'GET', agent: false, signal,
      headers: { Accept: 'application/json', 'User-Agent': 'GitConnector',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > 1048576) { finish('RESPONSE'); res.destroy(); } else chunks.push(chunk); });
      res.on('error', () => finish('NETWORK'));
      res.on('end', () => {
        if (api && res.statusCode === 404) return finish(null, null);
        // OAuth errors use 400/401; their *codes*, never descriptions, are handled below.
        // 451, or a 403 that is a web page rather than an API answer: the provider refuses
        // this network or region outright. Said as such - "check your connection" misleads.
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 451 || res.statusCode === 403 && /^\s*</.test(text)) return finish('REGION');
        if (![200, 400, 401, 403].includes(res.statusCode)) return finish('NETWORK');
        try {
          const data = JSON.parse(text);
          if (!data || typeof data !== 'object' || Array.isArray(data)) return finish('RESPONSE');
          if (api && res.statusCode !== 200) return finish(res.statusCode === 403 ? 'PERMISSION' : 'AUTH');
          finish(null, data);
        } catch { finish('RESPONSE'); }
      });
    });
    timer = setTimeout(() => { finish('TIMEOUT'); req.destroy(); }, 15000);
    req.on('error', () => finish(signal?.aborted ? 'CANCELLED' : 'NETWORK')); req.end(body);
  });
}
function tokenRecord(result, clientId, now) {
  if (!validToken(result?.access_token) || String(result.token_type).toLowerCase() !== 'bearer' ||
      result.refresh_token !== undefined && !validToken(result.refresh_token) ||
      result.expires_in !== undefined && (!Number.isFinite(result.expires_in) || result.expires_in < 1 || result.expires_in > 31536000)) fail('RESPONSE');
  return { token: result.access_token, oauth: { clientId, refreshToken: result.refresh_token || '',
    expiresAt: result.expires_in ? now() + result.expires_in * 1000 : 0 } };
}
function createTokens({ vault, offline, post = request, now = Date.now }) {
  const refreshing = new Map(), controllers = new Set(); let epoch = 0;
  const get = p => p === 'gitlab' ? vault.get() : vault.get().oauthAccounts?.[p];
  const set = (p, record) => { const v = vault.get(); vault.set(p === 'gitlab' ? { ...v, ...record, credentialSource: false }
    : { ...v, oauthAccounts: { ...v.oauthAccounts, [p]: record } }); };
  async function token(provider) {
    if (offline()) fail('OFFLINE');
    const before = get(provider);
    if (!before?.token) fail('CONNECT');
    if (!before.oauth?.expiresAt || now() + 60000 < before.oauth.expiresAt) return before.token;
    if (!before.oauth.refreshToken) fail('EXPIRED');
    if (refreshing.has(provider)) return refreshing.get(provider);
    const version = epoch, controller = new AbortController(); controllers.add(controller);
    const job = (async () => {
      const result = await post(provider, PROVIDERS[provider].token, { client_id: before.oauth.clientId,
        grant_type: 'refresh_token', refresh_token: before.oauth.refreshToken }, null, controller.signal);
      if (result.error) fail(['invalid_grant', 'invalid_token'].includes(result.error) ? 'EXPIRED' : 'NETWORK');
      const record = tokenRecord(result, before.oauth.clientId, now);
      const current = get(provider);
      // Links/permissions for another project can change during a refresh. They
      // must not discard the replacement token after the server rotated the old
      // refresh token. Only an actual change of credentials invalidates this job.
      if (offline() || version !== epoch || current?.token !== before.token ||
          !!current?.credentialSource !== !!before.credentialSource ||
          JSON.stringify(current?.oauth) !== JSON.stringify(before.oauth)) fail('CHANGED');
      set(provider, { ...current, ...record }); return record.token;
    })().finally(() => { refreshing.delete(provider); controllers.delete(controller); });
    refreshing.set(provider, job); return job;
  }
  return { get, set, token, invalidate() { epoch++; for (const c of controllers) c.abort(); } };
}
function createManager({ members, vault, tokens, remote, offline, clients = CLIENTS, openExternal, post = request, loopback = createLoopback, now = Date.now }) {
  let active = null, revision = 0;
  const guard = () => { if (offline()) fail('OFFLINE'); };
  const same = async (repo, before) => { guard(); const after = await remote(repo); if (after.provider !== before.provider || after.path !== before.path) fail('CHANGED'); };
  // Publisher registration is shared by everyone. A local preference or renderer
  // cannot replace the OAuth application users are asked to trust.
  const clientId = provider => clients[provider];
  async function github(repo, supplied) {
    guard(); const before = await remote(repo), version = revision;
    if (before.provider !== 'github') fail('PROVIDER');
    const token = supplied || await tokens.token('github');
    const user = await post('github', '/user', null, token);
    const project = await post('github', '/repos/' + before.path, null, token);
    if (!Number.isSafeInteger(user?.id) || !/^[\w.-]{1,255}$/.test(user.login || '') ||
        !Number.isSafeInteger(project?.id) || String(project.full_name).toLowerCase() !== before.path.toLowerCase()) fail('PERMISSION');
    let owner = project.owner?.type === 'User' && project.owner.id === user.id;
    if (project.owner?.type === 'Organization') {
      const membership = await post('github', '/user/memberships/orgs/' + before.path.split('/')[0], null, token);
      owner = membership?.state === 'active' && membership.role === 'admin' && membership.user?.id === user.id && membership.organization?.id === project.owner.id;
    }
    await same(repo, before); if (version !== revision) fail('CHANGED');
    return { provider: 'github', user: { id: user.id, username: user.login },
      project: { id: project.id, label: before.path, visibility: project.private ? 'private' : 'public' },
      owner, ownerId: project.owner?.type === 'User' ? project.owner.id : null,
      accessLevel: owner ? 50 : project.permissions?.admin ? 40 : project.permissions?.push ? 30 : 10 };
  }
  async function check(attempt) {
    if (active !== attempt || attempt.controller.signal.aborted) fail('CANCELLED');
    await same(attempt.repo, attempt.location);
  }
  async function finish(attempt) {
    const { provider, client, device, controller } = attempt;
    await check(attempt);
    if (now() >= attempt.expires) fail('EXPIRED');
    let values;
    if (attempt.flow === 'browser') {
      const callback = attempt.receiver.take();
      if (!callback) return { pending: true };
      if (callback.error) fail(callback.error);
      values = { client_id: client, grant_type: 'authorization_code', code: callback.code,
        redirect_uri: attempt.receiver.redirectUri, code_verifier: attempt.verifier };
    } else {
      if (now() < attempt.next) return { pending: true };
      attempt.next = now() + attempt.interval;
      values = { client_id: client, device_code: device, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' };
    }
    const data = await post(provider, PROVIDERS[provider].token, values, null, controller.signal);
    await check(attempt);
    if (attempt.flow !== 'browser' && (data.error === 'authorization_pending' || data.error === 'slow_down')) {
      if (data.error === 'slow_down') { attempt.interval = Math.min(60000, attempt.interval + 5000); attempt.next = now() + attempt.interval; }
      return { pending: true };
    }
    if (data.error) fail(data.error === 'access_denied' ? 'DENIED' : data.error === 'expired_token' ? 'EXPIRED' : 'CONFIG');
    const record = tokenRecord(data, client, now);
    if (provider === 'gitlab') await members.connect(attempt.repo, record.token, record.oauth,
      () => active === attempt && !controller.signal.aborted && !offline());
    else { await github(attempt.repo, record.token); await check(attempt); tokens.set(provider, record); }
    attempt.receiver?.close(); revision++; active = null;
    return { connected: true, provider };
  }
  return {
    revision: () => revision + members.revision(),
    cancel(repo) {
      revision++; tokens.invalidate();
      if (active && (!repo || active.repo === repo)) { active.receiver?.close(); active.controller.abort(); active = null; }
      return { cancelled: true };
    },
    async describe(repo) {
      guard(); const target = await remote(repo);
      return { provider: target.provider, project: target.path,
        configured: Object.fromEntries(Object.keys(PROVIDERS).map(p => [p, validId(clientId(p))])) };
    },
    async begin(repo, provider) {
      guard(); if (active) fail('BUSY');
      const target = await remote(repo);
      if (target.provider !== provider || !PROVIDERS[provider]) fail('PROVIDER');
      const client = clientId(provider); if (!validId(client)) fail('CONFIG');
      const attempt = { repo, provider, location: target, client, id: crypto.randomBytes(24).toString('hex'), controller: new AbortController() };
      active = attempt;
      try {
        if (provider === 'gitlab') {
          attempt.flow = 'browser'; attempt.expires = now() + 300000;
          attempt.verifier = crypto.randomBytes(48).toString('base64url');
          const state = crypto.randomBytes(32).toString('hex');
          attempt.receiver = await loopback({ state, signal: attempt.controller.signal });
          await check(attempt);
          const url = new URL('https://gitlab.com/oauth/authorize');
          url.search = new URLSearchParams({ client_id: client, redirect_uri: attempt.receiver.redirectUri,
            response_type: 'code', state, scope: PROVIDERS.gitlab.scope,
            code_challenge: crypto.createHash('sha256').update(attempt.verifier).digest('base64url'), code_challenge_method: 'S256' }).toString();
          await openExternal(url.href); await check(attempt);
          return { attempt: attempt.id, flow: 'browser', expiresIn: 300 };
        }
        const p = PROVIDERS[provider], data = await post(provider, p.device, { client_id: client, scope: p.scope }, null, attempt.controller.signal);
        await check(attempt);
        if (data.error) fail('CONFIG');
        // Never open a response-supplied URI, even on a compromised/error response.
        if (!validToken(data.device_code) || !/^[A-Z0-9-]{6,16}$/.test(data.user_code || '') ||
            data.verification_uri !== 'https://' + p.host + p.verify || !Number.isInteger(data.expires_in) ||
            data.expires_in < 1 || data.expires_in > 1800 || data.interval !== undefined && (!Number.isInteger(data.interval) || data.interval < 1 || data.interval > 60)) fail('RESPONSE');
        Object.assign(attempt, { device: data.device_code, expires: now() + data.expires_in * 1000,
          interval: Math.max(5000, (data.interval || 5) * 1000), next: now() + Math.max(5000, (data.interval || 5) * 1000) });
        await openExternal('https://' + p.host + p.verify); await check(attempt);
        return { attempt: attempt.id, userCode: data.user_code, expiresIn: data.expires_in };
      } catch (e) { attempt.receiver?.close(); if (active === attempt) { attempt.controller.abort(); active = null; } throw /^ACCOUNT_|^GITLAB_/.test(e.message) ? e : new Error('ACCOUNT_BROWSER'); }
    },
    async poll(repo, id) {
      const attempt = active;
      if (!attempt || attempt.repo !== repo || attempt.id !== id) fail('CANCELLED');
      if (attempt.job) return attempt.job;
      attempt.job = finish(attempt).catch(e => { attempt.receiver?.close(); if (active === attempt) { attempt.controller.abort(); active = null; } throw e; })
        .finally(() => { attempt.job = null; });
      return attempt.job;
    },
    async state(repo, owners = []) {
      guard(); const target = await remote(repo);
      if (target.provider === 'gitlab') return { ...await members.state(repo, owners), provider: 'gitlab' };
      if (!tokens.get('github')?.token) return { connected: false, provider: 'github' };
      const c = await github(repo);
      return { connected: true, ...c, isOwner: c.owner, canManage: false, members: [], links: {} };
    },
    async disconnect(repo) {
      guard(); const target = await remote(repo);
      if (active?.repo === repo) { active.receiver?.close(); active.controller.abort(); active = null; }
      if (target.provider === 'gitlab') members.disconnect();
      else { const v = vault.get(); vault.set({ ...v, oauthAccounts: { ...v.oauthAccounts, github: null } }); }
      revision++; return { connected: false };
    },
    async withAccount(repo, work) {
      guard(); const target = await remote(repo), version = revision;
      const result = target.provider === 'gitlab' ? await members.withAccount(repo, c => work({ ...c, provider: 'gitlab' })) : await work(await github(repo));
      await same(repo, target); if (revision !== version) fail('CHANGED'); return result;
    },
  };
}
module.exports = { createManager, createTokens, createRemote, location, request, tokenRecord, validId };
