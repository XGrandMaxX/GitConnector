'use strict';
const fs=require('fs'), fsp=fs.promises, path=require('path'), crypto=require('crypto');
const {execFileSync}=require('child_process');
const pin=require('../src/main/git-lfs-release.json');
const {inventory}=require('./git-runtime');
const cache=path.resolve(__dirname,'../../.cache'), target=path.join(__dirname,'git-lfs-runtime');
const hash=async f=>{const h=crypto.createHash('sha256');for await(const b of fs.createReadStream(f))h.update(b);return h.digest('hex');};
async function build() {
  if(process.platform!=='win32' || pin.url!==`https://github.com/git-lfs/git-lfs/releases/download/v${pin.version}/${pin.archive}` ||
    !/^git-lfs-windows-amd64-v[0-9.]+\.zip$/.test(pin.archive))throw new Error('Invalid official Git LFS pin');
  await fsp.mkdir(cache,{recursive:true});
  const archive=path.join(cache,pin.archive);
  if(!fs.existsSync(archive)) {
    const temp=archive+'.download-'+crypto.randomUUID();
    try {
      const r=await fetch(pin.url,{signal:AbortSignal.timeout(120000)}); if(!r.ok || !r.body)throw new Error('Git LFS download failed');
      const h=await fsp.open(temp,'wx');let bytes=0;
      try {for await(const b of r.body){bytes+=b.length;if(bytes>pin.bytes)throw new Error('Git LFS archive exceeds its pin');await h.writeFile(b);}}finally{await h.close();}
      if(bytes!==pin.bytes || await hash(temp)!==pin.sha256)throw new Error('Git LFS archive checksum mismatch');
      await fsp.rename(temp,archive);
    }finally{await fsp.rm(temp,{force:true});}
  }
  const s=await fsp.lstat(archive);
  if(!s.isFile()||s.isSymbolicLink()||s.size!==pin.bytes||await hash(archive)!==pin.sha256)throw new Error('Git LFS archive checksum mismatch');
  const temp=await fsp.mkdtemp(path.join(cache,'git-lfs-build-'));
  try {
    const extracted=path.join(temp,'extracted'), q=s=>"'"+s.replace(/'/g,"''")+"'";
    execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',`Expand-Archive -LiteralPath ${q(archive)} -DestinationPath ${q(extracted)} -ErrorAction Stop`],{windowsHide:true,timeout:120000,stdio:'pipe'});
    await inventory(extracted); // no symlinks, bounded file count and total bytes
    const source=path.join(extracted,'git-lfs-'+pin.version), exe=path.join(source,'git-lfs.exe');
    if((await fsp.stat(exe)).size!==pin.executable.bytes||await hash(exe)!==pin.executable.sha256)throw new Error('Git LFS executable checksum mismatch');
    const version=execFileSync(exe,['version'],{windowsHide:true,timeout:10000,encoding:'utf8',stdio:'pipe'}).trim();
    if(!version.startsWith('git-lfs/'+pin.version+' ('))throw new Error('Git LFS version mismatch');
    const licences=path.join(__dirname,'licenses','git-lfs-3.8.0.txt');
    if(await hash(licences)!==pin.licensesSha256)throw new Error('Git LFS licence inventory checksum mismatch');
    await fsp.copyFile(licences,path.join(source,'LICENSE.txt'));
    const files=await inventory(source), marker='gitconnector-vendor.json';
    if(fs.existsSync(target)) {
      if((await fsp.lstat(target)).isSymbolicLink() || await fsp.realpath(target)!==path.resolve(target))throw new Error('Unsafe Git LFS build target');
      const previous=JSON.parse(await fsp.readFile(path.join(target,marker),'utf8'));
      if(previous.kind!=='gitconnector-official-lfs'||JSON.stringify((await inventory(target)).filter(f=>f.path!==marker))!==JSON.stringify(previous.files))throw new Error('Modified Git LFS vendor target');
      await fsp.rm(target,{recursive:true,force:true});
    }
    await fsp.writeFile(path.join(source,marker),JSON.stringify({kind:'gitconnector-official-lfs',version:pin.version,archiveSha256:pin.sha256,files},null,2));
    await fsp.rename(source,target);
    console.log(`Bundled Git LFS ${pin.version}: archive and executable verified; licences preserved.`);
  }finally {
    if(path.dirname(path.resolve(temp))!==cache||!path.basename(temp).startsWith('git-lfs-build-'))throw new Error('Unsafe Git LFS build cleanup');
    await fsp.rm(temp,{recursive:true,force:true});
  }
}
module.exports={build};
if(require.main===module)build().catch(()=>{console.error('Git LFS preparation failed; no installer may be published.');process.exitCode=1;});
