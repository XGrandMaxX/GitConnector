'use strict';
const fs=require('fs'),path=require('path'),cp=require('child_process'),crypto=require('crypto');
const desktop=path.resolve(__dirname,'..'),resources=path.join(path.resolve(process.argv[2]||''),'resources');
// Sequential native suites can exceed thirty minutes on a busy Windows
// machine. Allow one hour for each complete qualification group. This aggregate
// watchdog is separate from every hook/Git/worker deadline and assertion.
const CORE_QUALIFICATION_TIMEOUT_MS=60*60*1000;
const SAFETY_QUALIFICATION_TIMEOUT_MS=60*60*1000;
function reportedChecks(output, pattern, minimum) {
 const match=pattern.exec(String(output||''));
 return !!match&&Number(match[1])>=minimum;
}
async function main(){try{
 if(!process.argv[2]||!fs.statSync(path.join(resources,'app.asar')).isFile())throw Error('Packaged app required');
 const installed=path.join(resources,'scripts'),stage=path.join(desktop,'build/stage/scripts');
 const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 const files=fs.readdirSync(stage).filter(name=>name.endsWith('.js'));
 for(const name of files)if(sha(path.join(stage,name))!==sha(path.join(installed,name)))throw Error('Packaged coordination script differs from verified staging');
 if(sha(path.join(stage,'hooks/pre-commit'))!==sha(path.join(installed,'hooks/pre-commit')))throw Error('Packaged native commit guard differs from staging');
 const env={...process.env,GC_TEST_COORDINATION_ENGINE:installed,GC_TEST_FAIL_FAST:'1'};
 for(const key of Object.keys(env))if(/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key))delete env[key];
 require('../src/main/git-runtime').activateBundledGit({packaged:true,resourcesPath:resources,env});
 const result=cp.spawnSync(process.execPath,[path.join(__dirname,'run-suite.js'),'ref-lock-recovery','coordination-region-batch','automatic-coordination','desktop-coordination','hook-preflight-recovery','hook-publication-recovery','coordination-e2e','coordination-delivery','coordination-hook-safety','coordination-publish-state','coordination-sync-status','participant-identity','participant-identity-e2e','registry-publication','registry-batch','registry-integrity','registry-recovery-safety','registry-write-failure','registry-blob-cache','registry-append-protocol','coordination-snapshot-cache','coordination-early-publication'],{cwd:desktop,env,windowsHide:true,timeout:CORE_QUALIFICATION_TIMEOUT_MS,encoding:'utf8',maxBuffer:32000});
 console.log((result.stdout||'').slice(-16000));
 if(result.error)console.error('Packaged coordination runner: '+String(result.error.code||'PROCESS_ERROR').replace(/[^A-Z_]/g,''));
 if(result.status!==0||!/22\/22 passed/.test(result.stdout)||!reportedChecks(result.stdout,/reference lock recovery (\d+) checks/,34)||!/coordination region batch 282 checks/.test(result.stdout)||!/desktop coordination bridge 36 checks/.test(result.stdout)||!/registry recovery safety 52 checks/.test(result.stdout)||!reportedChecks(result.stdout,/registry write failure (\d+) checks/,27)||!/registry blob cache 12 checks/.test(result.stdout)||!/registry append protocol 16 checks/.test(result.stdout)||!reportedChecks(result.stdout,/registry integrity (\d+) checks/,20)||!/coordination snapshot cache 17 checks/.test(result.stdout)||!/early coordination publication 15 checks/.test(result.stdout)||!/PASS registry-batch/.test(result.stdout)||!reportedChecks(result.stdout,/REGISTRY PUBLICATION: (\d+) checks passed/,35)||!/hook publication recovery \d+ checks/.test(result.stdout)||!/coordination end-to-end 47 checks/.test(result.stdout)||!reportedChecks(result.stdout,/hook preflight recovery (\d+) checks/,38)||!/coordination delivery \d+ checks/.test(result.stdout)||!/participant identity peers \d+ checks/.test(result.stdout)){
  const {safeLocation}=require('../../tools/repository-privacy.cjs');
  console.error((result.stderr||'No child diagnostic').slice(-8000).split(/\r?\n/).slice(-24).map(safeLocation).join('\n'));
  throw Error('Packaged coordination test failed');
 }
 const busy=cp.spawnSync(process.execPath,[path.join(__dirname,'coordination-busy-choice.test.js')],{cwd:desktop,env,windowsHide:true,timeout:10*60*1000,encoding:'utf8',maxBuffer:16000});
 console.log((busy.stdout||'').slice(-4000));
 if(busy.status!==0||!/REAL PEERS:/.test(busy.stdout)||!/WAIT BUDGET:/.test(busy.stdout)){
  console.error((busy.stderr||'Busy-choice qualification did not complete').slice(-4000));
  throw Error('Packaged busy-file choice and bounded wait test failed');
 }
 console.log('PACKAGED COORDINATION: script integrity, real peer lock/release, AI choice and ten-minute wait passed');
 console.log('PACKAGED REGISTRY: immutable publication, no lost peer claims, native index and bounded LFS fast path passed');
 const asar=require(require.resolve('@electron/asar',{paths:[path.dirname(require.resolve('app-builder-lib/package.json'))]}));
 const scratch=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(desktop,'../.cache'));fs.mkdirSync(scratch,{recursive:true});
 const extracted=fs.mkdtempSync(path.join(scratch,'membership-asar-'));
 try{
  for(const file of ['gitlab-members.js','gitlab-identity.js','safe-quit.js','discard-undo.js','ipc-security.js','conflict-markers.js','hidden.js','atomic-file-replace.js','git-auth.js','automatic-coordination.js','background-coordination.js','coordination-authentication.js','lock-core.js','lock-worker.js','lock-service.js']){
   const bytes=await asar.extractFile(path.join(resources,'app.asar'),path.join('src','main',file));
   if(crypto.createHash('sha256').update(bytes).digest('hex')!==sha(path.join(desktop,'build/stage/src/main',file)))throw Error('Packaged membership/safety module differs from staging');
   fs.writeFileSync(path.join(extracted,file),bytes);
  }
  for(const relative of ['main/profile-manager.js','main/profile-images.js','main/gitlab-credential.js','main/account-auth.js','main/oauth-loopback.js','main/oauth-clients.json','renderer/profile-style.js']){
   const bytes=await asar.extractFile(path.join(resources,'app.asar'),path.join('src',relative));
   if(crypto.createHash('sha256').update(bytes).digest('hex')!==sha(path.join(desktop,'build/stage/src',relative)))throw Error('Packaged profile module differs from staging');
   const target=path.join(extracted,relative);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);
  }
  const engineModules={connector:'connector',config:'config',gitstore:'gitstore',locks:'locks',queue:'queue',presence:'presence',deferred:'deferred',util:'util',auth:'auth-status',delivery:'delivery',transfer:'transfer',coordinationMode:'coordination-mode'};
  fs.writeFileSync(path.join(extracted,'engine.js'),'module.exports={base:'+JSON.stringify(installed)+','+Object.entries(engineModules).map(([name,file])=>name+':require('+JSON.stringify(path.join(installed,file+'.js'))+')').join(',')+'};\n');
  const safetyEnv={...env,GC_TEST_MEMBERS_MODULE:path.join(extracted,'gitlab-members.js'),GC_TEST_IDENTITY_MODULE:path.join(extracted,'gitlab-identity.js'),GC_TEST_SAFETY_MAIN_DIR:extracted,GC_TEST_PROFILE_ROOT:extracted,GC_TEST_ACCOUNT_ROOT:path.join(extracted,'main'),GC_TEST_GIT_AUTH_MODULE:path.join(extracted,'git-auth.js'),GC_TEST_COORDINATION_MAIN_DIR:extracted};
  // Sequential suites include native crash/Undo failpoints and >100 MiB
  // recovery. Allow a loaded Windows host to finish them; individual Git/process
  // deadlines and every assertion stay unchanged.
  const proof=cp.spawnSync(process.execPath,[path.join(__dirname,'run-suite.js'),'gitlab-identity','gitlab-members','safe-quit','participant-removal','crash-file-safety','profile-customization','account-auth','git-auth','conflict-markers','hidden-policy','discard-undo','offline-hook','atomic-file-replace','discard-concurrency','registered-repo-async','scoped-git-auth','background-coordination','background-coordination-e2e','coordination-authentication'],{cwd:desktop,env:safetyEnv,windowsHide:true,timeout:SAFETY_QUALIFICATION_TIMEOUT_MS,encoding:'utf8',maxBuffer:32000});
  console.log((proof.stdout||'').slice(-12000));
  if(proof.status!==0||!/19\/19 passed/.test(proof.stdout)||!/GitLab identity 20 checks/.test(proof.stdout)||!reportedChecks(proof.stdout,/scoped Git authentication (\d+) checks/,65)||!/background coordination 43 checks/.test(proof.stdout)||!/background coordination peers 15 checks/.test(proof.stdout)||!/PASS coordination-authentication/.test(proof.stdout)||!/registered repository async 14 checks/.test(proof.stdout)||!reportedChecks(proof.stdout,/GitLab authentication (\d+) checks/,74)||!/ACCOUNT AUTH: 38 passed, 0 failed/.test(proof.stdout)||!reportedChecks(proof.stdout,/conflict marker safety (\d+) checks/,35)||!/hidden policy 45 checks/.test(proof.stdout)||!/OFFLINE HOOK: 12 passed/.test(proof.stdout)||!/atomic file replacement 17 checks/.test(proof.stdout)||!/discard concurrency 57 checks/.test(proof.stdout)){
   const {safeLocation}=require('../../tools/repository-privacy.cjs');
   console.error((proof.stderr||'No child diagnostic').slice(-8000).split(/\r?\n/).slice(-40).map(line=>safeLocation(line)).join('\n'));
   throw Error('Packaged membership/profile/crash/account/content safety qualification failed');
  }
  console.log('PACKAGED CONTENT SAFETY: committed markers, native commit guard, hidden-policy denials and discard Undo passed');
  console.log('PACKAGED MEMBERSHIP SAFETY: encrypted credentials, double confirmation, local peers and crash recovery passed');
  console.log('PACKAGED PROFILE: image bounds, authenticated roles, publication readback and cache safety passed');
  console.log('PACKAGED ACCOUNT: browser PKCE/device flow, provider roles, callback bounds, cancellation and refresh safety passed');
  console.log('PACKAGED SESSION: scoped OAuth, independent verification, fair background claims and authenticated local agent bridge passed');
 }finally{
  if(path.dirname(extracted)!==scratch||fs.lstatSync(extracted).isSymbolicLink())throw Error('Unsafe packaged fixture cleanup');
  fs.rmSync(extracted,{recursive:true,force:true,maxRetries:8,retryDelay:200});
 }
}catch(error){console.error(String(error.message).slice(0,300));process.exitCode=1;}}
module.exports={reportedChecks};
if(require.main===module)main();
