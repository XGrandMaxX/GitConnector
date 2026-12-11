'use strict';
const assert=require('assert/strict');
const path=require('path');
const fs=require('fs'),cp=require('child_process');
const nativeSpawn=cp.spawnSync;let observed=[];
cp.spawnSync=function(command,args,opts){observed.push(args);return nativeSpawn.apply(this,arguments);};
const engine=process.env.GC_TEST_COORDINATION_ENGINE||path.resolve(__dirname,'../../scripts');
const {refreshBeforeRefusing,APPLY_PATCH_PREFLIGHT_BUDGET_MS,PREFLIGHT_GIT_DEADLINE_MS}=require(path.join(engine,'hook-pretooluse'));
let checks=0;
const check=(ok,label)=>{assert(ok,label);checks++;};
const timeout=()=>Object.assign(new Error('fixture timeout'),{code:'GIT_PROCESS_TIMEOUT',command:'fetch'});
function fixture(respond,remaining=APPLY_PATCH_PREFLIGHT_BUDGET_MS){
 let wall=0,reconciled=0;const calls=[];
 const ctx={cfg:{hookNetTimeoutMs:10000},_preflightDeadline:remaining,store:{lastFetchResult:{registryFetched:true},hasRemote:()=>true,
  fetch(ms,options){calls.push({ms,options});respond(ctx,calls.length,ms,n=>{wall+=n;});},reconcile(){reconciled++;}}};
 return {ctx,calls,run:()=>refreshBeforeRefusing(ctx,()=>wall),reconciled:()=>reconciled};
}
let f=fixture((ctx,n,ms,advance)=>{if(n===1){advance(ms);throw timeout();}ctx.store.lastFetchResult={registryFetched:true};});
f.run();check(f.ctx._registryFresh===true,'one transient fetch timeout recovers without asking the user');
check(f.calls.length===2&&f.calls[0].ms===6000&&f.calls[1].ms===6000,'one transient retry shares the original budget and leaves time for local checks');
check(f.calls.every(x=>x.options.registryOnly&&x.options.hasRemote&&!x.options.verifyUnchanged),'each attempt fetches the current registry directly, without a probe-then-fetch round trip');
f.run();check(f.calls.length===2&&f.reconciled()===1,'one recovery sequence per complete multi-file decision');
f=fixture(()=>{throw timeout();});f.run();
check(f.calls.length===2&&!f.ctx._registryFresh,'persistent failures deny even when a previous result claimed freshness');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:false,accessDenied:true,detail:'fatal: Authentication failed'};});f.run();
check(f.calls.length===1&&f.ctx._refreshFailure==='sign-in'&&!f.ctx._registryFresh,'authentication denial is precise and is never retried');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:false,accessDenied:true,detail:'remote: You are not allowed to download code'};});f.run();
check(f.calls.length===1&&f.ctx._refreshFailure==='access-denied','permissions are not misreported as sign-in expiry');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:false,reason:'local-ref-lock',detail:'local Git reference lock'};});f.run();
check(f.calls.length===1&&f.ctx._refreshFailure==='local-ref-lock'&&!f.ctx._registryFresh,
 'an unrecoverable local ref lock stays blocked with a precise diagnosis instead of sign-in or generic network advice');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:false,integrationFetched:true,accessProven:true};});f.run();
check(!f.ctx._registryFresh&&f.calls.length===1,'integration access cannot substitute for fresh locks');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryMissing:true};});f.run();
check(f.ctx._registryFresh===true,'an explicit server answer about a missing registry remains usable');
f=fixture(()=>{},2500);f.run();
check(!f.calls.length&&!f.ctx._registryFresh&&f.ctx._refreshFailure==='time-budget','preserve local reserve instead of launching an impossible network request');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:false,detail:'Connection reset by peer'};});f.run();
check(f.calls.length===2&&!f.ctx._registryFresh,'a transient connection reset has exactly one recovery attempt');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:true};});
f.ctx.store.reconcile=()=>{throw Object.assign(new Error('fixture'),{code:'GIT_PROCESS_TIMEOUT',command:'ls-tree'});};f.run();
check(!f.ctx._registryFresh&&f.ctx._refreshFailure==='local-timeout','failed local validation never becomes a successful network verdict');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:true};});
let localAttempts=0;
f.ctx.store.reconcile=()=>{if(++localAttempts===1)throw Object.assign(new Error('fixture'),{code:'GIT_PROCESS_TIMEOUT',command:'ls-tree'});};
f.run();check(f.ctx._registryFresh===true&&localAttempts===2&&f.calls.length===1,
 'one transient local read timeout recovers automatically without repeating a successful fetch');
f=fixture(ctx=>{ctx.store.lastFetchResult={registryFetched:true};});localAttempts=0;
f.ctx.store.reconcile=()=>{localAttempts++;throw Object.assign(new Error('fixture'),{code:'COORDINATION_READ_UNVERIFIED'});};
f.run();check(!f.ctx._registryFresh&&localAttempts===1,'corrupt or unverified registry data is never treated as a transient timeout');
f=fixture(()=>{throw Error('unexpected network');});f.ctx.store.hasRemote=()=>false;f.run();
check(f.ctx._registryFresh===true&&!f.calls.length,'repositories without a remote need no network');
// A busy desktop publishes registry updates between writes. A probe followed by a
// fetch spends two network round trips, then leaves too little time to read locks.
f=fixture((ctx,n,ms,advance)=>{advance(ctx._probeCost=ctx._usesProbe?6000:3000);ctx.store.lastFetchResult={registryFetched:true};});
const directFetch=f.ctx.store.fetch;
f.ctx.store.fetch=function(ms,options){f.ctx._usesProbe=options.verifyUnchanged===true;return directFetch.call(this,ms,options);};
f.ctx.store.reconcile=()=>{if(f.ctx._probeCost>4000)throw timeout();};
f.run();check(f.ctx._registryFresh===true&&f.calls.length===1,'a changed registry needs only one round trip and retains local validation time');
f=fixture((ctx,n,ms,advance)=>{advance(5000);if(ms<5000)throw timeout();ctx.store.lastFetchResult={registryFetched:true};});
f.run();check(f.ctx._registryFresh===true&&f.calls.length===1,'a healthy 5s registry fetch is not killed by an arbitrary 4s cutoff');
const actualDefaults=require(path.join(engine,'config')).defaults('D:/Projects/DemoGame',{lazy:true});
for(const [label,cfg] of [['actual defaults',actualDefaults],['saved legacy 4s preference',{hookNetTimeoutMs:4000}]]){
 f=fixture((ctx,n,ms,advance)=>{advance(Math.min(ms,5000));if(ms<5000)throw timeout();ctx.store.lastFetchResult={registryFetched:true};});
 f.ctx.cfg=cfg;f.run();
 check(f.ctx._registryFresh===true&&f.calls.length===1&&f.calls[0].ms===6000,
  label+' allows one healthy 5s automatic fetch without changing the shared hook deadline');
}
const installedHooks=require('../src/main/agent-setup').expectedHooks();
const pluginHooks=require('../../hooks/hooks.json').hooks;
check(APPLY_PATCH_PREFLIGHT_BUDGET_MS<PREFLIGHT_GIT_DEADLINE_MS&&
 [installedHooks,pluginHooks].every(h=>h.PreToolUse[0].hooks[0].timeout*1000>PREFLIGHT_GIT_DEADLINE_MS),
 'desktop and plugin both allow the complete bounded check to return before the host timeout');
f=fixture((ctx,n,ms,advance)=>{advance(5000);ctx.store.lastFetchResult={registryFetched:true};});
f.ctx.store.reconcile=()=>{check(f.ctx._preflightDeadline-5000>=10000,'a healthy fetch leaves room for a slow local registry read');};
f.run();check(f.ctx._registryFresh===true,'disk pressure is not mistaken for unavailable team locks');
// Live loose refs can be reread without launching a process each time. Only
// cache their Git-resolved paths: replacement with the same mtime must be seen.
const scratch=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache'));fs.mkdirSync(scratch,{recursive:true});
const fixtureRoot=fs.mkdtempSync(path.join(scratch,'preflight-ref-'));
const git=args=>{const r=cp.spawnSync('git',args,{cwd:fixtureRoot,encoding:'utf8',windowsHide:true});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
try{
 git(['init','-q','-b','main']);git(['config','user.name','DemoUser']);git(['config','user.email','demo@example.invalid']);
 git(['commit','--allow-empty','-qm','Demo reference fixture']);
 const a=git(['rev-parse','HEAD']),b=git(['commit-tree',git(['rev-parse','HEAD^{tree}']),'-m','Demo second revision']);
 const cfg={remote:'origin',syncBranch:'claude-connector',integrationBranch:'main'};
 const store=new(require(path.join(engine,'gitstore')).GitStore)(fixtureRoot,cfg);store.enablePreflightRefReads();
 git(['update-ref',store.localRef,a]);git(['update-ref',store.remoteRef,a]);
 observed=[];
 check(store.localTip()===a&&store.remoteTip()===a,'preflight resolves live local and remote registry pointers');
 check(observed.length===1&&observed[0].filter(x=>x==='--git-path').length===2,'both ref paths are resolved by one native Git call');
 observed=[];store.reconcile();
 check(observed.filter(args=>args.includes('cat-file')&&args.includes('-e')).length===1,'equal refs share one object probe within a single repair pass');
 check(!observed.some(args=>args.some(x=>x===a+'^{tree}')),'equal registry tips need no tree-id subprocesses');
 observed=[];store.healBrokenRefs();
 check(observed.some(args=>args.includes('cat-file')&&args.includes('-e')),'the next repair pass rechecks object availability');
 const local=store._preflightRefPath(store.localRef),remote=store._preflightRefPath(store.remoteRef),stamp=fs.statSync(local);
 const previousPath=process.env.PATH;
 try{
  process.env.PATH='';
  check(store.localTip()===a&&store.remoteTip()===a,'warm live-pointer reads require no Git executable or process');
  fs.writeFileSync(local,b+'\n');fs.utimesSync(local,stamp.atime,stamp.mtime);
  check(store.localTip()===b,'same-length pointer replacement with restored mtime is never cached');
  fs.writeFileSync(remote,b+'\n');check(store.remoteTip()===b,'concurrent tracking-ref advancement is immediately visible');
 }finally{if(previousPath===undefined)delete process.env.PATH;else process.env.PATH=previousPath;}
 check(store._rev('HEAD')===a,'unrelated symbolic revisions still use Git');
 git(['pack-refs','--all','--prune']);check(store.localTip()===b&&store.remoteTip()===b,'packed references fall back to Git without losing registry state');
 git(['symbolic-ref',store.localRef,'refs/heads/main']);check(store.localTip()===a,'symbolic registry pointers use Git resolution');
 git(['update-ref','--no-deref','-d',store.localRef]);
 fs.writeFileSync(local,'a'.repeat(1000));assert.throws(()=>store.localTip(),{code:'COORDINATION_READ_UNVERIFIED'});check(true,'oversized loose pointers remain unknown instead of an empty registry');
 fs.writeFileSync(local,Buffer.alloc(40,0xe1));assert.throws(()=>store.localTip(),{code:'COORDINATION_READ_UNVERIFIED'});check(true,'non-ASCII pointers remain unknown instead of an empty registry');
 fs.writeFileSync(local,'a'.repeat(39));assert.throws(()=>store.localTip(),{code:'COORDINATION_READ_UNVERIFIED'});check(true,'truncated loose pointers remain unknown instead of an empty registry');
 fs.writeFileSync(local,b+'\n');
 const linked=path.join(fixtureRoot,'linked');git(['worktree','add','--quiet','--detach',linked,'HEAD']);
 const shared=new(require(path.join(engine,'gitstore')).GitStore)(linked,cfg);shared.enablePreflightRefReads();
 check(shared.localTip()===b&&shared.remoteTip()===b,'linked worktrees read registry pointers in the common Git directory');
 check(fs.realpathSync(shared._preflightRefPath(shared.localRef))===fs.realpathSync(local),'Git determines the reference path; worktree .git layouts are not guessed');
}finally{
 cp.spawnSync=nativeSpawn;
 if(path.dirname(fixtureRoot)!==scratch||fs.lstatSync(fixtureRoot).isSymbolicLink())throw Error('Unsafe preflight fixture cleanup');
 fs.rmSync(fixtureRoot,{recursive:true,force:true,maxRetries:8,retryDelay:250});
}
console.log('ALL PASS: hook preflight recovery '+checks+' checks');
