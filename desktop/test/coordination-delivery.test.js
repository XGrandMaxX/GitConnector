'use strict';
// Real local Git clients: edits -> commit -> push -> offline peer -> fetch -> pull.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert/strict');
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const eng = { base };
for (const key of ['connector','config','gitstore','locks','queue','presence','deferred','util','transfer','delivery']) eng[key] = require(path.join(base, key));
eng.coordinationMode = require(path.join(base, 'coordination-mode'));
require.cache[require.resolve('../src/main/engine')] = { exports: eng };
const { core } = require('../src/main/lock-core');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-delivery-'));
let checks = 0;
// Exercise the same host cap as installed hooks, including bounded recovery.
// Production hook/Git budgets and all publication assertions stay unchanged.
const HOOK_HOST_TIMEOUT_MS = 30000;
const check = (ok, label) => { assert(ok, label); checks++; };
const git = (repo, args) => cp.execFileSync('git', args, { cwd: repo, env: process.env, encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore','pipe','pipe'] }).trim();
const put = (repo, rel, text) => { const full = path.join(repo, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); };
function pre(repo, rel, oldText = 'version: base') {
  const input = { cwd: repo, session_id: 'demo-delivery', tool_use_id: 'demo-delivery-call', tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: ' + rel + '\n@@\n-' + oldText + '\n+version: next\n*** End Patch' } };
  const result = cp.spawnSync(process.execPath, [path.join(base, 'hook-pretooluse.js')], { cwd: repo, env: process.env,
    input: JSON.stringify(input), encoding: 'utf8', timeout: HOOK_HOST_TIMEOUT_MS, windowsHide: true, maxBuffer: 16000 });
  check(result.status === 0, 'hook returns a supported decision');
  return JSON.parse(result.stdout || '{}').hookSpecificOutput || {};
}
function store(repo) { return new eng.gitstore.GitStore(repo, eng.config.loadConfig(repo)); }
function post(repo, rel) {
  return cp.spawnSync(process.execPath,[path.join(base,'hook-posttooluse.js')],{cwd:repo,env:process.env,
    input:JSON.stringify({cwd:repo,tool_name:'Write',tool_input:{file_path:path.join(repo,rel)},tool_response:{success:true}}),
    encoding:'utf8',timeout:HOOK_HOST_TIMEOUT_MS,windowsHide:true,maxBuffer:16000});
}
try {
  const remote = path.join(temporary, 'server.git'), a = path.join(temporary, 'author'), b = path.join(temporary, 'peer');
  git(temporary, ['init','--bare','-b','main',remote]); git(temporary, ['clone',remote,a]);
  for (const repo of [a]) { git(repo,['config','user.name','DemoUser']); git(repo,['config','user.email','demo@example.test']); git(repo,['config','core.autocrlf','false']); }
  put(a,'Assets/Scene.asset','version: base\n'); put(a,'src/code.js','first\nsecond\nthird\nfourth\n');
  put(a,'.gitignore','*.private\n'); git(a,['add','.']); git(a,['commit','-m','Demo baseline']); git(a,['push','origin','main']);
  git(temporary,['clone','--config','core.autocrlf=false',remote,b]); git(b,['config','user.name','DemoUser']); git(b,['config','user.email','demo@example.test']);
  for (const [repo, owner] of [[a,'DemoAuthor#12345678'],[b,'DemoPeer#87654321']]) { core.init(repo,{owner}); core.setConfig(repo,'owner',owner); check(core.sync(repo,15000).synchronized,'fixture joins online coordination'); }
  put(a,'Assets/New.asset','version: created\n');
  const started = performance.now();
  const originalFetch = eng.gitstore.GitStore.prototype.fetch; let acquisitionFetches = 0;
  eng.gitstore.GitStore.prototype.fetch = function(...args) { acquisitionFetches++; return originalFetch.apply(this,args); };
  let acquisition;
  try { acquisition = core.autoClaimChanges(a,['Assets/New.asset']); } finally { eng.gitstore.GitStore.prototype.fetch = originalFetch; }
  const acquisitionMs = Math.round(performance.now()-started);
  check(acquisition.ok && acquisition.claimed.includes('Assets/New.asset'),'new file gets a confirmed server claim');
  check(acquisitionFetches===1,'successful acquisition avoids the redundant post-push Fetch');
  check(core.summary(a).mine.find(r=>r.path==='Assets/New.asset')?.publicationPending === false,'server-confirmed claim is not labelled local-only');
  git(a,['add','Assets/New.asset']); git(a,['commit','-m','Demo new asset']); core.sync(a,15000);
  check(core.summary(a).mine.some(r=>r.path==='Assets/New.asset' && r.phase==='committed'),'local commit preserves the active claim and its phase');
  check(pre(b,'Assets/New.asset').permissionDecision==='deny','peer returning after the commit sees the claim immediately');
  check(!fs.existsSync(path.join(b,'Assets/New.asset')),'claim synchronization does not transfer content');
  git(a,['push','origin','main']); core.sync(a,15000);
  const published = core.summary(a);
  check(!published.mine.some(r=>r.path==='Assets/New.asset'),'pushed work leaves the active-work list');
  check(published.published.some(r=>r.path==='Assets/New.asset'),'pushed work remains represented by a published receipt');
  check(pre(b,'Assets/New.asset').permissionDecision==='deny','published receipt blocks an old checkout even after active release');
  git(b,['fetch','origin','main']); core.sync(b,15000);
  check(core.summary(b).incomingPublished.some(r=>r.path==='Assets/New.asset'),'Fetch alone leaves the pending receipt visible');
  check(core.lockMap(b)['Assets/New.asset']?.requiresPull,'desktop and hook agree that the old file needs Pull');
  check(core.editGuard(b,'Assets/New.asset',{s:1,e:1}).kind==='published','built-in editor enforces the same delivery barrier');
  check(core.lockMap(b)['Assets/New.asset.meta']?.requiresPull,'published asset also protects the paired Unity meta path');
  const cliCheck = cp.spawnSync(process.execPath,[path.join(base,'connector.js'),'check','Assets/New.asset','--json'],{cwd:b,env:process.env,encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:16000});
  check(cliCheck.status===0 && JSON.parse(cliCheck.stdout).files[0].requiresPull,'CLI check agrees that published work must be received');
  const outdated = core.claim(b,['Assets/New.asset'],'Demo outdated acquisition');
  check(outdated.result[0].ok===false && outdated.result[0].requiresPull &&
    !core.summary(b).mine.some(r=>r.path==='Assets/New.asset'),'manual desktop acquisition does not claim an outdated published file');
  const cliClaim = cp.spawnSync(process.execPath,[path.join(base,'connector.js'),'claim','Assets/New.asset'],{cwd:b,env:process.env,encoding:'utf8',timeout:15000,windowsHide:true,maxBuffer:16000});
  check(cliClaim.status===0 && cliClaim.stdout.includes('Pull') && !core.summary(b).mine.some(r=>r.path==='Assets/New.asset'),'CLI acquisition cannot bypass the published-work barrier');
  git(b,['merge','--ff-only','origin/main']); core.sync(b,15000);
  check(!core.summary(b).incomingPublished.some(r=>r.path==='Assets/New.asset'),'actual Pull/merge acknowledges receipt locally');
  check(!core.editGuard(b,'Assets/New.asset',{s:1,e:1}).conflict,'received work no longer blocks the peer');
  check(pre(b,'Assets/New.asset','version: created').permissionDecision!=='deny','AI can work after receiving the published commit');
  // The earlier active-lock denial queued this peer. Its turn may now reserve the
  // received file, which must be explicitly released before the author edits again.
  core.release(b,['Assets/New.asset']); core.dequeue(b,['Assets/New.asset']); core.sync(b,15000);
  put(a,'Assets/New.asset','version: second\n'); const secondClaim = core.autoClaimChanges(a,['Assets/New.asset']);
  git(a,['add','Assets/New.asset']); git(a,['commit','-m','Demo second publication']); git(a,['push','origin','main']); core.sync(a,15000); core.sync(b,15000);
  check(core.summary(a).published.filter(r=>r.path==='Assets/New.asset').length===1,'many publications replace one receipt, not an accumulating commit list');
  const secondGuard = core.editGuard(b,'Assets/New.asset',{s:1,e:1});
  if (!secondGuard.conflict) console.log('Second receipt diagnostic: '+JSON.stringify({claimed:secondClaim.claimed?.length,claimOK:secondClaim.ok,
    authorActive:core.summary(a).mine.length,peerPending:core.summary(b).incomingPublished.length,
    authorReceiptAtTip:core.summary(a).published.find(r=>r.path==='Assets/New.asset')?.publishedCommit===git(a,['rev-parse','origin/main']),
    peerReceiptAtTip:eng.delivery.allRecords(store(b)).find(r=>r.path==='Assets/New.asset')?.publishedCommit===git(a,['rev-parse','origin/main']),
    authorAhead:git(a,['rev-parse','HEAD'])!==git(b,['rev-parse','HEAD'])}));
  check(secondGuard.conflict,'a second publication protects the old peer again');
  git(b,['merge','--ff-only','origin/main']); core.sync(b,15000);
  put(a,'Assets/Quick.asset','version: quick local commit\n'); git(a,['add','Assets/Quick.asset']); git(a,['commit','-m','Demo rapid local commit']);
  const committedPaths = core.unpublishedPaths(a);
  check(committedPaths.includes('Assets/Quick.asset'),'fast local commit remains discoverable without working-tree changes');
  check(core.autoClaimChanges(a,committedPaths).claimed.includes('Assets/Quick.asset'),'committed-but-unpushed new file is automatically protected');
  // A project without a shared branch has nothing peers have yet to receive. Listing
  // every tracked file made auto-claim and gc trade the same unchanged files forever.
  const lonely = path.join(temporary, 'local-only'); fs.mkdirSync(lonely); git(lonely,['init','-q','-b','main']);
  git(lonely,['config','user.name','DemoUser']); git(lonely,['config','user.email','demo@example.test']);
  put(lonely,'Assets/Old.asset','version: committed\n'); git(lonely,['add','.']); git(lonely,['commit','-qm','Demo local history']);
  core.init(lonely,{owner:'DemoLocal#11223344'});
  check(core.unpublishedPaths(lonely).length===0,'a repository without a shared branch offers no unchanged files for automatic claims');
  put(a,'src/code.js','first\nchanged\nthird\nfourth\n'); core.autoClaimChanges(a,['src/code.js']); core.sync(b,15000);
  check(core.editGuard(b,'src/code.js',{s:2,e:2}).conflict,'active Lite claim blocks overlapping lines');
  const disjoint = core.editGuard(b,'src/code.js',{s:4,e:4});
  check(!disjoint.conflict,'active Lite claim permits unoccupied lines '+JSON.stringify(disjoint));
  git(a,['add','src/code.js']); git(a,['commit','-m','Demo code commit']); core.sync(a,15000);
  check(core.summary(a).mine.some(r=>r.path==='src/code.js' && r.phase==='committed'),'Lite claim survives a local commit');
  git(a,['push','origin','main']); core.sync(a,15000); core.sync(b,15000);
  check(core.editGuard(b,'src/code.js',{s:4,e:4}).requiresPull,'unreceived published code is conservatively protected until Pull');
  git(b,['merge','--ff-only','origin/main']); core.sync(b,15000);
  check(!core.editGuard(b,'src/code.js',{s:2,e:2}).conflict,'received published code is editable again');
  // The author pushes and switches the computer off before their app syncs again. Their
  // line claims must not keep blocking the team until they come back: seen as 52
  // "committed, not pushed" claims for work that was already on the server.
  put(a,'src/code.js','first\nchanged\nthird\nlast\n'); core.autoClaimChanges(a,['src/code.js']);
  git(a,['add','src/code.js']); git(a,['commit','-m','Demo offline publication']); core.sync(a,15000);
  check(core.summary(a).mine.some(r=>r.path==='src/code.js' && r.mode==='lite' && r.phase==='committed'),'author line claim is committed before the silent push');
  git(a,['push','origin','main']); core.sync(b,15000);
  check(!core.summary(b).others.some(r=>r.path==='src/code.js'),'a pushed line claim is retired by a teammate while its owner is away');
  git(b,['merge','--ff-only','origin/main']); core.sync(b,15000); core.sync(a,15000);
  put(a,'Hidden.private','local data\n');
  check(post(a,'Hidden.private').status===0 && !core.lockMap(a)['Hidden.private'],'AI observation hook also excludes ignored new files');
  check(!core.autoClaimChanges(a,['Hidden.private']).claimed.length,'ignored new file is not automatically published');
  const cfg = eng.config.loadConfig(a), local = store(a);
  const phantom = eng.locks.makeClaimRecord(a,cfg,'Hidden.private',{origin:'auto-edit'});
  local.write([{path:eng.locks.lockStorePath(phantom.path),content:JSON.stringify(phantom,null,2)+'\n'}]);
  eng.connector.runGc(a,cfg,local);
  check(eng.locks.getLock(local,'Hidden.private')?.status==='released','legacy ignored automatic claim is safely retired');
  check(fs.readFileSync(path.join(a,'Hidden.private'),'utf8')==='local data\n','automatic cleanup leaves ignored file bytes untouched');
  const manual = eng.locks.makeClaimRecord(a,cfg,'Hidden.private',{origin:'manual',escalated:true});
  local.write([{path:eng.locks.lockStorePath(manual.path),content:JSON.stringify(manual,null,2)+'\n'}]); eng.connector.runGc(a,cfg,local);
  check(eng.locks.getLock(local,'Hidden.private')?.status==='active','explicit reservation is not silently cleaned up');
  local.push(15000); core.sync(b,15000);
  check(pre(b,'Hidden.private').permissionDecision==='deny','Git ignore never bypasses a foreign explicit lock');
  const pendingStore = store(a), draft = eng.locks.makeClaimRecord(a,cfg,'Assets/LocalOnly.asset',{origin:'manual',escalated:true});
  pendingStore.write([{path:eng.locks.lockStorePath(draft.path),content:JSON.stringify(draft,null,2)+'\n'}]);
  check(core.summary(a).mine.find(r=>r.path===draft.path)?.publicationPending,'unpublished local claim is honestly labelled pending');
  const before = fs.readFileSync(path.join(b,'src/code.js'),'utf8'), head = git(b,['rev-parse','HEAD']);
  core.sync(b,15000); check(git(b,['rev-parse','HEAD'])===head && fs.readFileSync(path.join(b,'src/code.js'),'utf8')===before,'coordination never edits or checks out working files');
  put(a,'Assets/Immediate.asset','version: observed by AI\n');
  const immediatePost = post(a,'Assets/Immediate.asset');
  check(immediatePost.status===0,'AI observation hook completes within its deadline');
  const observer = store(b); observer.fetch(15000,{registryOnly:true}); observer.reconcile();
  const immediate = eng.locks.getLock(observer,'Assets/Immediate.asset')?.owner===cfg.owner;
  let pendingWarning = false; try { pendingWarning = /could not confirm publication/.test(JSON.parse(immediatePost.stdout).hookSpecificOutput.additionalContext); } catch {}
  check(immediate || pendingWarning,'AI edit either confirms immediate publication or explicitly reports its bounded pending state');
  if (!immediate) { core.pushNow(a); observer.fetch(15000,{registryOnly:true}); observer.reconcile(); }
  check(eng.locks.getLock(observer,'Assets/Immediate.asset')?.owner===cfg.owner,'AI edit reaches the server immediately or through application recovery without Stop');
  const cached = store(a), cleanPath = 'Assets/Scene.asset';
  const cachedClaim = eng.locks.makeClaimRecord(a,cfg,cleanPath,{origin:'auto-desktop'});
  cached.write([{path:eng.locks.lockStorePath(cleanPath),content:JSON.stringify(cachedClaim,null,2)+'\n'}]);
  git(a,['remote','set-url','origin',path.join(temporary,'unavailable.git')]);
  for (const command of ['gc','sync']) {
    // Interactive sync performs separate failed fetch/push attempts. Its fixture
    // watchdog must allow both to finish on a busy host; AI hook deadlines stay
    // unchanged. Assert the resulting lock state only after successful completion.
    const cli = cp.spawnSync(process.execPath,[path.join(base,'connector.js'),command],{cwd:a,env:process.env,encoding:'utf8',timeout:60000,windowsHide:true,maxBuffer:16000});
    const lockStatus = eng.locks.getLock(store(a),cleanPath)?.status;
    check(cli.status===0 && lockStatus==='active','CLI '+command+' cannot release from an unverified cached registry (exit='+cli.status+', error='+(cli.error?.code||'none')+', lock='+(lockStatus||'absent')+')');
  }
  git(a,['remote','set-url','origin',remote]);
  const tip = git(a,['rev-parse','origin/main']), many = new Map();
  for (let i=0;i<1000;i++) { const rec={path:'Assets/Bulk-'+i+'.asset',owner:cfg.owner,status:'published',publishedCommit:tip,publishedBlob:'a'.repeat(40),integrationBranch:'main',mode:'file',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()}; many.set(eng.delivery.storePath(rec.path,rec.owner),JSON.stringify(rec)); }
  const fake={listPrefix:p=>[...many.keys()].filter(k=>k.startsWith(p)),read:p=>many.get(p)};
  const other={...cfg,owner:'DemoOther#abcdef12'}; const receiptStart=performance.now();
  check(eng.delivery.pending(b,other,fake).length===0,'one received commit acknowledges a thousand receipts without per-file work');
  const received1000Ms = Math.round(performance.now()-receiptStart);
  check(eng.delivery.pending(b,other,fake).length===0,'warm repeated receipt lookup remains correct');
  for (const [key,raw] of many) many.set(key,JSON.stringify({...JSON.parse(raw),publishedCommit:'f'.repeat(40)}));
  const pendingStart=performance.now();
  check(eng.delivery.pendingByPath(b,other,fake,[...many.values()].map(raw=>JSON.parse(raw).path)).size===2000,'a thousand unreceived assets and their meta pairs are checked in one batch');
  const pending1000Ms = Math.round(performance.now()-pendingStart);
  const proof={checks:checks,acquisitionFetches,acquisitionMs,received1000Ms,pending1000Ms,immediatePublication:immediate,boundedPendingWarning:pendingWarning};
  fs.mkdirSync(path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache')),{recursive:true});
  fs.writeFileSync(path.resolve(__dirname,'../../.cache/coordination-delivery-proof.json'),JSON.stringify(proof));
  console.log('Delivery timings: '+JSON.stringify(proof));
  console.log('ALL PASS: coordination delivery '+checks+' checks; commit/push/offline peer/fetch/pull and ignored-path safety');
} catch(error) { console.error('Delivery fixture failed: '+String(error.message).split('\n')[0]); process.exitCode=1;
} finally { if(path.dirname(temporary)!==path.resolve(os.tmpdir()))throw Error('Unsafe fixture cleanup'); try { fs.rmSync(temporary,{recursive:true,force:true,maxRetries:8,retryDelay:250}); } catch { console.error('Delivery fixture cleanup deferred to suite owner'); } }
