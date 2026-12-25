'use strict';
// Real Git snapshots, not compiler messages or mocked status rows.
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),cp=require('child_process');
if(process.env.GC_TEST_SAFETY_MAIN_DIR){
 const override=require(path.join(process.env.GC_TEST_SAFETY_MAIN_DIR,'conflict-markers'));
 require.cache[require.resolve('../src/main/conflict-markers')]={exports:override};
}
const gitSvc=require('../src/main/git-service');
const cache=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache'));fs.mkdirSync(cache,{recursive:true});
const temporary=fs.mkdtempSync(path.join(cache,'conflict-markers-'));
let checks=0;
const check=(ok,label)=>{assert(ok,label);checks++;};
function git(repo,args,fail=false){const r=cp.spawnSync('git',args,{cwd:repo,encoding:'utf8',windowsHide:true,timeout:15000,maxBuffer:1024*1024});if(!fail)assert.equal(r.status,0,String(r.stderr).slice(0,300));return fail?r:r.stdout.trim();}
const put=(repo,file,text)=>{fs.mkdirSync(path.dirname(path.join(repo,file)),{recursive:true});fs.writeFileSync(path.join(repo,file),text);};
const broken='class Demo {\n<<<<<<< Updated upstream\nint a;\n=======\nint b;\n>>>>>>> Stashed changes\n}\n';
async function main(){try{
 const repo=path.join(temporary,'author');git(temporary,['init','-q','-b','main',repo]);
 git(repo,['config','user.name','DemoUser']);git(repo,['config','user.email','demo@example.invalid']);
 git(repo,['config','core.autocrlf','false']);
 put(repo,'src/Demo.cs','class Demo {}\n');git(repo,['add','.']);git(repo,['commit','-qm','Demo clean base']);
 const original=git(repo,['rev-parse','HEAD']);
 put(repo,'src/Demo.cs',broken);await gitSvc.stage(repo,['src/Demo.cs']);
 const denied=await gitSvc.commit(repo,'Must not store unresolved markers');
 check(denied.ok===false&&denied.errorCode==='CONFLICT_MARKERS_PRESENT','GUI Commit refuses conflict markers in the actual index');
 check(git(repo,['rev-parse','HEAD'])===original,'a refused commit never moves HEAD');
 check(git(repo,['show',':src/Demo.cs'])===broken.trim(),'refusal preserves the staged bytes for manual resolution');
 // Simulate a different Git client publishing an already-broken snapshot.
 git(repo,['commit','-qm','Demo upstream markers']);const bad=git(repo,['rev-parse','HEAD']);
 const cleanStatus=await gitSvc.status(repo);
 check(!Object.values(cleanStatus).some(x=>Array.isArray(x)&&x.length),'a committed conflict block has clean ordinary Git status');
 let result=await gitSvc.conflictMarkers(repo);
 check(result.ok&&result.files.some(x=>x.path==='src/Demo.cs'&&x.line===2),'committed markers are detected despite clean status');
 put(repo,'src/Demo.cs','class Demo { int merged; }\n');
 result=await gitSvc.conflictMarkers(repo);
 check(result.ok&&result.files.length===0,'resolved working bytes clear the committed-marker warning before a commit');
 // The working file is clean but the index still contains the conflict block.
 const stagedDenial=await gitSvc.commit(repo,'Working bytes are not the index');
 check(stagedDenial.errorCode==='CONFLICT_MARKERS_PRESENT','a clean working file cannot conceal unresolved staged content');
 await gitSvc.stage(repo,['src/Demo.cs']);
 const fixed=await gitSvc.commit(repo,'Demo resolved');check(fixed.ok,'resolved staged content can be committed normally');
 put(repo,'README.md','# Demo\n=======\n> <<<<<<< example\nconst marker = "<<<<<<<";\n');
 put(repo,'binary.bin',Buffer.from([0,60,60,60,60,60,60,60,32,65,10]));
 await gitSvc.stage(repo,['README.md','binary.bin']);check((await gitSvc.commit(repo,'Demo ordinary content')).ok,'headings, quoted examples, strings and binary data do not trigger marker protection');
 // Two clients reproduce a clean fast-forward receiving somebody else's markers.
 const remote=path.join(temporary,'remote.git'),receiver=path.join(temporary,'receiver');
 git(temporary,['init','--bare','-q','-b','main',remote]);git(repo,['remote','add','origin',remote]);git(repo,['push','-q','-u','origin','main']);
 git(temporary,['clone','-q','-c','core.autocrlf=false',remote,receiver]);
 put(repo,'src/Demo.cs',broken);git(repo,['add','.']);git(repo,['commit','-qm','Demo published conflict block']);
 const blockedPush=await gitSvc.push(repo,{remote:'origin',branch:'main',remoteBranch:'main'});
 check(blockedPush.ok===false&&blockedPush.errorCode==='CONFLICT_MARKERS_PRESENT','GUI Push refuses a source snapshot containing markers');
 git(repo,['push','-q','origin','main']);
 const pulled=await gitSvc.pull(receiver,{remote:'origin',branch:'main'});
 check(pulled.ok&&pulled.contentConflicts?.some(x=>x.path==='src/Demo.cs'),'clean fast-forward Pull explicitly reports already-committed markers');
 check(fs.readFileSync(path.join(receiver,'src/Demo.cs'),'utf8')===broken,'Pull never silently deletes conflict markers or chooses a side');
 check((await gitSvc.status(receiver)).conflicted.length===0,'content warnings do not invent unresolved Git index stages');
 // The optional native hook must also protect other Git clients without a registry.
 const native=path.join(repo,'.git/hooks/pre-commit');
 fs.copyFileSync(path.join(process.env.GC_TEST_COORDINATION_ENGINE||path.resolve(__dirname,'../../scripts'),'hooks/pre-commit'),native);fs.chmodSync(native,0o755);
 put(repo,'src/Demo.cs',broken.replace('int a;','int changed;'));git(repo,['add','.']);
 const nativeCommit=git(repo,['commit','-qm','Must reject from another client'],true);
 check(nativeCommit.status!==0&&/conflict marker/i.test(nativeCommit.stderr),'installed native pre-commit hook refuses markers outside the GUI');
 check(git(repo,['rev-parse','HEAD'])!==bad,'fixture advanced independently after the first broken snapshot');
 const scanner=require('../src/main/conflict-markers');
 const odd='dir/name:with space\n<tag>.cs';
 const parsed=scanner.parse(odd+'\0'+'13\0<<<<<<< HEAD\r\n'+odd+'\0'+'15\0>>>>>>> stash\r\n');
 check(parsed.length===1&&parsed[0].path===odd&&parsed[0].line===13,'NUL framing preserves unusual filenames and CRLF without leaking source lines');
 check(scanner.parse('README.md\0'+'2\0=======\n').length===0,'standalone Markdown underlines are not residual conflict blocks');
 let failedChecks=0;
 const failedScanner=scanner.createConflictChecks({runGit:async()=>{failedChecks++;return {ok:false,code:128,stdout:''};}});
 check((await failedScanner.checkIndex(repo)).errorCode==='CONFLICT_CHECK_FAILED','a failed index read cannot authorize a commit');
 await failedScanner.checkRevision(repo,bad);await failedScanner.checkRevision(repo,bad);
 check(failedChecks===3,'failed immutable scans are never cached as successful empty results');
 const cancelledScanner=scanner.createConflictChecks({runGit:async()=>({ok:false,code:1,aborted:true,stdout:''})});
 check((await cancelledScanner.checkIndex(repo)).ok===false,'a cancelled scan with exit code 1 is not confused with no matches');
 const malformedScanner=scanner.createConflictChecks({runGit:async()=>({ok:true,code:0,stdout:Buffer.from('src/Demo.cs\0'+'2\0<<<<<<< HEAD')})});
 check((await malformedScanner.checkIndex(repo)).ok===false,'truncated marker framing fails closed');
 const notOwned=(await gitSvc.conflictMarkers(receiver)).files;notOwned.length=0;
 check((await gitSvc.conflictMarkers(receiver)).files.length===1,'callers cannot poison the committed revision cache');
 let duringWrite;
 await gitSvc.withRepoWriteBarrier(receiver,async()=>{duringWrite=await gitSvc.conflictMarkers(receiver);});
 check(!duringWrite.ok&&duringWrite.deferred&&duringWrite.errorCode==='CONFLICT_CHECK_DEFERRED','Stage write-barrier cancellation is deferred, not evidence of conflict markers');
 const afterWrite=await gitSvc.conflictMarkers(receiver);
 check(afterWrite.ok&&afterWrite.files.length===1,'the next display check recovers and still reports actual committed markers');
 check((await cancelledScanner.inspect(repo)).deferred===true,'a cancelled HEAD display read remains explicitly unverified');
 check((await cancelledScanner.checkRevision(repo,bad)).errorCode==='CONFLICT_CHECK_FAILED','an interrupted publication check still fails closed');
 const timedOutScanner=scanner.createConflictChecks({runGit:async()=>({ok:false,code:1,timedOut:true,stdout:''})});
 const timedOutDisplay=await timedOutScanner.inspect(repo);
 check(!timedOutDisplay.ok&&!timedOutDisplay.deferred,'a real timeout is not silently treated as normal Stage cancellation');
 let firstRead,started;
 const firstStarted=new Promise(resolve=>{started=resolve;});let greps=0;
 const racing=scanner.createConflictChecks({runGit:async(_repo,args)=>{
   if(args[0]==='rev-parse')return {ok:true,code:0,stdout:bad};
   if(args[0]==='grep'){
     greps++;
     if(greps===1){started();return new Promise(resolve=>{firstRead=resolve;});}
     return {ok:true,code:0,stdout:bad+':src/Concurrent.cs\0'+'2\0<<<<<<< HEAD\n'};
   }
   throw Error('Unexpected marker fixture command');
 }});
 const display=racing.inspect(repo);await firstStarted;
 const publication=racing.checkRevision(repo,bad),independent=greps===2;
 firstRead({ok:false,code:1,aborted:true,stdout:''});
 const [displayResult,publicationResult]=await Promise.all([display,publication]);
 check(independent&&publicationResult.errorCode==='CONFLICT_MARKERS_PRESENT','Push checks independently of an older cancellable display scan and still rejects real markers');
 check(displayResult.deferred===true,'cancellation of the old display scan is not published as a scan failure');
 check((await racing.checkRevision(repo,bad)).errorCode==='CONFLICT_MARKERS_PRESENT','a cancelled display scan cannot erase a successfully verified marker result');
 // Commit checks reuse HEAD's verified result and read only staged differences,
 // while still returning exactly what a scan of the whole index would return.
 const inc=path.join(temporary,'incremental');git(temporary,['init','-q','-b','main',inc]);
 git(inc,['config','user.name','DemoUser']);git(inc,['config','user.email','demo@example.invalid']);git(inc,['config','core.autocrlf','false']);
 for(let i=0;i<20;i++)put(inc,'src/F'+i+'.cs','class F'+i+' {}\n');
 put(inc,'src/Old.cs',broken);git(inc,['add','.']);git(inc,['commit','-qm','Demo base with an old block']);
 const calls=[];const spy=scanner.createConflictChecks({runGit:(target,args,opts)=>{calls.push(args);return gitSvc.runGit(target,args,opts);}});
 put(inc,'src/New.cs','class New {}\n');git(inc,['add','src/New.cs']);
 const unchangedBlock=await spy.checkIndex(inc);
 check(unchangedBlock.errorCode==='CONFLICT_MARKERS_PRESENT'&&unchangedBlock.contentConflicts.length===1&&unchangedBlock.contentConflicts[0].path==='src/Old.cs','an unchanged staged file with committed markers still blocks, exactly like a whole-index scan');
 calls.length=0;put(inc,'src/Old.cs','class Old {}\n');git(inc,['add','src/Old.cs']);
 const resolvedIndex=await spy.checkIndex(inc);
 check(resolvedIndex.ok&&!calls.some(args=>args[0]==='grep'&&args[args.length-1]==='--'),'a commit check with a known HEAD reads only the staged differences');
 put(inc,'src/F3.cs',broken);git(inc,['add','src/F3.cs']);
 const newBlock=await spy.checkIndex(inc);
 check(newBlock.errorCode==='CONFLICT_MARKERS_PRESENT'&&newBlock.contentConflicts.length===1&&newBlock.contentConflicts[0].path==='src/F3.cs','a newly staged marker block is found by the incremental check');
 // A restart must not read the whole project again: on a stalled disk that check timed
 // out at every attempt and no commit was possible.
 git(inc,['reset','-q','--hard','HEAD']);
 const saved=path.join(temporary,'saved');fs.mkdirSync(saved);
 const beforeRestart=scanner.createConflictChecks({runGit:gitSvc.runGit});beforeRestart.persistTo(saved);
 await beforeRestart.checkIndex(inc);await beforeRestart.saved();
 git(inc,['commit','-q','--allow-empty','-m','Made by another client']);
 put(inc,'src/New.cs','class New {}\n');git(inc,['add','src/New.cs']);
 const restarted=()=>{calls.length=0;const next=scanner.createConflictChecks({runGit:(target,args,opts)=>{calls.push(args);return gitSvc.runGit(target,args,opts);}});next.persistTo(saved);return next;};
 const wholeTree=()=>calls.some(args=>args[0]==='grep'&&args[args.length-1]==='--');
 const second=restarted(),afterRestart=await second.checkIndex(inc);await second.saved();
 check(!wholeTree()&&afterRestart.contentConflicts?.length===1&&afterRestart.contentConflicts[0].path==='src/Old.cs','after a restart only differences are read, and committed markers still block');
 fs.writeFileSync(path.join(saved,'conflict-markers.json'),'{"version":1,"rows":');
 const damaged=await restarted().checkIndex(inc);
 check(wholeTree()&&damaged.errorCode==='CONFLICT_MARKERS_PRESENT','a damaged saved result causes a full scan, never an unchecked commit');
 console.log('ALL PASS: conflict marker safety '+checks+' checks');
}finally{if(path.dirname(temporary)!==cache||fs.lstatSync(temporary).isSymbolicLink())throw Error('Unsafe fixture cleanup');// A cancelled Git scan can hold the fixture briefly on a busy host; that is not a safety failure.
try{fs.rmSync(temporary,{recursive:true,force:true,maxRetries:8,retryDelay:250});}catch{console.log('Fixture retained for later workspace maintenance.');}}}
main().catch(error=>{console.error(String(error.message).slice(0,400));process.exitCode=1;});
