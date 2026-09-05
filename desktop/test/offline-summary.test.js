#!/usr/bin/env node
'use strict';

// Isolate the timing-sensitive services-suite case from concurrent release builds.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const originalSpawnSync = cp.spawnSync;
let measuring = false;
let calls = 0;
let networkCalls = 0;
cp.spawnSync = (command, args, options) => {
  if (measuring && command === 'git') {
    calls++;
    const argv = args.slice();
    while (argv[0] === '-c') argv.splice(0, 2);
    if (['fetch', 'push', 'pull', 'ls-remote', 'clone'].includes(argv[0])) {
      networkCalls++;
      throw new Error('Offline summary attempted a network command');
    }
  }
  return originalSpawnSync(command, args, options);
};
const { core } = require('../src/main/lock-core');
const cache = path.resolve(__dirname, '../../.cache');
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'offline-summary-'));
const saved = {};
for (const key of ['TEMP', 'TMP', 'TMPDIR', 'GIT_CEILING_DIRECTORIES', 'GIT_ALLOW_PROTOCOL']) saved[key] = process.env[key];
Object.assign(process.env, { TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  GIT_CEILING_DIRECTORIES: temporary, GIT_ALLOW_PROTOCOL: 'file' });
function git(repo, args) {
  const result = originalSpawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.strictEqual(result.status, 0, result.stderr);
}
try {
  for (let i = 0; i < 3; i++) {
    const repo = path.join(temporary, 'repo-' + i);
    git(temporary, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.name', 'offline-summary']);
    git(repo, ['config', 'user.email', 'offline-summary@test.invalid']);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'seed']);
    git(repo, ['remote', 'add', 'origin', 'https://example.invalid/nope.git']);
    core.init(repo);
    git(repo, ['update-ref', '-d', 'refs/claude-connector/registry']);
    calls = 0; networkCalls = 0; measuring = true;
    const started = performance.now();
    let summary;
    try { summary = core.summary(repo); }
    finally { measuring = false; }
    const ms = Math.round(performance.now() - started);
    assert(summary.initialized && !(summary.others || []).length, 'expected a real empty coordination view');
    assert.strictEqual(networkCalls, 0, 'offline reads must never try Git network commands');
    console.log(`OFFLINE SUMMARY ${i + 1}: ${ms}ms, ${calls} local Git processes, 0 network commands`);
    assert(ms < 2000, 'fresh missing-registry summary exceeded the existing 2-second services threshold');
  }
  console.log('OFFLINE SUMMARY: PASS (3 fresh repositories; HTTPS transport hard-blocked)');
} finally {
  measuring = false;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  if (!path.resolve(temporary).startsWith(cache + path.sep)) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
