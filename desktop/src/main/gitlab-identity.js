'use strict';

// An account's server-authenticated snippet binds installations to its numeric
// GitLab ID. Nicknames, email prefixes and unverified registry fields never do.
// Identity publication contains no appearance, email addresses or file contents.
const TITLE = 'GitConnector identity v1', FILE = 'gitconnector-identity.json';
const PROFILE_TITLE = 'GitConnector profile v1', PROFILE_FILE = 'gitconnector-profile.json';
const actor = owner => /#([a-f0-9]{8,64})$/i.exec(String(owner || ''))?.[1].toLowerCase() || '';
const validActor = value => typeof value === 'string' && /^[a-f0-9]{8,64}$/.test(value);
const validUser = value => Number.isSafeInteger(value?.id) && value.id > 0 && /^[\w.-]{1,255}$/.test(value.username || '');
const fail = () => { throw new Error('GITLAB_IDENTITY'); };

function createDirectory({ config, offline = () => false, now = Date.now }) {
  const listings = new Map(), documents = new Map(), publications = new Map(), jobs = new Map();
  let generation = 0;
  const keyFor = c => JSON.stringify([c.project.id, c.user.id, c.authRevision, c.location]);
  const bound = map => { while (map.size > 32) map.delete(map.keys().next().value); };
  const clear = () => { generation++; listings.clear(); documents.clear(); publications.clear(); jobs.clear(); };
  function guard(epoch) { if (offline() || epoch !== generation) fail(); }
  async function rows(c) {
    const key = keyFor(c), old = listings.get(key);
    if (old && now() - old.at < 60000) return old.rows;
    const epoch = generation, out = [];
    for (let page = 1; page <= 10; page++) {
      guard(epoch);
      const result = (await c.call('GET', `/projects/${c.project.id}/snippets?per_page=100&page=${page}`)).data;
      guard(epoch);
      if (!Array.isArray(result)) fail();
      for (const row of result) {
        if (row.project_id !== c.project.id || !Number.isSafeInteger(row.id) || row.id <= 0 || !validUser(row.author)) continue;
        if (row.title === TITLE && row.file_name === FILE || row.title === PROFILE_TITLE && row.file_name === PROFILE_FILE) {
          out.push({ id: row.id, title: row.title, file_name: row.file_name, project_id: c.project.id,
            author: { id: row.author.id, username: row.author.username },
            updated_at: typeof row.updated_at === 'string' ? row.updated_at.slice(0, 80) : '' });
        }
      }
      if (result.length < 100) break;
      if (page === 10) fail();
    }
    out.sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || b.id - a.id);
    listings.set(key, { at: now(), rows: out }); bound(listings); return out;
  }
  async function installation(c, row) {
    const key = JSON.stringify([keyFor(c), row.id, row.author.id, row.updated_at]);
    if (documents.has(key)) return documents.get(key);
    const epoch = generation;
    const raw = (await c.call('GET', `/projects/${c.project.id}/snippets/${row.id}/raw`, undefined, true)).data;
    guard(epoch);
    let value;
    try { if (typeof raw === 'string' && raw.length <= (row.title === TITLE ? 4096 : 400000)) value = JSON.parse(raw); } catch {}
    const result = value?.version === 1 && validActor(value.installationId) ? value.installationId : null;
    documents.set(key, result); while (documents.size > 256) documents.delete(documents.keys().next().value);
    return result;
  }
  async function announce(repo, c) {
    const installationId = actor((await config(repo))?.owner);
    if (!installationId || offline()) return false;
    const key = JSON.stringify([keyFor(c), installationId]);
    if (publications.has(key) && now() - publications.get(key) < 86400000) return true;
    if (jobs.has(key)) return jobs.get(key);
    if (jobs.size >= 8) return false;
    const epoch = generation;
    const job = (async () => {
      const list = await rows(c); guard(epoch);
      for (const row of list.filter(row => row.title === TITLE && row.author.id === c.user.id).slice(0, 64)) {
        if (await installation(c, row) === installationId) {
          guard(epoch); publications.set(key, now()); bound(publications); return true;
        }
      }
      const content = JSON.stringify({ version: 1, installationId });
      guard(epoch);
      const saved = (await c.call('POST', `/projects/${c.project.id}/snippets`, {
        title: TITLE, visibility: 'private', files: [{ file_path: FILE, content }],
      })).data;
      guard(epoch);
      if (saved?.author?.id !== c.user.id || saved.project_id !== c.project.id || !Number.isSafeInteger(saved.id) || saved.id <= 0) fail();
      const read = (await c.call('GET', `/projects/${c.project.id}/snippets/${saved.id}/raw`, undefined, true)).data;
      guard(epoch); if (read !== content) fail();
      publications.set(key, now()); bound(publications); listings.delete(keyFor(c));
      return true;
    })().finally(() => { if (jobs.get(key) === job) jobs.delete(key); });
    jobs.set(key, job); return job;
  }
  async function resolve(repo, c, members) {
    const epoch = generation;
    await announce(repo, c); guard(epoch);
    const allowed = new Map((members || []).filter(validUser).map(user => [user.id, { id: user.id, username: user.username }]));
    allowed.set(c.user.id, { id: c.user.id, username: c.user.username });
    // The roster refresh is also the explicit freshness boundary for new peers.
    // Reuse immutable documents, but do not hide a newly registered installation
    // behind the background announcement's cached listing.
    listings.delete(keyFor(c));
    const selected = (await rows(c)).filter(row => allowed.has(row.author.id)).slice(0, 128), claims = new Map();
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, selected.length) }, async () => {
      while (next < selected.length) {
        const row = selected[next++], installationId = await installation(c, row); guard(epoch);
        if (!installationId) continue;
        if (!claims.has(installationId)) claims.set(installationId, new Set());
        claims.get(installationId).add(row.author.id);
      }
    }));
    guard(epoch);
    const identities = {}, ambiguous = [];
    for (const [installationId, users] of claims) {
      if (users.size === 1) identities[installationId] = allowed.get([...users][0]);
      else ambiguous.push(installationId);
    }
    return { identities, ambiguous };
  }
  return { announce, resolve, clear };
}
module.exports = { createDirectory, actor, TITLE, FILE };
