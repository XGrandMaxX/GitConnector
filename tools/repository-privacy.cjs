'use strict';

// Source-repository guard, NOT a hook installed in users' game repositories.
// Findings contain only rule IDs and locations, never matched text or credentials.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const MAX_FILE = 2 * 1024 * 1024;
const MAX_GIT = 16 * 1024 * 1024;
const SAFE_EMAIL = /@(?:users\.noreply\.(?:gitlab|github)\.com|noreply\.(?:gitlab|github)\.com|[^@]+\.(?:invalid|test)|example\.(?:com|org|net))$/i;
// Historical installer/release launchers were reviewed as source scripts, not
// generated installers. They remain subject to every content/privacy rule.
const ROOT_FILES = new Set(['AGENTS.md','SECURITY.md','.gitignore','.gitlab-ci.yml','package.json','package-lock.json','README.md','INSTALL.md','CONTRIBUTING.md','LICENSE','RELEASE.md','RELEASE_NOTES.md','ГАЙД.md','build.bat','ship.bat','installer.bat','release.bat','check-token.bat','set-read-token.bat']);
const ROOT_DIRS = new Set(['.claude-plugin','commands','hooks','skills','scripts','desktop','docs','tools','.githooks']);
// Reviewed, hand-drawn documentation only. This is not a general image/SVG allowlist.
const DOC_SVGS = new Set(['docs/images/desktop-overview.svg','docs/images/coordination-flow.svg']);
const rules = [
  ['gitlab-token', /\b(?:glpat|gldt|glrt|glcbt|glptt)-[A-Za-z0-9_-]{20,}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{35,})\b/g],
  ['ai-api-key', /\bsk-(?:ant-api\d+-|proj-)?[A-Za-z0-9_-]{30,}\b/g],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g],
  ['private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['credential-url', /\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s/:@'"<>]+:[^\s/@'"<>]+@[^\s'"<>]+/gi],
  ['secret-assignment', /(?:["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|private[_-]?key|secret[_-]?key)["']?)\s*[:=]\s*["']([A-Za-z0-9_+/=-]{24,})["']/gi],
  ['personal-windows-path', /\b[A-Z]:[\\/]+Users[\\/]+(?!<[^>]+>|\*|\?|DemoUser(?:[\\/]|$)|ExampleUser(?:[\\/]|$)|Public(?:[\\/]|$)|Default(?:[\\/]|$))[^\s'"<>;,)\\/]+[\\/][^\s'"<>;,)]+/gi],
  ['personal-unix-path', /\/(?:home|Users)\/(?!<[^>]+>|demo(?:\/|$)|example(?:\/|$)|DemoUser(?:\/|$)|ExampleUser(?:\/|$))[^\s/'"<>]+\/[^\s'"<>]+/g],
  ['local-workspace-path', /\b[A-Z]:[\\/]+(?:ClaudeWork|UnityWork)[\\/]+[^\s'"<>;,)]+/gi],
  ['personal-email', /\b[A-Z0-9._%+-]+@(?:gmail|googlemail|yandex|ya|mail|bk|list|inbox|outlook|hotmail|live|icloud|protonmail|proton|yahoo)\.[A-Z.]{2,}\b/gi],
];
function cleanEnv(source=process.env) {
  const env={...source};
  for(const key of Object.keys(env)) if(/TOKEN|PASSWORD|SECRET|^GIT_TRACE|^GIT_CURL_VERBOSE|^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)) delete env[key];
  env.GIT_TERMINAL_PROMPT='0'; env.GCM_INTERACTIVE='never'; return env;
}
function git(root,args,input) {
  return execFileSync('git',['-c','safe.directory='+path.resolve(root),'-c','core.quotePath=false',...args],{cwd:root,env:cleanEnv(),windowsHide:true,timeout:30000,maxBuffer:MAX_GIT,input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']});
}
function normalize(file) {return String(file).replace(/\\/g,'/');}
function safeLocation(file) {
  let value=String(file);for(const [,pattern] of rules)value=value.replace(new RegExp(pattern.source,pattern.flags),'[redacted]');
  return value.slice(0,220);
}
function fileRule(file) {
  const p=normalize(file); const parts=p.split('/'); const name=parts.at(-1);
  if(p.startsWith('/')||parts.includes('..')||parts.includes('.git'))return 'unsafe-path';
  if(parts.length===1&&!ROOT_FILES.has(p))return 'unreviewed-root-file';
  if(parts.length>1&&!ROOT_DIRS.has(parts[0]))return 'unreviewed-root-directory';
  if(parts.some(x=>/^(?:node_modules|\.cache|\.npm|\.claude|\.codex|\.agents|\.gitconnector-desktop|\.claude-connector|SEND-TO-DEVS)$/i.test(x)))return 'local-state-or-cache';
  if(/^desktop\/(?:release(?:-[^/]+)?|dist|out|assets|build\/stage)(?:\/|$)/i.test(p))return 'generated-build';
  if(/(?:^|\/)(?:update-config\.json|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|credentials(?:\.[^/]+)?|id_(?:rsa|ed25519)(?:\.pub)?|config\.toml)$/i.test(p))return 'credential-file';
  if(/\.(?:pem|key|pfx|p12|jks|keystore|sqlite(?:3)?|db|dmp|exe|dll|msi|zip|7z|rar|tar|gz|bak|log|tmp|sln\.dotsettings\.user)$/i.test(name))return 'private-binary-backup-or-log';
  if(!ROOT_FILES.has(p)&&!DOC_SVGS.has(p)&&!/\.(?:js|cjs|json|md|txt|bat|sh|yml|yaml|nsh|html|css|toml)$/i.test(name)&&!/^scripts\/hooks\/pre-commit$/.test(p)&&!/^\.githooks\/(?:pre-commit|pre-push|commit-msg)$/.test(p))return 'unreviewed-file-type';
  return null;
}

// Parse a deliberately small, inert SVG/XML subset without a browser or dependencies.
// Unknown tags/attributes, entities, namespaces, CSS, active content and resource links
// all fail closed. Even the two reviewed paths remain subject to every privacy rule.
function safeDocSvg(text) {
  if(Buffer.byteLength(text)>64*1024 || /[\x00-\x08\x0b\x0c\x0e-\x1f]|<!|<\?/.test(text))return false;
  const tags=new Set(['svg','title','desc','g','rect','path','line','polyline','circle','text','tspan','defs','linearGradient','stop','marker']);
  const numbers=new Set(['x','y','x1','y1','x2','y2','width','height','rx','ry','cx','cy','r','stroke-width','font-size','offset','opacity','stop-opacity','markerWidth','markerHeight','refX','refY']);
  const stack=[],ids=new Set(),references=[];
  let root=false,closed=false,cursor=0,count=0;
  const tokens=/<[^>]*>|[^<]+/g;
  for(const match of text.matchAll(tokens)) {
    if(match.index!==cursor)return false;
    cursor=match.index+match[0].length;
    const token=match[0];
    if(token[0]!=='<') {
      if(/&(?!amp;|lt;|gt;|quot;|apos;)/.test(token))return false;
      if(token.trim()&&!['title','desc','text','tspan'].includes(stack.at(-1)))return false;
      continue;
    }
    const element=/^<(\/?)([A-Za-z][A-Za-z0-9-]*)([\s\S]*?)(\/?)>$/.exec(token);
    if(!element||!tags.has(element[2])||++count>3000)return false;
    const [,closing,name,attributes,selfClosing]=element;
    if(closing) {
      if(selfClosing||attributes.trim()||stack.pop()!==name)return false;
      if(!stack.length)closed=true;
      continue;
    }
    if(closed || (!root&&name!=='svg') || (root&&name==='svg'))return false;
    const isRoot=!root;
    root=true;
    const seen=new Set();
    const attribute=/\s+([A-Za-z][A-Za-z0-9-]*)\s*=\s*("[^"]*"|'[^']*')/gy;
    let at=0;
    while(at<attributes.length) {
      if(!attributes.slice(at).trim())break;
      attribute.lastIndex=at;
      const part=attribute.exec(attributes);
      if(!part)return false;
      at=attribute.lastIndex;
      const key=part[1],value=part[2].slice(1,-1);
      if(seen.has(key)||/[<&]/.test(value))return false;
      seen.add(key);
      if(key==='xmlns') {if(!isRoot||value!=='http://www.w3.org/2000/svg')return false;}
      else if(key==='id') {if(!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)||ids.has(value))return false;ids.add(value);}
      else if(numbers.has(key)) {if(!/^-?\d+(?:\.\d+)?%?$/.test(value)||Math.abs(parseFloat(value))>8192)return false;}
      else if(key==='viewBox') {if(!/^-?\d+(?:\.\d+)?(?:\s+-?\d+(?:\.\d+)?){3}$/.test(value))return false;}
      else if(['fill','stroke','stop-color','marker-end'].includes(key)) {
        const ref=/^url\(#([A-Za-z][A-Za-z0-9_-]{0,63})\)$/.exec(value);
        if(ref)references.push(ref[1]);
        else if(!/^(?:none|currentColor|transparent|#[a-fA-F0-9]{3,8})$/.test(value)||key==='marker-end')return false;
      }
      else if(key==='d') {if(!/^[MmLlHhVvCcSsQqTtAaZz0-9+.,\s-]+$/.test(value))return false;}
      else if(key==='points'||key==='stroke-dasharray') {if(!/^[0-9+.,\s-]+$/.test(value))return false;}
      else if(key==='transform') {if(!/^(?:(?:translate|scale|rotate|matrix)\([-+.\d,\s]+\)\s*)+$/.test(value))return false;}
      else if(key==='font-family') {if(!/^[A-Za-z ,'-]{1,80}$/.test(value))return false;}
      else if(key==='font-weight') {if(!/^[1-9]00$/.test(value))return false;}
      else if(key==='text-anchor') {if(!/^(?:start|middle|end)$/.test(value))return false;}
      else if(key==='stroke-linecap') {if(!/^(?:butt|round|square)$/.test(value))return false;}
      else if(key==='stroke-linejoin') {if(!/^(?:miter|round|bevel)$/.test(value))return false;}
      else if(key==='orient') {if(value!=='auto')return false;}
      else if(key==='role') {if(value!=='img')return false;}
      else if(key==='aria-labelledby') {if(!/^[A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z][A-Za-z0-9_-]*)*$/.test(value))return false;references.push(...value.split(/\s+/));}
      else return false;
    }
    if(isRoot&&(!seen.has('xmlns')||selfClosing))return false;
    if(!selfClosing)stack.push(name);
  }
  return cursor===text.length&&root&&closed&&stack.length===0&&references.every(id=>ids.has(id));
}

function scanText(file,text) {
  const findings=[];
  for(const [rule,pattern] of rules) {
    // Upstream licence attribution must be kept, not silently scrubbed.
    if(rule==='personal-email'&&/^(?:desktop\/THIRD-PARTY-NOTICES\.txt|desktop\/build\/licenses\/[^/]+\.txt)$/.test(file))continue;
    const re=new RegExp(pattern.source,pattern.flags);
    for(const match of text.matchAll(re)) {
      // Quoted synthetic values must use reserved example domains/explicit placeholders.
      if(rule==='credential-url') {try {if(/(?:^|\.)(?:example\.com|example\.org|example\.net|example|invalid|test)$/i.test(new URL(match[0]).hostname))continue;}catch{}}
      findings.push({rule,file:safeLocation(file),line:1+text.slice(0,match.index).split('\n').length-1});
      if(findings.length>=50)return findings;
    }
  }
  return findings;
}
function scanFile(file,data,mode) {
  const rule=fileRule(file);const location=safeLocation(file);const findings=rule?[{rule,file:location}]:[];
  findings.push(...scanText('file-name',file));
  if(mode&&mode!=='100644'&&mode!=='100755')findings.push({rule:'symlink-or-submodule',file:location});
  if(data.length>MAX_FILE){findings.push({rule:'oversized-source-file',file:location});return findings;}
  if(data.includes(0)){findings.push({rule:'binary-in-source',file:location});return findings;}
  if(DOC_SVGS.has(normalize(file))&&!safeDocSvg(data.toString('utf8')))findings.push({rule:'unsafe-documentation-svg',file:location});
  findings.push(...scanText(file,data.toString('utf8')));return findings;
}
function identityFindings(identity,role='identity') {
  const match=String(identity).match(/^(.+?) <([^>]+)>/);
  const findings=[];
  if(!match||!SAFE_EMAIL.test(match[2]))findings.push({rule:'private-commit-email',file:role});
  if(match&&!/^[A-Za-z0-9._-]{1,80}$/.test(match[1]))findings.push({rule:'private-commit-name',file:role});
  return findings;
}
function scanEntries(root,entries) {
  const findings=[];const grouped=new Map();
  for(const entry of entries){if(!/^[a-f0-9]{40,64}$/.test(entry.id))throw new Error('Malformed blob ID');if(!grouped.has(entry.id))grouped.set(entry.id,[]);grouped.get(entry.id).push(entry);}
  if(!grouped.size)return {files:0,findings};
  const headers=String(git(root,['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],[...grouped.keys()].join('\n')+'\n')).trim().split('\n');
  const available=[];
  for(const header of headers){const [id,type,count]=header.split(' ');const size=Number(count);if(!grouped.has(id)||type!=='blob'||!Number.isSafeInteger(size)||size<0)throw new Error('Missing or invalid blob');
    if(size>MAX_FILE){for(const e of grouped.get(id))findings.push({rule:'oversized-source-file',file:safeLocation(e.file)});}else available.push({id,size});}
  if(headers.length!==grouped.size)throw new Error('Incomplete blob metadata');
  function flush(batch) {
    if(!batch.length)return;const data=git(root,['cat-file','--batch'],batch.map(x=>x.id).join('\n')+'\n');let cursor=0;
    for(const item of batch){const end=data.indexOf(10,cursor);if(end<0)throw new Error('Missing blob header');const [id,type,size]=data.subarray(cursor,end).toString('ascii').split(' ');
      if(id!==item.id||type!=='blob'||Number(size)!==item.size)throw new Error('Blob stream mismatch');cursor=end+1;
      if(cursor+item.size>=data.length)throw new Error('Incomplete blob body');const body=data.subarray(cursor,cursor+item.size);
      for(const e of grouped.get(id))findings.push(...scanFile(e.file,body,e.mode));cursor+=item.size+1;
    }
    if(cursor!==data.length)throw new Error('Trailing blob data');
  }
  let batch=[];let bytes=0;
  for(const item of available){if(bytes+item.size>4*1024*1024){flush(batch);batch=[];bytes=0;}batch.push(item);bytes+=item.size;}
  flush(batch);return {files:entries.length,findings};
}
function scanIndex(root,staged=false) {
  const entries=String(git(root,['ls-files','--stage','-z'])).split('\0').filter(Boolean);
  const selected=staged?new Set(String(git(root,['diff','--cached','--name-only','--diff-filter=ACMR','-z'])).split('\0')):null;
  const findings=[];const blobs=[];
  for(const entry of entries) {
    const tab=entry.indexOf('\t'); const [mode,id,stage]=entry.slice(0,tab).split(' ');const file=entry.slice(tab+1);
    if(selected&&!selected.has(file))continue;
    if(stage!=='0'){findings.push({rule:'unmerged-index',file});continue;}
    blobs.push({file,id,mode});
  }
  const result=scanEntries(root,blobs);result.findings.push(...findings);return result;
}
function scanCommits(root,revisions) {
  const rows=String(git(root,['log','--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x00',...revisions])).split('\0');
  const findings=[];let commits=0;
  for(let i=0;i+3<rows.length;i+=4) {
    const id=rows[i].trim();if(!/^[a-f0-9]{40,64}$/.test(id))throw new Error('Malformed commit stream');commits++;
    findings.push(...identityFindings(rows[i+1],'commit-author'),...identityFindings(rows[i+2],'commit-committer'));
    findings.push(...scanText('commit-message',rows[i+3]));
  }
  return {commits,findings};
}
function scanHistory(root,revisions) {
  const result=scanCommits(root,revisions);const entries=[];const seen=new Set();
  for(const commit of String(git(root,['rev-list',...revisions])).trim().split('\n').filter(Boolean))
    for(const row of String(git(root,['ls-tree','-r','-z',commit])).split('\0').filter(Boolean)) {
      const tab=row.indexOf('\t');const [mode,type,id]=row.slice(0,tab).split(' ');const file=row.slice(tab+1);const key=id+':'+file;
      if(seen.has(key))continue;seen.add(key);
      if(type!=='blob'){result.findings.push({rule:'symlink-or-submodule',file:safeLocation(file)});continue;}entries.push({file,id,mode});
    }
  const contents=scanEntries(root,entries);result.files=contents.files;result.findings.push(...contents.findings);return result;
}
function print(result) {
  const unique=[...new Map(result.findings.map(f=>[f.rule+':'+f.file+':'+f.line,f])).values()];
  if(unique.length) {
    console.error('PUBLIC REPOSITORY PRIVACY CHECK FAILED. Matched values are never printed.');
    for(const f of unique.slice(0,30))console.error(f.rule+': '+JSON.stringify(safeLocation(f.file))+(f.line?':'+f.line:''));
    if(unique.length>30)console.error('Additional locations: '+(unique.length-30));
    console.error('Keep personal files locally; use a provider noreply commit email. See SECURITY.md.');
  } else console.log('Repository privacy: PASS ('+(result.files||0)+' files; '+(result.commits||0)+' commits).');
  return unique.length===0;
}
function previousHook(root,hook,args,input) {
  let configured='';try{configured=String(git(root,['config','--get','gitconnector.privacy.previousHooksPath'])).trim();}catch{}
  let target;
  if(configured)target=path.resolve(root,configured,hook);
  else target=path.resolve(root,String(git(root,['rev-parse','--git-common-dir'])).trim(),'hooks',hook);
  const own=path.resolve(root,'.githooks',hook);
  if(target===own||!fs.existsSync(target))return 0;
  const r=spawnSync('sh',[target,...args],{cwd:root,env:process.env,windowsHide:true,input,stdio:[input===undefined?'inherit':'pipe','inherit','inherit']});
  if(r.error)throw new Error('Previous hook could not be executed');return r.status??1;
}
function install(root) {
  // Do not replace an existing custom hook: remember and chain its path.
  let current='';try{current=String(git(root,['config','--get','core.hooksPath'])).trim();}catch{}
  if(current!=='.githooks') {
    if(current)git(root,['config','--local','gitconnector.privacy.previousHooksPath',current]);
    git(root,['config','--local','core.hooksPath','.githooks']);
  }
  console.log('Repository privacy hooks installed for this checkout only; existing hooks are chained.');
}
function main(args=process.argv.slice(2)) {
  const root=path.resolve(__dirname,'..');
  if(args.includes('--install-hooks')){install(root);return 0;}
  const hookAt=args.indexOf('--hook');const hook=hookAt>=0?args[hookAt+1]:null;
  const result={files:0,commits:0,findings:[]};
  const append=x=>{result.files+=x.files||0;result.commits+=x.commits||0;result.findings.push(...x.findings);};
  let input;
  if(hook==='pre-push') {
    input=fs.readFileSync(0);if(input.length>1024*1024)throw new Error('Push reference input too large');
    for(const row of String(input).trim().split('\n').filter(Boolean)) {
      const values=row.trim().split(/\s+/);if(values.length!==4)throw new Error('Malformed push reference');
      const [,local,,remote]=values;if(!/^[a-f0-9]{40,64}$/.test(local)||!/^[a-f0-9]{40,64}$/.test(remote))throw new Error('Malformed push object');
      if(/^0+$/.test(local))continue;
      if(String(git(root,['cat-file','-t',local])).trim()==='tag') {
        const tag=String(git(root,['cat-file','tag',local]));const identity=tag.match(/^tagger (.+)$/m);
        if(identity)append({findings:identityFindings(identity[1],'tagger')});
        append({findings:scanText('tag-message',tag.slice(tag.indexOf('\n\n')+2))});
      }
      let revisions=[local];if(!/^0+$/.test(remote)) {git(root,['cat-file','-e',remote+'^{commit}']);revisions=[remote+'..'+local];}
      append(scanHistory(root,revisions));
    }
    // Inspect every new historical blob, not just the final index. A secret added
    // and deleted before the push is still public history and must block it.
  } else if(hook==='commit-msg') {
    const file=args[hookAt+2];if(!file)throw new Error('Commit message path required');
    const data=fs.readFileSync(file);if(data.length>MAX_FILE)throw new Error('Commit message too large');append({findings:scanText('commit-message',String(data))});
  } else {
    append(scanIndex(root,hook==='pre-commit'||args.includes('--staged')));
    if(hook==='pre-commit'||args.includes('--identity'))for(const role of ['GIT_AUTHOR_IDENT','GIT_COMMITTER_IDENT'])append({findings:identityFindings(String(git(root,['var',role])),role)});
    const i=args.indexOf('--commits');if(i>=0){const revision=args[i+1];if(!revision||revision.startsWith('-'))throw new Error('Explicit commit revision required');append(scanCommits(root,[revision]));}
    const h=args.indexOf('--history');if(h>=0){const revision=args[h+1];if(!revision||revision.startsWith('-'))throw new Error('Explicit history revision required');append(scanHistory(root,[revision]));}
  }
  if(!print(result))return 1;
  return hook?previousHook(root,hook,args.slice(hookAt+2),input):0;
}
if(require.main===module)try{process.exitCode=main();}catch(error){console.error('Repository privacy check could not complete ('+error.name+'). Nothing is approved for publication.');process.exitCode=2;}
module.exports={fileRule,scanText,scanFile,identityFindings,scanIndex,scanCommits,scanHistory,cleanEnv,safeLocation,install,main};
