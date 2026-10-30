'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const native = cp.spawnSync; let moveTracking = null;
cp.spawnSync = function(command,args,options) {
  const r = native.apply(this,arguments);
  if (args.includes('push') && r.status === 0 && moveTracking) {
    const value = moveTracking; moveTracking = null;
    assert.equal(native('git',['update-ref','refs/remotes/origin/claude-connector',value],
      {cwd:options.cwd,encoding:'utf8',windowsHide:true}).status,0);
  }
  return r;
};
const base = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname,'../../scripts');
const {GitStore} = require(path.join(base,'gitstore')), locks = require(path.join(base,'locks'));
const {metadataOnly} = require(path.join(base,'registry-push'));
const root = fs.mkdtempSync(path.join(os.tmpdir(),'gc-append-registry-'));
const remote = path.join(root,'server.git'); let checks = 0;
const check = (ok,label) => {assert(ok,label); checks++;};
const run = (cwd,args) => native('git',args,{cwd,encoding:'utf8',windowsHide:true,timeout:15000});
const git = (cwd,args) => {const r=run(cwd,args);assert.equal(r.status,0,'Synthetic Git: '+args[0]);return r.stdout.trim();};
const claim = (name,owner) => ({path:locks.lockStorePath(name),content:JSON.stringify({path:name,owner,status:'active',mode:'file',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()})});
const cfg = {remote:'origin',syncBranch:'claude-connector',integrationBranch:'main'};
const rows = () => new Set(git(remote,['ls-tree','-r','--name-only','refs/heads/claude-connector']).split('\n'));
function client(name) {
  const repo=path.join(root,name);fs.mkdirSync(repo);git(repo,['init','-q','-b','main']);
  git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.invalid']);
  git(repo,['commit','--allow-empty','-qm','Synthetic baseline']);git(repo,['remote','add','origin',remote]);
  const store=locks.attachIndex(new GitStore(repo,cfg));store.ensureBranch({allowFetch:false});return{repo,store};
}
try {
  fs.mkdirSync(remote);git(remote,['init','--bare','-q']);const a=client('a'),b=client('b');
  const protectedClaim=claim('Assets/Protected.unity','DemoA#1');a.store.write([protectedClaim],'Synthetic claim');
  check(a.store.push(15000).ok,'ordinary unprotected publication still works');
  const first=a.store.remoteTip();
  check(git(a.repo,['rev-list','--parents','-n','1',first])===first,'rolling mode stays unchanged without explicit opt-in');
  const small=b.store.localTip();
  check(run(b.repo,['push','--quiet','--force-with-lease=refs/heads/claude-connector:'+first,'origin',small+':refs/heads/claude-connector']).status===0,
    'an unprotected legacy rewrite can replace a verified complete registry');
  check(!rows().has(protectedClaim.path),'the native reproduction confirms the lost-claim failure');
  a.store.fetch(15000,{registryOnly:true});check(a.store.push(15000).ok&&rows().has(protectedClaim.path),'stock union can recover the locally saved claim');
  git(remote,['config','receive.denyNonFastForwards','true']);
  a.store.write([{path:'settings/registry-protocol.json',content:JSON.stringify({version:1,mode:'append-v1',updatedAt:new Date().toISOString()})}], 'Synthetic protected protocol');
  const before=a.store.remoteTip(),published=a.store.push(15000);
  check(published.ok,'opted-in publication works with native server rewrite rejection');
  check(run(remote,['merge-base','--is-ancestor',before,published.publishedTip]).status===0,'accepted publication retains the exact previous server tip');
  check(metadataOnly(a.store,published.publishedTip,before),'LFS proof permits only metadata directly based on the shared lease');
  check(!metadataOnly(a.store,published.publishedTip),'an unbound parented commit never reuses the scoped metadata proof');
  check(!metadataOnly(a.store,published.publishedTip,small),'a different parent cannot reuse a metadata proof');
  const accepted=published.publishedTip;
  check(run(b.repo,['push','--quiet','--force-with-lease=refs/heads/claude-connector:'+accepted,'origin',small+':refs/heads/claude-connector']).status!==0,
    'the server refuses a stale/incomplete legacy rewrite even with a matching lease');
  check(git(remote,['rev-parse','refs/heads/claude-connector'])===accepted&&rows().has(protectedClaim.path),'a rejected old client cannot remove accepted claims');
  b.store.fetch(15000,{registryOnly:true});const peerClaim=claim('Assets/Peer.unity','DemoB#2');b.store.write([peerClaim],'Synthetic peer claim');
  check(b.store.push(15000).ok&&rows().has(peerClaim.path)&&rows().has(protectedClaim.path),'an independent upgraded client preserves both owners');
  a.store.fetch(15000,{registryOnly:true});a.store.reconcile();
  git(a.repo,['config','remote.origin.fetch','+refs/heads/main:refs/remotes/origin/main']);
  a.store.write([claim('Assets/Narrow.unity','DemoA#1')],'Synthetic narrow fetchspec');const receipt=a.store.push(15000);
  check(receipt.ok&&a.store.remoteTip()===receipt.publishedTip,'a narrow fetchspec still receives the exact publication receipt');
  const concurrent=a.store._commitTree(a.store._treeOf(receipt.publishedTip),[],'Synthetic concurrent tracking read');
  a.store.write([claim('Assets/Last.unity','DemoA#1')],'Synthetic last claim');moveTracking=concurrent;const last=a.store.push(15000);
  check(last.ok&&a.store.remoteTip()===concurrent,'post-push bookkeeping preserves a concurrent tracking-ref change');
  check(rows().has(peerClaim.path)&&rows().has(protectedClaim.path),'later publications preserve all independently accepted claims');
  console.log('ALL PASS: registry append protocol '+checks+' checks');
} finally {cp.spawnSync=native;fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
