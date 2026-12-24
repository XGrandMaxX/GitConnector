'use strict';

// Source-repository guard, NOT a hook installed in users' game repositories.
// Findings contain only rule IDs and locations, never matched text or credentials.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const MAX_FILE = 2 * 1024 * 1024;
const MAX_GIT = 16 * 1024 * 1024;
const PRIVATE_TERMS_BASENAME = 'gitconnector-private-terms.json';
const MAX_PRIVATE_TERMS_BYTES = 64 * 1024;
const SAFE_EMAIL = /@(?:users\.noreply\.(?:gitlab|github)\.com|noreply\.(?:gitlab|github)\.com|[^@]+\.(?:invalid|test)|example\.(?:com|org|net))$/i;
// Historical installer/release launchers were reviewed as source scripts, not
// generated installers. They remain subject to every content/privacy rule.
const ROOT_FILES = new Set(['AGENTS.md','SECURITY.md','.gitignore','.gitlab-ci.yml','package.json','package-lock.json','README.md','INSTALL.md','CONTRIBUTING.md','LICENSE','RELEASE.md','RELEASE_NOTES.md','ГАЙД.md','build.bat','ship.bat','installer.bat','release.bat','check-token.bat','set-read-token.bat']);
const ROOT_DIRS = new Set(['.claude-plugin','commands','hooks','skills','scripts','desktop','docs','tools','.githooks']);
// Reviewed, hand-drawn documentation only. This is not a general image/SVG allowlist.
const DOC_SVGS = new Set(['docs/images/desktop-overview.svg','docs/images/coordination-flow.svg']);
const rules = [
  ['gitlab-token', /\b(?:glpat|gldt|glrt|glcbt|glptt)-[A-Za-z0-9_-]{20,}\b/g],
  ['gitlab-runner-registration', /\bGR1348941[A-Za-z0-9_-]{16,}\b/g],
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
  return execFileSync('git',['-c','safe.directory='+path.resolve(root),'-c','core.quotePath=false',...args],{cwd:root,env:cleanEnv(),windowsHide:true,timeout:120000,maxBuffer:MAX_GIT,input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe']});
}
function privateTermsPath(root) {
  let common;
  try{common=path.resolve(root,String(git(root,['rev-parse','--git-common-dir'])).trim());}catch{throw new Error('PRIVATE_TERMS_CONFIG');}
  const info=path.join(common,'info');
  for(const directory of [common,info]) {
    try {const st=fs.lstatSync(directory);if(!st.isDirectory()||st.isSymbolicLink())throw new Error();}
    catch(error){if(error.code!=='ENOENT'||directory===common)throw new Error('PRIVATE_TERMS_CONFIG');}
  }
  return path.join(info,PRIVATE_TERMS_BASENAME);
}
function validatePrivateTerms(value) {
  if(!value||Object.getPrototypeOf(value)!==Object.prototype||value.version!==1||
      Object.keys(value).some(key=>!['version','terms'].includes(key))||!Array.isArray(value.terms)||value.terms.length>256)throw new Error('PRIVATE_TERMS_CONFIG');
  const terms=[];
  for(const raw of value.terms) {
    if(typeof raw!=='string'||raw!==raw.trim()||raw.length<3||raw.length>512||/[\x00-\x1f\x7f]|[\uD800-\uDFFF]/u.test(raw)||!/[\p{L}\p{N}]/u.test(raw))throw new Error('PRIVATE_TERMS_CONFIG');
    // This local file contains identifiers, never a second credential store.
    for(const [name,pattern] of rules)if(!['personal-email','personal-windows-path','personal-unix-path','local-workspace-path'].includes(name)&&new RegExp(pattern.source,pattern.flags.includes('i')?pattern.flags:pattern.flags+'i').test(raw))throw new Error('PRIVATE_IDENTIFIER_CREDENTIAL');
    const term=raw.normalize('NFKC').toLowerCase();
    if(terms.includes(term))throw new Error('PRIVATE_TERMS_CONFIG');
    terms.push(term);
  }
  return terms.sort((a,b)=>b.length-a.length||a.localeCompare(b));
}
function loadPrivateTerms(root) {
  const file=privateTermsPath(root);let before;
  try {before=fs.lstatSync(file);}catch(error){if(error.code==='ENOENT')return [];throw new Error('PRIVATE_TERMS_CONFIG');}
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>MAX_PRIVATE_TERMS_BYTES)throw new Error('PRIVATE_TERMS_CONFIG');
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
    const opened=fs.fstatSync(fd);if(opened.dev!==before.dev||opened.ino!==before.ino||opened.size!==before.size)throw new Error();
    const bytes=Buffer.alloc(opened.size);let at=0;
    while(at<bytes.length){const count=fs.readSync(fd,bytes,at,bytes.length-at,at);if(!count)throw new Error();at+=count;}
    const after=fs.fstatSync(fd),latest=fs.lstatSync(file);
    if(after.size!==opened.size||after.mtimeMs!==opened.mtimeMs||latest.dev!==opened.dev||latest.ino!==opened.ino)throw new Error();
    return validatePrivateTerms(JSON.parse(bytes.toString('utf8')));
  }catch{throw new Error('PRIVATE_TERMS_CONFIG');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
function mergePrivateTerms(root,identifiers) {
  if(!Array.isArray(identifiers))throw new Error('PRIVATE_TERMS_CONFIG');
  const additions=validatePrivateTerms({version:1,terms:[...new Map(identifiers.map(x=>[typeof x==='string'?x.normalize('NFKC').toLowerCase():x,x])).values()]});
  const terms=[...new Set([...loadPrivateTerms(root),...additions])];
  validatePrivateTerms({version:1,terms});
  const data=Buffer.from(JSON.stringify({version:1,terms},null,2)+'\n');
  if(data.length>MAX_PRIVATE_TERMS_BYTES)throw new Error('PRIVATE_TERMS_CONFIG');
  const file=privateTermsPath(root),temporary=file+'.'+require('crypto').randomBytes(8).toString('hex')+'.tmp';
  try{fs.mkdirSync(path.dirname(file),{recursive:true});privateTermsPath(root);}catch{throw new Error('PRIVATE_TERMS_CONFIG');}
  let fd,created=false;
  try {
    fd=fs.openSync(temporary,'wx',0o600);created=true;fs.writeFileSync(fd,data);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    privateTermsPath(root);fs.renameSync(temporary,file);created=false;
  }catch{throw new Error('PRIVATE_TERMS_CONFIG');}finally{if(fd!==undefined)fs.closeSync(fd);if(created)try{fs.unlinkSync(temporary);}catch{}}
  return {count:terms.length};
}
function copyPrivateTerms(sourceRoot,destinationRoot) {return mergePrivateTerms(destinationRoot,loadPrivateTerms(sourceRoot));}
function normalize(file) {return String(file).replace(/\\/g,'/');}
function safeLocation(file,policy={}) {
  let value=String(file).normalize('NFKC');for(const [,pattern] of rules)value=value.replace(new RegExp(pattern.source,pattern.flags),'[redacted]');
  for(const term of policy.privateTerms||[])value=value.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu'),'[redacted]');
  return value.slice(0,220);
}
function fileRule(file) {
  const p=normalize(file); const parts=p.split('/'); const name=parts.at(-1);
  if(p.startsWith('/')||parts.includes('..')||parts.includes('.git'))return 'unsafe-path';
  if(name===PRIVATE_TERMS_BASENAME)return 'local-private-policy';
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

function scanText(file,text,policy={}) {
  const findings=[];
  for(const [rule,pattern] of rules) {
    // Upstream licence attribution must be kept, not silently scrubbed.
    if(rule==='personal-email'&&/^(?:desktop\/THIRD-PARTY-NOTICES\.txt|desktop\/build\/licenses\/[^/]+\.txt)$/.test(file))continue;
    const re=new RegExp(pattern.source,pattern.flags);
    for(const match of text.matchAll(re)) {
      // Quoted synthetic values must use reserved example domains/explicit placeholders.
      if(rule==='credential-url') {try {if(/(?:^|\.)(?:example\.com|example\.org|example\.net|example|invalid|test)$/i.test(new URL(match[0]).hostname))continue;}catch{}}
      findings.push({rule,file:safeLocation(file,policy),line:1+text.slice(0,match.index).split('\n').length-1});
      if(findings.length>=50)return findings;
    }
  }
  const canonical=text.normalize('NFKC').toLowerCase();
  for(const term of policy.privateTerms||[]) {
    const index=canonical.indexOf(term);
    if(index>=0)findings.push({rule:'private-identifier',file:safeLocation(file,policy),line:canonical.slice(0,index).split('\n').length});
    if(findings.length>=50)break;
  }
  return findings;
}
function scanFile(file,data,mode,policy={}) {
  const rule=fileRule(file);const location=safeLocation(file,policy);const findings=rule?[{rule,file:location}]:[];
  findings.push(...scanText('file-name',file,policy));
  if(mode&&mode!=='100644'&&mode!=='100755')findings.push({rule:'symlink-or-submodule',file:location});
  if(data.length>MAX_FILE){findings.push({rule:'oversized-source-file',file:location});return findings;}
  if(data.includes(0)){findings.push({rule:'binary-in-source',file:location});return findings;}
  if(DOC_SVGS.has(normalize(file))&&!safeDocSvg(data.toString('utf8')))findings.push({rule:'unsafe-documentation-svg',file:location});
  findings.push(...scanText(file,data.toString('utf8'),policy));return findings;
}
const REGISTRY_LOCAL_REF='refs/claude-connector/registry';
const REGISTRY_REMOTE_REF='refs/heads/claude-connector';
const hashValue=value=>typeof value==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const shortText=(value,max=512)=>typeof value==='string'&&value.length>0&&value.length<=max&&!/[\x00-\x1f\x7f]/.test(value);
const timestamp=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)&&Number.isFinite(Date.parse(value));
const nullable=validator=>value=>value===null||validator(value);
const boundedText=max=>value=>typeof value==='string'&&value.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
function recordPath(value) {
  if(!shortText(value,4096)||value.includes('\\')||value.startsWith('/')||/^[A-Za-z]:/.test(value))return false;
  return value.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/^\.git$/i.test(part)&&!/[<>:"|?*]|[. ]$/.test(part));
}
function regionList(value) {
  return Array.isArray(value)&&value.length<=4096&&value.every(range=>range&&typeof range==='object'&&!Array.isArray(range)&&
    Object.keys(range).length===2&&Object.hasOwn(range,'s')&&Object.hasOwn(range,'e')&&
    Number.isSafeInteger(range.s)&&Number.isSafeInteger(range.e)&&range.s>=0&&range.e>=range.s&&range.e<=1000000000);
}
const pathHash=value=>require('crypto').createHash('sha1').update(String(value).replace(/\\/g,'/').replace(/^\.\//,'').replace(/\/+$/,'')).digest('hex');
const metaFields={
  path:recordPath,owner:shortText,sessionId:nullable(shortText),branch:nullable(value=>shortText(value,1024)),
  integrationBranch:nullable(value=>shortText(value,1024)),mode:value=>['file','lite'].includes(value),
  status:value=>['active','released','waiting','claiming'].includes(value),regions:nullable(regionList),
  note:boundedText(4096),origin:value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value),
  reason:boundedText(256),releaseReason:boundedText(256),forcedBy:shortText,createdAt:timestamp,updatedAt:timestamp,identityUpdatedAt:timestamp,
  ttlHours:value=>typeof value==='number'&&Number.isFinite(value)&&value>0&&value<=87600,
  everDiverged:value=>typeof value==='boolean',escalated:value=>typeof value==='boolean',
  phase:value=>['working','committed','reserved'].includes(value),
  headBlob:nullable(hashValue),baseBlob:nullable(hashValue),workingHash:nullable(hashValue),divergedBlob:nullable(hashValue),
  workBranch:nullable(value=>shortText(value,1024)),baselineRef:nullable(value=>shortText(value,1024)),baselineSha:nullable(hashValue),baselineBlob:nullable(hashValue),
  checkedWorking:nullable(hashValue),checkedInt:value=>value===''||hashValue(value),checkedHead:value=>value===''||hashValue(value),
  checkedHeld:value=>typeof value==='boolean',checkedDiverging:value=>typeof value==='boolean',unmergedOn:boundedText(1024),
  checkedRemotes:value=>typeof value==='string'&&value.length<=65536&&(!value||value.split('\n').every(line=>/^\S+ [a-f0-9]{40,64}$/.test(line))),
  displaced:value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>['owner','branch'].includes(key))&&shortText(value.owner)&&nullable(shortText)(value.branch),
  handoffTo:shortText,handoffNote:boundedText(4096),handoffAt:timestamp,
  transferRef:value=>typeof value==='string'&&/^refs\/gitconnector\/transfer\/[a-f0-9]{40}$/.test(value),
  transferBlob:hashValue,transferBaseBlob:nullable(hashValue),transferFrom:shortText,transferAt:timestamp,
  transferSize:value=>Number.isSafeInteger(value)&&value>=0&&value<=16*1024*1024*1024,
  transferVersion:value=>[1,2].includes(value),transferBinary:value=>typeof value==='boolean',
  transferAdditions:nullable(value=>Number.isSafeInteger(value)&&value>=0),transferDeletions:nullable(value=>Number.isSafeInteger(value)&&value>=0),
  transferFileMode:value=>['100644','100755'].includes(value),transferMode:value=>['file','lite'].includes(value),
  transferRegions:nullable(regionList),transferEscalated:value=>typeof value==='boolean',
  receivedTransferBlob:hashValue,receivedTransferRef:value=>typeof value==='string'&&/^refs\/gitconnector\/transfer\/[a-f0-9]{40}$/.test(value),
  receivedTransferFrom:shortText,receivedTransferFileMode:value=>['100644','100755'].includes(value),
  waitingOn:nullable(shortText),attempts:value=>Number.isSafeInteger(value)&&value>=0&&value<=1000000,
  claimAt:nullable(timestamp),declinedFor:nullable(timestamp),
};
function knownObject(record,fields,required=[]) {
  return record&&typeof record==='object'&&!Array.isArray(record)&&Object.keys(record).every(key=>Object.hasOwn(fields,key)&&fields[key](record[key]))&&required.every(key=>Object.hasOwn(record,key));
}
function validRegistryText(file,text) {
  if(file==='rules/RULES.md')return text.length<=65536;
  if(file==='index/locks.tsv') {
    const lines=text.split('\n');if(lines.pop()!==''||lines.length<3||lines.length>20003)return false;
    const headers=['# Active file claims, mirrored from the JSON records for tools that cannot read them.',
      '# path\towner\tmode\tbranch\tupdatedAt\texpiresAt',
      '# mode: file = whole file, lite = line ranges. expiresAt: unix seconds, 0 = unknown.'];
    if(headers.some((header,index)=>header!==lines[index]))return false;
    return lines.slice(3).every(line=>{const fields=line.split('\t');return fields.length===6&&recordPath(fields[0])&&shortText(fields[1])&&
      ['file','lite'].includes(fields[2])&&shortText(fields[3],1024)&&timestamp(fields[4])&&/^\d{1,12}$/.test(fields[5]);});
  }
  let record;try{record=JSON.parse(text);}catch{return false;}
  // Every current registry writer emits this canonical form. This also rejects duplicate
  // keys and trailing/hidden JSON data instead of validating only JSON.parse's last value.
  if(text!==JSON.stringify(record,null,2)+'\n'||text.length>256*1024)return false;
  let match=/^locks\/([a-f0-9]{40})(?:\/o-([a-f0-9]{40}))?\.json$/.exec(file);
  if(match) {
    if(!knownObject(record,metaFields,['path','owner','status','updatedAt'])||!['active','released'].includes(record.status))return false;
    const expected=pathHash(record.path),meta=record.path.endsWith('.meta')?pathHash(record.path.slice(0,-5)):null;
    if(match[1]!==expected&&(match[2]||match[1]!==meta))return false;
    return match[2]?record.mode==='lite'&&regionList(record.regions)&&match[2]===pathHash(record.owner):record.mode===undefined||record.mode==='file';
  }
  match=/^delivery\/([a-f0-9]{40})\/o-([a-f0-9]{40})\.json$/.exec(file);
  if(match)return knownObject(record,{path:recordPath,owner:shortText,status:value=>['published','released'].includes(value),
    publishedCommit:hashValue,publishedBlob:nullable(hashValue),integrationBranch:shortText,
    mode:value=>['file','lite'].includes(value),createdAt:timestamp,updatedAt:timestamp,identityUpdatedAt:timestamp,reason:boundedText(256)},
    ['path','owner','status','publishedCommit','publishedBlob','integrationBranch','mode','createdAt','updatedAt'])&&
    match[1]===pathHash(record.path)&&match[2]===pathHash(record.owner);
  match=/^queue\/([a-f0-9]{40})\/w-([a-f0-9]{40})\.json$/.exec(file);
  if(match)return knownObject(record,metaFields,['path','owner','status','createdAt','updatedAt'])&&
    ['waiting','claiming','released'].includes(record.status)&&match[1]===pathHash(record.path)&&match[2]===pathHash(record.owner);
  match=/^presence\/([a-f0-9]{40})\.json$/.exec(file);
  if(match) {
    const fields={owner:shortText,displayName:value=>shortText(value,80),displayNameUpdatedAt:nullable(timestamp),
      aliases:value=>Array.isArray(value)&&value.length<=128&&value.every(item=>shortText(item)),at:timestamp,active:value=>typeof value==='boolean',
      reason:boundedText(256),updatedAt:timestamp,verifiedAt:nullable(timestamp),integrationBranch:nullable(shortText),redirectTo:shortText,identityUpdatedAt:timestamp};
    return knownObject(record,fields,['owner','at'])&&match[1]===pathHash(record.owner);
  }
  const shared={ownerId:shortText,ownerName:value=>shortText(value,80),ownerClaimedAt:timestamp,updatedAt:timestamp,
    setAt:timestamp,setBy:shortText,identityUpdatedAt:timestamp};
  if(file==='settings/coordination.json')return knownObject(record,{...shared,integrationBranch:shortText},['integrationBranch']);
  if(file==='settings/owner.json')return knownObject(record,shared,['ownerId']);
  if(file==='settings/remote-move.json') {
    const url=value=>shortText(value,2048)&&(/^(?:https?|ssh|git):\/\/[^\s]+$/.test(value)||/^[^\s@]+@[^\s:]+:[^\s]+$/.test(value));
    return knownObject(record,{...shared,oldUrl:url,newUrl:url,announcedBy:shortText,announcedByName:value=>shortText(value,80),cleared:value=>value===true},['ownerId','updatedAt'])&&
      (record.cleared===true||url(record.oldUrl)&&url(record.newUrl));
  }
  return false;
}
function scanRegistryFile(file,data,mode,policy) {
  const location=safeLocation(file,policy),findings=scanText('file-name',file,policy);
  if(mode!=='100644')findings.push({rule:'registry-nonregular-mode',file:location});
  if(data.length>MAX_FILE){findings.push({rule:'oversized-registry-file',file:location});return findings;}
  if(data.includes(0)){findings.push({rule:'binary-in-registry',file:location});return findings;}
  const text=data.toString('utf8');
  if(!Buffer.from(text).equals(data)||!validRegistryText(file,text))findings.push({rule:'registry-schema',file:location});
  findings.push(...scanText(file,text,policy));return findings;
}
/** A snapshot, plus at most the one complete snapshot it is described against. Both are read in
 *  full, so nothing published with it stays unread; any longer history is refused. */
function scanRegistryCommit(root,commit,policy) {
  const rows=String(git(root,['rev-list','--parents','-n','3',commit])).trim().split('\n').map(row=>row.trim().split(/\s+/));
  if(rows.length>2||rows[0].length>2||rows[rows.length-1].length!==1)
    return {files:0,commits:0,findings:[{rule:'registry-parent-history',file:'registry-commit'}]};
  const result=scanCommits(root,[commit],policy),entries=[],seen=new Set();
  for(const [snapshot] of rows)for(const raw of String(git(root,['ls-tree','-r','-z',snapshot])).split('\0').filter(Boolean)) {
    const tab=raw.indexOf('\t'),[mode,type,id]=raw.slice(0,tab).split(' '),file=raw.slice(tab+1);
    if(seen.has(raw))continue;seen.add(raw);
    if(type!=='blob'){result.findings.push({rule:'symlink-or-submodule',file:safeLocation(file,policy)});continue;}
    entries.push({file,id,mode});if(entries.length>100000)throw new Error('Registry entry limit');
  }
  const contents=scanEntries(root,entries,true,policy);result.files=contents.files;result.findings.push(...contents.findings);return result;
}
function identityFindings(identity,role='identity',policy={}) {
  const match=String(identity).match(/^(.+?) <([^>]+)>/);
  const findings=[];
  if(!match||!SAFE_EMAIL.test(match[2]))findings.push({rule:'private-commit-email',file:role});
  if(match&&!/^[A-Za-z0-9._-]{1,80}$/.test(match[1]))findings.push({rule:'private-commit-name',file:role});
  return findings.concat(scanText(role,String(identity),policy));
}
function scanEntries(root,entries,registry=false,policy={privateTerms:loadPrivateTerms(root)}) {
  const findings=[];const grouped=new Map();
  for(const entry of entries){if(!/^[a-f0-9]{40,64}$/.test(entry.id))throw new Error('Malformed blob ID');if(!grouped.has(entry.id))grouped.set(entry.id,[]);grouped.get(entry.id).push(entry);}
  if(!grouped.size)return {files:0,findings};
  const headers=String(git(root,['cat-file','--batch-check=%(objectname) %(objecttype) %(objectsize)'],[...grouped.keys()].join('\n')+'\n')).trim().split('\n');
  const available=[];let registryBytes=0;
  for(const header of headers){const [id,type,count]=header.split(' ');const size=Number(count);if(!grouped.has(id)||type!=='blob'||!Number.isSafeInteger(size)||size<0)throw new Error('Missing or invalid blob');
    if(registry)registryBytes+=size;
    if(size>MAX_FILE){for(const e of grouped.get(id))findings.push({rule:'oversized-source-file',file:safeLocation(e.file,policy)});}else available.push({id,size});}
  if(headers.length!==grouped.size)throw new Error('Incomplete blob metadata');
  if(registryBytes>32*1024*1024)return {files:entries.length,findings:[...findings,{rule:'oversized-registry-tree',file:'registry-tree'}]};
  function flush(batch) {
    if(!batch.length)return;const data=git(root,['cat-file','--batch'],batch.map(x=>x.id).join('\n')+'\n');let cursor=0;
    for(const item of batch){const end=data.indexOf(10,cursor);if(end<0)throw new Error('Missing blob header');const [id,type,size]=data.subarray(cursor,end).toString('ascii').split(' ');
      if(id!==item.id||type!=='blob'||Number(size)!==item.size)throw new Error('Blob stream mismatch');cursor=end+1;
      if(cursor+item.size>=data.length)throw new Error('Incomplete blob body');const body=data.subarray(cursor,cursor+item.size);
      for(const e of grouped.get(id))findings.push(...(registry?scanRegistryFile(e.file,body,e.mode,policy):scanFile(e.file,body,e.mode,policy)));cursor+=item.size+1;
    }
    if(cursor!==data.length)throw new Error('Trailing blob data');
  }
  let batch=[];let bytes=0;
  for(const item of available){if(bytes+item.size>4*1024*1024){flush(batch);batch=[];bytes=0;}batch.push(item);bytes+=item.size;}
  flush(batch);return {files:entries.length,findings};
}
function scanIndex(root,staged=false) {
  const policy={privateTerms:loadPrivateTerms(root)};
  const entries=String(git(root,['ls-files','--stage','-z'])).split('\0').filter(Boolean);
  const selected=staged?new Set(String(git(root,['diff','--cached','--name-only','--diff-filter=ACMR','-z'])).split('\0')):null;
  const findings=[];const blobs=[];
  for(const entry of entries) {
    const tab=entry.indexOf('\t'); const [mode,id,stage]=entry.slice(0,tab).split(' ');const file=entry.slice(tab+1);
    if(selected&&!selected.has(file))continue;
    if(stage!=='0'){findings.push({rule:'unmerged-index',file:safeLocation(file,policy)});continue;}
    blobs.push({file,id,mode});
  }
  const result=scanEntries(root,blobs,false,policy);result.findings.push(...findings);return result;
}
function scanCommits(root,revisions,policy={privateTerms:loadPrivateTerms(root)}) {
  const rows=String(git(root,['log','--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x00',...revisions])).split('\0');
  const findings=[];let commits=0;
  for(let i=0;i+3<rows.length;i+=4) {
    const id=rows[i].trim();if(!/^[a-f0-9]{40,64}$/.test(id))throw new Error('Malformed commit stream');commits++;
    findings.push(...identityFindings(rows[i+1],'commit-author',policy),...identityFindings(rows[i+2],'commit-committer',policy));
    findings.push(...scanText('commit-message',rows[i+3],policy));
  }
  return {commits,findings};
}
/** Every (mode, blob, path) held by any commit in the revisions, without one process per commit.
 *  A file held by a commit is still in the newest tree, or some later listed commit changed or
 *  removed it: that change names it on its old side. Where a commit also has a parent outside the
 *  revisions, its listed parents are read in full instead: content published earlier is not in
 *  question, and a commit that removes it must stay publishable. */
function historyEntries(root,revisions) {
  const rows=String(git(root,['rev-list','--parents',...revisions])).trim().split('\n').filter(Boolean).map(row=>row.split(' '));
  const listed=new Set(rows.map(row=>row[0])),older=new Set(rows.flatMap(row=>row.slice(1)));
  const trees=new Set([...listed].filter(commit=>!older.has(commit))),inner=[];
  for(const [commit,...parents] of rows)
    if(parents.every(parent=>listed.has(parent)))inner.push(commit);else for(const parent of parents)if(listed.has(parent))trees.add(parent);
  const entries=new Map(),add=(mode,id,file)=>{const key=id+':'+file;if(!/^0+$/.test(id)&&!entries.has(key))entries.set(key,{mode,id,file});};
  for(const commit of trees)for(const row of String(git(root,['ls-tree','-r','-z',commit])).split('\0').filter(Boolean)) {
    const tab=row.indexOf('\t'),[mode,,id]=row.slice(0,tab).split(' ');add(mode,id,row.slice(tab+1));
  }
  if(!inner.length)return [...entries.values()];
  const fields=String(git(root,['diff-tree','--stdin','-r','-m','--root','--raw','-z','--no-renames','--no-abbrev','--ignore-submodules=none','--no-commit-id'],
    inner.join('\n')+'\n')).split('\0');
  if(fields.pop()!==''||fields.length%2)throw new Error('Incomplete history stream');
  for(let i=0;i<fields.length;i+=2) {
    const change=/^:(\d{6}) (\d{6}) ([a-f0-9]{40,64}) ([a-f0-9]{40,64}) [ADMT]$/.exec(fields[i]);
    if(!change||!fields[i+1])throw new Error('Malformed history stream');
    add(change[1],change[3],fields[i+1]);add(change[2],change[4],fields[i+1]);
  }
  return [...entries.values()];
}
function scanHistory(root,revisions) {
  const policy={privateTerms:loadPrivateTerms(root)};
  const result=scanCommits(root,revisions,policy);const entries=[];
  for(const entry of historyEntries(root,revisions))
    if(entry.mode==='160000')result.findings.push({rule:'symlink-or-submodule',file:safeLocation(entry.file,policy)});else entries.push(entry);
  const contents=scanEntries(root,entries,false,policy);result.files=contents.files;result.findings.push(...contents.findings);return result;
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
  const policy={privateTerms:loadPrivateTerms(root)};
  if(args.includes('--install-hooks')){install(root);return 0;}
  const hookAt=args.indexOf('--hook');const hook=hookAt>=0?args[hookAt+1]:null;
  const result={files:0,commits:0,findings:[]};
  const append=x=>{result.files+=x.files||0;result.commits+=x.commits||0;result.findings.push(...x.findings);};
  let input;
  if(hook==='pre-push') {
    input=fs.readFileSync(0);if(input.length>1024*1024)throw new Error('Push reference input too large');
    for(const row of String(input).trim().split('\n').filter(Boolean)) {
      const values=row.trim().split(/\s+/);if(values.length!==4)throw new Error('Malformed push reference');
      const [localRef,local,remoteRef,remote]=values;if(!/^[a-f0-9]{40,64}$/.test(local)||!/^[a-f0-9]{40,64}$/.test(remote))throw new Error('Malformed push object');
      append({findings:[...scanText('local-ref',localRef,policy),...scanText('remote-ref',remoteRef,policy)]});
      if(/^0+$/.test(local))continue;
      // Native Git reports the literal object ID as localRef for an immutable
      // <OID>:<ref> push. Keep the exact service destination and validate the same
      // strict metadata protocol; this is not an ordinary-source root exception.
      const pinnedRegistry=localRef===local&&hashValue(localRef);
      if(remoteRef===REGISTRY_REMOTE_REF&&(localRef===REGISTRY_LOCAL_REF||pinnedRegistry)) {
        if(String(git(root,['cat-file','-t',local])).trim()!=='commit')throw new Error('Registry target is not a commit');
        append(scanRegistryCommit(root,local,policy));continue;
      }
      if(String(git(root,['cat-file','-t',local])).trim()==='tag') {
        const tag=String(git(root,['cat-file','tag',local]));const identity=tag.match(/^tagger (.+)$/m);
        if(identity)append({findings:identityFindings(identity[1],'tagger',policy)});
        append({findings:scanText('tag-message',tag.slice(tag.indexOf('\n\n')+2),policy)});
      }
      let revisions=[local];if(!/^0+$/.test(remote)) {git(root,['cat-file','-e',remote+'^{commit}']);revisions=[remote+'..'+local];}
      append(scanHistory(root,revisions));
    }
    // Inspect every new historical blob, not just the final index. A secret added
    // and deleted before the push is still public history and must block it.
  } else if(hook==='commit-msg') {
    const file=args[hookAt+2];if(!file)throw new Error('Commit message path required');
    const data=fs.readFileSync(file);if(data.length>MAX_FILE)throw new Error('Commit message too large');append({findings:scanText('commit-message',String(data),policy)});
  } else {
    append(scanIndex(root,hook==='pre-commit'||args.includes('--staged')));
    if(hook==='pre-commit'||args.includes('--identity'))for(const role of ['GIT_AUTHOR_IDENT','GIT_COMMITTER_IDENT'])append({findings:identityFindings(String(git(root,['var',role])),role,policy)});
    const i=args.indexOf('--commits');if(i>=0){const revision=args[i+1];if(!revision||revision.startsWith('-'))throw new Error('Explicit commit revision required');append(scanCommits(root,[revision]));}
    const h=args.indexOf('--history');if(h>=0){const revision=args[h+1];if(!revision||revision.startsWith('-'))throw new Error('Explicit history revision required');append(scanHistory(root,[revision]));}
  }
  if(!print(result))return 1;
  return hook?previousHook(root,hook,args.slice(hookAt+2),input):0;
}
if(require.main===module)try{process.exitCode=main();}catch(error){console.error('Repository privacy check could not complete ('+error.name+(/^[A-Z_]{3,32}$/.test(String(error.code||''))?' '+error.code:'')+'). Nothing is approved for publication.');process.exitCode=2;}
module.exports={fileRule,scanText,scanFile,identityFindings,scanIndex,scanCommits,scanHistory,historyEntries,cleanEnv,safeLocation,install,main,
  PRIVATE_TERMS_BASENAME,privateTermsPath,loadPrivateTerms,mergePrivateTerms,copyPrivateTerms};
