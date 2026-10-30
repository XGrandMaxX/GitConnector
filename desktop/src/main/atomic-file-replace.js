'use strict';

// Windows ReplaceFile preserves the displaced destination under a backup name.
// Keep paths in JSON stdin, never executable shell text, and retain recovery data
// on any failure. This is not a guarantee against a damaged storage device.
// https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-replacefilew
const fs=require('fs'),path=require('path'),{spawn}=require('child_process');
const SCRIPT=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
[Console]::Out.WriteLine('GC_REPLACE_READY')
while ($null -ne ($line=[Console]::In.ReadLine())) {
  $request=$null
  try {
    $request=ConvertFrom-Json -InputObject $line
    if ($null -eq $request -or $request.id -lt 1) { throw 'Invalid request' }
    $source=[string]$request.source; $target=[string]$request.target; $backup=[string]$request.backup
    if (-not [IO.Path]::IsPathRooted($source) -or -not [IO.Path]::IsPathRooted($target) -or -not [IO.Path]::IsPathRooted($backup)) { throw 'Invalid paths' }
    if ([IO.File]::Exists($backup) -or [IO.Directory]::Exists($backup)) { throw 'Backup already exists' }
    if (([IO.File]::GetAttributes($source) -band [IO.FileAttributes]::ReparsePoint) -or ([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint)) { throw 'Linked leaf' }
    [IO.File]::Replace($source,$target,$backup,$false)
    [Console]::Out.WriteLine(('{"id":'+$request.id+',"ok":true}'))
  } catch {
    $id=0; if ($null -ne $request) { $id=[int]$request.id }
    [Console]::Out.WriteLine(('{"id":'+$id+',"ok":false,"nativeCode":'+[int]$_.Exception.HResult+'}'))
  }
}
`;

async function createReplacementSession() {
  if(process.platform!=='win32')return null;
  const system=process.env.SystemRoot||'C:\\Windows';
  if(!path.isAbsolute(system))return null;
  const executable=path.join(system,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try{if(!fs.lstatSync(executable).isFile())return null;}catch{return null;}
  const env={...process.env};
  for(const key of Object.keys(env))if(/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key))delete env[key];
  let child;
  try{child=spawn(executable,['-NoLogo','-NoProfile','-NonInteractive','-Command',SCRIPT],
    {windowsHide:true,env,stdio:['pipe','pipe','ignore']});}catch{return null;}
  let ready=false,closed=false,buffer='',nextId=0,pending=null;
  let readyDone,closeDone;
  const readiness=new Promise(resolve=>{readyDone=resolve;});
  const completion=new Promise(resolve=>{closeDone=resolve;});
  const readyTimer=setTimeout(()=>stop(),10000);
  function finish(result){if(!pending)return;const current=pending;pending=null;clearTimeout(current.timer);current.resolve(result);}
  function stop(){if(!closed){closed=true;try{child.kill();}catch{}}readyDone(false);finish({ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'});}
  child.once('error',stop);
  child.once('close',()=>{closed=true;clearTimeout(readyTimer);readyDone(false);finish({ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'});closeDone();});
  child.stdin.on('error',stop);
  child.stdout.on('data',chunk=>{
    buffer+=chunk.toString('utf8');
    if(buffer.length>8192){stop();return;}
    let end;
    while((end=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,end).replace(/\r$/,'');buffer=buffer.slice(end+1);
      if(!ready){if(line!=='GC_REPLACE_READY'){stop();return;}ready=true;clearTimeout(readyTimer);readyDone(true);continue;}
      let result;try{result=JSON.parse(line);}catch{stop();return;}
      if(!pending||result.id!==pending.id||typeof result.ok!=='boolean'){stop();return;}
      finish(result.ok?{ok:true}:{ok:false,errorCode:'ATOMIC_REPLACE_FAILED',
        ...(Number.isSafeInteger(result.nativeCode)?{nativeCode:result.nativeCode}:{})});
    }
  });
  if(!(await readiness)){await close();return null;}
  async function close(){
    clearTimeout(readyTimer);
    if(!closed){try{child.stdin.end();}catch{stop();}}
    let timer;await Promise.race([completion,new Promise(resolve=>{timer=setTimeout(()=>{stop();resolve();},2000);})]);clearTimeout(timer);
  }
  return {
    async replace(source,target,backup){
      if(closed||pending||![source,target,backup].every(value=>typeof value==='string'&&path.isAbsolute(value)&&!/[\0\r\n]/.test(value))||new Set([source,target,backup].map(value=>value.toLowerCase())).size!==3)
        return {ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'};
      try {
        const a=fs.lstatSync(source,{bigint:true}),b=fs.lstatSync(target,{bigint:true}),parent=fs.statSync(path.dirname(backup),{bigint:true});
        if(!a.isFile()||!b.isFile()||a.nlink!==1n||b.nlink!==1n||a.dev!==b.dev||a.dev!==parent.dev||
            new Set([source,target,backup].map(value=>path.parse(value).root.toLowerCase())).size!==1)
          return {ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'};
        try { fs.lstatSync(backup); return {ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'}; }
        catch(error) { if(error.code!=='ENOENT')return {ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'}; }
      }catch{return {ok:false,errorCode:'ATOMIC_REPLACE_UNAVAILABLE'};}
      const id=++nextId;
      return new Promise(resolve=>{
        const timer=setTimeout(stop,30000);pending={id,resolve,timer};
        // Windows PowerShell's .NET filesystem API needs extended-length paths.
        // Convert only after every ordinary-path identity and recovery guard above.
        child.stdin.write(JSON.stringify({id,source:path.toNamespacedPath(source),
          target:path.toNamespacedPath(target),backup:path.toNamespacedPath(backup)})+'\n',error=>{if(error)stop();});
      });
    },
    close,
  };
}
module.exports={createReplacementSession};
