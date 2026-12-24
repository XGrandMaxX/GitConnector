'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const native = cp.spawnSync; let intercept = null;
cp.spawnSync = function(command,args,options) { return intercept?.(command,args,options) || native.apply(this,arguments); };
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname,'../../scripts');
const {GitStore} = require(path.join(base,'gitstore'));
// Records this process wrote are plain files it can read back itself. These checks are about
// what happens when Git has to answer, as it does once the folder has been packed.
GitStore.prototype._looseObject = () => null;
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname,'../../.cache'));
fs.mkdirSync(cache,{recursive:true}); const repo = fs.mkdtempSync(path.join(cache,'registry-recovery-'));
const git = args => { const r=native('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000});
  assert.equal(r.status,0,'Synthetic Git operation failed: '+args[0]); return r.stdout.trim(); };
let checks=0, failed=false;
const check=(ok,label)=>{assert(ok,label);checks++;};
const refusal=code=>({status:null,stdout:'',stderr:'Synthetic resource failure',error:Object.assign(new Error('Synthetic failure'),{code})});
const isProbe=args=>args.includes('cat-file')&&(args.includes('-e')||args.some(a=>a.startsWith('--batch-check=')));
try {
  git(['init','-q','-b','main']);git(['config','user.name','DemoUser']);git(['config','user.email','demo@example.invalid']);
  git(['commit','--allow-empty','-qm','Synthetic baseline']);
  const cfg={remote:'origin',syncBranch:'claude-connector',integrationBranch:'main'};
  const store=new GitStore(repo,cfg);store.ensureBranch({allowFetch:false});
  store.write([{path:'locks/claim.json',content:'{"owner":"DemoUser#1","status":"active"}'}],'Synthetic claim');
  const good=store.localTip(), baseline=store._lsTree(good);
  check(store._rev('HEAD')===git(['rev-parse','HEAD']),'unrelated symbolic revisions retain native Git resolution');
  check(store.healBrokenRefs().length===0&&store.localTip()===good,'a healthy registry is preserved');
  // A loose reference is read without Git; only a packed one still depends on a process.
  git(['pack-refs','--all']);
  for(const code of ['EAGAIN','ENOMEM','EIO','ENOENT','ETIMEDOUT']) {
    intercept=(_command,args)=>args.includes('rev-parse')&&args.includes(store.localRef)?refusal(code):null;
    try {assert.throws(()=>store.localTip(),{code:'COORDINATION_READ_UNVERIFIED'});checks++;}
    finally {intercept=null;}
    check(git(['rev-parse',store.localRef])===good,'failed resolution cannot turn a healthy registry into absence: '+code);
  }
  for(const read of [()=>store.captureSnapshotTip(),()=>new GitStore(repo,cfg).ensureBranch({allowFetch:false})]) {
    intercept=(_command,args)=>args.includes('rev-parse')&&args.includes(store.localRef)?refusal('EAGAIN'):null;
    try {assert.throws(read,{code:'COORDINATION_READ_UNVERIFIED'});checks++;}
    finally {intercept=null;}
    check(git(['rev-parse',store.localRef])===good,'uncertain startup and snapshot reads preserve the live reference');
  }
  check(store._rev('refs/../outside')===null,'invalid configured references remain outside repair');
  const empty=git(['rev-parse','HEAD']);git(['update-ref',store.remoteRef,empty]);
  for(const side of ['both','local','remote']) {
    const merging=new GitStore(repo,cfg);
    intercept=(_command,args)=>args.includes('cat-file')&&args.includes('commit')&&
      (args.includes(side==='remote'?empty:good)||(side==='both'&&args.includes(empty)))?refusal('EAGAIN'):null;
    try {assert.throws(()=>merging.reconcile(),{code:'COORDINATION_READ_UNVERIFIED'});checks++;}
    finally {intercept=null;}
    check(git(['rev-parse',store.localRef])===good,'failed tree reads cannot adopt a smaller remote snapshot: '+side);
  }
  for(const code of ['EAGAIN','ENOMEM','EIO','ENOENT','ETIMEDOUT']) {
    let injected=false;
    intercept=(_command,args)=>{if(!injected&&args.includes('cat-file')&&args.includes('-e')){injected=true;return refusal(code);}};
    try { check(store.healBrokenRefs().length===0&&injected,'a transient failed probe is independently rechecked: '+code); }
    finally {intercept=null;}
    check(store.localTip()===good&&store._lsTree(good).size===baseline.size,'transient failure cannot delete unpublished claims: '+code);
  }
  const uncertain=[
    ()=>refusal('EAGAIN'),
    ()=>({status:128,stdout:'',stderr:'Synthetic read failure'}),
    ()=>({status:0,stdout:'partial',stderr:''}),
    ()=>({status:0,stdout:good+' missing\n',stderr:'Synthetic object read warning'}),
    ()=>({status:0,stdout:good+' missing\nextra\n',stderr:''}),
  ];
  for(const respond of uncertain) {
    intercept=(_command,args)=>isProbe(args)?(args.includes('-e')?refusal('EIO'):respond()):null;
    try {assert.throws(()=>store.healBrokenRefs(),{code:'COORDINATION_READ_UNVERIFIED'});checks++;}
    finally {intercept=null;}
    check(store.localTip()===good,'persistent, partial or ambiguous reads preserve the healthy ref');
  }
  const refFile=path.join(repo,'.git',...store.localRef.split('/')), missing='deadbeef'.repeat(5);
  git(['update-ref','-d',store.localRef,good]);check(store.localTip()===null,'a native silent absent-ref result remains distinguishable from failure');
  git(['update-ref',store.localRef,good]);
  fs.writeFileSync(refFile,missing+'\n');
  check(store.healBrokenRefs().includes(store.localRef)&&!store.localTip(),'native explicit missing-object proof still repairs a dangling ref');
  git(['update-ref',store.localRef,good]);
  fs.writeFileSync(refFile,missing+'\n');
  let raced=false;
  intercept=(_command,args)=>{if(!raced&&args.includes('update-ref')&&args.includes('-d')&&args.includes(store.localRef)){
    raced=true;git(['update-ref',store.localRef,good]);}return null;};
  try {check(store.healBrokenRefs().length===0&&raced,'a lost deletion CAS never reports a successful repair');}
  finally {intercept=null;}
  check(store.localTip()===good,'a concurrent repair preserves the new healthy ref');
  for(const allowFetch of [false,true]) {
    git(['update-ref','-d',store.localRef,good]);
    const initializing=new GitStore(repo,cfg);initializing.fetch=()=>false;
    const cas=initializing._casLocal.bind(initializing);let created=false;
    initializing._casLocal=(candidate,expected)=>{
      if(!created){created=true;git(['update-ref',store.localRef,good]);}
      return cas(candidate,expected);
    };
    initializing.ensureBranch({allowFetch});
    check(created&&initializing.localTip()===good,'concurrent startup cannot replace an existing registry: '+allowFetch);
    check(initializing._lsTree(good).size===baseline.size,'concurrent startup preserves all original entries: '+allowFetch);
  }
  check(git(['status','--porcelain'])==='','repair fixtures never change the working copy or user index');
  console.log('ALL PASS: registry recovery safety '+checks+' checks');
} catch(error) {failed=true;console.error(String(error.message).split(repo).join('[fixture]'));process.exitCode=1;}
finally {intercept=null;cp.spawnSync=native;if(path.dirname(repo)!==cache||fs.lstatSync(repo).isSymbolicLink())throw Error('Unsafe fixture cleanup');
  if(!failed)fs.rmSync(repo,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
