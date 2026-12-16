'use strict';

// Local, disposable evidence for one frozen installer. A failure is never a receipt.
// Reuse requires the same source, tests, runtime, artifact bytes and command recipe.
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
function fileHash(file, algorithm = 'sha256', encoding = 'hex') {
  const hash = crypto.createHash(algorithm), buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try { let n; while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return hash.digest(encoding);
}
function read(file) {
  let stat; try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) throw Error('Invalid release checkpoint');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw Error('Malformed release checkpoint'); }
}
function write(file, value) {
  const temporary = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try { fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
}
function createCheckpoints(root, version, options = {}) {
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw Error('Invalid release checkpoint version');
  root = fs.realpathSync(root);
  const directory = path.join(root, '.cache', 'release-checkpoints-' + version);
  fs.mkdirSync(directory, { recursive: true });
  // Cache traversal must never follow a directory redirected outside this checkout.
  if (fs.realpathSync(directory) !== directory) throw Error('Redirected release checkpoint directory');
  const inputs = options.inputs || ['desktop/build/stage', 'desktop/release/win-unpacked',
    'desktop/release/GitConnector-Setup-' + version + '.exe',
    'desktop/release/GitConnector-Setup-' + version + '.exe.blockmap',
    'desktop/release/' + (version.includes('-') ? 'beta' : 'latest') + '.yml',
    'desktop/test', 'desktop/build', 'desktop/src', 'scripts', 'tools/repository-privacy.cjs'];
  const runtime = options.runtime || process.execPath;
  const execute = options.execute || spawnSync;
  let frozen = null;
  const safeCache = () => {
    if (fs.realpathSync(directory) !== directory) throw Error('Redirected release checkpoint directory');
  };
  function fingerprint(state) {
    const rows = [], seen = new Set(); let bytes = 0;
    function visit(relative, depth = 0) {
      if (depth > 40 || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw Error('Unsafe qualification input');
      const file = path.resolve(root, relative);
      if (!file.startsWith(root + path.sep)) throw Error('Qualification input outside checkout');
      if (seen.has(file)) return; seen.add(file);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || fs.realpathSync(file) !== file) throw Error('Redirected qualification input');
      if (stat.isDirectory()) { for (const name of fs.readdirSync(file).sort()) visit(path.join(relative, name), depth + 1); return; }
      if (!stat.isFile() || rows.length >= 40000 || (bytes += stat.size) > 6 * 1024 ** 3) throw Error('Qualification input budget exceeded');
      rows.push([relative.replace(/\\/g, '/'), stat.size, fileHash(file)]);
    }
    for (const input of inputs) visit(input);
    rows.sort((a, b) => a[0].localeCompare(b[0], 'en'));
    return sha(JSON.stringify({ state, rows, node: fileHash(runtime), platform: process.platform, arch: process.arch }));
  }
  function save(state) {
    safeCache();
    frozen = { format: 1, version, state, fingerprint: fingerprint(state) };
    write(path.join(directory, 'frozen.json'), frozen);
    return state;
  }
  function restore() {
    safeCache();
    const candidate = read(path.join(directory, 'frozen.json'));
    if (!candidate || candidate.format !== 1 || candidate.version !== version ||
        !/^[a-f0-9]{64}$/.test(candidate.fingerprint || '') || candidate.fingerprint !== fingerprint(candidate.state)) {
      throw Error('Frozen release inputs changed or are missing; a new build is required');
    }
    frozen = candidate; return candidate.state;
  }
  function verify() {
    if (!frozen || fingerprint(frozen.state) !== frozen.fingerprint) throw Error('Release inputs changed during qualification');
  }
  function run(id, command, args, settings = {}) {
    if (!frozen || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error('Frozen qualification context required');
    safeCache(); verify();
    const recipe = sha(JSON.stringify({ command, args, settings }));
    const receiptPath = path.join(directory, id + '.json'), receipt = read(receiptPath);
    const report = options.report || console.log;
    if (receipt?.format === 1 && receipt.ok === true && receipt.fingerprint === frozen.fingerprint && receipt.recipe === recipe) {
      report('RELEASE CHECK ' + id + ': reused verified unchanged inputs');
      return { status: 0, reused: true };
    }
    report('RELEASE CHECK ' + id + ': running');
    const start = Date.now(), result = execute(command, args, settings), elapsedMs = Date.now() - start;
    if (result.status === 0 && !result.error && !result.signal) {
      // A passing child that changed its inputs must not leave reusable evidence,
      // even if someone later restores the original bytes after the final abort.
      verify(); safeCache();
      write(receiptPath, { format: 1, ok: true, fingerprint: frozen.fingerprint, recipe, elapsedMs });
      report('RELEASE CHECK ' + id + ': passed in ' + Math.round(elapsedMs / 1000) + 's');
    } else report('RELEASE CHECK ' + id + ': failed; completed checks retained, retry with --resume');
    return result;
  }
  /**
   * Several independent checks at once. Each keeps its own receipt, so an interrupted or
   * failed group reruns only what did not pass. Output lines carry the check id.
   */
  async function runParallel(list) {
    if (!frozen) throw Error('Frozen qualification context required');
    safeCache(); verify();
    const report = options.report || console.log;
    const spawnChild = options.spawn || require('child_process').spawn;
    const results = await Promise.all(list.map(({ id, command, args, settings = {} }) => new Promise((resolve) => {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw Error('Frozen qualification context required');
      const recipe = sha(JSON.stringify({ command, args, settings }));
      const receiptPath = path.join(directory, id + '.json'), receipt = read(receiptPath);
      if (receipt?.format === 1 && receipt.ok === true && receipt.fingerprint === frozen.fingerprint && receipt.recipe === recipe) {
        report('RELEASE CHECK ' + id + ': reused verified unchanged inputs');
        return resolve({ id, status: 0, reused: true });
      }
      report('RELEASE CHECK ' + id + ': running (parallel)');
      const start = Date.now();
      const { stdio, timeout, ...rest } = settings;
      const child = spawnChild(command, args, { ...rest, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const prefix = (stream, target) => {
        let pending = '';
        stream?.on('data', chunk => {
          const lines = (pending + chunk.toString('utf8')).split(/\r?\n/); pending = lines.pop();
          for (const line of lines) target.write('[' + id + '] ' + line + '\n');
        });
        stream?.on('end', () => { if (pending) target.write('[' + id + '] ' + pending + '\n'); });
      };
      prefix(child.stdout, process.stdout); prefix(child.stderr, process.stderr);
      const timer = timeout ? setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeout) : null;
      let settled = false;
      const finish = (status, error, signal) => {
        if (settled) return; settled = true; if (timer) clearTimeout(timer);
        const elapsedMs = Date.now() - start;
        const ok = status === 0 && !error && !signal;
        report('RELEASE CHECK ' + id + (ok ? ': passed in ' + Math.round(elapsedMs / 1000) + 's'
          : ': failed; completed checks retained, retry with --resume'));
        resolve({ id, status, error, signal, ok, receiptPath, recipe, elapsedMs });
      };
      child.on('error', error => finish(null, error, null));
      child.on('close', (status, signal) => finish(status, null, signal));
    })));
    // Inputs are judged once every sibling has exited: a check still running must not
    // turn a finished one's evidence into an error, and changed inputs void them all.
    verify(); safeCache();
    for (const r of results) {
      if (r.ok) write(r.receiptPath, { format: 1, ok: true, fingerprint: frozen.fingerprint, recipe: r.recipe, elapsedMs: r.elapsedMs });
    }
    return results;
  }
  return { save, restore, verify, run, runParallel };
}
module.exports = { createCheckpoints, fileHash };
