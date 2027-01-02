'use strict';
// Fail closed before release upload. Run frozen fixtures against the extracted
// ASAR modules with pinned executables; main-smoke also tests LFS through real IPC.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const desktop=path.resolve(__dirname,'..'),root=path.resolve(desktop,'..');
// Real transfers plus concurrent-publication fixtures create several native Git
// repositories. Keep per-command deadlines unchanged on a busy Windows host.
const QUALIFICATION_TIMEOUT_MS=30*60*1000;
async function main(){
  const build=path.resolve(process.argv[2]||'');
  if(!process.argv[2]||!fs.statSync(path.join(build,'resources','app.asar')).isFile())throw Error('A packaged build is required');
  const stage=path.join(desktop,'build','stage','src','main');
  const asar=require(require.resolve('@electron/asar',{paths:[path.dirname(require.resolve('app-builder-lib/package.json'))]}));
  const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
  const scratch=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(root,'.cache'));fs.mkdirSync(scratch,{recursive:true});
  const extracted=fs.mkdtempSync(path.join(scratch,'packaged-lfs-'));
  try {
  let modules=0,totalBytes=0;
  async function extractDirectory(kind,directory,relative='') {
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})) {
      const rel=path.posix.join(relative,entry.name),file=path.join(directory,entry.name);
      if(entry.isSymbolicLink())throw Error('Unsafe staged LFS module');
      if(entry.isDirectory()){await extractDirectory(kind,file,rel);continue;}
      const terms=kind==='main'&&rel==='terms.txt';
      if(!entry.isFile()||(!terms&&!/\.(?:js|json|cjs)$/.test(entry.name)))throw Error('Unexpected staged LFS dependency');
      const stat=fs.statSync(file);totalBytes+=stat.size;modules++;
      if(stat.size>8*1024*1024||totalBytes>32*1024*1024||modules>512)throw Error('Packaged LFS dependency budget exceeded');
      const archive=path.join('src',kind,...rel.split('/')),info=asar.statFile(path.join(build,'resources','app.asar'),archive);
      if(info.size!==stat.size)throw Error('Staged LFS dependency size differs from packaged ASAR');
      const bundled=await asar.extractFile(path.join(build,'resources','app.asar'),archive);
      if(hash(bundled)!==hash(fs.readFileSync(file)))throw Error('Staged LFS dependency differs from packaged ASAR');
      if(terms){
        const normalize=bytes=>bytes.toString('utf8').replace(/\r\n/g,'\n');
        if(normalize(bundled)!==normalize(fs.readFileSync(path.join(root,'LICENSE'))))throw Error('Packaged terms differ from LICENSE');
      }
      const destination=path.join(extracted,kind,rel);fs.mkdirSync(path.dirname(destination),{recursive:true});fs.writeFileSync(destination,bundled);
    }
  }
  await extractDirectory('main',stage);
  // CommonJS main dependencies include pure appearance/profile helpers.
  // Copy JavaScript modules only; tests never load the renderer entry point.
  const renderer=path.join(desktop,'build','stage','src','renderer');
  for(const file of fs.readdirSync(renderer).filter(name=>/\.(?:js|json|cjs)$/.test(name))) {
    const directory=path.join(extracted,'renderer');fs.mkdirSync(directory,{recursive:true});
    const source=path.join(renderer,file),archive=path.join('src','renderer',file),stat=fs.statSync(source);
    if(stat.size>8*1024*1024||asar.statFile(path.join(build,'resources','app.asar'),archive).size!==stat.size)throw Error('Packaged LFS renderer dependency size mismatch');
    totalBytes+=stat.size;modules++;if(totalBytes>32*1024*1024||modules>512)throw Error('Packaged LFS dependency budget exceeded');
    const bytes=await asar.extractFile(path.join(build,'resources','app.asar'),archive);
    if(hash(bytes)!==hash(fs.readFileSync(source)))throw Error('Packaged LFS renderer dependency mismatch');
    fs.writeFileSync(path.join(directory,file),bytes);
  }
  const resources=path.join(build,'resources'),installed=path.join(resources,'scripts'),engineStage=path.join(desktop,'build','stage','scripts');
  for(const name of fs.readdirSync(engineStage).filter(file=>file.endsWith('.js'))) {
    const size=fs.statSync(path.join(engineStage,name)).size;
    if(size>8*1024*1024||fs.statSync(path.join(installed,name)).size!==size)throw Error('Packaged LFS engine dependency size mismatch');
    if(hash(fs.readFileSync(path.join(engineStage,name)))!==hash(fs.readFileSync(path.join(installed,name))))throw Error('Packaged LFS engine dependency mismatch');
  }
  const engineModules={connector:'connector',config:'config',gitstore:'gitstore',locks:'locks',queue:'queue',presence:'presence',deferred:'deferred',util:'util',auth:'auth-status',delivery:'delivery',transfer:'transfer',coordinationMode:'coordination-mode'};
  // Relocation adapter: all engine code is the verified installed copy. The
  // original ASAR engine resolver above was hash-checked before this replacement.
  fs.writeFileSync(path.join(extracted,'main','engine.js'),'module.exports={base:'+JSON.stringify(installed)+','+Object.entries(engineModules).map(([name,file])=>name+':require('+JSON.stringify(path.join(installed,file+'.js'))+')').join(',')+'};\n');
  const env={...process.env,GC_TEST_MAIN_DIR:path.join(extracted,'main')};
  for(const key of Object.keys(env))if(/^GITLAB_DIST_(?:READ_)?TOKEN$|^GIT_TRACE|^GIT_CURL_VERBOSE/i.test(key))delete env[key];
  require('../src/main/git-runtime').activateBundledGit({packaged:true,resourcesPath:resources,env});
  require('../src/main/git-lfs-runtime').activateBundledLfs({packaged:true,resourcesPath:resources,env});
  const tests=cp.spawnSync(process.execPath,[path.join(__dirname,'run-suite.js'),'large-files','lfs-state','lfs-progress'],
    {cwd:desktop,env,windowsHide:true,encoding:'utf8',maxBuffer:65536,timeout:QUALIFICATION_TIMEOUT_MS});
  const output=(tests.stdout||'')+(tests.stderr||'');
  console.log(output.slice(-24000));
  const progressChecks=Number(/LFS PROGRESS: (\d+) checks passed/.exec(output)?.[1]);
  if(tests.status!==0||!/large files and Push diagnostics \(81 checks\)/.test(output)||!/20 checks/.test(output)||!/3\/3 passed/.test(output)||progressChecks<10||!Number.isSafeInteger(progressChecks))throw Error('Packaged LFS verification failed');
  fs.mkdirSync(path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(root,'.cache')),{recursive:true});
  fs.writeFileSync(path.join(root,'.cache','packaged-lfs-proof.json'),JSON.stringify({ok:true,largeFileChecks:81,stateChecks:20,progressChecks,asarBundleMatches:true,asarModulesExecuted:true,verifiedModules:modules,gitLfs:'3.8.0'}));
  console.log('PACKAGED LFS: actual ASAR modules, pinned runtimes, 101 real transfer/state checks and '+progressChecks+' progress-cache checks passed');
  } finally {
    if(path.dirname(extracted)!==scratch||!path.basename(extracted).startsWith('packaged-lfs-')||fs.lstatSync(extracted).isSymbolicLink())throw Error('Unsafe packaged LFS fixture cleanup');
    fs.rmSync(extracted,{recursive:true,force:true,maxRetries:8,retryDelay:200});
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
