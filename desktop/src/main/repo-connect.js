'use strict';

const fs = require('fs').promises;
const path = require('path');
const git = require('./git-service');
const { cloneTarget, repositoryEnvironment } = require('./repo-clone');
const review = require('./repo-connect-review');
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

async function runProjectGit(folder, args, signal, options = {}) {
  const env = repositoryEnvironment();
  if (options.smudge) env.GIT_LFS_SKIP_SMUDGE = '0';
  const result = await git.runGit(folder, args, { env, signal, input: options.input,
    interactive: true, timeoutMs: args[0] === 'ls-remote' ? 180000 : ['clone', 'checkout-index'].includes(args[0]) ? 900000 : 30000,
    maxBuffer: options.maxBuffer || 65536, rawOutput: options.rawOutput === true });
  if (result.ok) return { ok: true, stdout: result.stdout };
  const errorCode = result.aborted ? 'CANCELLED' : result.timedOut ? 'TIMEOUT'
    : result.tooLarge ? 'TOO_MANY_FILES'
    : /authentication failed|could not read (?:username|password)|permission denied|repository not found|access denied/i.test(result.stderr || '')
      ? 'ACCESS' : 'FAILED';
  return failure(errorCode);
}

function createConnectService({ repoManager, chooseFolder, run = runProjectGit, offline = () => false }) {
  let active = null;
  function dispose(job) {
    if (active === job) active = null;
    clearTimeout(job.timer); job.owner?.removeListener?.('destroyed', job.closed);
    return review.dispose(job.plan).catch(() => {});
  }
  function pending(owner, payload) {
    return active && active.owner === owner && active.id === payload?.id && active.plan?.token === payload?.token && active.awaiting;
  }
  return {
    cancel(owner, id) {
      if (!active || active.owner !== owner || active.id !== id || active.initializing) return failure('NOT_ACTIVE');
      active.controller.abort();
      if (active.awaiting) void dispose(active);
      return { ok: true };
    },
    async file(owner, payload) {
      if (!pending(owner, payload) || active.applying) return failure('PLAN_EXPIRED');
      const job = active;
      if (job.reading) return failure('BUSY');
      job.reading = true;
      try { return { ok: true, data: await review.filePreview(job.plan, payload.index, run, job.controller.signal) }; }
      catch (e) { return failure(e.code === 'INVALID_SELECTION' ? e.code : 'PREVIEW'); }
      finally { job.reading = false; }
    },
    async apply(owner, payload, notify = () => {}) {
      if (!pending(owner, payload) || active.applying) return failure('PLAN_EXPIRED');
      const job = active; job.applying = true; job.awaiting = false; clearTimeout(job.timer);
      try {
        if (offline()) return failure('OFFLINE');
        const result = await review.apply(job.plan, payload, { run, signal: job.controller.signal,
          progress: phase => notify({ id: job.id, phase }),
          validate: async () => {
            if (offline()) throw Object.assign(Error('OFFLINE'), { code: 'OFFLINE' });
            const current = await fs.stat(job.folder);
            if (await fs.realpath(job.selected) !== job.folder || current.dev !== job.identity.dev || current.ino !== job.identity.ino)
              throw Object.assign(Error('FOLDER'), { code: 'FOLDER' });
            const problem = await folderProblem(job.folder);
            if (problem) throw Object.assign(Error(problem), { code: problem });
          },
          initialize: () => { job.initializing = true; notify({ id: job.id, phase: 'initialize' }); },
        });
        const saved = await repoManager.add(job.folder);
        if (!saved?.ok) return { ...failure('REGISTER'), path: job.folder, partial: true, backupPath: job.plan.backupPath };
        notify({ id: job.id, phase: 'done' });
        return result;
      } catch (e) {
        const allowed = ['ACCESS', 'TIMEOUT', 'CANCELLED', 'OFFLINE', 'FOLDER', 'EXISTS', 'NESTED', 'REMOTE_CHANGED',
          'PLAN_STALE', 'INVALID_SELECTION', 'MANY_CONFIRM', 'UNSAFE_PATH', 'ATOMIC_REPLACE_UNAVAILABLE'];
        return { ...failure(e.code === 'EEXIST' ? job.plan.committed ? 'PLAN_STALE' : 'EXISTS' : allowed.includes(e.code) ? e.code : 'FAILED'),
          ...(job.plan.committed ? { partial: true, path: job.folder, backupPath: job.plan.backupPath } : {}) };
      } finally { await dispose(job); }
    },
    async start(owner, payload, notify = () => {}) {
      const remote = cloneTarget(payload?.url);
      if (!remote || typeof payload?.id !== 'string' || !/^[\w-]{1,80}$/.test(payload.id)) return failure('URL');
      if (active) return failure('BUSY');
      if (offline()) return failure('OFFLINE');
      const job = { owner, id: payload.id, initializing: false, controller: new AbortController() };
      active = job;
      const closed = () => { job.controller.abort(); if (job.awaiting) void dispose(job); };
      job.closed = closed;
      const progress = phase => { try { notify({ id: job.id, phase }); } catch { /* renderer closed */ } };
      owner?.once?.('destroyed', closed);
      let folder, createdGit = false;
      try {
        progress('choose');
        const selected = await chooseFolder();
        if (!selected || job.controller.signal.aborted) return failure('CANCELLED');
        folder = await fs.realpath(selected);
        const identity = await fs.stat(folder);
        Object.assign(job, { folder, selected, identity });
        if (!identity.isDirectory()) return failure('FOLDER');
        const problem = await folderProblem(folder);
        if (problem) return failure(problem);
        progress('connect');
        const checked = await run(folder, ['ls-remote', '--', remote.url], job.controller.signal);
        if (!checked.ok) return checked;
        if (String(checked.stdout || '').trim()) {
          job.plan = await review.prepare({ folder, url: remote.url, run, signal: job.controller.signal, progress });
          if (job.controller.signal.aborted) return failure('CANCELLED');
          job.awaiting = true;
          job.timer = setTimeout(() => { job.controller.abort(); void dispose(job); }, 10 * 60 * 1000);
          job.timer.unref?.();
          return { ok: false, review: review.publicPlan(job.plan), path: folder };
        }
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
        const allowed = ['ACCESS', 'TIMEOUT', 'CANCELLED', 'UNSAFE_PATH', 'TOO_MANY_FILES', 'PLAN_STALE', 'REMOTE_BRANCH'];
        return { ...failure(error.code === 'EEXIST' ? 'EXISTS' : allowed.includes(error.code) ? error.code : 'FAILED'),
          ...(createdGit ? { path: folder, partial: true } : {}) };
      } finally { if (!job.awaiting) await dispose(job); }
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
  for (const [channel, method] of [['repos:connectApply', 'apply'], ['repos:connectFile', 'file']]) {
    ipcMain.handle(channel, async (event, payload) => {
      if (!isTrustedSender(event)) return { ok: false, error: 'Untrusted renderer' };
      const leave = enter();
      if (!leave) return { ok: true, data: failure('BUSY') };
      try { return { ok: true, data: await service[method](event.sender, payload,
        item => { if (!event.sender.isDestroyed()) event.sender.send('repos:connectProgress', item); }) }; }
      finally { leave(); }
    });
  }
}

module.exports = { createConnectService, registerConnectIpc, runProjectGit };
