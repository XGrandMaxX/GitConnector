'use strict';

// Real files, real Git and deterministic external-save windows. No team remote.
const fs=require('fs'),fsp=fs.promises,path=require('path'),crypto=require('crypto'),cp=require('child_process'),assert=require('assert/strict');
const safetyMain=process.env.GC_TEST_SAFETY_MAIN_DIR||path.resolve(__dirname,'../src/main');
const safe=require(path.join(safetyMain,'discard-undo'));
require.cache[require.resolve('../src/main/discard-undo')]={exports:safe};
const service=require('../src/main/git-service');
const cache=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache'));fs.mkdirSync(cache,{recursive:true});
const root=fs.mkdtempSync(path.join(cache,'discard-concurrency-'));
let checks=0;
const check=(condition,label)=>{assert(condition,label);checks++;console.log('PASS '+label);};
const git=(repo,args)=>{const r=cp.spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000,stdio:['ignore','pipe','pipe']});assert.equal(r.status,0,String(r.stderr).slice(0,160));return r.stdout.trim();};
function fixture(name){const repo=path.join(root,name);fs.mkdirSync(repo);git(repo,['init','-q','-b','main']);git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.invalid']);git(repo,['config','core.autocrlf','false']);fs.writeFileSync(path.join(repo,'tracked.txt'),'BASE000\n');git(repo,['add','.']);git(repo,['commit','-qm','Demo fixture']);return repo;}
const snapshot=(repo,result)=>path.join(repo,'.git','gitconnector','undo',result.undoToken);
const digest=async file=>{const hash=crypto.createHash('sha256');for await(const block of fs.createReadStream(file,{highWaterMark:65536}))hash.update(block);return hash.digest('hex');};

(async()=>{try{
 for(const tracked of [false,true]){
  const repo=fixture(tracked?'tracked-before-mutation':'untracked-before-mutation'),relative=tracked?'tracked.txt':'draft.txt',file=path.join(repo,relative);
  fs.writeFileSync(file,'original draft\n');
  const result=await safe.discard(repo,[relative],async(r,files)=>{fs.writeFileSync(file,'parallel editor save\n');return service.discard(r,files);});
  check(!result.ok&&result.undoToken,'a parallel '+(tracked?'tracked':'untracked')+' save refuses Discard and retains its token');
  check(fs.readFileSync(file,'utf8')==='parallel editor save\n','the newer working bytes survive '+(tracked?'tracked':'untracked')+' Discard');
  check(fs.readFileSync(path.join(snapshot(repo,result),'files',relative),'utf8')==='original draft\n','the original durable copy is still available');
  const kept=result.recoveryPaths.filter(p=>fs.existsSync(p)&&fs.lstatSync(p).isFile());
  check(kept.length===0||kept.some(p=>fs.readFileSync(p,'utf8')==='parallel editor save\n'),'displaced bytes, when present, are the complete newer save');
  check(git(repo,['show',':tracked.txt'])==='BASE000','refusing concurrent Discard never changes the index');
 }
 {
  const repo=fixture('untracked-recreated'),file=path.join(repo,'draft.txt');fs.writeFileSync(file,'original draft\n');
  const rename=fsp.rename.bind(fsp);let injected=false,result;
  try{fsp.rename=async function(from,to){const r=await rename(from,to);if(!injected&&from===file&&String(to).includes(path.sep+'displaced'+path.sep)){injected=true;fs.writeFileSync(file,'new atomic save\n');}return r;};result=await safe.discard(repo,['draft.txt'],service.discard);}finally{fsp.rename=rename;}
  check(injected&&!result.ok&&result.recoveryRequired,'a destination recreated during quarantine is rejected');
  check(fs.readFileSync(file,'utf8')==='new atomic save\n','Discard never removes a newly recreated destination');
  check(result.recoveryPaths.some(p=>fs.existsSync(p)&&fs.lstatSync(p).isFile()&&fs.readFileSync(p,'utf8')==='original draft\n'),'the displaced original is explicitly recoverable');
 }
 {
  const repo=fixture('late-open-descriptor'),file=path.join(repo,'draft.txt');fs.writeFileSync(file,'original draft\n');
  const handle=await fsp.open(file,'r+');const result=await safe.discard(repo,['draft.txt'],service.discard);check(result.ok&&!fs.existsSync(file),'ordinary untracked Discard completes without a live leaf');
  await handle.truncate(0);await handle.writeFile('late descriptor save\n');await handle.sync();await handle.close();
  const displaced=path.join(snapshot(repo,result),'displaced','draft.txt');
  check(fs.readFileSync(displaced,'utf8')==='late descriptor save\n','a late write through an old descriptor stays in displaced recovery');
  check((await safe.undo(repo,result.undoToken)).ok&&fs.readFileSync(file,'utf8')==='late descriptor save\n','Undo restores displaced newer bytes rather than the stale initial copy');
 }
 {
  const repo=fixture('same-size-same-time'),file=path.join(repo,'tracked.txt'),fixed=new Date('2026-01-01T00:00:00Z');fs.writeFileSync(file,'OLDER00\n');
  const result=await safe.discard(repo,['tracked.txt'],async(r,files)=>{const value=await service.discard(r,files);fs.utimesSync(file,fixed,fixed);return value;});assert(result.ok);
  const baseline=fs.statSync(file);fs.writeFileSync(file,'LATEST0\n');fs.utimesSync(file,fixed,fixed);const changed=fs.statSync(file);
  check(changed.size===baseline.size&&changed.mtimeMs===baseline.mtimeMs,'the regression keeps exactly equal size and deliberately restored mtime');
  const denied=await safe.undo(repo,result.undoToken);
  check(!denied.ok&&denied.conflict,'Undo rejects different content despite matching size and mtime');
  check(fs.readFileSync(file,'utf8')==='LATEST0\n','the same-size newer bytes remain intact');
  const forced=await safe.undo(repo,result.undoToken,{force:true});check(forced.ok&&fs.readFileSync(file,'utf8')==='OLDER00\n','explicit forced Undo can still restore the saved version');
 }
 {
  const repo=fixture('unreadable-check'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'draft\n');const result=await safe.discard(repo,['tracked.txt'],service.discard);assert(result.ok);
  const open=fsp.open.bind(fsp);let denied;
  try{fsp.open=async function(selected,...args){if(selected===file)throw Object.assign(new Error('fixture read denied'),{code:'EACCES'});return open(selected,...args);};denied=await safe.undo(repo,result.undoToken);}finally{fsp.open=open;}
  check(!denied.ok&&denied.conflict&&denied.unreadable,'an unreadable current file is an explicit unverifiable conflict');
  check(fs.readFileSync(file,'utf8')==='BASE000\n'&&fs.existsSync(snapshot(repo,result)),'read failure preserves working bytes and the recovery token');
 }
 {
  const repo=fixture('legacy-metadata'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'draft\n');const result=await safe.discard(repo,['tracked.txt'],service.discard);assert(result.ok);
  const manifestFile=path.join(snapshot(repo,result),'manifest.json'),manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8')),stat=fs.statSync(file);
  delete manifest.fingerprintVersion;delete manifest.records[0].postHash;manifest.records[0].post=`file:${stat.size}:${Math.round(stat.mtimeMs*1000)}`;fs.writeFileSync(manifestFile,JSON.stringify(manifest));
  check(!(await safe.undo(repo,result.undoToken)).ok&&fs.existsSync(manifestFile),'old metadata-only Undo tokens are retained but require explicit confirmation');
  check((await safe.undo(repo,result.undoToken,{force:true})).ok,'old recovery bytes remain available through explicit forced Undo');
 }
 {
  const repo=fixture('large-untracked'),file=path.join(repo,'large.bin'),block=Buffer.alloc(65536,23),size=100*1024*1024+17,fd=fs.openSync(file,'w');
  try{for(let offset=0;offset<size;offset+=block.length)fs.writeSync(fd,block,0,Math.min(block.length,size-offset));}finally{fs.closeSync(fd);}
  const original=await digest(file),result=await safe.discard(repo,['large.bin'],service.discard);check(result.ok,'a real file above 100 MiB supports guarded Discard');
  const restored=await safe.undo(repo,result.undoToken);check(restored.ok&&await digest(file)===original,'large-file Undo restores exact streamed bytes without whole-file buffers');
 }
 {
  const repo=fixture('directory-selection'),dir=path.join(repo,'folder');fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'draft.txt'),'keep this');
  const result=await safe.discard(repo,['folder'],service.discard);check(!result.ok&&result.errorCode==='DISCARD_DIRECTORY','whole-directory Discard fails closed with a specific result');
  check(fs.readFileSync(path.join(dir,'draft.txt'),'utf8')==='keep this','directory rejection never mutates any selected bytes');
 }
 {
  const repo=fixture('hardlink-source'),file=path.join(repo,'tracked.txt'),outside=path.join(root,'hardlink-independent.txt');fs.unlinkSync(file);fs.writeFileSync(outside,'hardlink draft\n');fs.linkSync(outside,file);
  const result=await safe.discard(repo,['tracked.txt'],service.discard);check(!result.ok&&fs.readFileSync(file,'utf8')==='hardlink draft\n','an unexpected hardlink fails closed before replacing the selected directory entry');
  check(fs.readFileSync(outside,'utf8')==='hardlink draft\n','an unexpected hardlink target outside the selection is not truncated');
 }
 {
  const repo=fixture('overlapping-retention'),directory=path.join(repo,'.git','gitconnector','undo','a'.repeat(24));
  fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,'manifest.json'),JSON.stringify({createdAt:1}));
  const remove=fsp.rm.bind(fsp);let enter,release,secondSettled=false;
  const entered=new Promise(resolve=>{enter=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
  let first,second;
  try {
   fsp.rm=async function(target,options){if(target===directory){fs.unlinkSync(path.join(directory,'manifest.json'));enter();await blocked;}return remove(target,options);};
   first=safe.cleanup(repo);await entered;second=safe.cleanup(repo).then(()=>{secondSettled=true;});
   await new Promise(resolve=>setTimeout(resolve,30));
   check(!secondSettled&&fs.existsSync(directory),'overlapping cleanup waits for the earlier partially removed snapshot');
   release();await Promise.all([first,second]);
   check(!fs.existsSync(directory),'a completed cleanup promise includes earlier retention removals');
  } finally {release();await Promise.allSettled([first,second]);fsp.rm=remove;}
 }
 {
  const repo=fixture('retention'),file=path.join(repo,'draft.txt');fs.writeFileSync(file,'initial\n');
  const rename=fsp.rename.bind(fsp);let conflict,injected=false;
  try{fsp.rename=async function(from,to){const result=await rename(from,to);if(!injected&&from===file&&String(to).includes(path.sep+'displaced'+path.sep)){injected=true;fs.writeFileSync(file,'newer\n');}return result;};conflict=await safe.discard(repo,['draft.txt'],service.discard);}finally{fsp.rename=rename;}
  assert(!conflict.ok&&injected);
  const failedDir=snapshot(repo,conflict),failedManifest=path.join(failedDir,'manifest.json'),body=JSON.parse(fs.readFileSync(failedManifest,'utf8'));body.createdAt=0;fs.writeFileSync(failedManifest,JSON.stringify(body));
  await safe.cleanup(repo);check(fs.existsSync(failedDir)&&fs.readFileSync(file,'utf8')==='newer\n','unfinished recovery intent never expires automatically');
  const done=await safe.discard(repo,['draft.txt'],service.discard);assert(done.ok);const doneDir=snapshot(repo,done),doneFile=path.join(doneDir,'manifest.json'),complete=JSON.parse(fs.readFileSync(doneFile,'utf8'));complete.createdAt=1;fs.writeFileSync(doneFile,JSON.stringify(complete));
  await safe.cleanup(repo);check(!fs.existsSync(doneDir)&&fs.existsSync(failedDir),'ordinary completed snapshots retain bounded expiry without deleting failed recoveries');
 }
 {
  const repo=fixture('native-unavailable'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'keep current bytes\n');
  const native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;let result;
  try{native.createReplacementSession=async()=>null;result=await safe.discard(repo,['tracked.txt'],service.discard);}finally{native.createReplacementSession=create;}
  check(!result.ok&&result.errorCode==='ATOMIC_REPLACE_UNAVAILABLE','unavailable atomic replacement is an explicit refusal, not a rename fallback');
  check(fs.readFileSync(file,'utf8')==='keep current bytes\n','unsupported native replacement leaves the working leaf complete');
 }
 for(const recreate of [false,true]){
  const repo=fixture(recreate?'native-error-recreated':'native-error-displaced'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'keep displaced bytes\n');
  const native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;let result;
  try{native.createReplacementSession=async()=>({async replace(source,target,backup){await fsp.rename(target,backup);if(recreate)fs.writeFileSync(target,'new destination bytes\n');return {ok:false,errorCode:'ATOMIC_REPLACE_FAILED',nativeCode:1177};},async close(){}});result=await safe.discard(repo,['tracked.txt'],service.discard);}finally{native.createReplacementSession=create;}
  check(!result.ok&&result.recoveryRequired&&result.undoToken,'an interrupted native replacement retains explicit recovery metadata');
  check(fs.readFileSync(file,'utf8')===(recreate?'new destination bytes\n':'keep displaced bytes\n'),'native-error recovery '+(recreate?'never overwrites a recreated target':'restores the missing working leaf without clobber'));
  check(result.recoveryPaths.some(p=>fs.existsSync(p)&&fs.lstatSync(p).isFile()&&fs.readFileSync(p,'utf8')==='keep displaced bytes\n'),'native-error recovery keeps the complete displaced version');
 }
 {
  const repo=fixture('native-point-save'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'initial draft\n');
  const native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;let result;
  try{native.createReplacementSession=async()=>{const session=await create();assert(session);const replace=session.replace.bind(session);session.replace=async(...args)=>{fs.writeFileSync(file,'save at native replacement\n');return replace(...args);};return session;};result=await safe.discard(repo,['tracked.txt'],service.discard);}finally{native.createReplacementSession=create;}
  check(!result.ok&&result.recoveryRequired,'a save in the final native-replacement window is detected after atomic backup');
  check(fs.existsSync(file)&&result.recoveryPaths.some(p=>fs.lstatSync(p).isFile()&&fs.readFileSync(p,'utf8')==='save at native replacement\n'),'the complete late native-window save survives in explicit recovery without a missing tracked leaf');
 }
 {
  const repo=fixture('undo-final-window-save'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'initial draft\n');const discarded=await safe.discard(repo,['tracked.txt'],service.discard);assert(discarded.ok);
  const native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;let result;
  try{native.createReplacementSession=async()=>{const session=await create();assert(session);const replace=session.replace.bind(session);session.replace=async(...args)=>{fs.writeFileSync(file,'save in Undo native window\n');return replace(...args);};return session;};result=await safe.undo(repo,discarded.undoToken);}finally{native.createReplacementSession=create;}
  const rounds=path.join(snapshot(repo,discarded),'undo-displaced');
  check(!result.ok&&result.undoToken&&fs.existsSync(file),'Undo detects a late native-window save and retains a complete working leaf');
  check(fs.readdirSync(rounds).some(name=>fs.readFileSync(path.join(rounds,name,'tracked.txt'),'utf8')==='save in Undo native window\n'),'Undo preserves the exact later save in its recovery directory');
 }
 {
  const repo=fixture('undo-late-close-write'),file=path.join(repo,'tracked.txt');fs.writeFileSync(file,'initial draft\n');const discarded=await safe.discard(repo,['tracked.txt'],service.discard);assert(discarded.ok);
  const handle=await fsp.open(file,'r+'),native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;let result;
  try{native.createReplacementSession=async()=>{const session=await create();assert(session);const close=session.close.bind(session);session.close=async()=>{await close();await handle.truncate(0);await handle.writeFile('save after the final Undo check\n');await handle.sync();};return session;};result=await safe.undo(repo,discarded.undoToken);}finally{native.createReplacementSession=create;await handle.close();}
  const rounds=path.join(snapshot(repo,discarded),'undo-displaced');
  check(result.ok&&fs.readFileSync(file,'utf8')==='initial draft\n','Undo can complete while preserving a late old-descriptor write separately');
  check(fs.readdirSync(rounds).some(name=>fs.readFileSync(path.join(rounds,name,'tracked.txt'),'utf8')==='save after the final Undo check\n'),'completed Undo retains the late bytes rather than immediately deleting its snapshot');
  check((await safe.undo(repo,discarded.undoToken,{force:true})).alreadyRestored,'a spent Undo token cannot be replayed even with force');
  const manifestFile=path.join(snapshot(repo,discarded),'manifest.json'),manifest=JSON.parse(fs.readFileSync(manifestFile,'utf8'));manifest.completedAt=1;manifest.createdAt=0;fs.writeFileSync(manifestFile,JSON.stringify(manifest));
  await safe.cleanup(repo);check(!fs.existsSync(snapshot(repo,discarded)),'completed Undo recovery uses bounded retention instead of an indefinite archive');
 }
 {
  const repo=fixture('hash-read-stability'),file=path.join(repo,'data.bin'),old=Buffer.alloc(128*1024,11),newer=Buffer.alloc(old.length,22);fs.writeFileSync(file,old);
  const open=fsp.open.bind(fsp);let injected=false;
  try{fsp.open=async function(selected,...args){const handle=await open(selected,...args);if(selected===file){const read=handle.read.bind(handle);handle.read=async(...values)=>{const value=await read(...values);if(!injected){injected=true;fs.writeFileSync(file,newer);}return value;};}return handle;};await assert.rejects(()=>safe.fingerprint(file),e=>e.code==='UNDO_UNVERIFIED');}finally{fsp.open=open;}
  check(injected&&fs.readFileSync(file).equals(newer),'a changing streamed read is rejected without changing the newer bytes');
  const lstat=fsp.lstat.bind(fsp);let opened=false;
  try{fsp.lstat=async function(selected,...args){const value=await lstat(selected,...args);return selected===file&&args[0]?.bigint?new Proxy(value,{get(target,key){return key==='size'?BigInt(8*1024*1024*1024)+1n:Reflect.get(target,key);}}):value;};fsp.open=async()=>{opened=true;throw Error('unexpected read');};await assert.rejects(()=>safe.fingerprint(file),e=>e.code==='UNDO_UNVERIFIED');}finally{fsp.lstat=lstat;fsp.open=open;}
  check(!opened,'an oversized content check is refused before allocation or file reads');
 }
 {
  const repo=fixture('directory-byte-check'),dir=path.join(repo,'folder'),file=path.join(dir,'data.txt'),fixed=new Date('2026-01-01T00:00:00Z');fs.mkdirSync(dir);fs.writeFileSync(file,'AAAA');fs.utimesSync(file,fixed,fixed);const before=await safe.fingerprint(dir);fs.writeFileSync(file,'BBBB');fs.utimesSync(file,fixed,fixed);
  check(await safe.fingerprint(dir)!==before,'directory fingerprints include child bytes, not just child names and metadata');
 }
 {
  const repo=fixture('pre-mutation-retention'),file=path.join(repo,'tracked.txt'),native=require(path.join(safetyMain,'atomic-file-replace')),create=native.createReplacementSession;
  try{native.createReplacementSession=async()=>null;for(let i=0;i<23;i++){fs.writeFileSync(file,'keep this draft\n');const result=await safe.discard(repo,['tracked.txt'],service.discard);assert(!result.ok);}}finally{native.createReplacementSession=create;}
  await safe.cleanup(repo);const directory=path.join(repo,'.git','gitconnector','undo'),tokens=fs.readdirSync(directory);
  check(tokens.length<=20,'repeated definitely pre-mutation refusals remain under the normal snapshot cap');
  check(tokens.every(token=>!fs.existsSync(path.join(directory,token,'operation.pending'))),'pre-mutation refusals leave no permanent protected recovery intents');
  check(fs.readFileSync(file,'utf8')==='keep this draft\n','bounded refusal cleanup never alters the working bytes');
 }
 {
  const repo=fixture('unreadable-recovery-policy'),file=path.join(repo,'draft.txt');fs.writeFileSync(file,'recoverable original bytes\n');
  const discarded=await safe.discard(repo,['draft.txt'],service.discard);assert(discarded.ok);
  fs.writeFileSync(path.join(snapshot(repo,discarded),'manifest.json'),'{');await safe.cleanup(repo);
  check(fs.readFileSync(path.join(snapshot(repo,discarded),'displaced/draft.txt'),'utf8')==='recoverable original bytes\n','corrupt recovery metadata cannot authorize automatic deletion of the only saved version');
 }
 console.log('ALL PASS: discard concurrency '+checks+' checks');
}finally{if(path.dirname(root)!==cache||fs.lstatSync(root).isSymbolicLink())throw Error('Unsafe fixture cleanup');fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:250});}})().catch(error=>{console.error('Discard concurrency failed: '+String(error.message).split('\n')[0].slice(0,160));process.exitCode=1;});
