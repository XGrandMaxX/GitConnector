'use strict';
const fs=require('fs'),path=require('path'),cp=require('child_process'),assert=require('assert/strict');
const base=process.env.GC_TEST_COORDINATION_ENGINE||path.resolve(__dirname,'../../scripts'),parent=path.resolve(process.env.GC_TEST_CACHE_ROOT||path.join(__dirname,'../../.cache'));
fs.mkdirSync(parent,{recursive:true});const temp=fs.mkdtempSync(path.join(parent,'busy-choice-'));
const eng={base};
for(const [name,file] of Object.entries({connector:'connector',config:'config',gitstore:'gitstore',locks:'locks',queue:'queue',presence:'presence',deferred:'deferred',util:'util',auth:'auth-status',delivery:'delivery',transfer:'transfer',coordinationMode:'coordination-mode'}))eng[name]=require(path.join(base,file));
require.cache[require.resolve('../src/main/engine')]={exports:eng};
const {core}=require('../src/main/lock-core'),deferred=require(path.join(base,'deferred')),queue=require(path.join(base,'queue'));
const {waitForFile}=require(path.join(base,'wait-for-file'));
const git=(cwd,args)=>{const r=cp.spawnSync('git',args,{cwd,encoding:'utf8',windowsHide:true,timeout:30000});assert.equal(r.status,0,'Fixture Git: '+args[0]);return r.stdout.trim();};
const put=(repo,file,text)=>{const p=path.join(repo,file);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,text);};
function guard(repo,file,codex){
 const input=codex?{cwd:repo,session_id:'fixture',tool_name:'apply_patch',tool_input:{command:'*** Begin Patch\n*** Add File: '+file+'\n+conflict\n*** End Patch'}}:
 {cwd:repo,session_id:'fixture',tool_name:'Write',tool_input:{file_path:path.join(repo,file),content:'conflict\n'}};
 const r=cp.spawnSync(process.execPath,[path.join(base,'hook-pretooluse.js')],{cwd:repo,input:JSON.stringify(input),encoding:'utf8',windowsHide:true,timeout:30000,maxBuffer:16000});
 assert.equal(r.status,0,'Hook returns supported decision');return JSON.parse(r.stdout||'{}').hookSpecificOutput||{};
}
(async()=>{const realNow=Date.now;try{
 const remote=path.join(temp,'server.git'),seed=path.join(temp,'seed'),a=path.join(temp,'a'),b=path.join(temp,'b');
 git(temp,['init','--bare','-q','-b','main',remote]);git(temp,['clone','-q',remote,seed]);
 git(seed,['config','user.name','DemoUser']);git(seed,['config','user.email','demo@example.invalid']);
 put(seed,'.keep','fixture\n');git(seed,['add','.']);git(seed,['commit','-qm','Synthetic baseline']);git(seed,['push','-q','origin','main']);
 for(const [repo,owner] of [[a,'DemoA#12345678'],[b,'DemoB#87654321']]){
  git(temp,['clone','-q',remote,repo]);git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.invalid']);
  core.init(repo,{owner});core.setConfig(repo,'owner',owner);
 }
 const files=['Assets/First.asset','Assets/Second.asset','Assets/Third.asset'];
 put(a,files[0],'owner A\n');put(a,files[1],'owner A\n');put(b,files[2],'owner B\n');
 core.autoClaimChanges(a,files.slice(0,2));core.autoClaimChanges(b,[files[2]]);
 assert(core.sync(a,15000).synchronized);assert(core.sync(b,15000).synchronized);
 assert(core.summary(a).others.some(x=>x.path===files[2]));
 for(const f of files.slice(0,2))assert(core.summary(b).others.some(x=>x.path===f));
 for(const [repo,file,codex] of [[b,files[0],true],[b,files[1],false],[a,files[2],true]]){
  const result=guard(repo,file,codex);assert.equal(result.permissionDecision,'deny');
  assert.match(result.permissionDecisionReason,/ASK THE USER NOW/);assert.match(result.permissionDecisionReason,/Edit anyway/);
  assert.match(result.permissionDecisionReason,/maximum 10 minutes/);assert.match(result.permissionDecisionReason,/explicitly confirm takeover/);
 }
 assert.equal(fs.readFileSync(path.join(a,files[0]),'utf8'),'owner A\n');
 assert.equal(fs.readFileSync(path.join(b,files[2]),'utf8'),'owner B\n');
 const queuedCfg=require(path.join(base,'config')).loadConfig(b);
 const queuedStore=new (require(path.join(base,'gitstore')).GitStore)(b,queuedCfg);
 const queued=queue.myEntries(queuedStore,queuedCfg).find(r=>r.path===files[0]);
 assert(queued,'Real blocked hook persisted an automatic queue entry');
 assert.equal(queued.createdAt,deferred.load(b).items.find(i=>i.path===files[0]).createdAt,'Shared and local waits use exactly the same deadline');
 console.log('REAL PEERS: 3 new files; reciprocal visibility; 3 actual Claude/Codex hook denials and action prompts; bytes preserved');
 assert(core.release(a,[files[1]]).released.includes(files[1]));
 const resumed=cp.spawnSync(process.execPath,[path.join(base,'wait-for-file.js'),files[1]],{cwd:b,encoding:'utf8',windowsHide:true,timeout:45000});
 assert.equal(resumed.status,0,'Real waiter finishes after owner releases');
 const ready=JSON.parse(resumed.stdout);assert.equal(ready.status,'ready');assert(ready.recheckBeforeEdit);
 assert.notEqual(guard(b,files[1],true).permissionDecision,'deny','Freed file passes a fresh real hook');
 deferred.remove(b,[files[1]]);
 const proactive=cp.spawnSync(process.execPath,[path.join(base,'wait-for-file.js'),files[1]],{cwd:b,encoding:'utf8',windowsHide:true,timeout:45000});
 assert.equal(proactive.status,0);assert.equal(JSON.parse(proactive.stdout).status,'ready','Explicit wait also works after a proactive CLI check without an edit denial');
 const taken=core.forceRelease(a,[files[2]],{takeOver:true});assert(taken.taken.includes(files[2]));
 assert.notEqual(guard(a,files[2],true).permissionDecision,'deny','Explicit fixture takeover passes normal guard');
 assert.equal(guard(b,files[2],true).permissionDecision,'deny','Former owner sees the new owner');
 // A script is held by lines, in a record of its own per person. "Force unlock" used to look for
 // the whole-file lock only: it changed nothing, said "ok", and the owner's app took everything
 // else back within seconds because the change was still in their working copy.
 const script='src/shared.cs';put(b,script,'line\nowner B\n');
 assert(core.autoClaimChanges(b,[script]).regioned.includes(script));core.sync(a,15000);
 assert(core.summary(a).others.some(x=>x.path===script&&x.mode==='lite'));
 const forced=core.forceRelease(a,[script]);
 assert(forced.ok&&forced.released.includes(script)&&!core.summary(a).others.some(x=>x.path===script),'a line lock is really released');
 const told=core.sync(b,15000).takenAway;
 assert(told.some(x=>x.path===script&&x.by==='DemoA#12345678'&&!x.taken)&&told.some(x=>x.path===files[2]&&x.taken),'the owner learns who unlocked and who took which file');
 assert.equal(core.sync(b,15000).takenAway.length,0,'and is told once');
 assert.equal(core.autoClaimChanges(b,[script]).regioned.length,0,'an untouched file is not taken back');
 put(b,script,'line\nowner B keeps working\n');
 assert(core.autoClaimChanges(b,[script]).regioned.includes(script),'the next edit claims it again');
 git(a,['remote','set-url','origin',path.join(temp,'gone.git')]);core.sync(a,15000);
 const before=git(a,['rev-parse','refs/claude-connector/registry']),unreachable=core.forceRelease(a,[script]);
 assert(!unreachable.ok&&unreachable.errorCode==='COORDINATION_UNAVAILABLE'&&git(a,['rev-parse','refs/claude-connector/registry'])===before,'without the server nothing is released, and that is what the answer says');
 git(a,['remote','set-url','origin',remote]);
 let clock=realNow();Date.now=()=>clock;
 const timeout=await waitForFile(b,files[0],{now:()=>clock,sleep:async ms=>{clock+=ms;},probe:()=>false});
 assert.equal(timeout.status,'timed-out');assert(!deferred.pending(b).some(x=>x.path===files[0]));
 const item=deferred.load(b).items.find(x=>x.path===files[0]);assert.equal(item.status,'skipped');
 assert.equal(deferred.add(b,{path:files[0],waitTimeoutMs:600000}).createdAt,item.createdAt);
 assert.equal(deferred.add(b,{path:files[0],waitTimeoutMs:600000}).status,'skipped');
 assert(queue.isExpired({origin:'auto-defer',createdAt:item.createdAt,updatedAt:new Date(clock).toISOString()},{}));
 assert(!queue.isExpired({origin:'manual',createdAt:item.createdAt,updatedAt:new Date(clock).toISOString()},{}));
 const store=new (require(path.join(base,'gitstore')).GitStore)(b,queuedCfg);
 assert(!queue.myEntries(store,queuedCfg).some(r=>r.path===files[0]),'Expired automatic wait cannot be promoted');
 assert(core.release(a,[files[0]]).released.includes(files[0]));
 const timedOutGuard=guard(b,files[0],true);assert.match(timedOutGuard.permissionDecisionReason,/budget has expired/);
 assert.equal(fs.readFileSync(path.join(a,files[0]),'utf8'),'owner A\n');
 const retry=cp.spawnSync(process.execPath,[path.join(base,'connector.js'),'todo','--retry',files[0],'--json'],{cwd:b,encoding:'utf8',windowsHide:true,timeout:30000});
 assert.equal(retry.status,0,'Explicit new-task retry clears expired local wait');
 assert(!deferred.load(b).items.some(i=>i.path===files[0]));
 const snapshot=deferred.load(b);snapshot.items.push(item);deferred.save(b,snapshot);
 assert.equal(deferred.add(b,{path:files[0],waitTimeoutMs:600000,sessionId:'new-fixture-session'}).status,'waiting','A new session can plan this file again');
 const unit=path.join(temp,'bounded-wait');
 const fresh=name=>{clock=realNow();deferred.add(unit,{path:name,waitTimeoutMs:600000,sessionId:'unit'});};
 fresh('late');
 const late=await waitForFile(unit,'late',{now:()=>clock,probe:async budget=>{assert(budget<=20000);clock+=610000;return true;}});
 assert.equal(late.status,'timed-out','A late successful probe cannot extend the deadline');
 fresh('unverified');let probes=0;
 const unknown=await waitForFile(unit,'unverified',{now:()=>clock,sleep:async ms=>{clock+=ms;},probe:()=>{probes++;throw Error('Synthetic offline probe');}});
 assert.equal(unknown.status,'timed-out');assert(probes<=61,'Unverified/offline state has bounded polling');
 fresh('cancel');const controller=new AbortController();controller.abort();
 assert.equal((await waitForFile(unit,'cancel',{signal:controller.signal,probe:()=>{throw Error('Cancelled probe must not run');}})).status,'cancelled');
 fresh('replaced');
 const replaced=await waitForFile(unit,'replaced',{now:()=>clock,probe:()=>{deferred.remove(unit,['replaced']);deferred.add(unit,{path:'replaced',waitTimeoutMs:600000,sessionId:'another-unit'});return true;}});
 assert.equal(replaced.status,'cancelled');assert.equal(deferred.load(unit).items.find(i=>i.path==='replaced').status,'waiting','Old waiter cannot alter a replacement task');
 console.log('WAIT BUDGET: simulated 10 minutes without sleeping; no renewed deadline, no late auto-claim, skipped file stays skipped; early release resumes with guard recheck');
}finally{Date.now=realNow;assert.equal(path.dirname(temp),parent);assert(!fs.lstatSync(temp).isSymbolicLink());fs.rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
})().catch(error=>{console.error('Busy-choice integration failed: '+require('../../tools/repository-privacy.cjs').safeLocation(error.message));process.exitCode=1;});
