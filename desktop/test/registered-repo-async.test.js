'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const main = process.env.GC_TEST_SAFETY_MAIN_DIR || path.resolve(__dirname, '../src/main');
const security = require(path.join(main,'ipc-security'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, {recursive:true});
const temporary = fs.mkdtempSync(path.join(cache, 'registered-async-'));
const first = path.join(temporary,'earlier'), repo = path.join(temporary,'repo'), alias = path.join(temporary,'alias');
for (const folder of [first,repo]) fs.mkdirSync(folder);
fs.symlinkSync(repo,alias,process.platform === 'win32' ? 'junction' : 'dir');
const original = {exists:fs.existsSync, realpath:fs.realpathSync, access:fs.promises.access, asyncRealpath:fs.promises.realpath};
let checks = 0, failed = false;
const check = (ok,label) => {assert(ok,label); checks++;};
const tick = () => new Promise(resolve=>setImmediate(resolve));
(async()=>{
 const manager={repos:[{path:first},{path:repo},{path:alias}]};
 const expected = [first,repo,alias,temporary].map(value=>security.registeredRepo(manager,value));
 let synchronousReads=0;
 fs.existsSync=()=>{synchronousReads++;throw Error('Synchronous disk access is forbidden in this lookup');};
 fs.realpathSync=()=>{synchronousReads++;throw Error('Synchronous disk access is forbidden in this lookup');};
 fs.realpathSync.native=fs.realpathSync;
 for (const [i,value] of [first,repo,alias,temporary].entries())
  check(await security.registeredRepoAsync(manager,value)===expected[i], 'saved-repository and first-alias mapping matches the established boundary');
 check(synchronousReads===0,'normal later-project IPC lookup performs no synchronous filesystem reads');
 check(await security.registeredRepoAsync(manager,null)===null,'absent repository is refused');
 check(await security.registeredRepoAsync(manager,12)===null,'non-string repository is refused');
 check(await security.registeredRepoAsync({repos:[]},repo)===null,'unsaved repository is refused');
 check(await security.registeredRepoAsync({repos:[null,{path:12},{path:repo}]},repo)===repo,'malformed saved entries cannot widen the boundary');

 let releaseAccess, delayed=false, settled=false;
 fs.promises.access=async value=>{
  if(value===first&&!delayed){delayed=true;await new Promise(resolve=>{releaseAccess=resolve;});}
  return original.access(value);
 };
 const pending=security.registeredRepoAsync(manager,repo).then(value=>{settled=true;return value;});
 await tick();
 check(!delayed&&settled,'an exact saved project does not inspect an earlier slow disk');
 let uiTick=false;await new Promise(resolve=>setImmediate(()=>{uiTick=true;resolve();}));
 check(uiTick&&settled,'the main event loop and selected project remain available');
 if (releaseAccess) releaseAccess();
 check(await pending===repo,'completion retains the correctly saved project');
 fs.promises.access=original.access;

 let releasePath, pathStarted=false;
 const removed={repos:[{path:repo}]};
 fs.promises.realpath=async value=>{
  if(value===repo&&!pathStarted){pathStarted=true;await new Promise(resolve=>{releasePath=resolve;});}
  return original.asyncRealpath(value);
 };
 const removedRequest=security.registeredRepoAsync(removed,alias);
 while(!pathStarted) await tick();
 removed.repos=[];releasePath();
 check(await removedRequest===null,'a repository removed during alias I/O cannot authorize the request');
 fs.promises.realpath=original.asyncRealpath;
 check(await security.registeredRepoAsync(manager,alias)===alias,'exact saved aliases retain their saved spelling; IPC serializes physical roots separately');
 console.log('ALL PASS: registered repository async '+checks+' checks');
})().catch(error=>{failed=true;console.error(String(error.message).split(cache).join('[cache]'));process.exitCode=1;}).finally(()=>{
 fs.existsSync=original.exists;fs.realpathSync=original.realpath;
 fs.promises.access=original.access;fs.promises.realpath=original.asyncRealpath;
 if(path.dirname(temporary)!==cache||fs.lstatSync(temporary).isSymbolicLink())throw Error('Unsafe fixture cleanup');
 if(!failed)fs.rmSync(temporary,{recursive:true,force:true,maxRetries:5,retryDelay:100});
});
