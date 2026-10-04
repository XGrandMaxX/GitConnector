'use strict';
const fs=require('fs'), path=require('path'), crypto=require('crypto');
const release=require('./git-lfs-release.json');
function activateBundledLfs({packaged=false, platform=process.platform, architecture=process.arch,
  resourcesPath=process.resourcesPath, env=process.env, expected=release}={}) {
  if(!packaged || platform!=='win32')return {bundled:false};
  if(architecture!==expected.architecture)throw new Error('Unsupported bundled Git LFS architecture.');
  if(!resourcesPath || !path.isAbsolute(resourcesPath))throw new Error('Bundled Git LFS resources are unavailable.');
  const root=path.join(resourcesPath,'git-lfs'), exe=path.join(root,'git-lfs.exe');
  try {
    const stat=fs.lstatSync(exe);
    if(fs.lstatSync(root).isSymbolicLink() || stat.isSymbolicLink() || !stat.isFile() || stat.size!==expected.executable.bytes ||
      fs.realpathSync(exe)!==path.join(fs.realpathSync(root),'git-lfs.exe') ||
      crypto.createHash('sha256').update(fs.readFileSync(exe)).digest('hex')!==expected.executable.sha256 ||
      !fs.statSync(path.join(root,'LICENSE.txt')).isFile())throw new Error('invalid runtime');
  } catch {throw new Error('Bundled Git LFS is missing or damaged. Reinstall GitConnector to restore it.');}
  const key=Object.keys(env).find(k=>/^path$/i.test(k)) || 'PATH';
  env[key]=root+path.delimiter+(env[key]||'');
  return {bundled:true,version:expected.version};
}
module.exports={activateBundledLfs};
