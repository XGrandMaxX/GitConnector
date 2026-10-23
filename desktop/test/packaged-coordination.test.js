'use strict';
const fs=require('fs'),path=require('path'),cp=require('child_process'),crypto=require('crypto');
const desktop=path.resolve(__dirname,'..'),resources=path.join(path.resolve(process.argv[2]||''),'resources');
try{
 if(!process.argv[2]||!fs.statSync(path.join(resources,'app.asar')).isFile())throw Error('Packaged app required');
 const installed=path.join(resources,'scripts'),stage=path.join(desktop,'build/stage/scripts');
 const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
 const files=fs.readdirSync(stage).filter(name=>name.endsWith('.js'));
 for(const name of files)if(sha(path.join(stage,name))!==sha(path.join(installed,name)))throw Error('Packaged coordination script differs from verified staging');
 const env={...process.env,GC_TEST_COORDINATION_ENGINE:installed};
 for(const key of Object.keys(env))if(/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key))delete env[key];
 require('../src/main/git-runtime').activateBundledGit({packaged:true,resourcesPath:resources,env});
 const result=cp.spawnSync(process.execPath,[path.join(__dirname,'run-suite.js'),'automatic-coordination','coordination-e2e','coordination-hook-safety','coordination-publish-state','coordination-sync-status','participant-identity','participant-identity-e2e'],{cwd:desktop,env,windowsHide:true,timeout:540000,encoding:'utf8',maxBuffer:32000});
 console.log((result.stdout||'').slice(-16000));
 if(result.status!==0||!/7\/7 passed/.test(result.stdout)||!/33 checks/.test(result.stdout)||!/participant identity peers \d+ checks/.test(result.stdout)){
  const {safeLocation}=require('../../tools/repository-privacy.cjs');
  console.error((result.stderr||'No child diagnostic').slice(-8000).split(/\r?\n/).slice(-24).map(safeLocation).join('\n'));
  throw Error('Packaged coordination test failed');
 }
 console.log('PACKAGED COORDINATION: script integrity, real peer lock/release and AI deny/recovery passed');
}catch(error){console.error(String(error.message).slice(0,300));process.exitCode=1;}
