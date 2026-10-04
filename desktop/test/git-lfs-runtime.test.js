'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),crypto=require('crypto'),assert=require('assert/strict');
const {activateBundledLfs}=require('../src/main/git-lfs-runtime');
const pin=require('../src/main/git-lfs-release.json');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'lfs-runtime-test-'));
const root=path.join(temp,'git-lfs');fs.mkdirSync(root);
const exe=path.join(root,'git-lfs.exe'), bytes=Buffer.from('Synthetic executable fixture');
fs.writeFileSync(exe,bytes);fs.writeFileSync(path.join(root,'LICENSE.txt'),'Fixture licence');
const expected={architecture:'x64',version:pin.version,executable:{bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')}};
const opts={packaged:true,platform:'win32',architecture:'x64',resourcesPath:temp,expected};
let checks=0; const check=fn=>{fn();checks++;};
try {
 check(()=>{const env={Path:'original'};assert(activateBundledLfs({...opts,env}).bundled);assert.equal(env.Path,root+path.delimiter+'original');});
 check(()=>{const env={PATH:'original'};assert.deepEqual(activateBundledLfs({...opts,packaged:false,env}),{bundled:false});assert.equal(env.PATH,'original');});
 check(()=>assert.throws(()=>activateBundledLfs({...opts,architecture:'arm64'}),/architecture/));
 check(()=>assert.throws(()=>activateBundledLfs({...opts,resourcesPath:''}),/resources/));
 check(()=>{fs.appendFileSync(exe,'modified');assert.throws(()=>activateBundledLfs(opts),/missing or damaged/);fs.writeFileSync(exe,bytes);});
 check(()=>{fs.writeFileSync(exe,Buffer.alloc(bytes.length));assert.throws(()=>activateBundledLfs(opts),/missing or damaged/);fs.writeFileSync(exe,bytes);});
 check(()=>{fs.unlinkSync(path.join(root,'LICENSE.txt'));assert.throws(()=>activateBundledLfs(opts),/missing or damaged/);});
 check(()=>{assert.equal(pin.bytes,5862396);assert.equal(pin.executable.bytes,13708064);assert.match(pin.sha256,/^[a-f0-9]{64}$/);assert.equal(pin.url,`https://github.com/git-lfs/git-lfs/releases/download/v${pin.version}/${pin.archive}`);});
 console.log(`ALL PASS: Git LFS runtime integrity (${checks} checks)`);
}finally{fs.rmSync(temp,{recursive:true,force:true});}
