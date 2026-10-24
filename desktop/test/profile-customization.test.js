'use strict';
const assert = require('assert/strict');
const path = require('path');
const source = process.env.GC_TEST_PROFILE_ROOT || path.resolve(__dirname, '../src');
const P = require(path.join(source, 'renderer/profile-style'));
const { createManager, hash, TITLE, FILE } = require(path.join(source, 'main/profile-manager'));
const { dimensions, normalizeImage } = require(path.join(source, 'main/profile-images'));
const { createReader } = require(path.join(source, 'main/gitlab-credential'));
let passed = 0;
const test = async (name, run) => { await run(); passed++; console.log('PASS ' + name); };
const denied = (work, code) => assert.rejects(work, e => e.message === code);
function fixture() {
  const s = { offline: false, owner: true, revision: 0, cfg: { username: 'DemoDisplay', profileStyle: P.defaults() },
    calls: [], writes: [], rows: [], raw: new Map(), failReadback: false, time: 100000 };
  const user = { id: 10, username: 'demo-owner' }, project = { id: 20, visibility: 'private' };
  const api = async (method, endpoint, body, raw) => {
    if (s.offline) throw new Error('GITLAB_OFFLINE');
    s.calls.push({ method, endpoint, body, raw });
    if (s.onCall) await s.onCall(method, endpoint);
    if (endpoint === '/user/emails') return { data: [{ email: 'author@example.test', confirmed_at: '2026-01-01' }, { email: 'unverified@example.test', confirmed_at: null }] };
    if (endpoint.startsWith('/projects/20/snippets?')) return { data: s.rows };
    if (method === 'POST' || method === 'PUT') {
      s.writes.push(body); const id = method === 'POST' ? 50 : Number(endpoint.split('/').pop());
      const row = { id, title: TITLE, file_name: FILE, author: user, project_id: 20, visibility: 'private', updated_at: '2026-01-01' };
      s.rows = [row]; s.raw.set(id, body.files[0].content); return { data: row };
    }
    const rawId = /^\/projects\/20\/snippets\/(\d+)\/raw$/.exec(endpoint);
    if (rawId) return { data: s.failReadback ? '{}' : s.raw.get(Number(rawId[1])) };
    const memberId = /^\/projects\/20\/members\/all\/(\d+)$/.exec(endpoint);
    if (memberId) return { data: { id: Number(memberId[1]), access_level: Number(memberId[1]) === 10 && s.owner ? 50 : 30 } };
    throw new Error('UNEXPECTED_FIXTURE_REQUEST');
  };
  const members = { revision: () => s.revision, withAccount: async (repo, work) => {
    if (s.offline) throw new Error('GITLAB_OFFLINE');
    const revision = s.revision;
    const result = await work({ user, project, repo, provider: s.provider, location: 'demo/project', owner: s.owner, ownerId: s.owner ? 10 : 99, accessLevel: s.owner ? 50 : 30, call: api });
    if (s.offline || revision !== s.revision) throw new Error('GITLAB_CHANGED');
    return result;
  } };
  const settings = { get: () => s.cfg, set: patch => { s.cfg = { ...s.cfg, ...patch }; } };
  const manager = createManager({ members, settings, config: async () => ({ owner: 'Demo#abcdef12' }), offline: () => s.offline, now: () => s.time,
    nativeImage: { createFromBuffer: () => { throw new Error('UNEXPECTED_DECODER'); } } });
  return { s, manager };
}
(async () => {
  await test('all red hues including dark and pale variants are owner-only', () => {
    for (const color of ['#ff0000','#110505','#ffdddd','#ff1166','#aa2201','#f0e0e1','#fffefe','#020101','#010000']) {
      assert(P.red(color)); assert.notEqual(P.sanitize({ color }, false).color, color);
      assert.equal(P.sanitize({ color }, true).color, color);
    }
    for (const color of ['#11bbcc','#bb00ff','#44aa66','#808080']) assert(!P.red(color));
    assert(!P.sanitize({ pulse: true }, false).pulse); assert(P.sanitize({ pulse: true }, true).pulse);
  });
  await test('CSS, SVG and external URLs cannot become a style capability', () => {
    const p = P.sanitize({ color: 'url(https://example.invalid)', background: 'red;display:none', frame: '<img>', image: 'data:image/svg+xml;base64,AAAA', width: 999, radius: -9 });
    assert.equal(p.image, ''); assert.equal(p.width, 5); assert.equal(p.radius, 0); assert.equal(p.frame, 'solid');
  });
  await test('contrast correction keeps nicknames readable on every app theme', () => {
    for (const bg of ['#1e222a','#ffffff','#fff9fc']) for (const color of ['#111111','#fefefe','#ff0000','#6288db']) {
      assert(/^#[a-f0-9]{6}$/i.test(P.contrast(color, bg)));
    }
    assert.notEqual(P.contrast('#fefefe', '#ffffff'), '#fefefe');
  });
  await test('image limits are checked before the native decoder', () => {
    let decoded = false;
    const decoder = { createFromBuffer() { decoded = true; throw new Error('DECODER'); } };
    for (const uri of ['file:///avatar.png','https://example.invalid/a.png','data:image/svg+xml;base64,AAAA','data:image/png;base64,AAAA']) assert.throws(() => normalizeImage(uri, decoder), /PROFILE_IMAGE/);
    const bytes = Buffer.alloc(33); Buffer.from([137,80,78,71,13,10,26,10]).copy(bytes); bytes.write('IHDR',12); bytes.writeUInt32BE(999999,16); bytes.writeUInt32BE(1,20);
    assert.deepEqual(dimensions(bytes), [999999,1]);
    assert.throws(() => normalizeImage('data:image/png;base64,' + bytes.toString('base64'), decoder), /PROFILE_IMAGE/);
    assert(!decoded); assert.equal(normalizeImage('', decoder), '');
  });
  await test('plain customization saves locally without network or repository writes', async () => {
    const { s, manager } = fixture(); s.offline = true;
    const r = await manager.save('demo', { ...P.defaults(), frame: 'double', color: '#4488bb' });
    assert(!r.published); assert.equal(s.calls.length,0); assert.equal(s.cfg.profileStyle.frame,'double');
  });
  await test('owner cosmetics require fresh authority even after a cached Owner result', async () => {
    const { s, manager } = fixture(); await manager.state('demo'); s.owner = false;
    await denied(() => manager.save('demo',{ ...P.defaults(), color:'#ff0000',pulse:true }), 'PROFILE_OWNER_REQUIRED');
    assert.equal(s.cfg.profileStyle.pulse,false); assert.equal(s.writes.length,0);
  });
  await test('offline rejects owner changes and publishing without any API call', async () => {
    const { s, manager } = fixture(); s.offline = true;
    await denied(() => manager.save('demo',{ ...P.defaults(), pulse:true }), 'GITLAB_OFFLINE');
    await denied(() => manager.save('demo',P.defaults(),true), 'GITLAB_OFFLINE');
    assert.deepEqual(await manager.resolve('demo',['author@example.test']),{}); assert.equal(s.calls.length,0);
  });
  await test('publishing is explicit, private, metadata-only and checked by readback', async () => {
    const { s, manager } = fixture(); await manager.save('demo', { ...P.defaults(), pulse:true,color:'#ff0000' }, true);
    assert.equal(s.writes.length,1); const body = s.writes[0], doc = JSON.parse(body.files[0].content);
    assert.equal(body.visibility,'private'); assert.equal(body.files[0].file_path,FILE);
    assert(doc.emails.includes(hash('author@example.test'))); assert(!doc.emails.includes(hash('unverified@example.test')));
    assert(!JSON.stringify(body).includes('author@example.test')); assert(doc.style.pulse);
    const output = await manager.resolve('demo',['AUTHOR@example.test','unverified@example.test']);
    assert.equal(output.profiles[output.authors['author@example.test']].name,'DemoDisplay');
    assert(!output.authors['unverified@example.test']); assert(!JSON.stringify(output).includes('token'));
  });
  await test('updates are bound to the authenticated snippet author, not an arbitrary row ID', async () => {
    const { s, manager } = fixture();
    s.rows = [{ id:77,title:TITLE,file_name:FILE,project_id:20,author:{id:11} }];
    await manager.save('demo',P.defaults(),true);
    assert(s.calls.some(x => x.method==='POST')); assert(!s.calls.some(x => x.method==='PUT'));
    await manager.save('demo',P.defaults(),true); assert(s.calls.some(x => x.method==='PUT' && x.endpoint==='/projects/20/snippets/50'));
  });
  await test('publication overlaps independent reads without skipping fresh permissions or readback', async () => {
    const { s, manager } = fixture(); let release, entered;
    const waiting = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    s.onCall = async (_, endpoint) => { if (endpoint === '/user/emails') { entered(); await waiting; } };
    const saving = manager.save('demo', P.defaults(), true);
    await started;
    try {
      assert(s.calls.some(x => x.endpoint.startsWith('/projects/20/snippets?')));
      assert.equal(s.writes.length, 0);
    } finally { release(); }
    const result = await saving;
    assert(result.published);
    assert(s.calls.some(x => x.endpoint === '/projects/20/snippets/50/raw'));
  });
  await test('failed readback cannot report publication success or save local appearance', async () => {
    const { s, manager } = fixture(); s.failReadback = true;
    await denied(() => manager.save('demo',{ ...P.defaults(), frame:'double' },true),'PROFILE_READBACK');
    assert.equal(s.cfg.profileStyle.frame,'solid');
  });
  await test('account/offline changes invalidate in-flight publication', async () => {
    const { s, manager } = fixture(); s.onCall = async method => { if (method==='POST') s.revision++; };
    await denied(() => manager.save('demo',P.defaults(),true),'GITLAB_CHANGED');
    assert.equal(s.cfg.profileStyleSavedAt,undefined);
  });
  await test('peer role is checked at GitLab, never taken from the profile body', async () => {
    const { s, manager } = fixture();
    s.rows = [{ id:70,title:TITLE,file_name:FILE,project_id:20,author:{ id:11,username:'demo-peer' },updated_at:'2026-01-01' }];
    s.raw.set(70,JSON.stringify({version:1,name:'DemoPeer',installationId:'abcdef34',emails:[hash('peer@example.test')],isOwner:true,style:{ ...P.defaults(),color:'#ff0000',pulse:true }}));
    const r = await manager.resolve('demo',['peer@example.test']); const p = r.profiles[r.authors['peer@example.test']];
    assert(!p.isOwner); assert(!p.style.pulse); assert.notEqual(p.style.color,'#ff0000');
    assert(s.calls.some(x=>x.endpoint==='/projects/20/members/all/11'));
  });
  await test('ambiguous profile/email claims preserve original Git attribution', async () => {
    const { s, manager } = fixture();
    s.rows = [{ id:70,title:TITLE,file_name:FILE,project_id:20,author:{ id:11,username:'demo-peer' },updated_at:'2026-01-01' }];
    s.raw.set(70,JSON.stringify({version:1,name:'DemoPeer',installationId:'abcdef34',emails:[hash('author@example.test')],style:P.defaults()}));
    const r = await manager.resolve('demo',['author@example.test']); assert(!r.authors['author@example.test']);
  });
  await test('bulk resolution deduplicates profile images and caches role/network reads', async () => {
    const { s, manager } = fixture(); const input = Array(100).fill('author@example.test');
    const first = await manager.resolve('demo',input), count=s.calls.length;
    await manager.resolve('demo',input); assert.equal(s.calls.length,count);
    assert.equal(Object.keys(first.profiles).length,1); assert.equal(Object.keys(first.authors).length,1);
    await denied(()=>manager.resolve('demo',Array(101).fill('x')),'PROFILE_EMAILS');
  });
  await test('a newer shared self profile reaches another device but does not overwrite an unsent local draft', async () => {
    const { s, manager } = fixture();
    s.rows = [{ id:70,title:TITLE,file_name:FILE,project_id:20,author:{id:10,username:'demo-owner'},updated_at:'2026-01-01' }];
    const remote = frame => JSON.stringify({version:1,name:'DemoDisplay',installationId:'abcdef12',emails:[hash('author@example.test')],style:{...P.defaults(),frame}});
    s.raw.set(70,remote('double')); await manager.state('demo');
    assert.equal(s.cfg.profileStyle.frame,'double');
    await manager.save('demo',{...P.defaults(),frame:'dashed'});
    s.rows[0].updated_at='2026-02-01'; s.raw.set(70,remote('glow')); await manager.state('demo',true);
    assert.equal(s.cfg.profileStyle.frame,'dashed'); assert(s.cfg.profileStyleLocalDirty);
    s.cfg.profileStyleLocalDirty=false; manager.clear(); await manager.state('demo');
    assert.equal(s.cfg.profileStyle.frame,'glow');
  });
  await test('a delayed refresh cannot overwrite a locally saved appearance', async () => {
    const { s, manager } = fixture(); let release, started;
    const wait = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { started = resolve; });
    s.onCall = async (method,endpoint) => { if(endpoint==='/user/emails'){started();await wait;} };
    const loading = manager.state('demo'); const rejected = denied(()=>loading,'GITLAB_CHANGED');
    await entered; await manager.save('demo',{...P.defaults(),frame:'double'}); release();
    await rejected; assert.equal(s.cfg.profileStyle.frame,'double'); assert(s.cfg.profileStyleLocalDirty);
  });
  await test('credential reuse is non-interactive, bounded and secret-free outside its return value', async () => {
    let options, args;
    const read = createReader(async (repo,a,o) => { options=o; args=a; return { ok:true,stdout:'username=demo\npassword=fixture-secret\n\n',stderr:'' }; });
    assert.equal(await read('demo','demo/project'),'fixture-secret');
    assert.equal(options.env.GCM_INTERACTIVE,'never'); assert.equal(options.timeoutMs,10000);
    assert(!args.join(' ').includes('fixture-secret')); assert(!JSON.stringify(options).includes('fixture-secret'));
    await denied(()=>read('demo','../else'),'GITLAB_REMOTE');
  });
  await test('email lookup restrictions cannot disable verified owner controls', async () => {
    const {s,manager}=fixture(); s.onCall=async(_,endpoint)=>{if(endpoint==='/user/emails')throw new Error('GITLAB_PERMISSION');};
    const state=await manager.state('demo'); assert(state.connected&&state.isOwner);
    await denied(()=>manager.save('demo',{...P.defaults(),pulse:true},true),'GITLAB_PERMISSION');
    assert.equal(s.writes.length,0);
  });
  await test('GitHub verified owners can save pulse locally without pretending to publish to GitLab', async () => {
    const {s,manager}=fixture();s.provider='github';
    const state=await manager.state('demo');assert(state.isOwner);assert.equal(state.sharingSupported,false);assert.equal(s.calls.length,0);
    assert((await manager.save('demo',{...P.defaults(),pulse:true})).style.pulse);
    await denied(()=>manager.save('demo',{...P.defaults(),pulse:true},true),'PROFILE_SHARING_UNSUPPORTED');
    s.owner=false;await denied(()=>manager.save('demo',{...P.defaults(),pulse:true}),'PROFILE_OWNER_REQUIRED');
  });
  console.log(`ALL PASS: ${passed} profile checks`);
})().catch(e => { console.error(e.code || e.message); process.exitCode=1; });
