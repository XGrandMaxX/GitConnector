'use strict';

/**
 * IPC surface for the renderer. Every handler is wrapped so a thrown error becomes
 * a structured { ok:false, error } instead of crashing the app.
 */

const path = require('path');
const repoAccess = require('./repo-access');
const appSettings = require('./app-settings');
const fileRecency = require('./file-recency');
const gitSvc = require('./git-service');
const changeSizes = require('./change-sizes').createChangeSizes({runGit:gitSvc.runGit});
const largeFiles = require('./git-large-files').createLargeFiles({runGit:gitSvc.runGit, writeBarrier:gitSvc.withRepoWriteBarrier});
const discardUndo = require('./discard-undo');
const conflictForecast = require('./conflict-forecast');
const operationDeadline = require('./operation-deadline');
const operationObserver = require('./operation-observer').createObserver();
const STOP_BETWEEN_STEPS = new Set(['git:stage','git:unstage','git:commit','git:fetch','git:push','git:inspectLargePush','git:prepareLargePush']);
const hidden = require('./hidden');
const { LockService } = require('./lock-service');
const { localReadFailure } = require('./coordination-read-error');
const claudeSetup = require('./claude-setup');
const { registeredRepoAsync, validateUserGitArgv, validateGitPayload } = require('./ipc-security');

/**
 * How many index-mutating git commands are running right now.
 *
 * This is the only thing that is genuinely unsafe to interrupt - a background fetch or
 * a registry read is not. The updater used to treat "a poll is happening" as busy,
 * which, with a poll every 8 seconds taking 2-5 of them, refused the restart about half
 * the time.
 */
let inFlight = 0;
const mutationsInFlight = () => inFlight;
let shutdownReservation = null;
let authentication = null;
let accountAuthentication = null;
function cancelAuthentication(repo) { accountAuthentication?.cancel(repo); return authentication?.cancel(repo); }
function recoverAuthentication(repo) {
  if (mutationShutdownReserved()) return Promise.resolve({ ok: false, errorCode: 'AUTH_CANCELLED' });
  return authentication?.recover(repo) || Promise.resolve({ ok: false, errorCode: 'AUTH_HELPER_UNAVAILABLE' });
}

/**
 * Atomically stop new index/ref mutations once an installer has reached its final gate.
 * JavaScript runs this check-and-set in one turn, so no renderer mutation can enter
 * between observing inFlight === 0 and reserving shutdown.
 */
function reserveMutationShutdown() {
  if (shutdownReservation || inFlight !== 0) return null;
  shutdownReservation = Object.freeze({ kind: 'update-shutdown' });
  return shutdownReservation;
}
function releaseMutationShutdown(token) {
  if (!token || shutdownReservation !== token) return false;
  shutdownReservation = null;
  return true;
}
const mutationShutdownReserved = () => !!shutdownReservation;

const gitHooks = require('./git-hooks');

// A commit count changes only when a source ref moves. The overview is polled every few
// seconds, while rev-list --count --all can walk a large graph for hundreds of milliseconds.
// Keep the answer against the already-computed refs signature and bound the map so closing
// many repositories during one long Windows session cannot retain them forever.
const commitCountCache = new Map();
const MAX_OVERVIEW_CACHE = 48;
function rememberCommitCount(repo, refsSig, count) {
  commitCountCache.delete(repo);
  commitCountCache.set(repo, { refsSig, count });
  while (commitCountCache.size > MAX_OVERVIEW_CACHE) {
    commitCountCache.delete(commitCountCache.keys().next().value);
  }
  return count;
}

/** Absence is empty; a failed policy read must never authorize a mutation. */
async function hiddenSet(repo) {
  return new Set(await hidden.list(repo, gitSvc.out));
}

function coordinationCheckFailure() {
  return {ok: false, staged: 0, errorCode: 'COORDINATION_UNAVAILABLE',
    error: 'Local coordination could not be checked. Retry Stage after the registry becomes available.'};
}

/**
 * The working-tree status with hidden files taken out.
 *
 * ONE function, used by every caller, on purpose. The list is read on two channels - the
 * combined overview the window polls, and the plain status read - and filtering only the
 * second one would have left the hidden files showing in the main list, which is the only
 * place anybody looks. A hidden file has to be hidden on every route or it is not hidden.
 */
async function statusFiltered(repo) {
  const [st, gone] = await Promise.all([gitSvc.status(repo), hiddenSet(repo)]);
  return filterStatus(await markerStatus(repo, st), gone);
}

async function markerStatus(repo, st) {
  const result = await gitSvc.conflictMarkers(repo).catch(() => ({ ok: false, files: [] }));
  // Stage/Unstage deliberately cancel disposable reads. Keep the last UI model
  // and use its normal post-write refresh instead of publishing a false warning.
  if (result.deferred) throw require('./git-model-read').modelReadError(['grep'], {
    aborted:true, stderr:'Conflict-marker display scan interrupted by a repository update.',
  });
  return { ...st, markerConflicts: result.files, markerScanFailed: !result.ok };
}

/** One Git status walk supplies both file rows and branch/ahead counters. */
async function statusAndBranchFiltered(repo) {
  const [model, gone] = await Promise.all([gitSvc.statusAndBranch(repo), hiddenSet(repo)]);
  return { ...model, status: filterStatus(await markerStatus(repo, model.status), gone) };
}

function filterStatus(st, gone) {
  if (!gone.size) return st;
  const keep = (e) => !gone.has(typeof e === 'string' ? e : e.path);
  return {
    ...st,
    staged: st.staged.filter(keep),
    unstaged: st.unstaged.filter(keep),
    untracked: st.untracked.filter(keep),
    conflicted: st.conflicted.filter(keep),
    markerConflicts: (st.markerConflicts || []).filter(keep),
    hiddenMarkerCount: (st.markerConflicts || []).filter(row => !keep(row)).length,
    hiddenCount: gone.size,
  };
}

// These commands do not write the current working tree/index, so a slow console Fetch,
// Push or history read must not sit in front of the Stage button. Unknown commands remain
// conservative: aliases and newer Git subcommands may run arbitrary mutations.
const USER_GIT_READ_OR_NETWORK = new Set([
  'status', 'log', 'diff', 'show', 'fetch', 'push', 'ls-files', 'ls-tree',
  'rev-parse', 'rev-list', 'for-each-ref', 'cat-file', 'grep', 'blame',
  'describe', 'name-rev', 'shortlog',
]);

function userGitSubcommand(argv) {
  const checked = validateUserGitArgv(argv);
  return checked.ok ? checked.command : '';
}

function userGitCanBypassMutationGate(argv) {
  return USER_GIT_READ_OR_NETWORK.has(userGitSubcommand(argv));
}

function registerIpc(ipcMain, { repoManager, engineReady = null, isTrustedSender = () => false, gitlabMembers, profiles, accountAuth, pickCloneParent, pickProjectFolder, onAuthenticationVerified = () => {}, onPushed = () => {} }) {
  const gateRepo = Symbol('validated physical repository');
  const previewCapability = Symbol('owned preview request');
  const previewReaders = new WeakMap();
  const ready = engineReady ? Promise.resolve(engineReady).finally(() => { inFlight--; }) : Promise.resolve();
  if (engineReady) inFlight++;
  ready.catch(() => {});
  accountAuthentication = accountAuth || null;
  const setupOptions = { repoManager, isTrustedSender,
    offline: () => appSettings.get().offlineMode === true,
    enter: () => {
      if (shutdownReservation) return null;
      inFlight++;
      return () => { inFlight--; };
    },
  };
  require('./repo-clone').registerCloneIpc(ipcMain, { ...setupOptions,
    chooseParent: pickCloneParent || (async () => null),
  });
  require('./repo-connect').registerConnectIpc(ipcMain, { ...setupOptions,
    chooseFolder: pickProjectFolder || (async () => null),
  });
  const handle = (channel, fn) => {
    ipcMain.handle(channel, async (evt, payload = {}) => {
      const started = Date.now();
      let observed = null;
      let ownedPreview = null;
      try {
        if (!isTrustedSender(evt)) throw new Error('IPC request rejected: untrusted renderer');
        // Register ownership before asynchronous repository validation. Close or a
        // newer request must cancel a read that is still waiting for filesystem I/O.
        if (channel === 'git:wipRead' && typeof payload.requestId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(payload.requestId)) {
          previewReaders.get(evt.sender)?.controller.abort();
          const request = { id: payload.requestId, controller: new AbortController() };
          const onDestroyed = () => { request.controller.abort(); if (previewReaders.get(evt.sender) === request) previewReaders.delete(evt.sender); };
          const onAborted = () => evt.sender.removeListener('destroyed', onDestroyed);
          ownedPreview = { request, onDestroyed, onAborted };
          previewReaders.set(evt.sender, request);
          evt.sender.once('destroyed', onDestroyed);
          request.controller.signal.addEventListener('abort', onAborted, { once: true });
          payload = { ...payload, [previewCapability]: request };
        }
        if (/^(?:agents|claude|hooks):/.test(channel)) await ready;
        if (/^(?:repo|git|hidden|hooks|lock|team|profile|account):/.test(channel) ||
            (payload && Object.prototype.hasOwnProperty.call(payload, 'repo'))) {
          const saved = await registeredRepoAsync(repoManager, payload && payload.repo);
          if (!saved) throw Object.assign(new Error('IPC request rejected: repository is not saved in GitConnector'), { code: 'UNKNOWN_REPOSITORY' });
          // Aliases of a saved repository share its cache keys and mutation gate.
          const physical = await require('fs').promises.realpath(saved).catch(() => saved);
          if (await registeredRepoAsync(repoManager, saved) !== saved) throw Object.assign(
            new Error('IPC request rejected: repository is not saved in GitConnector'), { code: 'UNKNOWN_REPOSITORY' });
          // The fast saved-path lookup never walks unrelated projects. Resolve only
          // this project for writer serialization, including duplicate junction tabs.
          payload = { ...payload, repo: saved, [gateRepo]: physical };
        }
        validateGitPayload(channel, payload);
        observed = operationObserver.start(channel, payload, evt.sender);
        const work = () => fn(payload, evt);
        const data = await operationDeadline.run(channel,
          () => observed && !STOP_BETWEEN_STEPS.has(channel) ? operationDeadline.finishSafely(work) : work(),
          operationDeadline.limitFor(channel), {
            onControl: control => operationObserver.control(observed, control),
            onStep: step => operationObserver.step(observed, step),
          });
        return { ok: true, data, durationMs: Date.now() - started, ...(observed ? {steps:observed.steps} : {}) };
      } catch (err) {
        const failure = { ok: false, error: err && err.message ? err.message : String(err) };
        if (err?.code === 'UNKNOWN_REPOSITORY') failure.errorCode = err.code;
        if (err && err.code === 'HIDDEN_METADATA_UNAVAILABLE') failure.errorCode = err.code;
        Object.assign(failure, localReadFailure(err) || {});
        failure.durationMs = Date.now() - started;
        if (err && err.code === 'OPERATION_TIMEOUT') {
          Object.assign(failure, { errorCode: err.code, timedOut: true,
            command: err.command, timeoutMs: err.timeoutMs });
        }
        if (err && err.code === 'OPERATION_STOPPED') {
          Object.assign(failure, {errorCode: err.code, stopped:true, command:err.command});
        }
        if (observed) failure.steps = observed.steps;
        // Authoritative Git model reads distinguish cancellation/timeout from an actual
        // repository failure. Preserve only this small, renderer-safe diagnostic surface:
        // the window can retain its last model and retry without showing a five-minute
        // critical toast for an expected write-barrier cancellation.
        if (err && (err.code === 'GIT_MODEL_READ_TRANSIENT' || err.code === 'GIT_MODEL_READ_FAILED')) {
          failure.errorCode = err.code;
          failure.transient = err.transient === true;
          if (err.memoryPressure === true) failure.memoryPressure = true;
          failure.aborted = err.aborted === true;
          failure.timedOut = err.timedOut === true;
          failure.command = String(err.command || 'Git').slice(0,64);
          failure.stderr = String(err.detail || '').slice(0,3000);
        }
        return failure;
      } finally {
        if (ownedPreview) {
          evt.sender.removeListener('destroyed', ownedPreview.onDestroyed);
          ownedPreview.request.controller.signal.removeEventListener('abort', ownedPreview.onAborted);
          if (previewReaders.get(evt.sender) === ownedPreview.request) previewReaders.delete(evt.sender);
        }
        operationObserver.finish(observed);
      }
    });
  };

  /**
   * Index-mutating handlers run one at a time. Two of them in flight together (a fast
   * double-click on Stage, or Commit landing while a hunk is being applied) means two
   * git processes racing for .git/index.lock, and the loser dies with a fatal.
   *
   * Fetch and Push stay outside this gate because they do not change the working-tree
   * index, and a hung network call must never block staging. Pull is gated because it can
   * merge/rebase and write both. Cross-process contention (IDEs, hooks, another Git client)
   * is handled by the retry in git-service, since no in-process mutex can reach it.
   */
  // One writer per repository, rather than one writer for the whole application.
  //
  // A global gate made an index operation in project A wait behind a stash/commit in
  // project B. Besides feeling inexplicably slow, it still did not protect Pull in the
  // SAME repository because Pull used a different path. Keying the queue by the resolved
  // repository keeps index/ref mutations ordered where they can collide and lets unrelated
  // repositories make progress independently.
  const repoGates = new Map();
  // Background auto-claims write only registry metadata, never the working index.
  // Both lanes still participate in the updater's atomic shutdown reservation.
  const coordinationGates = new Map();
  const repoGateKey = (value) => {
    let resolved;
    try { resolved = value ? path.resolve(value) : '__app__'; }
    catch { resolved = String(value || '__app__'); }
    // The same Windows checkout can arrive with a different drive-letter/path case from
    // the updater, a restored tab, or a manually re-added repository. It is still one
    // index and therefore must still be one mutation queue.
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const enqueueMutation = (payload, fn, gates = repoGates) => {
      if (shutdownReservation) {
        return Promise.reject(new Error('the application is restarting for an update'));
      }
      const repo = repoGateKey(payload && (payload[gateRepo] || payload.repo));
      // Count accepted queued writes too: quit/update must not slip into the gap
      // between a completed writer and the next already-accepted operation.
      inFlight++;
      const run = () => {
        operationDeadline.checkQueued(); // expired/stopped queue entries must never mutate the repository
        return Promise.resolve()
          .then(() => fn(payload));
      };
      const before = gates.get(repo) || Promise.resolve();
      const current = before.then(run, run).finally(() => { inFlight--; }); // a rejection must not wedge the queue
      gates.set(repo, current);
      current.finally(() => {
        // Do not delete a newer operation that joined while this one was running.
        if (gates.get(repo) === current) gates.delete(repo);
      }).catch(() => {}); // cleanup's derived Promise must not become unhandled
      // Race the WAIT only, not a running write or its process-tree cleanup.
      // Once run() starts, the outer request still waits for the actual operation.
      const waiting = operationDeadline.waitQueued(before);
      return waiting.then(() => current);
  };
  const handleMut = (channel, fn) => {
    handle(channel, (payload, evt) => enqueueMutation(payload, value => fn(value, evt)));
  };
  handle('git:stopOperation', (payload, evt) => operationObserver.requestStop(evt.sender, payload));
  const handleCoordinationMut = (channel, fn) => {
    handle(channel, (payload) => enqueueMutation(payload, fn, coordinationGates));
  };

  /**
   * Bootstrap coordination only from an explicitly network-capable IPC mutation.
   *
   * The read worker must never hide a fetch inside setConfig/enqueue, but those actions
   * historically doubled as first-run setup. Keeping the orchestration here preserves that
   * behaviour without weakening the worker-lane boundary.
   */
  const ensureCoordinationInitialized = async (repo, opts = {}) => {
    if (await LockService.isInitialized(repo)) return;
    const initialized = await LockService.init(repo, opts);
    if (!initialized || initialized.ok === false) {
      throw new Error((initialized && initialized.error) || 'coordination could not be initialised');
    }
  };

  // The preload deliberately exposes one generic invoke bridge, so a renderer channel must
  // not be able to name an arbitrary directory as `repo` and turn the scoped editor into a
  // general filesystem writer. Only repositories already saved in the app are eligible.
  const editorRepoKey = (value) => {
    try {
      const resolved = path.resolve(String(value || ''));
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    } catch { return ''; }
  };
  const editorRepoKnown = (repo) => {
    const wanted = editorRepoKey(repo);
    if (!wanted) return false;
    const entries = Array.isArray(repoManager && repoManager.repos)
      ? repoManager.repos
      : (repoManager && typeof repoManager.list === 'function' ? repoManager.list() : []);
    return entries.some((entry) => editorRepoKey(entry && entry.path) === wanted);
  };
  const unknownEditorRepo = () => ({
    ok: false,
    editable: false,
    reason: 'invalid-repository',
    code: 'UNKNOWN_REPOSITORY',
    error: 'Open this repository in GitConnector before editing its files.',
  });

  // ---- repositories ------------------------------------------------------
  handle('repos:list', () => repoManager.listSaved ? repoManager.listSaved() : repoManager.list());
  handle('repo:describe', ({ repo }) => repoManager.describe(repo));
  handle('repos:readFork', () => repoManager.readForkRepos());
  handle('repos:importFork', () => repoManager.importFromFork());
  handle('repos:add', ({ path, name }) => repoManager.add(path, name));
  handle('repos:remove', ({ path }) => repoManager.remove(path));
  handle('repos:reorder', ({ order }) => repoManager.reorder(order));

  /**
   * A cheap, local-only overview of every saved project for Team Radar.
   *
   * Radar is opened deliberately; it never adds a second background network poller. Two
   * repositories are inspected at once so a large list cannot start a git.exe/Defender
   * storm, and a short cache makes closing/reopening the screen instant.
   */
  const radarCache = new Map();
  const RADAR_TTL_MS = 15000;
  const radarOne = async (entry, force) => {
    const cached = radarCache.get(entry.path);
    const offline = require('./engine').coordinationMode.isOffline();
    if (!force && cached && cached.value.offline === offline && Date.now() - cached.at < RADAR_TTL_MS) return cached.value;
    if (entry.exists === false) {
      const value = { ...entry, missing: true, refreshedAt: Date.now() };
      radarCache.set(entry.path, { at: Date.now(), value });
      return value;
    }
    try {
      const [gitOverview, coordination] = await Promise.all([
        gitSvc.statusAndBranch(entry.path),
        LockService.summary(entry.path).catch(() => ({ initialized: false })),
      ]);
      const status = gitOverview.status || { staged: [], unstaged: [], untracked: [], conflicted: [] };
      const changed = new Set([...(status.staged || []), ...(status.unstaged || []), ...(status.untracked || [])]
        .map(row => typeof row === 'string' ? row : row.path || row.file));
      // One count per file and person: a script carries a whole-file and a line record.
      const names = new Map((coordination.members || []).flatMap(m => [m.owner, ...(m.aliases || [])].map(owner => [owner, m.ownerName])));
      const people = new Map(), shared = new Set();
      for (const lock of coordination.others || []) {
        const name = names.get(lock.owner) || String(lock.owner).split(/[@#]/)[0];
        if (!people.has(name)) people.set(name, new Set());
        people.get(name).add(lock.path);
        if (changed.has(lock.path)) shared.add(lock.path);
      }
      const value = {
        ...entry,
        branch: gitOverview.branch || null,
        changes: (status.staged || []).length + (status.unstaged || []).length +
          (status.untracked || []).length,
        staged: (status.staged || []).length,
        conflicts: (status.conflicted || []).length,
        mine: (coordination.mine || []).length,
        people: [...people].map(([name, files]) => ({ name, files: files.size })),
        shared: shared.size,
        waiting: (coordination.queue || []).length,
        initialized: coordination.initialized === true,
        offline,
        access: repoAccess.get(entry.path),
        refreshedAt: Date.now(),
      };
      radarCache.set(entry.path, { at: Date.now(), value });
      // A weeks-long tray session must not remember every repository ever removed.
      while (radarCache.size > 48) radarCache.delete(radarCache.keys().next().value);
      return value;
    } catch (err) {
      return { ...entry, error: err && err.message ? err.message : String(err), refreshedAt: Date.now() };
    }
  };
  handle('repos:radar', async ({ force, path: only }) => {
    const entries = repoManager.list().filter(entry => !only || entry.path === only);
    const result = new Array(entries.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < entries.length) {
        const i = cursor++;
        result[i] = await radarOne(entries[i], force === true);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, entries.length) }, () => worker()));
    return result;
  });

  // ---- one-shot overview for the Changes view ----------------------------
  handle('repo:overview', async ({ repo }) => {
    // Start dependent reads as soon as their own input is ready. A slow Unity index
    // walk must not hold the cheap ref count or the independent incoming-file check.
    const refsPromise = gitSvc.refsSignature(repo);
    const coordinationPromise = LockService.summary(repo);
    const countPromise = refsPromise.then(async (refsSig) => {
      const cachedCount = commitCountCache.get(repo);
      return cachedCount && cachedCount.refsSig === refsSig
        ? cachedCount.count
        : rememberCommitCount(repo, refsSig, await gitSvc.commitCount(repo));
    });
    const stalePromise = coordinationPromise.then((coordination) => {
      if (!coordination || !coordination.integrationBranch) return [];
      return gitSvc.upstreamStale(repo, {
        remote: coordination.remote || 'origin',
        integrationBranch: coordination.integrationBranch,
      }).catch(() => []);
    });
    const [gitOverview, gone, locks, coordination, refsSig, commitCount, stale] = await Promise.all([
      gitSvc.statusAndBranch(repo),
      hiddenSet(repo),
      LockService.lockMap(repo),
      coordinationPromise,
      // One line naming every branch and its tip. The sidebar only needs redrawing when
      // this changes; the poll can compare it and skip the multi-command branches() read
      // otherwise - which is why a deleted branch lingered in the list until the next
      // manual action instead of vanishing on the next tick.
      refsPromise,
      countPromise,
      stalePromise,
    ]);
    const branch = gitOverview.branch;
    const status = filterStatus(await markerStatus(repo, gitOverview.status), gone);
    // A branch that tracks nothing has no "behind" of its own, so the Pull badge stayed
    // empty while the shared branch moved on - and the first word about it was a push
    // being refused. Measure against the shared branch instead, and say which one it is.
    if (!branch.upstream && coordination && coordination.integrationBranch) {
      const remotes = await gitSvc.remotes(repo).catch(() => []);
      const first = (remotes || [])
        .map((r) => (typeof r === 'string' ? r : r.name))
        .filter(Boolean);
      const remote = first.includes('origin') ? 'origin' : first[0];
      if (remote) {
        branch.compare = await gitSvc
          .aheadBehind(repo, `${remote}/${coordination.integrationBranch}`)
          .catch(() => null);
      }
    }
    return {
      branch, status, locks, coordination, commitCount, refsSig, stale,
      // Never infer access from cached remote-tracking refs: those stay on disk forever
      // after an account is removed, which is exactly why the stale branch/team UI lied.
      repositoryAccess: repoAccess.get(repo),
    };
  });

  // A filesystem watcher means "working-tree bytes changed", not "the repository graph,
  // remotes and coordination registry all changed". The old route rebuilt that entire
  // overview for every Unity/Rider save burst. This fast route is deliberately mergeable
  // into the last full overview in the renderer: local status and lock ownership are the
  // only pieces a disk save can make immediately relevant.
  handle('repo:localOverview', async ({ repo, statusOnly }) => {
    // Stage / Unstage only moves index entries. Lock ownership cannot change as a
    // consequence, so do not rebuild the (potentially remote-backed) coordination map
    // before the moved row can appear. Filesystem saves still use the wider local route.
    if (statusOnly) return { status: await statusFiltered(repo) };
    const [status, locks] = await Promise.all([
      statusFiltered(repo),
      LockService.lockMap(repo),
    ]);
    return { status, locks };
  });
  handle('repo:fileTimes', ({repo,paths}) => appSettings.get().recentFileIndicators
    ? fileRecency.read(repo,paths) : {enabled:false,files:[]});
  // Independent metadata read: never delay the file list or an index mutation.
  handle('repo:changeSizes', ({repo,staged,unstaged}) => changeSizes.measure(repo,{staged,unstaged}));
  const hintsEnabled = repo => require('./engine').config.loadLocalConfig(repo).aiHints === true;
  handle('repo:aiHints', ({repo,version}) => hintsEnabled(repo)
    ? require('./engine').hints.list(repo,version) : {version:'off',rows:[]});
  handle('repo:hintPreview', async ({repo,file,line,hash}) => {
    const hints = require('./engine').hints;
    if (!hintsEnabled(repo) || !hints.safeFile(file) || !Number.isInteger(line) || line < 1 || line > 50000) return {state:'unavailable'};
    const result = await gitSvc.readWorkingFile(repo,file);
    if (!result.editable) return {state:'unavailable'};
    if (hints.digest(result.text) !== hash) return {state:'stale'};
    return hints.preview(result.text,file,line);
  });
  const teamHintsAllowed = repo => !require('./engine').coordinationMode.isOffline() &&
    !['denied','auth-required'].includes(repoAccess.get(repo).state);
  handle('lock:teamHints', async ({repo}) => {
    if (!teamHintsAllowed(repo)) return [];
    const hints = await LockService.teamHints(repo);
    return teamHintsAllowed(repo) ? hints : [];
  });
  handleCoordinationMut('lock:shareHint', ({repo,id}) =>
    teamHintsAllowed(repo) && typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
      ? LockService.shareHint(repo,id) : {ok:false});

  // Explicit and local-only: Conflict Forecast does a few deeper comparisons, so it runs
  // when the person opens/refreshes the forecast rather than on the eight-second poll.
  handle('repo:forecast', async ({ repo }) => {
    const [gitOverview, gone, coordination] = await Promise.all([
      gitSvc.statusAndBranch(repo),
      hiddenSet(repo),
      LockService.summary(repo).catch(() => ({ initialized: false })),
    ]);
    gitOverview.status = filterStatus(gitOverview.status, gone);
    const paths = [...new Set([
      ...(gitOverview.status.staged || []),
      ...(gitOverview.status.unstaged || []),
      ...(gitOverview.status.untracked || []),
      ...(gitOverview.status.conflicted || []),
    ].map((item) => typeof item === 'string' ? item : item && item.path).filter(Boolean))];
    // The git-side forecast knows about local/branch/incoming overlap. The coordination
    // engine additionally knows about transfer refs waiting to be received; ask both in
    // parallel and add only that non-overlapping fact, so claim risks are not duplicated.
    const [result, coordinationFacts] = await Promise.all([
      conflictForecast.build(repo, { gitSvc, gitOverview, coordination }),
      LockService.conflictForecast(repo, { paths }).catch(() => null),
    ]);
    for (const risk of (coordinationFacts && coordinationFacts.risks) || []) {
      if (risk.kind !== 'incoming-handoff-overwrite') continue;
      result.risks.push({
        level: risk.severity || 'critical',
        kind: risk.kind,
        path: risk.targetPath,
        relatedPath: risk.claimPath !== risk.targetPath ? risk.claimPath : '',
        owner: risk.owner || '',
        regions: risk.regions || null,
        overlap: risk.overlapRegions || [],
        message: 'An incoming hand-off would overwrite local work in this file.',
      });
    }
    const rank = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
    result.risks.sort((a, b) =>
      (rank[a.level] ?? 9) - (rank[b.level] ?? 9) || String(a.path).localeCompare(String(b.path)));
    result.counts = result.risks.reduce((acc, risk) => {
      acc[risk.level] = (acc[risk.level] || 0) + 1;
      return acc;
    }, {});
    return result;
  });

  // ---- git reads ---------------------------------------------------------
  handle('git:branchInfo', ({ repo }) => gitSvc.branchInfo(repo));
  handle('git:statusAndBranch', ({ repo }) => statusAndBranchFiltered(repo));
  handle('git:aheadBehind', ({ repo, ref }) => gitSvc.aheadBehind(repo, ref));
  /**
   * The file list, minus anything hidden.
   *
   * Filtered HERE rather than in the window, for the same reason staging is gated here: every
   * view of the working tree comes through this one channel, so a hidden file cannot reappear
   * in a list somebody adds later. An untracked file is already gone at the git level - it is
   * in .git/info/exclude - and this covers the tracked ones, which no exclude rule can touch.
   */
  handle('git:status', ({ repo }) => statusFiltered(repo));
  handle('hidden:list', ({ repo }) => hidden.list(repo, gitSvc.out));
  handle('hidden:info', ({ repo }) => hidden.info(repo, gitSvc.out));
  handle('hidden:read', ({ repo, file }) => hidden.read(repo, file));
  handleMut('hidden:remove', ({ repo, files }) => hidden.remove(repo, files, gitSvc.out));
  handleMut('hidden:hide', ({ repo, files }) => hidden.hide(repo, files, gitSvc.out));
  handleMut('hidden:unhide', ({ repo, files }) => hidden.unhide(repo, files, gitSvc.out));
  handleMut('hidden:ignore', ({ repo, files }) => hidden.ignore(repo, files, gitSvc.out, gitSvc.runGit));
  handle('git:log', ({ repo, limit }) => gitSvc.log(repo, limit));
  handle('git:subjects', ({ repo, limit }) => gitSvc.subjects(repo, limit));
  handle('git:branches', ({ repo, includePush }) => gitSvc.branches(repo, {includePush: includePush === true}));
  handle('git:tags', ({ repo }) => gitSvc.tags(repo));
  handle('git:stashes', ({ repo }) => gitSvc.stashes(repo));
  handle('git:diff', ({ repo, file, staged, full }) => gitSvc.diff(repo, file, { staged, full }));
  handle('git:fullFile', ({ repo, file, staged }) => gitSvc.fullFile(repo, file, { staged }));
  handle('git:readWorkingFile', ({ repo, file }) =>
    editorRepoKnown(repo) ? gitSvc.readWorkingFile(repo, file) : unknownEditorRepo());
  handle('git:findWorkingSymbol', ({
    repo, symbol, files, currentFile, currentText, expectedSnapshot, scopeLimited,
  }) =>
    editorRepoKnown(repo)
      ? gitSvc.findWorkingSymbol(repo, symbol, files, {
        currentFile, currentText, expectedSnapshot, scopeLimited,
      })
      : unknownEditorRepo());
  handle('git:cancelWorkingSymbol', ({ repo }) =>
    editorRepoKnown(repo) ? gitSvc.cancelWorkingSymbolSearch(repo) : unknownEditorRepo());
  handle('git:commitFiles', ({ repo, sha, parents }) => gitSvc.commitFiles(repo, sha, parents));
  handle('git:commitDetail', ({ repo, sha }) => gitSvc.commitDetail(repo, sha));
  handle('git:treeFiles', ({ repo, sha }) => gitSvc.treeFiles(repo, sha));
  handle('git:fileAtCommit', ({ repo, sha, file }) => gitSvc.fileAtCommit(repo, sha, file));
  handle('git:blobBase64', ({ repo, rev, file }) => gitSvc.blobBase64(repo, rev, file));
  handle('git:commitFileDiff', ({ repo, sha, file, from }) => gitSvc.commitFileDiff(repo, sha, file, from));

  // ---- git mutations -----------------------------------------------------
  /**
   * Save from the built-in editor only when a teammate does not hold a whole-file lock or
   * overlapping Lite-Lock lines. Keeping both checks in main means keyboard Save and any
   * future editor UI cannot bypass coordination.
  */
  handleMut('git:writeWorkingFile', async ({ repo, file, text, expectedSnapshot }) => {
    if (!editorRepoKnown(repo)) return unknownEditorRepo();
    return gitSvc.writeWorkingFile(repo, file, {
      text,
      expectedSnapshot,
      // One late verdict covers both Full Lock and overlapping Lite-Lock lines. It runs
      // after the stale hash check, so a lock published while the editor was open cannot
      // slip through a map captured earlier.
      editGuard: (safePath, range) => LockService.editGuard(repo, safePath, range),
    });
  });

  // A renderer can repeat the opaque token returned with an index-lock failure, but it
  // never gets to choose a filesystem path for recovery. The service resolves the private
  // git directory (including linked worktrees) and verifies the token itself. Keep recovery
  // in the same repository mutation queue as Stage/Unstage so our own Git cannot race it.
  handleMut('git:recoverIndexLock', ({ repo, expectedToken }) => {
    if (!editorRepoKnown(repo)) return unknownEditorRepo();
    return gitSvc.recoverIndexLock(repo, expectedToken);
  });

  /**
   * Staging is refused for files somebody else is holding.
   *
   * Committing was already guarded, but staging was not - and staging is where the decision is
   * actually made. Somebody could put a teammate's locked file in the index, look at a ready
   * commit, and only be stopped at the very end by the pre-commit hook.
   *
   * Gated HERE rather than in the renderer because every way of staging - the button, the
   * context menu, double-click, "stage all" - funnels through this one channel, so no path can
   * be added later that quietly bypasses the check. 'busy' is the same test the PreToolUse
   * hook applies, so the app and the hook cannot disagree about the same file.
   *
   * The permitted files still go in: refusing all fifty because two are held would make people
   * work around the guard rather than with it.
   */
  handleMut('git:stage', async ({ repo, files, progressId }, evt) => {
    const list = Array.isArray(files) ? files : [];
    // Hidden means hidden from the repository, not merely from the list. "Stage all" is the
    // path that would otherwise sweep one back in without anybody choosing it.
    // These checks are independent. Running them serially made every Stage pay both costs,
    // which is particularly visible on Windows where each helper can start git.exe.
    let lockMap, hide;
    try {
      [lockMap, hide] = await Promise.all([LockService.lockMap(repo), hiddenSet(repo)]);
    } catch (error) {
      // An unreadable registry is not proof that teammates released every file.
      if (error && error.code === 'HIDDEN_METADATA_UNAVAILABLE') return {
        ok: false, staged: 0, errorCode: error.code, error: error.message,
      };
      return coordinationCheckFailure();
    }
    const map = lockMap || {};
    const held = (f) => (map[f] && map[f].state === 'busy') || hide.has(f);
    const blocked = list.filter(held);
    const allowed = list.filter((f) => !held(f));
    const blockedDetails = blocked.map((f) => ({ path: f, owner: (map[f] || {}).owner || '' }));
    const onBulkProgress = ({phase, completed, total}) => {
      if (!['prepare', 'pack', 'index'].includes(phase) || !Number.isSafeInteger(completed) ||
          !Number.isSafeInteger(total) || completed < 0 || completed > total || total > 100000) return;
      try {evt?.sender?.send('git:stageProgress', {repo, phase, completed, total,
        ...(Number.isSafeInteger(progressId) && progressId > 0 ? {progressId} : {})});} catch {}
    };
    const result = allowed.length ? await gitSvc.stage(repo, allowed, {onBulkProgress}) : { ok: true };
    // Never turn "Git refused every file" into "Staged (14 files)". The previous code
    // discarded result completely and counted the files we intended to stage, which is
    // exactly how a persistent index.lock produced a green success over an unchanged list.
    if (!result || result.ok === false) {
      return {
        ...(result || { ok: false, error: 'git add returned no result' }),
        ok: false,
        staged: 0,
        blocked: blockedDetails,
      };
    }
    return {
      ...result,
      ok: true,
      staged: allowed.length - (Array.isArray(result.skipped) ? result.skipped.length : 0) - (Array.isArray(result.unchanged) ? result.unchanged.length : 0),
      blocked: blockedDetails,
    };
  });
  handleMut('git:unstage', ({ repo, files, renameSources }) =>
    gitSvc.unstage(repo, Array.isArray(files) ? files : [], { renameSources }));
  /**
   * Discard, with hidden files carved out of it.
   *
   * This is the reason the feature was asked for. A hidden file is one somebody keeps on disk
   * and uses - the case given was CLAUDE.md, already on both machines, deliberately not in the
   * repository - and Discard deletes untracked files. "Discard all" would take it, and there
   * would be nothing to get it back from.
   */
  handleMut('git:discard', async ({ repo, files }) => {
    const list = Array.isArray(files) ? files : [];
    const hide = await hiddenSet(repo);
    const kept = list.filter((f) => hide.has(f));
    const go = list.filter((f) => !hide.has(f));
    const res = go.length
      ? await discardUndo.discard(repo, go, gitSvc.discard)
      : { ok: true, discarded: [] };
    return kept.length ? { ...res, keptHidden: kept } : res;
  });
  handleMut('git:undoDiscard', ({ repo, undoToken, force }) =>
    discardUndo.undo(repo, undoToken, { force: force === true }));
  handleMut('git:commit', ({ repo, message, amend }) => gitSvc.commit(repo, message, { amend }));
  // ---- stash -------------------------------------------------------------
  // Reads are plain; anything that touches the working tree or the index goes through
  // the serialised gate, since a stash push and a stage racing for .git/index.lock is
  // exactly what that gate exists for.
  handle('git:stashList', ({ repo }) => gitSvc.stashList(repo));
  handle('git:stashConflicts', ({ repo, sha, files }) => gitSvc.stashConflicts(repo, sha, files));
  handleMut('git:stashPush', ({ repo, files }) => gitSvc.stashPush(repo, files));
  handleMut('git:stashRestore', ({ repo, sha, files, drop }) => gitSvc.stashRestore(repo, sha, files, { drop }));
  handleMut('git:stashDrop', ({ repo, sha }) => gitSvc.stashDrop(repo, sha));
  handle('git:fetch', async ({ repo, remote, all }) => {
    const r = await gitSvc.fetch(repo, { remote, all });
    repoAccess.noteGit(repo, r);
    return r;
  });
  handleMut('git:pull', async ({ repo, remote, branch, rebase, stash }) => {
    const r = await gitSvc.pull(repo, { remote, branch, rebase, stash });
    // A failed pull may be a merge conflict or a local filesystem permission error,
    // neither of which says repository access was revoked. Its successful fetch does
    // prove access, but on failure only a pure Fetch/Sync/ls-remote may classify denial.
    if (r && r.ok) repoAccess.grant(repo);
    return r;
  });
  handle('git:inspectLargePush', (payload, evt) => largeFiles.inspect(payload.repo, payload, evt.sender));
  handleMut('git:prepareLargePush', ({repo, token}, evt) => largeFiles.prepare(repo, token, evt.sender));
  handleMut('git:push', async ({ repo, remote, branch, remoteBranch, force, tags, setUpstream, mergeRequest, mrTarget, mrTitle, mrRemoveSource }) => {
    const source = await gitSvc.out(repo, ['rev-parse','--verify',branch ? 'refs/heads/'+branch : 'HEAD']);
    const safety = await gitSvc.checkConflictRevision(repo, source);
    if (!safety.ok) return safety; // Never upload LFS for a known broken source snapshot.
    const lfs = await largeFiles.upload(repo, {remote, branch, tags});
    if (!lfs.ok) return {...lfs, lfsFailed:true};
    if (source !== await gitSvc.out(repo, ['rev-parse','--verify',branch ? 'refs/heads/'+branch : 'HEAD']))
      return {ok:false,code:'LFS_PLAN_CHANGED',stderr:'LFS_PLAN_CHANGED'};
    const r = await gitSvc.push(repo, { remote, branch, remoteBranch, force, tags, setUpstream, mergeRequest, mrTarget, mrTitle, mrRemoveSource, lfsProof:lfs.pushProof });
    // Success proves access. A push-only 403 can be branch protection rather than loss of
    // repository access, so failures are left for Fetch/Sync to classify.
    if (r && r.ok) {
      repoAccess.grant(repo);
      onPushed(repo, remote || 'origin', mergeRequest ? branch : remoteBranch || branch, source);
    }
    return r;
  });
  // Free-form Git typed in the console. Known reads and network-only commands stay outside
  // the index queue; unknown commands and known writers remain serialized with Stage.
  handle('git:run', (payload) => {
    const checked = validateUserGitArgv(payload.argv);
    if (!checked.ok) {
      return { ok: false, code: 'UNSAFE_GIT_COMMAND', stderr: checked.error };
    }
    const run = ({ repo }) => gitSvc.runUserGit(repo, checked.argv);
    return userGitCanBypassMutationGate(payload.argv)
      ? run(payload)
      : enqueueMutation(payload, run);
  });
  // The git hook that protects people who never open this app.
  handle('hooks:status', ({ repo }) => gitHooks.status(repo));
  handle('hooks:install', ({ repo }) => gitHooks.install(repo));
  /**
   * Install it unless this repository is one the user removed it from.
   *
   * Called on every repo open. The hook is the only thing that reaches a commit made in
   * Fork or the terminal, and a protection nobody switches on protects nobody - so it
   * defaults to on. It stays a local file that is never pushed, the app says when it did
   * this, and Remove is remembered per repository.
   */
  handle('hooks:autoInstall', async ({ repo }) => {
    const optOut = appSettings.get().hookOptOut || [];
    if (optOut.includes(path.resolve(repo))) return { skipped: 'opted-out' };
    const st = await gitHooks.status(repo);
    if (!st.ok || (st.state !== 'absent' && !st.outdated)) return { skipped: st.state || 'unknown' };
    const res = await gitHooks.install(repo, { refreshOnly: st.outdated === true });
    return res.ok ? { installed: true, path: res.path } : { skipped: 'failed', error: res.error };
  });
  handle('hooks:optOut', ({ repo }) => {
    const cur = appSettings.get().hookOptOut || [];
    const p = path.resolve(repo);
    if (!cur.includes(p)) appSettings.set({ hookOptOut: cur.concat(p) });
    return { ok: true };
  });
  handle('hooks:uninstall', ({ repo }) => gitHooks.uninstall(repo));
  handle('git:remotes', ({ repo }) => gitSvc.remotes(repo));
  handle('git:addRemote', async ({ repo, name, url }) => {
    const r = await gitSvc.addRemote(repo, name, url);
    if (r && r.ok) repoAccess.clear(repo);
    return r;
  });
  handleMut('git:setRemoteUrl', async ({ repo, name, url }) => {
    const r = await gitSvc.setRemoteUrl(repo, name, url);
    if (r && r.ok) {
      repoAccess.clear(repo);
      await LockService.invalidateContext(repo).catch(() => {});
    }
    return r;
  });
  handleMut('git:deleteRemoteBranch', ({ repo, remote, branch }) => gitSvc.deleteRemoteBranch(repo, remote, branch));
  // Not 'claude:*': the reader is one connector among however many come later, and the
  // renderer draws whatever the list returns.
  handle('ai:usage', ({ repo, resets }) =>
    require('./usage-service').get(repo, { resets }));
  // Closing owns only a sender/request capability, so it also works after its
  // repository tab was removed. It cannot select a file or access any repository.
  handle('preview:close', ({ requestId }, evt) => {
    const current = previewReaders.get(evt.sender);
    if (current && current.id === requestId) { current.controller.abort(); previewReaders.delete(evt.sender); }
    return { ok: true };
  });
  handle('git:wipRead', async (payload) => {
    const { repo, owner, file, requestId, mode, allowed, known, blob } = payload;
    if (require('./engine').coordinationMode.isOffline()) return { ok: false, reason: 'offline' };
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return { ok: false, reason: 'invalid-request' };
    const request = payload[previewCapability];
    if (request.controller.signal.aborted) return { ok: false, reason: 'cancelled' };
    const config = await LockService.getConfig(repo);
    if (request.controller.signal.aborted) return { ok: false, reason: 'cancelled' };
    return await require('./live-preview').read(repo, owner, file, {
      mode: mode === 'full' ? 'full' : 'diff', allowed, known, blob,
      signal: request.controller.signal, remote: config?.remote || 'origin',
    });
  });
  handle('git:conflictInfo', ({ repo, file }) => gitSvc.conflictInfo(repo, file));
  handleMut('git:resolveConflict', ({ repo, file, side }) => gitSvc.resolveConflict(repo, file, side));
  handle('git:lockedFileDiff', ({ repo, file, blob, ref }) => gitSvc.lockedFileDiff(repo, { file, blob, ref }));
  handle('git:remoteHasRegistry', ({ repo, url }) => gitSvc.remoteHasRegistry(repo, url));
  handle('git:testRemote', ({ repo, url }) => gitSvc.testRemote(repo, url));
  handle('git:remoteInfo', ({ repo }) => gitSvc.remoteInfo(repo));
  handle('git:remoteBranches', ({ repo, remote }) => gitSvc.remoteBranches(repo, remote));
  handleMut('git:checkout', ({ repo, branch, localChanges }) => gitSvc.checkout(repo, branch, { localChanges }));
  handleMut('git:checkoutRemote', ({ repo, remoteRef }) => gitSvc.checkoutRemote(repo, remoteRef));
  handleMut('git:checkoutCommit', ({ repo, sha }) => gitSvc.checkoutCommit(repo, sha));
  handleMut('git:returnFromCommit', ({ repo }) => gitSvc.returnFromCommit(repo));
  handle('git:pendingOperation', ({ repo }) => gitSvc.operationState(repo));
  handleMut('git:continueOperation', ({ repo }) => gitSvc.continueOperation(repo));
  handleMut('git:abortOperation', ({ repo }) => gitSvc.abortOperation(repo));
  handleMut('git:restoreParked', ({ repo }) => gitSvc.restoreParked(repo));
  handle('git:headPushed', ({ repo }) => gitSvc.headPushed(repo));
  handle('git:commitView', ({ repo }) => gitSvc.commitView(repo));
  handleMut('git:createBranch', ({ repo, name, checkout, from }) => gitSvc.createBranch(repo, name, { checkout, from }));
  handleMut('git:deleteBranch', ({ repo, name, force }) => gitSvc.deleteBranch(repo, name, { force }));
  handleMut('git:renameBranch', ({ repo, from, to }) => gitSvc.renameBranch(repo, from, to));
  /**
   * "Stage hunk" reaches the index through `git apply --cached`, not through git:stage - so a
   * gate on staging alone would leave this door open, and one hunk at a time is exactly how a
   * claimed file would get committed anyway. The file is taken from the patch header.
   *
   * Unstaging (reverse) is never blocked: taking your own work back OUT of the index cannot
   * collide with anybody.
   */
  handleMut('git:apply', async ({ repo, patch, reverse }) => {
    if (!reverse) {
      const files = new Set();
      for (const m of String(patch || '').matchAll(/^\+\+\+ b\/(.+)$/gm)) files.add(m[1].trim());
      let map = {};
      try { map = (await LockService.lockMap(repo)) || {}; } catch { return coordinationCheckFailure(); }
      // Staging a hunk is staging. It reaches the index by a different door, so it needs the
      // same two guards - somebody else's lock, and our own hidden list.
      const hide = await hiddenSet(repo);
      const blocked = [...files].filter((f) => (map[f] && map[f].state === 'busy') || hide.has(f));
      if (blocked.length) {
        return { ok: false, blocked: blocked.map((f) => ({ path: f, owner: (map[f] || {}).owner || '' })) };
      }
    }
    return gitSvc.applyPatch(repo, patch, { reverse });
  });
  /**
   * Partial Stage/Unstage. The renderer sends stable row ids from the exact diff it drew;
   * the main process constructs and applies the patch so correctness does not depend on
   * DOM state. A stale diff is harmless: git apply rejects it atomically.
   */
  handleMut('git:applyLines', async ({ repo, file, diff, selections, reverse }) => {
    if (!reverse) {
      let map = {};
      try { map = (await LockService.lockMap(repo)) || {}; } catch { return coordinationCheckFailure(); }
      const hide = await hiddenSet(repo);
      const blocked = (map[file] && map[file].state === 'busy') || hide.has(file);
      if (blocked) {
        return {
          ok: false,
          blocked: [{ path: file, owner: (map[file] || {}).owner || '' }],
        };
      }
    }
    return reverse
      ? gitSvc.unstageSelectedLines(repo, diff, selections)
      : gitSvc.stageSelectedLines(repo, diff, selections);
  });

  // ---- coordination ------------------------------------------------------
  authentication = require('./git-auth').createAuthentication({
    runGit: gitSvc.runGit, config: repo => LockService.getConfig(repo),
    sync: repo => LockService.sync(repo, 8000),
    isOffline: () => require('./engine').coordinationMode.isOffline(),
    onVerified: onAuthenticationVerified,
  });
  handle('git:authenticate', ({ repo }) => mutationShutdownReserved()
    ? { ok: false, errorCode: 'AUTH_CANCELLED' } : authentication.start(repo));
  handle('git:authenticationTarget', ({ repo }) => authentication.describe(repo));
  handle('git:cancelAuthentication', ({ repo }) => authentication.cancel(repo));
  if (accountAuth) {
    handle('account:describe', ({ repo }) => accountAuth.describe(repo));
    // Owners only choose which push-log entries to look up; the account comes from GitLab.
    handle('account:state', ({ repo, owners }) => accountAuth.state(repo, (Array.isArray(owners) ? owners : []).slice(0, 64)
      .filter(o => o && typeof o.owner === 'string' && o.owner.length <= 200)
      .map(o => ({ owner: o.owner, at: typeof o.at === 'string' ? o.at.slice(0, 40) : '' }))));
    handle('account:begin', ({ repo, provider }) => mutationShutdownReserved()
      ? Promise.reject(new Error('ACCOUNT_CANCELLED')) : accountAuth.begin(repo, provider));
    handle('account:poll', ({ repo, attempt }) => accountAuth.poll(repo, attempt));
    handle('account:cancel', ({ repo }) => accountAuth.cancel(repo));
    handle('account:disconnect', ({ repo }) => accountAuth.disconnect(repo));
  }
  if (gitlabMembers) {
    handle('team:gitlabState', ({ repo }) => gitlabMembers.state(repo));
    handle('team:gitlabConnect', ({ repo, token }) => gitlabMembers.connect(repo, token));
    handle('team:gitlabReuse', ({ repo }) => gitlabMembers.reuse(repo));
    handle('team:gitlabDisconnect', () => gitlabMembers.disconnect());
    handleCoordinationMut('team:gitlabLink', ({ repo, owner, userId }) => gitlabMembers.link(repo, owner, userId));
    handleCoordinationMut('team:gitlabPrepare', ({ repo, owner, userId, emptyOnly }) => gitlabMembers.prepare(repo, owner, userId, emptyOnly === true));
    handle('team:gitlabConfirm', ({ repo, challenge }) => gitlabMembers.confirm(repo, challenge));
    handleCoordinationMut('team:gitlabRemove', ({ repo, challenge }) => gitlabMembers.execute(repo, challenge));
    handleCoordinationMut('team:gitlabRetry', ({ repo }) => gitlabMembers.retryCleanup(repo));
  }
  if (profiles) {
    // Name colour and frame also ride this machine's presence record, so teammates see them
    // without any GitLab sign-in. Written once per repository per session and on every save.
    const sharedStyle = new Map();
    const shareStyle = async (style, repos) => {
      const compact = require('./engine').presence.compactStyle(style);
      const key = JSON.stringify(compact);
      for (const repo of repos) {
        if (!repo || sharedStyle.get(repo) === key) continue;
        try { const r = await LockService.setConfig(repo, 'presenceStyle', compact); if (r && r.ok !== false) sharedStyle.set(repo, key); }
        catch { /* not initialised yet: the next profile read retries */ }
      }
    };
    const knownRepos = () => (Array.isArray(repoManager && repoManager.repos) ? repoManager.repos
      : (repoManager && typeof repoManager.list === 'function' ? repoManager.list() : [])).map(e => e && e.path).filter(Boolean);
    handle('profile:state', async ({ repo, force }) => {
      // Shared before the account check: a teammate who cannot sign in still has a look.
      if (typeof profiles.localStyle === 'function') shareStyle(profiles.localStyle(), [repo]).catch(() => {});
      return profiles.state(repo, force === true);
    });
    handleCoordinationMut('profile:save', async ({ repo, style, publish }) => {
      const result = await profiles.save(repo, style, publish === true);
      await shareStyle(result.style, [repo, ...knownRepos()]).catch(() => {});
      return result;
    });
    handle('profile:resolve', ({ repo, emails }) => profiles.resolve(repo, emails));
    handle('profile:image', ({ image }) => require('./profile-images').normalizeImage(image, require('electron').nativeImage));
  }
  handle('lock:summary', ({ repo }) => LockService.summary(repo));
  handle('lock:map', ({ repo }) => LockService.lockMap(repo));
  // Coordination writes use the same shutdown gate as index writes. Several of them are
  // not merely registry metadata: Receive/Undo replace a working-tree file. Letting one enter after the updater had
  // reserved shutdown reopened the exact mid-write quit race the reservation exists for.
  handleMut('lock:init', ({ repo, opts }) => LockService.init(repo, opts));
  handleMut('lock:claim', ({ repo, files, note, full }) => LockService.claim(repo, files, note, { full: full === true }));
  handleCoordinationMut('lock:autoClaim', ({ repo, changedPaths }) => LockService.autoClaimChanges(repo, changedPaths));
  handleMut('lock:release', ({ repo, files }) => LockService.release(repo, files));
  handleMut('lock:enqueue', async ({ repo, files, note }) => {
    await ensureCoordinationInitialized(repo);
    return LockService.enqueue(repo, files, note);
  });
  handleMut('lock:dequeue', ({ repo, files }) => LockService.dequeue(repo, files));
  handleMut('lock:handoff', ({ repo, files, toOwner, note }) => LockService.handoff(repo, files, toOwner, note));
  handleMut('lock:handoffSend', ({ repo, files, toOwner, note }) => LockService.handoffSend(repo, files, toOwner, note));
  handle('lock:incoming', ({ repo }) => LockService.incoming(repo));
  // Receiving starts with a read-only preview. Besides making the decision visible in the
  // UI, the returned localBlob is an optimistic-concurrency token: if an editor saves the
  // file between preview and Apply, receive refuses instead of overwriting the newer bytes.
  handle('lock:handoffPreview', ({ repo, path: p, blob }) => LockService.handoffPreview(repo, p, blob));
  handleMut('lock:receive', ({ repo, path: p, blob, force, expectedLocalBlob }) =>
    LockService.receive(repo, p, blob, {
      force: force === true,
      // null is a meaningful preview token: the path did not exist. Preserve it so a
      // file created by an editor during the confirmation dialog is detected too.
      expectedLocalBlob,
    }));
  handleMut('lock:undoReceive', ({ repo, undoToken, force }) =>
    LockService.undoReceive(repo, undoToken, { force: force === true }));
  handleMut('lock:forceRelease', ({ repo, files, takeOver }) =>
    LockService.forceRelease(repo, files, { takeOver: takeOver === true }));
  handleMut('lock:forceReleaseOwner', ({ repo, owner }) => LockService.forceReleaseOwner(repo, owner));
  handleMut('lock:renameOwner', ({ repo, newOwner }) => LockService.renameOwner(repo, newOwner));
  handleCoordinationMut('lock:profile', async ({ repo }) => {
    const profile = appSettings.get();
    const offline = require('./engine').coordinationMode.isOffline();
    const initialized = offline ? !!await LockService.getConfig(repo) : await LockService.isInitialized(repo);
    if (!initialized) {
      if (offline) return { ok: true, changed: false, pending: true };
      await ensureCoordinationInitialized(repo, { owner: 'participant#' + require('crypto').randomBytes(16).toString('hex') });
    }
    return LockService.setProfile(repo, { displayName: profile.username, installId: profile.installId });
  });
  // Bounded: an unreachable remote must not wedge the coordination worker forever.
  //
  // Registry only: sync hashes blobs, commits a tree and moves refs/claude-connector/*.
  // It never reads or writes .git/index, so it belongs on the coordination queue, not the
  // one that serialises index writers. On the index queue it blocked BOTH ways: a Stage
  // waited out a sync's whole network budget, and a sync queued behind a checkout spent
  // that wait inside its own 20s-per-step ceiling and reported a timeout it never had.
  handleCoordinationMut('lock:sync', async ({ repo }) => {
    if (require('./engine').coordinationMode.isOffline()) return LockService.sync(repo, 20000);
    // The Coordination panel promises that the first explicit Sync starts setup. Do that
    // on the network worker, then run the ordinary bounded sync.
    await ensureCoordinationInitialized(repo);
    return LockService.sync(repo, 20000);
  });
  handle('lock:rulesGet', ({ repo }) => LockService.rulesGet(repo));
  handleMut('lock:rulesSet', ({ repo, text }) => LockService.rulesSet(repo, text));
  handle('lock:getConfig', ({ repo }) => LockService.getConfig(repo));
  handleMut('lock:setConfig', async ({ repo, key, value }) => {
    await ensureCoordinationInitialized(repo, key === 'owner' ? { owner: value } : {});
    const saved = await LockService.setConfig(repo, key, value);
    if (!saved || saved.ok === false) {
      throw new Error((saved && saved.error) || 'coordination setting was not saved');
    }
    return saved;
  });
  handleMut('lock:setIntegrationBranch', ({ repo, value }) => LockService.setIntegrationBranch(repo, value));
  handleMut('lock:announceRemoteMove', ({ repo, url }) => LockService.announceRemoteMove(repo, url));
  handleMut('lock:clearRemoteMove', ({ repo }) => LockService.clearRemoteMove(repo));

  // ---- Claude Code integration ------------------------------------------
  handle('claude:status', () => claudeSetup.statusAsync());
  handle('claude:install', () => claudeSetup.install());
  handle('claude:uninstall', () => claudeSetup.uninstall());
  // Every agent on the machine, so the setup gate can offer each one and both can be on.
  handle('agents:status', () => require('./agent-setup').statusAllAsync());
  handle('agents:check', ({ id }) => require('./agent-diagnostics').check(id));
  handle('agents:install', ({ id }) => require('./agent-setup').installFor(id));
  handle('agents:uninstall', ({ id }) => require('./agent-setup').uninstallFor(id));
}

module.exports = {
  cancelAuthentication, recoverAuthentication,
  registerIpc, mutationsInFlight, userGitCanBypassMutationGate,
  reserveMutationShutdown, releaseMutationShutdown, mutationShutdownReserved,
};
