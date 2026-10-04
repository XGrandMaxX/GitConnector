'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os');
const times=require('../src/main/file-recency');
let count=0;const check=(value,message)=>{assert(value,message);count++;};
(async()=>{
  const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'file-recency-'));
  const repo=path.join(temporary,'repo'),outside=path.join(temporary,'outside');
  fs.mkdirSync(path.join(repo,'src'),{recursive:true});fs.mkdirSync(outside);
  const name='src/demo.txt',file=path.join(repo,name);fs.writeFileSync(file,'demo');
  fs.writeFileSync(path.join(outside,'private.txt'),'fixture');
  fs.utimesSync(file,new Date(100000),new Date(100000));
  try{
    let reply=await times.read(repo,[name,name,'missing.txt']);
    check(reply.files.length===2&&reply.files[0].modifiedMs===100000&&reply.files[0].createdMs>0,'metadata is real and duplicate paths coalesce');
    check(reply.files[1].modifiedMs===0&&reply.files[1].createdMs===0,'missing files have unknown timestamps, not now');
    for(const bad of ['../outside/private.txt','/absolute','.git/config','src/../../outside','src\0bad']){await assert.rejects(()=>times.read(repo,[bad]));count++;}
    await assert.rejects(()=>times.read(repo,Array(513).fill(name)));count++;
    await assert.rejects(()=>times.read(repo,null));count++;
    fs.utimesSync(file,new Date(200000),new Date(200000));
    check((await times.read(repo,[name])).files[0].modifiedMs===100000,'cache avoids repeated filesystem work');
    times.invalidate(repo,[name]);check((await times.read(repo,[name])).files[0].modifiedMs===200000,'watch invalidation refreshes real timestamp');
    fs.unlinkSync(file);times.invalidate(repo);check((await times.read(repo,[name])).files[0].modifiedMs===0,'deletion clears metadata safely');
    // Directory links must never turn the metadata endpoint into an outside-file oracle.
    fs.symlinkSync(outside,path.join(repo,'link'),process.platform==='win32'?'junction':'dir');
    check((await times.read(repo,['link/private.txt'])).files[0].modifiedMs===0,'directory symlinks/junctions are not followed');
    const names=Array.from({length:512},(_,i)=>`src/file-${i}.txt`);
    for(const p of names)fs.writeFileSync(path.join(repo,p),'fixture');
    const fsp=fs.promises,original=fsp.lstat,readFile=fsp.readFile;let active=0,peak=0,contentReads=0;
    fsp.lstat=async(...args)=>{active++;peak=Math.max(peak,active);try{return await original.apply(fsp,args);}finally{active--;}};
    fsp.readFile=async()=>{contentReads++;throw Error('File contents must not be read');};
    try{reply=await times.read(repo,names);}finally{fsp.lstat=original;fsp.readFile=readFile;}
    check(reply.files.length===512&&reply.files.every(x=>x.modifiedMs>0),'full batch returned');
    check(peak<=8&&contentReads===0,'at most eight async metadata workers and no file-content reads');
    // Invalidation arriving while stat is in flight must not reseed stale cached values.
    let release,entered;const ready=new Promise(r=>entered=r),wait=new Promise(r=>release=r);
    const race=names[0];times.invalidate(repo,[race]);
    fsp.lstat=async(target,...args)=>{const st=await original.call(fsp,target,...args);if(target===path.join(repo,race)){entered();await wait;}return st;};
    const pending=times.read(repo,[race]);await ready;times.invalidate(repo,[race]);fs.utimesSync(path.join(repo,race),new Date(300000),new Date(300000));release();await pending;fsp.lstat=original;
    check((await times.read(repo,[race])).files[0].modifiedMs===300000,'in-flight stale reads cannot overwrite an invalidated cache');
  }finally{fs.rmSync(temporary,{recursive:true,force:true});}
  console.log(`ALL PASS: file recency ${count} checks`);
})().catch(()=>{console.error('FAIL: file recency assertion');process.exitCode=1;});
