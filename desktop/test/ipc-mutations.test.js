#!/usr/bin/env node
'use strict';

/** Regression coverage for the per-repository IPC mutation gate and truthful Stage result. */

const gitSvc = require('../src/main/git-service');
const path = require('path');
const hidden = require('../src/main/hidden');
const lockModule = require('../src/main/lock-service');
const { LockService } = lockModule;
const {
  registerIpc, mutationsInFlight, userGitCanBypassMutationGate,
  reserveMutationShutdown, releaseMutationShutdown, mutationShutdownReserved,
} = require('../src/main/ipc');

let PASS = 0, FAIL = 0;
const failures = [];
// Production deadlines are unref'ed. Keep this mocked async fixture alive until
// every assertion completes, and fail if a blocked handler never settles.
const watchdog = setTimeout(() => {
  console.error('IPC mutation fixture did not complete');
  process.exit(1);
}, 15000);
function check(name, condition, detail = '') {
  if (condition) { PASS++; console.log(`  ✓ ${name}`); }
  else { FAIL++; failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  ✗ ${name}${detail ? ` (${detail})` : ''}`); }
}

const handlers = new Map();
const ipcMain = { handle(channel, fn) { handlers.set(channel, fn); } };
const repoManager = { repos: [{ path: 'D:/repo', name: 'initial fixture' }] };
const memberCalls = [];
const gitlabMembers = Object.fromEntries(['state','connect','disconnect','link','prepare','confirm','execute','retryCleanup']
  .map(name => [name, async (...args) => { memberCalls.push({ name, args }); return { connected: false }; }]));
const accountCalls = [];
const accountAuth = Object.fromEntries(['describe','state','begin','poll','cancel','disconnect']
  .map(name => [name, async (...args) => { accountCalls.push({ name, args }); return {}; }]));
registerIpc(ipcMain, { repoManager, isTrustedSender: () => true, gitlabMembers, accountAuth });
const invoke = (channel, payload) => handlers.get(channel)({}, payload);
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(condition, label) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(label);
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}
const repoA = process.platform === 'win32' ? 'D:/Team/Repo' : '/tmp/team/repo';
const repoB = process.platform === 'win32' ? 'd:/team/repo' : '/tmp/team/repo';

const originals = {
  stage: gitSvc.stage,
  commit: gitSvc.commit,
  unstage: gitSvc.unstage,
  recoverIndexLock: gitSvc.recoverIndexLock,
  runUserGit: gitSvc.runUserGit,
  statusAndBranch: gitSvc.statusAndBranch,
  hiddenList: hidden.list,
  lockMap: LockService.lockMap,
  autoClaimChanges: LockService.autoClaimChanges,
  lockReceive: LockService.receive,
  lockIsInitialized: LockService.isInitialized,
  lockInit: LockService.init,
  lockSync: LockService.sync,
  lockEnqueue: LockService.enqueue,
  lockSetConfig: LockService.setConfig,
};

(async () => {
  console.log('\n[ipc mutations]');
  try {
    check('normal renderer has no application registration or Client ID replacement channel', !handlers.has('account:configure')&&!handlers.has('account:registration'));
    for (const name of ['describe','state','begin','poll','cancel','disconnect']) {
      const response = await invoke('account:' + name, {});
      check('account ' + name + ' requires a registered repository', !response.ok && accountCalls.length === 0);
    }
    const accountState = await invoke('account:state', { repo: 'D:/repo' });
    check('account authorization uses canonical registered repository', accountState.ok && accountCalls[0].args[0] === path.resolve('D:/repo'));
    const absent = await invoke('team:gitlabState', {});
    const unknown = await invoke('team:gitlabPrepare', { repo: 'D:/unregistered', owner: 'Demo', userId: 2 });
    check('every GitLab channel requires a saved repository before any credential/network call',
      !absent.ok && !unknown.ok && memberCalls.length === 0);
    const memberState = await invoke('team:gitlabState', { repo: 'D:/repo' });
    check('saved GitLab requests receive only the canonical registered repository',
      memberState.ok && memberCalls.length === 1 && memberCalls[0].args[0] === path.resolve('D:/repo'));
    hidden.list = async () => [];
    LockService.lockMap = async () => ({});

    const stageProgress = [];
    gitSvc.stage = async (_, files, options) => {
      options.onBulkProgress({phase: 'prepare', completed: 1, total: files.length});
      options.onBulkProgress({phase: 'unexpected', completed: 1, total: files.length});
      options.onBulkProgress({phase: 'pack', completed: -1, total: files.length});
      return {ok: true};
    };
    const progressResult = await handlers.get('git:stage')({sender: {send: (...args) => stageProgress.push(args)}},
      {repo: 'D:/repo', files: ['progress.cs'], progressId: 123});
    check('Stage progress reaches only its requesting window with validated counters',
      progressResult.ok && stageProgress.length === 1 && stageProgress[0][0] === 'git:stageProgress' &&
      stageProgress[0][1].repo === path.resolve('D:/repo') && stageProgress[0][1].phase === 'prepare' && stageProgress[0][1].progressId === 123);
    stageProgress.length = 0;
    await handlers.get('git:stage')({sender: {send: (...args) => stageProgress.push(args)}},
      {repo: 'D:/repo', files: ['progress.cs'], progressId: 'untrusted'});
    check('Stage progress never echoes arbitrary request identifiers', stageProgress.length === 1 && !('progressId' in stageProgress[0][1]));
    gitSvc.stage = originals.stage;

    const modelReadError = new Error('write barrier cancelled repository model read');
    modelReadError.code = 'GIT_MODEL_READ_TRANSIENT';
    modelReadError.transient = true;
    modelReadError.aborted = true;
    modelReadError.timedOut = false;
    gitSvc.statusAndBranch = async () => { throw modelReadError; };
    const transientRead = await invoke('git:statusAndBranch', { repo: 'D:/repo' });
    check('transient Git model errors keep their safe retry metadata through IPC',
      transientRead.ok === false && transientRead.errorCode === 'GIT_MODEL_READ_TRANSIENT' &&
        transientRead.transient === true && transientRead.aborted === true && transientRead.timedOut === false,
      JSON.stringify(transientRead));
    gitSvc.statusAndBranch = originals.statusAndBranch;

    // Stop is a capability of the requesting window, never an arbitrary PID/command.
    const ownerWindow={send:()=>{}}, otherWindow={send:()=>{}};
    const ownerEvent={sender:ownerWindow}, foreignEvent={sender:otherWindow};
    let releaseCommit, enteredCommit=false, commitCalls=0;
    gitSvc.commit=async()=>{commitCalls++;enteredCommit=true;await new Promise(resolve=>releaseCommit=resolve);return {ok:true};};
    const runningCommit=handlers.get('git:commit')(ownerEvent,{repo:'D:/repo',message:'fixture',operationId:501});
    await waitFor(() => enteredCommit, 'Commit handler did not start');
    const queuedCommit=handlers.get('git:commit')(ownerEvent,{repo:'D:/repo',message:'queued fixture',operationId:502});
    await tick();
    const foreignStop=await handlers.get('git:stopOperation')(foreignEvent,{repo:'D:/repo',operationId:501});
    check('another window cannot stop an operation', foreignStop.ok && !foreignStop.data.ok);
    const queuedStop=await handlers.get('git:stopOperation')(ownerEvent,{repo:'D:/repo',operationId:502});
    const stopped=await queuedCommit;
    check('queued operation stops promptly and retains its structured result',queuedStop.data.ok &&
      !stopped.ok && stopped.stopped && stopped.errorCode==='OPERATION_STOPPED');
    const currentStop=await handlers.get('git:stopOperation')(ownerEvent,{repo:'D:/repo',operationId:501});
    // A stopped request may already own a queued reservation. It is retired after
    // its predecessor settles; either count must still prevent updater shutdown.
    check('safe stop leaves the running mutation/updater gate held',currentStop.data.mode==='safe-boundary' &&
      mutationsInFlight()>=1 && !reserveMutationShutdown());
    releaseCommit();const completed=await runningCommit;await tick();
    check('already-running commit reports success; stopped queued commit never runs',completed.ok && completed.data.ok &&
      commitCalls===1 && mutationsInFlight()===0);
    gitSvc.commit=originals.commit;

    // First-use setup belongs on the network lane, never as a hidden fetch in the read
    // worker. Prove every public action that historically bootstrapped still does so.
    let coordinationReady = false;
    const coordinationCalls = [];
    LockService.isInitialized = async () => coordinationReady;
    LockService.init = async (_repo, opts) => {
      coordinationCalls.push(['init', opts || {}]);
      coordinationReady = true;
      return { ok: true };
    };
    LockService.sync = async () => { coordinationCalls.push(['sync']); return { ok: true }; };
    LockService.enqueue = async () => { coordinationCalls.push(['enqueue']); return { ok: true }; };
    LockService.setConfig = async (_repo, key, value) => {
      coordinationCalls.push(['setConfig', key, value]);
      return { ok: true };
    };
    const firstSync = await invoke('lock:sync', { repo: 'D:/repo' });
    check('first Sync explicitly initialises coordination before syncing',
      firstSync.ok === true && coordinationCalls[0][0] === 'init' && coordinationCalls[1][0] === 'sync',
      JSON.stringify(coordinationCalls));
    coordinationReady = false;
    coordinationCalls.length = 0;
    const firstOwner = await invoke('lock:setConfig', {
      repo: 'D:/repo', key: 'owner', value: 'Maxim#install',
    });
    check('first owner save initialises with the desired identity before the local write',
      firstOwner.ok === true && coordinationCalls[0][0] === 'init' &&
        coordinationCalls[0][1].owner === 'Maxim#install' && coordinationCalls[1][0] === 'setConfig',
      JSON.stringify(coordinationCalls));
    coordinationReady = false;
    coordinationCalls.length = 0;
    const firstEnqueue = await invoke('lock:enqueue', {
      repo: 'D:/repo', files: ['Assets/Queued.prefab'], note: '',
    });
    check('first queue action retains its historical explicit bootstrap',
      firstEnqueue.ok === true && coordinationCalls.map((item) => item[0]).join(',') === 'init,enqueue',
      JSON.stringify(coordinationCalls));
    // Sync writes only the registry (refs/claude-connector/*), never .git/index, so it
    // belongs on the coordination queue. On the index queue it blocked both ways: a Stage
    // waited out a whole sync, and a sync queued behind a commit/checkout spent that wait
    // inside its own 20s-per-network-step ceiling and reported a timeout it never had.
    coordinationCalls.length = 0;
    const gateEvent = { sender: { send: () => {} } };
    let releaseHeld = null, heldEntered = false, laterCommitEntered = false;
    gitSvc.commit = async () => {
      if (heldEntered) { laterCommitEntered = true; return { ok: true }; }
      heldEntered = true;
      await new Promise((resolve) => { releaseHeld = resolve; });
      return { ok: true };
    };
    const heldCommit = handlers.get('git:commit')(gateEvent, {repo: 'D:/repo', message: 'holds the index gate'});
    await waitFor(() => heldEntered, 'Commit handler did not start');
    const queuedBehind = handlers.get('git:commit')(gateEvent, {repo: 'D:/repo', message: 'queued behind it'});
    const besideCommit = invoke('lock:sync', { repo: 'D:/repo' });
    // Raced, not awaited: on the index queue this deadlocks, and a hung suite is a worse
    // report than a failed assertion.
    const syncBesideCommit = await Promise.race([besideCommit,
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, blocked: true }), 500))]);
    check('Sync runs on the coordination queue, never behind an index writer',
      syncBesideCommit.ok === true && coordinationCalls.some((item) => item[0] === 'sync') &&
        laterCommitEntered === false,
      JSON.stringify(coordinationCalls));
    releaseHeld();
    await besideCommit; await heldCommit; await queuedBehind; await tick();
    gitSvc.commit = originals.commit;
    LockService.isInitialized = originals.lockIsInitialized;
    LockService.init = originals.lockInit;
    LockService.sync = originals.lockSync;
    LockService.enqueue = originals.lockEnqueue;
    LockService.setConfig = originals.lockSetConfig;

    const fatal = {
      ok: false,
      code: 128,
      errorCode: 'GIT_INDEX_LOCKED',
      retryable: true,
      lockPath: 'D:/repo/.git/index.lock',
      stderr: "fatal: Unable to create 'D:/repo/.git/index.lock': File exists.",
    };
    gitSvc.stage = async () => ({ ...fatal });
    const failed = await invoke('git:stage', { repo: 'D:/repo', files: ['a.cs', 'b.cs'] });
    check('Stage transports git add failure through the IPC envelope',
      failed.ok === true && failed.data.ok === false && failed.data.errorCode === 'GIT_INDEX_LOCKED',
      JSON.stringify(failed));
    check('failed Stage reports zero successful files', failed.data.staged === 0, JSON.stringify(failed.data));

    let stagedArgs = [];
    LockService.lockMap = async () => ({ 'held.cs': { state: 'busy', owner: 'teammate' } });
    gitSvc.stage = async (_repo, files) => { stagedArgs = files.slice(); return { ok: true, code: 0 }; };
    const partial = await invoke('git:stage', { repo: 'D:/repo', files: ['free.cs', 'held.cs'] });
    check('successful Stage counts only files actually passed to git add',
      partial.data.ok === true && partial.data.staged === 1 && stagedArgs.join(',') === 'free.cs',
      JSON.stringify({ data: partial.data, stagedArgs }));
    check('lock-blocked files stay explicit in the same result',
      partial.data.blocked.length === 1 && partial.data.blocked[0].path === 'held.cs');

    LockService.lockMap = async () => ({});
    let stageCalledWithoutRegistry = false;
    repoManager.repos.push({ path: repoA, name: 'background claim fixture' });
    LockService.lockMap = async () => { throw new Error('registry read timed out'); };
    gitSvc.stage = async () => { stageCalledWithoutRegistry = true; return { ok: true }; };
    const unchecked = await invoke('git:stage', { repo: repoA, files: ['held.asset'] });
    check('unavailable coordination cannot silently bypass a teammate lock',
      unchecked.data.ok === false && unchecked.data.errorCode === 'COORDINATION_UNAVAILABLE' &&
      unchecked.data.staged === 0 && !stageCalledWithoutRegistry);
    const uncheckedHunk = await invoke('git:apply', {repo: repoA, patch: '+++ b/held.asset\n', reverse: false});
    const uncheckedLines = await invoke('git:applyLines', {repo: repoA, file: 'held.asset', diff: '', selections: [], reverse: false});
    check('hunk and selected-line Stage also fail closed on unreadable coordination',
      uncheckedHunk.data.errorCode === 'COORDINATION_UNAVAILABLE' && uncheckedLines.data.errorCode === 'COORDINATION_UNAVAILABLE');
    LockService.lockMap = async () => ({});
    gitSvc.stage = async () => ({ ok: true, skipped: ['vanished.meta'] });
    const reconciled = await invoke('git:stage', { repo: repoA, files: ['live.asset', 'vanished.meta'] });
    check('vanished paths are excluded from the successful Stage count', reconciled.data.staged === 1);
    gitSvc.stage = async () => ({ ok: true, skipped: [], unchanged: ['deleted.asset'] });
    const repeatedDeletion = await invoke('git:stage', { repo: repoA, files: ['live.asset', 'deleted.asset'] });
    check('already-staged deletions are not counted as newly staged files', repeatedDeletion.data.staged === 1 && repeatedDeletion.data.unchanged[0] === 'deleted.asset');
    let finishAutoClaim;
    LockService.autoClaimChanges = async () => new Promise(resolve => { finishAutoClaim = resolve; });
    const backgroundClaim = invoke('lock:autoClaim', { repo: repoA, changedPaths: ['live.asset'] });
    await waitFor(() => !!finishAutoClaim, 'Background claim handler did not start');
    let indexEntered = 0;
    gitSvc.stage = async () => { indexEntered++; return { ok: true }; };
    gitSvc.commit = async () => { indexEntered++; return { ok: true }; };
    const quickStage = invoke('git:stage', { repo: repoA, files: ['live.asset'] });
    const quickCommit = invoke('git:commit', { repo: repoA, message: 'fixture commit' });
    await waitFor(() => indexEntered === 2, 'Index writes waited behind the background coordination lane');
    check('Stage and Commit do not queue behind background network auto-claims', indexEntered === 2);
    check('background registry writes still block unsafe updater shutdown', reserveMutationShutdown() === null);
    finishAutoClaim({ ok: true });
    await Promise.all([backgroundClaim, quickStage, quickCommit]);
    check('both mutation lanes release their activity counters', mutationsInFlight() === 0);
    gitSvc.unstage = async () => ({ ...fatal });
    const failedUnstage = await invoke('git:unstage', { repo: 'D:/repo', files: ['a.cs'] });
    check('Unstage transports the same structured lock failure',
      failedUnstage.ok === true && failedUnstage.data.ok === false && failedUnstage.data.errorCode === 'GIT_INDEX_LOCKED',
      JSON.stringify(failedUnstage));

    // Index-lock recovery is a filesystem mutation with a deliberately tiny trust surface.
    // Only a saved repository and the opaque token emitted by main may reach the service;
    // a renderer-supplied path must never become a deletion target.
    repoManager.repos = [{ path: repoA, name: 'Team Repo' }];
    const recoverCalls = [];
    gitSvc.recoverIndexLock = async (...args) => {
      recoverCalls.push(args);
      return { ok: true, recovered: true };
    };
    const recoveryToken = 'opaque-index-lock-token';
    const recovered = await invoke('git:recoverIndexLock', {
      repo: repoA,
      expectedToken: recoveryToken,
      lockPath: 'C:/Windows/System32/renderer-must-not-choose-this.lock',
    });
    check('index-lock recovery accepts a repository saved in GitConnector',
      recovered.ok === true && recovered.data.ok === true && recovered.data.recovered === true,
      JSON.stringify(recovered));
    check('index-lock recovery passes only repo and expectedToken, ignoring renderer lockPath',
      recoverCalls.length === 1 && recoverCalls[0].length === 2 &&
      recoverCalls[0][0] === path.resolve(repoA) && recoverCalls[0][1] === recoveryToken,
      JSON.stringify(recoverCalls));

    const unknownRecovery = await invoke('git:recoverIndexLock', {
      repo: `${repoA}-not-saved`,
      expectedToken: recoveryToken,
      lockPath: 'C:/victim.lock',
    });
    check('index-lock recovery refuses a repository not saved in GitConnector',
      unknownRecovery.ok === false && /not saved/.test(unknownRecovery.error) &&
      recoverCalls.length === 1,
      JSON.stringify(unknownRecovery));

    let releaseStageBeforeRecovery;
    let recoveryEntered = false;
    const recoveryOrder = [];
    gitSvc.stage = async () => {
      recoveryOrder.push('stage:start');
      await new Promise((resolve) => { releaseStageBeforeRecovery = resolve; });
      recoveryOrder.push('stage:end');
      return { ok: true, code: 0 };
    };
    gitSvc.recoverIndexLock = async () => {
      recoveryEntered = true;
      recoveryOrder.push('recover');
      return { ok: true, recovered: true };
    };
    const stageBeforeRecovery = invoke('git:stage', { repo: repoA, files: ['before-recovery.cs'] });
    await waitFor(() => !!releaseStageBeforeRecovery, 'Stage before recovery did not start');
    const queuedRecovery = invoke('git:recoverIndexLock', {
      repo: repoA, expectedToken: recoveryToken, lockPath: 'C:/ignored-again.lock',
    });
    await waitFor(() => mutationsInFlight() === 2 || recoveryEntered, 'Recovery did not enter the repository queue');
    check('index-lock recovery waits behind an active mutation in the same repository',
      !!releaseStageBeforeRecovery && recoveryEntered === false,
      JSON.stringify(recoveryOrder));
    releaseStageBeforeRecovery();
    const gatedRecovery = await Promise.all([stageBeforeRecovery, queuedRecovery]);
    check('queued index-lock recovery runs after Stage releases the repository gate',
      recoveryOrder.join('|') === 'stage:start|stage:end|recover' &&
      gatedRecovery.every((result) => result.ok && result.data.ok),
      JSON.stringify({ recoveryOrder, gatedRecovery }));

    // Two spellings of one Windows checkout must still be one queue. Hold the first real
    // handler open and prove the second has not entered gitSvc.stage yet.
    let releaseFirst;
    let entered = 0;
    let active = 0;
    let maxActive = 0;
    gitSvc.stage = async () => {
      const call = ++entered;
      active++;
      maxActive = Math.max(maxActive, active);
      if (call === 1) await new Promise((resolve) => { releaseFirst = resolve; });
      active--;
      return { ok: true, code: 0 };
    };
    const first = invoke('git:stage', { repo: repoA, files: ['one.cs'] });
    await waitFor(() => !!releaseFirst, 'First serialized Stage did not start');
    const second = invoke('git:stage', { repo: repoB, files: ['two.cs'] });
    await waitFor(() => mutationsInFlight() === 2 || entered > 1, 'Second Stage did not enter the repository queue');
    check('same-repository Stage calls are serialized before entering git', entered === 1 && maxActive === 1,
      JSON.stringify({ entered, maxActive }));
    releaseFirst();
    const serialResults = await Promise.all([first, second]);
    check('the queued Stage runs after the first and both complete',
      entered === 2 && serialResults.every((r) => r.ok && r.data.ok));

    // Shorten only this test's request budget, retaining the real IPC gate.
    const operationDeadline = require('../src/main/operation-deadline');
    const originalDeadlineRun = operationDeadline.run;
    let releaseDeadlineWriter, deadlineEntries = 0, nextLimit = 1000;
    operationDeadline.run = (command, work) => originalDeadlineRun(command, work, nextLimit);
    try {
      gitSvc.stage = async () => {
        if (++deadlineEntries === 1) await new Promise(resolve => { releaseDeadlineWriter = resolve; });
        return {ok: true, code: 0};
      };
      const writer = invoke('git:stage', {repo: repoA, files: ['first.cs']});
      await waitFor(() => !!releaseDeadlineWriter, 'Deadline writer did not start'); nextLimit = 35;
      const expired = await invoke('git:stage', {repo: repoA, files: ['must-not-start.cs']});
      check('queued request returns a structured timeout without releasing the active writer',
        expired.ok === false && expired.timedOut && expired.errorCode === 'OPERATION_TIMEOUT' &&
        expired.command === 'git:stage' && deadlineEntries === 1 && mutationsInFlight() >= 1 &&
        reserveMutationShutdown() === null,
        JSON.stringify({ expired, inFlight: mutationsInFlight(), deadlineEntries }));
      // The expired queue placeholder can remain counted until its blocked
      // predecessor settles. It must never run or release the active writer.
      nextLimit = 1000;
      const afterExpiry = invoke('git:stage', {repo: repoA, files: ['after.cs']});
      releaseDeadlineWriter();
      const completed = await Promise.all([writer, afterExpiry]);
      check('an expired queue entry never executes and does not wedge later Stage',
        deadlineEntries === 2 && completed.every(r => r.ok && r.data.ok) && mutationsInFlight() === 0);
    } finally { operationDeadline.run = originalDeadlineRun; }

    let releaseConsole;
    let stageEnteredDuringConsole = false;
    gitSvc.runUserGit = async () => {
      await new Promise((resolve) => { releaseConsole = resolve; });
      return { ok: true, code: 0 };
    };
    gitSvc.stage = async () => {
      stageEnteredDuringConsole = true;
      return { ok: true, code: 0 };
    };
    const consoleCommand = invoke('git:run', { repo: repoA, argv: ['add', 'from-console.cs'] });
    await waitFor(() => !!releaseConsole, 'Mutating console command did not start');
    const stageBehindConsole = invoke('git:stage', { repo: repoA, files: ['button.cs'] });
    await waitFor(() => mutationsInFlight() === 2 || stageEnteredDuringConsole, 'Stage did not queue behind the console writer');
    check('free-form console Git cannot race the Stage button for index.lock',
      stageEnteredDuringConsole === false);
    releaseConsole();
    await Promise.all([consoleCommand, stageBehindConsole]);
    check('Stage continues after the console command leaves the repository gate',
      stageEnteredDuringConsole === true);

    let releaseRead;
    let stageEnteredDuringRead = false;
    gitSvc.runUserGit = async () => {
      await new Promise((resolve) => { releaseRead = resolve; });
      return { ok: true, code: 0 };
    };
    gitSvc.stage = async () => {
      stageEnteredDuringRead = true;
      return { ok: true, code: 0 };
    };
    const consoleRead = invoke('git:run', { repo: repoA, argv: ['status', '--short'] });
    await waitFor(() => !!releaseRead, 'Read-only console command did not start');
    const stageBesideRead = invoke('git:stage', { repo: repoA, files: ['fast.cs'] });
    await waitFor(() => stageEnteredDuringRead, 'Stage waited behind a read-only console command');
    check('console status does not make Stage wait behind a read-only command', stageEnteredDuringRead === true);
    releaseRead();
    await Promise.all([consoleRead, stageBesideRead]);
    check('network reads bypass the index gate only without dangerous Git global options',
      userGitCanBypassMutationGate(['fetch', 'origin']) === true &&
      userGitCanBypassMutationGate(['-c', 'http.version=HTTP/1.1', 'fetch', 'origin']) === false &&
      userGitCanBypassMutationGate(['-C', 'D:/repo', 'push', 'origin']) === false &&
      userGitCanBypassMutationGate(['-c', 'alias.ship=!git add .', 'ship']) === false);

    // A rejected result is data, not a thrown gate failure, but either form must release
    // inFlight and let the next mutation start.
    let sequence = 0;
    let releaseError;
    gitSvc.stage = async () => {
      if (++sequence === 1) { await new Promise(resolve => { releaseError = resolve; }); return { ...fatal }; }
      return { ok: true, code: 0 };
    };
    const afterErrorA = invoke('git:stage', { repo: repoA, files: ['bad.cs'] });
    await waitFor(() => !!releaseError, 'Failing mutation did not start');
    const afterErrorB = invoke('git:stage', { repo: repoA, files: ['good.cs'] });
    await waitFor(() => mutationsInFlight() === 2 || sequence > 1, 'Follow-up mutation did not enter the repository queue');
    releaseError();
    const afterError = await Promise.all([afterErrorA, afterErrorB]);
    check('a failed mutation does not wedge its repository queue',
      afterError[0].data.ok === false && afterError[1].data.ok === true && sequence === 2,
      JSON.stringify(afterError));
    check('mutation activity returns to zero', mutationsInFlight() === 0, String(mutationsInFlight()));

    let releaseReceive;
    let receiveCalls = 0;
    LockService.receive = async () => {
      receiveCalls++;
      await new Promise((resolve) => { releaseReceive = resolve; });
      return { ok: true, written: true };
    };
    const receiveInFlight = invoke('lock:receive', {
      repo: repoA, path: 'Assets/Handoff.asset', blob: 'a'.repeat(40),
    });
    await waitFor(() => !!releaseReceive, 'Working-tree receive handler did not start');
    check('a working-tree hand-off participates in the mutation count',
      mutationsInFlight() === 1 && receiveCalls === 1,
      JSON.stringify({ inFlight: mutationsInFlight(), receiveCalls }));
    check('updater cannot reserve shutdown during a coordination write',
      reserveMutationShutdown() === null && !mutationShutdownReserved());
    releaseReceive();
    await receiveInFlight;

    const reservation = reserveMutationShutdown();
    check('updater atomically reserves a quiescent mutation gate',
      !!reservation && mutationShutdownReserved() && mutationsInFlight() === 0);
    const refusedDuringRestart = await invoke('git:stage', { repo: repoA, files: ['too-late.cs'] });
    check('a new mutation cannot enter after shutdown is reserved',
      refusedDuringRestart.ok === false && /restarting/.test(refusedDuringRestart.error || ''),
      JSON.stringify(refusedDuringRestart));
    const refusedReceive = await invoke('lock:receive', {
      repo: repoA, path: 'Assets/TooLate.asset', blob: 'b'.repeat(40),
    });
    check('a coordination worktree write cannot enter after shutdown is reserved',
      refusedReceive.ok === false && /restarting/.test(refusedReceive.error || '') && receiveCalls === 1,
      JSON.stringify({ refusedReceive, receiveCalls }));
    check('an unrelated caller cannot release the updater reservation',
      releaseMutationShutdown({}) === false && mutationShutdownReserved());
    check('the owner token releases the updater reservation',
      releaseMutationShutdown(reservation) === true && !mutationShutdownReserved());
  } finally {
    gitSvc.stage = originals.stage;
    gitSvc.commit = originals.commit;
    gitSvc.unstage = originals.unstage;
    gitSvc.recoverIndexLock = originals.recoverIndexLock;
    gitSvc.runUserGit = originals.runUserGit;
    gitSvc.statusAndBranch = originals.statusAndBranch;
    hidden.list = originals.hiddenList;
    LockService.lockMap = originals.lockMap;
    LockService.autoClaimChanges = originals.autoClaimChanges;
    LockService.receive = originals.lockReceive;
    LockService.isInitialized = originals.lockIsInitialized;
    LockService.init = originals.lockInit;
    LockService.sync = originals.lockSync;
    LockService.enqueue = originals.lockEnqueue;
    LockService.setConfig = originals.lockSetConfig;
    try { lockModule.dispose(); } catch { /* no worker may have been started */ }
  }

  console.log(`\n${FAIL ? 'FAIL' : 'ALL PASS'}: ${PASS} passed, ${FAIL} failed`);
  if (FAIL) {
    for (const failure of failures) console.error(' - ' + failure);
    process.exitCode = 1;
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
}).finally(() => { clearTimeout(watchdog); });
