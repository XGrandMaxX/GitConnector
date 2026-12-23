'use strict';

// Claims let go after a push, and reads never wait for the network or a sign-in window.
const {
  spawn, spawnSync, fs, path, gitSvc, LockService, eng, check, git, write, enableAutoClaim,
  path: P, run,
} = require('./services-fixture');

run(async ({ tmp, remote, repo }) => {
  // ---- a claim must let go after commit + push ----
  // The complaint: "I commit or push and YOUR CLAIMS is still full." Two causes, both here.
  console.log('\n[claims let go]');
  const lg = P.join(tmp, 'letgo');
  git(tmp, ['clone', '-q', remote, lg]);
  git(lg, ['config', 'user.email', 'lg@x']);
  git(lg, ['config', 'user.name', 'lg']);
  LockService.init(lg);
  enableAutoClaim(lg);
  LockService.setIntegrationBranch(lg, 'main');
  const lgRel = 'ProjectSettings/GraphicsSettings.asset';
  write(P.join(lg, lgRel), 'v1\n');
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'add settings']); git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  const lgHeld = () => LockService.summary(lg).mine.map((m) => m.path);

  write(P.join(lg, lgRel), 'v2 - unity rewrote it\n');
  LockService.autoClaimChanges(lg, [lgRel]);
  check('an edited file is claimed', lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  // A commit alone must NOT free it - the work is still on this machine only. But it must
  // be RE-EXAMINED: the cache keyed only on the working file and the refs skipped commits
  // entirely, because committing changes neither.
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'graphics tweak']);
  LockService.sync(lg);
  check('a commit alone keeps the claim', lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  LockService.sync(lg);
  check('pushing lets it go', !lgHeld().includes(lgRel), JSON.stringify(lgHeld()));

  // The permanently stuck shape: an automatic claim that never registered as diverged.
  // It used to be held until the 72h TTL, because the "intent claim" rule applied to it.
  const lgRel2 = 'ProjectSettings/UniversalRP.asset';
  write(P.join(lg, lgRel2), 'urp\n');
  git(lg, ['add', '-A']); git(lg, ['commit', '-qm', 'add urp']); git(lg, ['push', '-q', 'origin', 'main']);
  git(lg, ['fetch', '-q', 'origin']);
  LockService.autoClaimChanges(lg, [lgRel2]);
  LockService.sync(lg);
  check('an automatic claim on an unchanged file does not stick',
    !lgHeld().includes(lgRel2), JSON.stringify(lgHeld()));

  // ...while a deliberate Lock on the same file is a reservation and stays.
  LockService.claim(lg, [lgRel2], 'reserving this');
  LockService.sync(lg);
  check('a deliberate Lock is still a reservation', lgHeld().includes(lgRel2), JSON.stringify(lgHeld()));

  // ---- the config memo must never hide a write ----
  // loadConfig shells out to git and is called four or more times per refresh, so the
  // assembled result is memoised briefly. That is only safe if every write clears it: a
  // saved setting the next read cannot see would be far worse than the work it saves.
  console.log('\n[config memo]');
  const cm = P.join(tmp, 'cfgmemo');
  git(tmp, ['init', '-q', '-b', 'main', cm]);
  git(cm, ['config', 'user.email', 'cm@x']);
  git(cm, ['config', 'user.name', 'cm']);
  git(cm, ['commit', '-q', '--allow-empty', '-m', 'init']);
  LockService.init(cm);
  LockService.setConfig(cm, 'heartbeatMinutes', 4);
  check('a written setting is visible immediately',
    LockService.getConfig(cm).heartbeatMinutes === 4, LockService.getConfig(cm).heartbeatMinutes);
  LockService.setConfig(cm, 'heartbeatMinutes', 5);
  check('and so is the one right after it',
    LockService.getConfig(cm).heartbeatMinutes === 5, LockService.getConfig(cm).heartbeatMinutes);

  // ---- the read path never blocks on the network ----
  // Opening a repo whose registry ref does not exist yet used to fetch from origin on the
  // READ worker, blocking first paint for up to the network timeout. A summary read must
  // return at once against a dead remote; the net worker seeds the real registry later.
  console.log('\n[read path is offline]');
  const off = P.join(tmp, 'offline');
  git(tmp, ['init', '-q', '-b', 'main', off]);
  git(off, ['config', 'user.email', 'o@x']);
  git(off, ['config', 'user.name', 'o']);
  git(off, ['commit', '-q', '--allow-empty', '-m', 'init']);
  git(off, ['remote', 'add', 'origin', 'https://example.invalid/nope.git']);
  LockService.init(off);
  // Drop the registry ref so ctx has to (re)seed it, as on a genuine first open.
  spawnSync('git', ['update-ref', '-d', 'refs/claude-connector/registry'], { cwd: off, encoding: 'utf8' });
  const offStart = Date.now();
  const offSum = LockService.summary(off);
  const offMs = Date.now() - offStart;
  check('a summary read returns fast against a dead remote', offMs < 2000, offMs + 'ms');
  check('and it is a real, empty coordination view', offSum.initialized === true && (offSum.others || []).length === 0, JSON.stringify(offSum.others));

  // `incoming` and `rulesGet` are also read-lane calls.  Their comments said local-only,
  // but both used ctx(repo)'s network-enabled default, so a missing local registry ref
  // silently called fetch and could kill the shared read worker after 30 seconds.
  const makeLocalReadRepo = (name, { dropRegistry = true } = {}) => {
    const dir = P.join(tmp, name);
    git(tmp, ['init', '-q', '-b', 'main', dir]);
    git(dir, ['config', 'user.email', `${name}@x`]);
    git(dir, ['config', 'user.name', name]);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'init']);
    LockService.init(dir);
    if (dropRegistry) git(dir, ['update-ref', '-d', 'refs/claude-connector/registry']);
    return dir;
  };
  const rulesOffline = makeLocalReadRepo('rules-offline');
  const incomingOffline = makeLocalReadRepo('incoming-offline');
  const summaryOffline = makeLocalReadRepo('summary-offline');
  const Store = eng.gitstore.GitStore;
  const originalFetch = Store.prototype.fetch;
  const originalPush = Store.prototype.push;
  const networkByOp = { rulesGet: [], incoming: [], summary: [] };
  let currentReadOp = '';
  let offlineRules;
  let offlineIncoming;
  let offlineSummary;
  try {
    Store.prototype.fetch = function () {
      if (currentReadOp) networkByOp[currentReadOp].push(`fetch:${this.root}`);
      this.lastFetchResult = { ok: false, reason: 'offline-test' };
      return false;
    };
    Store.prototype.push = function () {
      if (currentReadOp) networkByOp[currentReadOp].push(`push:${this.root}`);
      return { ok: false, reason: 'offline-test' };
    };
    currentReadOp = 'rulesGet';
    offlineRules = LockService.rulesGet(rulesOffline);
    currentReadOp = 'incoming';
    offlineIncoming = LockService.incoming(incomingOffline);
    currentReadOp = 'summary';
    offlineSummary = LockService.summary(summaryOffline);
  } finally {
    currentReadOp = '';
    Store.prototype.fetch = originalFetch;
    Store.prototype.push = originalPush;
  }
  check('rulesGet never fetches or pushes on its local read lane',
    offlineRules === '' && networkByOp.rulesGet.length === 0, JSON.stringify(networkByOp.rulesGet));
  check('incoming never fetches or pushes on its local read lane',
    Array.isArray(offlineIncoming) && networkByOp.incoming.length === 0, JSON.stringify(networkByOp.incoming));
  check('summary never fetches or pushes on its local read lane',
    offlineSummary && offlineSummary.initialized === true && networkByOp.summary.length === 0,
    JSON.stringify(networkByOp.summary));

  // The read worker configures this same guard.  Expire its aggregate deadline before
  // a local write starts: the operation must fail promptly and leave the registry ref
  // byte-for-byte where it was rather than continuing with partial command results.
  const timeoutRepo = makeLocalReadRepo('read-timeout', { dropRegistry: false });
  const timeoutTipBefore = git(timeoutRepo, ['rev-parse', 'refs/claude-connector/registry']);
  const restoreGitExecution = eng.util.configureGitExecution({ defaultTimeoutMs: 5000, throwOnTimeout: true });
  let timeoutCode = '';
  const timeoutStart = Date.now();
  try {
    eng.util.withGitDeadline(1, () => {
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) { /* deterministically exhaust the 1 ms budget */ }
      LockService.enqueue(timeoutRepo, ['Assets/NeverPartiallyQueued.prefab'], '', { push: false });
    });
  } catch (err) {
    timeoutCode = err && err.code;
  } finally {
    restoreGitExecution();
  }
  const timeoutMs = Date.now() - timeoutStart;
  const timeoutTipAfter = git(timeoutRepo, ['rev-parse', 'refs/claude-connector/registry']);
  check('an expired coordination read deadline fails promptly',
    timeoutCode === 'GIT_DEADLINE_EXPIRED' && timeoutMs < 5000, `${timeoutCode || 'no error'}, ${timeoutMs}ms`);
  check('a timed-out local operation cannot partially rewrite coordination data',
    timeoutTipAfter === timeoutTipBefore, `${timeoutTipBefore} -> ${timeoutTipAfter}`);

  const lockServiceSource = fs.readFileSync(P.join(__dirname, '..', 'src', 'main', 'lock-service.js'), 'utf8');
  const lockWorkerSource = fs.readFileSync(P.join(__dirname, '..', 'src', 'main', 'lock-worker.js'), 'utf8');
  check('LockService identifies every worker lane and only the read worker installs local git deadlines',
    /new Worker\([^;]+workerData:\s*\{\s*lane\s*\}/s.test(lockServiceSource) &&
      /workerData\.lane\s*===\s*['"]read['"]/s.test(lockWorkerSource) &&
      /if\s*\(isReadLane\)\s*\{[^}]*configureGitExecution/s.test(lockWorkerSource),
    'workerData/read-lane guard missing');

  // Run the production worker itself with a preload that makes spawnSync report ETIMEDOUT
  // immediately.  It must turn that into an operation error well before LockService's
  // outer 30-second kill timer; otherwise one bad repo still takes every queued read down.
  const { Worker } = require('worker_threads');
  const workerStart = Date.now();
  const timeoutWorker = new Worker(P.join(__dirname, '..', 'src', 'main', 'lock-worker.js'), {
    workerData: { lane: 'read' },
    execArgv: ['--require', P.join(__dirname, 'fixtures', 'mock-git-timeout.js')],
  });
  let timeoutWorkerReply;
  let forbiddenWorkerReply;
  try {
    const workerReplies = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('test worker did not answer within 10 seconds')), 10000);
      const replies = [];
      timeoutWorker.on('message', (message) => {
        replies.push(message);
        if (replies.length === 2) { clearTimeout(timer); resolve(replies); }
      });
      timeoutWorker.once('error', (error) => { clearTimeout(timer); reject(error); });
      timeoutWorker.postMessage({ id: 0, op: 'sync', args: [timeoutRepo] });
      timeoutWorker.postMessage({ id: 1, op: 'getConfig', args: [timeoutRepo] });
    });
    forbiddenWorkerReply = workerReplies.find((message) => message.id === 0);
    timeoutWorkerReply = workerReplies.find((message) => message.id === 1);
  } finally {
    await timeoutWorker.terminate();
  }
  const timeoutWorkerMs = Date.now() - workerStart;
  check('the read worker rejects a network-lane operation before it can run git',
    forbiddenWorkerReply && forbiddenWorkerReply.ok === false &&
      /not allowed on the local read lane/.test(forbiddenWorkerReply.error || ''),
    JSON.stringify(forbiddenWorkerReply));
  check('the read worker reports ETIMEDOUT before the outer 30-second watchdog',
    timeoutWorkerReply && timeoutWorkerReply.ok === false &&
      timeoutWorkerReply.errorCode === 'COORDINATION_LOCAL_TIMEOUT' && timeoutWorkerReply.timeoutMs === 5000 &&
      timeoutWorkerReply.error === 'Local coordination read timed out.' && timeoutWorkerMs < 10000,
    JSON.stringify({ reply: timeoutWorkerReply, ms: timeoutWorkerMs }));

  // ---- a deleted file is still previewable ----
  // Clicking a deleted PNG asked the filesystem for it and got ENOENT in a red toast. The
  // version being deleted is the only thing there is to show, and the thing worth seeing.
  console.log('\n[preview a deleted file]');
  const dp = P.join(tmp, 'delprev');
  fs.mkdirSync(dp, { recursive: true });
  git(dp, ['init', '-q', '-b', 'main', '.']);
  git(dp, ['config', 'user.email', 'dp@x']);
  git(dp, ['config', 'user.name', 'dp']);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const artRel = 'Assets/(OLD)Altar/(OLD)blackout.png';
  fs.mkdirSync(P.join(dp, 'Assets', '(OLD)Altar'), { recursive: true });
  fs.writeFileSync(P.join(dp, artRel), png);
  git(dp, ['add', '-A']);
  git(dp, ['commit', '-qm', 'add art']);
  fs.unlinkSync(P.join(dp, artRel));
  const fromHead = await gitSvc.blobBase64(dp, 'HEAD', artRel);
  check('a deleted file is read from HEAD', fromHead.ok === true, JSON.stringify(fromHead.error || ''));
  check('and the bytes are the ones that were committed',
    fromHead.ok && Buffer.from(fromHead.base64, 'base64').equals(png));
  const neverWas = await gitSvc.blobBase64(dp, 'HEAD', 'Assets/never-existed.png');
  check('a path that was never committed fails without throwing', neverWas.ok === false);

  // ---- a "no" for now must not become a "no" forever ----
  // A text asset went into a merge unclaimed: the app remembers refusals so it stops
  // re-offering the same files every poll, but it remembered ALL of them - including
  // "you unlocked this by hand an hour ago", which stops being true the moment the file
  // is edited again.
  console.log('\n[auto-claim refusals]');
  const ar_ac = P.join(tmp, 'autoclaim');
  git(tmp, ['clone', '-q', remote, ar_ac]);
  git(ar_ac, ['config', 'user.email', 'ac@x']);
  git(ar_ac, ['config', 'user.name', 'ac']);
  LockService.init(ar_ac);
  enableAutoClaim(ar_ac);
  LockService.setConfig(ar_ac, 'lockIgnore', ['*.tmp']);
  write(P.join(ar_ac, 'notes.txt'), 'v1\n');
  write(P.join(ar_ac, 'scratch.tmp'), 'v1\n');
  const ar_first = LockService.autoClaimChanges(ar_ac, ['notes.txt', 'scratch.tmp']);
  check('an ignored file is refused permanently', (ar_first.permanent || []).includes('scratch.tmp'), JSON.stringify(ar_first.permanent));
  check('a normal file is claimed', (ar_first.claimed || []).includes('notes.txt'), JSON.stringify(ar_first.claimed));

  // Unlock by hand, then edit it ar_again: the refusal must expire, and must never have been
  // cached as permanent in the ar_first place.
  LockService.release(ar_ac, ['notes.txt']);
  const ar_held = LockService.autoClaimChanges(ar_ac, ['notes.txt']);
  check('a hand-unlocked file is refused for now', (ar_held.skipped || []).includes('notes.txt'), JSON.stringify(ar_held.skipped));
  check('but that refusal is NOT cached forever', !(ar_held.permanent || []).includes('notes.txt'), JSON.stringify(ar_held.permanent));
  write(P.join(ar_ac, 'notes.txt'), 'v2 - edited ar_again\n');
  const ar_again = LockService.autoClaimChanges(ar_ac, ['notes.txt']);
  check('editing it brings the claim back', (ar_again.claimed || []).includes('notes.txt'), JSON.stringify(ar_again));

  // ---- but the things a person clicks may ask them to sign in ----
  // Forbidding the prompt everywhere turned "sign in" into "fatal: could not read Username
  // for https://gitlab.com" on push and on creating a merge request - the one moment when
  // asking is right, because the person is sitting in front of the window that would open.
  console.log('\n[interactive git]');
  // Git checks out CRLF on Windows. Source-shape assertions must see the same lines
  // as on Linux; otherwise the closing-brace search below truncates fetch() to 2 bytes.
  const gsSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8')
    .replace(/\r\n/g, '\n');
  const pushSource = gsSrc.slice(gsSrc.indexOf('async function push(repo,'));
  const pushBody = pushSource.slice(0, pushSource.indexOf('\n}\n') + 3);
  const pushNetworkCalls = pushBody.match(/runGit\(repo, (?:pushArgs|\['ls-remote')[^;]+/g) || [];
  check('push and its server verification may ask for credentials',
    pushNetworkCalls.length === 2 && pushNetworkCalls.every(call => /interactive:\s*true/.test(call)));
  // Every git in fetch(), not one particular line of it: the function grew a fallback and
  // a retry, and an assertion pinned to the old shape passed for the wrong reason once and
  // then failed for the wrong reason. What matters is that NO path there is silent.
  {
    const body = gsSrc.slice(gsSrc.indexOf('async function fetch(repo,'));
    const fetchBody = body.slice(0, body.indexOf('\n}\n') + 3);
    const calls = fetchBody.match(/runGit\(repo, [^;]*?\)/g) || [];
    check('every git fetch may ask for credentials',
      calls.length >= 2 && calls.every((c) => /interactive: true/.test(c)),
      calls.length + ' call(s): ' + calls.map((c) => (/interactive: true/.test(c) ? 'interactive' : 'SILENT')).join(', '));
  }
  check('pull may ask for credentials', /buildPullArgs\(opts\), \{ interactive: true \}/.test(gsSrc));
  // And the default stays silent, because most git in this app is nobody's idea.
  check('the default is still no prompting',
    /const noPrompt = interactive \? \{\} : \{ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' \}/.test(gsSrc));
  check('a read is never interactive', !/readOnly: true[^}]*interactive: true/.test(gsSrc));

  // ---- git must never wait for a human ----
  // When the stored gitlab.com credential lapsed, every poll left a git process blocked on
  // a credential prompt nobody could answer: 535 of them plus 205 orphaned credential
  // helpers within about two hours, enough to make the machine crawl. A stored credential
  // is still used - only asking for a new one is forbidden.
  console.log('\n[no interactive git]');
  const utilMod = require('../../scripts/util');
  check('the engine forbids prompting', utilMod.NO_PROMPT.GIT_TERMINAL_PROMPT === '0');
  check('and forbids the credential helper prompting too',
    utilMod.NO_PROMPT.GCM_INTERACTIVE === 'never', JSON.stringify(utilMod.NO_PROMPT));
  const svcSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8');
  check('the desktop app sets both on every non-interactive git call',
    /GIT_TERMINAL_PROMPT: '0'[\s\S]{0,60}GCM_INTERACTIVE: 'never'/.test(svcSrc));
  // A local server that deliberately asks for Basic auth makes this deterministic and
  // offline. Using the public GitLab host made CI depend on DNS/load and occasionally
  // crossed the 25s assertion even though prompting was correctly disabled.
  const authServer = spawn(process.execPath, ['-e', [
    "const http=require('http')",
    "const s=http.createServer((_q,r)=>{r.writeHead(401,{'WWW-Authenticate':'Basic realm=\"test\"'});r.end('auth')})",
    "s.listen(0,'127.0.0.1',()=>console.log(s.address().port))",
  ].join(';')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const authPort = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('auth test server did not start')), 5000);
    authServer.stdout.once('data', (chunk) => { clearTimeout(timer); resolve(String(chunk).trim()); });
    authServer.once('error', reject);
  });
  const noAuth = path.join(tmp, 'noauth');
  git(tmp, ['init', '-q', '-b', 'main', noAuth]);
  git(noAuth, ['remote', 'add', 'origin', `http://127.0.0.1:${authPort}/repo.git`]);
  const t0 = Date.now();
  const authProbe = spawnSync('git', ['ls-remote', 'origin'], {
    cwd: noAuth, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ...utilMod.NO_PROMPT },
  });
  authServer.kill();
  check('a remote needing credentials fails instead of hanging',
    authProbe.status !== 0 && Date.now() - t0 < 4000, `${Date.now() - t0}ms status=${authProbe.status}`);

  // ---- the integration branch is a team fact, not a machine preference ----
  // This is the bug a teammate hit: the owner set "dev", their own clone had detected
  // "main", and nothing they merged ever stopped differing from main - so every lock they
  // took was held forever. Whatever the team publishes has to win on every machine.
  console.log('\n[integration branch]');
  git(repo, ['branch', '-q', 'dev']);
  git(repo, ['push', '-q', 'origin', 'dev']);
  const sib = require('path').join(tmp, 'mate-int');
  git(tmp, ['clone', '-q', remote, sib]);
  git(sib, ['config', 'user.email', 'mate@x']);
  git(sib, ['config', 'user.name', 'mate']);
  LockService.init(sib);
  LockService.setIntegrationBranch(sib, 'main');
  check('mate starts on its own value', LockService.summary(sib).integrationBranch === 'main');

  // A project has one integration branch, so setting it on a machine that cannot tell the
  // team must change nothing at all - otherwise being offline for a minute is enough to
  // create exactly the disagreement the shared setting exists to prevent.
  const lonely = require('path').join(tmp, 'lonely');
  git(tmp, ['init', '-q', '-b', 'main', lonely]);
  git(lonely, ['config', 'user.email', 'l@x']);
  git(lonely, ['config', 'user.name', 'l']);
  git(lonely, ['commit', '-q', '--allow-empty', '-m', 'init']);
  git(lonely, ['remote', 'add', 'origin', 'https://example.invalid/nope.git']);
  LockService.init(lonely);
  const before = LockService.summary(lonely).integrationBranch;
  const noTeam = LockService.setIntegrationBranch(lonely, 'totally-different');
  check('setting it with no way to tell the team is refused', noTeam.ok === false, JSON.stringify(noTeam));
  check('and nothing changed locally either',
    LockService.summary(lonely).integrationBranch === before,
    `${before} -> ${LockService.summary(lonely).integrationBranch}`);

  const setRes = LockService.setIntegrationBranch(repo, 'dev');
  check('owner publishes the branch', setRes && setRes.ok, JSON.stringify(setRes));
  check('owner sees dev', LockService.summary(repo).integrationBranch === 'dev');

  LockService.sync(sib);
  const mateSum = LockService.summary(sib);
  check('mate follows the team, not its own config', mateSum.integrationBranch === 'dev', mateSum.integrationBranch);
  check('mate is told it is a team setting', mateSum.integrationBranchShared === true);
  check('mate is told who set it', mateSum.integrationBranchSetBy === LockService.summary(repo).owner,
    mateSum.integrationBranchSetBy);

  // And the local file is left alone, so the value is recoverable if the team ever unsets it.
  const mateCfg = JSON.parse(fs.readFileSync(require('path').join(sib, '.claude-connector', 'config.json'), 'utf8'));
  check('mate local config untouched', mateCfg.integrationBranch === 'main', mateCfg.integrationBranch);
});
