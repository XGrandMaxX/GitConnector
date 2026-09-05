#!/usr/bin/env node
'use strict';

// Read-only A/B benchmark. No fetch, checkout, index refresh, or repository config
// writes. Alternating warmed samples reduce Windows disk/Defender startup bias.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const cp = require('child_process');
const { Worker } = require('worker_threads');
const originalExecFile = cp.execFile;
const originalSpawnSync = cp.spawnSync;
let launches = 0;
cp.execFile = (...args) => { if (args[0] === 'git') launches++; return originalExecFile(...args); };
cp.spawnSync = (...args) => { if (args[0] === 'git') launches++; return originalSpawnSync(...args); };
const workspace = path.resolve(__dirname, '../..');
const argv = process.argv.slice(2);
function option(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
}
const repo = path.resolve(option('--repo', workspace));
const revision = option('--baseline', 'HEAD');
const samples = Math.min(20, Math.max(3, Number(option('--samples', '5')) || 5));
function baselineFile(relative) {
  const result = originalSpawnSync('git', ['show', `${revision}:${relative}`], {
    cwd: workspace, windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 10000,
  });
  if (result.status !== 0) throw new Error(`Cannot read baseline source ${relative}`);
  const filename = path.resolve(workspace, relative);
  const instance = new Module(filename + '.benchmark-baseline', module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(path.dirname(filename));
  instance._compile(result.stdout, filename);
  return instance.exports;
}
function stats(rows) {
  const ms = rows.map((row) => row.ms).sort((a, b) => a - b);
  return {
    medianMs: ms[Math.floor(ms.length / 2)], minMs: ms[0], maxMs: ms[ms.length - 1],
    gitProcesses: [...new Set(rows.map((row) => row.launches))],
  };
}
async function measure(fn) {
  launches = 0;
  const start = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - start), launches, value };
}
async function main() {
  if (!fs.existsSync(repo)) throw new Error('Repository directory does not exist');
  const prior = baselineFile('desktop/src/main/git-service.js');
  const current = require('../src/main/git-service');
  const beforeConfig = baselineFile('scripts/config.js');
  const afterConfig = require('../../scripts/config');
  const jobs = ['statusAndBranch', 'branches', 'log'].map((op) => ({
    op, before: () => prior[op](repo), after: () => current[op](repo),
  }));
  if (afterConfig.isInitialized(repo)) jobs.push({
    op: 'loadConfig',
    before: () => { beforeConfig.invalidateConfig(repo); return beforeConfig.loadConfig(repo); },
    after: () => { afterConfig.invalidateConfig(repo); return afterConfig.loadConfig(repo); },
  });
  for (const job of jobs) {
    await job.before(); await job.after();
    const rows = { before: [], after: [] };
    for (let i = 0; i < samples; i++) {
      for (const side of i % 2 ? ['after', 'before'] : ['before', 'after']) {
        const row = await measure(job[side]);
        // Retain only measurement metadata, never status paths or commit content.
        rows[side].push({ ms: row.ms, launches: row.launches });
      }
    }
    console.log(JSON.stringify({ repo, baseline: revision, op: job.op, samples, before: stats(rows.before), after: stats(rows.after) }));
  }
  if (argv.includes('--overview')) {
    const { LockService } = require('../src/main/lock-service');
    const worker = new Worker(path.join(__dirname, 'fixtures/readonly-coordination-benchmark.js'), {
      workerData: { core: path.resolve(__dirname, '../src/main/lock-core.js') },
    });
    let sequence = 0;
    const pending = new Map();
    worker.on('message', ({ id, data, error }) => {
      const request = pending.get(id); pending.delete(id);
      if (error) request.reject(new Error(error)); else request.resolve(data);
    });
    worker.on('error', (error) => { for (const request of pending.values()) request.reject(error); pending.clear(); });
    const call = (op) => new Promise((resolve, reject) => {
      const id = ++sequence; pending.set(id, { resolve, reject }); worker.postMessage({ id, op, repo });
    });
    const saved = { summary: LockService.summary, lockMap: LockService.lockMap };
    LockService.summary = () => call('summary');
    LockService.lockMap = () => call('lockMap');
    const handlers = new Map();
    require('../src/main/ipc').registerIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
      repoManager: { repos: [{ path: repo, name: 'read-only benchmark' }] }, isTrustedSender: () => true,
    });
    try {
      const rows = [];
      for (let i = 0; i <= samples; i++) {
        const row = await measure(async () => {
          const [overview] = await Promise.all([
            handlers.get('repo:overview')({}, { repo }), current.branches(repo), current.log(repo),
          ]);
          if (!overview.ok) throw new Error(overview.error);
        });
        if (i === 0) console.log(JSON.stringify({ repo, op: 'fullOverviewBranchesHistory-firstWorker', ms: row.ms }));
        else rows.push(row);
      }
      console.log(JSON.stringify({ repo, op: 'fullOverviewBranchesHistory-warm', samples, after: stats(rows) }));
    } finally {
      Object.assign(LockService, saved);
      await worker.terminate();
    }
  }
}
main().catch((error) => { console.error(error.message); process.exitCode = 1; });
