'use strict';

// Keep CI/agent logs small and put disposable fixtures beside the workspace on D:.
// Failure tails are retained in memory; successful per-assertion logs are discarded.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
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
  'services', 'services-updates', 'services-queue', 'services-team', 'services-offline', 'services-safety', 'services-registry', 'services-workspace',
  'ipc-mutations', 'security-boundaries', 'gitlab-members', 'team-roster', 'participant-removal', 'safe-quit', 'crash-file-safety', 'index-lock-recovery',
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
const requested = selected.length ? [...new Set(selected)]
  : allTests.filter(name => !platformSkipped.includes(name));
// Fast patch releases: GC_TEST_RELATED lists the files changed since the last release.
// Only suites that load one of those modules (or were themselves edited) run, plus the
// update path, which must never break: a broken updater cannot ship its own fix.
const ALWAYS = new Set(['update-integrity', 'public-updates', 'updater-lazy', 'updater-bundle', 'updater-reservation', 'release-manifest']);
function relatedTests(names, changed) {
  const modules = [...new Set(changed.filter(file => /\.(?:c?js)$/.test(file) && /^(?:scripts|desktop\/src)\//.test(file))
    .map(file => path.basename(file).replace(/\.c?js$/, '')))];
  const pattern = modules.length ? new RegExp(`['"/\\\\](?:${modules.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:\\.c?js)?['"]`) : null;
  return names.filter(name => {
    if (ALWAYS.has(name) || changed.includes(`desktop/test/${name}.test.js`)) return true;
    if (!pattern) return false;
    try { return pattern.test(fs.readFileSync(path.join(__dirname, `${name}.test.js`), 'utf8')); } catch { return true; }
  });
}
const relatedList = String(process.env.GC_TEST_RELATED || '').split(/\r?\n/).map(s => s.trim().replace(/\\/g, '/')).filter(Boolean);
const tests = relatedList.length ? relatedTests(requested, relatedList) : requested;
if (relatedList.length) console.log(`FAST SELECTION: ${tests.length}/${requested.length} suites related to ${relatedList.length} changed files`);
// Timing benchmarks and native process/lock probes judge the machine itself; running
// them beside other suites would measure the neighbours. They run alone, after the rest.
const EXCLUSIVE = new Set(['workflow-performance', 'push-performance', 'backend-read-performance', 'commit-performance',
  'hook-batch-performance', 'discard-concurrency', 'crash-file-safety', 'ref-lock-recovery', 'large-files', 'lfs-fast-path',
  'index-lock-recovery', 'safe-quit']);
// A release runs several groups side by side: GC_TEST_EXCLUDE drops suites another group
// already proves against the packaged build, and GC_TEST_EXCLUSIVE_MODE=skip|only moves the
// machine-judging suites into a later phase that runs alone.
{
  const excluded = new Set(String(process.env.GC_TEST_EXCLUDE || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean));
  const mode = process.env.GC_TEST_EXCLUSIVE_MODE || '';
  const keep = tests.filter(name => !excluded.has(name) &&
    (mode === 'skip' ? !EXCLUSIVE.has(name) : mode === 'only' ? EXCLUSIVE.has(name) : true));
  if (keep.length !== tests.length) console.log(`PHASE SELECTION: ${keep.length}/${tests.length} suites${mode ? ' (exclusive: ' + mode + ')' : ''}`);
  tests.splice(0, tests.length, ...keep);
}
const jobs = Math.max(1, Math.min(8, Math.floor(Number(process.env.GC_TEST_JOBS)) ||
  Math.max(2, Math.min(6, os.cpus().length - 2))));
if (platformSkipped.length) console.log('WINDOWS NATIVE SUITES (run in Windows release checks): ' + platformSkipped.join(', '));
const desktop = path.resolve(__dirname, '..');
/** Git flushes every object it writes. On a hard disk that is busy or failing one flush can take
 *  seconds, and dozens of suites then fail on Git time limits although nothing is wrong. */
function slowToFlush(directory) {
  const probe = path.join(directory, `flush-probe-${process.pid}`);
  let handle;
  try {
    fs.mkdirSync(directory, { recursive: true });
    handle = fs.openSync(probe, 'w');
    const started = performance.now();
    for (let i = 0; i < 3; i++) { fs.writeSync(handle, 'x'); fs.fsyncSync(handle); }
    return performance.now() - started > 600;
  } catch { return false; } finally {
    if (handle !== undefined) { fs.closeSync(handle); fs.rmSync(probe, { force: true }); }
  }
}
function cacheRoot() {
  if (process.env.GC_TEST_CACHE_ROOT) return path.resolve(process.env.GC_TEST_CACHE_ROOT);
  const usual = path.resolve(desktop, '..', '.cache');
  if (!slowToFlush(usual)) return usual;
  console.log('The project disk is responding slowly; temporary repositories go to the system temporary folder.');
  return path.resolve(os.tmpdir());
}
const cache = cacheRoot();
fs.mkdirSync(cache, { recursive: true });
// A failed run keeps its directory for diagnosis, and nothing ever removed it: a test cache
// that grew run after run. Keep the three newest failures; anything older than a day goes.
try {
  const old = fs.readdirSync(cache).filter(name => /^suite-[A-Za-z0-9]{6}$/.test(name))
    .map(name => { try { return { name, at: fs.lstatSync(path.join(cache, name)).mtimeMs }; } catch { return null; } })
    .filter(item => item && Date.now() - item.at > 24 * 3600 * 1000).sort((a, b) => b.at - a.at).slice(3);
  for (const item of old) { try { fs.rmSync(path.join(cache, item.name), { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); } catch { /* next run */ } }
} catch { /* best effort */ }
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

const receipts = require('./suite-receipts').createReceipts(path.resolve(desktop, '..'));
async function run(name) {
  const started = performance.now();
  const earlier = receipts.find(name);
  if (earlier) {
    console.log(`PASS ${name} (unchanged since ${new Date(earlier.at).toISOString().slice(0, 16)}Z)${earlier.summary ? ': ' + earlier.summary : ''}`);
    return true;
  }
  const inputs = receipts.key(name);
  return new Promise((resolve, reject) => {
    let tail = '';
    let carry = '';
    let summary = '';
    let latest = '';
    // Suites run side by side, so each gets its own temporary directory and home:
    // nothing one suite leaves in TEMP or ~ can be seen by its neighbour.
    const own = path.join(temporary, name), home = path.join(own, 'home');
    fs.mkdirSync(home, { recursive: true });
    const child = spawn(process.execPath, [path.join(__dirname, `${name}.test.js`)], {
      // The suite's own directory is also its cache root, so whatever a suite leaves behind -
// on failure, or when Windows refuses a delete - is removed with this run, not kept forever.
      // PowerShell started by a suite wrote its module-analysis cache into the checkout
      // (desktop/Microsoft/...), which a release rightly refuses as a changed source tree.
      cwd: desktop, env: { ...env, TEMP: own, TMP: own, TMPDIR: own, HOME: home, USERPROFILE: home, GC_TEST_CACHE_ROOT: own,
        PSModuleAnalysisCachePath: path.join(own, 'ps-module-analysis-cache') },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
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
      else receipts.save(name, inputs, summary);
      resolve(code === 0);
    });
  });
}

(async () => {
  let passed = 0;
  const failed = [];
  let stop = false;
  const record = (name, ok) => {
    if (ok) { passed++; return; }
    failed.push(name);
  };
  // A failed suite gets one more run alone. Timing-bound suites (hook budgets, push
  // deadlines) lost whole releases to a busy machine; a real defect fails the quiet rerun
  // too, and the log names every suite that needed it. GC_TEST_FAIL_FAST ends the batch
  // only after that second failure: ending it at the first one lost three releases.
  const retry = async (name) => {
    if (env.GC_TEST_RERUN_ALONE === '0') return;
    console.log(`RERUN ${name} alone after a failure`);
    if (await run(name)) { failed.splice(failed.indexOf(name), 1); passed++; }
    else if (env.GC_TEST_FAIL_FAST === '1') stop = true;
  };
  // Longest suites first, so the pool does not end waiting on one slow straggler.
  const SLOW = ['hook-publication-recovery', 'coordination-delivery', 'coordination-e2e', 'background-coordination-e2e', 'participant-identity-e2e',
    'services', 'services-registry', 'services-team', 'services-safety', 'services-offline', 'coordination-recovery', 'repo-clone', 'registry-write-failure', 'registry-recovery-safety'];
  const rank = name => { const at = SLOW.indexOf(name); return at < 0 ? SLOW.length : at; };
  const shared = tests.filter(name => !EXCLUSIVE.has(name));
  const queue = [...shared].sort((a, b) => rank(a) - rank(b));
  const worker = async () => {
    while (queue.length && !stop) { const name = queue.shift(); record(name, await run(name)); }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, shared.length)) }, worker));
  for (const name of [...failed]) if (!stop) await retry(name);
  for (const name of tests.filter(name => EXCLUSIVE.has(name))) {
    if (stop) break;
    record(name, await run(name));
    if (failed.includes(name)) await retry(name);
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
