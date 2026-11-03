'use strict';
const assert=require('assert/strict'), fs=require('fs'), path=require('path'), os=require('os');
const {execFile}=require('child_process');
const mainDirectory=process.env.GC_TEST_MAIN_DIR||path.resolve(__dirname,'../src/main');
const {createLargeFiles}=require(path.join(mainDirectory,'git-large-files'));
const diagnostics=require('../src/renderer/push-diagnostics');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'gc-lfs-test-'));
const repo=path.join(temp,'source'), remote=path.join(temp,'server.git');
fs.mkdirSync(repo);
let checks=0;
function check(value,message){assert(value,message);checks++;}
function runGit(cwd,args,opts={}){return new Promise(resolve=>{
  const child=execFile('git',['-c','protocol.ext.allow=never',...args],{cwd,windowsHide:true,maxBuffer:opts.maxBuffer||8*1024*1024,
    timeout:opts.timeoutMs||30000,encoding:opts.rawOutput?'buffer':'utf8',env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_GLOBAL:path.join(temp,'empty-config'),...opts.env}},
    (e,stdout,stderr)=>resolve({ok:!e,code:e?.code||0,stdout,stderr}));
  child.stdin.on('error',()=>{});
  if(opts.inputFile)fs.createReadStream(opts.inputFile).pipe(child.stdin);
  else child.stdin.end(opts.input);
});}
async function git(cwd,args,options){const r=await runGit(cwd,args,options);assert(r.ok,r.stderr);return r.stdout.trim();}
async function publishedRefRaces() {
  const scenarios=['known-unrelated','published-ref-deleted','unknown-start','unknown-late','published-branch','published-tag','target-changed','url-changed'];
  for(const scenario of scenarios) {
    const directory=path.join(temp,'ref-race-'+scenario),source=path.join(directory,'source'),server=path.join(directory,'server.git');
    fs.mkdirSync(source,{recursive:true});
    await git(source,['init','-b','main']);await git(source,['config','user.name','DemoUser']);await git(source,['config','user.email','demo@example.invalid']);
    fs.writeFileSync(path.join(source,'README.md'),'Published baseline '+scenario+'\n');await git(source,['add','.']);await git(source,['commit','-m','Published fixture baseline']);
    const base=await git(source,['rev-parse','HEAD']);
    await git(directory,['init','--bare',server]);await git(source,['remote','add','origin',server]);await git(source,['push','-u','origin','main']);
    await git(server,['config','user.name','DemoUser']);await git(server,['config','user.email','demo@example.invalid']);
    fs.writeFileSync(path.join(source,'small.txt'),'Small unpublished ancestor\n');await git(source,['add','.']);await git(source,['commit','-m','Small fixture ancestor']);
    const small=await git(source,['rev-parse','HEAD']),asset=Buffer.alloc(4000,7);
    fs.writeFileSync(path.join(source,'asset.bin'),asset);await git(source,['add','.']);await git(source,['commit','-m','Unpublished large fixture']);
    const earlier=await git(source,['rev-parse','HEAD']);
    if(scenario==='published-ref-deleted') {
      await git(source,['push','origin',earlier+':refs/heads/previously-published']);
      fs.writeFileSync(path.join(source,'later.bin'),Buffer.alloc(4001,9));await git(source,['add','.']);await git(source,['commit','-m','Later unpublished large fixture']);
    }
    const head=await git(source,['rev-parse','HEAD']),tree=await git(source,['hash-object','-t','tree','--stdin','-w'],{input:''});
    const metadata=[];for(let i=0;i<3;i++)metadata.push(await git(source,['commit-tree',tree,'-m','Unrelated fixture snapshot '+scenario+' '+i]));
    await git(source,['push','origin',metadata[0]+':refs/heads/claude-connector']);
    const originalIndex=fs.readFileSync(path.join(source,'.git','index'));
    let probes=0,bulkProofWalks=0,unknown=null,alternate=null;
    const runner=async(cwd,args,options)=>{
      if(args[0]==='rev-list'&&args[1]==='--stdin') {
        bulkProofWalks++;assert(options?.env?.GIT_NO_LAZY_FETCH==='1','Published-history proof must not lazily fetch objects');
      }
      if(cwd===source&&args[0]==='ls-remote') {
        probes++;
        if(scenario==='published-ref-deleted'&&probes===2)await git(source,['push','origin',':refs/heads/previously-published']);
        if(scenario==='known-unrelated'&&probes===3)await git(source,['push','--force-with-lease=refs/heads/claude-connector:'+metadata[0],'origin',metadata[1]+':refs/heads/claude-connector']);
        if(scenario==='known-unrelated'&&probes===4) {
          await git(source,['push','--force-with-lease=refs/heads/claude-connector:'+metadata[1],'origin',metadata[2]+':refs/heads/claude-connector']);
          await git(source,['push','origin',small+':refs/heads/shared-small']);
        }
        if((scenario==='unknown-start'&&probes===3)||(scenario==='unknown-late'&&probes===4)) {
          unknown=await git(server,['commit-tree',base+'^{tree}','-m','Unknown server fixture '+scenario]);
          await git(server,['update-ref','refs/heads/unseen-history',unknown]);
        }
        if(scenario==='published-branch'&&probes===4)await git(source,['push','origin',head+':refs/heads/shared-work']);
        if(scenario==='published-tag'&&probes===4) {
          await git(source,['tag','-a','published-during-preparation','-m','Published fixture tag',head]);
          await git(source,['push','origin','refs/tags/published-during-preparation']);
        }
        if(scenario==='target-changed'&&probes===4)await git(source,['push','origin',head+':refs/heads/main']);
        if(scenario==='url-changed'&&probes===4) {
          alternate=path.join(directory,'alternate-server.git');await git(directory,['init','--bare',alternate]);
          await git(source,['remote','set-url','--push','origin',alternate]);
        }
      }
      return runGit(cwd,args,options);
    };
    const conversion=createLargeFiles({runGit:runner,limit:3000}),sender={},options={remote:'origin',branch:'main',remoteBranch:'main'};
    const inspected=await conversion.inspect(source,options,sender);
    check(inspected.ok&&inspected.count===1,scenario+': outgoing fixture is inspected');
    const result=await conversion.prepare(source,inspected.token,sender);
    if(scenario==='known-unrelated') {
      check(result.ok,scenario+': unrelated known history does not block preparation '+JSON.stringify({code:result.code}));
      check(probes===4&&bulkProofWalks===2,scenario+': late publication is proved with two bulk history walks');
      check(await git(server,['rev-parse','refs/heads/claude-connector'])===metadata[2]&&await git(server,['rev-parse','refs/heads/shared-small'])===small,
        scenario+': advancing orphan snapshots and unchanged ancestors stay published');
      check(await git(source,['rev-parse',result.backupRef])===head&&await git(server,['rev-parse','refs/heads/main'])===base,
        scenario+': original source and published destination are preserved');
    } else if(scenario==='published-ref-deleted') {
      check(result.ok,scenario+': conservative exclusions still allow unpublished work '+JSON.stringify({code:result.code}));
      check((await runGit(source,['merge-base','--is-ancestor',earlier,'HEAD'])).ok,
        scenario+': deleted remote ref never makes previously published history rewriteable');
    } else {
      const expected=scenario.startsWith('unknown')?'LFS_FETCH_FIRST':scenario.startsWith('published')?'LFS_PUBLISHED_HISTORY_CHANGED':'LFS_PLAN_CHANGED';
      check(!result.ok&&result.code===expected,scenario+': concurrent unsafe history is refused '+JSON.stringify({code:result.code}));
      check(await git(source,['rev-parse','HEAD'])===head&&fs.readFileSync(path.join(source,'.git','index')).equals(originalIndex)&&!fs.existsSync(path.join(source,'.gitattributes')),
        scenario+': refusal preserves source branch, index and attributes');
      if(unknown)check(!(await runGit(source,['cat-file','-e',unknown+'^{commit}'],{env:{GIT_NO_LAZY_FETCH:'1'}})).ok,
        scenario+': unseen server history is not silently fetched or rewritten');
      if(alternate)check(await git(source,['remote','get-url','--push','origin'])===alternate,scenario+': external destination change is preserved');
    }
    check(fs.readFileSync(path.join(source,'asset.bin')).equals(asset),scenario+': asset bytes remain unchanged');
  }
}
async function main(){
  check(diagnostics.category('remote: pre-receive hook declined')==='rejected','generic hook is not branch protection');
  check(diagnostics.category('remote: file exceeds 100 MiB limit\npre-receive hook declined')==='large');
  check(diagnostics.category('remote: You are not allowed to push code to protected branches')==='protected');
  check(diagnostics.category('Authentication failed')==='auth');
  check(diagnostics.category('non-fast-forward')==='behind');
  check(diagnostics.category('Git LFS quota exhausted')==='lfsQuota');
  const secret='glpat-'+'fixtureTokenValue';
  const redacted=diagnostics.detail({stderr:`https://user:password@example.com/demo.git?access_token=fixture\nAuthorization: Bearer fixture\n${secret}`});
  check(!/password@|=fixture|Bearer fixture|fixtureTokenValue/.test(redacted),'credentials redacted');
  const long=diagnostics.detail({stderr:'remote: server limit explains this failure\n'+'progress\n'.repeat(10000)});
  check(long.length<=24000 && long.includes('server limit'),'decisive server reply retained');
  await git(repo,['init','-b','main']); await git(repo,['config','user.name','DemoUser']); await git(repo,['config','user.email','demo@example.com']);
  fs.writeFileSync(path.join(repo,'README.md'),'Demo fixture\n'); await git(repo,['add','.']);await git(repo,['commit','-m','Initial']);
  const base=await git(repo,['rev-parse','HEAD']);
  await git(temp,['init','--bare',remote]);await git(repo,['remote','add','origin',remote]);await git(repo,['push','-u','origin','main']);
  // These incompressible, non-LFS blobs exist only in unpublished commits. A
  // revision-difference pack used to include them again after history rewriting.
  for(let i=0;i<64;i++)fs.writeFileSync(path.join(repo,'part-'+i+'.bin'),require('crypto').randomBytes(1800));
  const asset=Buffer.alloc(3500,7);fs.writeFileSync(path.join(repo,'mesh.asset'),asset); await git(repo,['add','.']);await git(repo,['commit','-m','Add asset']);
  asset[4]=9;fs.writeFileSync(path.join(repo,'mesh.asset'),asset);await git(repo,['add','.']);await git(repo,['commit','-m','Update asset']);
  const old=await git(repo,['rev-parse','HEAD']); await git(repo,['branch','other',old]);await git(repo,['tag','local-tag',old]);
  let barrierActive=false, readDuringPreparation=false;
  const boundedRunner=async(cwd,args,options)=>{
    if(args[0]==='pack-objects') {
      assert(!barrierActive,'history is not blocked during isolated preparation');
      assert((await git(repo,['log','-1','--format=%H']))===old,'original history remains readable');
      readDuringPreparation=true;
    }
    if(cwd===repo&&args[0]==='update-ref'&&args[1]==='refs/heads/main')assert(barrierActive,'short adoption has a write barrier');
    return runGit(cwd,args,options);
  };
  const service=createLargeFiles({runGit:boundedRunner,writeBarrier:async(_repo,work)=>{
    barrierActive=true;try{return await work();}finally{barrierActive=false;}
  },limit:3000});const owner={};const opts={remote:'origin',branch:'main',remoteBranch:'main'};
  const preview=await service.inspect(repo,opts,owner);check(preview.ok&&preview.count===2,JSON.stringify(preview));
  check((await service.prepare(repo,preview.token,{})).code==='LFS_PLAN_EXPIRED','sender bound confirmation');
  const dirty=await service.inspect(repo,opts,owner);fs.appendFileSync(path.join(repo,'README.md'),'Local edit\n');
  check((await service.prepare(repo,dirty.token,owner)).code==='LFS_CLEAN_REQUIRED','dirty worktree refused');
  fs.writeFileSync(path.join(repo,'README.md'),'Demo fixture\n');
  const force=await service.inspect(repo,{...opts,force:true},owner);
  check((await service.prepare(repo,force.token,owner)).code==='LFS_NO_FORCE_OR_TAGS');
  fs.writeFileSync(path.join(repo,'.gitattributes'),'Untracked file\n');const collision=await service.inspect(repo,opts,owner);
  check((await service.prepare(repo,collision.token,owner)).code==='LFS_UNTRACKED_ATTRIBUTES','untracked attributes preserved');
  check(fs.readFileSync(path.join(repo,'.gitattributes'),'utf8')==='Untracked file\n');fs.unlinkSync(path.join(repo,'.gitattributes'));
  const locked=await service.inspect(repo,opts,owner);fs.writeFileSync(path.join(repo,'.git','index.lock'),'external lock');
  const blocked=await service.prepare(repo,locked.token,owner);check(!blocked.ok);check(fs.readFileSync(path.join(repo,'.git','index.lock'),'utf8')==='external lock','foreign lock kept');fs.unlinkSync(path.join(repo,'.git','index.lock'));
  const plan=await service.inspect(repo,opts,owner);const result=await service.prepare(repo,plan.token,owner);check(result.ok,JSON.stringify(result));
  check(readDuringPreparation,'history available during LFS preparation');
  check(result.importedBytes<5000,'only new metadata is imported, no duplicate raw asset data');
  const next=await git(repo,['rev-parse','HEAD']);check(next!==old);check(await git(repo,['rev-parse',result.backupRef])===old);
  check(await git(repo,['rev-parse','other'])===old);check(await git(repo,['rev-parse','local-tag'])===old);
  check((await runGit(repo,['merge-base','--is-ancestor',base,next])).ok,'published commit preserved');
  check(fs.readFileSync(path.join(repo,'mesh.asset')).equals(asset),'asset bytes unchanged');
  check((await git(repo,['show','HEAD:mesh.asset'])).startsWith('version https://git-lfs.github.com/spec/v1'));
  check(await git(repo,['status','--porcelain'])==='','worktree clean after adoption');
  check((await service.inspect(repo,opts,owner)).count===0,'no oversized versions left in unpublished range');
  check((await service.inspect(repo,{...opts,tags:true},owner)).count===2,'old raw versions on local tags still warn; no silent tag rewrite');
  const upload=await service.upload(repo,opts);check(upload.ok,JSON.stringify(upload));await git(repo,['push','origin','main']);
  check(await git(remote,['rev-parse','main'])===next,'ordinary fast-forward push succeeded');
  const clone=path.join(temp,'clone');await git(temp,['clone','--branch','main',remote,clone]);
  check(fs.readFileSync(path.join(clone,'mesh.asset')).equals(asset),'full content downloaded via LFS');
  check((await service.prepare(repo,plan.token,owner)).code==='LFS_PLAN_EXPIRED','confirmation single use');
  // A real over-limit blob, generated and compared with bounded chunks.
  const big=path.join(repo,'large.bin'), chunk=Buffer.alloc(1024*1024,13), bigBytes=100*1024*1024+1;
  const output=fs.openSync(big,'wx');try{let n=0;while(n<bigBytes){const size=Math.min(chunk.length,bigBytes-n);fs.writeSync(output,chunk,0,size);n+=size;}}finally{fs.closeSync(output);}
  await git(repo,['add','large.bin']);await git(repo,['commit','-m','Add large binary']);
  const full=createLargeFiles({runGit});const actual=await full.inspect(repo,opts,owner);
  check(actual.ok&&actual.count===1&&actual.largestBytes===bigBytes,'real 100 MiB boundary detected');
  const originalHash=async file=>{const h=require('crypto').createHash('sha256');for await(const b of fs.createReadStream(file))h.update(b);return h.digest('hex');};
  const beforeHash=await originalHash(big);
  const preparationEvents=[];
  const fullResult=await require(path.join(mainDirectory,'operation-deadline')).run('prepare',()=>full.prepare(repo,actual.token,owner),300000,
    {onStep:event=>{if(event.state==='progress')preparationEvents.push(event);}});
  check(fullResult.ok,JSON.stringify(fullResult));
  // Older system LFS builds do not emit clean counters during migration. Releases
  // always run this assertion with the pinned bundled runtime as well.
  const version=(await git(repo,['lfs','version'])).match(/^git-lfs\/(\d+)\.(\d+)/);
  if(Number(version?.[1])>3 || (Number(version?.[1])===3&&Number(version?.[2])>=8))
    check(preparationEvents.some(x=>x.phase==='lfsPrepareFile'&&x.unit==='bytes'&&x.totalBytes===bigBytes),'real migration byte counters');
  check(await originalHash(big)===beforeHash,'large worktree content unchanged');
  check((await full.upload(repo,opts)).ok,'real large object upload');await git(repo,['push','origin','main']);
  await git(clone,['pull','--ff-only']);check(await originalHash(path.join(clone,'large.bin'))===beforeHash,'over-100-MiB round trip verified');
  // A published pointer needs no upload. Endpoint protection is exercised with
  // a genuinely new LFS payload, not by forcing a historical rescan every Push.
  fs.appendFileSync(big,Buffer.from([17]));await git(repo,['add','large.bin']);await git(repo,['commit','-m','New LFS payload']);
  await git(repo,['config','lfs.url','https://example.invalid/unverified']);
  check((await full.upload(repo,opts)).code==='LFS_CUSTOM_ENDPOINT','unverified endpoint never receives assets');
  await git(repo,['config','--unset','lfs.url']);
  fs.writeFileSync(path.join(repo,'rollback.asset'),Buffer.alloc(4000,5));await git(repo,['add','.']);await git(repo,['commit','-m','Rollback fixture']);
  const rollbackHead=await git(repo,['rev-parse','HEAD']);let injected=false;
  const failRunner=async(cwd,args,options)=>{
    if(cwd===repo && args[0]==='update-ref' && args[1]==='refs/heads/main' && args[3]===rollbackHead){
      const r=await runGit(cwd,args,options);if(r.ok){injected=true;return {ok:false,stderr:'Injected adoption failure',stdout:'',code:1};}return r;
    }return runGit(cwd,args,options);
  };
  const faulty=createLargeFiles({runGit:failRunner,limit:3000});const failPlan=await faulty.inspect(repo,opts,owner);
  check(!(await faulty.prepare(repo,failPlan.token,owner)).ok && injected,'injected CAS failure observed');
  check(await git(repo,['rev-parse','HEAD'])===rollbackHead,'branch safely rolled back');
  check(await git(repo,['status','--porcelain'])==='','original index and attribute files retained');
  check(fs.readFileSync(path.join(repo,'rollback.asset')).equals(Buffer.alloc(4000,5)),'failure did not touch asset bytes');
  await publishedRefRaces();
  console.log(`ALL PASS: large files and Push diagnostics (${checks} checks)`);
}
main().catch(e=>{console.error('LFS fixture failed after '+checks+' checks: '+e.message.slice(0,2000));process.exitCode=1;}).finally(()=>{
  if(path.dirname(temp)!==path.resolve(os.tmpdir())||!path.basename(temp).startsWith('gc-lfs-test-'))throw Error('Unsafe fixture cleanup');
  try {fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}
  catch(error){console.log('Task-owned LFS fixture retained for workspace maintenance ('+error.code+').');}
});
