'use strict';
// Three local clients and a disposable bare server; never touches team remotes.
const fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),assert=require('assert/strict');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'gc-coordination-'));
const engineBase=process.env.GC_TEST_COORDINATION_ENGINE||path.resolve(__dirname,'../../scripts');
const eng={base:engineBase};for(const key of ['connector','config','gitstore','locks','queue','presence','deferred','util','transfer','delivery'])eng[key]=require(path.join(engineBase,key+'.js'));
eng.coordinationMode=require(path.join(engineBase,'coordination-mode.js'));
require.cache[require.resolve('../src/main/engine')]={exports:eng};
const {core}=require('../src/main/lock-core'),{freshness}=require(path.join(engineBase,'coordination-safety.js'));
let checks=0,failed=false,lastRelease=null,lastReleaseSync=null,lastGuard=null;
const safeLocation=require('../../tools/repository-privacy.cjs').safeLocation;
// Match the installed host's 30s hook cap. The hook's own 20s/25s budgets
// remain authoritative; an older 14s fixture cap killed valid recovery work.
const HOOK_HOST_TIMEOUT_MS=30000;
function publicationFields(value){return value?{ok:value.ok,synchronized:value.synchronized,hasRemote:value.hasRemote,
 registryFetched:value.registryFetched,syncIssue:value.syncIssue,released:value.released?.length,
 pushed:value.pushed?{ok:value.pushed.ok,reason:value.pushed.reason,skipped:value.pushed.skipped}:undefined}:null;}
function releaseRecord(client,ref){
 const result=cp.spawnSync('git',['show',ref+':'+eng.locks.lockStorePath('Assets/Scene.asset')],{
  cwd:path.join(temp,client),env:{...process.env,GIT_OPTIONAL_LOCKS:'0'},encoding:'utf8',windowsHide:true,timeout:2000,maxBuffer:4096,stdio:['ignore','pipe','pipe']});
 let value;try{value=JSON.parse(result.stdout);}catch{}
 return {client,readable:result.status===0,status:value?.status,
  ownerRole:value?.owner==='DemoB#2'?'peer':value?.owner==='DemoA#1'?'self':value?.owner?'other':undefined,errorCode:result.error?.code};
}
function check(ok,label){assert(ok,label);checks++;console.log('  PASS '+label);}
function git(repo,args){return cp.execFileSync('git',args,{cwd:repo,windowsHide:true,encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']}).trim();}
const put=(repo,file,text)=>{const full=path.join(repo,file);fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,text);};
function pre(repo,file,oldText='value: base',newText='value: change',preload=null){
 const payload={cwd:repo,session_id:'demo-session',tool_use_id:'demo-call',hook_event_name:'PreToolUse',tool_name:'apply_patch',tool_input:{command:'*** Begin Patch\n*** Update File: '+file+'\n@@\n-'+oldText+'\n+'+newText+'\n*** End Patch'}};
 const result=cp.spawnSync(process.execPath,[...(preload?['--require',preload]:[]),path.join(engineBase,'hook-pretooluse.js')],{cwd:repo,env:process.env,input:JSON.stringify(payload),encoding:'utf8',timeout:HOOK_HOST_TIMEOUT_MS,maxBuffer:16000,windowsHide:true});
 check(result.status===0,'guard returns a supported decision before runtime timeout');
 let value={};try{value=JSON.parse(result.stdout||'{}');}catch{}
 const resultValue=value.hookSpecificOutput||{};
 lastGuard={decision:resultValue.permissionDecision,reason:safeLocation(resultValue.permissionDecisionReason||'')};
 const network=/PREFLIGHT_NETWORK (\{[^\r\n]+\})/.exec(result.stderr||'');
 if(network)resultValue.fixtureNetwork=JSON.parse(network[1]);
 return resultValue;
}
try{
 const remote=path.join(temp,'server.git'),seed=path.join(temp,'seed'),a=path.join(temp,'client-a'),b=path.join(temp,'client-b');
 git(temp,['init','--bare','-b','main',remote]);git(temp,['clone',remote,seed]);
 git(seed,['config','user.name','DemoUser']);git(seed,['config','user.email','demo@example.com']);
 for(const file of ['Assets/Scene.asset','Assets/Scene.asset.meta','src/demo.cs'])put(seed,file,'value: base\n');
 git(seed,['add','.']);git(seed,['commit','-m','Demo fixture']);git(seed,['push','origin','main']);
 for(const [repo,owner]of [[a,'DemoA#1'],[b,'DemoB#2']]){
  git(temp,['clone',remote,repo]);git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.com']);
  git(repo,['config','gc.auto','0']);git(repo,['config','maintenance.auto','false']);
  core.init(repo,{owner});core.setConfig(repo,'owner',owner);core.setConfig(repo,'hookNetTimeoutMs',4000);core.sync(repo,4000);
 }
 put(b,'Assets/Scene.asset','value: held by DemoB\n');
 const claimed=core.claim(b,['Assets/Scene.asset'],'Demo lock');check(claimed.ok!==false,'second client publishes a real claim');
 check(!core.lockMap(a)['Assets/Scene.asset'],'first client has a genuinely stale free snapshot');
 const late=pre(a,'Assets/Scene.asset');check(late.permissionDecision==='deny'&&late.permissionDecisionReason.includes('DemoB#2'),'new remote lock blocks a previously free file without a desktop poll '+JSON.stringify({decision:late.permissionDecision,foreignOwnerShown:late.permissionDecisionReason.includes('DemoB#2'),verificationWarning:/fresh|verif|sync|refresh/i.test(late.permissionDecisionReason)}));
 check(core.lockMap(a)['Assets/Scene.asset']?.state==='busy','desktop lock map immediately sees the fetched foreign lock');
 check(pre(a,'Assets/Scene.asset.meta').permissionDecision==='deny','asset lock also blocks the Unity meta sidecar');
 put(b,'src/demo.cs','value: held code\n');core.claim(b,['src/demo.cs'],'Full code lock',{full:true});
 check(pre(a,'src/demo.cs').permissionDecision==='deny','explicit full code lock is enforced');
 // A fresh registry plus an old integration ref must not hide an ongoing revert.
 const stalePath='Assets/Revisited.asset';
 put(b,stalePath,'value: former shared bytes\n');git(b,['add',stalePath]);git(b,['commit','-m','Demo historical shared bytes']);git(b,['push','origin','main']);
 git(a,['fetch','origin','main']);
 put(b,stalePath,'value: changed on server\n');git(b,['add',stalePath]);git(b,['commit','-m','Demo changed baseline']);git(b,['push','origin','main']);
 put(b,stalePath,'value: former shared bytes\n');core.sync(b,4000);core.claim(b,[stalePath],'Demo ongoing revert');
 const probe=new eng.gitstore.GitStore(a,eng.config.loadConfig(a));probe.fetch(15000,{registryOnly:true});probe.reconcile();
 check(eng.locks.claimSettledElsewhere(a,eng.config.loadConfig(a),eng.locks.getLock(probe,stalePath)),'fixture proves old integration bytes would incorrectly dismiss this active claim');
 const staleDecision=pre(a,stalePath);check(staleDecision.permissionDecision==='deny'&&staleDecision.permissionDecisionReason.includes('DemoB#2'),'stale integration bytes cannot dismiss a current foreign claim');
 // Eligible new paths are coordinated without configuration, including legacy upgrades.
 const draft='Assets/NewScene.asset';put(b,draft,'value: new private draft\n');
 const legacy=eng.config.loadLocalConfig(b);
 fs.writeFileSync(eng.config.configPath(b),JSON.stringify({...legacy,enabled:false,autoClaimOnEdit:false,autoClaimLocalChanges:false,autoClaimLocalChangesConsent:false,autoClaimNewFiles:false,autoClaimNewFilesConsent:false,policy:'overwrite'}));eng.config.invalidateConfig(b);
 check(core.getConfig(b).autoClaimLocalChanges&&core.getConfig(b).autoClaimNewFiles,'legacy disabled flags cannot turn off online coordination');
 check(core.setConfig(b,'autoClaimNewFiles',false).ok===false,'new-file coordination has no disable setting');
 check(core.getConfig(b).enabled&&core.getConfig(b).policy==='defer','legacy disabled guard and overwrite policy cannot bypass locks');
 const newClaim=core.autoClaimChanges(b,[draft]);check(newClaim.claimed.includes(draft),'new file publishes a real lock before its first commit without opt-in');
 core.sync(a,4000);check(core.summary(a).others.some(x=>x.path===draft),'peer coordination lists the new file without needing its bytes');
 check(!fs.existsSync(path.join(a,draft)),'synchronizing claims does not silently transfer new file content');
 check(pre(a,draft).permissionDecision==='deny','peer cannot overwrite the new claimed path');
 git(b,['config','core.excludesFile',path.join(temp,'empty-ignore')]);
 put(b,'.gitignore','*.private\n');put(b,'Hidden.private','value: private\n');
 core.autoClaimChanges(b,['Hidden.private']);check(!core.lockMap(b)['Hidden.private'],'Git-ignored untracked files remain unpublished with mandatory coordination');
 lastRelease=core.release(b,['Assets/Scene.asset']);lastReleaseSync=core.sync(b,4000);
 const released=pre(a,'Assets/Scene.asset');check(released.permissionDecision!=='deny','remote release is observed before the next edit');
 // A transient transport failure must not stall an own-file edit or bypass a foreign lock.
 const ownPath='src/owned.cs';put(a,ownPath,'value: own base\n');core.claim(a,[ownPath],'Demo own script',{full:true});
 const recoveryFault=path.join(temp,'transient-fetch.cjs');
 const fetchFault=always=>"const cp=require('child_process'),original=cp.spawnSync;let attempts=0;cp.spawnSync=function(file,args,options){if(file==='git'&&(args.includes('fetch')||args.includes('ls-remote'))&&(++attempts===1||"+JSON.stringify(always)+"))return {status:null,stdout:'',stderr:'',error:Object.assign(new Error('fixture timeout'),{code:'ETIMEDOUT'})};return original.apply(this,arguments);};";
 fs.writeFileSync(recoveryFault,fetchFault(false));
 check(pre(a,ownPath,'value: own base','value: edit',recoveryFault).permissionDecision!=='deny','a transient fetch timeout automatically recovers for an own script');
 const protectedAfterRecovery=pre(a,'src/demo.cs','value: base','value: edit',recoveryFault);
 check(protectedAfterRecovery.permissionDecision==='deny'&&protectedAfterRecovery.permissionDecisionReason.includes('DemoB#2'),'recovered freshness still denies a foreign full lock');
 fs.writeFileSync(recoveryFault,fetchFault(true));
 check(pre(a,ownPath,'value: own base','value: edit',recoveryFault).permissionDecision==='deny','persistent transport failure cannot authorize a cached own claim');
 check(fs.readFileSync(path.join(a,ownPath),'utf8')==='value: own base\n','all recovery decisions preserve working file bytes');
 // A changing registry must not introduce a second network round trip for a
 // Unity import-settings edit. Use real peers and reject any preliminary probe.
 const ownMeta='Assets/OwnTexture.png.meta',foreignAsset='Assets/PeerTexture.png';
 put(a,ownMeta,'value: own import settings\n');core.claim(a,[ownMeta],'Demo own import settings');
 put(b,foreignAsset,'value: held texture\n');core.claim(b,[foreignAsset],'Demo fresh texture');
 const directFault=path.join(temp,'direct-registry.cjs');
 fs.writeFileSync(directFault,"const cp=require('child_process'),original=cp.spawnSync;let fetches=0,probes=0;cp.spawnSync=function(file,args,options){if(file==='git'){if(args.includes('fetch'))fetches++;if(args.includes('ls-remote')){probes++;throw Error('fixture: unnecessary preliminary probe');}}return original.apply(this,arguments);};process.once('exit',()=>process.stderr.write('PREFLIGHT_NETWORK '+JSON.stringify({fetches,probes})+'\\n')); ");
 const ownImport=pre(a,ownMeta,'value: own import settings','value: changed import settings',directFault);
 check(ownImport.permissionDecision!=='deny','changed remote registry does not stall an own Unity import-settings edit');
 check(ownImport.fixtureNetwork?.fetches===1&&ownImport.fixtureNetwork?.probes===0,'own import-settings edit makes exactly one current-server registry request');
 const foreignImport=pre(a,foreignAsset,'value: base','value: changed',directFault);
 check(foreignImport.permissionDecision==='deny'&&foreignImport.permissionDecisionReason.includes('DemoB#2'),'single-request verification still denies a fresh foreign asset lock');
 check(foreignImport.fixtureNetwork?.fetches===1&&foreignImport.fixtureNetwork?.probes===0,'foreign-lock verdict also requires only one network request');
 check(fs.readFileSync(path.join(a,ownMeta),'utf8')==='value: own import settings\n','Unity import-settings preflight never changes user file bytes');
 const before=fs.readFileSync(path.join(a,'Assets/Scene.asset'),'utf8');
 git(a,['remote','set-url','origin',path.join(temp,'unavailable.git')]);
 const unavailable=pre(a,'Assets/Scene.asset');check(unavailable.permissionDecision==='deny'&&/could not be verified/.test(unavailable.permissionDecisionReason),'network failure cannot authorize a cached-free path');
 check(fs.readFileSync(path.join(a,'Assets/Scene.asset'),'utf8')===before,'guard and network failures preserve worktree bytes');
 const sync=core.sync(a,1000);check(sync.synchronized===false,'failed synchronization never reports complete');
 git(a,['remote','set-url','origin',remote]);
 const recovered=core.sync(a,20000);
 console.log('Recovery diagnostics: '+JSON.stringify({registry:recovered.registryFetched,integration:recovered.integrationFetched,pushOk:recovered.pushed?.ok,pushReason:recovered.pushed?.reason}));
 check(recovered.synchronized===true,'synchronization recovers after connectivity returns');
 const fault=path.join(temp,'fault.cjs');fs.writeFileSync(fault,"require("+JSON.stringify(path.join(engineBase,'gitstore.js'))+").GitStore.prototype.captureSnapshotTip=function(){throw Error('fixture')};");
 check(pre(a,'Assets/Scene.asset','value: base','value: safe',fault).permissionDecision==='deny','unexpected internal errors produce deny instead of silently continuing');
 check(!freshness({hasRemote:()=>true,lastFetchResult:{accessProven:true,registryFetched:false,integrationFetched:true}}).registry,'integration-only access does not prove fresh locks');
 check(freshness({hasRemote:()=>true,lastFetchResult:{registryMissing:true}}).registry,'explicit server proof of a missing registry is distinguished from network failure');
 check(freshness({hasRemote:()=>false}).registry,'local repositories remain usable without a server');
 console.log('ALL PASS: coordination end-to-end '+checks+' checks; isolated clients, real claim/release and fail-closed AI writes');
}catch(error){failed=true;console.error('Coordination fixture failed: '+String(error.message).split('\n')[0]);process.exitCode=1;
 const diagnostics={release:publicationFields(lastRelease),sync:publicationFields(lastReleaseSync),lastGuard,
  records:[releaseRecord('server.git','refs/heads/claude-connector'),releaseRecord('client-b','refs/claude-connector/registry'),releaseRecord('client-a','refs/claude-connector/registry')]};
 console.error('Coordination diagnostics: '+JSON.stringify(diagnostics));
 try{fs.writeFileSync(path.join(temp,'failure-diagnostics.json'),JSON.stringify(diagnostics,null,2));}catch{}
}finally{if(path.dirname(temp)!==path.resolve(os.tmpdir()))throw Error('Unsafe fixture cleanup');
 if(failed)console.error('Coordination fixture retained for local failure diagnosis');
 else try{fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}catch{console.error('Fixture cleanup deferred to suite owner');}}
