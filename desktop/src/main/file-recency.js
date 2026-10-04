'use strict';

// Metadata only: no file contents, Git commands, or writes. Reads are optional and
// bounded; one directory promise per batch avoids walking each parent thousands of times.
const fs=require('fs').promises,path=require('path');
const {normalizeRepoRelative,isInside}=require('./ipc-security');
const repos=new Map(),MAX_BATCH=512,MAX_FILES=20000;
const key=repo=>process.platform==='win32'?path.resolve(repo).toLowerCase():path.resolve(repo);
function cacheFor(repo) {
  const id=key(repo);let cache=repos.get(id);
  if(!cache){cache=new Map();repos.set(id,cache);}
  else {repos.delete(id);repos.set(id,cache);}
  while(repos.size>4)repos.delete(repos.keys().next().value);
  return cache;
}
function invalidate(repo,paths) {
  const cache=repos.get(key(repo));if(!cache)return;
  cache.epoch=(cache.epoch||0)+1;
  if(!Array.isArray(paths)){cache.clear();return;}
  for(const p of paths)cache.delete(String(p).replace(/\\/g,'/'));
}
async function read(repo,paths) {
  if(!Array.isArray(paths)||paths.length>MAX_BATCH)throw Error('File-time batch exceeds the metadata budget');
  const names=[...new Set(paths.map(normalizeRepoRelative))];
  const root=await fs.realpath(repo),dirs=new Map([['',Promise.resolve(root)]]),cache=cacheFor(repo);
  function directory(rel) {
    if(dirs.has(rel))return dirs.get(rel);
    const promise=(async()=>{
      const parent=path.posix.dirname(rel),base=await directory(parent==='.'?'':parent);
      const target=path.join(base,path.posix.basename(rel));
      const st=await fs.lstat(target);
      if(st.isSymbolicLink()||!st.isDirectory())throw Error('Unsupported directory');
      const canonical=await fs.realpath(target);
      if(!isInside(root,canonical,{allowRoot:false}))throw Error('Outside repository');
      return canonical;
    })();
    dirs.set(rel,promise);return promise;
  }
  const files=new Array(names.length);let next=0;
  async function worker() {
    while(next<names.length) {
      const i=next++,rel=names[i],hit=cache.get(rel);
      if(hit&&Date.now()-hit.checked<30000){files[i]={path:rel,...hit.value};continue;}
      const epoch=cache.epoch||0;let value={modifiedMs:0,createdMs:0};
      try {
        const parent=path.posix.dirname(rel),base=await directory(parent==='.'?'':parent);
        const target=path.join(base,path.posix.basename(rel)),st=await fs.lstat(target);
        if(st.isFile()&&!st.isSymbolicLink()) {
          const canonical=await fs.realpath(target);
          if(isInside(root,canonical,{allowRoot:false}))value={modifiedMs:Math.max(0,st.mtimeMs),createdMs:Math.max(0,st.birthtimeMs)};
        }
      } catch { /* Missing/deleted/inaccessible files have an unknown time, never a fake one. */ }
      if((cache.epoch||0)===epoch){cache.delete(rel);cache.set(rel,{checked:Date.now(),value});}
      while(cache.size>MAX_FILES)cache.delete(cache.keys().next().value);
      files[i]={path:rel,...value};
    }
  }
  await Promise.all(Array.from({length:Math.min(8,names.length)},worker));
  return {files};
}
module.exports={read,invalidate,MAX_BATCH};
