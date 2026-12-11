#!/usr/bin/env node
'use strict';

// Entirely injected API and encrypted test vaults: no real network or membership changes.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { EventEmitter } = require('events');
const { createManager, createVault, projectPath, createRemoteResolver, request } = require(process.env.GC_TEST_MEMBERS_MODULE || '../src/main/gitlab-members');
const REPO = 'demo-repository';
const OWNER = 'DemoDisplayName#installation';
const TOKEN = 'fixture-account-token';
const RAW = 'synthetic-private-server-body';
let passed = 0, failed = 0;
async function test(name, run) {
  try { await run(); passed++; console.log('  ✓ ' + name); }
  catch (error) { failed++; console.error('  ✗ ' + name + ' [' + (/^GITLAB_[A-Z_]+$/.test(error.message) ? error.message : error.code || error.name) + ']'); }
}
function fixture(identities) {
  const state = {
    time: 1000000, offline: false, remote: 'https://gitlab.com/demo-team/demo-project',
    location: 'demo-team/demo-project', actor: { id: 11, username: 'public-owner' },
    projectId: 101, personalOwner: 11, group: false, actorRole: 50,
    target: { id: 22, username: 'public-teammate', access_level: 30 },
    direct: true, removed: false, retained: false, deleteStatus: 204,
    fingerprint: 'snapshot-1', snapshotOk: true, retireOk: true,
    vault: { token: TOKEN, links: {}, pending: {} }, calls: [], events: [],
  };
  const vault = {
    get: () => structuredClone(state.vault),
    set: value => { state.events.push('vault'); state.vault = structuredClone(value); },
  };
  const api = async (method, endpoint, token) => {
    state.calls.push({ method, endpoint, token }); state.events.push(method + ' ' + endpoint);
    if (state.onApi) await state.onApi(method, endpoint, token);
    if (endpoint === '/user') return { status: 200, data: { ...state.actor, email: 'demo@example.test', privateToken: RAW } };
    if (endpoint === '/projects/' + encodeURIComponent(state.location)) return { status: 200, data: {
      id: state.projectId, path_with_namespace: state.location, visibility: state.visibility || 'private',
      owner: { id: state.personalOwner }, namespace: { kind: state.group ? 'group' : 'user' }, privateToken: RAW,
    } };
    if (endpoint === `/projects/${state.projectId}/members/all/${state.actor.id}`) return {
      status: 200, data: { id: state.actor.id, access_level: state.actorRole },
    };
    if (endpoint.startsWith(`/projects/${state.projectId}/members/all?`)) return {
      status: 200, data: state.effectiveMembers || [{ ...state.actor, access_level: state.actorRole }, state.target],
    };
    if (endpoint.startsWith(`/projects/${state.projectId}/members?`)) return {
      status: 200, data: state.memberList || [state.actor, state.target],
    };
    if (method === 'DELETE') {
      assert.equal(endpoint, `/projects/${state.projectId}/members/${state.target.id}`);
      assert(state.vault.pending[String(state.projectId)], 'intent must persist before DELETE');
      if (state.deleteError) throw new Error(state.deleteError);
      if (state.deleteStatus === 204) state.removed = true;
      return { status: state.deleteStatus, data: null };
    }
    if (endpoint === `/projects/${state.projectId}/members/${state.target.id}`) return {
      status: state.direct && !state.removed ? 200 : 404,
      data: state.direct && !state.removed ? { ...state.target, privateToken: RAW, email: 'demo@example.test' } : null,
    };
    if (endpoint === `/projects/${state.projectId}/members/all/${state.target.id}`) return {
      status: state.retained || !state.removed ? 200 : 404,
      data: state.retained || !state.removed ? { ...state.target } : null,
    };
    throw new Error('Unrecognized injected endpoint');
  };
  const manager = createManager({ vault, api, identities, remote: async () => state.remote, offline: () => state.offline,
    credential: async () => { state.events.push('credential'); if (state.onCredential) await state.onCredential(); return state.credential || TOKEN; },
    now: () => state.time,
    snapshot: async (repo, owner, emptyOnly) => {
      state.events.push('snapshot');
      if (state.onSnapshot) await state.onSnapshot();
      return { ok: state.snapshotOk, owner, fingerprint: state.fingerprint, emptyOnly, paths: ['src/demo.ts'] };
    },
    retire: async (repo, plan, emptyOnly) => {
      state.events.push('retire');
      state.retired = { repo, plan: structuredClone(plan), emptyOnly };
      if (state.onRetire) await state.onRetire();
      return { ok: state.retireOk };
    },
  });
  return { state, manager, vault };
}
const deletes = state => state.calls.filter(call => call.method === 'DELETE');
async function prepared(f, emptyOnly = false) {
  return f.manager.prepare(REPO, OWNER, f.state.target.id, emptyOnly);
}
async function confirmed(f, emptyOnly = false) {
  const first = await prepared(f, emptyOnly);
  return f.manager.confirm(REPO, first.challenge);
}
async function denied(operation, code) {
  await assert.rejects(async () => operation(), error => error.message === 'GITLAB_' + code);
}

const base = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
fs.mkdirSync(base, { recursive: true });
const temporary = fs.mkdtempSync(path.join(base, 'gitlab-members-test-'));
(async () => {
  await test('verified identity lookup is independent of manual links and grants no management rights', async () => {
    const f = fixture({ resolve: async (_repo, c, roster) => {
      assert.equal(c.user.id, 11); assert(!('token' in c)); assert(roster.some(user => user.id === 22));
      return { identities: { abcdef12: { id: 22, username: 'public-teammate' } }, ambiguous: [] };
    }, clear() {}, announce: async () => true });
    f.state.personalOwner = 99; f.state.actorRole = 30;
    const result = await f.manager.state(REPO);
    assert.equal(result.identities.abcdef12.id, 22); assert.deepEqual(result.links, {}); assert(!result.canManage);
    await denied(() => f.manager.prepare(REPO, OWNER, 22), 'OWNER_REQUIRED');
  });
  await test('slow identity registration cannot hold an authenticated Sync or agent proof', async () => {
    let release, entered = false;
    const waiting = new Promise(resolve => { release = resolve; });
    const f = fixture({ announce: async () => { entered = true; await waiting; }, clear() {}, resolve: async () => ({identities:{},ambiguous:[]}) });
    let timer;
    try {
      const value = await Promise.race([f.manager.withAccount(REPO, async () => 'verified'),
        new Promise(resolve => { timer = setTimeout(() => resolve('held-by-identity'), 1000); })]);
      assert.equal(value, 'verified'); assert(entered);
    } finally { clearTimeout(timer); release(); }
  });
  await test('identity API restrictions preserve account state while cancellation invalidates the request', async () => {
    let rejected = 'GITLAB_PERMISSION';
    const f = fixture({ resolve: async () => { throw Error(rejected); }, clear() {}, announce: async () => true });
    const result = await f.manager.state(REPO);
    assert(result.connected && result.identityUnavailable); assert.deepEqual(result.identities, {});
    rejected = 'GITLAB_CHANGED'; await denied(() => f.manager.state(REPO), 'CHANGED');
  });
  await test('project roster includes effective members for non-owners without granting removal authority', async () => {
    const f = fixture(); f.state.personalOwner = 99; f.state.actorRole = 30;
    f.state.effectiveMembers = [{ id: 99, username: 'project-owner', access_level: 50 }, f.state.target];
    const result = await f.manager.state(REPO);
    assert.equal(result.connected, true); assert.equal(result.canManage, false);
    assert.equal(result.projectMembers.length, 2); assert.equal(result.members.length, 0);
    assert.equal(result.rosterUnavailable, false); assert(result.rosterCheckedAt);
    assert(!JSON.stringify(result).includes(TOKEN)); assert(!JSON.stringify(result).includes(RAW));
    await denied(() => f.manager.prepare(REPO, OWNER, f.state.target.id), 'OWNER_REQUIRED');
  });
  await test('restricted roster stays unknown while valid account and authority remain separate', async () => {
    const f = fixture(); f.state.onApi = async (_method, endpoint) => {
      if (endpoint.includes('/members/all?')) throw new Error('GITLAB_PERMISSION');
    };
    const result = await f.manager.state(REPO);
    assert.equal(result.connected, true); assert.equal(result.rosterUnavailable, true);
    assert.deepEqual(result.projectMembers, []); assert.equal(result.rosterCheckedAt, null);
    f.state.onApi = async (_method, endpoint) => { if (endpoint.includes('/members/all?')) throw new Error('GITLAB_AUTH'); };
    await denied(() => f.manager.state(REPO), 'AUTH');
  });
  await test('existing Git sign-in is reused only through the explicit account action', async () => {
    const f = fixture(); f.state.vault.token = '';
    assert.equal((await f.manager.state(REPO)).connected, false);
    assert(!f.state.events.includes('credential'));
    const r = await f.manager.reuse(REPO); assert(r.connected); assert.equal(r.user.id,11);
    assert.equal(f.state.vault.token,''); assert.equal(f.state.vault.credentialSource,true); assert(f.state.events.includes('credential'));
    assert(!JSON.stringify(r).includes(TOKEN));
    f.state.credential='fixture-refreshed-credential'; f.state.calls=[];
    assert((await f.manager.state(REPO)).connected);
    assert(f.state.calls.every(x=>x.token==='fixture-refreshed-credential'));
    assert.equal(f.state.vault.token,'');
  });
  await test('reuse never persists an insufficient credential or races an offline transition', async () => {
    const f = fixture(); f.state.vault.token = '';
    f.state.onApi = async () => { throw new Error('GITLAB_PERMISSION'); };
    await denied(()=>f.manager.reuse(REPO),'PERMISSION'); assert.equal(f.state.vault.token,'');
    f.state.onApi = null; f.state.onCredential = async () => { f.state.offline = true; };
    await denied(()=>f.manager.reuse(REPO),'OFFLINE'); assert.equal(f.state.vault.token,'');
  });
  await test('changed remote during helper reuse cannot authorize another project', async () => {
    const f = fixture(); f.state.vault.token = '';
    f.state.onCredential = async () => { f.state.remote='https://gitlab.com/other/project'; };
    await denied(()=>f.manager.reuse(REPO),'CHANGED'); assert.equal(f.state.vault.token,'');
  });
  await test('supported remote formats pin the exact GitLab host and nested project', () => {
    for (const remote of ['https://gitlab.com/demo-team/demo-project.git', 'git@gitlab.com:demo-team/demo-project.git',
      'ssh://git@gitlab.com/demo-team/demo-project', 'https://gitlab.com/demo-team/subgroup/demo-project']) {
      assert.equal(projectPath(remote), remote.includes('/subgroup/') ? 'demo-team/subgroup/demo-project' : 'demo-team/demo-project');
    }
    for (const remote of ['https://gitlab.com.invalid/demo/team', 'https://gitlab.com@invalid.test/demo/team',
      'https://invalid.test/demo/team', 'http://gitlab.com/demo/team', 'file:///demo/team',
      'https://gitlab.com/demo/../team', 'https://gitlab.com/demo/%2e%2e/team',
      'https://gitlab.com:443/demo/team', 'https://gitlab.com/demo/team?token=value']) {
      assert.throws(() => projectPath(remote), /GITLAB_UNSUPPORTED_HOST/);
    }
  });
  await test('a registry admin nickname never grants GitLab ownership', async () => {
    const f = fixture(); f.state.personalOwner = 33; f.state.actorRole = 40;
    await denied(() => f.manager.prepare(REPO, 'admin-owner-nickname', 22), 'OWNER_REQUIRED');
    assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
  });
  await test('an authoritative group owner is allowed but a group maintainer is not', async () => {
    const f = fixture(); f.state.group = true; f.state.personalOwner = 0;
    assert((await prepared(f)).challenge);
    f.state.actorRole = 40;
    await denied(() => prepared(f), 'OWNER_REQUIRED');
  });
  await test('both confirmations are required and each challenge is single-use', async () => {
    const f = fixture(), first = await prepared(f);
    await denied(() => f.manager.execute(REPO, first.challenge), 'CONFIRMATION');
    const second = f.manager.confirm(REPO, first.challenge);
    await denied(() => Promise.resolve(f.manager.confirm(REPO, first.challenge)), 'CONFIRMATION');
    const result = await f.manager.execute(REPO, second.challenge);
    assert(result.removed && result.cleaned);
    await denied(() => f.manager.execute(REPO, second.challenge), 'CONFIRMATION');
    assert.equal(deletes(f.state).length, 1);
  });
  await test('challenge cannot be used for another repository', async () => {
    const f = fixture(), second = await confirmed(f);
    await denied(() => f.manager.execute('another-demo-repository', second.challenge), 'CONFIRMATION');
    assert.equal(deletes(f.state).length, 0);
  });
  await test('concurrent execute calls can consume a confirmed challenge only once', async () => {
    const f = fixture(), second = await confirmed(f);
    const results = await Promise.allSettled([f.manager.execute(REPO, second.challenge), f.manager.execute(REPO, second.challenge)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected' && result.reason.message === 'GITLAB_CONFIRMATION').length, 1);
    assert.equal(deletes(f.state).length, 1);
  });
  await test('expired confirmation cannot delete membership', async () => {
    const f = fixture(), second = await confirmed(f); f.state.time += 120001;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CONFIRMATION');
    assert.equal(deletes(f.state).length, 0);
  });
  await test('the first dialog also expires and expired challenges release the bounded queue', async () => {
    const f = fixture();
    for (let index = 0; index < 32; index++) await prepared(f);
    await denied(() => prepared(f), 'LIMIT');
    f.state.time += 120001;
    assert((await prepared(f)).challenge); assert.equal(deletes(f.state).length, 0);
  });
  await test('offline mode blocks network calls and invalidates confirmation', async () => {
    const f = fixture(), second = await confirmed(f), count = f.state.calls.length;
    f.state.offline = true;
    await denied(() => f.manager.execute(REPO, second.challenge), 'OFFLINE');
    assert.equal(f.state.calls.length, count); f.state.offline = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CONFIRMATION');
  });
  await test('going offline during an API wait prevents DELETE and retirement', async () => {
    const f = fixture(), second = await confirmed(f);
    f.state.onApi = async () => { f.state.offline = true; };
    await denied(() => f.manager.execute(REPO, second.challenge), 'OFFLINE');
    assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
  });
  await test('a changed remote or authenticated account invalidates the confirmed plan', async () => {
    for (const change of ['remote', 'account']) {
      const f = fixture(), second = await confirmed(f);
      if (change === 'remote') f.state.remote = 'https://gitlab.com/demo-team/other-project.git';
      else { f.state.actor = { id: 33, username: 'other-owner' }; f.state.personalOwner = 33; }
      await assert.rejects(() => f.manager.execute(REPO, second.challenge));
      assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
    }
  });
  await test('snapshot changes after confirmation prevent deleting access', async () => {
    const f = fixture(), second = await confirmed(f); f.state.fingerprint = 'renewed-work';
    await denied(() => f.manager.execute(REPO, second.challenge), 'CHANGED');
    assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
  });
  await test('self, owner-level and inherited membership cannot be selected', async () => {
    const self = fixture(); await denied(() => self.manager.prepare(REPO, OWNER, 11), 'TARGET');
    const owner = fixture(); owner.state.target.access_level = 50;
    await denied(() => prepared(owner), 'TARGET');
    const inherited = fixture(); inherited.state.direct = false;
    await denied(() => prepared(inherited), 'INHERITED');
    for (const f of [self, owner, inherited]) { assert.equal(deletes(f.state).length, 0); assert(!f.state.retired); }
  });
  await test('target promotion or username change after confirmation blocks DELETE', async () => {
    for (const change of ['owner', 'username']) {
      const f = fixture(), second = await confirmed(f);
      if (change === 'owner') f.state.target.access_level = 50; else f.state.target.username = 'renamed-teammate';
      await assert.rejects(() => f.manager.execute(REPO, second.challenge));
      assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
    }
  });
  await test('DELETE and effective-access absence are verified before lock cleanup', async () => {
    const f = fixture(), second = await confirmed(f);
    const result = await f.manager.execute(REPO, second.challenge);
    const removedAt = f.state.events.indexOf('DELETE /projects/101/members/22');
    const verifiedAt = f.state.events.indexOf('GET /projects/101/members/all/22');
    assert(removedAt >= 0 && verifiedAt > removedAt && f.state.events.indexOf('retire') > verifiedAt);
    assert(result.removed && result.cleaned); assert.deepEqual(f.state.vault.pending, {});
  });
  await test('a hidden-project 404 is not proof after the actor loses Owner rights', async () => {
    const f = fixture(), second = await confirmed(f);
    f.state.onApi = async (method, endpoint) => {
      if (endpoint === '/projects/101/members/all/22') { f.state.personalOwner = 33; f.state.actorRole = 40; }
    };
    await denied(() => f.manager.execute(REPO, second.challenge), 'OWNER_REQUIRED');
    assert.equal(f.state.retired, undefined); assert(f.state.vault.pending['101']);
  });
  await test('cleanup retry re-verifies continuing project authority after an absent member response', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    f.state.retired = null; f.state.retireOk = true;
    f.state.onApi = async (method, endpoint) => {
      if (endpoint === '/projects/101/members/all/22') { f.state.personalOwner = 33; f.state.actorRole = 40; }
    };
    await denied(() => f.manager.retryCleanup(REPO), 'OWNER_REQUIRED');
    assert.equal(f.state.retired, null); assert.equal(deletes(f.state).length, 1);
  });
  await test('membership uses the configured coordination remote rather than assuming origin', async () => {
    const commands = [];
    const resolve = createRemoteResolver({ getConfig: async () => ({remote:'team'}), runGit: async (repo, argv) => {
      commands.push(argv); return {code:0,stdout:argv.includes('--push')?'git@gitlab.com:demo-team/demo-project.git':'https://gitlab.com/demo-team/demo-project.git'};
    }});
    assert.equal(await resolve(REPO), 'https://gitlab.com/demo-team/demo-project.git');
    assert(commands.length === 2 && commands.every(argv => argv.at(-1) === 'team'));
  });
  await test('a divergent push project or multi-URL mirror cannot authorize member management', async () => {
    for (const push of ['git@gitlab.com:other-team/other-project.git','git@gitlab.com:demo-team/demo-project.git\ngit@gitlab.com:demo-team/demo-project.git']) {
      const resolve = createRemoteResolver({getConfig:async()=>({remote:'team'}),runGit:async(repo,argv)=>({code:0,stdout:argv.includes('--push')?push:'https://gitlab.com/demo-team/demo-project.git'})});
      await denied(() => resolve(REPO), 'REMOTE_MISMATCH');
    }
  });
  await test('a malformed remote name is rejected before a Git subprocess runs', async () => {
    let commands = 0; const resolve = createRemoteResolver({getConfig:async()=>({remote:'--unsafe'}),runGit:async()=>{commands++;}});
    await denied(() => resolve(REPO), 'REMOTE'); assert.equal(commands,0);
  });
  await test('unverified DELETE outcome retains recovery intent and never retires locks', async () => {
    const f = fixture(), second = await confirmed(f); f.state.deleteStatus = 200;
    await denied(() => f.manager.execute(REPO, second.challenge), 'REMOVE_UNVERIFIED');
    assert(f.state.vault.pending['101']); assert(!f.state.retired);
  });
  await test('inherited effective access retained after direct removal forbids cleanup', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retained = true;
    await denied(() => f.manager.execute(REPO, second.challenge), 'ACCESS_REMAINS');
    assert(f.state.removed && f.state.vault.pending['101']); assert(!f.state.retired);
    await denied(() => f.manager.retryCleanup(REPO), 'ACCESS_REMAINS'); assert(!f.state.retired);
  });
  await test('failed cleanup retries the original intent without another DELETE', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    const original = structuredClone(f.state.vault.pending['101']);
    f.state.retireOk = true;
    assert((await f.manager.retryCleanup(REPO)).cleaned);
    assert.equal(deletes(f.state).length, 1); assert.deepEqual(f.state.retired.plan, original.plan);
    assert.deepEqual(f.state.vault.pending, {});
  });
  await test('recovery intent is bound to the original authenticated owner account', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    delete f.state.retired;
    f.state.actor = { id: 33, username: 'new-owner' }; f.state.personalOwner = 33;
    await denied(() => f.manager.retryCleanup(REPO), 'NO_PENDING');
    assert(!f.state.retired); assert(f.state.vault.pending['101']);
  });
  await test('successful recovery removes the retired local identity link', async () => {
    const f = fixture(); f.state.vault.links['101'] = { [OWNER]: { id: 22, username: 'public-teammate' } };
    const second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    f.state.retireOk = true;
    assert((await f.manager.retryCleanup(REPO)).cleaned);
    assert.equal(f.state.vault.links['101'][OWNER], undefined);
  });
  await test('a conflicting locally verified identity link requires explicit relinking', async () => {
    const f = fixture(); f.state.vault.links['101'] = { [OWNER]: { id: 44, username: 'other-teammate' } };
    await denied(() => prepared(f), 'CHANGED'); assert.equal(deletes(f.state).length, 0);
    assert.deepEqual(await f.manager.link(REPO, OWNER, 22), { id: 22, username: 'public-teammate' });
    assert((await prepared(f)).challenge);
  });
  await test('disconnect during snapshot preparation prevents DELETE', async () => {
    const f = fixture(), second = await confirmed(f);
    f.state.onSnapshot = async () => { f.manager.disconnect(); };
    await denied(() => f.manager.execute(REPO, second.challenge), 'CHANGED');
    assert.equal(deletes(f.state).length, 0); assert(!f.state.retired); assert.equal(f.state.vault.token, '');
  });
  await test('reconnect during a membership API wait invalidates the old authorization', async () => {
    const f = fixture(), second = await confirmed(f);
    f.state.onApi = async (method, endpoint) => {
      if (endpoint === '/projects/101/members/22') {
        f.state.onApi = null; await f.manager.connect(REPO, 'replacement-fixture-token');
      }
    };
    await denied(() => f.manager.execute(REPO, second.challenge), 'CHANGED');
    assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
    assert.equal(f.state.vault.token, 'replacement-fixture-token');
  });
  await test('disconnect after DELETE but before effective-access readback prevents cleanup', async () => {
    const f = fixture(), second = await confirmed(f);
    f.state.onApi = async (method, endpoint) => {
      if (endpoint === '/projects/101/members/all/22') f.manager.disconnect();
    };
    await denied(() => f.manager.execute(REPO, second.challenge), 'CHANGED');
    assert.equal(deletes(f.state).length, 1); assert(!f.state.retired);
    assert(f.state.vault.pending['101']); assert.equal(f.state.vault.token, '');
  });
  await test('retry never resurrects a credential disconnected during cleanup', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    f.state.retireOk = true; f.state.onRetire = async () => { f.manager.disconnect(); };
    await assert.rejects(() => f.manager.retryCleanup(REPO));
    assert.equal(f.state.vault.token, ''); assert(f.state.vault.pending['101']);
  });
  await test('pending recovery cannot be overwritten by a different removal target', async () => {
    const f = fixture(), second = await confirmed(f); f.state.retireOk = false;
    await denied(() => f.manager.execute(REPO, second.challenge), 'CLEANUP_PENDING');
    f.state.target = { id: 44, username: 'other-teammate', access_level: 30 }; f.state.removed = false;
    await denied(() => prepared(f), 'CLEANUP_PENDING');
    assert.equal(f.state.vault.pending['101'].user.id, 22);
  });
  await test('unknown DELETE outcome can recover only after access is confirmed absent', async () => {
    const f = fixture(), second = await confirmed(f); f.state.deleteError = 'GITLAB_NETWORK';
    await assert.rejects(() => f.manager.execute(REPO, second.challenge));
    assert(f.state.vault.pending['101']); assert(!f.state.retired);
    f.state.removed = true;
    assert((await f.manager.retryCleanup(REPO)).cleaned); assert.equal(deletes(f.state).length, 1);
  });
  await test('public repository removal reports that anonymous read access remains', async () => {
    const f = fixture(); f.state.visibility = 'public'; const second = await confirmed(f);
    assert(second.publicReadRemains);
    assert((await f.manager.execute(REPO, second.challenge)).publicReadRemains);
  });
  await test('registry-only empty-row cleanup needs both confirmations but never DELETE', async () => {
    const f = fixture(), second = await confirmed(f, true);
    const result = await f.manager.execute(REPO, second.challenge);
    assert(!result.removed && result.cleaned); assert.equal(deletes(f.state).length, 0);
    assert.equal(f.state.retired.emptyOnly, true);
  });
  await test('renderer results contain only public IDs and never saved credentials or raw API fields', async () => {
    const f = fixture();
    const results = [await f.manager.connect(REPO, TOKEN), await f.manager.state(REPO), await prepared(f)];
    const serialized = JSON.stringify(results);
    assert(!serialized.includes(TOKEN)); assert(!serialized.includes(RAW)); assert(!serialized.includes('demo@example.test'));
    assert(serialized.includes('public-owner') && serialized.includes('public-teammate'));
  });
  await test('raw transport adapter errors are never returned as server diagnostics', async () => {
    const f = fixture(); f.state.onApi = async () => { throw new Error(RAW + TOKEN); };
    await denied(() => f.manager.state(REPO), 'NETWORK');
  });
  await test('malformed target roles fail closed instead of treating unknown access as removable', async () => {
    for (const role of [undefined, null, '50', -1, 100, NaN]) {
      const f = fixture(); f.state.target.access_level = role;
      await assert.rejects(() => prepared(f));
      assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
    }
  });
  await test('malformed group ownership cannot grant permission by type coercion', async () => {
    const f = fixture(); f.state.group = true; f.state.personalOwner = 0; f.state.actorRole = '50';
    await assert.rejects(() => prepared(f)); assert.equal(deletes(f.state).length, 0);
  });
  await test('member dropdown excludes owner, self and malformed role records', async () => {
    const f = fixture(); f.state.memberList = [
      { id: 11, username: 'public-owner', access_level: 50 },
      { id: 33, username: 'another-owner', access_level: 50 },
      { id: 44, username: 'invalid-role', access_level: -1 },
      { id: 55, username: 'missing-role' }, f.state.target,
    ];
    assert.deepEqual((await f.manager.state(REPO)).members, [{ id: 22, username: 'public-teammate' }]);
  });
  await test('unbounded membership pagination fails closed without removing anyone', async () => {
    const f = fixture(); f.state.memberList = Array.from({ length: 100 }, (_, index) => ({
      id: 1000 + index, username: 'demo-' + index, access_level: 30,
    }));
    await denied(() => f.manager.state(REPO), 'LIMIT');
    assert.equal(f.state.calls.filter(call => call.endpoint.startsWith('/projects/101/members?')).length, 20);
    assert.equal(deletes(f.state).length, 0);
  });
  await test('malformed authenticated IDs or mismatched project paths fail before membership actions', async () => {
    for (const kind of ['actor', 'project', 'path']) {
      const f = fixture();
      if (kind === 'actor') f.state.actor.id = '11';
      if (kind === 'project') f.state.projectId = '101';
      if (kind === 'path') f.state.remote = 'https://gitlab.com/demo-team/different-project';
      await assert.rejects(() => prepared(f)); assert.equal(deletes(f.state).length, 0); assert(!f.state.retired);
    }
  });
  await test('unsupported remote hosts and invalid credential input never reach an API', async () => {
    const f = fixture(); f.state.remote = 'https://gitlab.com.invalid/demo-team/demo-project';
    await denied(() => f.manager.state(REPO), 'UNSUPPORTED_HOST');
    assert.equal(f.state.calls.length, 0);
    for (const token of ['', 'short', 'with space', 'line\nbreak', 'x'.repeat(2049)]) {
      await denied(() => f.manager.connect(REPO, token), 'TOKEN');
    }
    assert.equal(f.state.calls.length, 0);
  });
  await test('publisher environment credentials are never used as account authentication', async () => {
    const previous = { GITLAB_DIST_TOKEN: process.env.GITLAB_DIST_TOKEN, GITLAB_DIST_READ_TOKEN: process.env.GITLAB_DIST_READ_TOKEN };
    try {
      process.env.GITLAB_DIST_TOKEN = 'synthetic-publisher-token'; process.env.GITLAB_DIST_READ_TOKEN = 'synthetic-publisher-read-token';
      const f = fixture(); f.state.vault.token = '';
      assert.deepEqual(await f.manager.state(REPO), { connected: false });
      await denied(() => prepared(f), 'CONNECT'); assert.equal(f.state.calls.length, 0);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  function storage(overrides = {}) {
    const key = crypto.randomBytes(32);
    return { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'os_crypt',
      encryptString(value) { const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
        return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]); },
      decryptString(buffer) { const decipher = crypto.createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12));
        decipher.setAuthTag(buffer.subarray(-16)); return Buffer.concat([decipher.update(buffer.subarray(12, -16)), decipher.final()]).toString('utf8'); },
      ...overrides };
  }
  await test('credential vault denies unavailable encryption and the basic_text backend', () => {
    for (const backend of [storage({ isEncryptionAvailable: () => false }), storage({ getSelectedStorageBackend: () => 'basic_text' })]) {
      const vault = createVault(temporary, backend);
      assert.throws(() => vault.get(), /GITLAB_ENCRYPTION/);
      assert.throws(() => vault.set({ token: TOKEN, links: {}, pending: {} }), /GITLAB_ENCRYPTION/);
    }
    assert(!fs.existsSync(path.join(temporary, 'gitlab-account.enc')));
  });
  await test('credential vault persists encrypted bytes and returns detached copies', () => {
    const backend = storage(), vault = createVault(temporary, backend);
    vault.set({ token: TOKEN, links: {}, pending: {} });
    assert(!fs.readFileSync(path.join(temporary, 'gitlab-account.enc')).includes(Buffer.from(TOKEN)));
    const copy = vault.get(); copy.token = 'mutated'; assert.equal(vault.get().token, TOKEN);
    assert.equal(createVault(temporary, backend).get().token, TOKEN);
  });

  async function transport(status, body, work) {
    const original = https.request;
    const calls = [];
    https.request = (options, callback) => {
      calls.push(options); const req = new EventEmitter(); req.destroy = () => {};
      req.end = () => queueMicrotask(() => {
        const res = new EventEmitter(); res.statusCode = status; res.destroy = () => {};
        callback(res); if (body) res.emit('data', Buffer.from(body)); res.emit('end');
      });
      return req;
    };
    try { await work(calls); } finally { https.request = original; }
  }
  await test('HTTP transport sends credentials only to the pinned host and never follows redirects', async () => {
    await transport(302, RAW, async calls => {
      await denied(() => request('GET', '/user', TOKEN), 'HTTP');
      assert.equal(calls.length, 1); assert.equal(calls[0].hostname, 'gitlab.com'); assert.equal(calls[0].port, 443);
      assert.equal(calls[0].headers.Authorization, 'Bearer ' + TOKEN); assert.equal(calls[0].path, '/api/v4/user');
    });
  });
  await test('HTTP errors never echo server bodies and absent access stays an explicit 404', async () => {
    for (const [status, code] of [[401, 'AUTH'], [403, 'PERMISSION'], [500, 'HTTP']]) {
      await transport(status, RAW + TOKEN, async () => { await denied(() => request('DELETE', '/projects/101/members/22', TOKEN), code); });
    }
    await transport(404, RAW, async () => assert.deepEqual(await request('GET', '/projects/101/members/all/22', TOKEN), { status: 404, data: null }));
    await transport(200, RAW, async () => { await denied(() => request('GET', '/user', TOKEN), 'RESPONSE'); });
  });
  await test('oversized API responses are rejected with a bounded diagnostic', async () => {
    await transport(200, 'x'.repeat(1024 * 1024 + 1), async () => { await denied(() => request('GET', '/user', TOKEN), 'RESPONSE_LIMIT'); });
  });
  await test('network failures and timeouts never expose transport error text', async () => {
    const original = https.request, timeout = global.setTimeout, clear = global.clearTimeout;
    try {
      https.request = () => {
        const req = new EventEmitter(); req.destroy = () => {};
        req.end = () => queueMicrotask(() => req.emit('error', new Error(RAW + TOKEN)));
        return req;
      };
      await denied(() => request('GET', '/user', TOKEN), 'NETWORK');
      https.request = () => { const req = new EventEmitter(); req.destroy = () => {}; req.end = () => {}; return req; };
      global.setTimeout = callback => { queueMicrotask(callback); return {}; };
      global.clearTimeout = () => {};
      await denied(() => request('GET', '/user', TOKEN), 'TIMEOUT');
    } finally { https.request = original; global.setTimeout = timeout; global.clearTimeout = clear; }
  });

  console.log(`gitlab-members: ${passed} passed; ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch(() => { console.error('gitlab-members test infrastructure failed'); process.exitCode = 1; })
  .finally(() => {
    if (path.dirname(temporary) !== base || !path.basename(temporary).startsWith('gitlab-members-test-')) throw new Error('Unsafe fixture cleanup');
    fs.rmSync(temporary, { recursive: true, force: true });
  });
