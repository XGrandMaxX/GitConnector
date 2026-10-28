'use strict';

// Parse only numerical progress. Never forward filenames, URLs or arbitrary tool output.
const fs = require('fs');
const path = require('path');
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
async function withLfsProgress(directory, phase, work) {
  const temporary = await fs.promises.mkdtemp(path.join(directory, 'gitconnector-progress-'));
  const file = path.join(temporary, 'progress');
  const handle = await fs.promises.open(file, 'wx+');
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
  try {return await work({GIT_LFS_PROGRESS:file, GIT_LFS_FORCE_PROGRESS:'1', LC_ALL:'C', LANG:'C'});}
  finally {
    clearInterval(timer);
    // An in-flight read must finish before its handle/owned directory is removed.
    while (reading) await new Promise(resolve => setTimeout(resolve, 5));
    await poll().catch(() => {});
    await handle.close();
    await fs.promises.rm(temporary, {recursive:true, force:true}).catch(() => {});
  }
}
module.exports = {parse, attach, withLfsProgress};
