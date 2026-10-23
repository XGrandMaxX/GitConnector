'use strict';
const fs=require('fs'),path=require('path'),vm=require('vm'),assert=require('assert/strict');
const safety=require('../../scripts/coordination-safety');let checks=0;
for(const name of ['sessionstart','stop'])for(const scenario of [
 {name:'stale registry',hasRemote:true,registryFetched:false,integrationFetched:true,allowed:false},
 {name:'stale integration',hasRemote:true,registryFetched:true,integrationFetched:false,allowed:false},
 {name:'fresh',hasRemote:true,registryFetched:true,integrationFetched:true,allowed:true},
 {name:'local',hasRemote:false,allowed:true},
]){
 const calls=[],exit={};
 const store={hasRemote:()=>scenario.hasRemote,lastFetchResult:scenario,fetch:()=>false,reconcile:()=>{},read:()=>'',push:()=>({ok:false}),write:()=>{}};
 const cfg={owner:'DemoUser#1',policy:'defer'};
 const H={readInput:()=>({}),resolveRoot:()=>'/fixture',activeContext:()=>({root:'/fixture',cfg,store}),emitContext:()=>{throw exit;},
  locks:{allLocks:()=>[]},queue:{myEntries:()=>[],waitersFor:()=>[]},deferred:{pending:()=>[]}};
 const deps={path,'./hook-common':H,'./config':{isInitialized:()=>true},'./coordination-mode':{isOffline:()=>false},'./coordination-safety':safety,
  './connector':{runGc:()=>{calls.push('gc');return{};},refreshDeferred:()=>{calls.push('promote');}},
  './presence':{touch:()=>null},'./hook-posttooluse':{recoverJournals:()=>{calls.push('recover');}}};
 const source=fs.readFileSync(path.resolve(__dirname,'../../scripts/hook-'+name+'.js'),'utf8');
 try{vm.runInNewContext(source,{require:key=>{if(!(key in deps))throw Error('Unexpected fixture dependency');return deps[key];},process:{stdout:{write:()=>{}},exit:()=>{throw exit;}},console});}catch(error){if(error!==exit)throw error;}
 assert.equal(calls.includes('gc'),scenario.allowed,name+' cleanup: '+scenario.name);checks++;
 assert.equal(calls.includes('promote'),scenario.allowed,name+' queue promotion: '+scenario.name);checks++;
 assert.equal(calls.includes('recover'),scenario.allowed,name+' journal recovery: '+scenario.name);checks++;
}
console.log('ALL PASS: coordination hook cleanup '+checks+' checks; stale peer state never releases or promotes');
