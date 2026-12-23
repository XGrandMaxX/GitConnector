'use strict';

// Two people on one remote: landed claims, file transfer, Full Lock and line ranges.
const {
  fs, path, gitSvc, LockService, eng, check, git, write, path: P, run,
} = require('./services-fixture');

run(async ({ tmp, remote }) => {
  // ---- a claim whose work has landed is finished, whoever notices ----
  // Two reports, one root: a claim could only ever be retired by the machine that made it.
  // A teammate merges everything and goes home - or is running a version that resolves
  // against the wrong branch - and 50+ files stay locked for everyone else, forever.
  console.log('\n[claims land for everyone]');
  const A = P.join(tmp, 'ownerA');
  const B = P.join(tmp, 'ownerB');
  git(tmp, ['clone', '-q', remote, A]);
  git(tmp, ['clone', '-q', remote, B]);
  for (const [dir, who] of [[A, 'a'], [B, 'b']]) {
    git(dir, ['config', 'user.email', who + '@x']);
    git(dir, ['config', 'user.name', who]);
    LockService.init(dir);
    LockService.setIntegrationBranch(dir, 'main');
  }
  // A edits and claims a scene, then merges it to main and pushes - but never syncs again.
  const shared = P.join(A, 'Assets', 'Landed.unity');
  write(shared, 'v1\n');
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'add landed']); git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['fetch', '-q', 'origin']);
  LockService.claim(A, ['Assets/Landed.unity'], 'editing');
  write(shared, 'v2 - my work\n');
  LockService.sync(A);
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'edit landed']); git(A, ['push', '-q', 'origin', 'main']);

  // B knows nothing about A's working tree - but can see that the work is on main now.
  git(B, ['fetch', '-q', 'origin']);
  LockService.sync(B);
  const stillHeld = LockService.summary(B).others.some((l) => l.path === 'Assets/Landed.unity');
  check('a merged claim is retired even by someone else', !stillHeld,
    JSON.stringify(LockService.summary(B).others.map((l) => l.path)));

  // And a claim whose work has NOT landed is left strictly alone.
  const notYet = P.join(A, 'Assets', 'Pending.unity');
  write(notYet, 'p1\n');
  git(A, ['add', '-A']); git(A, ['commit', '-qm', 'add pending']); git(A, ['push', '-q', 'origin', 'main']);
  git(A, ['fetch', '-q', 'origin']);
  LockService.claim(A, ['Assets/Pending.unity'], 'editing');
  write(notYet, 'p2 - unshared\n');
  LockService.sync(A);
  git(B, ['fetch', '-q', 'origin']);
  LockService.sync(B);
  check('an unmerged claim is not touched by anyone else',
    LockService.summary(B).others.some((l) => l.path === 'Assets/Pending.unity'),
    JSON.stringify(LockService.summary(B).others.map((l) => l.path)));

  // B caches a free local view first. Manual Lock must fetch before deciding, so A's
  // subsequently published owner wins instead of being overwritten by B's stale UI.
  const manualRace = 'Assets/ManualRace.prefab';
  LockService.summary(B);
  const ownerA = LockService.summary(A).owner;
  const firstManual = LockService.claim(A, [manualRace], 'first');
  const staleManual = LockService.claim(B, [manualRace], 'stale contender');
  check('manual Lock publishes and verifies the first owner',
    firstManual.ok === true && firstManual.result[0].verified === true, JSON.stringify(firstManual));
  check('manual Lock refreshes stale state and reports the incumbent',
    staleManual.ok === false && staleManual.result[0].reason.includes(ownerA), JSON.stringify(staleManual));
  LockService.sync(B);
  check('the losing desktop converges on one remote owner',
    LockService.summary(B).others.some((l) => l.path === manualRace && l.owner === ownerA),
    JSON.stringify(LockService.summary(B).others.filter((l) => l.path === manualRace)));

  // ---- handing a file over actually moves the file ----
  // A claim is permission; it never moved bytes, so the recipient held a lock on a file
  // whose work they could not see. Delivering it by committing to the shared branch wrote
  // "wip: handing over ..." into dev and made receiving one file mean pulling a branch.
  console.log('\n[file transfer]');
  const S = P.join(tmp, 'sender');
  const Rr = P.join(tmp, 'receiver');
  git(tmp, ['clone', '-q', remote, S]);
  git(tmp, ['clone', '-q', remote, Rr]);
  for (const [dir, who] of [[S, 's'], [Rr, 'r']]) {
    git(dir, ['config', 'user.email', who + '@x']);
    git(dir, ['config', 'user.name', who]);
    LockService.init(dir);
    LockService.setIntegrationBranch(dir, 'main');
  }
  const scenePath = 'Assets/Handover.unity';
  write(P.join(S, scenePath), 'scene v1\n');
  git(S, ['add', '-A']); git(S, ['commit', '-qm', 'add handover scene']); git(S, ['push', '-q', 'origin', 'main']);
  git(S, ['fetch', '-q', 'origin']); git(Rr, ['pull', '-q', 'origin', 'main']);

  const rOwner = LockService.summary(Rr).owner;
  LockService.claim(S, [scenePath], 'mine');
  write(P.join(S, scenePath), 'scene v2 - the work being handed over\n');
  const branchesBefore = git(S, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);
  const logBefore = git(S, ['rev-parse', 'origin/main']);

  const handed = LockService.handoffSend(S, [scenePath], rOwner, 'all yours');
  check('the file is sent', handed.ok === true && handed.sent[0].ok === true, JSON.stringify(handed.sent));
  check('and retains the sender safety copy', handed.sent[0].cleared === false && handed.sent[0].kept === 'sender-copy', JSON.stringify(handed.sent[0]));
  const noCR = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  check('the sender retains the exact work that was sent',
    noCR(P.join(S, scenePath)) === 'scene v2 - the work being handed over\n');

  // The whole point: nothing was written to any branch.
  check('no commit landed on the shared branch', git(S, ['rev-parse', 'origin/main']) === logBefore);
  check('no branch was created', git(S, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']) === branchesBefore);

  LockService.sync(Rr);
  const inc = LockService.incoming(Rr);
  check('the recipient sees it coming', inc.length === 1 && inc[0].path === scenePath, JSON.stringify(inc));
  check('with who it is from and how big', !!inc[0].from && inc[0].size > 0, JSON.stringify(inc[0]));

  // A recipient who has their own edits must be asked first. A successful receive is now
  // also the acknowledgement that deletes the one-shot transport ref, so exercise the
  // refusal and explicit overwrite before consuming it.
  write(P.join(Rr, scenePath), 'my own competing edit\n');
  const clash = LockService.receive(Rr, scenePath, inc[0].blob);
  check('a locally modified file is not overwritten', clash.ok === false && clash.conflict === true, JSON.stringify(clash));
  check('their version is still on disk', noCR(P.join(Rr, scenePath)) === 'my own competing edit\n');
  const forced = LockService.receive(Rr, scenePath, inc[0].blob, { force: true });
  check('choosing theirs overwrites it', forced.ok === true &&
    noCR(P.join(Rr, scenePath)) === 'scene v2 - the work being handed over\n');
  check('receiving writes it into the working tree', forced.ok === true, JSON.stringify(forced));
  check('the work is really there',
    noCR(P.join(Rr, scenePath)) === 'scene v2 - the work being handed over\n');
  check('and shows up as an ordinary local change, with no pull',
    /Handover\.unity/.test(git(Rr, ['status', '--porcelain'])), git(Rr, ['status', '--porcelain']));
  check('taken transfers stop being listed', LockService.incoming(Rr).length === 0);

  // ---- Lock on code is not a wall; Full Lock is ----
  // A teammate holding lines 38, 318 and 331 of Entity.cs was refusing every edit to that
  // file. Locking a script because you are changing three lines of it must not stop
  // somebody touching line 900 - git merges non-overlapping edits by itself.
  console.log('\n[full lock vs lite]');
  const fl = path.join(tmp, 'fulllock');
  git(tmp, ['clone', '-q', remote, fl]);
  git(fl, ['config', 'user.email', 'fl@x']);
  git(fl, ['config', 'user.name', 'fl']);
  LockService.init(fl);
  write(path.join(fl, 'Entity.cs'), 'class E {}\n');
  write(path.join(fl, 'Scene.unity'), 'scene\n');
  LockService.claim(fl, ['Entity.cs', 'Scene.unity'], 'plain lock');
  const lm = LockService.lockMap(fl);
  check('a plain Lock on code does not shut the file', lm['Entity.cs'].escalated === false, JSON.stringify(lm['Entity.cs']));
  check('code is marked as mergeable', lm['Entity.cs'].mergeable === true);
  // A scene cannot be merged, so any claim on one is a wall - there is no other option.
  check('a plain Lock on a scene DOES shut it', lm['Scene.unity'].escalated === true, JSON.stringify(lm['Scene.unity']));
  check('a scene is not mergeable', lm['Scene.unity'].mergeable === false);

  LockService.claim(fl, ['Entity.cs'], 'full', { full: true });
  check('Full Lock shuts the file', LockService.lockMap(fl)['Entity.cs'].escalated === true);
  LockService.claim(fl, ['Entity.cs'], 'back to lite', { full: false });
  check('Lite Lock opens it again', LockService.lockMap(fl)['Entity.cs'].escalated === false);

  // What the hook asks: does an edit to OTHER lines get through?
  const locksM = require('../../scripts/locks');
  const flCfg = eng.config.loadConfig(fl);
  const { GitStore: FlStore } = require('../../scripts/gitstore');
  const flStore = locksM.attachIndex(new FlStore(fl, flCfg));
  const asMate = { ...flCfg, owner: 'mate@host#z9' };
  const seen2 = locksM.classifyRegionEdit(flStore, asMate, 'Entity.cs', { s: 900, e: 900 });
  check('a teammate may edit other lines under a Lite Lock', seen2.conflict === false, JSON.stringify(seen2));
  LockService.claim(fl, ['Entity.cs'], 'full again', { full: true });
  const seen3 = locksM.classifyRegionEdit(flStore, asMate, 'Entity.cs', { s: 900, e: 900 });
  check('Full Lock blocks a teammate everywhere in the file', seen3.conflict === true, JSON.stringify(seen3));

  // An owner retired by the verified access roster is already absent from lockMap/summary;
  // the built-in editor must use the same truth, including the harder Lite path where an
  // inactive overlapping record is mixed with a live non-overlapping one.
  const inactiveEditorOwner = 'gone-editor@old-host#dead';
  const liveEditorOwner = 'active-editor@host#live';
  const inactiveCfg = { ...flCfg, owner: inactiveEditorOwner };
  const liveCfg = { ...flCfg, owner: liveEditorOwner };
  const inactiveAsset = locksM.makeClaimRecord(fl, inactiveCfg, 'Inactive.asset', {});
  inactiveAsset.escalated = true;
  inactiveAsset.everDiverged = true;
  const inactiveWhole = locksM.makeClaimRecord(fl, inactiveCfg, 'Guard.cs', {});
  inactiveWhole.escalated = true;
  inactiveWhole.everDiverged = true;
  const inactiveRegion = locksM.makeRegionRecord(fl, inactiveCfg, 'Guard.cs', [{ s: 1, e: 5 }]);
  const liveRegion = locksM.makeRegionRecord(fl, liveCfg, 'Guard.cs', [{ s: 100, e: 110 }]);
  const inactiveAt = new Date().toISOString();
  flStore.write([
    { path: locksM.lockStorePath('Inactive.asset'), content: JSON.stringify(inactiveAsset, null, 2) + '\n' },
    { path: locksM.lockStorePath('Guard.cs'), content: JSON.stringify(inactiveWhole, null, 2) + '\n' },
    { path: locksM.regionStorePath('Guard.cs', inactiveEditorOwner), content: JSON.stringify(inactiveRegion, null, 2) + '\n' },
    { path: locksM.regionStorePath('Guard.cs', liveEditorOwner), content: JSON.stringify(liveRegion, null, 2) + '\n' },
    { path: eng.presence.presenceStorePath(inactiveEditorOwner), content: JSON.stringify({
      owner: inactiveEditorOwner, active: false, at: inactiveAt, updatedAt: inactiveAt,
    }, null, 2) + '\n' },
  ], 'editor inactive-owner fixture');
  const inactiveMap = LockService.lockMap(fl);
  const inactiveFullGuard = LockService.editGuard(fl, 'Inactive.asset', { s: 1, e: 1 });
  const inactiveMixedGuard = LockService.editGuard(fl, 'Guard.cs', { s: 1, e: 1 });
  check('inactive repository participants do not appear as file holders',
    !inactiveMap['Inactive.asset'], JSON.stringify(inactiveMap['Inactive.asset']));
  check('inactive Full Locks do not block the built-in editor',
    inactiveFullGuard.conflict === false, JSON.stringify(inactiveFullGuard));
  check('inactive overlapping Lite locks cannot beat a live non-overlapping record',
    inactiveMixedGuard.conflict === false, JSON.stringify(inactiveMixedGuard));

  // ---- an edit's own line range ----
  // Line-level coordination is only as good as this number. Every path that answered "the
  // whole file" overlapped every claim anybody held: a teammate editing line 38 of a 900
  // line script blocked an edit to line 900, while the app showed three specific lines and
  // the refusal looked like the lock was simply broken.
  console.log('\n[edit target range]');
  const pre = require('../../scripts/hook-pretooluse');
  const rangeRepo = path.join(tmp, 'ranges');
  fs.mkdirSync(rangeRepo, { recursive: true });
  const srcLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\n'));
  const rangeOf = (toolName, toolInput) =>
    pre.editTargetRange(rangeRepo, 'Entity.cs', { tool_name: toolName, tool_input: toolInput });

  const rOne = rangeOf('Edit', { old_string: 'line 20', new_string: 'line 20 changed' });
  check('an Edit is charged to the line it touches', rOne.s === 20 && rOne.e === 20, JSON.stringify(rOne));

  // The file on disk has CRLF - every Unity project on Windows - and the needle has LF.
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\r\n'));
  const crlf = rangeOf('Edit', { old_string: 'line 20\nline 21', new_string: 'x' });
  check('CRLF on disk does not defeat an LF needle', crlf.s === 20 && crlf.e === 21, JSON.stringify(crlf));
  write(path.join(rangeRepo, 'Entity.cs'), srcLines.join('\n'));

  // A whole-file Write that changes three srcLines is not a claim on the whole file.
  const rewritten = srcLines.slice();
  rewritten[9] = 'line 10 // touched';
  const wrote = rangeOf('Write', { content: rewritten.join('\n') });
  check('a Write is charged only to the lines it changes', wrote.s === 10 && wrote.e === 10, JSON.stringify(wrote));

  const wrote2 = rangeOf('Write', { content: srcLines.join('\n') });
  check('a Write that changes nothing claims nothing', wrote2.e < 1e9, JSON.stringify(wrote2));

  // And the conservative answer still stands where it must.
  const unlocatable = rangeOf('Edit', { old_string: 'nowhere in this file' });
  check('an unlocatable edit still falls back to the whole file', unlocatable.e >= 1e9, JSON.stringify(unlocatable));
  const rGone = pre.editTargetRange(rangeRepo, 'NoSuchFile.cs', { tool_name: 'Edit', tool_input: { old_string: 'x' } });
  check('a missing file falls back to the whole file', rGone.e >= 1e9, JSON.stringify(rGone));

  // ---- the merge request link comes back from the push ----
  // Creating one left a "1" in GitLab's sidebar and nothing else: the app matched only
  // ".../merge_requests/<number>", the link to an EXISTING one, while a fresh push is
  // answered with ".../merge_requests/new?..." - so the case that mattered never matched.
  console.log('\n[merge request link]');
  const mrExisting = 'remote: View merge request for UI_Update_#3:\n' +
    'remote:   https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/1\n' +
    'To https://gitlab.com/XGrandMaxX/ashenswarm.git';
  const mrNew = 'remote: To create a merge request for feat/x, visit:\n' +
    'remote:   https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fx';
  check('the link to an existing merge request is found',
    gitSvc.mergeRequestUrl(mrExisting) === 'https://gitlab.com/XGrandMaxX/ashenswarm/-/merge_requests/1',
    gitSvc.mergeRequestUrl(mrExisting));
  check('and so is the link to create one',
    /merge_requests\/new\?/.test(gitSvc.mergeRequestUrl(mrNew)), gitSvc.mergeRequestUrl(mrNew));
  check('an ordinary push offers no link',
    gitSvc.mergeRequestUrl('To https://gitlab.com/x/y.git\n   abc..def  dev -> dev') === '');

  // A no-op push has no GitLab response link: build the review form from the configured
  // remote instead. Cover every remote spelling the app accepts and the characters that
  // must not leak raw into a query string.
  const mrHttps = gitSvc.mergeRequestCreateUrl(
    'https://gitlab.com/acme/widgets.git', 'dev', 'main', 'Save working project');
  check('the fallback MR form is built from a GitLab HTTPS remote',
    mrHttps.startsWith('https://gitlab.com/acme/widgets/-/merge_requests/new?'), mrHttps);

  const mrScp = gitSvc.mergeRequestCreateUrl(
    'git@gitlab.com:acme/tools/widgets.git', 'dev', 'main');
  check('the fallback MR form accepts scp-style GitLab SSH remotes',
    mrScp.startsWith('https://gitlab.com/acme/tools/widgets/-/merge_requests/new?'), mrScp);

  const mrSsh = gitSvc.mergeRequestCreateUrl(
    'ssh://git@gitlab.example.com/acme/widgets.git', 'dev', 'main');
  check('the fallback MR form accepts ssh:// GitLab remotes and opens them over HTTPS',
    mrSsh.startsWith('https://gitlab.example.com/acme/widgets/-/merge_requests/new?'), mrSsh);

  const mrPort = gitSvc.mergeRequestCreateUrl(
    'https://code.company.test:8443/acme/widgets.git', 'dev', 'main');
  check('the fallback MR form preserves a self-hosted GitLab HTTPS port',
    mrPort.startsWith('https://code.company.test:8443/acme/widgets/-/merge_requests/new?'), mrPort);

  const mrBrandless = gitSvc.mergeRequestCreateUrl(
    'git@code.company.test:acme/widgets.git', 'dev', 'main');
  check('the fallback MR form supports a brandless self-hosted GitLab domain',
    mrBrandless.startsWith('https://code.company.test/acme/widgets/-/merge_requests/new?'), mrBrandless);

  const encodedSource = 'feature/fix browser & MR';
  const encodedTarget = 'release/\u03b2 + qa';
  const encodedTitle = 'Fix #42 / \u0442\u0435\u0441\u0442 & verify';
  const encodedMr = gitSvc.mergeRequestCreateUrl(
    'https://gitlab.com/acme/widgets.git', encodedSource, encodedTarget, encodedTitle);
  const encodedQuery = encodedMr ? new URL(encodedMr).searchParams : null;
  check('the fallback MR form round-trips encoded source, target and title',
    encodedQuery &&
      encodedQuery.get('merge_request[source_branch]') === encodedSource &&
      encodedQuery.get('merge_request[target_branch]') === encodedTarget &&
      encodedQuery.get('merge_request[title]') === encodedTitle &&
      !encodedMr.includes('#42') && !encodedMr.includes(' ') && !encodedMr.includes('\u0442\u0435\u0441\u0442'),
    encodedMr);
  check('known non-GitLab SaaS remotes never receive a made-up GitLab MR URL',
    gitSvc.mergeRequestCreateUrl('https://github.com/acme/widgets.git', 'dev', 'main') === '' &&
      gitSvc.mergeRequestCreateUrl('git@github.com:acme/widgets.git', 'dev', 'main') === '' &&
      gitSvc.mergeRequestCreateUrl('https://bitbucket.org/acme/widgets.git', 'dev', 'main') === '');

  // The warning is parsed inside push(), which otherwise requires a real server. Lock
  // the local parsing/return contract here without adding a network dependency.
  const mrServiceSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'git-service.js'), 'utf8');
  const mrPushBody = mrServiceSource.slice(
    mrServiceSource.indexOf('async function push(repo,'),
    mrServiceSource.indexOf('async function remotes(repo)', mrServiceSource.indexOf('async function push(repo,')),
  );
  check('MR push-option warnings are parsed from remote output and returned to the UI',
    /opts\.mergeRequest[\s\S]{0,300}?split\(\/\\r\?\\n\/\)[\s\S]{0,300}?push options/.test(mrPushBody) &&
      /mrWarningLine\s*\?\s*\{\s*mrWarning:\s*mrWarningLine\s*\}/.test(mrPushBody),
    mrPushBody.slice(0, 180));
});
