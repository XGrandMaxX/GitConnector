'use strict';

// Read text through Git, never follow a worktree symlink with a general file reader.
// Results contain paths/line numbers only, never source lines or conflict-side contents.
const PATTERN='^(<{7,}([[:blank:]].*)?|>{7,}([[:blank:]].*)?|={7,}|[|]{7,}([[:blank:]].*)?)\r?$';
const OID=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const fs=require('fs'),path=require('path');
// The first check of a project reads every blob in it. A cold hard drive can need longer
// than an ordinary local read; a scan cut short saves nothing and starts over next time.
const WHOLE_TREE_MS=5*60*1000;
const MAX_SAVED=64,MAX_SAVED_BYTES=4*1024*1024;
function interruptedScan() {
  return Object.assign(Error('Conflict-marker display scan interrupted by a repository update'), {code:'CONFLICT_CHECK_DEFERRED'});
}
function parse(output,revision='') {
  const files=new Map();let at=0;
  while(at<output.length){
    const a=output.indexOf('\0',at),b=output.indexOf('\0',a+1),end=output.indexOf('\n',b+1);
    if(a<at||b<a||end<b)throw Error('Incomplete conflict-marker scan');
    let file=output.slice(at,a);const line=Number(output.slice(a+1,b)),text=output.slice(b+1,end).replace(/\r$/,'');
    if(revision){if(!file.startsWith(revision+':'))throw Error('Unexpected scan revision');file=file.slice(revision.length+1);}
    if(!file||!Number.isSafeInteger(line)||line<1)throw Error('Invalid conflict-marker location');
    // A Markdown underline alone is not a conflict. Opening/closing markers are
    // invalid residual markers even if somebody already removed the other side.
    if(/^(?:<{7,}|>{7,})(?:[ \t]|$)/.test(text)){
      const prior=files.get(file);if(prior)prior.markers++;else files.set(file,{path:file,line,markers:1});
    }
    at=end+1;
  }
  if(files.size>10000)throw Error('Conflict-marker result is too large');
  return [...files.values()];
}
function createConflictChecks({runGit}) {
  const committed=new Map(),pending=new Map();
  const baseline=new Map(); // repo -> its newest verified commit
  let store='',loaded=null,saving=Promise.resolve();
  // Verified results of immutable commits survive a restart, so only the first check of a
  // project ever reads all of it. A missing, damaged or older file simply means a full scan.
  function persistTo(directory){store=path.join(directory,'conflict-markers.json');loaded=null;}
  async function load() {
    try{
      if((await fs.promises.stat(store)).size>MAX_SAVED_BYTES)return;
      const saved=JSON.parse(await fs.promises.readFile(store,'utf8'));
      if(saved.version!==1||saved.pattern!==PATTERN||!Array.isArray(saved.rows))return;
      for(const {repo,revision,files} of saved.rows.slice(-MAX_SAVED)){
        if(typeof repo!=='string'||!OID.test(revision)||!Array.isArray(files)||files.length>10000||
          !files.every(row=>row&&typeof row.path==='string'&&row.path&&Number.isSafeInteger(row.line)&&row.line>0&&Number.isSafeInteger(row.markers)))continue;
        baseline.set(repo,{revision,files:files.map(row=>Object.freeze({path:row.path,line:row.line,markers:row.markers}))});
      }
    }catch{/* no usable file: the next check reads the project once */}
  }
  function remember(repo,revision,files) {
    baseline.delete(repo);baseline.set(repo,{revision,files});
    while(baseline.size>MAX_SAVED)baseline.delete(baseline.keys().next().value);
    if(!store)return;
    const target=store;
    saving=saving.then(async()=>{
      const text=JSON.stringify({version:1,pattern:PATTERN,rows:[...baseline].map(([name,row])=>({repo:name,...row}))});
      if(text.length>MAX_SAVED_BYTES)return;
      await fs.promises.writeFile(target+'.tmp',text);await fs.promises.rename(target+'.tmp',target);
    }).catch(()=>{/* only the shortcut is lost, never a check */});
  }
  async function scan(repo,{revision='',index=false,paths=null}={}) {
    const args=['grep','-I','-n','-z','--no-color','-E','-e',PATTERN];
    if(index)args.push('--cached');if(revision)args.push(revision);args.push('--');
    if(paths)args.push(...paths.map(p=>':(literal)'+p));
    const result=await runGit(repo,args,{readOnly:true,rawOutput:true,maxBuffer:2*1024*1024,...(paths?{}:{timeoutMs:WHOLE_TREE_MS})});
    if(result.aborted&&!result.timedOut)throw interruptedScan();
    if(!result.ok&&result.code!==1)throw Error('Conflict-marker scan did not complete');
    if(result.tooLarge||result.timedOut||result.aborted)throw Error('Conflict-marker scan did not complete');
    return parse(String(result.stdout||''),revision);
  }
  async function revisionFiles(repo,revision,{isolated=false}={}) {
    if(!OID.test(revision||''))throw Error('Invalid source revision');
    if(store)await (loaded||=load());
    const key=repo+'|'+revision;
    if(baseline.get(repo)?.revision===revision)return baseline.get(repo).files.map(row=>({...row}));
    if(committed.has(key))return committed.get(key).map(row=>({...row}));
    // A publication guard must not inherit cancellation/deadline ownership from
    // a background overview. Successful immutable results remain shared.
    const pendingKey=isolated?Symbol('publication marker check'):key;
    if(!pending.has(pendingKey)){
      const job=(async()=>{
        const prior=baseline.get(repo);
        if(prior){
          const priorFiles=prior.files.map(row=>({...row}));
          const previous=prior.revision;
          const changed=await runGit(repo,['diff-tree','--no-commit-id','--name-only','-z','-r','--no-renames',previous,revision,'--'],{readOnly:true,rawOutput:true,maxBuffer:2*1024*1024});
          if(changed.ok&&!changed.aborted&&!changed.timedOut){
            const paths=String(changed.stdout||'').split('\0').filter(Boolean),removed=new Set(paths);
            const files=priorFiles.filter(row=>!removed.has(row.path));
            let batch=[],size=0;
            for(const file of paths){
              if(batch.length&&(size+file.length>10000||batch.length>=64)){
                files.push(...await scan(repo,{revision,paths:batch}));batch=[];size=0;
              }
              batch.push(file);size+=file.length;
            }
            if(batch.length)files.push(...await scan(repo,{revision,paths:batch}));
            return files;
          }
        }
        return scan(repo,{revision});
      })().then(files=>{
        if(files.length>10000)throw Error('Conflict-marker result is too large');
        committed.set(key,files.map(row=>Object.freeze({...row})));
        remember(repo,revision,committed.get(key));
        while(committed.size>12)committed.delete(committed.keys().next().value);
        return files;
      }).finally(()=>pending.delete(pendingKey));pending.set(pendingKey,job);
    }
    return (await pending.get(pendingKey)).map(row=>({...row}));
  }
  function failure(files) {
    return {ok:false,code:1,errorCode:'CONFLICT_MARKERS_PRESENT',contentConflicts:files,
      stderr:'Unresolved conflict markers remain in '+files.length+' file(s). Resolve the contents before committing or pushing.\n'+
        files.slice(0,16).map(row=>row.path+':'+row.line).join('\n')};
  }
  // Exactly the result of `git grep --cached` over the whole index, without re-reading
  // every unchanged blob on each commit: entries identical to HEAD (same path and blob)
  // reuse HEAD's verified, cached result; only entries that differ are read from the index.
  // Both scans read stage-0 regular files with the same pattern, binary rule and attributes.
  async function indexFiles(repo) {
    const head=await runGit(repo,['rev-parse','--verify','--quiet','HEAD'],{readOnly:true,maxBuffer:1024});
    if(head.aborted||head.timedOut)throw Error('Conflict-marker scan did not complete');
    const revision=String(head.stdout||'').trim();
    if(!head.ok||!OID.test(revision)){
      // `rev-parse --verify --quiet` exits 1 only for a missing ref (an unborn branch);
      // runGit fills stderr with a generic diagnostic, so the exit code decides.
      if(head.code===1&&!revision)return scan(repo,{index:true});
      throw Error('No source snapshot');
    }
    const changed=await runGit(repo,['diff-index','--cached','--name-only','-z','--no-renames',revision,'--'],{readOnly:true,rawOutput:true,maxBuffer:16*1024*1024});
    if(!changed.ok||changed.aborted||changed.timedOut||changed.tooLarge)throw Error('Conflict-marker scan did not complete');
    const paths=[...new Set(String(changed.stdout||'').split('\0').filter(Boolean))];
    // One process over the whole index beats hundreds of path-limited processes.
    if(paths.length>256)return scan(repo,{index:true});
    const known=await revisionFiles(repo,revision,{isolated:true}),different=new Set(paths);
    const files=known.filter(row=>!different.has(row.path));
    let batch=[],size=0;
    for(const file of paths){
      if(batch.length&&(size+file.length>10000||batch.length>=64)){
        files.push(...await scan(repo,{index:true,paths:batch}));batch=[];size=0;
      }
      batch.push(file);size+=file.length;
    }
    if(batch.length)files.push(...await scan(repo,{index:true,paths:batch}));
    return files;
  }
  async function checkIndex(repo) {
    try{const files=await indexFiles(repo);return files.length?failure(files):{ok:true};}
    catch{return {ok:false,code:1,errorCode:'CONFLICT_CHECK_FAILED',stderr:'The staged snapshot could not be checked for conflict markers. Nothing was committed.'};}
  }
  async function checkRevision(repo,revision) {
    try{const files=await revisionFiles(repo,revision,{isolated:true});return files.length?failure(files):{ok:true};}
    catch{return {ok:false,code:1,errorCode:'CONFLICT_CHECK_FAILED',stderr:'The source snapshot could not be checked for conflict markers. Nothing was pushed.'};}
  }
  async function inspect(repo) {
    try{
      const head=await runGit(repo,['rev-parse','--verify','--quiet','HEAD'],{readOnly:true,maxBuffer:1024});
      if(head.aborted&&!head.timedOut)throw interruptedScan();
      if(!head.ok){if(head.code===1&&!head.stderr&&!head.aborted&&!head.timedOut)return {ok:true,files:[]};throw Error('No source snapshot');}
      const known=await revisionFiles(repo,String(head.stdout||'').trim());
      if(!known.length)return {ok:true,files:[]};
      // A fixed but not-yet-committed file must stop warning immediately. Limit
      // working-tree reads to the immutable HEAD candidates, not every game asset
      // on every status poll. Commit/Push guards never use this display-only result.
      const files=[];let batch=[],size=0;
      for(const row of known){
        if(batch.length&&(size+row.path.length>10000||batch.length>=64)){
          files.push(...await scan(repo,{paths:batch}));batch=[];size=0;
        }
        batch.push(row.path);size+=row.path.length;
      }
      if(batch.length)files.push(...await scan(repo,{paths:batch}));
      return {ok:true,files};
    }catch(error){
      if(error.code==='CONFLICT_CHECK_DEFERRED')return {ok:false,files:[],deferred:true,errorCode:error.code};
      return {ok:false,files:[],errorCode:'CONFLICT_CHECK_FAILED'};
    }
  }
  return {checkIndex,checkRevision,inspect,persistTo,saved:()=>saving};
}
module.exports={createConflictChecks,parse};
