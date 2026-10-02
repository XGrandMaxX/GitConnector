'use strict';

// Explicit, read-only checks. Never launch a chat, change hooks, print auth files, or
// call a paid model. A leftover .codex/.claude directory is NOT installation evidence.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

function createDiagnostics({ setup = require('./agent-setup'), exec = execFile,
  env = process.env, home = os.homedir(), platform = process.platform, timeoutMs = 12000 } = {}) {
  const pending = new Map(); // at most the two fixed provider IDs
  const safeEnv = () => Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)$/i.test(key)));
  const run = (file, args, maxBuffer = 4096) => new Promise(resolve => {
    try { exec(file, args, { windowsHide: true, timeout: 3000, maxBuffer, encoding: 'utf8',
      env: safeEnv(), cwd: home }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || ''),
      timeout: !!(error && error.killed) })); }
    catch { resolve({ ok: false, stdout: '' }); }
  });
  const isFile = async file => {
    try { return (await fs.promises.stat(file)).isFile(); } catch { return false; }
  };
  async function findProgram(id, expired) {
    const folders = [...new Set(String(env.PATH || env.Path || '').split(path.delimiter)
      .filter(value => path.isAbsolute(value.replace(/^"|"$/g, '')))
      .map(value => value.replace(/^"|"$/g, '')))];
    folders.unshift(path.join(home, '.local', 'bin'));
    for (const folder of folders.slice(0, 128)) {
      if (expired()) return { kind: 'unconfirmed', code: 'checkTimeout' };
      const file = path.join(folder, id + (platform === 'win32' ? '.exe' : ''));
      if (await isFile(file)) return { kind: 'cli', file, args: [] };
      // npm shims are not passed through cmd.exe. Launch the known JS entry directly.
      const pkg = id === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
      const entry = path.join(folder, 'node_modules', pkg, id === 'codex' ? 'bin/codex.js' : 'cli.js');
      if (await isFile(entry)) return { kind: 'cli', file: 'node', args: [entry] };
    }
    if (platform !== 'win32') return null;
    const local = env.LOCALAPPDATA || '';
    const names = id === 'codex' ? ['Codex', 'ChatGPT'] : ['Claude'];
    for (const name of names) {
      if (expired()) return { kind: 'unconfirmed', code: 'checkTimeout' };
      const exe = path.join(local, 'Programs', name, name + '.exe');
      if (local && await isFile(exe)) return { kind: 'desktop', file: exe };
    }
    // Microsoft Store installs need not expose a command on PATH. Query package metadata,
    // not the protected WindowsApps directory, and never start the GUI as a "test".
    const ps = path.join(env.SystemRoot || env.SYSTEMROOT || 'C:/Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe');
    const packages = id === 'codex' ? ['*Codex*', '*ChatGPT*'] : ['*Claude*'];
    const discovery = packages.map(needle =>
      `Get-AppxPackage -Name '${needle}' | Select-Object -First 8 -ExpandProperty InstallLocation`).join(';');
    const result = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      discovery + `;Get-Process -Name ${names.join(',')} -ErrorAction SilentlyContinue | Select-Object -First 8 -ExpandProperty Path`], 16384);
    for (const folder of result.stdout.split(/\r?\n/).filter(value => path.isAbsolute(value)).slice(0, 8)) {
      if (folder.trim().toLowerCase().endsWith('.exe') && await isFile(folder.trim())) return { kind: 'desktop', file: folder.trim() };
      for (const name of names) for (const rel of [name + '.exe', 'app/' + name + '.exe']) {
        const exe = path.join(folder.trim(), rel);
        if (await isFile(exe)) return { kind: 'desktop', file: exe };
      }
    }
    if (!result.ok) return { kind: 'unconfirmed', code: result.timeout ? 'checkTimeout' : 'detectionFailed' };
    return null;
  }
  async function perform(id, expired) {
    const checks = [];
    const finish = (code, ok = false, extra = {}) => ({ ok, code, id, checkedAt: Date.now(), checks, ...extra });
    const program = await findProgram(id, expired);
    if (expired()) return finish('checkTimeout');
    if (!program) return finish('programMissing');
    if (program.kind === 'unconfirmed') return finish(program.code);
    if (program.kind === 'cli') {
      const probe = await run(program.file, [...program.args, '--version']);
      if (!probe.ok) return finish(probe.timeout ? 'checkTimeout' : 'programBroken');
    }
    checks.push('program');
    if (expired()) return finish('checkTimeout');
    let node;
    try { node = await setup.statusOfAsync(id); } catch { return finish('configInvalid'); }
    if (expired()) return finish('checkTimeout');
    if (!node.node?.ok) return finish('nodeMissing');
    checks.push('node');
    let config;
    try {
      const st = await fs.promises.stat(node.configPath);
      if (st.size > 2 * 1024 * 1024) return finish('configInvalid');
      config = JSON.parse(await fs.promises.readFile(node.configPath, 'utf8'));
    } catch (error) { return finish(error.code === 'ENOENT' ? 'notConnected' : 'configInvalid'); }
    if (expired()) return finish('checkTimeout');
    if (!node.configured) return finish('notConnected');
    if (!node.complete) return finish('hooksIncomplete');
    const expected = setup.expectedHooks();
    for (const [event, groups] of Object.entries(expected)) {
      const commands = groups.flatMap(group => group.hooks.map(hook => hook.command));
      const actual = (config.hooks?.[event] || []).flatMap(group => group.hooks || []);
      if (!commands.every(command => actual.some(hook => hook.type === 'command' && hook.command === command))) {
        return finish('hookPathMismatch');
      }
    }
    checks.push('hooks');
    // Run the actual external Node used by hooks. Compile the complete installed engine,
    // but don't execute hook commands from user config (which may have arbitrary effects).
    const probeSource = `const fs=require('fs'),path=require('path'),vm=require('vm');
      if(Number(process.versions.node.split('.')[0])<18)process.exit(11);
      const dir=process.argv[1];if(fs.lstatSync(dir).isSymbolicLink())process.exit(12);
      const names=fs.readdirSync(dir).filter(n=>n.endsWith('.js'));
      if(!names.length||names.length>128)process.exit(12);
      for(const n of ['hook-sessionstart.js','hook-pretooluse.js','hook-posttooluse.js','hook-stop.js'])
        if(!names.includes(n))process.exit(12);
      let total=0;for(const n of names){const f=path.join(dir,n),s=fs.lstatSync(f);
        total+=s.size;if(!s.isFile()||s.size>2097152||total>8388608)process.exit(12);
        const source=fs.readFileSync(f,'utf8');new vm.Script(source,{filename:n});
        for(const m of source.matchAll(/require\\(['"](\\.\\/[^'"]+)['"]\\)/g))
          require.resolve(path.resolve(path.dirname(f),m[1]));}`;
    const engine = await run('node', ['-e', probeSource, node.engineDir]);
    if (!engine.ok) return finish(engine.timeout ? 'checkTimeout' : 'engineInvalid');
    checks.push('engine');
    return finish('ready', true, { localOnly: true, kind: program.kind, trustReview: id === 'codex' });
  }
  return { check(id) {
    if (!['claude', 'codex'].includes(id)) return Promise.resolve({ ok: false, code: 'unknownAgent' });
    if (pending.has(id)) return pending.get(id);
    let expired = false, resolve;
    const promise = new Promise(done => { resolve = done; });
    const timer = setTimeout(() => { expired = true; resolve({ ok: false, id, code: 'checkTimeout' }); },
      Math.max(1, Math.min(12000, Number(timeoutMs) || 12000)));
    const complete = result => {
      clearTimeout(timer);
      // Retain a timed-out but still outstanding OS read until it settles, so repeated
      // clicks cannot accumulate hung filesystem jobs. There are only two provider IDs.
      if (pending.get(id) === promise) pending.delete(id);
      resolve(result);
    };
    perform(id, () => expired).then(complete, () => complete({ ok: false, id, code: 'checkFailed' }));
    pending.set(id, promise);
    return promise;
  } };
}
let diagnostics;
module.exports = { createDiagnostics, check: id => (diagnostics ||= createDiagnostics()).check(id) };
