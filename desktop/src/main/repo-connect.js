'use strict';

const fs = require('fs').promises;
const path = require('path');
const git = require('./git-service');
const { cloneTarget, repositoryEnvironment } = require('./repo-clone');
const failure = errorCode => ({ ok: false, errorCode });

async function folderProblem(folder) {
  if (path.dirname(folder) === folder) return 'FOLDER';
  for (let directory = folder; ; directory = path.dirname(directory)) {
    try {
      await fs.lstat(path.join(directory, '.git'));
      return directory === folder ? 'EXISTS' : 'NESTED';
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try {
      const [head, config, objects] = await Promise.all(['HEAD', 'config', 'objects'].map(name => fs.lstat(path.join(directory, name))));
      if (head.isFile() && config.isFile() && (objects.isDirectory() || objects.isSymbolicLink())) {
        return directory === folder ? 'EXISTS' : 'NESTED';
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (path.dirname(directory) === directory) return null;
  }
}

async function runProjectGit(folder, args, signal) {
  const result = await git.runGit(folder, args, { env: repositoryEnvironment(), signal,
    interactive: true, timeoutMs: args[0] === 'ls-remote' ? 180000 : 30000, maxBuffer: 65536 });
  if (result.ok) return { ok: true, stdout: result.stdout };
  const errorCode = result.aborted ? 'CANCELLED' : result.timedOut ? 'TIMEOUT'
    : args[0] === 'ls-remote' && result.tooLarge ? 'REMOTE_NOT_EMPTY'
    : /authentication failed|could not read (?:username|password)|permission denied|repository not found|access denied/i.test(result.stderr || '')
      ? 'ACCESS' : 'FAILED';
  return failure(errorCode);
}

function createConnectService({ repoManager, chooseFolder, run = runProjectGit, offline = () => false }) {
  let active = null;
  return {
    cancel(owner, id) {
      if (!active || active.owner !== owner || active.id !== id || active.initializing) return failure('NOT_ACTIVE');
      active.controller.abort();
      return { ok: true };
    },
    async start(owner, payload, notify = () => {}) {
      const remote = cloneTarget(payload?.url);
      if (!remote || typeof payload?.id !== 'string' || !/^[\w-]{1,80}$/.test(payload.id)) return failure('URL');
      if (active) return failure('BUSY');
      if (offline()) return failure('OFFLINE');
      const job = { owner, id: payload.id, initializing: false, controller: new AbortController() };
      active = job;
      const closed = () => job.controller.abort();
      const progress = phase => { try { notify({ id: job.id, phase }); } catch { /* renderer closed */ } };
      owner?.once?.('destroyed', closed);
      let folder, createdGit = false;
      try {
        progress('choose');
        const selected = await chooseFolder();
        if (!selected || job.controller.signal.aborted) return failure('CANCELLED');
        folder = await fs.realpath(selected);
        const identity = await fs.stat(folder);
        if (!identity.isDirectory()) return failure('FOLDER');
        const problem = await folderProblem(folder);
        if (problem) return failure(problem);
        progress('connect');
        const checked = await run(folder, ['ls-remote', '--', remote.url], job.controller.signal);
        if (!checked.ok) return checked;
        if (String(checked.stdout || '').trim()) return failure('REMOTE_NOT_EMPTY');
        if (job.controller.signal.aborted) return failure('CANCELLED');
        if (offline()) return failure('OFFLINE');
        const current = await fs.stat(folder);
        if (await fs.realpath(selected) !== folder || current.dev !== identity.dev || current.ino !== identity.ino) return failure('FOLDER');
        const changed = await folderProblem(folder);
        if (changed) return failure(changed);
        // Reserve only .git. Existing project files are never checked out, staged,
        // committed or removed. An external initializer wins an EEXIST race.
        job.initializing = true;
        await fs.mkdir(path.join(folder, '.git'));
        createdGit = true;
        progress('initialize');
        // Finish this short local transaction even if the renderer closes. Safe
        // quit waits for it, and cancellation remains available before reservation.
        const commands = [
          ['init', '--template=', '--initial-branch=main', '--', folder],
          ['remote', 'add', 'origin', remote.url],
          ['config', '--local', 'branch.main.remote', 'origin'],
          ['config', '--local', 'branch.main.merge', 'refs/heads/main'],
        ];
        for (const args of commands) {
          const result = await run(folder, args);
          if (!result.ok) return { ...result, path: folder, partial: true };
        }
        const saved = await repoManager.add(folder);
        if (!saved?.ok) return { ...failure('REGISTER'), path: folder, partial: true };
        progress('done');
        return { ok: true, path: folder };
      } catch (error) {
        return { ...failure(error.code === 'EEXIST' ? 'EXISTS' : 'FAILED'),
          ...(createdGit ? { path: folder, partial: true } : {}) };
      } finally { owner?.removeListener?.('destroyed', closed); if (active === job) active = null; }
    },
  };
}

function registerConnectIpc(ipcMain, { repoManager, chooseFolder, isTrustedSender, enter, offline, run }) {
  const service = createConnectService({ repoManager, chooseFolder, offline, run });
  ipcMain.handle('repos:connect', async (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted renderer' };
    const leave = enter();
    if (!leave) return { ok: true, data: failure('BUSY') };
    try { return { ok: true, data: await service.start(event.sender, payload,
      item => { if (!event.sender.isDestroyed()) event.sender.send('repos:connectProgress', item); }) }; }
    finally { leave(); }
  });
  ipcMain.handle('repos:cancelConnect', (event, payload) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted renderer' };
    return { ok: true, data: service.cancel(event.sender, payload?.id) };
  });
}

module.exports = { createConnectService, registerConnectIpc, runProjectGit };
