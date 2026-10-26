'use strict';

// Synthetic identities/tokens only. Browser, clock, provider and vault are injected.
const assert = require('assert/strict');
const path = require('path');
const http = require('http'),crypto=require('crypto');
const {createLoopback}=require(path.join(process.env.GC_TEST_ACCOUNT_ROOT || path.resolve(__dirname,'../src/main'),'oauth-loopback'));
const { createManager, createTokens, createRemote, location, tokenRecord, validId, request } = require(path.join(process.env.GC_TEST_ACCOUNT_ROOT || path.resolve(__dirname, '../src/main'), 'account-auth'));
const { createManager: membership } = require(process.env.GC_TEST_MEMBERS_MODULE || '../src/main/gitlab-members');
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  ✓ ' + name); }
  catch (e) { failed++; console.error('  ✗ ' + name + ' [' + (/^(ACCOUNT|GITLAB)_/.test(e.message) ? e.message : e.code || e.name) + ']'); }
}
const rejects = (work, code) => assert.rejects(work, { message: 'ACCOUNT_' + code });
const fresh = () => ({ access_token: 'synthetic-new-access', token_type: 'Bearer', refresh_token: 'synthetic-refresh-next', expires_in: 7200 });
const local=(url,headers={})=>new Promise((resolve,reject)=>{const req=http.get(url,{headers},res=>{let body='';res.on('data',part=>{body+=part;});res.on('end',()=>resolve({status:res.statusCode,body,headers:res.headers}));});req.on('error',reject);req.setTimeout(2000,()=>req.destroy());});
function fixture(provider = 'gitlab') {
  const s = { time: 100000, offline: false, target: { provider, path: 'demo-team/demo-project' }, calls: [], opened: [],
    store: { token: '', links: {}, pending: {} }, settings: { gitOAuthClientIds: { gitlab: 'demo-public-client', github: 'demo-github-client' } },
    user: { id: 11, login: 'demo-owner' }, project: { id: 101, full_name: 'demo-team/demo-project', private: true,
      owner: { id: 11, type: 'User' }, permissions: { admin: true, push: true } }, result: fresh() };
  const vault = { get: () => structuredClone(s.store), set: v => { s.store = structuredClone(v); } };
  s.clients={...s.settings.gitOAuthClientIds};
  const post = async (p, endpoint, values, token, signal) => {
    s.calls.push({ p, endpoint, values, token, signal });
    if (s.onPost) { const result = await s.onPost(p, endpoint, values, token, signal); if (result !== undefined) return result; }
    if (endpoint.endsWith('/authorize_device') || endpoint.endsWith('/device/code')) return {
      device_code: 'synthetic-device-secret', user_code: 'DEMO-CODE', expires_in: 300, interval: 5,
      verification_uri: p === 'gitlab' ? 'https://gitlab.com/oauth/device' : 'https://github.com/login/device',
    };
    if (endpoint.endsWith('/token') || endpoint.endsWith('/access_token')) return s.result;
    if (endpoint === '/user') return s.user;
    if (endpoint.startsWith('/repos/')) return s.project;
    if (endpoint.startsWith('/user/memberships/')) return s.org;
    throw new Error('unexpected fixture request');
  };
  const members = membership({ vault, offline: () => s.offline,
    remote: async () => 'https://gitlab.com/' + s.target.path,
    api: async (_, endpoint) => {
      if (s.onMember) await s.onMember(endpoint);
      if (endpoint === '/user') return { data: { id: 11, username: 'demo-owner' } };
      if (endpoint.startsWith('/projects/demo-team')) return { data: { id: 101, path_with_namespace: s.target.path,
        ...(s.omitOwner ? {} : {owner:{id:11}}),namespace:{kind:s.namespaceKind||'user',full_path:s.namespaceLogin||'demo-owner'} } };
      if (endpoint.endsWith('/members/all/11')) return { data: { id: 11, access_level: 40 } };
      if (endpoint.includes('/members?')) return { data: [] };
      throw new Error('unexpected fixture membership');
    } });
  const tokens = createTokens({ vault, offline: () => s.offline, post, now: () => s.time });
  const manager = createManager({ members, vault, tokens, remote: async () => ({ ...s.target }), offline: () => s.offline,
    loopback:async options=>{s.callbackState=options.state;s.receiverClosed=false;let used=false;return {redirectUri:'http://127.0.0.1:43123/',
      take:()=>s.callbackPending?null:used?{error:'EXPIRED'}:(used=true,{code:'synthetic-authorization-code'}),close:()=>{s.receiverClosed=true;}};},
    clients:s.clients, settings: { get: () => s.settings, set: value => { s.settings = { ...s.settings, ...value }; } }, post, now: () => s.time,
    openExternal: async url => { s.opened.push(url); if (s.browserError) throw new Error('synthetic OS detail'); } });
  return { s, vault, tokens, manager, members, post };
}
async function start(f) { const result = await f.manager.begin('demo-repo', f.s.target.provider); f.s.time += 5000; return result; }
(async () => {
  await test('only canonical HTTPS/SSH GitLab and GitHub projects are accepted', () => {
    for (const url of ['https://gitlab.com/demo/team.git', 'git@gitlab.com:demo/team.git', 'ssh://git@github.com/demo/team.git']) assert.ok(location(url));
    for (const url of ['https://gitlab.com.evil.test/demo/team', 'https://gitlab.com:demo/team', 'http://github.com/demo/team',
      Object.assign(new URL('https://github.com/demo/team'), { username: 'demo-user', password: 'synthetic-value' }).href,
      'https://github.com/demo/team?x=y', 'https://gitlab.com/demo/../team', 'https://github.com/demo/team/extra']) assert.throws(() => location(url));
  });
  await test('fetch/push destinations must match before authorization', async () => {
    const remote = createRemote({ getConfig: async () => ({}), runGit: async (_, args) => ({ code: 0,
      stdout: args.includes('--push') ? 'https://github.com/demo/other' : 'https://github.com/demo/team' }) });
    await rejects(() => remote('demo-repo'), 'REMOTE');
  });
  await test('description does not touch browser or credential/API storage', async () => {
    const f = fixture(); assert.equal((await f.manager.describe('demo-repo')).provider, 'gitlab');
    assert.equal(f.s.calls.length, 0); assert.equal(f.s.opened.length, 0);
  });
  await test('missing client ID gives setup, never fake browser success', async () => {
    const f = fixture(); f.s.clients.gitlab=''; assert.equal((await f.manager.describe('demo-repo')).configured.gitlab, false);
    await rejects(() => start(f), 'CONFIG'); assert.equal(f.s.opened.length, 0);
  });
  await test('public IDs validated; known personal-token prefixes rejected', () => {
    assert.ok(validId('demo-public-client')); assert.equal(validId('glpat-synthetic-value'), false);
    assert.equal(validId('github_pat_synthetic'), false); assert.equal(validId('invalid\nclient'), false);
  });
  await test('ordinary users cannot register or replace the publisher OAuth client', async () => {
    const f = fixture(); assert.equal(f.manager.registration,undefined);assert.equal(f.manager.configure,undefined);
    f.s.settings.gitOAuthClientIds.gitlab='untrusted-local-application';
    await start(f);assert.equal(new URL(f.s.opened[0]).searchParams.get('client_id'),'demo-public-client');
  });
  await test('wrong provider cannot receive credentials from this repository', async () => {
    const f = fixture(); await rejects(() => f.manager.begin('demo-repo', 'github'), 'PROVIDER'); assert.equal(f.s.calls.length, 0);
  });
  await test('GitLab opens browser PKCE authorization; no code or secret reaches UI', async () => {
    const f = fixture(), result = await start(f);
    assert.deepEqual(Object.keys(result).sort(), ['attempt', 'expiresIn', 'flow']);assert.equal(result.flow,'browser');
    const url=new URL(f.s.opened[0]);assert.equal(url.origin+url.pathname,'https://gitlab.com/oauth/authorize');
    assert.equal(url.searchParams.get('scope'),'api');assert.equal(url.searchParams.get('state'),f.s.callbackState);
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');assert.equal(f.s.calls.length,0);assert.equal(f.s.store.token,'');
    assert.ok(!JSON.stringify(result).includes('synthetic-authorization-code'));
  });
  await test('malicious response URI is never opened', async () => {
    const f = fixture('github'); f.s.onPost = async () => ({ device_code: 'synthetic-device', user_code: 'DEMO-CODE', expires_in: 300, verification_uri: 'https://evil.test/' });
    await rejects(() => start(f), 'RESPONSE'); assert.equal(f.s.opened.length, 0);
  });
  await test('browser launch rejection is actionable and cleans active attempt', async () => {
    const f = fixture(); f.s.browserError = true; await rejects(() => start(f), 'BROWSER');
    f.s.browserError = false; assert.ok((await start(f)).attempt);
  });
  await test('GitLab API role is checked before storing OAuth credentials', async () => {
    const f = fixture(), a = await start(f); const result = await f.manager.poll('demo-repo', a.attempt);
    assert.equal(result.connected, true); assert.equal(f.s.store.token, 'synthetic-new-access');
    assert.equal(f.s.store.oauth.refreshToken, 'synthetic-refresh-next'); assert.equal((await f.manager.state('demo-repo')).isOwner, true);
    assert.ok(!JSON.stringify(result).includes('synthetic-new-access'));
  });
  await test('OAuth scope alone never bypasses missing repository API rights', async () => {
    const f = fixture(), a = await start(f); f.s.onMember = () => { throw new Error('GITLAB_PERMISSION'); };
    await assert.rejects(() => f.manager.poll('demo-repo', a.attempt), { message: 'GITLAB_PERMISSION' }); assert.equal(f.s.store.token, '');
  });
  await test('verified personal namespace owner works even if project owner property is omitted', async () => {
    const f=fixture();f.s.omitOwner=true;const a=await start(f);await f.manager.poll('demo-repo',a.attempt);
    assert.equal((await f.manager.state('demo-repo')).isOwner,true);
    f.s.namespaceKind='group';assert.equal((await f.manager.state('demo-repo')).isOwner,false);
    f.s.namespaceKind='user';f.s.namespaceLogin='different-owner';assert.equal((await f.manager.state('demo-repo')).isOwner,false);
  });
  await test('polling interval respected; pending and slowdown do not report success', async () => {
    const f = fixture('github'), a = await f.manager.begin('demo-repo', 'github');
    assert.deepEqual(await f.manager.poll('demo-repo', a.attempt), { pending: true }); assert.equal(f.s.calls.length, 1);
    f.s.time += 5000; f.s.result = { error: 'slow_down' }; await f.manager.poll('demo-repo', a.attempt);
    const count = f.s.calls.length; f.s.time += 5000; await f.manager.poll('demo-repo', a.attempt); assert.equal(f.s.calls.length, count);
    f.s.time += 5000; f.s.result = { error: 'authorization_pending' }; assert.deepEqual(await f.manager.poll('demo-repo', a.attempt), { pending: true });
    assert.equal(f.s.store.token, '');
  });
  await test('cancel and foreign attempt cannot complete authorization', async () => {
    const f = fixture(), a = await start(f); await rejects(() => f.manager.poll('other-repo', a.attempt), 'CANCELLED');
    f.manager.cancel(); await rejects(() => f.manager.poll('demo-repo', a.attempt), 'CANCELLED'); assert.equal(f.s.store.token, '');
  });
  await test('late token response after cancellation cannot persist credentials', async () => {
    const f = fixture(), a = await start(f); f.s.onPost = async (_, endpoint) => { if (endpoint === '/oauth/token') f.manager.cancel(); };
    await rejects(() => f.manager.poll('demo-repo', a.attempt), 'CANCELLED'); assert.equal(f.s.store.token, '');
  });
  await test('cancel during final membership validation cannot persist credentials', async () => {
    const f = fixture(), a = await start(f); f.s.onMember = endpoint => { if (endpoint.endsWith('/members/all/11')) f.manager.cancel(); };
    await assert.rejects(() => f.manager.poll('demo-repo', a.attempt)); assert.equal(f.s.store.token, '');
  });
  await test('repository change during token exchange fails closed', async () => {
    const f = fixture(), a = await start(f); f.s.onPost = async (_, endpoint) => { if (endpoint === '/oauth/token') f.s.target.path = 'demo-team/other-project'; };
    await rejects(() => f.manager.poll('demo-repo', a.attempt), 'CHANGED'); assert.equal(f.s.store.token, '');
  });
  await test('offline rejects sign-in and account checks without network', async () => {
    const f = fixture(); f.s.offline = true;
    await rejects(() => start(f), 'OFFLINE'); await rejects(() => f.manager.describe('demo-repo'), 'OFFLINE');
    await rejects(() => f.manager.state('demo-repo'), 'OFFLINE'); assert.equal(f.s.calls.length, 0);
  });
  await test('expired, denied and malformed token responses never connect', async () => {
    for (const [result, code] of [[{ error: 'access_denied' }, 'DENIED'], [{ error: 'expired_token' }, 'EXPIRED'], [{ ...fresh(), access_token: 'bad\ntoken' }, 'RESPONSE']]) {
      const f = fixture(), a = await start(f); f.s.result = result;
      await rejects(() => f.manager.poll('demo-repo', a.attempt), code); assert.equal(f.s.store.token, '');
    }
  });
  await test('GitHub has real browser login and fresh personal-owner verification', async () => {
    const f = fixture('github'), a = await start(f); await f.manager.poll('demo-repo', a.attempt);
    assert.equal(f.s.opened[0], 'https://github.com/login/device'); const state = await f.manager.state('demo-repo');
    assert.equal(state.provider, 'github'); assert.equal(state.isOwner, true); assert.equal(state.canManage, false);
    assert.equal(f.s.store.token, ''); assert.equal(f.s.store.oauthAccounts.github.token, 'synthetic-new-access');
  });
  await test('GitHub repository admin alone is not owner; organization owner needs active API membership', async () => {
    const f = fixture('github'), a = await start(f); f.s.project.owner = { id: 22, type: 'Organization' };
    f.s.org = { state: 'active', role: 'member', user: { id: 11 }, organization: { id: 22 } };
    await f.manager.poll('demo-repo', a.attempt); assert.equal((await f.manager.state('demo-repo')).isOwner, false);
    f.s.org.role = 'admin'; assert.equal((await f.manager.state('demo-repo')).isOwner, true);
    f.s.org.state = 'pending'; assert.equal((await f.manager.state('demo-repo')).isOwner, false);
  });
  await test('refresh requests coalesce and remain out of UI and public settings', async () => {
    const f = fixture(); f.s.store = { ...f.s.store, ...tokenRecord(fresh(), 'demo-public-client', () => 0) }; f.s.time = 7200000;
    const values = await Promise.all([f.tokens.token('gitlab'), f.tokens.token('gitlab')]);
    assert.equal(values[0], values[1]); assert.equal(f.s.calls.length, 1); assert.equal(f.s.settings.gitOAuthClientIds.gitlab, 'demo-public-client');
  });
  await test('late refresh cannot resurrect a disconnected account', async () => {
    const f = fixture(); f.s.store = { ...f.s.store, ...tokenRecord(fresh(), 'demo-public-client', () => 0) }; f.s.time = 7200000;
    f.s.onPost = async () => { f.s.store.token = ''; f.s.store.oauth = null; };
    await rejects(() => f.tokens.token('gitlab'), 'CHANGED'); assert.equal(f.s.store.token, '');
  });
  await test('project metadata updates cannot discard a rotated refresh token', async () => {
    const f = fixture(); f.s.store = { ...f.s.store, ...tokenRecord(fresh(), 'demo-public-client', () => 0) }; f.s.time = 7200000;
    f.s.onPost = async () => { f.s.store.links.other = { projectId: 303 }; f.s.store.pending.other = { requested: true }; };
    assert.equal(await f.tokens.token('gitlab'), fresh().access_token);
    assert.equal(f.s.store.oauth.refreshToken, fresh().refresh_token);
    assert.equal(f.s.store.links.other.projectId, 303); assert.equal(f.s.store.pending.other.requested, true);
    f.s.time += 7200000; await f.tokens.token('gitlab');
    assert.equal(f.s.calls.at(-1).values.refresh_token, fresh().refresh_token);
  });
  await test('other provider changes and role metadata survive refresh', async () => {
    const f = fixture('github'); f.s.store.oauthAccounts = { github: { ...tokenRecord(fresh(), 'demo-public-client', () => 0), role: 'member' } }; f.s.time = 7200000;
    f.s.onPost = async () => { f.s.store.token = 'synthetic-other-provider'; f.s.store.oauthAccounts.github.role = 'admin'; };
    await f.tokens.token('github');
    assert.equal(f.s.store.token, 'synthetic-other-provider'); assert.equal(f.s.store.oauthAccounts.github.role, 'admin');
  });
  await test('transient refresh error is not an expired-login verdict', async () => {
    const f = fixture(); f.s.store = { ...f.s.store, ...tokenRecord(fresh(), 'demo-public-client', () => 0) }; f.s.time = 7200000;
    f.s.result = { error: 'temporarily_unavailable' }; await rejects(() => f.tokens.token('gitlab'), 'NETWORK');
    f.s.result = fresh(); assert.equal(await f.tokens.token('gitlab'), fresh().access_token);
    f.s.time += 7200000; f.s.result = { error: 'invalid_grant' }; await rejects(() => f.tokens.token('gitlab'), 'EXPIRED');
  });
  await test('offline roundtrip invalidates an in-flight refresh even after returning online', async () => {
    const f = fixture(); f.s.store = { ...f.s.store, ...tokenRecord(fresh(), 'demo-public-client', () => 0) }; f.s.time = 7200000;
    f.s.onPost = async () => { f.s.offline = true; f.manager.cancel(); f.s.offline = false; };
    await rejects(() => f.tokens.token('gitlab'), 'CHANGED');
  });
  await test('new API request has no arbitrary endpoint/host capability', () => {
    for (const [p, endpoint] of [['evil', '/oauth/token'], ['github', '/repos/demo/team/contents/secret'], ['gitlab', 'https://evil.test/oauth/token'], ['github', '/user?token=bad']]) assert.throws(() => request(p, endpoint, null, 'synthetic-token'));
  });
  await test('PKCE exchange is bound to its random verifier and waits for the browser', async()=>{
    const f=fixture();f.s.callbackPending=true;const begun=await start(f);
    assert.deepEqual(await f.manager.poll('demo-repo',begun.attempt),{pending:true});assert.equal(f.s.calls.length,0);
    f.s.callbackPending=false;await f.manager.poll('demo-repo',begun.attempt);
    const values=f.s.calls[0].values,url=new URL(f.s.opened[0]);
    assert.equal(values.grant_type,'authorization_code');assert.equal(values.redirect_uri,url.searchParams.get('redirect_uri'));
    assert.equal(crypto.createHash('sha256').update(values.code_verifier).digest('base64url'),url.searchParams.get('code_challenge'));
    assert.equal(f.s.receiverClosed,true);assert(!JSON.stringify(begun).includes(values.code_verifier));
  });
  await test('loopback listener binds only an ephemeral IPv4 localhost port', async()=>{
    const c=new AbortController(),receiver=await createLoopback({state:'a'.repeat(64),signal:c.signal});
    try{const url=new URL(receiver.redirectUri);assert.equal(url.hostname,'127.0.0.1');assert.ok(Number(url.port)>0);assert.equal(receiver.take(),null);}finally{receiver.close();}
  });
  await test('loopback rejects wrong state and hostile Host without consuming confirmation', async()=>{
    const state='a'.repeat(64),receiver=await createLoopback({state,signal:new AbortController().signal});
    try{
      assert.equal((await local(receiver.redirectUri+'?state='+'b'.repeat(64)+'&code=synthetic-code')).status,403);
      assert.equal((await local(receiver.redirectUri+'?state='+state+'&code=synthetic-code',{Host:'evil.test'})).status,404);
      assert.equal(receiver.take(),null);
    }finally{receiver.close();}
  });
  await test('loopback rejects duplicate, missing and oversized authorization parameters', async()=>{
    const state='a'.repeat(64),receiver=await createLoopback({state,signal:new AbortController().signal});
    try{
      for(const query of ['?state='+state+'&code=synthetic-code&code=other-code','?state='+state,'?state='+state+'&code='+'x'.repeat(2100)])assert.equal((await local(receiver.redirectUri+query)).status,400);
      assert.equal(receiver.take(),null);
    }finally{receiver.close();}
  });
  await test('loopback consumes a valid callback once and never echoes its code', async()=>{
    const state='a'.repeat(64),receiver=await createLoopback({state,signal:new AbortController().signal});
    try{
      const response=await local(receiver.redirectUri+'?state='+state+'&code=synthetic-private-code');
      assert.equal(response.status,200);assert(!response.body.includes('synthetic-private-code'));assert(!response.body.includes(state));
      assert.equal(response.headers['cache-control'],'no-store');assert.equal(response.headers['referrer-policy'],'no-referrer');
      assert.deepEqual(receiver.take(),{code:'synthetic-private-code'});assert.deepEqual(receiver.take(),{error:'EXPIRED'});
    }finally{receiver.close();}
  });
  await test('browser denial returns a typed cancellation without echoing provider details', async()=>{
    const state='a'.repeat(64),receiver=await createLoopback({state,signal:new AbortController().signal});
    try{
      const response=await local(receiver.redirectUri+'?state='+state+'&error=access_denied&error_description=synthetic-private-detail');
      assert.equal(response.status,200);assert(!response.body.includes('synthetic-private-detail'));assert.deepEqual(receiver.take(),{error:'DENIED'});
    }finally{receiver.close();}
  });
  await test('abort closes the loopback socket and discards pending authorization', async()=>{
    const c=new AbortController(),receiver=await createLoopback({state:'a'.repeat(64),signal:c.signal});
    c.abort();assert.deepEqual(receiver.take(),{error:'CANCELLED'});await assert.rejects(()=>local(receiver.redirectUri));receiver.close();
  });
  await test('timeout closes the loopback socket instead of leaving a background server', async()=>{
    const receiver=await createLoopback({state:'a'.repeat(64),signal:new AbortController().signal,lifetimeMs:20});
    await new Promise(resolve=>setTimeout(resolve,45));assert.deepEqual(receiver.take(),{error:'EXPIRED'});await assert.rejects(()=>local(receiver.redirectUri));receiver.close();
  });
  await test('already-cancelled authorization never starts a listener',async()=>{
    const c=new AbortController();c.abort();await rejects(()=>createLoopback({state:'a'.repeat(64),signal:c.signal}),'CANCELLED');
  });
  console.log(`ACCOUNT AUTH: ${passed} passed, ${failed} failed`); if (failed) process.exitCode = 1;
})().catch(() => { console.error('ACCOUNT AUTH: runner failed'); process.exitCode = 1; });
