'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const native = cp.spawnSync;
let diffCalls = 0, fault = null, move = null;
cp.spawnSync = function(command, args, options) {
  if (fault === 'blob' && command === 'git' && args.includes('cat-file')) return { status: 1, stdout: '', stderr: 'Synthetic object read failure' };
  if (command === 'git' && args.includes('diff') && args.includes('--raw')) {
    diffCalls++;
    if (fault === 'timeout') return { status: null, stdout: '', stderr: '', error: Object.assign(new Error('Synthetic timeout'), {code:'ETIMEDOUT'}) };
    if (fault === 'failure') return { status: 1, stdout: '', stderr: 'Synthetic diff failure' };
    const result = native.apply(this, arguments);
    if (move) { const action = move; move = null; action(); }
    if (fault === 'truncated') return { ...result, stdout: result.stdout.slice(0, 80) };
    return result;
  }
  return native.apply(this, arguments);
};
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const locks = require(path.join(engine, 'locks')), util = require(path.join(engine, 'util'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'region-batch-'));
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const git = args => { const result = native('git', args, { cwd: temporary, encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['ignore','pipe','pipe'] }); assert.equal(result.status, 0, 'Synthetic Git fixture failed'); return result.stdout.trim(); };
try {
  git(['init','-q','-b','main']); git(['config','user.name','DemoUser']); git(['config','user.email','demo@example.invalid']); git(['config','core.autocrlf','false']);
  const files = [...Array.from({length:130}, (_,i) => 'File'+i+'.cs'), 'space name.cs','literal[1].cs','unicode-\u03b1.cs','unchanged.cs','index-delete.cs','binary.cs'];
  for (const file of files) fs.writeFileSync(path.join(temporary,file), 'one\ntwo\nthree\n');
  git(['add','.']); git(['commit','-qm','Synthetic line baseline']); const sha = git(['rev-parse','HEAD']);
  git(['update-ref','refs/remotes/origin/main',sha]);
  for (const file of files.filter(file => !['unchanged.cs','index-delete.cs'].includes(file))) fs.writeFileSync(path.join(temporary,file), 'one\nchanged\nthree\n');
  fs.unlinkSync(path.join(temporary,'File1.cs'));
  fs.writeFileSync(path.join(temporary,'binary.cs'),Buffer.from([0,1,2,3]));
  git(['rm','-q','--cached','index-delete.cs']);
  fs.writeFileSync(path.join(temporary,'new.cs'),'new content\n');
  fs.writeFileSync(path.join(temporary,'empty.cs'),'');
  const all = [...files,'new.cs','empty.cs','vanished.cs'], cfg = {remote:'origin',integrationBranch:'main'};
  const working = util.workingBlobHashBatch(temporary,all);
  const pre = locks.gcPrecomp(temporary,cfg,all,{intTip:sha,headTip:sha,working,regionPaths:all});
  const before = diffCalls;
  for (const file of files.filter(file => !['File1.cs','unchanged.cs','index-delete.cs','binary.cs'].includes(file))) {
    const ranges = locks.fileHunks(temporary,cfg,file,pre);
    check(ranges.length === 1 && ranges[0].s === 2 && ranges[0].e === 2, 'exact base-line range survives batched diff');
    check(ranges.baselineSha === sha && ranges.baselineBlob, 'every range keeps its immutable baseline provenance');
  }
  check(diffCalls - before === Math.ceil(all.length / 64), 'Git process count grows per bounded chunk, not per file');
  check(locks.fileHunks(temporary,cfg,'File1.cs',pre)[0].e === 3,'tracked deletion remains protected');
  check(locks.fileHunks(temporary,cfg,'index-delete.cs',pre)[0].e === 3,'staged deletion stays protected even when working bytes equal the base');
  check(locks.fileHunks(temporary,cfg,'unchanged.cs',pre).length === 0,'unchanged file is proven clean');
  check(locks.fileHunks(temporary,cfg,'new.cs',pre)[0].e >= 1e9,'untracked new code is protected as a whole file');
  check(locks.fileHunks(temporary,cfg,'empty.cs',pre)[0].e >= 1e9,'empty new code is still a real untracked file');
  check(locks.fileHunks(temporary,cfg,'vanished.cs',pre).length === 0,'missing never-committed code has no remaining bytes');
  check(locks.fileHunks(temporary,cfg,'binary.cs',pre)[0].e >= 1e9,'binary data without text hunks never masquerades as clean');
  for (const failure of ['failure','truncated','timeout']) {
    fault = failure;
    const failed = locks.gcPrecomp(temporary,cfg,['File0.cs'],{intTip:sha,headTip:sha,working,regionPaths:['File0.cs']});
    check(locks.fileHunks(temporary,cfg,'File0.cs',failed) === null, 'failed or incomplete diff remains unknown');
  }
  fault = null;
  fault = 'blob';
  const unknownBase = locks.gcPrecomp(temporary,cfg,['File1.cs'],{intTip:sha,headTip:sha,working,regionPaths:['File1.cs']});
  check(locks.fileHunks(temporary,cfg,'File1.cs',unknownBase) === null,'unreadable base is never confused with an absent new file');
  fault = null;
  const unknownWorking = new Map(working); unknownWorking.set('new.cs',null);
  const unreadable = locks.gcPrecomp(temporary,cfg,['new.cs'],{intTip:sha,headTip:sha,working:unknownWorking,regionPaths:['new.cs']});
  check(locks.fileHunks(temporary,cfg,'new.cs',unreadable) === null,'failed working hash never releases an existing new file');
  const noBase = locks.gcPrecomp(temporary,cfg,['new.cs'],{intTip:'',headTip:'',working,regionPaths:['new.cs']});
  check(locks.fileHunks(temporary,cfg,'new.cs',noBase)[0].e >= 1e9,'a missing initial baseline still protects a known new file');
  fault = 'timeout';
  const timed = locks.gcPrecomp(temporary,cfg,['File0.cs'],{intTip:sha,headTip:sha,working,regionPaths:['File0.cs']});
  const restoreTimeouts = util.configureGitExecution({throwOnTimeout:true});
  try { assert.throws(() => locks.fileHunks(temporary,cfg,'File0.cs',timed), error => error.code === 'GIT_PROCESS_TIMEOUT'); checks++; }
  finally { restoreTimeouts(); }
  fault = null;
  git(['add','--all']); const future = git(['commit-tree',git(['write-tree']),'-p',sha,'-m','Synthetic later shared tree']); git(['reset','-q','--mixed','HEAD']);
  const pinned = locks.gcPrecomp(temporary,cfg,all,{intTip:sha,headTip:sha,working,regionPaths:all});
  move = () => git(['update-ref','refs/remotes/origin/main',future]);
  for (const file of ['File0.cs','File129.cs']) {
    const ranges = locks.fileHunks(temporary,cfg,file,pinned);
    check(ranges.length === 1 && ranges[0].s === 2 && ranges.baselineSha === sha,'a simultaneous Fetch cannot mix baselines between chunks');
  }
  check(git(['rev-parse','HEAD']) === sha && fs.readFileSync(path.join(temporary,'File0.cs'),'utf8').includes('changed'),'batch inspection changes neither HEAD nor working files');
  console.log('ALL PASS: coordination region batch '+checks+' checks; '+files.length+' files, bounded Git calls and fail-closed diffs');
} finally {
  cp.spawnSync = native;
  if(path.dirname(temporary)!==cache||fs.lstatSync(temporary).isSymbolicLink())throw Error('Unsafe fixture cleanup');
  fs.rmSync(temporary,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
