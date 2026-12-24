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
test('legacy runner registration credentials are rejected without echoing values',()=>{
  const value='GR1348941'+'q'.repeat(24);
  const findings=guard.scanText('scripts/example.js',JSON.stringify({runners_token:value}));
  assert(findings.some(f=>f.rule==='gitlab-runner-registration'));
  assert(!JSON.stringify(findings).includes(value));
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
test('only the two reviewed, inert documentation SVG paths are allowed',()=>{
  for(const file of ['docs/images/desktop-overview.svg','docs/images/coordination-flow.svg']) {
    assert.equal(guard.fileRule(file),null);
    const data=fs.readFileSync(path.resolve(__dirname,'..',file));
    assert.deepEqual(guard.scanFile(file,data,'100644'),[],file);
  }
  for(const file of ['docs/images/other.svg','docs/images/desktop-overview.SVG','docs/images/nested/desktop-overview.svg','desktop/desktop-overview.svg'])assert(guard.fileRule(file),file);
});
const svgFile='docs/images/desktop-overview.svg';
const safeSvg=body=>'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100" viewBox="0 0 100 100">'+body+'</svg>';
function rejectsSvg(value){assert(guard.scanFile(svgFile,Buffer.from(value),'100644').some(x=>x.rule==='unsafe-documentation-svg'));}
test('SVG XML rejects active tags, foreign markup and processing declarations',()=>{
  for(const body of ['<script/>','<foreignObject/>','<iframe/>','<image/>','<use/>','<a/>','<style/>','<animate/>','<set/>','<svg xmlns="http://www.w3.org/2000/svg"/>'])rejectsSvg(safeSvg(body));
  for(const prefix of ['<!DOCTYPE svg>','<!ENTITY example "value">','<?xml-stylesheet href="example.css"?>'])rejectsSvg(prefix+safeSvg(''));
});
test('SVG XML rejects events, namespaces, CSS and all external resource references',()=>{
  for(const attributes of ['onload="run()"','ONLOAD="run()"','style="fill:red"','href="https://example.com/image"','href="#local"','xlink:href="#local"','xmlns:xlink="http://www.w3.org/1999/xlink"','fill="url(https://example.com/image)"','fill="url(data:image/png,abc)"','fill="url(&#35;local)"'])rejectsSvg(safeSvg('<rect '+attributes+'/>'));
});
test('SVG XML is well-formed, bounded and closes every local resource reference',()=>{
  for(const body of ['<g></text>','<g>','<rect width="1" width="2"/>','<rect width=1/>','<rect unknown="1"/>','<text>&private;</text>','<text><![CDATA[text]]></text>','<path fill="url(#missing)"/>','<g id="same"/><g id="same"/>'])rejectsSvg(safeSvg(body));
  rejectsSvg(safeSvg('<text>'+'x'.repeat(64*1024)+'</text>'));
  rejectsSvg(safeSvg('')+'<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.deepEqual(guard.scanFile(svgFile,Buffer.from(safeSvg('<title id="title">Demo &amp; example</title><g id="shape"><rect width="10" height="10" fill="#ffffff"/></g>')),'100644'),[]);
});
test('reviewed SVGs still reject private content, binary data and symlink modes',()=>{
  const value='glpat-'+'V'.repeat(25);
  const findings=guard.scanFile(svgFile,Buffer.from(safeSvg('<text>'+value+'</text>')),'100644');
  assert(findings.some(x=>x.rule==='gitlab-token'));
  assert(!JSON.stringify(findings).includes(value));
  assert(guard.scanFile(svgFile,Buffer.from([0]),'100644').some(x=>x.rule==='binary-in-source'));
  assert(guard.scanFile(svgFile,Buffer.from(safeSvg('')),'120000').some(x=>x.rule==='symlink-or-submodule'));
});
test('Git children never inherit configured credentials',()=>{
  const env=guard.cleanEnv({GITLAB_DIST_TOKEN:'private',api_password:'private',GIT_CONFIG_COUNT:'1',GIT_TRACE:'1',PATH:'path'});
  assert.equal(env.PATH,'path');assert.equal(env.GIT_TERMINAL_PROMPT,'0');
  assert(!Object.keys(env).some(k=>/TOKEN|PASSWORD|GIT_CONFIG_|GIT_TRACE/i.test(k)));
});
const base=path.resolve(__dirname,'../.cache');fs.mkdirSync(base,{recursive:true});
const temporary=fs.mkdtempSync(path.join(base,'privacy-test-'));
const env={...guard.cleanEnv(),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(temporary,'no-global'),GIT_CEILING_DIRECTORIES:temporary};
const git=args=>execFileSync('git',['-c','core.hooksPath=',...args],{cwd:temporary,env,windowsHide:true,encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe']});
try {
  git(['init','--quiet']);git(['config','user.name','PublicAlias']);git(['config','user.email','fixture@example.invalid']);
  fs.mkdirSync(path.join(temporary,'scripts'));const file=path.join(temporary,'scripts','sample.js');
  fs.writeFileSync(file,'module.exports = 1;\n');git(['add','scripts/sample.js']);git(['commit','--quiet','-m','Fixture']);
  test('real Git index passes safe source',()=>{assert.deepEqual(guard.scanIndex(temporary).findings,[]);});
  fs.mkdirSync(path.join(temporary,'docs','images'),{recursive:true});
  const stagedSvg=path.join(temporary,'docs','images','desktop-overview.svg');
  fs.writeFileSync(stagedSvg,safeSvg('<text>Demo</text>'));git(['add','docs/images/desktop-overview.svg']);
  test('real index accepts a reviewed inert SVG',()=>{assert.deepEqual(guard.scanIndex(temporary,true).findings,[]);});
  fs.writeFileSync(stagedSvg,safeSvg('<script/>'));git(['add','docs/images/desktop-overview.svg']);
  fs.writeFileSync(stagedSvg,safeSvg('<text>Safe disk copy</text>'));
  test('staged active SVG cannot be hidden by a safe disk copy',()=>{
    assert(guard.scanIndex(temporary,true).findings.some(x=>x.rule==='unsafe-documentation-svg'));
  });
  git(['add','docs/images/desktop-overview.svg']);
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

  // Dedicated metadata protocol, not a branch-name escape from source privacy gates.
  const crypto=require('crypto'),child=require('child_process');
  const hash=value=>crypto.createHash('sha1').update(value).digest('hex');
  const pretty=value=>JSON.stringify(value,null,2)+'\n';
  const at='2026-01-01T00:00:00.000Z',owner='DemoParticipant#12345678',repoPath='src/demo.ts';
  const lock={path:repoPath,owner,status:'active',mode:'file',updatedAt:at,createdAt:at,ttlHours:72,
    branch:'main',integrationBranch:'main',headBlob:'a'.repeat(40),baseBlob:'b'.repeat(40),workingHash:'c'.repeat(40),
    everDiverged:true,note:'Working on demo',origin:'auto-desktop',escalated:true};
  const presence={owner,displayName:'Demo Participant',displayNameUpdatedAt:at,aliases:[],at,active:true,updatedAt:at,verifiedAt:at,integrationBranch:'main'};
  const headers='# Active file claims, mirrored from the JSON records for tools that cannot read them.\n'+
    '# path\towner\tmode\tbranch\tupdatedAt\texpiresAt\n'+
    '# mode: file = whole file, lite = line ranges. expiresAt: unix seconds, 0 = unknown.\n';
  const metadata=[
    {file:'locks/'+hash(repoPath)+'.json',content:pretty(lock)},
    {file:'presence/'+hash(owner)+'.json',content:pretty(presence)},
    {file:'rules/RULES.md',content:'# Shared rules\n\nCoordinate before editing.\n'},
    {file:'index/locks.tsv',content:headers+[repoPath,owner,'file','main',at,'1767484800'].join('\t')+'\n'},
  ];
  let objectCounter=0;
  function object(args,input,extra={}) {
    return execFileSync('git',args,{cwd:temporary,env:{...env,...extra},windowsHide:true,encoding:'utf8',timeout:60000,input,
      stdio:[input===undefined?'ignore':'pipe','pipe','pipe']}).trim();
  }
  function registry(files=metadata,options={}) {
    const index=path.join(temporary,'registry-index-'+(++objectCounter));
    const extra={GIT_INDEX_FILE:index,...options.env};
    try {
      object(['read-tree','--empty'],undefined,extra);
      const rows=files.map(entry=>{
        const blob=object(['hash-object','-w','--stdin'],entry.content);
        return (entry.mode||'100644')+' '+blob+' 0\t'+entry.file;
      });
      if(rows.length)object(['update-index','--index-info'],rows.join('\n')+'\n',extra);
      const tree=object(['write-tree'],undefined,extra);
      return object(['commit-tree',tree,...(options.parent?['-p',options.parent]:[]),'-m',options.message||'Metadata fixture'],undefined,extra);
    }finally{try{fs.unlinkSync(index);}catch{}}
  }
  function pushCheck(commit,localRef='refs/claude-connector/registry',remoteRef='refs/heads/claude-connector') {
    return child.spawnSync(process.execPath,[path.join(temporary,'tools','repository-privacy.cjs'),'--hook','pre-push'],{
      cwd:temporary,env,encoding:'utf8',timeout:120000,maxBuffer:64*1024,
      input:localRef+' '+commit+' '+remoteRef+' '+'0'.repeat(40)+'\n',
    });
  }
  function registryResults(commit) {
    return [pushCheck(commit),pushCheck(commit,commit)];
  }
  test('exact coordination service ref accepts known orphan metadata without a source allowlist bypass',()=>{
    const result=pushCheck(registry());assert.equal(result.status,0);assert.match(result.stdout,/privacy: PASS/);
  });
  test('immutable coordination snapshots do not require a mutable local ref to still point at them',()=>{
    const pinned=registry(),newer=registry([{file:'rules/RULES.md',content:'# Newer local rules\n'}]);
    git(['update-ref','refs/claude-connector/registry',newer]);
    const result=pushCheck(pinned,pinned);assert.equal(result.status,0);assert.match(result.stdout,/privacy: PASS/);
    assert.equal(git(['rev-parse','refs/claude-connector/registry']).trim(),newer);
  });
  test('literal snapshot support is confined to the exact service destination and matching object ID',()=>{
    const commit=registry();
    for(const remoteRef of ['refs/heads/master','refs/tags/claude-connector','refs/heads/claude-connector-other'])
      assert.notEqual(pushCheck(commit,commit,remoteRef).status,0);
    for(const localRef of ['f'.repeat(40),commit+'^{commit}','refs/heads/master'])
      assert.notEqual(pushCheck(commit,localRef).status,0);
  });
  test('native immutable push preserves Git hook input and the previous privacy-approved hook',()=>{
    const remote=path.join(temporary,'metadata-remote.git');
    execFileSync('git',['init','--bare','--quiet',remote],{cwd:temporary,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    const previous=path.join(legacy,'pre-push');
    fs.writeFileSync(previous,'#!/bin/sh\ncat > .git/privacy-push-input\necho EXISTING_PUSH_HOOK_PRESERVED\n');
    fs.chmodSync(previous,0o755);
    const commit=registry();
    const result=child.spawnSync('git',['push',remote,commit+':refs/heads/claude-connector'],{
      cwd:temporary,env,encoding:'utf8',windowsHide:true,timeout:120000,maxBuffer:64*1024,
    });
    assert.equal(result.status,0);assert.match(result.stdout+result.stderr,/privacy: PASS/);
    assert.match(result.stdout+result.stderr,/EXISTING_PUSH_HOOK_PRESERVED/);
    const input=fs.readFileSync(path.join(temporary,'.git/privacy-push-input'),'utf8').trim().split(/\s+/);
    assert.equal(input[0],commit);assert.equal(input[1],commit);
    assert.equal(input[2],'refs/heads/claude-connector');assert.equal(input[3],'0'.repeat(40));
    assert.equal(execFileSync('git',['rev-parse','refs/heads/claude-connector'],{cwd:remote,env,windowsHide:true,encoding:'utf8'}).trim(),commit);
    // Native Git supplies its shell PATH while running hooks. Later pushCheck()
    // calls intentionally invoke Node directly, without that Git-owned context.
    // Retire only this test's previous hook after its native chaining assertion.
    fs.unlinkSync(previous);
  });
  test('metadata cannot bypass source gates through master, tags, lookalike refs or another local ref',()=>{
    const commit=registry();
    for(const [localRef,remoteRef] of [
      ['refs/claude-connector/registry','refs/heads/master'],
      ['refs/heads/master','refs/heads/claude-connector'],
      ['refs/claude-connector/registry-other','refs/heads/claude-connector'],
      ['refs/claude-connector/registry','refs/tags/claude-connector'],
      ['refs/claude-connector/registry','refs/heads/claude-connector-other'],
    ])assert.notEqual(pushCheck(commit,localRef,remoteRef).status,0);
  });
  test('coordination service reads the one shared snapshot in full and refuses any longer history',()=>{
    for(const result of registryResults(registry(metadata,{parent:registry()})))assert.equal(result.status,0,result.stderr);
    for(const result of registryResults(registry(metadata,{parent:registry([{file:'scripts/source.js',content:'module.exports=1;\n'}])})))
      assert.notEqual(result.status,0);
    for(const result of registryResults(registry(metadata,{parent:registry(metadata,{parent:registry()})}))) {
      assert.equal(result.status,1);assert.match(result.stderr,/registry-parent-history/);
    }
  });
  test('coordination schema rejects arbitrary source roots, binary bytes, modes and malformed records',()=>{
    const invalid=[
      [{file:'scripts/source.js',content:'module.exports=1;\n'}],
      [{file:metadata[0].file,content:Buffer.from([0,1,2])}],
      [{...metadata[0],mode:'100755'}],
      [{...metadata[0],mode:'120000'}],
      [{...metadata[0],content:pretty({...lock,sourceContents:'arbitrary source'})}],
      [{...metadata[0],content:pretty({...lock,path:'../outside.txt'})}],
      [{...metadata[0],file:'locks/'+'f'.repeat(40)+'.json'}],
      [{...metadata[0],content:pretty({...lock,ttlHours:'72'})}],
      [{...metadata[0],content:pretty({...lock,updatedAt:'not-a-date'})}],
      [{file:'presence/'+hash(owner)+'.json',content:pretty({...presence,privateSettings:{}})}],
      [{file:'delivery/'+hash(repoPath)+'/o-'+hash(owner)+'.json',content:pretty({path:repoPath,owner,status:'published',publishedCommit:'a'.repeat(40),publishedBlob:null,integrationBranch:'main',mode:'file',createdAt:at,updatedAt:at,contents:'not metadata'})}],
      [{file:'index/locks.tsv',content:headers+'arbitrary source text\n'}],
      [{...metadata[0],content:'{"path":"first","path":"second"}\n'}],
      [{file:'rules/RULES.md',content:'x'.repeat(2*1024*1024+1)}],
    ];
    for(const files of invalid)for(const result of registryResults(registry(files)))assert.notEqual(result.status,0);
  });
  test('known Lite, queue, settings and handoff metadata pass their explicit schemas',()=>{
    const regions=[{s:0,e:0},{s:12,e:20}];
    const lite={path:repoPath,owner,mode:'lite',regions,branch:'main',integrationBranch:'main',baselineRef:'origin/main',
      baselineSha:'a'.repeat(40),baselineBlob:'b'.repeat(40),note:'Demo lines',origin:'auto-edit',status:'active',createdAt:at,updatedAt:at,ttlHours:72};
    const queue={path:repoPath,owner,sessionId:null,branch:'main',mode:'lite',regions,baselineRef:'origin/main',baselineSha:'a'.repeat(40),
      baselineBlob:null,note:'Waiting',waitingOn:'AnotherParticipant#87654321',origin:'auto-defer',status:'claiming',attempts:1,createdAt:at,updatedAt:at,claimAt:at,ttlHours:24};
    const handed={...lock,status:'released',handoffTo:'AnotherParticipant#87654321',handoffNote:'Review demo',handoffAt:at,
      transferRef:'refs/gitconnector/transfer/'+hash(repoPath),transferBlob:'c'.repeat(40),transferSize:42,transferFrom:owner,transferAt:at,
      transferVersion:2,transferBaseBlob:null,transferBinary:false,transferAdditions:2,transferDeletions:1,transferFileMode:'100644',
      transferMode:'file',transferRegions:null,transferEscalated:true};
    const files=[
      {file:'locks/'+hash(repoPath)+'/o-'+hash(owner)+'.json',content:pretty(lite)},
      {file:'queue/'+hash(repoPath)+'/w-'+hash(owner)+'.json',content:pretty(queue)},
      {file:'delivery/'+hash(repoPath)+'/o-'+hash(owner)+'.json',content:pretty({path:repoPath,owner,status:'published',publishedCommit:'a'.repeat(40),publishedBlob:'b'.repeat(40),integrationBranch:'main',mode:'file',createdAt:at,updatedAt:at})},
      {...metadata[0],content:pretty(handed)},
      {file:'settings/coordination.json',content:pretty({integrationBranch:'main',setBy:owner,setAt:at,updatedAt:at})},
      {file:'settings/owner.json',content:pretty({ownerId:owner,ownerName:'Demo Participant',ownerClaimedAt:at,updatedAt:at})},
      {file:'settings/remote-move.json',content:pretty({ownerId:owner,ownerName:'Demo Participant',ownerClaimedAt:at,
        oldUrl:'https://git.example.test/team/demo.git',newUrl:'https://git.example.test/team/demo-next.git',announcedBy:owner,
        announcedByName:'Demo Participant',setAt:at,updatedAt:at})},
    ];
    for(const result of registryResults(registry(files)))assert.equal(result.status,0,String(result.stderr||'').split('\n')[0]);
  });
  test('coordination preserves credential and author identity checks',()=>{
    for(const body of registryResults(registry([{file:'rules/RULES.md',content:secret+'\n'}]))) {
      assert.equal(body.status,1);assert.match(body.stderr,/gitlab-token/);assert(!body.stderr.includes(secret));
    }
    const privateAuthor=registry(metadata,{env:{GIT_AUTHOR_EMAIL:'fixture@company.com'}});
    for(const identity of registryResults(privateAuthor)) {assert.equal(identity.status,1);assert.match(identity.stderr,/private-commit-email/);}
  });

  const projectTerm=['private','sample','project'].join('-'),nicknameTerm=['legacy','sample','nickname'].join('-');
  test('local private identifiers are merged case-insensitively without returning their values',()=>{
    assert.deepEqual(guard.mergePrivateTerms(temporary,[projectTerm,nicknameTerm]),{count:2});
    assert.deepEqual(guard.mergePrivateTerms(temporary,[projectTerm.toUpperCase()]),{count:2});
    assert.equal(path.basename(guard.privateTermsPath(temporary)),guard.PRIVATE_TERMS_BASENAME);
    assert(!git(['ls-files']).includes(guard.PRIVATE_TERMS_BASENAME));
    assert.equal(guard.fileRule('tools/'+guard.PRIVATE_TERMS_BASENAME),'local-private-policy');
  });
  test('private term findings redact filename, text, case variants and exact identity metadata',()=>{
    const policy={privateTerms:guard.loadPrivateTerms(temporary)};
    const findings=guard.scanFile('scripts/'+projectTerm.toUpperCase()+'.js',Buffer.from(nicknameTerm),'100644',policy);
    assert(findings.some(x=>x.rule==='private-identifier'));
    const output=JSON.stringify(findings).toLowerCase();assert(!output.includes(projectTerm));assert(!output.includes(nicknameTerm));
    assert(guard.identityFindings(nicknameTerm+' <fixture@example.invalid> 1 +0000','identity',policy).some(x=>x.rule==='private-identifier'));
  });
  test('private identifier policy is copied into isolated release clones, never tracked files',()=>{
    const clone=path.join(temporary,'release-clone');fs.mkdirSync(clone);
    execFileSync('git',['init','-q'],{cwd:clone,env,windowsHide:true});
    assert.deepEqual(guard.copyPrivateTerms(temporary,clone),{count:2});
    assert.deepEqual(guard.loadPrivateTerms(clone),guard.loadPrivateTerms(temporary));
    assert(guard.privateTermsPath(clone).startsWith(path.join(clone,'.git','info')+path.sep));
  });
  test('source, commit-message, branch and registry gates all reject exact private identifiers',()=>{
    fs.writeFileSync(file,'const label = '+JSON.stringify(projectTerm)+';\n');git(['add','scripts/sample.js']);
    const index=guard.scanIndex(temporary,true);assert(index.findings.some(x=>x.rule==='private-identifier'));
    const message=path.join(temporary,'message.txt');fs.writeFileSync(message,nicknameTerm+'\n');
    const msg=child.spawnSync(process.execPath,[path.join(temporary,'tools','repository-privacy.cjs'),'--hook','commit-msg',message],{cwd:temporary,env,encoding:'utf8'});
    assert.equal(msg.status,1);assert(!msg.stderr.toLowerCase().includes(nicknameTerm));
    for(const content of registryResults(registry([{file:'rules/RULES.md',content:'# Demo\n'+projectTerm+'\n'}]))) {
      assert.equal(content.status,1);assert.match(content.stderr,/private-identifier/);assert(!content.stderr.toLowerCase().includes(projectTerm));
    }
    const branch=pushCheck(registry([]),'refs/heads/'+nicknameTerm,'refs/heads/'+nicknameTerm);
    assert.equal(branch.status,1);assert(!branch.stderr.toLowerCase().includes(nicknameTerm));
    for(const commit of registryResults(registry([],{message:nicknameTerm}))) {
      assert.equal(commit.status,1);assert(!commit.stderr.toLowerCase().includes(nicknameTerm));
    }
  });
  test('private identifiers added then deleted remain blocked in historical source blobs',()=>{
    git(['commit','--quiet','-m','Private label historical fixture']);
    fs.writeFileSync(file,'module.exports = 5;\n');git(['add','scripts/sample.js']);git(['commit','--quiet','-m','Remove private label fixture']);
    const history=guard.scanHistory(temporary,['HEAD']);
    assert(history.findings.some(x=>x.rule==='private-identifier'));
    const result=JSON.stringify(history.findings).toLowerCase();assert(!result.includes(projectTerm));assert(!result.includes(nicknameTerm));
    assert.equal(guard.scanHistory(temporary,['HEAD~1..HEAD']).findings.length,0,'a commit that removes published content stays publishable');
    // The leak lives only in a side branch and the merge result does not contain it.
    const head=String(git(['rev-parse','HEAD'])).trim(),leak=String(git(['rev-parse','HEAD~1'])).trim(),tree=String(git(['rev-parse','HEAD^{tree}'])).trim();
    const side=String(git(['commit-tree',leak+'^{tree}','-p',head,'-m','Side fixture'])).trim();
    const merge=String(git(['commit-tree',tree,'-p',head,'-p',side,'-m','Merge fixture'])).trim();
    assert(guard.scanHistory(temporary,[head+'..'+merge]).findings.some(x=>x.rule==='private-identifier'),'content dropped by a merge is still scanned');
  });
  test('private identifier policy rejects credentials and malformed configuration without exposing values',()=>{
    assert.throws(()=>guard.mergePrivateTerms(temporary,[secret]),/PRIVATE_IDENTIFIER_CREDENTIAL/);
    const filename=guard.privateTermsPath(temporary),saved=fs.readFileSync(filename);
    try {
      for(const malformed of ['not-json',pretty({version:2,terms:[projectTerm]}),pretty({version:1,terms:'wrong'}),
        pretty({version:1,terms:[projectTerm],skip:true}),pretty({version:1,terms:['x']}),pretty({version:1,terms:[projectTerm,projectTerm]})]) {
        fs.writeFileSync(filename,malformed);
        assert.throws(()=>guard.scanIndex(temporary),/PRIVATE_TERMS_CONFIG/);
        for(const result of registryResults(registry([]))) {assert.equal(result.status,2);assert(!result.stderr.toLowerCase().includes(projectTerm));}
      }
    }finally{fs.writeFileSync(filename,saved);}
  });
} finally {
  const resolved=path.resolve(temporary);if(!resolved.startsWith(base+path.sep))throw new Error('Unsafe test cleanup');
  fs.rmSync(resolved,{recursive:true,force:true});
}
console.log('Repository privacy tests: '+checks+' passed.');
