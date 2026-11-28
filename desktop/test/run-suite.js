'use strict';

// Keep CI/agent logs small and put disposable fixtures beside the workspace on D:.
// Failure tails are retained in memory; successful per-assertion logs are discarded.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const allTests = [
  'coordination-busy-choice', 'ref-lock-recovery', 'repo-connect', 'repo-connect-review',
  'repository-switch', 'repository-ipc', 'repository-read-errors', 'repository-display', 'startup-engine',
  'git-stage-plan', 'change-sizes', 'change-size-ui', 'git-push-plan', 'push-performance', 'workflow-performance',
  'registry-publication', 'registry-verification', 'registry-integrity', 'registry-recovery-safety', 'registry-write-failure', 'registry-blob-cache', 'registry-append-protocol', 'coordination-sync-coalescing', 'registered-repo-async', 'lfs-progress', 'coordination-snapshot-cache', 'coordination-worker-deadline', 'coordination-early-publication',
  'live-preview', 'live-preview-ipc', 'locked-preview',
  'repo-clone', 'profile-customization', 'gitlab-identity', 'coordination-region-batch', 'account-auth', 'desktop-coordination', 'hook-preflight-recovery', 'hook-publication-recovery', 'hook-marker-enforcement', 'conflict-markers', 'hidden-policy', 'atomic-file-replace', 'discard-concurrency',
  'appearance', 'text-scale', 'window-controls', 'file-recency', 'recent-files', 'recent-visibility', 'lfs-fast-path',
  'large-files', 'lfs-state', 'git-lfs-runtime', 'git-auth', 'scoped-git-auth', 'coordination-authentication', 'automatic-coordination', 'background-coordination', 'background-coordination-e2e', 'coordination-recovery', 'coordination-e2e', 'coordination-delivery', 'coordination-hook-safety', 'coordination-sync-status', 'coordination-local-read', 'participant-identity', 'participant-identity-e2e',
  'usage-service', 'agent-setup', 'agent-engine-snapshot', 'agent-diagnostics', 'settings-data', 'runtime-boundaries', 'bounded-http', 'avatars',
  'services', 'ipc-mutations', 'security-boundaries', 'gitlab-members', 'team-roster', 'participant-removal', 'safe-quit', 'crash-file-safety', 'index-lock-recovery',
  'git-service-advanced', 'change-tools', 'operation-deadline', 'bulk-index', 'git-bulk-write', 'git-bulk-stage', 'git-pack-stage', 'repo-maintenance','coordination-publish-state', 'coordination-offline', 'offline-hook', 'backend-read-performance', 'registry-batch', 'hook-batch-performance', 'working-file-editor',
  'git-model-read', 'git-runtime', 'coordination-git-runtime', 'git-launch-diagnostic', 'disk-pressure', 'operation-stop', 'discard-undo', 'conflict-forecast', 'handoff-safety', 'privacy-hardening',
  'subject-search', 'renderer', 'index-progress', 'commit-performance', 'update-integrity', 'public-updates', 'updater-reservation', 'updater-lazy', 'updater-bundle',
  'renderer-lifecycle', 'release-manifest', 'release-checkpoints', 'third-party-notices', 'worker-cache', 'build-compatibility', 'obfuscation',
];
const selected = process.argv.slice(2);
if (selected.some((name) => !allTests.includes(name))) throw new Error('Unknown test name');
// These suites require the Windows client's native ReplaceFileW implementation.
// The portable atomic-file-replace suite still verifies fail-closed behavior on
// other platforms. Windows release verification must run the native safety suites.
const windowsOnly = new Set(['discard-concurrency', 'discard-undo', 'crash-file-safety']);
const platformSkipped = !selected.length && process.platform !== 'win32'
  ? allTests.filter(name => windowsOnly.has(name)) : [];
const tests = selected.length ? [...new Set(selected)]
  : allTests.filter(name => !platformSkipped.includes(name));
if (platformSkipped.length) console.log('WINDOWS NATIVE SUITES (run in Windows release checks): ' + platformSkipped.join(', '));
const desktop = path.resolve(__dirname, '..');
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(desktop, '..', '.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'suite-'));
const fixtureHome = path.join(temporary, 'home');
fs.mkdirSync(fixtureHome);
const env = { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  HOME: fixtureHome, USERPROFILE: fixtureHome };
// Fixtures live inside the checkout for disk hygiene. A deliberately non-Git
// directory must not accidentally inherit the parent workspace's .git directory.
env.GIT_CEILING_DIRECTORIES = [temporary, env.GIT_CEILING_DIRECTORIES].filter(Boolean).join(path.delimiter);
for (const key of Object.keys(env)) {
  if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
}

async function run(name) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    let tail = '';
    let carry = '';
    let summary = '';
    let latest = '';
    const child = spawn(process.execPath, [path.join(__dirname, `${name}.test.js`)], {
      cwd: desktop, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const capture = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-24000);
      const lines = (carry + text).split(/\r?\n/);
      carry = lines.pop().slice(-1000);
      for (const line of lines) {
        if (/ALL PASS|RESULT:|OK:|tests?: ok|boundaries:|bounded HTTP:|THIRD-PARTY NOTICES:|BULK INDEX:|BULK STAGE:|LFS PROGRESS:|ACCOUNT AUTH:|LIVE PREVIEW|LOCKED PREVIEW|REGISTRY PUBLICATION|REGISTRY PACKED FETCH|STAGE PLAN:|CHANGE SIZES:|CHANGE SIZE UI:|PUSH PLAN:|PUSH PERFORMANCE:|WORKFLOW PERFORMANCE:/.test(line)) summary = line.trim();
        if (/^\s*[✓✗]/u.test(line)) latest = line.trim().slice(0, 160);
      }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const heartbeat = setInterval(() => {
      console.log(`RUN ${name}: ${Math.round((performance.now() - started) / 1000)}s${latest ? '; ' + latest : ''}`);
    }, 60000);
    child.once('error', (error) => { clearInterval(heartbeat); reject(error); });
    child.once('close', (code) => {
      clearInterval(heartbeat);
      console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${name} (${((performance.now() - started) / 1000).toFixed(1)}s)${summary ? ': ' + summary : ''}`);
      if (code !== 0) console.error(tail.split(/\r?\n/).slice(-55).join('\n'));
      resolve(code === 0);
    });
  });
}

(async () => {
  let passed = 0;
  const failed = [];
  for (const name of tests) {
    if (await run(name)) passed++;
    else {
      failed.push(name);
      // Release batches still require their full original pass count. Surface a
      // failed prerequisite promptly instead of delaying its diagnostic output.
      if (env.GC_TEST_FAIL_FAST === '1') break;
    }
  }
  console.log(`DESKTOP SUITE: ${passed}/${tests.length} passed${failed.length ? '; failed: ' + failed.join(', ') : ''}`);
  if (failed.length) process.exitCode = 1;
})().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  if (process.exitCode) {
    console.log('Failed suite cache retained for diagnostics.');
    return;
  }
  // The exact directory was minted above and all its child tests have exited.
  try { fs.rmSync(temporary, { recursive: true, force: true, maxRetries:8, retryDelay:250 }); }
  catch { console.log('Disposable suite cache retained for later workspace maintenance.'); }
});
