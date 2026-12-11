'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const deadline=require('../src/main/operation-deadline'),git=require('../src/main/git-service');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{
  const vm=require('vm');
  const source=fs.readFileSync(path.resolve(__dirname,'../src/main/git-service.js'),'utf8');
  const body=source.match(/function controlProcess\([\s\S]*?\n}/)[0];
  let kills=0,drains=0;
  const factory=vm.runInNewContext('('+body+')',{setTimeout,clearTimeout,killTree:()=>{kills++;return Promise.resolve();}});
  const alreadyExited={pid:123,exitCode:0,signalCode:null,
    stdin:{destroy:()=>drains++},stdout:{destroy:()=>drains++},stderr:{destroy:()=>drains++}};
  const ownership=factory(alreadyExited,{timeoutMs:1000});
  await ownership.stop('abort');ownership.cleanup();
  assert.strictEqual(kills,0,'an exited process PID must never be passed to taskkill');
  assert.strictEqual(drains,3,'owned pipes close without killing an unrelated reused PID');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'operation-stop-'));
  try {
    const helper=path.join(root,'step.cjs'),begin=path.join(root,'started'),end=path.join(root,'completed'),work=path.join(root,'work.txt');
    fs.writeFileSync(work,'working file remains intact\n');
    fs.writeFileSync(helper,"const fs=require('fs');fs.writeFileSync(process.argv[2],'started');setTimeout(()=>{fs.writeFileSync(process.argv[3],'completed');process.exit(0);},300);");
    const quote=value=>'"'+value.replace(/\\/g,'/')+'"';
    const alias='!'+[process.execPath,helper,begin,end].map(quote).join(' ');
    let control;
    const running=deadline.run('commit',()=>git.runGit(root,['-c','alias.safe-stop-fixture='+alias,'safe-stop-fixture']),5000,
      {onControl:value=>control=value});
    const at=Date.now();while(!fs.existsSync(begin)&&Date.now()-at<3000)await wait(5);
    assert(fs.existsSync(begin),'real Git child started');control.requestStop();
    const result=await running;assert(result.ok,'current Git command finishes instead of being killed');
    assert(fs.existsSync(end),'descendant completed its durable step');
    assert.strictEqual(fs.readFileSync(work,'utf8'),'working file remains intact\n');
    assert((await git.runGit(root,['--version'])).ok,'cancellation cannot leak into future commands');
    fs.rmSync(begin);fs.rmSync(end);
    const second=deadline.run('stage',async()=>{
      const first=await git.runGit(root,['-c','alias.safe-stop-fixture='+alias,'safe-stop-fixture']);
      assert(first.ok);
      return git.runGit(root,['--version']); // must never launch the next step
    },5000,{onControl:value=>control=value});
    const again=Date.now();while(!fs.existsSync(begin)&&Date.now()-again<3000)await wait(5);
    assert(fs.existsSync(begin));control.requestStop();
    await assert.rejects(second,error=>error.code==='OPERATION_STOPPED');
    assert(fs.existsSync(end),'already-running write was reaped before stop result');
    assert.strictEqual(fs.readFileSync(work,'utf8'),'working file remains intact\n');
    // A helper Git leaves behind (detached auto-maintenance, credential helper) inherits the
    // output pipes. The finished command must not wait for it: Sync hung on exactly this.
    const holder=path.join(root,'holder.cjs'),pidFile=path.join(root,'holder.pid');
    fs.writeFileSync(holder,"const {spawn}=require('child_process');if(process.argv[2]==='hold'){setTimeout(()=>{},20000);}else{process.stdout.write('finished');const c=spawn(process.execPath,[__filename,'hold'],{stdio:['ignore','inherit','inherit'],detached:true});require('fs').writeFileSync(process.argv[2],String(c.pid));c.unref();process.exit(0);}");
    const holdAlias='!'+[process.execPath,holder,pidFile].map(quote).join(' ');
    const heldAt=Date.now();
    const held=await git.runGit(root,['-c','alias.held-pipe-fixture='+holdAlias,'held-pipe-fixture']);
    try{process.kill(Number(fs.readFileSync(pidFile,'utf8')));}catch{}
    await wait(300); // let Windows release the killed helper's working directory
    assert(held.ok&&held.stdout==='finished','output written before exit is kept: '+JSON.stringify(held.stdout));
    assert(Date.now()-heldAt<8000,'an inherited pipe does not hold a finished Git command: '+(Date.now()-heldAt)+'ms');
    console.log('OPERATION STOP: all pass; real Git child finishes, later step blocked, working files retained');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
