'use strict';

// Inspect metadata only. Migration happens in a disposable bare repository, never in
// the user's worktree. Adoption keeps the old commits reachable and never force-pushes.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const deadline = require('./operation-deadline');
const {withLfsProgress} = require('./git-progress');
const LIMIT = 100 * 1024 * 1024;
const MAX_METADATA = 32 * 1024 * 1024;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function failure(code, stderr) { return {ok:false, code, stderr}; }
function lfsPointerIds(data){
  // Batch headers delimit small blobs. Validate the complete body, so a README
  // that quotes a pointer header does not create a false LFS upload phase.
  const bytes=Buffer.isBuffer(data)?data:Buffer.from(data,'utf8'),bodies=[];
  for(let offset=0;offset<bytes.length;){
    const end=bytes.indexOf(10,offset);
    const header=end<0?null:/^(?:[a-f0-9]{40}|[a-f0-9]{64}) blob ([0-9]+)$/.exec(bytes.subarray(offset,end).toString('ascii'));
    const size=header?Number(header[1]):NaN,start=end+1,stop=start+size;
    if(!Number.isSafeInteger(size)||size<0||size>=1024||stop>=bytes.length||bytes[stop]!==10)throw Error('LFS_INSPECTION_FAILED');
    bodies.push(bytes.subarray(start,stop).toString('utf8'));offset=stop+1;
  }
  const extension='(?:ext-[0-9]-\\w[^ \\n]* sha256:[a-f0-9]{64}\\n|\\n)*';
  const pointer=new RegExp('^'+extension+'version (?:https://git-lfs\\.github\\.com/spec/v1|https://hawser\\.github\\.com/spec/v1|http://git-media\\.io/v/2)\\n'+extension+'oid sha256:([a-f0-9]{64})\\n'+extension+'size ([+-]?[0-9]+)\\n*$');
  return [...new Set(bodies.map(body=>pointer.exec(body.replace(/\r\n/g,'\n').trim())).filter(match=>match&&Number(match[2])>0).map(match=>match[1]))];
}
function containsLfsPointerBatch(data){return lfsPointerIds(data).length>0;}
function createLargeFiles({runGit, writeBarrier = (_repo, work) => work(), limit = LIMIT}) {
  const plans = new Map();
  const pointerPresence = new Map();
  const inventories = new Map();
  let cachedObjects = 0;
  let cachedPointers=0;
  function inventoryKey(repo, selected, snapshot) {
    return path.resolve(repo)+'\0'+selected.join('\n')+'\0'+digest(Buffer.from(snapshot.url+'\0'+snapshot.excluded.slice().sort().join('\n')));
  }
  function rememberInventory(key, large, small) {
    if (!key || large.length+small.length>32768) return;
    const previous=inventories.get(key);
    if(previous)cachedObjects-=previous.large.length+previous.small.length;
    inventories.delete(key);inventories.set(key,{large,small});cachedObjects+=large.length+small.length;
    while(inventories.size>32||cachedObjects>32768){
      const oldest=inventories.keys().next().value,item=inventories.get(oldest);
      cachedObjects-=item.large.length+item.small.length;inventories.delete(oldest);
    }
  }
  async function git(repo, args, opts = {}) {
    const r = await runGit(repo, args, {maxBuffer:MAX_METADATA, env:{GIT_OPTIONAL_LOCKS:'0'}, ...opts});
    if (!r.ok) {const e = new Error(r.stderr || 'Git LFS preparation failed'); e.result = r; throw e;}
    return opts.rawOutput?r.stdout:r.stdout.trim();
  }
  async function scan(repo, head, excluded, snapshot) {
    const selected=Array.isArray(head)?head:[head];
    const key=snapshot?inventoryKey(repo,selected,snapshot):null;
    if(key&&inventories.has(key))return inventories.get(key).large;
    const ids = await git(repo, ['rev-list','--objects','--no-object-names','--stdin'],
      {input:selected.join('\n') + '\n' + excluded.map(x => '^' + x).join('\n') + '\n'});
    if (!ids) {rememberInventory(key,[],[]);return [];}
    if (ids.length > 16 * 1024 * 1024 || ids.split('\n').some(x => !oidPattern.test(x))) throw new Error('Push metadata exceeds its safe inspection budget');
    const data = await git(repo, ['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'], {input:ids+'\n'});
    const objects=ids.split('\n'),rows=data.split('\n');
    if(rows.length!==objects.length||rows.some((row,i)=>!row.startsWith(objects[i]+' ')||!/^[a-f0-9]+ (?:blob|tree|commit|tag) \d+$/.test(row)))throw Error('LFS_INSPECTION_FAILED');
    const blobs=[],small=[];
    for (const line of rows) {
      const m=/^([a-f0-9]+) blob (\d+)$/.exec(line);
      if (m && Number(m[2]) >= limit) blobs.push({oid:m[1], bytes:Number(m[2])});
      if (m && Number(m[2]) < 1024) small.push(m[1]);
    }
    rememberInventory(key,blobs,small);
    return blobs;
  }
  function advertisedRefs(raw) {
    const advertised=raw.split('\n').filter(Boolean).map(x=>x.split(/\s+/));
    if (advertised.length > 4096 || advertised.some(x=>!oidPattern.test(x[0]) || !/^refs\/(heads|tags)\//.test(x[1]))) throw new Error('Remote reference inspection exceeds its safe budget');
    return advertised;
  }
  async function knownPublished(repo, advertised) {
    const candidates=[...new Set(advertised.map(x=>x[0]))];
    const present=candidates.length ? await git(repo,['cat-file','--batch-check=%(objectname) %(objecttype)'],{input:candidates.join('\n')+'\n',env:{GIT_NO_LAZY_FETCH:'1'}}) : '';
    const rows=present?present.split('\n'):[];
    if(rows.length!==candidates.length||rows.some((row,i)=>!row.startsWith(candidates[i]+' ')||!/(?: missing| commit| tag| blob| tree)$/.test(row)))throw Error('LFS_INSPECTION_FAILED');
    return rows.filter(x=>/ (?:commit|tag)$/.test(x)).map(x=>x.split(' ')[0]);
  }
  async function remoteSnapshot(repo, remoteName) {
    const remote = String(remoteName || 'origin');
    if (!remote || /^-|[\x00-\x20]/.test(remote)) throw new Error('Invalid push remote');
    const urls=(await git(repo,['remote','get-url','--push','--all',remote])).split('\n');
    if (urls.length !== 1) throw new Error('Large-file preparation requires one push destination');
    const advertised=advertisedRefs(await git(repo,['ls-remote','--heads','--tags','--',urls[0]],{interactive:true}));
    return {advertised,excluded:await knownPublished(repo,advertised),remote,url:urls[0]};
  }
  async function unchangedDestination(repo, fresh, advertised, branch) {
    const target=advertised.find(row=>row[1]==='refs/heads/'+branch)?.[0] || null;
    if(target!==fresh.target || await git(repo,['remote','get-url','--push','--all',fresh.remote])!==fresh.url)throw Error('LFS_PLAN_CHANGED');
  }
  async function checkPublishedDuringPreparation(repo, bare, fresh, next, advertised) {
    const protectedIds=new Set(fresh.excluded);
    const added=advertised.filter(row=>!protectedIds.has(row[0]));
    if(!added.length)return;
    const known=await knownPublished(repo,added);
    if(known.length!==new Set(added.map(row=>row[0])).size)throw Error('LFS_FETCH_FIRST');
    // A moving unrelated ref is safe only when none of its newly published
    // history contains an original commit replaced by the prepared migration.
    // Compare immutable OID sets in two bounded walks, never one process per file.
    const rewritten=await git(bare,['rev-list','--stdin'],{input:fresh.head+'\n^'+next+'\n',env:{GIT_NO_LAZY_FETCH:'1'}});
    const published=await git(repo,['rev-list','--stdin'],{input:known.join('\n')+'\n'+fresh.excluded.map(oid=>'^'+oid).join('\n')+'\n',env:{GIT_NO_LAZY_FETCH:'1'}});
    const ids=value=>{
      const rows=value.split('\n').filter(Boolean);
      if(value.length>16*1024*1024 || rows.some(oid=>!oidPattern.test(oid)))throw Error('LFS_TOO_MANY_REFS');
      return rows;
    };
    const replaced=new Set(ids(rewritten));
    if(ids(published).some(oid=>replaced.has(oid)))throw Error('LFS_PUBLISHED_HISTORY_CHANGED');
  }
  async function refs(repo, opts) {
    for (const name of [opts.branch, opts.remoteBranch]) await git(repo, ['check-ref-format','refs/heads/'+name]);
    const head=await git(repo,['rev-parse','--verify','refs/heads/'+opts.branch]);
    const snapshot=await remoteSnapshot(repo,opts.remote);
    const target=snapshot.advertised.find(x=>x[1]==='refs/heads/'+opts.remoteBranch)?.[0] || null;
    return {...snapshot,head,target};
  }
  async function inspect(repo, opts, owner) {
    try {
      const r = await refs(repo,opts);
      const tags=opts.tags ? (await git(repo,['for-each-ref','--format=%(objectname)','refs/tags'])).split('\n').filter(Boolean) : [];
      if(tags.length>4096 || tags.some(x=>!oidPattern.test(x)))throw new Error('LFS_TOO_MANY_REFS');
      const large = await scan(repo,[r.head,...tags],r.excluded,r);
      if (!large.length) return {ok:true, count:0};
      for (const [token,plan] of plans) if (plan.expires < Date.now()) plans.delete(token);
      if (plans.size >= 32) throw new Error('Too many pending large-file confirmations');
      const token=crypto.randomUUID();
      plans.set(token,{...r,repo,opts:{...opts},owner,expires:Date.now()+10*60*1000});
      return {ok:true,count:large.length,largestBytes:Math.max(...large.map(x=>x.bytes)),totalBytes:large.reduce((n,x)=>n+x.bytes,0),token};
    } catch (e) {return e.result || failure('LFS_INSPECTION_FAILED',e.message);}
  }
  async function noCustomEndpoint(repo, remote) {
    // A tracked .lfsconfig must not silently redirect asset uploads to another host.
    const config=await runGit(repo,['config','--get-regexp','^(lfs\.(url|pushurl|storage|customtransfer\..*|extension\..*)|remote\..*\.lfs(push)?url)$'],{env:{GIT_OPTIONAL_LOCKS:'0'}});
    const file=await git(repo,['ls-files','--','.lfsconfig']);
    if ((config.ok && config.stdout.trim()) || file || fs.existsSync(path.join(repo,'.lfsconfig'))) throw new Error('LFS_CUSTOM_ENDPOINT');
    const env=await git(repo,['lfs','env']);
    const remoteURL=await git(repo,['remote','get-url','--push',remote]);
    const host=s=>{try{return new URL(s).hostname.toLowerCase();}catch{const m=/^(?:[^@\s]+@)?([^:\s/]+):/.exec(s);return m?.[1].toLowerCase();}};
    const remoteHost=host(remoteURL);
    for (const line of env.split('\n').filter(x=>/^Endpoint(?: \([^)]*\))?=/.test(x))) {
      const endpoint=line.replace(/^Endpoint(?: \([^)]*\))?=/,'').replace(/ \(auth=.*$/,'');
      if (remoteHost && host(endpoint) !== remoteHost) throw new Error('LFS_CUSTOM_ENDPOINT');
    }
  }
  async function upload(repo, opts) {
    try {
      // Explicit upload also works with repositories that use a custom pre-push hook;
      // that hook is preserved and will still execute during the ordinary Git push.
      // Include every outgoing ancestor, including pointers deleted from the tip.
      // Only the selected server's advertised objects can be excluded, not stale
      // tracking refs, another remote or private migration/recovery branches.
      const ref=opts.branch ? 'refs/heads/'+opts.branch : 'HEAD';
      const tagRefs=opts.tags ? (await git(repo,['for-each-ref','--format=%(refname)','refs/tags'])).split('\n').filter(Boolean) : [];
      if(tagRefs.length>256)throw new Error('LFS_TOO_MANY_REFS');
      const refs=[ref,...tagRefs];
      const heads=await git(repo,['rev-parse','--verify',ref]);
      const tags=tagRefs.length ? await git(repo,['for-each-ref','--format=%(objectname)','refs/tags']) : '';
      const immutable=[heads,...tags.split('\n').filter(Boolean)];
      if(immutable.length>257||immutable.some(x=>!oidPattern.test(x)))throw Error('LFS_TOO_MANY_REFS');
      const snapshot=await remoteSnapshot(repo,opts.remote);
      const proof={source:heads,url:snapshot.url,tags:opts.tags?tags.split('\n').filter(Boolean).map((oid,i)=>oid+' '+tagRefs[i]).join('\n'):null};
      const key=inventoryKey(repo,immutable,snapshot);
      let pointers=pointerPresence.get(key);
      if(pointers===undefined){
        // The UI just inspected all outgoing object sizes. Reuse that bounded
        // inventory only after revalidating the same immutable refs and server.
        const inventory=inventories.get(key);
        let blobs=inventory?.small;
        if(!inventory){
          const ids=await git(repo,['rev-list','--objects','--no-object-names','--filter=blob:limit=1024','--stdin'],
            {input:immutable.join('\n')+'\n'+snapshot.excluded.map(x=>'^'+x).join('\n')+'\n'});
          if(ids.split('\n').filter(Boolean).some(x=>!oidPattern.test(x)))throw Error('LFS_POINTER_SCAN_BUDGET');
          if(ids.length>16*1024*1024){
            // Unusually large cold histories keep the existing LFS safety path,
            // rather than preventing an otherwise valid ordinary Push.
            pointers=[];
            for(const selected of refs)if(await git(repo,['lfs','ls-files','--deleted',selected])){pointers=null;break;}
          }else{
            const sizes=ids ? await git(repo,['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],{input:ids+'\n'}) : '';
            const objects=ids?ids.split('\n'):[],rows=sizes?sizes.split('\n'):[];
            if(rows.length!==objects.length||rows.some((x,i)=>!x.startsWith(objects[i]+' ')||!/^[a-f0-9]+ (?:blob|tree|commit|tag) \d+$/.test(x)))throw Error('LFS_INSPECTION_FAILED');
            blobs=sizes.split('\n').map(x=>/^([a-f0-9]+) blob (\d+)$/.exec(x)).filter(x=>x&&Number(x[2])<1024).map(x=>x[1]);
          }
        }
        if(blobs){
          const wanted=new Set();
          // Bounded batches: never read large asset contents or build a huge dump.
          for(let i=0;i<blobs.length;i+=512){
            const data=await git(repo,['cat-file','--batch'],{input:blobs.slice(i,i+512).join('\n')+'\n',rawOutput:true,maxBuffer:1024*1024});
            // Noncanonical whitespace/extensions and legacy v1 aliases are covered.
            for(const oid of lfsPointerIds(data))wanted.add(oid);
          }
          pointers=[...wanted];
        }
        if((pointers?.length||0)<=32768){
          pointerPresence.set(key,pointers);cachedPointers+=pointers?.length||0;
          while(pointerPresence.size>128||cachedPointers>32768){const oldest=pointerPresence.keys().next().value;cachedPointers-=pointerPresence.get(oldest)?.length||0;pointerPresence.delete(oldest);}
        }
      }
      if (pointers?.length===0) return {ok:true,lfsSkipped:true,pushProof:{...proof,lfsObjectsVerified:true}};
      await noCustomEndpoint(repo,opts.remote || 'origin');
      if(await git(repo,['remote','get-url','--push','--all',snapshot.remote])!==snapshot.url)throw Error('LFS_PLAN_CHANGED');
      const common=path.resolve(repo,await git(repo,['rev-parse','--git-common-dir']));
      // Send only the immutable payload IDs already inspected. Native LFS still
      // checks server availability and reports real bytes, without a second walk
      // of every historical commit. Exceptional budget fallback keeps --all.
      const result=await withLfsProgress(common,'lfsUpload',env => runGit(repo,['-c','lfs.allowincompletepush=false','lfs','push',pointers?'--object-id':'--all','--stdin',snapshot.remote],
        {input:(pointers||refs).join('\n')+'\n',env,interactive:true,timeoutMs:deadline.MAX_OPERATION_MS}));
      return result.ok?{...result,pushProof:{...proof,lfsObjectsVerified:Array.isArray(pointers)}}:result;
    } catch(e) {return e.result || failure(e.message==='LFS_CUSTOM_ENDPOINT'?'LFS_CUSTOM_ENDPOINT':'LFS_UPLOAD_FAILED',e.message);}
  }
  async function prepare(repo, token, owner) {
    const plan=plans.get(token); plans.delete(token);
    if (!plan || plan.owner !== owner || plan.repo !== repo || plan.expires < Date.now()) return failure('LFS_PLAN_EXPIRED','LFS_PLAN_EXPIRED');
    let temporary=null, adopted=false;
    try {
      const opts=plan.opts;
      if (opts.force || opts.tags) throw new Error('LFS_NO_FORCE_OR_TAGS');
      if (await git(repo,['symbolic-ref','--short','HEAD']) !== opts.branch) throw new Error('LFS_CURRENT_BRANCH_REQUIRED');
      const sparse=await runGit(repo,['config','--bool','core.sparseCheckout']);
      if(sparse.ok && sparse.stdout.trim()==='true')throw new Error('LFS_UNSAFE_GIT_PATH');
      if ((await git(repo,['rev-parse','--is-shallow-repository'])) !== 'false') throw new Error('LFS_SHALLOW');
      const fresh=await refs(repo,opts);
      if (fresh.head !== plan.head || fresh.target !== plan.target || fresh.url !== plan.url) throw new Error('LFS_PLAN_CHANGED');
      if (fresh.target && (!fresh.excluded.includes(fresh.target) || !(await runGit(repo,['merge-base','--is-ancestor',fresh.target,fresh.head])).ok)) throw new Error('LFS_FETCH_FIRST');
      // Refuse unknown published history: importing it would risk rewriting a commit
      // someone else already has. A normal Fetch supplies the missing objects.
      const remoteKnown=advertisedRefs(await git(repo,['ls-remote','--heads','--tags','--',fresh.url],{interactive:true}));
      await unchangedDestination(repo,fresh,remoteKnown,opts.remoteBranch);
      const published=await knownPublished(repo,remoteKnown);
      if(published.length!==new Set(remoteKnown.map(row=>row[0])).size)throw Error('LFS_FETCH_FIRST');
      // Keep old exclusions after ref deletions, and protect newly advertised known
      // history too. Coordination snapshots can advance between the two reads.
      fresh.excluded=[...new Set([...plan.excluded,...fresh.excluded,...published])];
      await noCustomEndpoint(repo,fresh.remote);
      await git(repo,['lfs','version']);
      if (await git(repo,['status','--porcelain=v1','-z','--untracked-files=no'])) throw new Error('LFS_CLEAN_REQUIRED');
      const common=path.resolve(repo,await git(repo,['rev-parse','--git-common-dir']));
      const index=path.resolve(repo,await git(repo,['rev-parse','--git-path','index']));
      if ((await fsp.lstat(common)).isSymbolicLink() || (await fsp.lstat(index)).isSymbolicLink()) throw new Error('LFS_UNSAFE_GIT_PATH');
      if ((await fsp.stat(index)).size > 64*1024*1024) throw new Error('LFS_INDEX_TOO_LARGE');
      let originalIndex=await fsp.readFile(index);
      const staged=()=>git(repo,['ls-files','--stage','-z'],{env:{GIT_OPTIONAL_LOCKS:'0'}});
      const originalStage=await staged();
      temporary=await fsp.mkdtemp(path.join(common,'gitconnector-lfs-'));
      const bare=path.join(temporary,'prepared.git');
      await git(repo,['clone','--bare','--shared','--single-branch','--branch',opts.branch,'--',repo,bare],{timeoutMs:300000});
      await git(bare,['config','--local','lfs.storage',path.join(common,'lfs')]);
      await git(bare,['lfs','install','--local','--skip-repo']);
      // Exclusions arrive via refs, not a shell or an unbounded command line.
      const exclude=fresh.excluded.map((_,i)=>`--exclude-ref=refs/gitconnector/published/${i}`);
      if (exclude.join(' ').length > 20000) throw new Error('LFS_TOO_MANY_REFS');
      if (fresh.excluded.length) await git(bare,['update-ref','--stdin'],{input:fresh.excluded.map((oid,i)=>`create refs/gitconnector/published/${i} ${oid}`).join('\n')+'\n'});
      await withLfsProgress(temporary,'lfsPrepareFile',env => git(bare,['lfs','migrate','import',`--above=${limit-1}B`,`--include-ref=refs/heads/${opts.branch}`,...exclude,'--skip-fetch','--yes'],{env,timeoutMs:deadline.MAX_OPERATION_MS}));
      const next=await git(bare,['rev-parse','HEAD']);
      if (next===fresh.head || (await scan(bare,next,fresh.excluded)).length) throw new Error('LFS_VERIFICATION_FAILED');
      if (fresh.target && !(await runGit(bare,['merge-base','--is-ancestor',fresh.target,next])).ok) throw new Error('LFS_PUBLISHED_HISTORY_CHANGED');
      const changed=(await git(bare,['diff','--name-only','-z',fresh.head,next])).split('\0').filter(Boolean);
      const attributes=[];
      for (const file of changed.filter(x=>/(^|\/)\.gitattributes$/.test(x))) {
        if (file.split('/').some(x=>!x || x==='..' || x==='.' || /[:\\\x00-\x1f]/.test(x))) throw new Error('LFS_UNSAFE_ATTRIBUTES');
        let parent=repo;
        for(const part of file.split('/').slice(0,-1)) {parent=path.join(parent,part); const st=await fsp.lstat(parent); if(!st.isDirectory()||st.isSymbolicLink())throw new Error('LFS_UNSAFE_ATTRIBUTES');}
        const full=path.join(repo,...file.split('/'));
        let old=null;
        try {const st=await fsp.lstat(full); if(!st.isFile()||st.isSymbolicLink()||st.size>1024*1024)throw new Error('LFS_UNSAFE_ATTRIBUTES'); old=await fsp.readFile(full);} catch(e){if(e.code!=='ENOENT')throw e;}
        if (old!==null && !(await git(repo,['ls-files','--',file]))) throw new Error('LFS_UNTRACKED_ATTRIBUTES');
        const text=await runGit(bare,['show',next+':'+file],{maxBuffer:1024*1024});
        if(!text.ok)throw new Error('LFS_VERIFICATION_FAILED');
        attributes.push({file,full,old,next:Buffer.from(text.stdout)});
      }
      // A fetch between rewritten histories repacks every unchanged unpublished blob.
      // Only missing commits, trees, attributes and pointers need importing.
      // Native index-pack validates and installs the resulting metadata pack
      // atomically; no handwritten object-store copying or large binary buffers.
      // Negative revision walks may retain common blobs when rewritten commits share
      // trees. Check actual object availability, not inferred commit reachability.
      const ids=await git(bare,['rev-list','--objects','--no-object-names',next]);
      const objects=ids.split('\n').filter(Boolean);
      if(ids.length>16*1024*1024 || objects.some(x=>!oidPattern.test(x)))throw new Error('LFS_VERIFICATION_FAILED');
      const present=(await git(repo,['cat-file','--batch-check=%(objectname) %(objecttype)'],
        {input:ids+'\n',env:{GIT_NO_LAZY_FETCH:'1'}})).split('\n');
      if(present.length!==objects.length || present.some((line,i)=>!line.startsWith(objects[i]+' ')||!/(?: missing| commit| tree| blob| tag)$/.test(line)))throw new Error('LFS_VERIFICATION_FAILED');
      const missing=objects.filter((_,i)=>present[i].endsWith(' missing'));
      let packBytes=0;
      if(missing.length) {
        const packPrefix=path.join(temporary,'new-objects');
        const packHash=await git(bare,['pack-objects','--delta-base-offset','--no-reuse-delta','--progress',packPrefix],
          {input:missing.join('\n')+'\n',progressPhase:'lfsImport',timeoutMs:300000});
        if(!oidPattern.test(packHash))throw new Error('LFS_VERIFICATION_FAILED');
        const packFile=packPrefix+'-'+packHash+'.pack';
        packBytes=(await fsp.stat(packFile)).size;
        await git(repo,['index-pack','--stdin','--strict'],{inputFile:packFile,timeoutMs:300000});
      }
      const newIndex=path.join(temporary,'next-index');
      await git(repo,['read-tree',next],{env:{GIT_INDEX_FILE:newIndex,GIT_OPTIONAL_LOCKS:'0'}});
      const data=await fsp.readFile(newIndex);
      const lastRemote=advertisedRefs(await git(repo,['ls-remote','--heads','--tags','--',fresh.url],{interactive:true}));
      await unchangedDestination(repo,fresh,lastRemote,opts.remoteBranch);
      await checkPublishedDuringPreparation(repo,bare,fresh,next,lastRemote);
      // Any `git status` meanwhile - this app's own refresh, an IDE, a terminal - may rewrite
      // the index only to refresh file timestamps. The same staged entries mean there is
      // nothing to lose, so adopt those bytes instead of abandoning minutes of preparation.
      // Checked after status, which can itself refresh the index.
      if (await git(repo,['rev-parse','HEAD'])!==fresh.head ||
          await git(repo,['status','--porcelain=v1','-z','--untracked-files=no'])) throw new Error('LFS_PLAN_CHANGED');
      const indexNow=await fsp.readFile(index);
      if(digest(indexNow)!==digest(originalIndex)){
        if(await staged()!==originalStage)throw new Error('LFS_PLAN_CHANGED');
        originalIndex=indexNow;
      }
      for(const a of attributes) {
        let now=null; try{now=await fsp.readFile(a.full);}catch(e){if(e.code!=='ENOENT')throw e;}
        if ((now===null)!==(a.old===null) || (now && digest(now)!==digest(a.old))) throw new Error('LFS_PLAN_CHANGED');
      }
      // Recovery evidence is private Git metadata, never a tracked file. The old
      // commits and original index remain reachable even after an app/OS crash.
      const backup='refs/gitconnector/lfs-backups/'+crypto.randomUUID();
      const recovery=path.join(temporary,'recovery.json');
      await fsp.writeFile(path.join(temporary,'original-index'),originalIndex,{flag:'wx'});
      for(let i=0;i<attributes.length;i++) if(attributes[i].old) await fsp.writeFile(path.join(temporary,'attributes-'+i),attributes[i].old,{flag:'wx'});
      await fsp.writeFile(recovery,JSON.stringify({branch:opts.branch,old:fresh.head,next,index,backup,attributes:attributes.map((a,i)=>({file:a.file,existed:a.old!==null,backup:'attributes-'+i})),state:'prepared'}),{flag:'wx'});
      await git(repo,['update-ref',backup,fresh.head,'0'.repeat(fresh.head.length)]);
      deadline.check();
      // Acquire the real Git index lock. Native Git/other clients cannot Stage in
      // the middle of adoption. Critical operations below do not run subprocesses.
      await writeBarrier(repo, async () => {
        const lock=index+'.lock';
        const h=await fsp.open(lock,'wx');
        let switched=false, written=[];
        async function replaceAttribute(a, value) {
          if(value===null){await fsp.unlink(a.full);return;}
          if(a.old===null && value===a.next){await fsp.writeFile(a.full,value,{flag:'wx'});return;}
          const temp=a.full+'.gitconnector-'+crypto.randomUUID();
          try {const file=await fsp.open(temp,'wx');try{await file.writeFile(value);await file.sync();}finally{await file.close();}await fsp.rename(temp,a.full);}
          finally{await fsp.unlink(temp).catch(()=>{});}
        }
        try {
          // The lock is ours now, so nothing can rewrite the index after this comparison.
          if(digest(await fsp.readFile(index))!==digest(originalIndex) && await staged()!==originalStage)throw new Error('LFS_PLAN_CHANGED');
          await h.writeFile(data); await h.sync();
          // Preserve existing hooks; never install/replace a user's pre-push script.
          await git(repo,['lfs','install','--local','--skip-repo']);
          deadline.check();
          await deadline.settleLocalChange(async()=>{
            await git(repo,['update-ref','refs/heads/'+opts.branch,next,fresh.head]); switched=true;
            for(const a of attributes){
              let now=null;try{now=await fsp.readFile(a.full);}catch(e){if(e.code!=='ENOENT')throw e;}
              if((now===null)!==(a.old===null)||(now && digest(now)!==digest(a.old)))throw new Error('LFS_PLAN_CHANGED');
              await replaceAttribute(a,a.next); written.push(a);
            }
            await h.close(); await fsp.rename(lock,index); adopted=true;
          });
        } catch(e) {
          // Never reset/checkout asset files. Roll back only our CAS branch and the
          // attribute files we wrote, leaving unrelated external work untouched.
          await deadline.settleLocalChange(async()=>{
            // A subprocess may have written its ref just before timing out. Re-read
            // rather than assuming a reported failure means no write occurred.
            const current=await git(repo,['rev-parse','refs/heads/'+opts.branch]);
            if(!switched && current===next)switched=true;
            for(const a of written.reverse()) {
              if(digest(await fsp.readFile(a.full))!==digest(a.next))throw new Error('LFS_RECOVERY_REQUIRED');
              await replaceAttribute(a,a.old);
            }
            if(switched) {
              const rollback=await runGit(repo,['update-ref','refs/heads/'+opts.branch,fresh.head,next]);
              if(!rollback.ok)throw new Error('LFS_RECOVERY_REQUIRED');
            }
          });
          throw e;
        } finally {await h.close().catch(()=>{}); if(!adopted)await fsp.unlink(lock).catch(()=>{});}
      });
      await fsp.writeFile(recovery,JSON.stringify({branch:opts.branch,old:fresh.head,next,index,backup,state:'completed'}));
      return {ok:true,prepared:true,backupRef:backup,importedBytes:packBytes};
    } catch(e) {return e.result || failure(e.code==='EEXIST'?'LFS_INDEX_BUSY':e.message,e.message);}
    finally {
      // Keep the recovery record/index after adoption or uncertain failure. It is
      // small; the bare clone shares original objects and only contains new ones.
      if(temporary && !fs.existsSync(path.join(temporary,'recovery.json')))await fsp.rm(temporary,{recursive:true,force:true}).catch(()=>{});
    }
  }
  return {inspect,prepare,upload,scan};
}
module.exports={createLargeFiles,LIMIT,containsLfsPointerBatch,lfsPointerIds};
