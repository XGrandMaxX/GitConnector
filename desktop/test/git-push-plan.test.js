'use strict';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), crypto = require('crypto');
const { createPushPlan, STOCK_LFS_HOOK_SHA256, HOOK_LIMIT } = require('../src/main/git-push-plan');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const source = 'a'.repeat(40), url = 'https://example.invalid/demo.git';
const options = { branch: 'main', remote: 'origin', lfsProof: { source, url, tags: null, lfsObjectsVerified: true } };
const evidence = { source, urls: [url] };
(async () => {
  const hook = path.resolve(os.tmpdir(), 'push-plan-hooks/pre-push');
  let reads = 0, shape = 'absent';
  const absent = createPushPlan({
    runGit: async (_repo, args) => ({ ok: true, stdout: args[0] === 'rev-parse' ? hook : args[0] === 'config' ? 'remote.origin.url\n' + url + '\0remote.origin.fetch\n+refs/heads/*:refs/remotes/origin/*\0' : '' }),
    lstat: async () => {
      if (shape === 'absent') throw Object.assign(Error('fixture'), { code: 'ENOENT' });
      return { isFile: () => true, isSymbolicLink: () => shape === 'link', size: shape === 'huge' ? HOOK_LIMIT + 1 : 30 };
    }, realpath: async value => value,
    readFile: async () => { reads++; return Buffer.from('#!/bin/sh\necho custom\n'); },
  });
  const plan = await absent.plan('fixture', options, evidence);
  check(plan.fastPath && plan.remote === url && plan.refspec === source + ':refs/heads/main', 'complete proof pins source and destination URL without mutable branch names');
  check(plan.trackingRef === 'refs/remotes/origin/main', 'the caller receives the exact configured tracking destination');
  check(plan.env.GIT_LFS_SKIP_PUSH === '1' && !plan.stockHook && reads === 0, 'an absent hook needs no script read or hook bypass');
  const relative = { ...options, lfsProof: { ...options.lfsProof, url: 'backup' } };
  check(await absent.plan('fixture', relative, { source, urls: ['backup'] }) === null, 'relative URL cannot be reinterpreted as another named remote');
  for (const target of ['file:///D:/Projects/Demo/server.git', 'git@example.invalid:demo.git', 'ssh://git@example.invalid/demo.git']) {
    check((await absent.plan('fixture', { ...options, lfsProof: { ...options.lfsProof, url: target } }, { source, urls: [target] }))?.remote === target, 'explicit file and SSH targets preserve the pinned route');
  }
  for (const option of ['tags', 'mergeRequest', 'setUpstream', 'force']) check(await absent.plan('fixture', { ...options, [option]: true }, evidence) === null, 'special push variant keeps native behavior: ' + option);
  for (const changed of [
    { ...options, lfsProof: { ...options.lfsProof, lfsObjectsVerified: false } },
    { ...options, lfsProof: { ...options.lfsProof, source: 'b'.repeat(40) } },
    { ...options, lfsProof: { ...options.lfsProof, url: 'https://example.invalid/other.git' } },
    { ...options, lfsProof: { ...options.lfsProof, tags: '' } },
  ]) check(await absent.plan('fixture', changed, evidence) === null, 'incomplete or changed proof cannot skip native LFS');
  check(await absent.plan('fixture', options, { ...evidence, urls: [url, url] }) === null, 'multiple push destinations keep native behavior');
  for (shape of ['link', 'huge', 'custom']) check(await absent.plan('fixture', options, evidence) === null, 'unrecognized hook keeps native behavior: ' + shape);
  check(reads === 1, 'links and oversized scripts are not read');

  const parent = path.resolve(os.tmpdir()), directory = fs.mkdtempSync(path.join(parent, 'push-plan-real-'));
  const repo = path.join(directory, 'repo'), remote = path.join(directory, 'remote.git'); fs.mkdirSync(repo); fs.mkdirSync(remote);
  const native = (cwd, args, env) => cp.spawnSync('git', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024 });
  const git = (cwd, args) => { const result = native(cwd, args); assert.equal(result.status, 0, 'fixture Git operation failed'); return result.stdout.trim(); };
  try {
    git(remote, ['init', '--bare', '-q']); git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Demo']); git(repo, ['config', 'user.email', 'demo@example.test']);
    fs.writeFileSync(path.join(repo, 'demo.txt'), 'base\n'); git(repo, ['add', 'demo.txt']); git(repo, ['commit', '-qm', 'fixture']); git(repo, ['remote', 'add', 'origin', remote]);
    git(repo, ['lfs', 'install', '--local']);
    const generated = fs.readFileSync(path.join(repo, '.git/hooks/pre-push'));
    check(crypto.createHash('sha256').update(generated.toString().replace(/\r\n/g, '\n')).digest('hex') === STOCK_LFS_HOOK_SHA256, 'trusted git lfs install generates the exact recognized stock hook');
    const planner = createPushPlan({ runGit: async (cwd, args) => { const result = native(cwd, args); return { ok: result.status === 0, stdout: result.stdout.trim() }; } });
    const actualSource = git(repo, ['rev-parse', 'HEAD']), actualOptions = { branch: 'main', lfsProof: { source: actualSource, url: remote, tags: null, lfsObjectsVerified: true } };
    const actual = await planner.plan(repo, actualOptions, { source: actualSource, urls: [remote] });
    check(actual?.stockHook === true && actual.fastPath, 'the actual generated stock hook permits the pinned fast path');
    git(repo, ['config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main']);
    check((await planner.plan(repo, actualOptions, { source: actualSource, urls: [remote] }))?.trackingRef === 'refs/remotes/origin/main', 'a canonical single-branch clone exposes the same tracking destination');
    git(repo, ['config', '--add', 'remote.origin.fetch', '^refs/heads/private']);
    check(await planner.plan(repo, actualOptions, { source: actualSource, urls: [remote] }) === null, 'negative or ambiguous fetch mappings preserve native tracking behavior');
    git(repo, ['config', '--unset-all', 'remote.origin.fetch']);
    git(repo, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    const pushed = native(repo, ['push', actual.remote, actual.refspec], { ...actual.env, GIT_TRACE: '1' });
    check(pushed.status === 0 && /hooks[\\/]pre-push/.test(pushed.stderr) && !/--no-verify/.test(pushed.stderr), 'native push still executes its stock pre-push hook');
    check(git(remote, ['rev-parse', 'refs/heads/main']) === actualSource, 'native pinned push publishes the inspected source');
    for (const [key, value] of [['push.followTags', 'true'], ['push.recurseSubmodules', 'on-demand'], ['submodule.recurse', 'true']]) {
      git(repo, ['config', key, value]);
      check(await planner.plan(repo, actualOptions, { source: actualSource, urls: [remote] }) === null, 'implicit publication outside the inspected branch keeps native LFS: ' + key);
      git(repo, ['config', '--unset', key]);
    }
    git(repo, ['config', 'remote.origin.pushOption', 'custom-policy']);
    check(await planner.plan(repo, actualOptions, { source: actualSource, urls: [remote] }) === null, 'named-remote push policies preserve the original transport path');
    git(repo, ['config', '--unset', 'remote.origin.pushOption']);
    fs.writeFileSync(path.join(repo, '.git/hooks/pre-push'), '#!/bin/sh\necho custom-policy-denied >&2\nexit 1\n');
    fs.writeFileSync(path.join(repo, 'demo.txt'), 'next\n'); git(repo, ['add', 'demo.txt']); git(repo, ['commit', '-qm', 'next fixture']);
    const next = git(repo, ['rev-parse', 'HEAD']);
    check(await planner.plan(repo, { ...actualOptions, lfsProof: { ...actualOptions.lfsProof, source: next } }, { source: next, urls: [remote] }) === null, 'a custom policy hook declines fast-path optimization');
    const denied = native(repo, ['push', 'origin', 'main']);
    check(denied.status !== 0 && /custom-policy-denied/.test(denied.stderr) && git(remote, ['rev-parse', 'refs/heads/main']) === actualSource, 'native custom denial still blocks publication without changing the server');
  } finally {
    if (path.dirname(path.resolve(directory)) !== parent || fs.lstatSync(directory).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  console.log('PUSH PLAN: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
