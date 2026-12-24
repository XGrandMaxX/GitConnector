#!/usr/bin/env node
'use strict';

// Real PostToolUse profiling/regression fixture. Only local repositories are used.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const workspace = path.resolve(__dirname, '../..');

if (process.argv.includes('--child')) {
  const originalSpawnSync = cp.spawnSync;
  const git = new Map();
  const phases = new Map();
  const started = performance.now();
  cp.spawnSync = (command, args, options) => {
    const at = performance.now();
    const result = originalSpawnSync(command, args, options);
    if (command === 'git') {
      const argv = args.slice();
      while (argv[0] === '-c') argv.splice(0, 2);
      const key = argv[0] + (['cat-file', 'hash-object', 'rev-parse'].includes(argv[0]) ? ' ' + argv[1] : '');
      const row = git.get(key) || { calls: 0, ms: 0 };
      row.calls++; row.ms += performance.now() - at; git.set(key, row);
    }
    return result;
  };
  function trace(object, method) {
    const original = object[method];
    object[method] = function (...args) {
      const at = performance.now();
      try { return original.apply(this, args); }
      finally {
        const row = phases.get(method) || { calls: 0, ms: 0 };
        row.calls++; row.ms += performance.now() - at; phases.set(method, row);
      }
    };
  }
  const H = require('../../scripts/hook-common');
  const { GitStore } = require('../../scripts/gitstore');
  trace(H, 'activeContext'); trace(H, 'targetRepoRels');
  trace(H.locks, 'gcPrecomp'); trace(H.locks, 'makeClaimRecord');
  trace(GitStore.prototype, 'write'); trace(GitStore.prototype, '_snapshot');
  process.on('exit', () => {
    const rows = (entries) => Object.fromEntries([...entries].map(([key, row]) =>
      [key, { calls: row.calls, ms: Math.round(row.ms) }]));
    console.error('HOOK_PROFILE ' + JSON.stringify({ ms: Math.round(performance.now() - started), git: rows(git), phases: rows(phases) }));
  });
  require('../../scripts/hook-posttooluse').main();
} else {
  const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(workspace, '.cache'));
  fs.mkdirSync(cache, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(cache, 'hook-batch-'));
  const savedEnvironment = {};
  for (const key of ['TEMP', 'TMP', 'TMPDIR', 'GIT_CEILING_DIRECTORIES', 'GIT_ALLOW_PROTOCOL']) {
    savedEnvironment[key] = process.env[key];
  }
  Object.assign(process.env, {
    TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    GIT_CEILING_DIRECTORIES: temporary, GIT_ALLOW_PROTOCOL: 'file',
  });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  const config = require('../../scripts/config');
  const { GitStore } = require('../../scripts/gitstore');
  const locks = require('../../scripts/locks');
  function git(repo, args) {
    const result = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, env });
    assert.strictEqual(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  try {
    const profiles = [];
    for (const count of [30, 300]) {
      const repo = path.join(temporary, 'repo-' + count);
      git(temporary, ['init', '-q', '-b', 'main', repo]);
      git(repo, ['config', 'user.name', 'hook-batch']);
      git(repo, ['config', 'user.email', 'hook-batch@test.invalid']);
      git(repo, ['config', 'core.logAllRefUpdates', 'always']);
      git(repo, ['commit', '--allow-empty', '-qm', 'seed']);
      git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      const cfg = { ...config.defaults(repo, { lazy: true }), owner: 'hook-batch#1', integrationBranch: 'main' };
      config.saveConfig(repo, cfg);
      const store = locks.attachIndex(new GitStore(repo, cfg));
      store.ensureBranch({ allowFetch: false });
      const names = Array.from({ length: count }, (_, i) => `Assets/Batch/Item-${String(i).padStart(3, '0')}.asset`);
      fs.mkdirSync(path.join(repo, 'Assets/Batch'), { recursive: true });
      for (const [i, relative] of names.entries()) fs.writeFileSync(path.join(repo, relative), `value: ${i}\n`);
      const payload = {
        session_id: 'batch-profile', tool_use_id: 'batch-' + count, hook_event_name: 'PostToolUse',
        tool_name: 'apply_patch', cwd: repo, tool_response: 'Done!',
        tool_input: { command: '*** Begin Patch\n' + names.map((relative, i) =>
          `*** Add File: ${relative}\n+value: ${i}\n`).join('') + '*** End Patch' },
      };
      // One snapshot commit per write: the lock list keeps no reference journal.
      const snapshots = () => git(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)']).split('\n').filter(type => type === 'commit').length;
      const before = snapshots();
      const result = cp.spawnSync(process.execPath, [__filename, '--child'], {
        cwd: repo, input: JSON.stringify(payload), env, encoding: 'utf8', windowsHide: true,
        timeout: 120000, maxBuffer: 256 * 1024,
      });
      assert.strictEqual(result.status, 0, result.stderr);
      const line = result.stderr.split(/\r?\n/).find((text) => text.startsWith('HOOK_PROFILE '));
      assert(line, 'child did not complete its profile');
      const profile = JSON.parse(line.slice('HOOK_PROFILE '.length));
      const totalGit = Object.values(profile.git).reduce((n, row) => n + row.calls, 0);
      profiles.push({ count, totalGit, ...profile });
      console.log(JSON.stringify({ count, totalGit, ...profile }));
      const after = snapshots();
      assert.strictEqual(after, before + 1, 'one batch must move the registry exactly once');
      for (const relative of [names[0], names[Math.floor(count / 2)], names[count - 1]]) {
        assert.strictEqual(locks.classify(store, cfg, relative, repo).state, 'self', 'all batch endpoints must be claimed');
      }
    }
    if (!process.argv.includes('--diagnose')) {
      assert(profiles[1].totalGit <= profiles[0].totalGit + 8,
        '300 targets must not add per-target Git subprocesses');
      assert(profiles[1].ms < 12000, '300-target PostToolUse batch exceeded its 12-second hook budget');
    }
    console.log('HOOK BATCH: PASS (two real batches, intact claims and one ref update each)');
  } finally {
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (!path.resolve(temporary).startsWith(cache + path.sep)) throw new Error('Unsafe fixture cleanup');
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
