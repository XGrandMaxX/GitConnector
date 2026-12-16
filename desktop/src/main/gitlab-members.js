'use strict';

// Membership is a host permission, NOT a coordination nickname or registry role.
// This first implementation deliberately pins credentials to gitlab.com. Never send
// a saved token to a hostname supplied by an arbitrary repository's remote.
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const fail = code => { throw new Error('GITLAB_' + code); };
const id = value => Number.isSafeInteger(value) && value > 0;
const level = value => Number.isInteger(value) && value >= 1 && value <= 50;
function projectPath(remote) {
  const value = String(remote || '').trim();
  const match = /^(?:https:\/\/gitlab\.com\/|git@gitlab\.com:|ssh:\/\/git@gitlab\.com\/)([\w.-]+(?:\/[\w.-]+)+?)(?:\.git)?$/.exec(value);
  if (!match || match[1].split('/').some(x => x === '.' || x === '..')) fail('UNSUPPORTED_HOST');
  return match[1].replace(/\.git$/, '');
}
function createRemoteResolver({ getConfig, runGit }) {
  return async repo => {
    const cfg = await getConfig(repo), name = cfg?.remote || 'origin';
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(name)) fail('REMOTE');
    const fetch = await runGit(repo, ['remote', 'get-url', '--all', name]);
    const push = await runGit(repo, ['remote', 'get-url', '--push', '--all', name]);
    const urls = r => r.code === 0 ? r.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
    const from = urls(fetch), to = urls(push);
    if (from.length !== 1 || to.length !== 1 || projectPath(from[0]) !== projectPath(to[0])) fail('REMOTE_MISMATCH');
    return from[0];
  };
}
function request(method, endpoint, token, body, raw = false) {
  if (!/^\/(?:user|projects(?:\/|\?))/.test(endpoint) || /[\r\n#]/.test(endpoint)) fail('REQUEST');
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  if (payload && payload.length > 512000) fail('REQUEST');
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true; clearTimeout(timer);
      error ? reject(new Error('GITLAB_' + error)) : resolve(value);
    };
    const req = https.request({ hostname: 'gitlab.com', port: 443, path: '/api/v4' + endpoint,
      method, agent: false, headers: { Authorization: 'Bearer ' + token, Accept: 'application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } }, res => {
      let bytes = 0; const chunks = [];
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { finish('RESPONSE_LIMIT'); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('error', () => finish('NETWORK'));
      res.on('end', () => {
        // No redirects, server body, response headers, URLs or tokens in errors/logs.
        if (res.statusCode === 404) return finish(null, { status: 404, data: null });
        if (res.statusCode === 401) return finish('AUTH');
        if (res.statusCode === 403) return finish('PERMISSION');
        if (![200, 201, 204].includes(res.statusCode)) return finish('HTTP');
        try { finish(null, { status: res.statusCode,
          data: res.statusCode === 204 ? null : raw ? Buffer.concat(chunks).toString('utf8') : JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
        catch { finish('RESPONSE'); }
      });
    });
    const timer = setTimeout(() => { finish('TIMEOUT'); req.destroy(); }, 15000);
    req.on('error', () => finish('NETWORK'));
    req.end(payload);
  });
}

// Only OS-encrypted data lives in userData. No token in app settings, Git config,
// registry, subprocess args, environment, renderer responses, or release assets.
function createVault(directory, safeStorage) {
  const filename = path.join(directory, 'gitlab-account.enc');
  const available = () => safeStorage.isEncryptionAvailable() &&
    (!safeStorage.getSelectedStorageBackend || safeStorage.getSelectedStorageBackend() !== 'basic_text');
  let data;
  function load() {
    if (!available()) fail('ENCRYPTION');
    if (data) return data;
    if (!fs.existsSync(filename)) return (data = { token: '', links: {}, pending: {} });
    try {
      if (fs.statSync(filename).size > 1024 * 1024) fail('VAULT');
      data = JSON.parse(safeStorage.decryptString(fs.readFileSync(filename)));
      if (!data || typeof data.token !== 'string' || !data.links || !data.pending) fail('VAULT');
      return data;
    } catch { fail('VAULT'); }
  }
  return {
    get: () => structuredClone(load()),
    set(value) {
      if (!available()) fail('ENCRYPTION');
      const buffer = safeStorage.encryptString(JSON.stringify(value));
      if (buffer.length > 1024 * 1024) fail('VAULT');
      const temporary = filename + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      let fd;
      try {
        fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, buffer); fs.fsyncSync(fd);
        fs.closeSync(fd); fd = undefined; fs.renameSync(temporary, filename);
        data = structuredClone(value);
      } catch { fail('VAULT'); }
      finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temporary); } catch {} }
    },
  };
}

function createManager({ vault, remote, snapshot, retire, offline, credential, oauthToken, identities, api = request, now = Date.now }) {
  const challenges = new Map();
  let authRevision = 0;
  const guard = () => { if (offline()) { challenges.clear(); fail('OFFLINE'); } };
  const call = async (method, endpoint, token, body, raw) => {
    guard(); const revision = authRevision;
    let r;
    try { r = await api(method, endpoint, token, body, raw); }
    catch (e) {
      // Test adapters and future transports must not expose arbitrary response bodies.
      if (/^GITLAB_[A-Z_]+$/.test(e?.message || '')) throw e;
      fail('NETWORK');
    }
    guard(); if (revision !== authRevision) fail('CHANGED'); return r;
  };
  async function context(repo, supplied) {
    guard();
    const revision = authRevision, location = projectPath(await remote(repo));
    const stored = vault.get();
    let token = supplied || stored.token;
    if (!supplied && stored.oauth && typeof oauthToken === 'function') {
      token = await oauthToken(); guard();
      if (revision !== authRevision) fail('CHANGED');
    }
    // One-time reuse consent stores a reference to Git's credential helper, not a
    // duplicate OAuth access token which would expire independently of that helper.
    if (!supplied && stored.credentialSource === true) {
      if (typeof credential !== 'function') fail('CREDENTIAL');
      try { token = await credential(repo, location); } catch { fail('CREDENTIAL'); }
      guard();
      if (revision !== authRevision || projectPath(await remote(repo)) !== location) fail('CHANGED');
    }
    if (!token) fail('CONNECT');
    if (typeof token !== 'string' || token.length < 8 || token.length > 2048 || /\s|[^\x21-\x7e]/.test(token)) fail('TOKEN');
    const user = (await call('GET', '/user', token)).data;
    const project = (await call('GET', '/projects/' + encodeURIComponent(location), token)).data;
    if (!id(user?.id) || !/^[\w.-]{1,255}$/.test(user.username || '') || !id(project?.id) || project.path_with_namespace !== location) fail('RESPONSE');
    const role = (await call('GET', `/projects/${project.id}/members/all/${user.id}`, token)).data;
    // Personal namespaces may omit `owner` on some project API responses. Use
    // the API-verified namespace kind/login, never the local display nickname.
    const personalOwner = project.owner?.id === user.id || project.namespace?.kind === 'user' &&
      typeof project.namespace.full_path === 'string' && project.namespace.full_path.toLowerCase() === user.username.toLowerCase() &&
      (!project.owner || project.owner.id === user.id);
    const owner = personalOwner ||
      (project.namespace?.kind === 'group' && role?.id === user.id && role.access_level === 50);
    if (revision !== authRevision) fail('CHANGED');
    return { token, location, authRevision: revision, user: { id: user.id, username: user.username },
      project: { id: project.id, label: location, visibility: project.visibility }, owner,
      accessLevel: role?.id === user.id && level(role.access_level) ? role.access_level : 0,
      ownerId: personalOwner ? user.id : id(project.owner?.id) ? project.owner.id : null };
  }
  async function ownerContext(repo) {
    const c = await context(repo);
    if (!c.owner) fail('OWNER_REQUIRED');
    return c;
  }
  async function direct(c, userId) {
    if (!id(userId) || userId === c.user.id) fail('TARGET');
    const member = (await call('GET', `/projects/${c.project.id}/members/${userId}`, c.token)).data;
    if (!member || member.id !== userId) fail('INHERITED');
    if (!level(member.access_level)) fail('RESPONSE');
    if (member.access_level >= 50 || !/^[\w.-]{1,255}$/.test(member.username || '')) fail('TARGET');
    return { id: member.id, username: member.username };
  }
  async function sameRemote(repo, c) {
    if (projectPath(await remote(repo)) !== c.location || c.authRevision !== authRevision) fail('CHANGED');
  }
  function identityContext(repo, c) {
    return { user: c.user, project: c.project, location: c.location, authRevision: c.authRevision,
      call: async (method, endpoint, body, raw) => {
        if (method !== 'GET') await sameRemote(repo, c);
        return call(method, endpoint, c.token, body, raw);
      } };
  }
  async function sameAuthority(repo, previous) {
    const fresh = await ownerContext(repo);
    if (fresh.user.id !== previous.user.id || fresh.project.id !== previous.project.id ||
        fresh.location !== previous.location || fresh.authRevision !== previous.authRevision) fail('CHANGED');
    await sameRemote(repo, fresh);
  }
  function challenge(value) {
    for (const [key, c] of challenges) if (c.expires < now()) challenges.delete(key);
    if (challenges.size >= 32) fail('LIMIT');
    const key = crypto.randomBytes(24).toString('hex');
    challenges.set(key, { ...value, expires: now() + 120000, phase: 1 });
    return key;
  }
  function take(repo, key, phase) {
    guard(); const c = challenges.get(key);
    if (!c || c.repo !== repo || c.expires < now() || c.phase !== phase) fail('CONFIRMATION');
    return c;
  }
  function publicPlan(c, target) { return { project: c.project, user: target, publicReadRemains: c.project.visibility === 'public' }; }
  return {
    revision: () => authRevision,
    invalidate() { authRevision++; challenges.clear(); identities?.clear(); },
    async withAccount(repo, work) {
      const c = await context(repo); await sameRemote(repo, c);
      const result = await work({ ...c, call: async (method, endpoint, body, raw) => {
        if (method !== 'GET') await sameRemote(repo, c);
        return call(method, endpoint, c.token, body, raw);
      } });
      guard(); await sameRemote(repo, c);
      // Registration is metadata-only and never delays a waiting AI proof or Sync.
      if (identities) identities.announce(repo, identityContext(repo, c)).catch(() => {});
      return result;
    },
    async reuse(repo) {
      guard();
      if (typeof credential !== 'function') fail('CREDENTIAL');
      const revision = authRevision, location = projectPath(await remote(repo));
      let token;
      try { token = await credential(repo, location); } catch { fail('CREDENTIAL'); }
      guard();
      if (authRevision !== revision || projectPath(await remote(repo)) !== location) fail('CHANGED');
      if (typeof token !== 'string' || token.length < 8 || token.length > 2048 || /\s|[^\x21-\x7e]/.test(token)) fail('CREDENTIAL');
      const c = await context(repo, token); await sameRemote(repo, c);
      vault.set({ ...vault.get(), token: '', oauth: null, credentialSource: true }); authRevision++; challenges.clear(); identities?.clear();
      return { connected: true, user: c.user };
    },
    async connect(repo, token, oauth = null, beforeSave = () => true) {
      if (typeof token !== 'string' || token.length < 8 || token.length > 2048 || /\s|[^\x21-\x7e]/.test(token)) fail('TOKEN');
      const c = await context(repo, token); await sameRemote(repo, c);
      guard(); await sameRemote(repo, c);
      if (!beforeSave()) fail('CHANGED');
      vault.set({ ...vault.get(), token, oauth, credentialSource: false }); authRevision++; challenges.clear(); identities?.clear();
      return { connected: true, user: c.user };
    },
    disconnect() { guard(); const v = vault.get(); vault.set({ ...v, token: '', oauth: null, credentialSource: false, links: {} }); authRevision++; challenges.clear(); identities?.clear(); return { connected: false }; },
    async state(repo, owners = []) {
      guard(); projectPath(await remote(repo));
      if (!vault.get().token && vault.get().credentialSource !== true) return { connected: false };
      const c = await context(repo); const members = [];
      // Effective project membership is a read-only roster, independent of the
      // smaller direct-member list which the owner may remove. No nickname proves
      // that a GitConnector installation belongs to one of these accounts.
      const projectMembers = [];
      let rosterUnavailable = false;
      try {
        for (let page = 1; page <= 20; page++) {
          const result = (await call('GET', `/projects/${c.project.id}/members/all?per_page=100&page=${page}`, c.token)).data;
          if (!Array.isArray(result)) fail('RESPONSE');
          for (const m of result) if (id(m.id) && level(m.access_level) && /^[\w.-]{1,255}$/.test(m.username || '')) {
            projectMembers.push({ id: m.id, username: m.username, accessLevel: m.access_level });
          }
          if (result.length < 100) break;
          if (page === 20) fail('LIMIT');
        }
      } catch (error) {
        // A restricted members endpoint does not disconnect a valid account.
        // Authentication, cancellation and authority changes still fail closed.
        if (!/^GITLAB_(?:PERMISSION|NETWORK|TIMEOUT|HTTP|RESPONSE|RESPONSE_LIMIT|LIMIT)$/.test(error?.message || '')) throw error;
        rosterUnavailable = true; projectMembers.length = 0;
      }
      if (c.owner) {
        for (let page = 1; page <= 20; page++) {
          const result = (await call('GET', `/projects/${c.project.id}/members?per_page=100&page=${page}`, c.token)).data;
          if (!Array.isArray(result)) fail('RESPONSE');
          for (const m of result) if (id(m.id) && m.id !== c.user.id && level(m.access_level) && m.access_level < 50 && /^[\w.-]{1,255}$/.test(m.username || '')) members.push({ id: m.id, username: m.username });
          if (result.length < 100) break;
          if (page === 20) fail('LIMIT');
        }
      }
      let automatic = { identities: {}, ambiguous: [] }, identityUnavailable = false;
      if (identities) {
        try { automatic = await identities.resolve(repo, identityContext(repo, c), [...projectMembers, ...members], owners); }
        catch (error) {
          if (!/^GITLAB_(?:PERMISSION|NETWORK|TIMEOUT|HTTP|RESPONSE|RESPONSE_LIMIT|LIMIT|IDENTITY)$/.test(error?.message || '')) throw error;
          identityUnavailable = true;
        }
      }
      await sameRemote(repo, c);
      const v = vault.get();
      const byId = new Map(members.map(m => [m.id, m]));
      const links = Object.fromEntries(Object.entries(v.links[String(c.project.id)] || {})
        .filter(([, linked]) => byId.has(linked.id)).map(([owner, linked]) => [owner, byId.get(linked.id)]));
      return { connected: true, user: c.user, project: c.project, canManage: c.owner, isOwner: c.owner,
        accessLevel: c.accessLevel, ownerId: c.ownerId, members,
        projectMembers: [...new Map(projectMembers.map(member => [member.id, member])).values()],
        rosterUnavailable, rosterCheckedAt: rosterUnavailable ? null : new Date(now()).toISOString(),
        links, identities: automatic.identities, ambiguousIdentities: automatic.ambiguous, owners: automatic.owners || {},
        identityUnavailable, cleanupPending: !!v.pending[String(c.project.id)] };
    },
    async link(repo, owner, userId) {
      const c = await ownerContext(repo); const target = await direct(c, userId);
      const plan = await snapshot(repo, owner); if (!plan?.ok) fail('COORDINATION');
      await sameRemote(repo, c);
      const v = vault.get(); const key = String(c.project.id);
      v.links[key] = { ...(v.links[key] || {}), [plan.owner]: target };
      if (Object.keys(v.links[key]).length > 2000) fail('LIMIT');
      vault.set(v); return target;
    },
    async prepare(repo, owner, userId, emptyOnly = false) {
      const c = await ownerContext(repo);
      const linked = vault.get().links[String(c.project.id)]?.[owner];
      if (!emptyOnly && linked && linked.id !== userId) fail('CHANGED');
      const outstanding = vault.get().pending[String(c.project.id)];
      if (outstanding && (emptyOnly || outstanding.user.id !== userId)) fail('CLEANUP_PENDING');
      const target = emptyOnly ? null : await direct(c, userId);
      const plan = await snapshot(repo, owner, emptyOnly); if (!plan?.ok) fail('COORDINATION');
      await sameRemote(repo, c);
      const key = challenge({ repo, c, target, plan, emptyOnly });
      return { challenge: key, ...publicPlan(c, target), emptyOnly };
    },
    // Separate IPC round-trip between the two dialogs. A boolean in execute is not
    // a double confirmation; the single-use main-process challenge is mandatory.
    confirm(repo, key) {
      const c = take(repo, key, 1); challenges.delete(key);
      const second = challenge(c); challenges.get(second).phase = 2;
      return { challenge: second, ...publicPlan(c.c, c.target), emptyOnly: c.emptyOnly };
    },
    async execute(repo, key) {
      const pending = take(repo, key, 2); challenges.delete(key);
      const c = await ownerContext(repo);
      if (c.project.id !== pending.c.project.id || c.user.id !== pending.c.user.id || c.location !== pending.c.location) fail('CHANGED');
      // Snapshot readback before DELETE prevents deleting access for an obsolete row.
      const plan = await snapshot(repo, pending.plan.owner, pending.emptyOnly);
      if (!plan?.ok || plan.fingerprint !== pending.plan.fingerprint) fail('CHANGED');
      await sameRemote(repo, c);
      if (!pending.emptyOnly) {
        const target = await direct(c, pending.target.id);
        if (target.username !== pending.target.username) fail('CHANGED');
        // Write recovery intent BEFORE a network request with potentially unknown outcome.
        const v = vault.get(); v.pending[String(c.project.id)] = { project: c.location, actorId: c.user.id, user: target, plan };
        vault.set(v);
        const removed = await call('DELETE', `/projects/${c.project.id}/members/${target.id}`, c.token);
        if (removed.status !== 204) fail('REMOVE_UNVERIFIED');
        const effective = await call('GET', `/projects/${c.project.id}/members/all/${target.id}`, c.token);
        if (effective.status !== 404) fail('ACCESS_REMAINS');
        // A 404 can also hide a project the actor just lost access to. Confirm
        // continuing Owner access before treating absence as a membership verdict.
        await sameAuthority(repo, c);
      }
      await sameRemote(repo, c); guard();
      const result = await retire(repo, plan, pending.emptyOnly);
      await sameRemote(repo, c); guard();
      if (!result?.ok) fail('CLEANUP_PENDING');
      const v = vault.get(); delete v.pending[String(c.project.id)];
      if (v.links[String(c.project.id)]) delete v.links[String(c.project.id)][plan.owner];
      vault.set(v);
      return { removed: !pending.emptyOnly, cleaned: true, publicReadRemains: c.project.visibility === 'public' };
    },
    async retryCleanup(repo) {
      const c = await ownerContext(repo); const v = vault.get(); const p = v.pending[String(c.project.id)];
      if (!p || p.project !== c.location || p.actorId !== c.user.id) fail('NO_PENDING');
      const effective = await call('GET', `/projects/${c.project.id}/members/all/${p.user.id}`, c.token);
      if (effective.status !== 404) fail('ACCESS_REMAINS');
      await sameAuthority(repo, c);
      await sameRemote(repo, c);
      // Core checks the original fingerprint (or its already-written tombstones).
      // A retry must not silently expand the confirmed target to renewed work.
      const result = await retire(repo, p.plan, false);
      await sameRemote(repo, c); guard();
      if (!result?.ok) fail('CLEANUP_PENDING');
      const latest = vault.get(); delete latest.pending[String(c.project.id)];
      if (latest.links[String(c.project.id)]) delete latest.links[String(c.project.id)][p.plan.owner];
      vault.set(latest); return { cleaned: true };
    },
  };
}
module.exports = { createManager, createVault, projectPath, createRemoteResolver, request };
