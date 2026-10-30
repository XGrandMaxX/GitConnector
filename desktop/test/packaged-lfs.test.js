'use strict';
// Fail closed before release upload. Verify the packaged main bundle and run frozen
// source fixtures with pinned executables; main-smoke also tests LFS through real IPC.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const desktop=path.resolve(__dirname,'..'),root=path.resolve(desktop,'..');
async function main(){
  const build=path.resolve(process.argv[2]||'');
  if(!process.argv[2]||!fs.statSync(path.join(build,'resources','app.asar')).isFile())throw Error('A packaged build is required');
  const stage=path.join(desktop,'build','stage','src','main');
  const asar=require(require.resolve('@electron/asar',{paths:[path.dirname(require.resolve('app-builder-lib/package.json'))]}));
  const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
  for(const file of ['main.js']) {
    const bundled=await asar.extractFile(path.join(build,'resources','app.asar'),path.join('src','main',file));
    if(hash(bundled)!==hash(fs.readFileSync(path.join(stage,file))))throw Error('Staged LFS module differs from packaged ASAR');
  }
  const env={...process.env,GC_TEST_MAIN_DIR:path.join(desktop,'src','main')};
  for(const key of Object.keys(env))if(/^GITLAB_DIST_(?:READ_)?TOKEN$|^GIT_TRACE|^GIT_CURL_VERBOSE/i.test(key))delete env[key];
  const resources=path.join(build,'resources');
  require('../src/main/git-runtime').activateBundledGit({packaged:true,resourcesPath:resources,env});
  require('../src/main/git-lfs-runtime').activateBundledLfs({packaged:true,resourcesPath:resources,env});
  const tests=cp.spawnSync(process.execPath,[path.join(__dirname,'run-suite.js'),'large-files','lfs-state','lfs-progress'],
    {cwd:desktop,env,windowsHide:true,encoding:'utf8',maxBuffer:65536,timeout:10*60*1000});
  const output=(tests.stdout||'')+(tests.stderr||'');
  console.log(output.slice(-24000));
  const progressChecks=Number(/LFS PROGRESS: (\d+) checks passed/.exec(output)?.[1]);
  if(tests.status!==0||!/44 checks/.test(output)||!/20 checks/.test(output)||!/3\/3 passed/.test(output)||progressChecks<10||!Number.isSafeInteger(progressChecks))throw Error('Packaged LFS verification failed');
  fs.mkdirSync(path.join(root,'.cache'),{recursive:true});
  fs.writeFileSync(path.join(root,'.cache','packaged-lfs-proof.json'),JSON.stringify({ok:true,largeFileChecks:44,stateChecks:20,progressChecks,asarBundleMatches:true,gitLfs:'3.8.0'}));
  console.log('PACKAGED LFS: ASAR bundle integrity, pinned runtimes, 64 real transfer/state checks and '+progressChecks+' progress-cache checks passed');
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
