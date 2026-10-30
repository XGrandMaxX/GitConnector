'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),crypto=require('crypto');
const {execFileSync}=require('child_process');
const mainDirectory=process.env.GC_TEST_MAIN_DIR||path.resolve(__dirname,'../src/main');
const gitService=require(path.join(mainDirectory,'git-service'));
const deadline=require(path.join(mainDirectory,'operation-deadline'));
const progress=require(path.join(mainDirectory,'git-progress'));
const {createLargeFiles}=require(path.join(mainDirectory,'git-large-files'));
const root=fs.mkdtempSync(path.join(os.tmpdir(),'gc-lfs-state-'));
let checks=0;
function check(value,message){assert(value,message);checks++;}
function git(repo,args,input){return execFileSync('git',['-c','protocol.ext.allow=never',...args],{cwd:repo,windowsHide:true,encoding:'utf8',input,maxBuffer:1024*1024}).trim();}
function init(name){const repo=path.join(root,name);fs.mkdirSync(repo);git(repo,['init','-b','main']);git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.com']);git(repo,['config','core.autocrlf','false']);return repo;}
async function main(){
  check(progress.parse('migrate: Rewriting commits:  50% (3/6)')?.phase==='lfsPrepare','native preparation progress');
  check(progress.parse('Uploading LFS objects: 20% (1/5), 32 MB | 2 MB/s').percent===20,'native LFS counters');
  check(progress.parse('Uploading LFS objects: 999% (1/5)')===null,'invalid progress rejected');
  check(progress.parse('secret filename or URL')===null,'arbitrary output never forwarded');
  const counters=[];let counterDirectory;
  await deadline.run('prepare',()=>progress.withLfsProgress(root,'lfsPrepareFile',async env=>{
    counterDirectory=path.dirname(env.GIT_LFS_PROGRESS);
    fs.appendFileSync(env.GIT_LFS_PROGRESS,'upload 1/2 50/100 private-name.bin\n');
    await new Promise(resolve=>setTimeout(resolve,250));
  }),5000,{onStep:event=>{if(event.state==='progress')counters.push(event);}});
  check(counters.some(x=>x.percent===50&&x.unit==='file'&&x.bytes===50),'real byte percentages');
  check(!JSON.stringify(counters).includes('private-name'),'filenames excluded from events');
  check(counterDirectory&&!fs.existsSync(counterDirectory)&&!fs.readdirSync(root).some(x=>x.startsWith('gitconnector-progress-')),'private progress cache removed without project files');

  const repo=init('source'),remote=path.join(root,'server.git');git(root,['init','--bare',remote]);
  fs.writeFileSync(path.join(repo,'base.txt'),'Demo fixture\n');git(repo,['add','.']);git(repo,['commit','-m','Initial']);
  git(repo,['remote','add','origin',remote]);
  const pushed=await gitService.push(repo,{remote:'origin',branch:'main',remoteBranch:'main',setUpstream:true});
  check(pushed.ok&&pushed.verified,'Push verified against intended server');
  const head=git(repo,['rev-parse','HEAD']);
  const backup=git(repo,['commit-tree','HEAD^{tree}','-p',head,'-m','Private migration backup']);
  git(repo,['update-ref','refs/gitconnector/lfs-backups/demo',backup]);
  check((await gitService.log(repo)).length===1,'private backups excluded from graph');
  check(await gitService.commitCount(repo)===1,'private backups excluded from count');
  check(!(await gitService.subjects(repo)).includes('Private migration backup'),'private backups excluded from subject hints');
  check(git(repo,['rev-parse','refs/gitconnector/lfs-backups/demo'])===backup,'recovery backup retained');
  check((await gitService.branchInfo(repo)).ahead===0,'confirmed push has no stale unpushed count');
  fs.appendFileSync(path.join(repo,'base.txt'),'Next\n');git(repo,['add','.']);git(repo,['commit','-m','Next']);
  const next=git(repo,['rev-parse','HEAD']);
  fs.writeFileSync(path.join(remote,'hooks','post-receive'),'#!/bin/sh\ngit update-ref refs/heads/main '+head+' '+next+'\n',{mode:0o755});
  const refused=await gitService.push(repo,{remote:'origin',branch:'main',remoteBranch:'main'});
  check(!refused.ok&&refused.code==='PUSH_UNCONFIRMED'&&refused.pushAccepted,'exit 0 with wrong server tip is never success');
  check(git(repo,['rev-parse','HEAD'])===next,'unconfirmed push keeps local commits');

  // Real LFS HTTP upload with backpressure, not fabricated renderer percentages.
  const uploadRepo=init('upload');const body=Buffer.alloc(8*1024*1024,23);
  const oid=crypto.createHash('sha256').update(body).digest('hex');let uploaded=false,server;
  server=http.createServer((request,response)=>{
    if(request.url.startsWith('/demo.git/info/refs')) {
      // Advertise an empty Git server; the LFS fixture still transfers real bytes.
      request.resume();response.setHeader('Content-Type','text/plain');response.end('');
    } else if(request.url==='/demo.git/HEAD') {
      request.resume();response.setHeader('Content-Type','text/plain');response.end('ref: refs/heads/main\n');
    } else if(request.url.endsWith('/objects/batch')) {
      request.resume();request.on('end',()=>{
        response.setHeader('Content-Type','application/vnd.git-lfs+json');
        response.end(JSON.stringify({transfer:'basic',objects:[{oid,size:body.length,actions:{upload:{href:`http://127.0.0.1:${server.address().port}/object`}}}]}));
      });
    } else if(request.url==='/object'&&request.method==='PUT') {
      let bytes=0;const hash=crypto.createHash('sha256');
      request.on('data',chunk=>{bytes+=chunk.length;hash.update(chunk);request.pause();setTimeout(()=>request.resume(),2);});
      request.on('end',()=>{uploaded=bytes===body.length&&hash.digest('hex')===oid;response.statusCode=uploaded?200:422;response.end();});
    } else {request.resume();response.statusCode=404;response.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try {
    git(uploadRepo,['remote','add','origin',`http://127.0.0.1:${server.address().port}/demo.git`]);
    git(uploadRepo,['lfs','install','--local','--skip-repo']);
    fs.writeFileSync(path.join(uploadRepo,'.gitattributes'),'*.bin filter=lfs diff=lfs merge=lfs -text\n');
    fs.writeFileSync(path.join(uploadRepo,'asset.bin'),body);git(uploadRepo,['add','.']);git(uploadRepo,['commit','-m','LFS asset']);
    const events=[];
    const running=deadline.run('push',()=>createLargeFiles({runGit:gitService.runGit}).upload(uploadRepo,{remote:'origin',branch:'main'}),60000,
      {onStep:event=>{if(event.state==='progress')events.push(event);}});
    await new Promise(resolve=>setTimeout(resolve,400));
    check((await gitService.log(uploadRepo)).length===1,'history is readable while LFS is uploading');
    const result=await running;
    check(result.ok&&uploaded,'actual LFS upload has exact server bytes/hash');
    check(events.some(x=>x.phase==='lfsUpload'&&x.unit==='file'&&x.percent>0&&x.percent<100),'intermediate byte progress from native LFS');
    check(events.some(x=>x.phase==='lfsUpload'&&x.percent===100),'native transfer completion');
    check((await gitService.log(uploadRepo)).length===1,'history remains readable during/after LFS');
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  console.log(`ALL PASS: LFS state, progress and server verification (${checks} checks)`);
}
main().catch(e=>{console.error(e.message.slice(0,2000));process.exitCode=1;}).finally(()=>{
  if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('gc-lfs-state-'))throw Error('Unsafe cleanup');
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
});
