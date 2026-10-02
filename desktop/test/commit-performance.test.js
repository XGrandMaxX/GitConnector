'use strict';
// 15k-path real Git commits without copying large assets or touching user repositories.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-commit-')), repo = path.join(root, 'repo');
const saved = {...process.env};
Object.assign(process.env, {GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:path.join(root,'empty'),
  GIT_CEILING_DIRECTORIES:root, GIT_TERMINAL_PROMPT:'0'});
for (const key of Object.keys(process.env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete process.env[key];
const svc = require('../src/main/git-service'), mode = require('../src/main/engine').coordinationMode;
const oldMode = mode.isOffline();
let passed = 0;
function check(name, condition) {assert(condition, name); passed++; console.log('  ✓ ' + name);}
function git(args, input) {
  const r = cp.spawnSync('git', args, {cwd:repo, input, encoding:'utf8', windowsHide:true, timeout:20000, maxBuffer:2*1024*1024});
  assert.strictEqual(r.status, 0, String(r.stderr||r.error).slice(-1000)); return r.stdout.trim();
}
function registry(file) {
  const blob = git(['hash-object','-w','--stdin'], `${file}\tteammate\tfile\tmain\t0\t0\n`);
  const index = git(['mktree'], `100644 blob ${blob}\tlocks.tsv\n`);
  const tree = git(['mktree'], `040000 tree ${index}\tindex\n`);
  const commit = git(['commit-tree',tree,'-m','cached registry']); git(['update-ref','refs/remotes/origin/claude-connector',commit]);
}
(async () => {
  fs.mkdirSync(repo); git(['init','-q','-b','main']); git(['config','user.name','Commit fixture']); git(['config','user.email','commit@test.invalid']);
  git(['config','gc.auto','0']); git(['config','core.autocrlf','false']);
  fs.writeFileSync(path.join(repo,'base.txt'),'base\n'); fs.writeFileSync(path.join(repo,'old.txt'),'rename contents\n');
  git(['add','.']); git(['commit','-qm','base']);
  const base = git(['rev-parse','HEAD']), before = git(['rev-parse','HEAD^{tree}']);
  const content = git(['hash-object','-w','--stdin'], 'public class Sample { }\n');
  const entries = git(['ls-tree','HEAD']) + '\n' + Array.from({length:15129},(_,i) => `100644 blob ${content}\tSample file ${String(i).padStart(5,'0')}.cs\n`).join('');
  const tree = git(['mktree'], entries); git(['read-tree',tree]);
  fs.writeFileSync(path.join(repo,'base.txt'),'unstaged edit must survive\n');
  const at = performance.now(), result = await svc.commit(repo,'large staged snapshot');
  const ms = Math.round(performance.now()-at);
  check('15,129-path Commit retains the exact staged tree and does not read unstaged edits into the snapshot', result.ok && tree === git(['rev-parse','HEAD^{tree}']) && tree !== before && git(['show','HEAD:base.txt']) === 'base');
  check('large Commit does not generate a multi-megabyte printable file summary', result.stdout.length === 0);
  console.log('COMMIT TIMING: ' + JSON.stringify({paths:15129,ms,outputBytes:Buffer.byteLength(result.stdout),identicalTree:true}));
  // Return the fixture to its small base without writing its working files.
  git(['update-ref','refs/heads/main',base]); git(['read-tree','HEAD']);
  fs.writeFileSync(path.join(repo,'.git/hooks/pre-commit'),'#!/bin/sh\necho hook-was-run >&2\nexit 1\n',{mode:0o755});
  git(['add','base.txt']); const indexBefore = git(['ls-files','--stage','-z']);
  const denied = await svc.commit(repo,'hook must refuse');
  check('quiet Commit still executes custom hooks, reports their real errors, and leaves the ref/index entries intact on rejection', !denied.ok && denied.stderr.includes('hook-was-run') && git(['rev-parse','HEAD']) === base && indexBefore === git(['ls-files','--stage','-z']));
  fs.writeFileSync(path.join(repo,'.git/hooks/pre-commit'),'#!/bin/sh\necho success-hook-was-run >&2\n',{mode:0o755});
  const normal = await svc.commit(repo,'normal commit');
  check('quiet Commit preserves successful hook diagnostics', normal.ok && normal.stderr.includes('success-hook-was-run'));
  const amend = await svc.commit(repo,'amended subject',{amend:true});
  check('Amend keeps the original parent and changes the requested message', amend.ok && git(['log','-1','--format=%s']) === 'amended subject' && git(['rev-parse','HEAD^']) === base);
  const hook = fs.readFileSync(path.resolve(__dirname,'../../scripts/hooks/pre-commit'),'utf8').replace(/\r\n/g,'\n');
  fs.writeFileSync(path.join(repo,'.git/hooks/pre-commit'),hook,{mode:0o755});
  mode.setOffline(false); git(['mv','old.txt','new.txt']);
  const tip = git(['rev-parse','HEAD']); registry('old.txt');
  const sourceDenied = await svc.commit(repo,'source guard');
  registry('new.txt'); const targetDenied = await svc.commit(repo,'target guard');
  check('linear path-only guard protects BOTH source and destination of a rename', !sourceDenied.ok && !targetDenied.ok && sourceDenied.stderr.includes('old.txt') && targetDenied.stderr.includes('new.txt') && git(['rev-parse','HEAD']) === tip);
  check('Commit does not disable hooks, signing, durability or repository configuration', !/--no-verify|--no-gpg-sign|core\.fsync=|core\.hooksPath=/.test(fs.readFileSync(path.resolve(__dirname,'../src/main/git-service.js'),'utf8').match(/function commit\([\s\S]*?\n}/)[0]));
  console.log(`COMMIT PERFORMANCE: ${passed} checks passed`);
})().catch(error => {console.error(String(error.stack).slice(-2500));process.exitCode=1;}).finally(() => {
  mode.setOffline(oldMode);
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env,saved);
  assert(path.dirname(root)===path.resolve(os.tmpdir())); fs.rmSync(root,{recursive:true,force:true});
});
