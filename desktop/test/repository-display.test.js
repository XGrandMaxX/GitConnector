'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),assert=require('assert/strict');
const {describe}=require('../src/main/repo-display'),{RepoManager}=require('../src/main/repo-manager');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'repository-display-'));
const repo=path.join(root,'repo');fs.mkdirSync(path.join(repo,'.git'),{recursive:true});
fs.writeFileSync(path.join(repo,'.git','HEAD'),'ref: refs/heads/main\n');
fs.writeFileSync(path.join(repo,'.git','config'),'[remote "origin"]\nurl = https://gitlab.example.com/team/demo.git\n');
let checks=0;const check=ok=>{assert(ok);checks++;};
(async()=>{
 const initial=await describe(repo);check(initial.exists&&initial.host==='gitlab');
 check(!(await describe(path.join(root,'missing'))).exists);
 const common=path.join(root,'shared'),dir=path.join(common,'worktrees','demo'),linked=path.join(root,'linked');
 fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(linked);
 fs.writeFileSync(path.join(linked,'.git'),'gitdir: ../shared/worktrees/demo\n');
 fs.writeFileSync(path.join(dir,'HEAD'),'ref: refs/heads/main\n');fs.writeFileSync(path.join(dir,'commondir'),'../..\n');
 fs.writeFileSync(path.join(common,'config'),'[remote "origin"]\nurl = https://github.example.com/team/demo.git\n');
 const worktree=await describe(linked);check(worktree.exists&&worktree.host==='github');
 const manager=new RepoManager(root);manager.repos=[{path:path.join(root,'slow-disk')},{path:repo}];
 const stat=fs.statSync,read=fs.readFileSync;
 try{fs.statSync=fs.readFileSync=()=>{throw Error('Synchronous disk read');};const tabs=manager.listSaved();check(tabs.length===2&&tabs[1].exists===undefined);}
 finally{fs.statSync=stat;fs.readFileSync=read;}
 const [a,b]=await Promise.all([manager.describe(repo),manager.describe(repo)]);check(a===b&&a.exists);
 check(manager.listSaved()[1].host==='gitlab');check(manager.displayJobs.size===0);
 fs.writeFileSync(path.join(repo,'.git','config'),'x'.repeat(131073));check((await describe(repo)).host===null);
 console.log('REPOSITORY DISPLAY: '+checks+' checks passed');
})().catch(error=>{console.error(error.message);process.exitCode=1;}).finally(()=>{
 if(path.dirname(root)!==path.resolve(os.tmpdir())||!path.basename(root).startsWith('repository-display-'))throw Error('Fixture boundary');
 fs.rmSync(root,{recursive:true});
});
