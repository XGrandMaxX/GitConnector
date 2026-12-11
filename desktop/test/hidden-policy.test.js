'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),cp=require('child_process');
if(process.env.GC_TEST_SAFETY_MAIN_DIR){
 const override=require(path.join(process.env.GC_TEST_SAFETY_MAIN_DIR,'hidden'));
 require.cache[require.resolve('../src/main/hidden')]={exports:override};
}
const gitSvc=require('../src/main/git-service'),hidden=require('../src/main/hidden');
const {LockService}=require('../src/main/lock-service');
const cache=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache'));fs.mkdirSync(cache,{recursive:true});
const repo=fs.mkdtempSync(path.join(cache,'hidden-policy-'));
const originalMap=LockService.lockMap;let checks=0;
const check=(ok,label)=>{assert(ok,label);checks++;};
const git=args=>{const r=cp.spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,timeout:10000});assert.equal(r.status,0,String(r.stderr).slice(0,200));return r.stdout.trim();};
async function main(){try{
 git(['init','-q','-b','main']);git(['config','user.name','DemoUser']);git(['config','user.email','demo@example.invalid']);git(['config','core.autocrlf','false']);
 const file=path.join(repo,'tracked.txt'),meta=path.join(repo,'.git/gitconnector-hidden.json');
 fs.writeFileSync(file,'base\n');git(['add','.']);git(['commit','-qm','Demo hidden-policy fixture']);
 check((await hidden.list(repo,gitSvc.out)).length===0,'an absent policy in a new repository is a valid empty set');
 fs.writeFileSync(file,'new private demo work\n');fs.writeFileSync(path.join(repo,'draft.txt'),'draft\n');
 await hidden.hide(repo,['tracked.txt','draft.txt'],gitSvc.out);
 const policy=fs.readFileSync(meta),exclude=fs.readFileSync(path.join(repo,'.git/info/exclude'));
 LockService.lockMap=async()=>({});
 const handlers=new Map();require('../src/main/ipc').registerIpc({handle:(name,fn)=>handlers.set(name,fn)},
   {repoManager:{repos:[{name:'Demo',path:repo}]},isTrustedSender:event=>event.trusted===true});
 const invoke=(name,payload={})=>handlers.get(name)({trusted:true},{repo,...payload});
 for(const [label,broken]of [['truncated','{'],['missing paths','{}'],['invalid row','{"paths":[null]}'],['unsafe row','{"paths":["../outside.txt"]}'],['oversize',Buffer.alloc(1024*1024+1,65)]]){
   fs.writeFileSync(meta,broken);
   await assert.rejects(hidden.list(repo,gitSvc.out),error=>error.code==='HIDDEN_METADATA_UNAVAILABLE');checks++;
   const staged=await invoke('git:stage',{files:['tracked.txt']});
   check(staged.ok&&staged.data.ok===false&&staged.data.staged===0&&staged.data.errorCode==='HIDDEN_METADATA_UNAVAILABLE',label+': real IPC Stage fails closed with a distinct policy error');
   check(git(['show',':tracked.txt'])==='base',label+': failed policy read never stages hidden bytes');
   const discarded=await invoke('git:discard',{files:['tracked.txt']});
   check(!discarded.ok&&discarded.errorCode==='HIDDEN_METADATA_UNAVAILABLE'&&fs.readFileSync(file,'utf8')==='new private demo work\n',label+': Discard never deletes or resets protected work');
   const status=await invoke('git:status');
   check(!status.ok&&status.errorCode==='HIDDEN_METADATA_UNAVAILABLE',label+': status does not replace protected rows with an invented empty policy');
   const partial=await invoke('git:applyLines',{file:'tracked.txt',diff:'',selections:[],reverse:false});
   check(!partial.ok&&partial.errorCode==='HIDDEN_METADATA_UNAVAILABLE',label+': partial Stage cannot bypass an unreadable policy');
   await assert.rejects(hidden.hide(repo,['other.txt'],gitSvc.out),error=>error.code==='HIDDEN_METADATA_UNAVAILABLE');checks++;
   check(fs.readFileSync(meta).equals(Buffer.from(broken))&&fs.readFileSync(path.join(repo,'.git/info/exclude')).equals(exclude),label+': failed mutations preserve metadata and exclude bytes');
   fs.writeFileSync(meta,policy);
 }
 const open=fs.openSync;
 try{fs.openSync=function(target,...args){if(path.resolve(String(target))===meta)throw Object.assign(new Error('fixture denied'),{code:'EACCES'});return open.call(this,target,...args);};
   await assert.rejects(hidden.list(repo,gitSvc.out),error=>error.code==='HIDDEN_METADATA_UNAVAILABLE');checks++;
 }finally{fs.openSync=open;}
 const held=path.join(repo,'.git/hidden-policy.saved');fs.renameSync(meta,held);fs.mkdirSync(meta);
 await assert.rejects(hidden.list(repo,gitSvc.out),error=>error.code==='HIDDEN_METADATA_UNAVAILABLE');checks++;
 fs.rmdirSync(meta);fs.renameSync(held,meta);
 const blocked=await invoke('git:stage',{files:['tracked.txt']});
 check(blocked.data.ok&&blocked.data.staged===0&&blocked.data.blocked.length===1,'restored policy recovers normal hidden-file filtering without a restart');
 await hidden.unhide(repo,['tracked.txt'],gitSvc.out);
 const allowed=await invoke('git:stage',{files:['tracked.txt']});
 check(allowed.data.ok&&allowed.data.staged===1&&git(['show',':tracked.txt'])==='new private demo work','explicit unhide restores ordinary Stage');
 console.log('ALL PASS: hidden policy '+checks+' checks');
}finally{LockService.lockMap=originalMap;if(path.dirname(repo)!==cache||fs.lstatSync(repo).isSymbolicLink())throw Error('Unsafe fixture cleanup');fs.rmSync(repo,{recursive:true,force:true,maxRetries:8,retryDelay:250});}}
main().catch(error=>{console.error(String(error.message).slice(0,400));process.exitCode=1;});
