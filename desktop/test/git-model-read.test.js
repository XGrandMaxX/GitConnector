'use strict';
const assert = require('assert/strict');
const {processFailure, modelReadError, createModelReader} = require('../src/main/git-model-read');
let passed = 0;
async function check(name, fn) {await fn(); passed++;}
const ok = {ok:true, stdout:'actual data'}, crash = {ok:false, ...processFailure({code:-1073741819},'',null,1000)};
function fixture(results, {writing=false, cancelled=false}={}) {
  const calls=[], waits=[];
  const reader=createModelReader({run:async(...args)=>{calls.push(args);return results.shift();},
    wait:async(ms,abort)=>{waits.push([ms,abort]);return !cancelled;},writeActive:()=>writing,signal:value=>value});
  return {reader,calls,waits};
}
(async()=>{
  await check('silent Windows process crashes retain code and hexadecimal diagnosis',()=>{
    assert(crash.stderr.includes('-1073741819') && crash.stderr.includes('0xC0000005')); assert(crash.retryable);
  });
  await check('Windows crashes after line-ending warnings show the crash before intact warnings',()=>{
    const warning='warning: in the working copy of example.txt, CRLF will be replaced by LF';
    for (const code of [-1073741819, 0xC0000005]) {
      const failure=processFailure({code},warning+'\n',null,1000);
      assert(failure.stderr.startsWith(`Git exited with code ${code} (0xC0000005).\n\n`));
      assert(failure.stderr.endsWith(warning));assert.equal(failure.exitCode,code);assert(failure.retryable);
      const error=modelReadError(['status'],{ok:false,...failure});
      assert(error.detail.startsWith('Git exited with code '));assert(error.transient);
    }
  });
  await check('successful line-ending warnings remain warnings, not a process failure',()=>{
    const warning='warning: line-ending normalization';
    const result=processFailure(null,warning+'\n',null,1000);
    assert.equal(result.stderr,warning);assert.equal(result.exitCode,null);assert(!result.retryable);
    assert.equal(processFailure(null,'',null,1000).stderr,'');
  });
  await check('failed spawn and signals have concrete diagnoses without echoing command arguments',()=>{
    assert.equal(processFailure({code:'ENOENT',message:'private command arguments'},'',null,100).stderr,'Git could not run (ENOENT).');
    assert.equal(processFailure({signal:'SIGKILL'},'',null,100).stderr,'Git was terminated by SIGKILL.');
    assert(!processFailure({code:'ENOENT'},'',null,100).retryable);
  });
  await check('normal Git errors preserve stderr and are not treated as a process crash',()=>{
    const failure=processFailure({code:128},'fatal: invalid index\n',null,100);
    assert.equal(failure.stderr,'fatal: invalid index');assert(!failure.retryable);
    assert(processFailure({code:1},'',null,100).stderr.includes('code 1'));
  });
  await check('deadlines, deliberate cancellation and buffer caps never get retried',()=>{
    for(const reason of ['timeout','abort','maxBuffer'])assert(!processFailure({code:-1073741819},'',reason,100).retryable);
    assert.equal(processFailure({code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'},'',null,100).stderr,'Git output exceeded the configured buffer limit.');
  });
  await check('warnings cannot hide termination, launch failure, timeout or buffer limits',()=>{
    const warning='warning: line-ending normalization';
    for (const [error,reason,prefix] of [
      [{signal:'SIGKILL'},null,'Git was terminated by SIGKILL.'],
      [{code:'ENOENT',message:'private command arguments'},null,'Git could not run (ENOENT).'],
      [{code:-1073741819},'timeout','git command timed out after 100 ms'],
      [{code:-1073741819},'abort','git command cancelled'],
      [{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'},null,'Git output exceeded the configured buffer limit.'],
      [{code:-1073741819},'maxBuffer','Git output exceeded the configured buffer limit.'],
    ]) {
      const failure=processFailure(error,warning,reason,100);
      assert.equal(failure.stderr,`${prefix}\n\n${warning}`);
      assert(!failure.stderr.includes('private command arguments'));
      if(reason)assert(!failure.retryable);
    }
  });
  await check('a successful empty output remains a real empty model',async()=>{
    const f=fixture([{ok:true,stdout:''}]);assert.equal(await f.reader('repo',['status']), '');assert.equal(f.calls.length,1);
  });
  await check('a temporary crash gets one safe read-only retry and can recover',async()=>{
    const f=fixture([crash,ok]);assert.equal(await f.reader('repo',['status'],{timeoutMs:1000}),ok.stdout);
    assert.equal(f.calls.length,2);assert.equal(f.waits[0][0],120);
    assert(f.calls.every(([, ,opts])=>opts.readOnly===true && opts.timeoutMs===1000));
  });
  await check('a repeated crash remains an explicit failure, never a fabricated empty model',async()=>{
    const f=fixture([crash,crash]);await assert.rejects(f.reader('repo',['status']),e=>e.code==='GIT_MODEL_READ_TRANSIENT' && e.detail.includes('0xC0000005'));
    assert.equal(f.calls.length,2);
  });
  await check('a writer keeps priority and no retry waits behind it',async()=>{
    const f=fixture([crash],{writing:true});await assert.rejects(f.reader('repo',['status']));assert.equal(f.calls.length,1);assert.equal(f.waits.length,0);
  });
  await check('ordinary repository failures are surfaced without automatic retries',async()=>{
    const f=fixture([{ok:false,...processFailure({code:128},'fatal: invalid index',null,100)}]);
    await assert.rejects(f.reader('repo',['status']),e=>e.code==='GIT_MODEL_READ_FAILED' && e.message.includes('invalid index'));
    assert.equal(f.calls.length,1);
  });
  await check('allowFailure only accepts normal nonzero probes',async()=>{
    const f=fixture([{ok:false,code:1,stderr:'no upstream'}]);assert.equal(await f.reader('repo',['rev-parse'],{allowFailure:true}),null);
    for(const failure of [crash,{ok:false,aborted:true},{ok:false,timedOut:true},{ok:false,tooLarge:true},
      {ok:false,processErrorCode:'ENOENT'},{ok:false,signal:'SIGTERM'}]) {
      const f=fixture([failure,failure]);await assert.rejects(f.reader('repo',['rev-parse'],{allowFailure:true}));
    }
  });
  await check('cancellation during retry delay prevents another Git process',async()=>{
    const f=fixture([crash],{cancelled:true});await assert.rejects(f.reader('repo',['status']),e=>e.aborted && e.transient);
    assert.equal(f.calls.length,1);
  });
  await check('a retry that discovers a permanent error reports that final cause',async()=>{
    const f=fixture([crash,{ok:false,stderr:'fatal: not a repository'}]);
    await assert.rejects(f.reader('repo',['status']),e=>e.code==='GIT_MODEL_READ_FAILED' && e.detail==='fatal: not a repository');
  });
  await check('structured errors keep the command and diagnosis for IPC and a console link',()=>{
    const e=modelReadError(['status','--porcelain=v1'],crash);
    assert.equal(e.name,'GitModelReadError');assert.equal(e.command,'status');assert(e.detail.length>0 && !e.aborted && !e.timedOut);
  });
  await check('the real Git process wrapper retains a failed spawn with empty stderr',async()=>{
    const path=require('path'),service=require('../src/main/git-service');
    const r=await service.runGit(__dirname,['status'],{readOnly:true,timeoutMs:1000,env:{PATH:path.join(__dirname,'no-git-fixture-bin')}});
    assert(!r.ok && r.processErrorCode==='ENOENT' && r.stderr.includes('ENOENT'));
  });
  console.log('GIT MODEL READ: '+passed+' checks passed');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
