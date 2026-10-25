'use strict';
const fs=require('fs'),path=require('path'),assert=require('assert/strict'),cp=require('child_process');
const originalSpawn=cp.spawn;let starts=0,cleanEnvironment=true;
cp.spawn=function(command,args,options){starts++;cleanEnvironment=cleanEnvironment&&!Object.keys(options.env||{}).some(key=>/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key));return originalSpawn.apply(this,arguments);};
const directory=process.env.GC_TEST_SAFETY_MAIN_DIR||path.resolve(__dirname,'../src/main');
const {createReplacementSession}=require(path.join(directory,'atomic-file-replace'));
const cache=path.resolve(__dirname,'../../.cache');fs.mkdirSync(cache,{recursive:true});
const temp=fs.mkdtempSync(path.join(cache,'atomic-replace-'));
let checks=0,session;
const check=(ok,label)=>{assert(ok,label);checks++;};
const put=(name,bytes)=>{const file=path.join(temp,name);fs.writeFileSync(file,bytes);return file;};
async function main(){try{
 session=await createReplacementSession();
 if(process.platform!=='win32'){check(session===null,'unsupported platforms refuse atomic replacement');console.log('ALL PASS: atomic replacement unsupported-platform guard');return;}
 check(!!session,'Windows replacement helper starts without a visible window');
 let source=put('prepared.txt','INDEX'),target=put('working.txt','ORIGINAL'),backup=path.join(temp,'displaced.txt');
 check((await session.replace(source,target,backup)).ok,'native replacement succeeds');
 check(fs.readFileSync(target,'utf8')==='INDEX'&&fs.readFileSync(backup,'utf8')==='ORIGINAL'&&!fs.existsSync(source),'replacement retains both the new working bytes and complete displaced bytes');
 source=put('prepared-late.txt','BASE');target=put('working-late.txt','FIRST');backup=path.join(temp,'displaced-late.txt');
 fs.writeFileSync(target,'LATEST');
 check((await session.replace(source,target,backup)).ok&&fs.readFileSync(backup,'utf8')==='LATEST','the actual destination at replacement time is backed up, not an older precheck copy');
 source=put('prepared-missing.txt','KEEP');backup=path.join(temp,'missing-backup.txt');
 check(!(await session.replace(source,path.join(temp,'missing-target.txt'),backup)).ok&&fs.readFileSync(source,'utf8')==='KEEP'&&!fs.existsSync(backup),'missing targets never fall back to a destructive rename');
 source=put('prepared-existing.txt','NEW');target=put('target-existing.txt','CURRENT');backup=put('backup-existing.txt','OLDER RECOVERY');
 check(!(await session.replace(source,target,backup)).ok&&fs.readFileSync(backup,'utf8')==='OLDER RECOVERY'&&fs.readFileSync(target,'utf8')==='CURRENT','an existing recovery file cannot be overwritten');
 fs.linkSync(target,path.join(temp,'target-alias.txt'));
 check(!(await session.replace(source,target,path.join(temp,'linked-backup.txt'))).ok&&fs.readFileSync(target,'utf8')==='CURRENT','unexpected hard-linked destinations are refused');
 source=put("prepared ' $(New-Item injected).txt",'SAFE');target=put('target-literal.txt','OLD');backup=path.join(temp,"backup ' `.txt");
 check((await session.replace(source,target,backup)).ok&&fs.readFileSync(backup,'utf8')==='OLD'&&!fs.existsSync(path.join(temp,'injected')),'paths remain JSON data rather than executable PowerShell');
 source=put('готовый-файл.txt','NEW');target=put('текущий-файл.txt','OLD');backup=path.join(temp,'копия-файла.txt');
 check((await session.replace(source,target,backup)).ok&&fs.readFileSync(backup,'utf8')==='OLD','Unicode paths use explicit UTF-8 rather than the Windows console code page');
 check(!(await session.replace(target,target,path.join(temp,'same-backup.txt'))).ok,'source and destination must be distinct');
 check(starts===1&&cleanEnvironment,'one operation helper serves all files without inheriting publisher credentials');
 await session.close();
 check(!(await session.replace(target,path.join(temp,'another.txt'),path.join(temp,'another-backup.txt'))).ok,'closed helpers cannot run late replacements');
 console.log('ALL PASS: atomic file replacement '+checks+' checks');
}finally{if(session)await session.close();cp.spawn=originalSpawn;if(path.dirname(temp)!==cache||fs.lstatSync(temp).isSymbolicLink())throw Error('Unsafe replacement fixture cleanup');fs.rmSync(temp,{recursive:true,force:true,maxRetries:8,retryDelay:250});}}
main().catch(error=>{console.error(String(error.message).slice(0,300));process.exitCode=1;});
