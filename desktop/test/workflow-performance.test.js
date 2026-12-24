'use strict';
// Cold object stores, identical input bytes, real LFS filters. Native fallback runs
// second (with warmer filesystem caches), so cache order does not favour the new path.
const fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),crypto=require('crypto'),assert=require('assert/strict');
const service=require('../src/main/git-service');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-performance-'));
const git=(repo,args)=>{const r=cp.spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:1024*1024});assert.equal(r.status,0,'fixture Git operation failed');return r.stdout.trim();};
(async()=>{
  let checks=0;const check=(ok,label)=>{assert(ok,label);checks++;};
  const source=path.join(directory,'input');fs.mkdirSync(source);
  const files=[];let bytes=0;
  // Above the 64 MiB plan limit in total; five times more data took a minute and proved nothing else.
  const data=crypto.randomBytes(3*1024*1024);
  for(let i=0;i<600;i++){
    const name=i<32?'Large-'+i+'.bin':i<60?'Lfs-'+i+'.lfs':'Small-'+i+(i%2?'.meta':'.cs');
    let body;
    if(i<60){data.writeUInt32LE(i,0);body=i<32?data:data.subarray(0,512*1024);}
    else body=Buffer.from('fixture '+i+'\n'+('  value: 123456789\n').repeat(60));
    fs.writeFileSync(path.join(source,name),body);files.push(name);bytes+=body.length;
  }
  function client(name){const repo=path.join(directory,name);fs.mkdirSync(repo);git(repo,['init','-q','-b','main']);git(repo,['config','user.name','Performance Test']);git(repo,['config','user.email','performance@example.test']);git(repo,['config','gc.auto','0']);git(repo,['lfs','install','--local']);fs.writeFileSync(path.join(repo,'.gitattributes'),'*.lfs filter=lfs diff=lfs merge=lfs -text\n');git(repo,['add','.gitattributes']);git(repo,['commit','-qm','fixture baseline']);for(const file of files)fs.linkSync(path.join(source,file),path.join(repo,file));return repo;}
  const fast=client('fast'),native=client('native');
  const phases=[];let start=performance.now();
  const staged=await service.stage(fast,files,{onBulkProgress:p=>phases.push(p.phase)});
  const stageMs=Math.round(performance.now()-start);check(staged.ok,'mixed Stage succeeds');
  check(process.platform!=='win32'||phases.includes('prepare')&&phases.includes('pack'),'LFS mixed selection uses durable preparation');
  const fastTree=git(fast,['write-tree']);
  start=performance.now();
  const baseline=await service.runGit(native,[...(process.platform==='win32'?['-c','core.fsyncMethod=batch']:[]),'add','--pathspec-from-file=-','--pathspec-file-nul'],{input:files.join('\0')+'\0',env:{GIT_LITERAL_PATHSPECS:'1'},timeoutMs:600000});
  const nativeStageMs=Math.round(performance.now()-start);check(baseline.ok,'native fallback baseline succeeds');
  check(git(native,['write-tree'])===fastTree,'complete mixed index is byte-identical to native Git');
  const sizes=await require('../src/main/change-sizes').createChangeSizes({runGit:service.runGit}).measure(fast,{staged:files});
  check(sizes.staged.complete&&sizes.staged.bytes===bytes,'size includes full LFS payloads instead of pointers');
  start=performance.now();const unstaged=await service.unstage(fast,files,{renameSources:[]});const unstageMs=Math.round(performance.now()-start);
  check(unstaged.ok&&git(fast,['diff','--cached','--name-only'])==='','bulk Unstage clears only the selected index entries');
  start=performance.now();const status=await service.status(fast);const refreshMs=Math.round(performance.now()-start);
  check(status.untracked.length===files.length,'post-Unstage status retains every working file');
  check(fs.statSync(path.join(fast,'Large-0.bin')).size===data.length,'working asset survives both operations');
  console.log('WORKFLOW PERFORMANCE: '+checks+' checks passed; '+JSON.stringify({files:files.length,bytes,lfsFiles:28,nativeStageMs,stageMs,stageSpeedup:Number((nativeStageMs/stageMs).toFixed(2)),unstageMs,refreshMs}));
})().catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>{const target=path.resolve(directory);if(path.dirname(target)!==path.resolve(os.tmpdir())||fs.lstatSync(target).isSymbolicLink())throw Error('Unsafe fixture cleanup');fs.rmSync(target,{recursive:true,force:true,maxRetries:5,retryDelay:150});});
