'use strict';

const crypto = require('crypto');
const palette = require('../renderer/profile-style');
const { normalizeImage } = require('./profile-images');
const TITLE = 'GitConnector profile v1', FILE = 'gitconnector-profile.json';
const hash = email => crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex');
const validName = name => typeof name === 'string' && name.trim().length > 0 &&
  name.length <= 80 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name);
const roleName = (owner, access) => owner ? 'owner' : ({ 50: 'owner', 40: 'maintainer', 30: 'developer', 20: 'reporter', 15: 'planner', 10: 'guest' }[access] || 'member');

function createManager({ members, settings, nativeImage, offline, config, now = Date.now }) {
  const snapshots = new Map(), jobs = new Map();
  let epoch = 0;
  const clear = () => { epoch++; snapshots.clear(); jobs.clear(); };
  function view(c, profiles) {
    return { connected: true, provider: c.provider || 'gitlab', user: c.user, project: c.project, isOwner: c.owner,
      accessLevel: c.accessLevel, role: roleName(c.owner, c.accessLevel), profiles };
  }
  async function emails(c) {
    const result = (await c.call('GET', '/user/emails')).data;
    if (!Array.isArray(result) || result.length > 1000) throw new Error('PROFILE_EMAILS');
    return [...new Set([...result.filter(x => x.confirmed_at && typeof x.email === 'string' &&
      x.email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(x.email)).map(x => hash(x.email)),
      hash(`${c.user.id}-${c.user.username}@users.noreply.gitlab.com`)])].slice(0, 64);
  }
  function document(value, owner) {
    if (!value || value.version !== 1 || !validName(value.name) || !Array.isArray(value.emails) ||
        value.emails.length > 64 || value.emails.some(x => !/^[a-f0-9]{64}$/.test(x)) ||
        typeof value.installationId !== 'string' || !/^(?:[a-f0-9]{8,64})?$/.test(value.installationId)) return null;
    const style = palette.sanitize(value.style, owner);
    // Even API-authenticated content is untrusted image input, never a CSS/URL capability.
    try { if (style.image) style.image = normalizeImage(style.image, nativeImage); } catch { return null; }
    return { name: value.name.trim(), emails: [...new Set(value.emails)], installationId: value.installationId, style };
  }
  async function listing(c) {
    const list = [];
    for (let page = 1; page <= 10; page++) {
      const rows = (await c.call('GET', `/projects/${c.project.id}/snippets?per_page=100&page=${page}`)).data;
      if (!Array.isArray(rows)) throw new Error('PROFILE_RESPONSE');
      list.push(...rows.filter(x => x.title === TITLE && x.file_name === FILE &&
        x.project_id === c.project.id && Number.isSafeInteger(x.id) && x.id > 0 &&
        Number.isSafeInteger(x.author?.id) && x.author.id > 0 && /^[\w.-]{1,255}$/.test(x.author.username || '')));
      if (rows.length < 100) break;
      if (page === 10) throw new Error('PROFILE_LIMIT');
    }
    return list;
  }
  async function collect(c, ownEmails) {
    const list = await listing(c);
    // One newest document per server-authenticated author. Bound requests and memory.
    list.sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || b.id - a.id);
    const selected = [...new Map(list.slice().reverse().map(x => [x.author.id, x])).values()].slice(0, 64);
    const profiles = [], previous = snapshots.get(c.repo)?.documents || new Map(), documents = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
      while (next < selected.length) {
        const row = selected[next++], version = row.id + ':' + row.updated_at;
        const member = (await c.call('GET', `/projects/${c.project.id}/members/all/${row.author.id}`)).data;
        const owner = c.ownerId === row.author.id || member?.id === row.author.id && member.access_level === 50;
        if (row.author.id !== c.ownerId && member?.id !== row.author.id) continue;
        let doc = previous.get(version);
        if (!doc) {
          const raw = (await c.call('GET', `/projects/${c.project.id}/snippets/${row.id}/raw`, undefined, true)).data;
          try { if (typeof raw === 'string' && raw.length <= 400000) doc = JSON.parse(raw); } catch {}
        }
        const safe = document(doc, owner);
        if (!safe) continue;
        documents.set(version, doc);
        profiles.push({ ...safe, user: { id: row.author.id, username: row.author.username }, isOwner: owner,
          revision: `${c.project.id}:${row.id}:${row.updated_at}`,
          role: roleName(owner, member?.access_level || 0) });
      }
    }));
    // Current user's verified addresses replace any self-declared address list.
    const local = profiles.findIndex(p => p.user.id === c.user.id);
    const sharedSelf = local >= 0 ? profiles.splice(local, 1)[0] : null;
    const adopt = sharedSelf && settings.get().profileStyleLocalDirty !== true &&
      settings.get().profileStyleRemoteVersion !== sharedSelf.revision ? sharedSelf : null;
    const cfg = await config(c.repo);
    profiles.push({ name: validName(settings.get().username) ? settings.get().username.trim() : c.user.username,
      installationId: palette.actor(cfg?.owner), emails: ownEmails, style: palette.sanitize(adopt?.style || settings.get().profileStyle, c.owner),
      user: c.user, isOwner: c.owner, role: roleName(c.owner, c.accessLevel) });
    return { profiles, documents, snippets: list, adopt };
  }
  async function state(repo, force = false) {
    if (offline()) { clear(); return { connected: false, offline: true, style: palette.sanitize(settings.get().profileStyle) }; }
    const revision = members.revision(), generation = epoch, cached = snapshots.get(repo);
    if (!force && cached?.revision === revision && now() - cached.at < 60000) return cached.public;
    const pending = jobs.get(repo);
    if (pending?.revision === revision && pending?.epoch === generation) return pending.promise;
    if (jobs.size >= 2) throw new Error('PROFILE_BUSY');
    const job = members.withAccount(repo, async c => {
      c.repo = repo;
      if (c.provider === 'github') {
        return { at: now(), revision, public: { ...view(c, []), sharingSupported: false,
          style: palette.sanitize(settings.get().profileStyle, c.owner) } };
      }
      const call = c.call;
      c.call = async (...args) => {
        if (generation !== epoch || offline()) throw new Error('GITLAB_CHANGED');
        const result = await call(...args);
        if (generation !== epoch || offline()) throw new Error('GITLAB_CHANGED');
        return result;
      };
      // Role verification must not depend on optional email/profile lookup rights.
      // Sharing still requires a fresh confirmed-address query in save().
      let ownEmails = [];
      try { ownEmails = await emails(c); }
      catch (e) { if (!['GITLAB_PERMISSION', 'GITLAB_HTTP'].includes(e.message)) throw e; }
      let collected;
      // Disabled snippets/read-only accounts must not prevent local customization.
      try { collected = await collect(c, ownEmails); }
      catch (e) {
        if (!['GITLAB_PERMISSION', 'GITLAB_HTTP', 'PROFILE_RESPONSE'].includes(e.message)) throw e;
        const cfg = await config(repo);
        collected = { profiles: [{ name: settings.get().username || c.user.username, installationId: palette.actor(cfg?.owner),
          emails: ownEmails, style: palette.sanitize(settings.get().profileStyle, c.owner), user: c.user,
          isOwner: c.owner, role: roleName(c.owner, c.accessLevel) }], documents: new Map(), snippets: [] };
      }
      const result = { ...view(c, collected.profiles), style: palette.sanitize(collected.adopt?.style || settings.get().profileStyle, c.owner) };
      return { at: now(), revision, public: result, ...collected };
    }).then(value => {
      if (offline() || revision !== members.revision() || generation !== epoch) throw new Error('GITLAB_CHANGED');
      if (value.adopt) settings.set({ profileStyle: value.adopt.style, profileStyleRemoteVersion: value.adopt.revision });
      snapshots.set(repo, value);
      while (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
      return value.public;
    }).finally(() => { if (jobs.get(repo)?.promise === job) jobs.delete(repo); });
    jobs.set(repo, { promise: job, revision, epoch: generation }); return job;
  }
  return {
    clear, state,
    /** The locally saved look, without any account: what the registry presence may carry. */
    localStyle: () => palette.sanitize(settings.get().profileStyle),
    async save(repo, value, publish = false) {
      if (!value || typeof value !== 'object') throw new Error('PROFILE_STYLE');
      const restricted = palette.red(value.color || palette.defaults().color) || value.pulse === true;
      let style = { ...value, image: normalizeImage(value.image || '', nativeImage) };
      if (!publish && !restricted) {
        style = palette.sanitize(style); settings.set({ profileStyle: style, profileStyleSavedAt: now(), profileStyleLocalDirty: true }, { strict: true }); clear(); return { style, published: false };
      }
      if (offline()) throw new Error('GITLAB_OFFLINE');
      const result = await members.withAccount(repo, async c => {
        if (restricted && !c.owner) throw new Error('PROFILE_OWNER_REQUIRED');
        style = palette.sanitize(style, c.owner);
        if (!publish) return { style, published: false };
        if (c.provider === 'github') throw new Error('PROFILE_SHARING_UNSUPPORTED');
        const name = settings.get().username || c.user.username;
        if (!validName(name)) throw new Error('PROFILE_NAME');
        const [cfg, ownEmails, rows] = await Promise.all([config(repo), emails(c), listing(c)]);
        const content = JSON.stringify({ version: 1, name: name.trim(), installationId: palette.actor(cfg?.owner), emails: ownEmails, style });
        // Use a fresh, server-authenticated list; never overwrite an arbitrary ID from IPC/cache.
        const found = rows.filter(x => x.title === TITLE && x.file_name === FILE && x.project_id === c.project.id &&
          x.author?.id === c.user.id && Number.isSafeInteger(x.id) && x.id > 0).sort((a,b) => b.id-a.id)[0];
        const body = { title: TITLE, visibility: 'private', files: [{ ...(found ? { action: 'update' } : {}), file_path: FILE, content }] };
        const saved = (await c.call(found ? 'PUT' : 'POST', `/projects/${c.project.id}/snippets` + (found ? '/' + found.id : ''), body)).data;
        if (saved?.author?.id !== c.user.id || saved.project_id !== c.project.id || !Number.isSafeInteger(saved.id)) throw new Error('PROFILE_RESPONSE');
        const read = (await c.call('GET', `/projects/${c.project.id}/snippets/${saved.id}/raw`, undefined, true)).data;
        if (read !== content) throw new Error('PROFILE_READBACK');
        return { style, published: true, revision: `${c.project.id}:${saved.id}:${saved.updated_at}` };
      });
      settings.set({ profileStyle: result.style, profileStyleSavedAt: now(), profileStyleLocalDirty: !result.published,
        ...(result.revision ? { profileStyleRemoteVersion: result.revision } : {}) }, { strict: true }); clear(); return result;
    },
    async resolve(repo, input) {
      if (!Array.isArray(input) || input.length > 100 || input.some(x => typeof x !== 'string' || x.length > 254)) throw new Error('PROFILE_EMAILS');
      if (offline()) return {};
      let data;
      try { data = await state(repo); } catch { return {}; }
      const out = { authors: {}, profiles: {} }, byHash = new Map();
      for (const p of data.profiles || []) for (const key of p.emails) {
        if (!byHash.has(key)) byHash.set(key, p);
        else if (byHash.get(key)?.user.id !== p.user.id) byHash.set(key, null); // ambiguous author: retain original
      }
      for (const email of input) {
        const p = byHash.get(hash(email));
        if (p) {
          const { emails: omitted, ...publicProfile } = p, key = String(p.user.id);
          out.authors[email.trim().toLowerCase()] = key;
          out.profiles[key] = publicProfile;
        }
      }
      return out;
    },
  };
}
module.exports = { createManager, hash, roleName, TITLE, FILE };
