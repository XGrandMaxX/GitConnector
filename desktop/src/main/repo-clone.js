'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const git = require('./git-service');
const { parse } = require('./git-progress');
const { gitCommand } = require('./git-runtime');

// Accept repository addresses, never local paths, helper commands or embedded tokens.
function cloneTarget(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\s\x00-\x1f\x7f\\]/.test(value)) return null;
  let url;
  try {
    const scp = /^git@([a-z0-9.-]+):(.+)$/i.exec(value);
    url = new URL(scp ? `ssh://git@${scp[1]}/${scp[2]}` : value);
    if (!['https:', 'ssh:'].includes(url.protocol) || !url.hostname || url.password ||
        (url.username && !(url.protocol === 'ssh:' && url.username === 'git')) || url.search || url.hash) return null;
    // URL normalisation must not silently reinterpret a web page or traversal.
    const rawPath = scp ? scp[2] : value.replace(/^[a-z]+:\/\/[^/]+\//i, '');
    if (rawPath.split('/').some(x => ['.', '..'].includes(x) || x === '-')) return null;
    const parts = url.pathname.replace(/^\/|\/$/g, '').split('/');
    if (parts.length < 2 || parts.some(x => !/^[\w.-]+$/.test(x))) return null;
    const name = parts.at(-1).replace(/\.git$/i, '');
    if (!name || name.length > 120 || /[. ]$/.test(name) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) return null;
    return { url: url.href.replace(/\/$/, ''), name };
  } catch { return null; }
}

// Keep ambient repository/config overrides out of native project setup.
function repositoryEnvironment() {
  const env = git.gitEnvironment({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'true',
    LC_ALL: 'C', LANG: 'C', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GCM_TRACE: '0', GCM_TRACE_SECRETS: '0' });
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|TRACE.*|CURL_VERBOSE)$/i.test(key)) delete env[key];
  }
  env.GIT_ALLOW_PROTOCOL = 'https:ssh';
  return env;
}

// Stream counters only. Neither credentials nor arbitrary Git stderr reach IPC/logs.
function runClone(parent, target, address, signal, progress, timeoutMs = 60 * 60 * 1000) {
  return new Promise(resolve => {
    const env = repositoryEnvironment();
    const args = ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
      'clone', '--progress', '--template=', '--', address, target];
    let control, settled = false, diagnostic = '', last = '', lastAt = 0;
    const child = spawn(gitCommand(), args, { cwd: parent, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = async code => {
      if (settled) return;
      settled = true;
      control?.cleanup();
      await control?.waitForKill();
      const errorCode = control?.reason() === 'abort' ? 'CANCELLED' : control?.reason() === 'timeout' ? 'TIMEOUT'
        : code === 0 ? null : /authentication failed|could not read (?:username|password)|permission denied|repository not found|not found|access denied/i.test(diagnostic) ? 'ACCESS' : 'FAILED';
      resolve(errorCode ? { ok: false, errorCode } : { ok: true });
    };
    control = git.controlProcess(child, { signal, timeoutMs });
    for (const stream of [child.stdout, child.stderr]) {
      let carry = '';
      stream.on('data', chunk => {
        diagnostic = (diagnostic + chunk.toString()).slice(-8192);
        const lines = (carry + chunk.toString()).split(/[\r\n]/);
        carry = lines.pop().slice(-1024);
        for (const line of lines) {
          const item = parse(line);
          if (!item) continue;
          const key = `${item.phase}:${item.percent}`, now = Date.now();
          if (last === key || (now - lastAt < 100 && item.percent !== 100)) continue;
          last = key; lastAt = now; progress(item);
        }
      });
    }
    child.once('error', () => finish(1));
    child.once('close', code => finish(code));
  });
}

function createCloneService({ repoManager, chooseParent, run = runClone, offline = () => false }) {
  let active = null;
  const failure = errorCode => ({ ok: false, errorCode });
  return {
    cancel(owner, id) {
      if (!active || active.owner !== owner || active.id !== id) return failure('NOT_ACTIVE');
      active.controller.abort();
      return { ok: true };
    },
    async start(owner, payload, notify = () => {}) {
      const { url, id } = payload && typeof payload === 'object' ? payload : {};
      const remote = cloneTarget(url);
      if (!remote || typeof id !== 'string' || !/^[\w-]{1,80}$/.test(id)) return failure('URL');
      if (active) return failure('BUSY');
      if (offline()) return failure('OFFLINE');
      const job = { owner, id, controller: new AbortController() };
      active = job;
      const progress = item => { try { notify({ id, ...item }); } catch { /* closed renderer */ } };
      let target;
      const closed = () => job.controller.abort();
      owner?.once?.('destroyed', closed);
      try {
        progress({ phase: 'choose' });
        const selected = await chooseParent(remote.name);
        if (!selected || job.controller.signal.aborted) return failure('CANCELLED');
        if (offline()) return failure('OFFLINE');
        const parent = await fs.promises.realpath(selected);
        if (!(await fs.promises.stat(parent)).isDirectory()) return failure('FOLDER');
        target = path.join(parent, remote.name);
        // Atomic reservation. Refuse even an empty existing directory; never overwrite
        // or recursively delete a destination, including after cancellation/failure.
        try { await fs.promises.mkdir(target); }
        catch (err) { return failure(err.code === 'EEXIST' ? 'EXISTS' : 'FOLDER'); }
        progress({ phase: 'connect', path: target });
        const result = await run(parent, target, remote.url, job.controller.signal, progress);
        if (!result.ok) return { ...result, path: target, partial: true };
        const saved = await repoManager.add(target);
        if (!saved?.ok) return { ...failure('REGISTER'), path: target, partial: true };
        progress({ phase: 'done', percent: 100 });
        return { ok: true, path: target };
      } catch { return { ...failure('FAILED'), ...(target ? { path: target, partial: true } : {}) }; }
      finally { owner?.removeListener?.('destroyed', closed); if (active === job) active = null; }
    },
  };
}

function registerCloneIpc(ipcMain, { repoManager, isTrustedSender, chooseParent, enter, offline, run }) {
  const service = createCloneService({ repoManager, chooseParent, offline, run });
  ipcMain.handle('repos:clone', async (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted renderer' };
    const leave = enter();
    if (!leave) return { ok: true, data: { ok: false, errorCode: 'BUSY' } };
    try { return { ok: true, data: await service.start(event.sender, payload,
      item => { if (!event.sender.isDestroyed()) event.sender.send('repos:cloneProgress', item); }) }; }
    finally { leave(); }
  });
  ipcMain.handle('repos:cancelClone', (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted renderer' };
    return { ok: true, data: service.cancel(event.sender, payload?.id) };
  });
}

module.exports = { cloneTarget, repositoryEnvironment, runClone, createCloneService, registerCloneIpc };
