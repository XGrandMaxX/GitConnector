'use strict';
const fs=require('fs'),path=require('path'),vm=require('vm'),assert=require('assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../src/renderer/app.js'),'utf8');
const code=source.slice(source.indexOf('async function invoke('),source.indexOf('const INDEX_LOCK_ERROR_RE'));
let writes=0,toasts=0,response,checks=0;
const context=vm.createContext({state:{repo:'A'},readDiagnostics:new Map(),operationSeq:0,performance,Date,
 window:{changeTools:{action:()=>false},api:{invoke:async()=>response}},t:value=>value,
 termWrite:()=>{writes++;return {};},toast:()=>{toasts++;},KEEP_TOAST_OPEN:{}});
vm.runInContext(code,context);
const check=ok=>{assert(ok);checks++;};
(async()=>{
 response={ok:false,errorCode:'GIT_MODEL_READ_FAILED',error:'same failure'};
 for(let i=0;i<4;i++)await assert.rejects(context.invoke('repo:overview',{repo:'A'}));
 check(writes===1&&toasts===1);
 response={ok:false,errorCode:'GIT_MODEL_READ_TRANSIENT',transient:true,aborted:true,error:'Conflict-marker display scan interrupted by a repository update.'};
 await assert.rejects(context.invoke('repo:overview',{repo:'A'}),error=>error.transient&&error.aborted);
 check(writes===1&&toasts===1);
 response={ok:true,data:{}};await context.invoke('repo:overview',{repo:'A'});
 response={ok:false,errorCode:'GIT_MODEL_READ_FAILED',error:'same failure'};
 await assert.rejects(context.invoke('repo:overview',{repo:'A'})); check(writes===2&&toasts===2);
 context.state.repo='B'; response={ok:false,errorCode:'UNKNOWN_REPOSITORY',error:'rejected'};
 await assert.rejects(context.invoke('repo:overview',{repo:'A'}),error=>error.aborted&&error.transient);check(toasts===2);
 await assert.rejects(context.invoke('repo:overview',{repo:'B'}),error=>error.code==='UNKNOWN_REPOSITORY');check(toasts===3);
 context.state.repo=null;
 await assert.rejects(context.invoke('repo:overview',{repo:null}),error=>error.aborted);check(toasts===3);
 context.state.repo='B';
 await assert.rejects(context.invoke('repo:overview',{repo:null}),error=>error.code==='UNKNOWN_REPOSITORY');check(toasts===4);
 response={ok:false,errorCode:'GIT_MODEL_READ_FAILED',error:'failure'};
 for(let i=0;i<100;i++){context.state.repo='project-'+i;await assert.rejects(context.invoke('repo:overview',{repo:context.state.repo}));}
 check(context.readDiagnostics.size<=64);
 console.log('REPOSITORY READ ERRORS: '+checks+' checks passed');
})().catch(error=>{console.error(error.message);process.exitCode=1;});
