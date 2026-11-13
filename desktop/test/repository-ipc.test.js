'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os');
const git = require('../src/main/git-service'), agents = require('../src/main/agent-setup');
const ipc = require('../src/main/ipc');
const hidden = require('../src/main/hidden');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-ipc-'));
const repo = path.join(root, 'repo'), alias = path.join(root, 'alias'); fs.mkdirSync(repo);
fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
const handlers = new Map(), tick = () => new Promise(resolve => setImmediate(resolve));
const manager = { repos: [{path:repo},{path:alias}], listSaved() { return this.repos; }, describe() { return { exists:true }; } };
const original = { commit:git.commit, status:agents.statusAllAsync, realpath:fs.promises.realpath,
  statusAndBranch:git.statusAndBranch, markers:git.conflictMarkers, hidden:hidden.list };
let checks=0;
const check = ok => { assert(ok, 'Repository IPC assertion ' + (checks + 1)); checks++; };
async function waitFor(condition, label) {
 const deadline = Date.now() + 5000;
 while (!condition()) {
  if (Date.now() >= deadline) throw new Error(label);
  await new Promise(resolve => setTimeout(resolve, 1));
 }
}
(async () => {
 let completeEngine; const engineReady = new Promise(resolve => { completeEngine=resolve; });
 agents.statusAllAsync = async () => [];
 ipc.registerIpc({handle:(name,fn)=>handlers.set(name,fn)}, {repoManager:manager,engineReady,isTrustedSender:e=>e.trusted});
 check(ipc.mutationsInFlight()===1); check(ipc.reserveMutationShutdown()===null);
 const call=(name,payload={})=>handlers.get(name)({trusted:true},payload);
 let statusDone=false; const status=call('agents:status').then(r=>{statusDone=true;return r;});
 check((await call('repos:list')).ok); await tick(); check(!statusDone);
 completeEngine(); check((await status).ok); check(ipc.mutationsInFlight()===0);
 let finishFirst, calls=0;
 git.commit=async ()=>{calls++; if(calls===1)await new Promise(resolve=>{finishFirst=resolve;});return {ok:true};};
 const first=call('git:commit',{repo,message:'fixture'});
 await waitFor(() => !!finishFirst, 'First commit did not reach the mutation gate'); check(!!finishFirst);
 const second=call('git:commit',{repo:alias,message:'fixture'});
 await waitFor(() => ipc.mutationsInFlight() === 2 || calls > 1, 'Alias commit did not enter the mutation queue'); check(calls===1);
 finishFirst(); check((await first).ok); check((await second).ok && calls===2);
 check(!(await handlers.get('git:commit')({trusted:false},{repo,message:'fixture'})).ok);
 git.statusAndBranch=async()=>({branch:{branch:'main'},status:{staged:[],unstaged:[],untracked:[],conflicted:[]}});
 hidden.list=async()=>[];
 git.conflictMarkers=async()=>({ok:false,files:[],deferred:true,errorCode:'CONFLICT_CHECK_DEFERRED'});
 const cancelled=await call('git:statusAndBranch',{repo});
 check(!cancelled.ok&&cancelled.errorCode==='GIT_MODEL_READ_TRANSIENT'&&cancelled.aborted&&cancelled.transient);
 git.conflictMarkers=async()=>({ok:true,files:[]});
 const checked=await call('git:statusAndBranch',{repo});
 check(checked.ok&&checked.data.status.markerScanFailed===false);
 git.conflictMarkers=async()=>({ok:false,files:[],errorCode:'CONFLICT_CHECK_FAILED'});
 const unavailable=await call('git:statusAndBranch',{repo});
 check(unavailable.ok&&unavailable.data.status.markerScanFailed===true);
 let releasePath, started=false;
 fs.promises.realpath=async value=>{if(value===repo&&!started){started=true;await new Promise(resolve=>{releasePath=resolve;});}return original.realpath(value);};
 const stale=call('repo:describe',{repo}); await waitFor(() => started, 'Repository validation did not start'); manager.repos=[]; releasePath();
 check((await stale).errorCode==='UNKNOWN_REPOSITORY');
 check((await call('repo:describe',{repo})).errorCode==='UNKNOWN_REPOSITORY');
 ipc.registerIpc({handle:(name,fn)=>handlers.set(name,fn)}, {repoManager:manager,
   engineReady:Promise.reject(Error('fixture preparation failure')),isTrustedSender:e=>e.trusted});
 check(!(await call('agents:status')).ok);
 check((await call('repos:list')).ok);
 check(ipc.mutationsInFlight()===0);
 console.log('REPOSITORY IPC: '+checks+' checks passed');
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>{
 git.commit=original.commit; agents.statusAllAsync=original.status; fs.promises.realpath=original.realpath;
 git.statusAndBranch=original.statusAndBranch;git.conflictMarkers=original.markers;hidden.list=original.hidden;
 if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('repository-ipc-'))throw Error('Fixture boundary');
 fs.rmSync(root,{recursive:true});
});
