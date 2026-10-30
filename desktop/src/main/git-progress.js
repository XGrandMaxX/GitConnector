'use strict';

// Parse only numerical progress. Never forward filenames, URLs or arbitrary tool output.
const fs = require('fs');
const path = require('path');
const os = require('os');
const deadline = require('./operation-deadline');
const phases = {'Compressing objects':'compress','Writing objects':'send','Receiving objects':'receive',
  'Resolving deltas':'resolve','Counting objects':'count','Rewriting commits':'lfsPrepare',
  'Updating files':'checkout', 'Filtering content':'checkout'};
function parse(line) {
  const match = /(Compressing objects|Writing objects|Receiving objects|Resolving deltas|Counting objects|Rewriting commits|Updating files|Filtering content):\s*(\d{1,3})%/.exec(line);
  if (match && Number(match[2]) <= 100) return {phase:phases[match[1]], percent:Number(match[2])};
  const lfs = /Uploading LFS objects:\s*(\d{1,3})%\s*\((\d+)\/(\d+)\)/.exec(line);
  if (lfs && Number(lfs[1]) <= 100) return {phase:'lfsUpload', percent:Number(lfs[1]), unit:'objects',
    completed:Number(lfs[2]), total:Number(lfs[3])};
  return null;
}
function attach(child, command, remap) {
  let last = '';
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    let carry = '';
    const consume = (chunk, final = false) => {
      const lines = (carry + String(chunk)).split(/[\r\n]/);
      carry = final ? '' : lines.pop().slice(-1024);
      for (const line of lines) {
        const progress = parse(line);
        if (!progress) continue;
        if (remap && progress.phase !== 'lfsPrepare' && progress.phase !== 'lfsUpload') progress.phase = remap;
        const key = JSON.stringify(progress);
        if (key === last) continue;
        last = key;
        deadline.processStep(command, 'progress', progress);
      }
    };
    stream.on('data', consume);
    stream.on('end', () => consume('\n', true));
  }
}
function progressCacheBases({platform = process.platform, env = process.env, tempDirectory = os.tmpdir()} = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const absolute = value => typeof value === 'string' && paths.isAbsolute(value) &&
    (platform !== 'win32' || !/^[\\/]$/.test(paths.parse(value).root));
  const bases = [];
  if (platform === 'win32' && absolute(env.LOCALAPPDATA))
    bases.push(paths.join(env.LOCALAPPDATA, 'GitConnector', 'Cache', 'LfsProgress'));
  if (absolute(tempDirectory)) bases.push(paths.join(tempDirectory, 'GitConnector', 'LfsProgress'));
  return [...new Map(bases.map(base => [platform === 'win32' ? base.toLowerCase() : base, base])).values()];
}
async function openProgressCache(bases, io) {
  for (const base of bases.slice(0, 2)) {
    if (typeof base !== 'string' || !path.isAbsolute(base)) continue;
    let temporary = null;
    try {
      await io.mkdir(base, {recursive:true, mode:0o700});
      const stat = await io.lstat(base);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      temporary = await io.mkdtemp(path.join(base, 'gitconnector-progress-'));
      const file = path.join(temporary, 'progress');
      const handle = await io.open(file, 'wx+', 0o600);
      return {temporary, file, handle};
    } catch {
      if (temporary) await io.rm(temporary, {recursive:true, force:true, maxRetries:4, retryDelay:50}).catch(() => {});
    }
  }
  return null;
}
async function withLfsProgress(_directory, phase, work, {cacheBases = progressCacheBases(), fileSystem = fs.promises} = {}) {
  // Native LFS fsyncs this optional counter journal for every transfer chunk. Keep
  // it in private OS storage, rather than competing with assets on the project disk.
  const cache = await openProgressCache(cacheBases, fileSystem);
  const env = {GIT_LFS_PROGRESS:'', GIT_LFS_FORCE_PROGRESS:'1', LC_ALL:'C', LANG:'C'};
  // Missing telemetry storage must not repeat or prevent an actual upload. Native
  // stderr counters remain available; the callback executes exactly once.
  if (!cache) return work(env);
  const {temporary, file, handle} = cache;
  let offset = 0, carry = '', reading = false;
  const poll = async () => {
    if (reading) return;
    reading = true;
    try {
      // Read appended counters in bounded chunks; no ever-growing log in memory.
      const buffer = Buffer.alloc(65536);
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, offset);
      offset += bytesRead;
      const lines = (carry + buffer.toString('utf8', 0, bytesRead)).split('\n');
      carry = lines.pop().slice(-4096);
      for (const line of lines) {
        const m = /^(clean|upload|download|checkout) (\d+)\/(\d+) (\d+)\/(\d+) /.exec(line);
        if (!m) continue;
        const [current,total,bytes,totalBytes] = m.slice(2).map(Number);
        if (![current,total,bytes,totalBytes].every(Number.isSafeInteger) || current < 1 || current > total || totalBytes <= 0 || bytes > totalBytes) continue;
        deadline.processStep('lfs', 'progress', {phase, percent:Math.floor(100 * bytes / totalBytes),
          unit:m[1]==='clean'?'bytes':'file', current, total, bytes, totalBytes});
      }
    } finally {reading = false;}
  };
  const timer = setInterval(() => {poll().catch(() => {});}, 200);
  timer.unref?.();
  try {return await work({...env, GIT_LFS_PROGRESS:file});}
  finally {
    clearInterval(timer);
    // An in-flight read must finish before its handle/owned directory is removed.
    while (reading) await new Promise(resolve => setTimeout(resolve, 5));
    await poll().catch(() => {});
    await handle.close().catch(() => {});
    await fileSystem.rm(temporary, {recursive:true, force:true, maxRetries:4, retryDelay:50}).catch(() => {});
  }
}
module.exports = {parse, attach, withLfsProgress, progressCacheBases};
