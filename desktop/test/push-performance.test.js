'use strict';
// A local Git+LFS server exercises the public service path, including verified
// publication, tracking counters, policy hooks, Fetch and fast-forward Pull.
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), vm = require('vm');
const svc = require('../src/main/git-service');
const { createLargeFiles } = require('../src/main/git-large-files');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const parent = path.resolve(os.tmpdir()), directory = fs.mkdtempSync(path.join(parent, 'push-performance-'));
const repo = path.join(directory, 'source'), remote = path.join(directory, 'server.git'), peer = path.join(directory, 'peer');
fs.mkdirSync(repo); fs.mkdirSync(remote);
function git(cwd, args) {
  const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 256 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0, 'fixture Git operation failed'); return result.stdout.trim();
}
(async () => {
  const originalSkip = process.env.GIT_LFS_SKIP_PUSH;
  try {
    git(remote, ['init', '--bare', '-q']); git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Demo']); git(repo, ['config', 'user.email', 'demo@example.test']);
    git(repo, ['config', 'core.autocrlf', 'false']); git(repo, ['lfs', 'install', '--local']);
    fs.writeFileSync(path.join(repo, 'demo.txt'), 'base\n'); git(repo, ['add', 'demo.txt']); git(repo, ['commit', '-qm', 'fixture baseline']);
    git(repo, ['remote', 'add', 'origin', remote]); git(repo, ['push', '-qu', 'origin', 'main']);
    const baseline = git(repo, ['rev-parse', 'HEAD']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    const payload = Buffer.alloc(256 * 1024, 37); fs.writeFileSync(path.join(repo, 'payload.bin'), payload);
    git(repo, ['add', '.gitattributes', 'payload.bin']); git(repo, ['commit', '-qm', 'fixture payload']);
    const source = git(repo, ['rev-parse', 'HEAD']), large = createLargeFiles({ runGit: svc.runGit });
    const upload = await large.upload(repo, { remote: 'origin', branch: 'main', tags: false });
    check(upload.ok && upload.pushProof?.lfsObjectsVerified === true, 'real LFS payload upload produces a complete immutable proof');
    const started = performance.now();
    const pushed = await svc.push(repo, { remote: 'origin', branch: 'main', remoteBranch: 'main', lfsProof: upload.pushProof });
    const pushMs = Math.round(performance.now() - started);
    check(pushed.ok && pushed.verified && pushed.lfsFastPath, 'service Push accepts and verifies the pinned LFS fast path');
    check(git(remote, ['rev-parse', 'refs/heads/main']) === source, 'the server has exactly the inspected source');
    check(git(repo, ['rev-parse', 'refs/remotes/origin/main']) === source && source !== baseline, 'URL fast path updates the configured local tracking ref after verification');
    check(git(repo, ['rev-list', '--left-right', '--count', 'HEAD...origin/main']) === '0\t0', 'successful Push immediately clears ahead/behind counts');
    check(process.env.GIT_LFS_SKIP_PUSH === originalSkip, 'LFS skip never escapes the one native push subprocess');
    git(directory, ['clone', '--no-checkout', '-q', '--branch', 'main', remote, peer]);
    git(peer, ['lfs', 'install', '--local']);
    git(peer, ['config', 'core.autocrlf', 'false']);
    git(peer, ['checkout', '-q', 'main']);
    check(fs.readFileSync(path.join(peer, 'payload.bin')).equals(payload), 'independent clone downloads the exact uploaded LFS bytes');

    const hook = path.join(repo, '.git/hooks/pre-push'), stock = fs.readFileSync(hook);
    fs.writeFileSync(hook, '#!/bin/sh\ntest "$1" = origin || exit 3\necho fixture-policy-denied >&2\nexit 1\n');
    fs.writeFileSync(path.join(repo, 'demo.txt'), 'new\n'); git(repo, ['add', 'demo.txt']); git(repo, ['commit', '-qm', 'fixture next']);
    const fresh = git(repo, ['rev-parse', 'HEAD']);
    const nextUpload = await large.upload(repo, { remote: 'origin', branch: 'main', tags: false });
    check(nextUpload.ok && nextUpload.lfsSkipped && nextUpload.pushProof?.lfsObjectsVerified, 'a text-only outgoing commit reuses the no-LFS path safely');
    const refused = await svc.push(repo, { remote: 'origin', branch: 'main', remoteBranch: 'main', lfsProof: nextUpload.pushProof });
    check(!refused.ok && /fixture-policy-denied/.test(refused.stderr), 'custom policy hook still receives the named remote and rejects publication');
    check(git(remote, ['rev-parse', 'refs/heads/main']) === source && git(repo, ['rev-parse', 'refs/remotes/origin/main']) === source, 'a rejected push changes neither server nor tracking counters');
    fs.writeFileSync(hook, stock);
    const accepted = await svc.push(repo, { remote: 'origin', branch: 'main', remoteBranch: 'main', lfsProof: nextUpload.pushProof });
    check(accepted.ok && accepted.verified, 'restoring the stock hook permits the same verified commit');

    let time = performance.now(); const fetched = await svc.fetch(peer, { remote: 'origin' }); const fetchMs = Math.round(performance.now() - time);
    check(fetched.ok && git(peer, ['rev-parse', 'refs/remotes/origin/main']) === fresh, 'Fetch advances tracking refs on the real local server');
    check(git(peer, ['rev-parse', 'HEAD']) === source && fs.readFileSync(path.join(peer, 'demo.txt'), 'utf8') === 'base\n', 'Fetch leaves the working files and local branch unchanged');
    time = performance.now(); const pulled = await svc.pull(peer, { remote: 'origin', branch: 'main' }); const pullMs = Math.round(performance.now() - time);
    check(pulled.ok && git(peer, ['rev-parse', 'HEAD']) === fresh, 'Pull fast-forwards to the fetched source');
    check(fs.readFileSync(path.join(peer, 'demo.txt'), 'utf8') === 'new\n' && fs.readFileSync(path.join(peer, 'payload.bin')).equals(payload), 'Pull preserves exact LFS bytes while receiving text changes');

    // Execute the exact production bookkeeping block against native refs. This
    // models a second client's Fetch landing after our tracking snapshot capture.
    const production = fs.readFileSync(path.join(__dirname, '../src/main/git-service.js'), 'utf8');
    const start = production.indexOf('    if (plan && trackingBefore !== source) {');
    const end = production.indexOf('\n    r.verified = true;', start);
    assert(start > 0 && end > start, 'production tracking receipt block was not found');
    const receipt = production.slice(start, end);
    const trackingRef = 'refs/remotes/origin/main';
    const concurrent = git(repo, ['commit-tree', git(repo, ['rev-parse', 'HEAD^{tree}']), '-p', fresh, '-m', 'fixture concurrent observation']);
    async function runReceipt(mode) {
      git(repo, ['update-ref', trackingRef, baseline]);
      let injected = false;
      const runGit = async (cwd, args) => {
        if (args[0] === 'update-ref') {
          if (mode === 'io-failure') return { ok: false, stderr: 'fixture write unavailable' };
          if (!injected) { injected = true; git(repo, ['update-ref', trackingRef, concurrent]); }
        }
        const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 32768 });
        return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr };
      };
      return vm.runInNewContext('(async()=>{' + receipt + '\nreturn {continued:true};})()', {
        repo, plan: { trackingRef }, trackingBefore: baseline, source: fresh,
        r: { ok: true }, runGit, out: async (cwd, args) => (await runGit(cwd, args)).stdout,
      });
    }
    const raced = await runReceipt('concurrent');
    check(raced.continued && git(repo, ['rev-parse', trackingRef]) === concurrent, 'production CAS preserves a concurrent native tracking update and continues verified publication');
    const unavailable = await runReceipt('io-failure');
    check(unavailable.ok === false && unavailable.code === 'PUSH_UNCONFIRMED' && unavailable.pushAccepted, 'unchanged tracking write failure is never a green successful receipt');
    check(git(repo, ['rev-parse', trackingRef]) === baseline && git(remote, ['rev-parse', 'refs/heads/main']) === fresh, 'tracking receipt failure leaves the actual server publication and working branch intact');
    console.log('PUSH PERFORMANCE: ' + checks + ' checks passed; local fixture Push ' + pushMs + ' ms, Fetch ' + fetchMs + ' ms, Pull ' + pullMs + ' ms');
  } finally {
    if (path.dirname(path.resolve(directory)) !== parent || fs.lstatSync(directory).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
