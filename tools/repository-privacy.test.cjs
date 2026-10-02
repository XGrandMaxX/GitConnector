'use strict';
const assert=require('assert/strict');
const fs=require('fs');
const path=require('path');
const {execFileSync}=require('child_process');
const guard=require('./repository-privacy.cjs');
let checks=0;
function test(name,fn){fn();checks++;}
test('source paths only',()=>{
  for(const f of ['AGENTS.md','SECURITY.md','README.md','desktop/src/main/ipc.js','tools/repository-privacy.cjs','.githooks/pre-push'])assert.equal(guard.fileRule(f),null);
  for(const f of ['.env','desktop/src/main/update-config.json','desktop/src/.env.production','tools/id_ed25519','desktop/release/app.exe','desktop/src/dump.sqlite','.cache/report.json','screenshots/image.png','unreviewed.txt','tools/dump.zip'])assert(guard.fileRule(f),f);
});
test('secret types and output do not contain matched values',()=>{
  const values=[['gitlab-token','glpat-'+'A'.repeat(25)],['github-token','ghp_'+'A'.repeat(38)],['ai-api-key','sk-proj-'+'A'.repeat(38)],['aws-access-key','AKIA'+'A'.repeat(16)],['private-key','-----BEGIN '+'PRIVATE KEY-----'],['credential-url','https://account:'+ 'S'.repeat(16)+'@production-host.com'],['personal-email','private'+'@'+'gmail.com']];
  for(const [rule,value] of values){const a=guard.scanText('scripts/example.js','prefix\n'+value);assert(a.some(x=>x.rule===rule),rule);assert(!JSON.stringify(a).includes(value));}
  assert(guard.scanText('scripts/example.js','api_key = "'+'a'.repeat(32)+'"').some(x=>x.rule==='secret-assignment'));
});
test('neutral examples and upstream notices remain valid',()=>{
  assert.deepEqual(guard.scanText('README.md','D:/Projects/DemoGame C:/Users/DemoUser/project somebody@example.com'),[]);
  const address='upstream'+'@'+'gmail.com';
  assert.deepEqual(guard.scanText('desktop/THIRD-PARTY-NOTICES.txt','Copyright author <'+address+'>'),[]);
  assert(guard.scanText('README.md',address).length);
});
test('personal paths without hardcoding owner values',()=>{
  const user=['private','user'].join('-');
  assert(guard.scanText('README.md','C:/Users/'+user+'/Desktop/example').length);
  assert(guard.scanText('README.md','D:/'+['Unity','Work'].join('')+'/project').length);
});
test('secrets in filenames are blocked and redacted',()=>{
  const secret='glpat-'+'Q'.repeat(25);const file='scripts/'+secret+'.js';
  const a=guard.scanFile(file,Buffer.from('module.exports=1;'),'100644');
  assert(a.some(x=>x.rule==='gitlab-token'));assert(!JSON.stringify(a).includes(secret));
});
test('identity only accepts public noreply or synthetic domains',()=>{
  assert.deepEqual(guard.identityFindings('PublicAlias <123-alias@users.noreply.gitlab.com> 1 +0000'),[]);
  assert.deepEqual(guard.identityFindings('Test <fixture@example.invalid> 1 +0000'),[]);
  assert(guard.identityFindings('Private <'+'private'+'@'+'gmail.com> 1 +0000').length);
  assert(guard.identityFindings('Private <person@company.com> 1 +0000').length);
  assert(guard.identityFindings('Personal Fullname <fixture@example.invalid> 1 +0000').some(x=>x.rule==='private-commit-name'));
});
test('oversized, binary, symlink and unknown types fail closed',()=>{
  assert(guard.scanFile('scripts/a.js',Buffer.alloc(2*1024*1024+1,65),'100644').some(x=>x.rule==='oversized-source-file'));
  assert(guard.scanFile('scripts/a.js',Buffer.from([0,1]),'100644').some(x=>x.rule==='binary-in-source'));
  assert(guard.scanFile('scripts/a.js',Buffer.from('elsewhere'),'120000').some(x=>x.rule==='symlink-or-submodule'));
});
test('Git children never inherit configured credentials',()=>{
  const env=guard.cleanEnv({GITLAB_DIST_TOKEN:'private',api_password:'private',GIT_CONFIG_COUNT:'1',GIT_TRACE:'1',PATH:'path'});
  assert.equal(env.PATH,'path');assert.equal(env.GIT_TERMINAL_PROMPT,'0');
  assert(!Object.keys(env).some(k=>/TOKEN|PASSWORD|GIT_CONFIG_|GIT_TRACE/i.test(k)));
});
const base=path.resolve(__dirname,'../.cache');fs.mkdirSync(base,{recursive:true});
const temporary=fs.mkdtempSync(path.join(base,'privacy-test-'));
const env={...guard.cleanEnv(),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(temporary,'no-global'),GIT_CEILING_DIRECTORIES:temporary};
const git=args=>execFileSync('git',['-c','core.hooksPath=',...args],{cwd:temporary,env,windowsHide:true,encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});
try {
  git(['init','--quiet']);git(['config','user.name','PublicAlias']);git(['config','user.email','fixture@example.invalid']);
  fs.mkdirSync(path.join(temporary,'scripts'));const file=path.join(temporary,'scripts','sample.js');
  fs.writeFileSync(file,'module.exports = 1;\n');git(['add','scripts/sample.js']);git(['commit','--quiet','-m','Fixture']);
  test('real Git index passes safe source',()=>{assert.deepEqual(guard.scanIndex(temporary).findings,[]);});
  const secret='glpat-'+'Z'.repeat(25);
  fs.writeFileSync(file,'const value="'+secret+'";\n');git(['add','scripts/sample.js']);fs.writeFileSync(file,'module.exports = 2;\n');
  test('staged secret cannot be hidden by editing disk copy',()=>{
    const a=guard.scanIndex(temporary,true);assert(a.findings.some(f=>f.rule==='gitlab-token'));assert(!JSON.stringify(a).includes(secret));
  });
  git(['add','scripts/sample.js']);git(['commit','--quiet','-m','Safe change']);
  test('commit message metadata is checked',()=>{assert.deepEqual(guard.scanCommits(temporary,['HEAD']).findings,[]);});
  git(['config','user.email','private'+'@'+'gmail.com']);git(['commit','--quiet','--allow-empty','-m','Private identity fixture']);
  test('real historical personal author is found',()=>{assert(guard.scanCommits(temporary,['HEAD']).findings.some(x=>x.rule==='private-commit-email'));});
  git(['config','user.email','fixture@example.invalid']);
  fs.mkdirSync(path.join(temporary,'tools'));fs.copyFileSync(__filename.replace('.test.cjs','.cjs'),path.join(temporary,'tools','repository-privacy.cjs'));
  fs.mkdirSync(path.join(temporary,'.githooks'));
  for(const hook of ['pre-commit','pre-push','commit-msg']){fs.copyFileSync(path.resolve(__dirname,'../.githooks',hook),path.join(temporary,'.githooks',hook));fs.chmodSync(path.join(temporary,'.githooks',hook),0o755);}
  const legacy=path.join(temporary,'custom hooks');fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy,'pre-commit'),'#!/bin/sh\necho EXISTING_HOOK_PRESERVED\n');
  fs.chmodSync(path.join(legacy,'pre-commit'),0o755);
  git(['config','core.hooksPath','custom hooks']);guard.install(temporary);
  test('installer chains rather than overwrites prior hooks',()=>{
    const config=execFileSync('git',['config','--local','--get','gitconnector.privacy.previousHooksPath'],{cwd:temporary,env,encoding:'utf8'}).trim();assert.equal(config,'custom hooks');
  });
  fs.writeFileSync(file,'module.exports = 3;\n');git(['add','scripts/sample.js']);
  test('real commit runs privacy and previous custom hook',()=>{
    const result=require('child_process').spawnSync('git',['commit','-m','Safe with chained hook'],{cwd:temporary,env,encoding:'utf8'});assert.equal(result.status,0);assert.match(result.stdout+result.stderr,/EXISTING_HOOK_PRESERVED/);
  });
  const baseline=git(['rev-parse','HEAD']).trim();
  fs.writeFileSync(file,'const value="'+secret+'";\n');git(['add','scripts/sample.js']);
  test('real commit refuses staged secrets without printing them',()=>{
    const result=require('child_process').spawnSync('git',['commit','-m','Must not publish'],{cwd:temporary,env,encoding:'utf8'});assert.notEqual(result.status,0);assert.match(result.stderr,/PRIVACY CHECK FAILED/);assert(!result.stderr.includes(secret));
  });
  git(['commit','--quiet','-m','Synthetic historical secret fixture']);
  fs.writeFileSync(file,'module.exports = 4;\n');git(['add','scripts/sample.js']);git(['commit','--quiet','-m','Delete synthetic secret fixture']);
  test('push refuses a secret added and deleted in intermediate commits',()=>{
    const head=git(['rev-parse','HEAD']).trim();
    const result=require('child_process').spawnSync(process.execPath,[path.join(temporary,'tools','repository-privacy.cjs'),'--hook','pre-push'],{cwd:temporary,env,encoding:'utf8',input:'refs/heads/master '+head+' refs/heads/master '+baseline+'\n'});
    assert.equal(result.status,1);assert.match(result.stderr,/gitlab-token/);assert(!result.stderr.includes(secret));
  });
} finally {
  const resolved=path.resolve(temporary);if(!resolved.startsWith(base+path.sep))throw new Error('Unsafe test cleanup');
  fs.rmSync(resolved,{recursive:true,force:true});
}
console.log('Repository privacy tests: '+checks+' passed.');
