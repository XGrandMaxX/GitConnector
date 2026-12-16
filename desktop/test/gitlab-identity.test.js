'use strict';
const assert = require('assert/strict');
const { createDirectory, TITLE, FILE } = require(process.env.GC_TEST_IDENTITY_MODULE || '../src/main/gitlab-identity');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
function fixture() {
  const state = { rows: [], raw: new Map(), next: 100, posts: [], offline: false, time: 1000,
    owner: 'CustomDisplay#abcdef12', reads: 0, onCall: null, events: [], eventQueries: [] };
  const directory = createDirectory({ config: async () => ({ owner: state.owner }), offline: () => state.offline, now: () => state.time });
  const context = (id, username) => ({ user: { id, username }, project: { id: 20 }, location: 'demo/project', authRevision: 1,
    call: async (method, endpoint, body) => {
      if (state.onCall) await state.onCall(method, endpoint);
      if (state.offline) throw Error('GITLAB_OFFLINE');
      if (endpoint.startsWith('/projects/20/snippets?')) return { data: structuredClone(state.rows) };
      if (endpoint.startsWith('/projects/20/events?')) {
        state.eventQueries.push(endpoint);
        return { data: /page=1(?:&|$)/.test(endpoint) ? structuredClone(state.events) : [] };
      }
      if (method === 'POST') {
        const row = { id: state.next++, title: body.title, file_name: body.files[0].file_path, project_id: 20,
          author: { id, username }, updated_at: '2026-01-01' };
        state.rows.push(row); state.raw.set(row.id, body.files[0].content); state.posts.push(body);
        return { data: structuredClone(row) };
      }
      const raw = /^\/projects\/20\/snippets\/(\d+)\/raw$/.exec(endpoint);
      if (raw) { state.reads++; return { data: state.raw.get(Number(raw[1])) }; }
      throw Error('Unexpected synthetic endpoint');
    } });
  const add = (user, installationId, profile = false, extra = {}) => {
    const row = { id: state.next++, title: profile ? 'GitConnector profile v1' : TITLE,
      file_name: profile ? 'gitconnector-profile.json' : FILE, project_id: 20, author: user, updated_at: '2026-01-01' };
    state.rows.push(row); state.raw.set(row.id, JSON.stringify({ version: 1, installationId, ...extra })); return row;
  };
  return { state, directory, context, add };
}
(async () => {
  let f = fixture(), c = f.context(1, 'api-self'), peer = { id: 2, username: 'api-peer' };
  f.add(peer, 'abcdef34');
  let result = await f.directory.resolve('demo', c, [peer]);
  check(result.identities.abcdef34.id === 2, 'custom nickname maps to server-authenticated account without appearance publication');
  check(result.identities.abcdef34.username === 'api-peer', 'login comes from the fresh numeric member ID');
  check(f.state.posts.length === 1, 'confirmed account automatically publishes one installation binding');
  const document = JSON.parse(f.state.posts[0].files[0].content);
  check(Object.keys(document).sort().join(',') === 'installationId,version', 'automatic publication contains no styling, names, email or token');
  check(f.state.posts[0].visibility === 'private', 'identity metadata uses project-private visibility');
  f.state.owner = 'RenamedDisplay#abcdef12';
  await f.directory.announce('demo', c);
  check(f.state.posts.length === 1, 'nickname changes do not create a new account or identity document');
  result = await f.directory.resolve('demo', c, [{ ...peer, username: 'new-api-login' }]);
  check(result.identities.abcdef34.id === 2 && result.identities.abcdef34.username === 'new-api-login', 'GitLab login rename preserves numeric identity');
  result = await f.directory.resolve('demo', c, []);
  check(!result.identities.abcdef34, 'revoked membership is filtered even while snippet data is cached');

  f = fixture(); c = f.context(1, 'api-self');
  f.add(peer, 'abcdef34', true, { name: 'Unrelated display name', user: { id: 1 }, isOwner: true });
  result = await f.directory.resolve('demo', c, [peer]);
  check(result.identities.abcdef34.id === 2, 'legacy profile links use API author, never user fields in its body');
  check(!('isOwner' in result.identities.abcdef34), 'identity binding cannot grant role or removal authority');
  f.add({ id: 3, username: 'other-api-user' }, 'abcdef34'); f.directory.clear();
  result = await f.directory.resolve('demo', c, [peer, { id: 3, username: 'other-api-user' }]);
  check(!result.identities.abcdef34 && result.ambiguous.includes('abcdef34'), 'conflicting account claims never pick the first nickname or profile');

  f = fixture(); c = f.context(1, 'api-self');
  const foreign = f.add(peer, 'abcdef34'); foreign.project_id = 99;
  f.add(peer, 'not-an-installation');
  result = await f.directory.resolve('demo', c, [peer]);
  check(!result.identities.abcdef34 && !result.identities['not-an-installation'], 'foreign projects and invalid installation identifiers do not bind');

  f = fixture(); c = f.context(1, 'api-self');
  await Promise.all([f.directory.announce('demo', c), f.directory.announce('demo', c), f.directory.announce('demo', c)]);
  check(f.state.posts.length === 1, 'concurrent confirmations share one registration');
  f.state.owner = 'SecondDevice#abcdef56'; await f.directory.announce('demo', c);
  result = await f.directory.resolve('demo', c, []);
  check(result.identities.abcdef12.id === 1 && result.identities.abcdef56.id === 1, 'a second device preserves the first device binding');

  f = fixture(); c = f.context(1, 'api-self'); f.state.offline = true;
  check(await f.directory.announce('demo', c) === false && !f.state.posts.length, 'Offline never starts identity publication');
  f.state.offline = false;
  let release, entered;
  const blocked = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  f.state.onCall = async (method, endpoint) => { if (method === 'GET' && endpoint.includes('/snippets?')) { entered(); await blocked; } };
  const pending = f.directory.announce('demo', c); const rejected = assert.rejects(pending, /GITLAB_IDENTITY/);
  await started; f.directory.clear(); release(); await rejected;
  check(f.state.posts.length === 0, 'account invalidation cancels an in-flight binding before publication');
  f = fixture(); c = f.context(1,'api-self');
  await f.directory.resolve('demo',c,[]);
  f.add(peer,'abcdef34');
  result = await f.directory.resolve('demo',c,[peer]);
  check(result.identities.abcdef34.id === 2,'a newly registered peer is visible on refresh without waiting for listing-cache expiry');
  // An installation that never signed in to GitLab is still tied to the account whose
  // pushes published its heartbeats; ghost keys from the same account fold into one person.
  f = fixture(); c = f.context(1, 'api-self');
  const push = (user, title, ref = 'claude-connector') => ({ author_id: user, push_data: { ref_type: 'branch', ref, commit_title: title } });
  f.state.events = [push(2, 'connector: presence peer@HOST#e17e2cfd'), push(2, 'connector: presence peer@HOST'),
    push(3, 'connector: presence shared#abcdef99'), push(2, 'connector: presence shared#abcdef99'),
    push(3, 'connector: presence other#abcdef77', 'main')];
  result = await f.directory.resolve('demo', c, [peer, { id: 3, username: 'third' }], [
    { owner: 'peer@HOST#e17e2cfd', at: '' }, { owner: 'peer@HOST', at: '' }, { owner: 'shared#abcdef99', at: '' },
    { owner: 'other#abcdef77', at: '' }, { owner: 'gone#abcdef55', at: new Date(f.state.time).toISOString() }]);
  check(result.owners['peer@HOST#e17e2cfd'].id === 2 && result.owners['peer@HOST'].id === 2, 'push log ties every heartbeat key to the pushing account');
  check(!result.owners['shared#abcdef99'] && !result.owners['other#abcdef77'], 'two pushers or another branch never link an owner');
  check(f.state.eventQueries.some(q => /after=.*&before=/.test(q)), 'an owner missing from recent pushes is looked up on the day it last wrote');
  console.log('ALL PASS: GitLab identity ' + checks + ' checks');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
