'use strict';

/* GitConnector Desktop - renderer (vanilla JS). Fork-like layout, async IPC. */

const $ = (id) => document.getElementById(id);
const state = {
  commitTab: 'commit',   // which detail tab is showing (survives commit selection)
  tabDrawn: null,        // which detail tabs have been built for the current commit
  tabFiles: null,        // the file list all three tabs are built from
  tree: null,            // { sha, root, changed, changedDirs, paths } for the File Tree tab
  treeOpen: new Set(),   // expanded folder paths - kept across commits, paths are stable
  treeFile: null,        // file open in the File Tree tab
  repos: [],
  repo: null,
  repoName: null,
  view: 'changes', // changes | history | coord | radar
  overview: null,
  selected: null,
  commits: [],
  selectedCommit: null,
};
let changeFilter = 'all';
const activeOperations = new Map();
const stageProgressLabels = {prepare: 'operation.stage.prepare', pack: 'operation.stage.pack', index: 'operation.stage.index'};
const networkProgressLabels = {count:'operation.phase.count', compress:'operation.phase.compress',
  send:'operation.phase.send', receive:'operation.phase.receive', resolve:'operation.phase.resolve',
  lfsPrepare:'operation.phase.lfsPrepare', lfsPrepareFile:'operation.phase.lfsPrepareFile',
  lfsUpload:'operation.phase.lfsUpload', lfsImport:'operation.phase.lfsImport'};
function progressText(progress) {
  const label=t(networkProgressLabels[progress.phase]);
  if(progress.unit==='file' || progress.unit==='bytes') return `${label}${progress.unit==='file'?` · ${t('operation.lfsFile',{current:progress.current,total:progress.total})}`:''} · ${progress.percent}%` +
    (Number.isFinite(progress.totalBytes) ? ` (${(progress.bytes/1048576).toFixed(1)}/${(progress.totalBytes/1048576).toFixed(1)} ${t('operation.mib')})` : '');
  if(progress.unit==='objects') return `${label} · ${t('operation.lfsObjects',{completed:progress.completed,total:progress.total})} · ${progress.percent}%`;
  return `${label} ${progress.percent}%`;
}
const indexOperationProgress = window.indexProgress.create({element: $, translate: (key, params) => t(key, params), duration: formatDuration});
let operationSeq = 0, operationTicker = null, operationHideTimer = null, operationPageClosed = false;
let busyCount = 0;
function formatDuration(ms) {
  return window.changeTools.duration(ms, [t('duration.s'), t('duration.m'), t('duration.h')]);
}
function paintOperationTime() {
  const displayed = indexOperationProgress.sync(state.repo, [...activeOperations.values()], busyCount > 0);
  paintLfsProgress();
  const badge = $('sb-operation');
  if (!badge || operationPageClosed) return;
  const operation = displayed || [...activeOperations.values()].at(-1);
  if (!operation) return;
  badge.classList.remove('hidden');
  badge.textContent = `${operation.name} · ${formatDuration(performance.now() - operation.started)}` +
    (operation.bulk ? ` · ${t(stageProgressLabels[operation.bulk.phase], operation.bulk)}` : '') +
    (operation.outputWait ? ` · ${t('operation.outputWait')}` : operation.networkProgress ? ` · ${progressText(operation.networkProgress)}` :
      operation.step ? ` · Git ${operation.step}` : '') +
    (activeOperations.size > 1 ? ` (+${activeOperations.size - 1})` : '');
  badge.title = [...activeOperations.values()].map(x => `${x.name} · ${x.repo || ''} · ${formatDuration(performance.now() - x.started)}`).join('\n');
}
function paintLfsProgress() {
  const card=$('lfs-progress');
  if(!card)return;
  const operation=[...activeOperations.values()].reverse().find(x=>x.repo===state.repo &&
    (x.channel==='git:prepareLargePush' || x.networkProgress?.phase?.startsWith('lfs')));
  card.classList.toggle('hidden',!operation);
  if(!operation)return;
  const progress=operation.networkProgress;
  const text=progress ? progressText(progress) : t('operation.prepareLfs');
  card.textContent=`${text} · ${formatDuration(performance.now()-operation.started)}`;
  card.title=card.textContent;
}
function handleOperationState(data = {}) {
  const operation = Number.isSafeInteger(data.operationId) && activeOperations.get(data.operationId);
  if (!operation) return; // late events must never affect the next command or another pane
  if (data.state === 'step' && /^[a-z-]{1,24}$/.test(data.step || '')) {
    operation.step = data.step; operation.networkProgress = null; operation.outputWait = false;
  } else if (data.state === 'output-wait') {
    operation.outputWait = true;
  } else if (data.state === 'progress' && Object.hasOwn(networkProgressLabels,data.phase) &&
      Number.isInteger(data.percent) && data.percent >= 0 && data.percent <= 100) {
    // Object-count progress must not overwrite byte progress for a large active file.
    if (!(data.unit==='objects' && operation.networkProgress?.unit==='file' && operation.networkProgress.percent < 100))
      operation.networkProgress = {phase:data.phase, percent:data.percent, unit:data.unit,
        current:data.current, completed:data.completed, total:data.total, bytes:data.bytes, totalBytes:data.totalBytes};
  } else if (data.state === 'disk-busy' && /^[A-Z]:$/.test(data.drive || '') &&
      Number.isFinite(data.busyPercent) && data.busyPercent >= 85 && data.busyPercent <= 100 && !operation.diskToast) {
    const params = {drive:data.drive, command:operation.name};
    operation.diskToast = toast(t('operation.diskBusy', params), 'warn', {
      messageKey:'operation.diskBusy', messageParams:params,
      actions:[{label:t('operation.stop', {command:operation.name}), labelKey:'operation.stop', labelParams:{command:operation.name},
        run:async () => {
          if (!activeOperations.has(operation.id) || operation.stopping) return KEEP_TOAST_OPEN;
          operation.stopping = true;
          const reply = await window.api.invoke('git:stopOperation', {repo:operation.repo, operationId:operation.id});
          if (!reply?.ok || !reply.data?.ok) {operation.stopping = false; return KEEP_TOAST_OPEN;}
          dismissToast(operation.diskToast);
          operation.diskToast = toast(t('operation.stopping', {command:operation.name}), 'warn', null, {critical:true});
          return KEEP_TOAST_OPEN;
        }}],
    }, {critical:true, scope:operation.id});
  } else if (data.state === 'stopping') operation.stopping = true;
  paintOperationTime();
}
function openOperationDiagnostic(entry, text) {
  toggleTerminal(true);
  showLogTab(false);
  if (!entry.isConnected) entry = termWrite(text, 'err');
  for (const old of $('term-out').querySelectorAll('.term-diagnostic')) old.classList.remove('term-diagnostic');
  entry.classList.add('term-diagnostic');
  entry.scrollIntoView({ block: 'nearest' });
}
function showOperationTimeout(data) {
  if (data._timeoutShown) return;
  data._timeoutShown = true;
  const params = { command: data.operationName || data.command || 'Git', time: formatDuration(data.durationMs || data.timeoutMs || 300000) };
  const message = t('operation.timeout', params);
  const detail = `${message}\n${String(data.stderr || data.error || '').slice(0, 24000)}`;
  const entry = termWrite(detail, 'err');
  toast(message, 'err', { messageKey: 'operation.timeout', messageParams: params, logMessage: detail,
    actions: [{ label: t('operation.openConsole'), labelKey: 'operation.openConsole',
      run: () => { openOperationDiagnostic(entry, detail); return KEEP_TOAST_OPEN; } }] });
}

window.addEventListener('pagehide', () => {
  operationPageClosed = true;
  clearInterval(operationTicker); clearTimeout(operationHideTimer);
  operationTicker = null;
  for (const operation of activeOperations.values()) dismissToast(operation.diskToast);
  activeOperations.clear();
  indexOperationProgress.dispose();
});

// ---- IPC helpers ---------------------------------------------------------
const readDiagnostics = new Map();
async function invoke(channel, payload) {
  const tracked = window.changeTools.action(channel);
  const name = channel === 'git:inspectLargePush' ? t('operation.inspectLfs') : channel === 'git:prepareLargePush' ? t('operation.prepareLfs') :
    channel === 'git:run' ? `git ${(payload && payload.argv && payload.argv[0]) || 'run'}` : channel.split(':')[1];
  const id = ++operationSeq;
  const started = performance.now();
  if (tracked) {
    if (activeOperations.size >= 32) throw new Error(t('operation.tooMany'));
    activeOperations.set(id, { id, name, channel, repo: payload && payload.repo, started,
      total: Array.isArray(payload?.files) ? payload.files.length : 0 });
    clearTimeout(operationHideTimer);
    if (!operationTicker) operationTicker = setInterval(paintOperationTime, 1000);
    paintOperationTime();
    if (channel === 'git:stage' || channel === 'git:unstage') paintChangeActionLabels();
  }
  let r;
  try { r = await window.api.invoke(channel, tracked ? {...payload, operationId:id,
    ...(channel === 'git:stage' ? {progressId:id} : {})} : payload); }
  catch (error) { r = { ok: false, error: String(error && error.message || error) }; }
  finally {
    if (tracked) {
      const operation = activeOperations.get(id);
      dismissToast(operation?.diskToast);
      activeOperations.delete(id);
      paintLfsProgress();
      indexOperationProgress.finish(operation);
      if (channel === 'git:stage' || channel === 'git:unstage') paintChangeActionLabels();
      if (activeOperations.size) paintOperationTime();
      else {
        clearInterval(operationTicker); operationTicker = null;
        if (!operationPageClosed) {
          $('sb-operation').textContent = `${name} · ${formatDuration(performance.now() - started)}`;
          $('sb-operation').title = payload && payload.repo || '';
          operationHideTimer = setTimeout(() => $('sb-operation').classList.add('hidden'), 10000);
        }
      }
    }
  }
  const localReadTimeout = r?.errorCode === 'COORDINATION_LOCAL_TIMEOUT';
  if (tracked) {
    const result = r && r.ok ? r.data : r;
    const durationMs = performance.now() - started;
    if (result && typeof result === 'object') Object.assign(result, { durationMs, operationName: name,
      ...(Array.isArray(r.steps) ? {steps:r.steps.slice(-32)} : {}) });
    const failed = window.changeTools.actionFailed(channel, r);
    const incompleteSync = channel === 'lock:sync' && result?.synchronized === false;
    const steps = (r?.steps || []).filter(x => /^[a-z-]{1,24}$/.test(x.command) && Number.isFinite(x.durationMs) && x.durationMs >= 0);
    const line = `${new Date().toISOString()} · ${payload && payload.repo || ''}\n${name} · ${formatDuration(durationMs)} · ${t(failed ? 'operation.failed' : 'operation.done')}` +
      steps.map(x => `\n  Git ${x.command} · ${formatDuration(x.durationMs)}` +
        (Number.isFinite(x.outputWaitMs) && x.outputWaitMs >= 1000 ? ` · ${t('operation.outputWait')}: ${formatDuration(x.outputWaitMs)}` : '')).join('');
    const rawDetail = failed ? [incompleteSync ? t(result.syncIssue === 'publish-failed' ? 'coord.syncPublishFailed' : 'coord.syncUnverified') : '',
      window.pushDiagnostics.detail(result)].filter(Boolean).join('\n') : '';
    const fullLine = line + (rawDetail ? '\n' + rawDetail : '');
    const diagnosticEntry = termWrite(fullLine, localReadTimeout || incompleteSync ? 'warn' : failed ? 'err' : 'ok');
    if (failed && result && typeof result === 'object') result._diagnosticEntry = diagnosticEntry;
    // Local preflight failures use the translated warning below, not the unrelated
    // process-stop/timeout card (including when the caller is an explicit lock action).
    if (!localReadTimeout && result && (result.timedOut || /timed out|deadline expired/i.test(rawGitError(result)))) {
      result.timedOut = true;
      showOperationTimeout(result);
    } else if (!localReadTimeout) logEvent(incompleteSync ? 'warn' : failed ? 'err' : 'info', fullLine);
  }
  if (!r || !r.ok) {
    const disposableRead = /^(?:repo:(?:overview|localOverview|describe)|git:(?:branches|tags|stashList)|hidden:list)$/.test(channel);
    if (disposableRead && (payload?.repo ? payload.repo !== state.repo : !state.repo)) {
      throw Object.assign(new Error('Obsolete repository read cancelled'), {
        code: 'GIT_MODEL_READ_TRANSIENT', transient: true, aborted: true,
      });
    }
    if (r?.stopped) {
      toast(t('operation.stopped', {command:name}), 'warn');
      const error = new Error(t('operation.stopped', {command:name}));
      error.code = 'OPERATION_STOPPED'; error.stopped = true;
      throw error;
    }
    const modelFailure = r && /^GIT_MODEL_READ_(?:FAILED|TRANSIENT)$/.test(r.errorCode || '');
    const modelMessage = r?.memoryPressure ? 'git.memoryPressure' : 'git.modelReadFailed';
    const message = r?.errorCode === 'HIDDEN_METADATA_UNAVAILABLE' ? t('hidden.metadataUnavailable') : localReadTimeout ? t('coord.localReadTimeout') : modelFailure ? t(modelMessage) : (r && r.error) || 'Operation failed';
    // A read cancelled by the repository write barrier carries no user-actionable failure.
    // A timeout is different: preserve the model, but keep its diagnosis visible instead
    // of silently serving stale data forever. Identical toast text is deduplicated.
    const quietBarrierAbort = !!(r && r.transient && r.aborted && !r.timedOut);
    if (!quietBarrierAbort && !(r && r._timeoutShown) && !/^(?:team|profile|account):/.test(channel)) {
      if (localReadTimeout) {
        const diagnostic = typeof r.command === 'string' && /^[a-z][a-z-]{0,31}$/.test(r.command)
          ? `\nGit ${r.command}${Number.isSafeInteger(r.timeoutMs) && r.timeoutMs > 0 ? ' · ' + r.timeoutMs + ' ms' : ''}` : '';
        toast(message, 'warn', { logMessage: message + diagnostic }, { messageKey: 'coord.localReadTimeout' });
      } else if (modelFailure) {
        const detail = String(r.error || r.stderr || message);
        const key = channel + '\0' + String(payload?.repo || '');
        const previous = readDiagnostics.get(key);
        const repeated = previous?.detail === detail && Date.now() - previous.at < 30000;
        if (!repeated) {
          readDiagnostics.delete(key); readDiagnostics.set(key, { detail, at: Date.now() });
          while (readDiagnostics.size > 64) readDiagnostics.delete(readDiagnostics.keys().next().value);
          const entry = termWrite(detail, 'err');
          toast(message, 'err', {messageKey:modelMessage, logMessage:detail,
            actions:[{label:t('operation.openConsole'), labelKey:'operation.openConsole',
              run:() => {openOperationDiagnostic(entry,detail); return KEEP_TOAST_OPEN;}}]}, {critical:true});
        }
      } else toast(message, 'err', null, {critical:true});
    }
    const err = new Error(message);
    err.code = r && r.errorCode;
    err.transient = !!(r && r.transient);
    err.aborted = !!(r && r.aborted);
    err.timedOut = !!(r && r.timedOut);
    throw err;
  }
  readDiagnostics.delete(channel + '\0' + String(payload?.repo || ''));
  return r.data;
}
const INDEX_LOCK_ERROR_RE = /index\.lock[^\r\n]*\bFile exists\b/i;

function rawGitError(data) {
  return String((data && (data.stderr || data.error)) || '').trim();
}

function isIndexLockError(data) {
  return !!(data && data.errorCode === 'GIT_INDEX_LOCKED') || INDEX_LOCK_ERROR_RE.test(rawGitError(data));
}

/** A short, translated recovery path instead of Git's multi-line fatal paragraph. */
function gitFailureNotice(data) {
  if (data && data.errorCode === 'HIDDEN_METADATA_UNAVAILABLE') {
    return { key: 'hidden.metadataUnavailable', params: null, text: t('hidden.metadataUnavailable') };
  }
  if (data && ['CONFLICT_MARKERS_PRESENT', 'CONFLICT_CHECK_FAILED'].includes(data.errorCode)) {
    const key = data.errorCode === 'CONFLICT_MARKERS_PRESENT' ? 'markers.blocked' : 'markers.failed';
    return { key, params: null, text: t(key) };
  }
  if (data && data.errorCode === 'COORDINATION_UNAVAILABLE') {
    return { key: 'git.coordinationUnavailable', params: null, text: t('git.coordinationUnavailable') };
  }
  if (data && data.errorCode === 'GIT_STALE_SELECTION') {
    return { key: 'git.staleSelection', params: null, text: t('git.staleSelection') };
  }
  if (isIndexLockError(data)) {
    const canOfferCleanup = data && data.cleanupEligible === true &&
      typeof data.lockToken === 'string' && !!data.lockToken;
    const key = canOfferCleanup ? 'git.indexLockStale' : 'git.indexLocked';
    const params = { path: (data && data.lockPath) || '.git/index.lock' };
    return { key, params, text: t(key, params) };
  }
  const raw = rawGitError(data);
  return raw
    ? { key: '', params: null, text: raw }
    : { key: 'git.operationFailed', params: null, text: t('git.operationFailed') };
}

function gitFailureText(data) {
  return gitFailureNotice(data).text;
}

// An action may deliberately leave its notification open: cancelling a destructive
// confirmation or refusing an unsafe recovery must not make the original error disappear.
const KEEP_TOAST_OPEN = Symbol('keep-toast-open');

function indexLockRecoveryNotice(result, original) {
  const rawCode = String((result && (result.errorCode || result.code)) || '');
  const code = rawCode.replace(/^GIT_INDEX_LOCK_/, '');
  const key = ({
    ACTIVE: 'git.indexLockStillActive',
    FRESH: 'git.indexLockFresh',
    CHANGED: 'git.indexLockChanged',
    UNSAFE: 'git.indexLockUnsafe',
    CHECK_FAILED: 'git.indexLockCheckFailed',
    REMOVE_FAILED: 'git.indexLockRemoveFailed',
    MANUAL_REQUIRED: 'git.indexLockManualRequired',
  })[code] || 'git.indexLockRecoveryFailed';
  const params = {
    path: (result && result.lockPath) || (original && original.lockPath) || '.git/index.lock',
  };
  return { code, key, params, text: t(key, params) };
}

function showIndexLockRecoveryRefusal(result, original) {
  const notice = indexLockRecoveryNotice(result, original);
  const raw = rawGitError(result);
  const critical = ['CHECK_FAILED', 'REMOVE_FAILED', 'MANUAL_REQUIRED'].includes(notice.code);
  toast(notice.text, critical ? 'err' : 'warn', {
    critical,
    messageKey: notice.key,
    messageParams: notice.params,
    logMessage: raw && raw !== notice.text ? `${notice.text}\n\n${raw}` : notice.text,
  }, { critical, problem: !critical });
}

async function recoverStaleIndexLock(data, repo, retry) {
  if (!repo || state.repo !== repo) {
    toast(t('git.retryRepositoryChanged'), 'warn');
    return KEEP_TOAST_OPEN;
  }
  const path = (data && data.lockPath) || '.git/index.lock';
  const confirmed = await confirmDialog(t('git.removeStaleLockConfirm', { path }), {
    title: t('git.removeStaleLockTitle'),
    danger: true,
    ok: t('git.removeStaleLockConfirmAction'),
  });
  if (!confirmed) return KEEP_TOAST_OPEN;
  // A five-minute notification can outlive its repository tab. Check again after the modal,
  // before the main process is allowed to touch even the verified lock token.
  if (state.repo !== repo) {
    toast(t('git.retryRepositoryChanged'), 'warn');
    return KEEP_TOAST_OPEN;
  }
  let result;
  try {
    result = await withBusy(() => invoke('git:recoverIndexLock', {
      repo,
      expectedToken: data.lockToken,
    }));
  } catch {
    // invoke() already produced a durable error card. Keep this recovery route available.
    return KEEP_TOAST_OPEN;
  }
  if (!result || result.ok === false) {
    showIndexLockRecoveryRefusal(result, data);
    return KEEP_TOAST_OPEN;
  }
  if (state.repo !== repo) {
    toast(t('git.retryRepositoryChanged'), 'warn');
    return KEEP_TOAST_OPEN;
  }
  await retry();
  return null;
}

function showGitFailure(data, retry = null, { repo = null } = {}) {
  if (data && data._timeoutShown) return;
  const notice = gitFailureNotice(data);
  const message = notice.text;
  const raw = rawGitError(data);
  const canRetry = typeof retry === 'function' && (isIndexLockError(data) || (data && data.retryable));
  const canCleanup = canRetry && isIndexLockError(data) && !!repo &&
    data && data.cleanupEligible === true && typeof data.lockToken === 'string' && !!data.lockToken;
  const action = {
    // Keep the exact diagnostic in the durable log while the visible card stays readable.
    logMessage: raw && raw !== message ? `${message}\n\n${raw}` : message,
    critical: true,
    messageKey: notice.key,
    messageParams: notice.params,
  };
  if (canRetry) {
    action.actions = [{
      label: t('common.retry'),
      labelKey: 'common.retry',
      run: retry,
    }];
  }
  if (canCleanup) {
    action.actions.push({
      label: t('git.removeStaleLockAndRetry'),
      labelKey: 'git.removeStaleLockAndRetry',
      danger: true,
      run: () => recoverStaleIndexLock(data, repo, retry),
    });
  }
  toast(message, 'err', action, { critical: true });
}

async function gitMut(channel, payload, okMsg, { retry = null, onSuccess = null, messageKey = '' } = {}) {
  const data = await invoke(channel, payload);
  if (data && data.ok === false) {
    showGitFailure(data, retry, { repo: payload && payload.repo });
    return false;
  }
  if (typeof onSuccess === 'function') onSuccess(data);
  if (okMsg) toastCompleted(okMsg, data, null, { messageKey });
  return true;
}

/** Duration belongs to this exact result, never to an unrelated recent command. */
function toastCompleted(message, result, action = null, options = {}) {
  return toast(message, 'ok', action, { ...options, durationMs: result && result.durationMs });
}
function toastDuration(ms) {
  return ms >= 0 && ms < 1000 ? t('duration.lessSecond') : formatDuration(ms);
}

const TOAST_ERROR_MS = 5 * 60 * 1000;
const TOAST_PROBLEM_MS = 10 * 1000;
const TOAST_SUCCESS_MS = 5 * 1000;
const MAX_TOAST_CARDS = 12;
const MAX_CRITICAL_TOASTS = 12;

function dismissToast(box) {
  if (!box) return;
  clearTimeout(box._dismissTimer);
  clearTimeout(box._actionTimer);
  for (const timer of box._actionTimers || []) clearTimeout(timer);
  box.remove();
}

function toastActionSpecs(action) {
  const specs = [];
  if (action && action.label && typeof action.run === 'function') specs.push(action);
  for (const item of (action && Array.isArray(action.actions) ? action.actions : [])) {
    if (item && item.label && typeof item.run === 'function') specs.push(item);
  }
  // Notifications are compact recovery cards, not toolbars. Bound internal mistakes too.
  return specs.slice(0, 3);
}

/**
 * Show one independent notification card, optionally with a short-lived action.
 *
 * Critical Git/process errors remain visible for five minutes even if a success arrives
 * one second later. Routine validation problems remain for ten seconds, so they do not
 * become permanent screen-reader alerts. Identical repeats are folded into a fresh card.
 */
function toast(msg, type = '', action = null, options = {}) {
  const stack = $('toast-stack');
  // `err` means an operation/process failed and is critical by default. Simple input
  // problems use warn (or options.problem) and stay for ten seconds instead.
  const critical = options.problem === true
    ? false
    : (type === 'err' || options.critical === true || !!(action && action.critical));
  const key = JSON.stringify([type, String(msg || ''), options.scope ?? null]);
  for (const old of [...stack.children]) {
    if (old.dataset.toastKey === key) dismissToast(old);
  }

  // Never evict a still-live critical card before its five minutes are up. If a broken
  // external tool floods more unique errors than can be read, keep the first set and fold
  // the rest into one translated five-minute summary; exact diagnostics still enter Log.
  if (critical && !options.overflow) {
    const liveCritical = stack.querySelectorAll('.toast[data-toast-critical="1"]:not([data-toast-overflow="1"])');
    if (liveCritical.length >= MAX_CRITICAL_TOASTS) {
      let summary = stack.querySelector('.toast[data-toast-overflow="1"]');
      if (!summary) {
        const params = { n: 1 };
        return toast(t('toast.moreErrors', params), 'err', {
          critical: true,
          messageKey: 'toast.moreErrors',
          messageParams: params,
          logMessage: action && action.logMessage ? action.logMessage : msg,
        }, { critical: true, overflow: true });
      }
      const n = Math.max(1, Number(summary.dataset.toastOverflowCount) || 1) + 1;
      summary.dataset.toastOverflowCount = String(n);
      summary._messageParams = { n };
      const message = summary.querySelector('.toast-message');
      if (message) message.textContent = t('toast.moreErrors', { n });
      summary.dataset.toastKey = JSON.stringify(['err', message ? message.textContent : '']);
      clearTimeout(summary._dismissTimer);
      summary._dismissTimer = setTimeout(() => dismissToast(summary), TOAST_ERROR_MS);
      logEvent(type, action && action.logMessage ? action.logMessage : msg);
      stack.scrollTop = stack.scrollHeight;
      return summary;
    }
  }

  const box = document.createElement('div');
  box.className = 'toast ' + type;
  box.dataset.toastKey = key;
  box.dataset.toastType = type;
  if (options.scope != null) box.dataset.toastScope = String(options.scope);
  box.dataset.toastCritical = critical ? '1' : '';
  if (options.overflow) {
    box.dataset.toastOverflow = '1';
    box.dataset.toastOverflowCount = '1';
  }
  box.setAttribute('role', critical ? 'alert' : 'status');
  box.setAttribute('aria-live', critical ? 'assertive' : 'polite');
  box.setAttribute('aria-atomic', 'true');
  box._messageKey = (options && options.messageKey) || (action && action.messageKey) || '';
  box._messageParams = (options && options.messageParams) || (action && action.messageParams) || null;
  box._messageText = msg;
  box._durationMs = Number.isFinite(options.durationMs) && options.durationMs >= 0 ? options.durationMs : null;

  const message = document.createElement('span');
  message.className = 'toast-message';
  message.textContent = msg + (box._durationMs === null ? '' : ` · ${toastDuration(box._durationMs)}`);
  box.appendChild(message);

  let visibleMs = critical
    ? TOAST_ERROR_MS
    : (type === 'ok' ? TOAST_SUCCESS_MS : TOAST_PROBLEM_MS);
  const controls = document.createElement('span');
  controls.className = 'toast-controls';
  const actionSpecs = toastActionSpecs(action);
  const actionButtons = [];
  box._actionTimers = [];
  // Retained for compatibility with older cards/tests; each button owns its actual key.
  box._actionLabelKey = (actionSpecs[0] && actionSpecs[0].labelKey) || '';
  for (const spec of actionSpecs) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'toast-action hidden';
    if (spec.danger) button.classList.add('danger');
    button.textContent = spec.label;
    button._actionLabelKey = spec.labelKey || '';
    button._actionLabelParams = spec.labelParams || {};
    button._actionExpired = false;
    button.classList.remove('hidden');
    actionButtons.push(button);
    controls.appendChild(button);

    const parsedExpiry = typeof spec.expiresAt === 'number'
      ? spec.expiresAt : Date.parse(spec.expiresAt || '');
    if (Number.isFinite(parsedExpiry)) {
      const actionMs = Math.max(0, parsedExpiry - Date.now());
      // Undo/Reload may be useful longer than a routine success card. Its own expiry does
      // not shorten a five-minute error, and its button expires independently of the card.
      visibleMs = Math.max(visibleMs, Math.min(TOAST_ERROR_MS, actionMs));
      const timer = setTimeout(() => {
        button._actionExpired = true;
        button.disabled = true;
        button.classList.add('hidden');
      }, actionMs);
      button._actionTimer = timer;
      box._actionTimers.push(timer);
      if (!box._actionTimer) box._actionTimer = timer;
    } else {
      visibleMs = Math.max(visibleMs, TOAST_PROBLEM_MS);
    }

    button.onclick = async () => {
      if (button.disabled) return;
      for (const peer of actionButtons) peer.disabled = true;
      let keepOpen = false;
      try {
        keepOpen = (await spec.run()) === KEEP_TOAST_OPEN;
      } finally {
        if (keepOpen && box.isConnected) {
          for (const peer of actionButtons) {
            if (!peer._actionExpired && !peer.classList.contains('hidden')) peer.disabled = false;
          }
        } else {
          // A completed action normally adds its own success/error card. Remove only this
          // spent card; independent notifications in the stack are never touched.
          dismissToast(box);
        }
      }
    };
  }

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '×';
  close.title = t('toast.close');
  close.setAttribute('aria-label', t('toast.close'));
  close.onclick = () => dismissToast(box);
  // Keep dismiss reachable at the top even when a long error scrolls or its
  // recovery actions wrap onto several lines in the compact notification.
  box.appendChild(close);
  box.appendChild(controls);
  stack.appendChild(box);
  // Keep a bounded amount of DOM/timers. A routine success may evict an older routine
  // card, but it must never push a critical Git failure out of memory or out of sight.
  while (stack.children.length > MAX_TOAST_CARDS) {
    const cards = [...stack.children];
    const oldestRoutine = cards.find((card) => card !== box && card.dataset.toastCritical !== '1');
    // All visible cards are still-live critical failures. Keep them; overflow is folded
    // above, and a routine card is simply not important enough to displace one.
    if (!oldestRoutine) {
      if (critical) break;
      dismissToast(box);
      break;
    }
    const victim = oldestRoutine;
    dismissToast(victim);
  }
  // The stack grows upward until it reaches the viewport, then scrolls. Always reveal the
  // newest card: otherwise the exact error that matters can be appended below the fold.
  stack.scrollTop = stack.scrollHeight;
  if (box.isConnected) box._dismissTimer = setTimeout(() => dismissToast(box), visibleMs);
  // Anything shown in red or amber is worth keeping; a plain success toast is not.
  if (type === 'err' || type === 'warn') {
    // A toast should stay short, while its durable event may need exact recovery data
    // (for example the MR URL when Windows failed to open the browser).
    logEvent(type, action && action.logMessage ? action.logMessage : msg);
  }
  return box;
}

function refreshToastLanguage() {
  for (const box of document.querySelectorAll('#toast-stack .toast')) {
    const close = box.querySelector('.toast-close');
    if (close) {
      close.title = t('toast.close');
      close.setAttribute('aria-label', t('toast.close'));
    }
    if (box._messageKey || box._durationMs != null) {
      const message = box.querySelector('.toast-message');
      if (message) {
        const translated = box._messageKey ? t(box._messageKey, box._messageParams || {}) : box._messageText;
        message.textContent = translated + (box._durationMs == null ? '' : ` · ${toastDuration(box._durationMs)}`);
        box.dataset.toastKey = JSON.stringify([box.dataset.toastType || '', translated,
          box.dataset.toastScope == null ? null : Number(box.dataset.toastScope)]);
      }
    }
    if (box._actionLabelKey || box.querySelector('.toast-action')) {
      for (const button of box.querySelectorAll('.toast-action')) {
        if (button._actionLabelKey) button.textContent = t(button._actionLabelKey, button._actionLabelParams);
      }
    }
  }
}

/**
 * The event log: the last things worth remembering.
 *
 * Not the routine pulled/pushed/fetched/saved toasts - those scroll past and mean
 * nothing an hour later. Errors, merges, version updates: the events you go looking for
 * when something went wrong. Kept across restarts, capped at 30, newest first.
 */
const LOG_CAP = 30;
let eventLog = [];
try { eventLog = JSON.parse(localStorage.getItem('gc-event-log') || '[]') || []; } catch { eventLog = []; }
function logEvent(level, message) {
  const text = String(message || '').trim();
  if (!text) return;
  // Fold an identical repeat instead of filling the log with it.
  const top = eventLog[0];
  if (top && top.message === text && top.level === level) { top.count = (top.count || 1) + 1; top.at = Date.now(); }
  else eventLog.unshift({ level, message: text, at: Date.now(), count: 1 });
  if (eventLog.length > LOG_CAP) eventLog.length = LOG_CAP;
  try { localStorage.setItem('gc-event-log', JSON.stringify(eventLog)); } catch { /* full or private mode */ }
  if (logTabOpen) renderEventLog();
  refreshLogCount();
}
function refreshLogCount() {
  const b = $('term-tab-log');
  if (b) b.textContent = t('ui.eventLog') + (eventLog.length ? ' (' + eventLog.length + ')' : '');
}
function shortWhenAgo(ms) {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 1) return t('log.justNow');
  if (m < 60) return t('log.minAgo', { n: m });
  if (m < 60 * 24) return t('log.hAgo', { n: Math.round(m / 60) });
  return t('log.dAgo', { n: Math.round(m / (60 * 24)) });
}
let logTabOpen = false;
function renderEventLog() {
  const ul = $('log-out');
  if (!ul) return;
  if (!eventLog.length) { ul.innerHTML = '<div class="log-empty">' + esc(t('log.empty')) + '</div>'; return; }
  ul.innerHTML = eventLog.map((e) =>
    // Namespaced level classes. A bare "info" collided with the global .info badge - the
    // little round (!) - which is display:inline-flex, 15px square and flex:none, so an
    // info row became that badge: its text spilled out and the next row painted over it.
    '<div class="log-row ' + (e.level === 'err' ? 'log-err' : e.level === 'warn' ? 'log-warn' : 'log-info') + '">' +
      '<span class="log-when">' + esc(shortWhenAgo(e.at)) + '</span>' +
      '<span class="log-msg">' + esc(e.message) + (e.count > 1 ? ' \u00d7' + e.count : '') + '</span>' +
    '</div>').join('');
}
function showLogTab(on) {
  logTabOpen = on;
  $('term-out').classList.toggle('hidden', on);
  $('log-out').classList.toggle('hidden', !on);
  $('term-tab-console').classList.toggle('active', !on);
  $('term-tab-log').classList.toggle('active', on);
  // Clear empties the git console. On the log tab there is nothing for it to act on, and a
  // button that looks live but does nothing is worse than no button.
  $('term-clear').classList.toggle('hidden', on);
  if (on) renderEventLog();
}
function esc(s) {
  // Repository paths, authors and lock owners appear in both text AND quoted attributes.
  // Escaping angle brackets alone lets a quote terminate title/data/value attributes.
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
const codeClass = (c) => (/^[MADR]$/.test(c) ? c : 'U');
/** How many line ranges are worth reading before the row stops being a row. */
const REGIONS_SHOWN = 10;

/**
 * Line ranges, cut short.
 *
 * Seventeen numbers ran the width of the panel and pushed the buttons off it, and nobody
 * reads the seventeenth: what the list answers is "which part of the file", and ten ranges
 * answer that as well as forty do. The rest is one more word.
 */
function fmtRegions(regions, limit = REGIONS_SHOWN) {
  const list = Array.isArray(regions) ? regions : [];
  const shown = list.slice(0, Math.min(50, Math.max(0, limit)));
  const all = shown.map((r) => {
    if (!r || !Number.isSafeInteger(r.s) || !Number.isSafeInteger(r.e)) return '?';
    return r.e >= 1e9 ? 'whole' : r.s === r.e ? `${r.s}` : `${r.s}-${r.e}`;
  });
  return all.join(', ') + (list.length > shown.length ? ' etc.' : '');
}

/** Every range, for the tooltip - the full answer stays one hover away. */
function fmtRegionsFull(regions) {
  return fmtRegions(regions, 50) + ((regions || []).length > 50 ? ` (${regions.length} in all)` : '');
}

/**
 * Line ranges as they belong on a ROW: span and count, never the list.
 *
 * Ten ranges was already a shortened list and it still ran off the panel - "29-41, 43, 86,
 * 167-177, 184, 210-217, 218, 221, 223-227, 229-232 etc." reads as noise and costs the row
 * its width. A row has to answer two things at a glance: whereabouts in the file, and how
 * much of it. Both fit in "29-232 (12)". The list itself is a hover away and unabridged.
 */
function fmtRegionsShort(regions) {
  const list = (Array.isArray(regions) ? regions : [])
    .filter((r) => r && Number.isSafeInteger(r.s) && Number.isSafeInteger(r.e));
  if (!list.length) return '';
  if (list.some((r) => r.e >= 1e9)) return 'whole';
  if (list.length === 1) return list[0].s === list[0].e ? `${list[0].s}` : `${list[0].s}-${list[0].e}`;
  let lo = Infinity, hi = -Infinity;
  for (const r of list) { if (r.s < lo) lo = r.s; if (r.e > hi) hi = r.e; }
  return `${lo}-${hi} (${list.length})`;
}

// One shared progress rail; busy wrappers must not create a second loader.
function setBusy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  paintOperationTime();
}
async function withBusy(fn) {
  setBusy(true);
  try { return await fn(); } finally { setBusy(false); }
}

/**
 * Put the caret in a field that has just been revealed, and make sure it landed.
 *
 * `focus()` is a request, not a guarantee. It does nothing at all while the element is
 * still display:none, and anything running afterwards can take focus back. The dialogs
 * fired a single attempt - one of them on a 30ms timer - and never checked the result, so
 * now and then a dialog opened with the caret nowhere and typing went into the void.
 * Because clicking the field is the natural thing to try next, and that works, it looked
 * random rather than broken. This keeps asking across a few frames until the field
 * actually holds focus, then stops.
 */
function focusField(el, tries = 8) {
  if (!el) return;
  pendingField = el;
  const attempt = (left) => {
    if (pendingField !== el) return;              // another dialog took over
    if (!el.isConnected || !el.getClientRects().length) { pendingField = null; return; } // closed
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
    if (document.activeElement === el) { pendingField = null; return; }
    // Out of tries, still not focused. The request is KEPT rather than dropped: the usual
    // reason is that the window itself does not have focus, and no number of retries
    // inside an unfocused window will ever succeed. It is honoured when focus comes back.
    if (left > 0) requestAnimationFrame(() => attempt(left - 1));
  };
  attempt(tries);
}

/**
 * The field a dialog opened for, until the caret is actually in it.
 *
 * Retrying across a few frames is not enough when the WINDOW is the thing that lost
 * focus. Fetch, Pull and Push run git interactively, which on Windows lets the credential
 * helper take the foreground; when it exits, the app is not always given it back. The
 * dialog is on screen, the field looks ready, and every keystroke goes somewhere else -
 * until you click the window, which is exactly the "for a while I cannot type" report.
 *
 * So the request is remembered, and honoured the moment the window has focus again.
 */
let pendingField = null;
function refocusOpenDialog() {
  const el = pendingField;
  if (!el) return;
  if (!el.isConnected || !el.getClientRects().length) { pendingField = null; return; }
  focusField(el, 6);
}

// Client-side glob ignore matching (mirrors lock-core; keeps auto-claim network-quiet).
function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*') { if (g[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$');
}
function matchesIgnore(p, patterns) {
  const base = p.split('/').pop();
  for (const pat of patterns || []) {
    const re = globToRe(pat);
    if (re.test(p)) return true;
    if (!pat.includes('/') && re.test(base)) return true;
  }
  return false;
}

// ---- App settings (theme / name / notifications) - GitConnector-only ----
let appCfg = { theme: 'dark', username: '', notifications: true, stageMoveHighlight: true, recentFileIndicators:false, changeSort:'path', recentFilter:'all', installId: '', textScale: 100 };
let settingsTextScale=100,settingsCustomScale=false,settingsLanguage='en';
const notificationSettings = window.createNotificationSettings({$,state,t});
let languageMatches=[],languageIndex=0;
const recency=window.recentFiles.create({
  fetchTimes:(repo,paths)=>invoke('repo:fileTimes',{repo,paths}),
  onUpdate:reorder=>{
    if(state.view!=='changes'||!appCfg.recentFileIndicators)return;
    if(appCfg.changeSort==='recent')renderChanges();else paintRecentFileIcons();
  },
});
const recentVisibility=window.recentVisibility.create({root:null,onVisible:row=>{if(row._recentFile)paintRecentFileIcon(row,row._recentFile);}});
let recentWindowVisible=true;
const removeRecentWindowVisibility=window.api.on('app:visibility',data=>{
  recentWindowVisible=data?.visible===true;
  document.documentElement.classList.toggle('window-hidden',!recentWindowVisible);
  recency.setActive(state.view==='changes'&&recentWindowVisible&&!document.hidden);
  syncRecentVisibility();
});
function syncRecentVisibility(){
  const active=(appCfg.recentFileIndicators===true||appCfg.stageMoveHighlight!==false)&&state.view==='changes'&&recentWindowVisible&&!document.hidden;
  if(!active){recentVisibility.sync([],false);return;}
  recentVisibility.sync([...changeRowIndex.values()],true);
}
let appSettingsReady = Promise.resolve();
const repositoryAuthentication = window.gitAuthPrompt.create({
  document, request: invoke, t, focus: focusField,
  context: () => ({ repo: state.repo, name: state.repoName, offline: appCfg.offlineMode === true }),
  verified: () => { window.api.pollNow(); refreshActive(); toast(t('auth.success'), 'ok'); },
});
window.addEventListener('beforeunload', () => repositoryAuthentication.dispose(), { once: true });
// Keep the tiny decoded buffer while sounds are enabled. Suspend the device
// between bursts so typing after a pause doesn't rebuild an audio context.
let keyAudio, keySamples, keyIdle, lastClick = -Infinity, previousKey = -1;
function prepareKeyAudio() {
  const audio = keyAudio ||= new AudioContext();
  keySamples ||= audio.decodeAudioData(window.terminalKeyBytes());
  clearTimeout(keyIdle);
  keyIdle = setTimeout(() => {
    if (audio === keyAudio && audio.state === 'running') audio.suspend().catch(() => {});
  }, 8000);
  return audio;
}
function warmKeyAudio(e) {
  if (keyAudio || !e.target.matches('textarea, input[type=text], input[type=search], input:not([type]), [contenteditable=true]')) return;
  try {
    const audio = prepareKeyAudio();
    keySamples.catch(() => { if (audio === keyAudio) releaseKeyAudio(); });
  } catch { releaseKeyAudio(); }
}
function releaseKeyAudio() {
  clearTimeout(keyIdle);
  if (keyAudio) keyAudio.close().catch(() => {});
  keyAudio = keySamples = null;
}
async function playKeyClick(deep = false) {
  const now = performance.now();
  if (now - lastClick < 44 || document.hidden || !window.AudioContext) return;
  lastClick = now;
  let audio;
  try {
    audio = prepareKeyAudio();
    const decoded = keySamples;
    if (audio.state === 'suspended') await Promise.all([audio.resume(),decoded]);
    if (audio !== keyAudio) return;
    const buffer = await decoded;
    if (audio !== keyAudio || now !== lastClick || document.hidden || performance.now() - now > 180) return;
    const key = deep ? 5 : (previousKey + 1 + Math.floor(Math.random() * 4)) % 5;
    previousKey = key;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = .975 + Math.random() * .05;
    source.connect(audio.destination);
    source.start(0, key * .14, .12);
  } catch { if (audio === keyAudio) releaseKeyAudio(); }
}
function soundOnTyping(e) {
  if (!e.isTrusted || e.isComposing || !e.target.matches('textarea, input[type=text], input[type=search], input:not([type]), [contenteditable=true]')) return;
  if (/^(insertText|insertLineBreak|insertParagraph|deleteContentBackward|deleteContentForward)$/.test(e.inputType))
    playKeyClick(e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph');
}
function terminalOptions() {
  return { terminalSounds: $('set-terminal-sounds').checked, terminalAnimations: $('set-terminal-animations').checked };
}
function applyTerminalOptions(options) {
  const root = document.documentElement;
  const active = root.dataset.theme === 'terminal';
  root.toggleAttribute('data-terminal-motion', active && options.terminalAnimations !== false);
  if (active && options.terminalSounds === true) {
    document.addEventListener('focusin', warmKeyAudio, true);
    document.addEventListener('input', soundOnTyping, true);
  } else {
    document.removeEventListener('focusin', warmKeyAudio, true);
    document.removeEventListener('input', soundOnTyping, true);
    releaseKeyAudio();
  }
}
window.addEventListener('pagehide', releaseKeyAudio);
function applyTheme(theme, options = appCfg) {
  document.documentElement.setAttribute('data-theme', window.appearance.theme(theme));
  applyTerminalOptions(options);
  profileEditor.repaint();
}
const textScaleTransition = window.appearance.scaleTransition({apply:n=>window.api.setTextScale(n)});
function applyTextScale(pct, options) {
  const n = window.appearance.scale(pct);settingsTextScale=n;
  textScaleTransition.set(n, options);
  paintScaleControls();
  if (fileEditorState.open) scheduleFileEditorHighlight();
}
function paintScaleControls() {
  for(const button of document.querySelectorAll('#textsize-seg button'))button.classList.toggle('active',
    settingsCustomScale?button.dataset.scale==='custom':Number(button.dataset.scale)===settingsTextScale);
  $('scale-custom').classList.toggle('hidden',!settingsCustomScale);
  $('text-scale-slider').value=settingsTextScale;
  $('text-scale-value').textContent=`${settingsTextScale}%`;
  $('text-scale-slider').setAttribute('aria-valuetext',`${settingsTextScale}%`);
}
function closeLanguageMenu(){ $('language-menu').classList.add('hidden');$('language-current').setAttribute('aria-expanded','false'); }
function paintLanguagePicker() {
  const entry=window.appearance.languages.find(x=>x.code===settingsLanguage)||window.appearance.languages[0];
  $('language-name').textContent=entry.name;
  if(!$('language-menu').classList.contains('hidden'))paintLanguageOptions();
}
function paintLanguageOptions() {
  languageMatches=window.appearance.search($('language-search').value,window.i18n.getLanguage());
  languageIndex=Math.max(0,Math.min(languageIndex,languageMatches.length-1));
  const options=$('language-options');options.replaceChildren();
  let display;try{display=new Intl.DisplayNames([window.i18n.getLanguage()],{type:'language'});}catch{}
  for(const [index,lang] of languageMatches.entries()) {
    const row=document.createElement('button');row.type='button';row.id=`language-option-${index}`;
    row.setAttribute('role','option');row.setAttribute('aria-selected',String(lang.code===settingsLanguage));row.tabIndex=-1;
    row.className='language-option'+(index===languageIndex?' focused':'');
    const name=document.createElement('bdi');name.dir='auto';name.lang=lang.code;name.textContent=lang.name;
    const detail=document.createElement('small');detail.dir='auto';detail.textContent=display?.of(lang.code)||lang.english;
    row.append(name,detail);
    if(lang.code!=='en' && lang.code!=='ru'){
      const badge=document.createElement('span');badge.className='language-partial';
      badge.textContent=t('language.partial');badge.title=t('ui.languageHint');row.append(badge);
    }
    row.onclick=()=>chooseLanguage(lang.code);options.append(row);
  }
  if(!languageMatches.length){const empty=document.createElement('div');empty.className='language-empty';empty.textContent=t('language.empty');options.append(empty);}
  if(languageMatches.length)$('language-search').setAttribute('aria-activedescendant',`language-option-${languageIndex}`);
  else $('language-search').removeAttribute('aria-activedescendant');
}
function chooseLanguage(code) {
  settingsLanguage=window.appearance.language(code);closeLanguageMenu();applyLanguage(settingsLanguage);paintLanguagePicker();$('language-current').focus();
}
async function loadAppSettings() {
  try { appCfg = await invoke('app:getSettings'); } catch { /* keep defaults */ }
  applyTheme(appCfg.theme);
  applyTextScale(appCfg.textScale, {instant:true});
  applyLanguage(appCfg.language);
  applyCoordinationMode();
}

function applyCoordinationMode() {
  const offline = appCfg.offlineMode === true;
  repositoryAuthentication.reconcile();
  teamMembers.reconcile();
  $('profile-verify').disabled = offline || !state.repo;
  $('sb-offline').classList.toggle('hidden', !offline);
  if (!offline) setOfflinePopoverOpen(false);
  for (const button of document.querySelectorAll('[data-act="sync"]')) {
    button.classList.toggle('hidden', offline);
    button.disabled = offline;
    if (offline) button.title = t('offline.detail');
    else if (button.hasAttribute('data-i18n-title')) button.title = t(button.getAttribute('data-i18n-title'));
    else button.removeAttribute('title');
  }
  $('btn-radar').classList.toggle('hidden', offline);
  for (const item of document.querySelectorAll('.nav-item[data-view="coord"]')) item.classList.toggle('hidden', offline);
  if (offline) {
    stopCoordSync();
    radarSeq++; radarLoading = false; radarSnapshot = null; radarError = '';
    if (state.view === 'radar' || state.view === 'coord') {
      setView('changes');
      if (!state.repo) { $('view-changes').classList.add('hidden'); $('empty').classList.remove('hidden'); }
    }
  }
  else if (state.view === 'coord') startCoordSync();
}

/**
 * Switch the interface language.
 *
 * Static labels come from the markup, so applyI18n() is enough for them. Everything drawn
 * by the renderer - the file lists, the status bar, an open context menu - keeps whatever
 * language it was drawn in, so those are redrawn too. Without that, switching looked like
 * it half-worked: the dialog around you changed and the lists behind it did not.
 */
function applyLanguage(lang) {
  window.i18n.setLanguage(lang || 'en');
  window.i18n.applyI18n();
  paintCaptionLabels();
  document.documentElement.lang=window.i18n.getLanguage();
  paintLanguagePicker();paintChangeSort();paintRecentFileIcons();notificationSettings.update();
  paintChangeFilters();
  paintOperationTime();
  for (const date of document.querySelectorAll('[data-release-date]')) date.textContent = buildDateText(date.dataset.releaseDate);
  paintSettingsProject();
  paintIntegrationDetails();
  closeContextMenu();
  if (state.overview) {
    renderStatus(state.overview);
    renderReconnect(state.overview.coordination);
    if (state.view === 'changes') renderChanges();
    if (state.view === 'coord') renderCoord();
  }
  if (handoff?.repo === state.repo) renderHandoffRecipients();
  renderSidebarBranchesFrom(state.branches);
  updateDiffLineActionBar();
  updateDiffModeBtn();
  refreshToastLanguage();
  if (state.selected) paintDiffHead(state.selected.file, state.selected.staged);
  paintFileEditorMeta();
  if (fileEditorState.open) scheduleFileEditorStatus();
  if (state.view === 'radar') renderTeamRadar();
  if (state.view === 'coord') renderConflictForecast();
  // This panel is renderer-owned, including its explanation of related/implicit series.
  // Repaint it as part of the same language switch so it never stays half translated.
  if (state.repo && $('commit-subject') && $('commit-subject').value) {
    renderSubjectHint().catch(() => {});
  }
  if (!$('whatsnew-modal').classList.contains('hidden')) openWhatsNew();
}

const SETTINGS_PAGES = ['profile', 'general', 'appearance', 'project', 'integrations', 'updates'];
let settingsPage = 'general';
let settingsProjectPrivacy = null;

/** Switch one settings category without rebuilding the controls inside it. */
function showSettingsPage(page, { focus = false } = {}) {
  if (!SETTINGS_PAGES.includes(page)) page = 'general';
  const changed = page !== settingsPage;
  settingsPage = page;
  if (page === 'integrations') renderSetupAgents(false).catch(() => {});
  for (const button of document.querySelectorAll('.settings-nav-item')) {
    const on = button.dataset.settingsPage === page;
    button.classList.toggle('active', on);
    button.setAttribute('aria-selected', on ? 'true' : 'false');
    button.tabIndex = on ? 0 : -1;
    if (on && focus) button.focus();
  }
  for (const panel of document.querySelectorAll('[data-settings-panel]')) {
    const on = panel.dataset.settingsPanel === page;
    panel.classList.toggle('hidden', !on);
    panel.setAttribute('aria-hidden', on ? 'false' : 'true');
  }
  if (changed) {
    const pages = document.querySelector('.settings-pages');
    if (pages) pages.scrollTop = 0;
  }
}

/** Initials make the identity page read as a profile without pretending there is an account. */
function paintSettingsProfile() {
  const avatar = $('set-profile-avatar');
  if (!avatar) return;
  const words = $('set-username').value.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1
    ? words.slice(0, 2).map((word) => [...word][0])
    : [...(words[0] || '')].slice(0, 2);
  avatar.textContent = letters.join('').toUpperCase() || 'GC';
  profileEditor.preview();
}

/** The ignore list is project-local, so name the repository it will actually modify. */
function paintSettingsProject() {
  const label = $('settings-project-name');
  if (!label) return;
  const repo = state.repo || '';
  const known = (state.repos || []).find((item) => item.path === repo);
  const leaf = repo.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
  label.textContent = repo ? ((known && known.name) || leaf || repo) : t('settings.noProject');
  label.title = repo;
  label.parentElement.classList.toggle('empty', !repo);
  $('settings-project-notice').textContent = !repo ? t('settings.projectOpenFirst')
    : appCfg.offlineMode ? t('settings.projectOffline') : '';
}

async function openSettings() {
  setOfflinePopoverOpen(false);
  closeLanguageMenu();settingsLanguage=window.appearance.language(appCfg.language);
  settingsTextScale=window.appearance.scale(appCfg.textScale);
  settingsCustomScale=![75,85,100].includes(settingsTextScale);
  paintScaleControls();paintLanguagePicker();
  for (const b of document.querySelectorAll('#theme-seg button')) {
    b.classList.toggle('active', b.dataset.theme === (appCfg.theme || 'dark'));
  }
  $('build-list').classList.add('hidden');
  $('build-hint').classList.add('hidden');
  $('build-heading').classList.add('hidden');
  for (const b of document.querySelectorAll('#channel-seg button')) {
    b.classList.toggle('active', b.dataset.channel === (appCfg.updateChannel || 'stable'));
  }
  $('set-username').value = appCfg.username || '';
  $('profile-verify').disabled = appCfg.offlineMode === true || !state.repo;
  paintSettingsProfile();
  profileEditor.open(appCfg.profileStyle);
  paintSettingsProject();
  $('set-notif').checked = appCfg.notifications !== false;
  notificationSettings.open(appCfg);
  $('set-avatars').checked = appCfg.avatarsEnabled === true;
  $('set-autostart').checked = appCfg.autoStart !== false;
  $('set-stage-move-highlight').checked = appCfg.stageMoveHighlight !== false;
  $('set-terminal-sounds').checked = appCfg.terminalSounds === true;
  $('set-terminal-animations').checked = appCfg.terminalAnimations !== false;
  $('set-recent-files').checked=appCfg.recentFileIndicators===true;
  $('set-offline-mode').checked = appCfg.offlineMode === true;
  // Per-project, so it is only meaningful with a repo open.
  const ign = $('ignore-text');
  const cur = appCfg.offlineMode === true && state.repo
    ? await invoke('lock:getConfig', { repo: state.repo }).catch(() => null)
    : state.overview && state.overview.coordination;
  ign.value = cur && cur.lockIgnore ? cur.lockIgnore.join('\n') : '';
  ign.disabled = !state.repo || appCfg.offlineMode === true;
  $('set-share-wip').checked = !!(cur && cur.publishWorkingCopy === true);
  $('set-share-wip').disabled = !state.repo || appCfg.offlineMode === true;
  $('set-ai-hints').checked = cur?.aiHints === true;
  $('set-ai-hints').disabled = !state.repo || appCfg.offlineMode === true;
  settingsProjectPrivacy = { repo: state.repo, patterns: ign.value.split('\n').map(s => s.trim()).filter(Boolean),
    aiHints: $('set-ai-hints').checked,
    publishWorkingCopy: $('set-share-wip').checked };
  showSettingsPage(settingsPage);
  $('settings-modal').classList.remove('hidden');
  refreshVersionRow();
}
/**
 * The builds available to install, newest first.
 *
 * This replaces a Stable/Beta switch. A channel asks somebody to hold an abstraction
 * in their head and trust it; a list of versions shows the same thing and lets them
 * point at one. Beta builds are the ones carrying a suffix, and they say so.
 */
async function showBuilds() {
  const ul = $('build-list');
  const hint = $('build-hint');
  const btn = $('set-show-builds');
  ul.classList.remove('hidden');
  hint.classList.remove('hidden');
  $('build-heading').classList.remove('hidden');
  ul.innerHTML = '<li class="build-row">' + esc(t('ui.loadingBuilds')) + '</li>';
  btn.disabled = true;
  try {
    const r = await invoke('update:builds');
    if (!r || !r.ok) {
      ul.innerHTML = '<li class="build-row">' + esc((r && r.error) || t('ui.buildsFailed')) + '</li>';
      return;
    }
    ul.innerHTML = '';
    if (!r.builds?.length) ul.textContent = t('settings.noBuilds');
    for (const b of r.builds) {
      const li = document.createElement('li');
      li.className = 'build-row';
      const isNow = b.version === r.current;
      const isBeta = b.channel === 'beta';
      if (isBeta) li.classList.add('beta-row');
      li.innerHTML =
        '<div class="build-copy"><div><span class="build-ver">' + esc(b.version) + '</span>' +
        '<span class="build-tag' + (isBeta ? ' beta' : '') + '" data-i18n="' + (isBeta ? 'ui.channelBeta' : 'ui.channelStable') + '">' + esc(t(isBeta ? 'ui.channelBeta' : 'ui.channelStable')) + '</span></div>' +
        '<time class="build-date" data-release-date="' + esc(b.date || '') + '">' + esc(buildDateText(b.date)) + '</time></div>' +
        (isNow ? '<span class="now">' + esc(t('wn.installed')) + '</span>' : '');
      if (!isNow) {
        const go = document.createElement('button');
        if (isBeta) go.classList.add('danger-btn');
        go.textContent = t('ui.installBuild');
        go.onclick = async () => {
          // A beta is untested by definition, so it is never installed without a plain
          // warning first - it is the one thing in this list that might not work.
          if (isBeta && !(await confirmDialog(t('build.betaWarn', { version: b.version }), { danger: true }))) return;
          go.disabled = true;
          go.textContent = t('ui.downloading');
          const res = await invoke('update:installBuild', { file: b.file }).catch(() => null);
          if (!res || !res.ok) {
            toast((res && res.error) || t('ui.buildsFailed'), 'err');
            go.disabled = false;
            go.textContent = t('ui.installBuild');
          }
        };
        li.appendChild(go);
      }
      ul.appendChild(li);
    }
  } finally {
    btn.disabled = false;
  }
}

function buildDateText(date) {
  const day = typeof date === 'string' ? date.slice(0, 10) : '';
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day + 'T00:00:00Z') : NaN;
  if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== day) return t('settings.unknownDate');
  return new Intl.DateTimeFormat(window.i18n.getLanguage(),
    { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(at);
}
function closeSettings() {
  closeLanguageMenu();
  $('settings-modal').classList.add('hidden');
  applyTheme(appCfg.theme); // revert any unsaved live-preview
  applyTextScale(appCfg.textScale);
  applyLanguage(appCfg.language);
}
async function saveSettings() {
  const themeBtn = document.querySelector('#theme-seg button.active');
  const theme = themeBtn ? themeBtn.dataset.theme : 'dark';
  const textScale = window.appearance.scale(settingsTextScale);
  const language = settingsLanguage;
  const chanBtn = document.querySelector('#channel-seg button.active');
  const updateChannel = chanBtn ? chanBtn.dataset.channel : 'stable';
  const username = $('set-username').value.trim();
  const notifications = $('set-notif').checked;
  const notificationOptions = notificationSettings.read();
  if (!notificationOptions) { showSettingsPage('general'); $('notify-edit').focus(); return; }
  const avatarsEnabled = $('set-avatars').checked;
  const autoStart = $('set-autostart').checked;
  const stageMoveHighlight = $('set-stage-move-highlight').checked;
  const recentFileIndicators=$('set-recent-files').checked;
  const offlineMode = $('set-offline-mode').checked;
  const modeChanged = offlineMode !== (appCfg.offlineMode === true);
  const identityChanged = username !== (appCfg.username || '');
  // Cosmetic saves must not enter coordination's Git/network mutation queue.
  // Only changed identity/privacy settings need those operations.
  const projectChanges = offlineMode ? [] : projectPrivacyChanges();
  const privacyChanged = projectChanges.some(change => change.key !== 'aiHints');
  const btn = $('set-save');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = t('settings.saving');
  $('set-cancel').disabled = true;
  try {
    appCfg = await invoke('app:setSettings', { theme, ...terminalOptions(), ...(identityChanged ? { username } : {}), notifications, notificationOptions, avatarsEnabled, autoStart, stageMoveHighlight, recentFileIndicators, textScale, language, updateChannel, offlineMode });
    if (!modeChanged) await profileEditor.save();
    else profileEditor.modeChanged();
    if (modeChanged) {
      overviewFreshness++;
      repoModels.clear();
      forecastCache.clear();
      if (state.overview) state.overview = { ...state.overview, locks: {}, coordination: { initialized: false, offline: offlineMode } };
    }
    applyCoordinationMode();
    if (!stageMoveHighlight) clearStageMoveHighlights();
    // Identity is also first-run coordination bootstrap. It must happen before the
    // project-local privacy writes, otherwise a fresh repository can reject all five
    // settings while the dialog still appears to save successfully.
    const changed = identityChanged || privacyChanged ? await applyIdentity() : false;
    if (projectChanges.length) await saveProjectPrivacy({ quiet: true });
    applyTheme(theme);
    applyTextScale(textScale);
    applyLanguage(language);
    if(state.overview)renderChanges();
    else recency.sync(state.repo,recentFileIndicators,[]);
    closeSettings();
    // Windows can decline to register a login item - a policy on a managed machine, a
    // locked-down Startup folder, an antivirus guarding that key. Said out loud, because a
    // ticked box over nothing registered is worse than no box at all: there is nothing to
    // notice and nothing to investigate.
    const asr = appCfg && appCfg.autoStartResult;
    if (asr && asr.ok === false && autoStart) {
      $('set-autostart').checked = !!asr.actual;
      toast(t(asr.reason === 'dev-build' ? 'autostart.devOnly' : 'autostart.refused'), 'warn');
    } else {
      toast(t('settings.saved'), 'ok');
    }
    if (changed || modeChanged || projectChanges.length) {
      if (state.view === 'radar') await loadTeamRadar(true);
      else await refreshActive();
    }
  } finally {
    // Restore even on failure, or a failed save leaves a dead button behind.
    btn.disabled = false;
    btn.textContent = label;
    $('set-cancel').disabled = false;
  }
}
/**
 * Save a profile label locally. Ownership is stable; the next verified background
 * sync publishes metadata without putting network waits on ordinary profile saves.
 */
async function applyIdentity() {
  if (!state.repo) return false;
  const r = await invoke('lock:profile', { repo: state.repo });
  if (r?.ok === false) throw new Error(r.error || t('coord.profilePending'));
  return r?.changed === true;
}

// ---- Repositories (tabs) -------------------------------------------------
let repoListSeq = 0;
async function loadRepos() {
  const seq = ++repoListSeq;
  const repos = await invoke('repos:list');
  if (seq !== repoListSeq) return;
  state.repos = repos;
  renderTabs();
  if (state.view === 'radar') renderTeamRadar();
}

const cloneUi = { busy: false, id: null, mode: 'clone', initializing: false, review: null, previewSeq: 0 };
function clearConnectReview() {
  cloneUi.review = null; cloneUi.previewSeq++;
  $('connect-review').classList.add('hidden'); $('clone-modal').classList.remove('reviewing');
  $('connect-file-list').replaceChildren(); $('connect-additions-list').replaceChildren();
  $('connect-file-preview').classList.add('hidden');
  $('connect-preview-local').textContent = ''; $('connect-preview-remote').textContent = '';
  $('clone-go').setAttribute('data-i18n', cloneUi.mode === 'connect' ? 'connect.go' : 'clone.go');
  $('clone-go').textContent = t(cloneUi.mode === 'connect' ? 'connect.go' : 'clone.go');
}
async function previewConnectFile(row) {
  if (!cloneUi.review || cloneUi.busy) return;
  const seq = ++cloneUi.previewSeq;
  $('connect-preview-name').textContent = row.name;
  $('connect-preview-local').textContent = ''; $('connect-preview-remote').textContent = '';
  $('connect-file-preview').classList.remove('hidden');
  try {
    const reply = await window.api.invoke('repos:connectFile', { id: cloneUi.id, token: cloneUi.review.token, index: row.index });
    if (seq !== cloneUi.previewSeq || !cloneUi.review) return;
    const result = reply?.ok && reply.data?.ok ? reply.data.data : null;
    $('connect-preview-local').textContent = result ? result.localMissing ? t('connect.review.absent') :
      result.localUnavailable ? t('connect.review.unavailable') : result.local : t('connect.review.unavailable');
    $('connect-preview-remote').textContent = result && !result.remoteUnavailable ? result.remote : t('connect.review.unavailable');
  } catch { if (seq === cloneUi.previewSeq) $('connect-preview-remote').textContent = t('connect.review.unavailable'); }
}
function renderConnectReview() {
  const plan = cloneUi.review; if (!plan) return;
  const conflicts = plan.files.filter(row => row.kind === 'conflict');
  const allowed = conflicts.length <= 50 || plan.manualMany;
  $('connect-review').classList.remove('hidden'); $('clone-modal').classList.add('reviewing');
  $('connect-review-summary').textContent = t('connect.review.summary', plan);
  const additions = plan.files.filter(row => row.kind === 'add');
  $('connect-additions').classList.toggle('hidden', !additions.length);
  $('connect-additions-summary').textContent = t('connect.review.additions', { count: additions.length });
  $('connect-additions-list').replaceChildren();
  for (const row of additions.slice(0, 50)) {
    const li = document.createElement('li'), button = document.createElement('button');
    button.type = 'button'; button.textContent = row.name; button.disabled = cloneUi.busy;
    button.onclick = () => previewConnectFile(row); li.append(button); $('connect-additions-list').append(li);
  }
  if (additions.length > 50) { const li = document.createElement('li'); li.textContent = t('connect.review.more', { count: additions.length - 50 }); $('connect-additions-list').append(li); }
  $('connect-many').classList.toggle('hidden', conflicts.length <= 50 || allowed);
  $('connect-conflicts').classList.toggle('hidden', !allowed || !conflicts.length);
  $('connect-selection-count').textContent = t('connect.review.selected', { chosen: plan.choices.size, total: conflicts.length });
  const filtered = conflicts.filter(row => row.name.toLowerCase().includes((plan.filter || '').toLowerCase()));
  const pages = Math.max(1, Math.ceil(filtered.length / 50)); plan.page = Math.min(plan.page, pages - 1);
  $('connect-file-list').replaceChildren();
  for (const row of filtered.slice(plan.page * 50, (plan.page + 1) * 50)) {
    const entry = document.createElement('div'); entry.className = 'connect-file-row';
    const name = document.createElement('button'); name.type = 'button'; name.textContent = row.name;
    name.disabled = cloneUi.busy; name.onclick = () => previewConnectFile(row); entry.append(name);
    for (const keep of ['local', 'remote']) {
      const button = document.createElement('button'); button.type = 'button';
      button.textContent = t(keep === 'local' ? 'connect.review.keepLocal' : 'connect.review.keepRemote');
      button.setAttribute('aria-pressed', String(plan.choices.get(row.index) === keep)); button.disabled = cloneUi.busy;
      button.onclick = () => { plan.choices.set(row.index, keep); renderConnectReview(); }; entry.append(button);
    }
    $('connect-file-list').append(entry);
  }
  $('connect-page').textContent = `${plan.page + 1} / ${pages}`;
  $('connect-page-prev').disabled = cloneUi.busy || !plan.page;
  $('connect-page-next').disabled = cloneUi.busy || plan.page + 1 >= pages;
  for (const id of ['connect-all-local', 'connect-all-remote', 'connect-manual', 'connect-clone-instead', 'connect-search']) $(id).disabled = cloneUi.busy;
  $('clone-go').setAttribute('data-i18n', 'connect.review.apply'); $('clone-go').textContent = t('connect.review.apply');
  $('clone-go').disabled = cloneUi.busy || !allowed || plan.choices.size !== conflicts.length;
}
function setRepoAddMenu(open, focus = false) {
  const menu = $('repo-add-menu');
  menu.classList.toggle('hidden', !open);
  if (open) {
    menu.style.left = '0px';
    const rect = menu.getBoundingClientRect();
    const scale = rect.width / menu.offsetWidth || 1;
    menu.style.left = `${Math.max(8 - rect.left, Math.min(0, innerWidth - rect.right - 8)) / scale}px`;
  }
  $('btn-add').setAttribute('aria-expanded', String(open));
  if (focus) $(open ? 'repo-add-local' : 'btn-add').focus();
}
function openCloneDialog(mode = 'clone') {
  setRepoAddMenu(false);
  if (cloneUi.busy) return;
  if (cloneUi.review) { $('clone-modal').classList.remove('hidden'); return; }
  cloneUi.mode = mode === 'connect' ? 'connect' : 'clone';
  clearConnectReview();
  const connecting = cloneUi.mode === 'connect';
  for (const [id, key] of [
    ['clone-title', connecting ? 'repoAdd.connect' : 'repoAdd.clone'],
    ['clone-description', connecting ? 'connect.description' : 'clone.description'],
    ['clone-auth', connecting ? 'connect.next' : 'clone.auth'],
    ['clone-go', connecting ? 'connect.go' : 'clone.go'],
  ]) {
    $(id).setAttribute('data-i18n', key);
    $(id).textContent = t(key);
  }
  $('clone-progress').setAttribute('data-i18n-aria-label', connecting ? 'connect.progress' : 'clone.progress');
  $('clone-progress').setAttribute('aria-label', t(connecting ? 'connect.progress' : 'clone.progress'));
  $('clone-modal').classList.remove('hidden');
  if (!cloneUi.busy) {
    $('clone-feedback').classList.remove('error');
    $('clone-status').textContent = ''; $('clone-path').textContent = '';
    $('clone-progress').classList.add('hidden');
    $('clone-url').focus();
  }
}
function cloneProgress(item = {}) {
  if (!cloneUi.busy || item.id !== cloneUi.id) return;
  const phases = {choose:'clone.choose', connect:'clone.connect', count:'operation.phase.count',
    compress:'operation.phase.compress', receive:'operation.phase.receive', resolve:'operation.phase.resolve',
    checkout:'clone.checkout', done:'clone.done'};
  if (cloneUi.mode === 'connect') Object.assign(phases, {
    choose: 'connect.choose', connect: 'connect.check', initialize: 'connect.initialize', done: 'connect.done',
    compare: 'connect.compare', prepareFiles: 'connect.prepareFiles',
  });
  if (!Object.hasOwn(phases, item.phase)) return;
  if (item.phase === 'initialize') {
    cloneUi.initializing = true;
    $('clone-cancel').disabled = true;
    $('clone-close').disabled = true;
  }
  const percent = Number.isInteger(item.percent) && item.percent >= 0 && item.percent <= 100 ? item.percent : null;
  $('clone-status').textContent = t(phases[item.phase]) + (percent === null ? '' : ` · ${percent}%`);
  const bar = $('clone-progress'); bar.classList.toggle('hidden', item.phase === 'choose');
  if (percent === null) bar.removeAttribute('value'); else bar.value = percent;
  if (typeof item.path === 'string') $('clone-path').textContent = item.path;
}
async function cancelCloneDialog() {
  if (cloneUi.initializing) return;
  if (cloneUi.busy) {
    $('clone-cancel').disabled = true;
    try { await window.api.invoke(cloneUi.mode === 'connect' ? 'repos:cancelConnect' : 'repos:cancelClone', {id:cloneUi.id}); }
    finally { $('clone-cancel').disabled = false; }
    return;
  }
  if (cloneUi.review) {
    await window.api.invoke('repos:cancelConnect', { id: cloneUi.id }).catch(() => {});
    clearConnectReview(); cloneUi.id = null; $('clone-url').disabled = false; $('clone-go').disabled = false;
  }
  $('clone-modal').classList.add('hidden'); $('btn-add').focus();
}
async function startClone(event) {
  event.preventDefault();
  if (cloneUi.busy) return;
  cloneUi.busy = true; if (!cloneUi.review) cloneUi.id = crypto.randomUUID();
  if (cloneUi.review) renderConnectReview();
  $('clone-url').disabled = true; $('clone-go').disabled = true;
  $('clone-feedback').classList.remove('error');
  $('clone-status').textContent = t(cloneUi.mode === 'connect' ? 'connect.choose' : 'clone.choose'); $('clone-path').textContent = '';
  try {
    const connecting = cloneUi.mode === 'connect';
    const applying = connecting && !!cloneUi.review;
    const payload = applying ? { id: cloneUi.id, token: cloneUi.review.token, manualMany: cloneUi.review.manualMany,
      choices: [...cloneUi.review.choices].map(([index, keep]) => ({ index, keep })) } : { url: $('clone-url').value.trim(), id: cloneUi.id };
    const reply = await window.api.invoke(applying ? 'repos:connectApply' : connecting ? 'repos:connect' : 'repos:clone', payload);
    const result = reply?.ok ? reply.data : {ok:false, errorCode:'FAILED'};
    if (result?.review && connecting) {
      cloneUi.review = { ...result.review, choices: new Map(), page: 0, filter: '', manualMany: false };
      $('connect-search').value = '';
      $('clone-status').textContent = t('connect.review.title'); $('clone-path').textContent = result.path || '';
      renderConnectReview(); return;
    }
    if (result?.ok) {
      clearConnectReview();
      await loadRepos();
      $('clone-modal').classList.add('hidden');
      toast(t(connecting ? 'connect.done' : 'clone.done'), 'ok');
      if (result.backupPath) toast(t('connect.review.backup', { path: result.backupPath }), 'ok');
      const repo = state.repos.find(r => r.path === result.path);
      if (repo) await selectRepo(repo);
    } else {
      if (applying) clearConnectReview();
      const errors = {URL:'clone.error.URL', BUSY:'clone.error.BUSY', OFFLINE:'clone.error.OFFLINE',
        CANCELLED:'clone.error.CANCELLED', TIMEOUT:'clone.error.TIMEOUT', ACCESS:'clone.error.ACCESS',
        FAILED:'clone.error.FAILED', FOLDER:'clone.error.FOLDER', EXISTS:'clone.error.EXISTS', REGISTER:'clone.error.REGISTER'};
      if (connecting) Object.assign(errors, {
        OFFLINE:'connect.error.OFFLINE', CANCELLED:'connect.error.CANCELLED',
        BUSY:'connect.error.BUSY', TIMEOUT:'connect.error.TIMEOUT', FAILED:'connect.error.FAILED',
        FOLDER:'connect.error.FOLDER', EXISTS:'connect.error.EXISTS', NESTED:'connect.error.NESTED',
        REGISTER:'connect.error.REGISTER', REMOTE_NOT_EMPTY:'connect.error.REMOTE_NOT_EMPTY',
      });
      if (connecting) for (const code of ['PLAN_EXPIRED', 'PLAN_STALE', 'REMOTE_CHANGED', 'INVALID_SELECTION', 'MANY_CONFIRM', 'UNSAFE_PATH', 'TOO_MANY_FILES', 'REMOTE_BRANCH', 'ATOMIC_REPLACE_UNAVAILABLE']) errors[code] = 'connect.error.' + code;
      const code = Object.hasOwn(errors, result?.errorCode) ? result.errorCode : 'FAILED';
      $('clone-feedback').classList.toggle('error', code !== 'CANCELLED');
      $('clone-status').textContent = t(errors[code]) + (result?.partial ? ' ' + t(connecting ? 'connect.partial' : 'clone.partial') : '');
      $('clone-path').textContent = (result?.path || '') + (result?.backupPath ? '\n' + t('connect.review.backup', { path: result.backupPath }) : '');
    }
  } catch {
    if (cloneUi.review) { await window.api.invoke('repos:cancelConnect', { id: cloneUi.id }).catch(() => {}); clearConnectReview(); }
    $('clone-feedback').classList.add('error'); $('clone-status').textContent = t(cloneUi.mode === 'connect' ? 'connect.error.FAILED' : 'clone.error.FAILED');
  }
  finally {
    cloneUi.busy = false; if (!cloneUi.review) cloneUi.id = null; cloneUi.initializing = false;
    $('clone-url').disabled = !!cloneUi.review; $('clone-go').disabled = false;
    $('clone-cancel').disabled = false; $('clone-close').disabled = false;
    $('clone-progress').classList.add('hidden');
    if (cloneUi.review) renderConnectReview();
  }
}

// ---- Team Radar ----------------------------------------------------------
// A deliberate, local snapshot. Nothing here owns an interval: opening Radar reads once,
// and the Refresh button is the only thing that forces another all-repository scan.
let radarSnapshot = null;
let radarLoading = false;
let radarError = '';
let radarSeq = 0;
let radarAt = 0;
const RADAR_FRESH_MS = 60000;

/** What this project is asking for, most urgent first. An empty list is a quiet project. */
function radarTodo(repo) {
  const n = key => Number(repo[key]) || 0, branch = repo.branch || {}, todo = [];
  const add = (tone, key, count) => todo.push({ tone, text: t(key, { n: count }) });
  if (repo.missing) add('red', 'radar.missing');
  if (repo.error) add('red', 'radar.failed');
  if (appCfg.offlineMode !== true && repo.access && repo.access.state === 'denied') add('red', 'radar.accessDenied');
  if (n('conflicts')) add('red', 'radar.do.conflicts', n('conflicts'));
  if (n('shared')) add('gold', 'radar.do.shared', n('shared'));
  if (Number(branch.behind)) add('gold', 'radar.do.pull', Number(branch.behind));
  if (n('waiting')) add('gold', 'radar.do.waiting', n('waiting'));
  if (Number(branch.ahead)) add('blue', 'radar.do.push', Number(branch.ahead));
  return todo;
}
const RADAR_PEOPLE = 5;

/** Projects down the side, people across the top: who holds how many files, and where. */
function renderTeamRadar() {
  const grid = $('radar-grid');
  if (!grid) return;
  const known = new Set((state.repos || []).map((repo) => repo.path));
  const repos = (radarSnapshot || []).filter((repo) => known.has(repo.path)).map((repo) => ({ ...repo, todo: radarTodo(repo) }));
  $('radar-loading').classList.toggle('hidden', !radarLoading || repos.length > 0);
  $('radar-refresh').disabled = radarLoading;
  $('radar-empty').classList.toggle('hidden', radarLoading || repos.length > 0 || !!radarError);
  const tones = ['red', 'gold', 'blue'];
  const urgent = repos.filter((repo) => repo.todo.length).sort((a, b) => tones.indexOf(a.todo[0].tone) - tones.indexOf(b.todo[0].tone));
  setPill('radar-badge', urgent.length, true);
  const summary = $('radar-summary');
  summary.classList.toggle('radar-summary-error', !!radarError);
  summary.textContent = radarError ? t('radar.failed') : radarLoading ? t('radar.loading')
    : !repos.length ? '' : urgent.length ? t('radar.summary', { n: urgent.length, total: repos.length }) : t('radar.allQuiet');

  // The same teammate has a separate id in every project, so a column is a name.
  const people = new Map();
  for (const repo of repos) for (const p of repo.people || []) {
    const key = p.name.toLocaleLowerCase();
    if (!people.has(key)) people.set(key, { name: p.name, files: 0 });
    people.get(key).files += p.files;
  }
  const columns = [...people].sort((a, b) => b[1].files - a[1].files || a[0].localeCompare(b[0])).slice(0, RADAR_PEOPLE);
  grid.style.setProperty('--people', String(columns.length + 1));
  grid.classList.toggle('hidden', !repos.length);
  const cell = (n, tip) => `<span role="cell" class="radar-n${n ? '' : ' none'}" title="${esc(tip || '')}">${n || '·'}</span>`;
  const row = (repo) => {
    const node = document.createElement('div');
    node.className = 'radar-row' + (repo.todo.length ? ' ' + repo.todo[0].tone : ' quiet');
    node.setAttribute('role', 'row');
    const branch = repo.branch && (repo.branch.branch || repo.branch.name) || t('radar.noBranch');
    const extra = [Number(repo.changes) ? t('radar.do.changes', { n: repo.changes }) : '',
      !repo.initialized && !repo.missing && !repo.error ? t('radar.noCoord') : ''].filter(Boolean);
    const byName = new Map((repo.people || []).map((p) => [p.name.toLocaleLowerCase(), p]));
    node.innerHTML =
      `<span role="cell" class="radar-name"><strong>${esc(repo.name || repo.path)}</strong><span title="${esc(repo.path)}">${esc(repo.missing ? repo.path : branch)}</span></span>` +
      `<span role="cell" class="radar-todo">${repo.todo.map((x) => `<span class="radar-flag ${x.tone}">${esc(x.text)}</span>`).join('')}` +
        `${extra.length || !repo.todo.length ? `<span class="radar-extra">${esc(extra.join(' · ') || t('radar.clean'))}</span>` : ''}</span>` +
      cell(Number(repo.mine) || 0, t('radar.yourLocks')) +
      columns.map(([key, p]) => { const mine = byName.get(key); return cell(mine ? mine.files : 0, mine ? t('radar.holds', { who: p.name, n: mine.files }) : ''); }).join('');
    const open = document.createElement('button');
    open.className = 'radar-open';
    open.textContent = t('radar.open');
    open.disabled = !!repo.missing;
    open.title = repo.error || (repo.refreshedAt ? t('radar.updated', { time: new Date(repo.refreshedAt).toLocaleTimeString() }) : '');
    open.onclick = () => {
      const target = (state.repos || []).find((item) => item.path === repo.path);
      if (target && target.exists !== false) selectRepo(target);
    };
    node.appendChild(open);
    return node;
  };
  const head = document.createElement('div');
  head.className = 'radar-row radar-headrow';
  head.setAttribute('role', 'row');
  head.innerHTML = [t('radar.project'), t('radar.todo'), t('board.you'), ...columns.map(([, p]) => p.name)]
    .map((name) => `<span role="columnheader" title="${esc(name)}">${esc(name)}</span>`).join('') + '<span></span>';
  const quiet = repos.filter((repo) => !repo.todo.length);
  grid.replaceChildren(head, ...urgent.map(row), ...quiet.map(row));
}

/** One project at a time per reader: each row appears as soon as its own project is read. */
async function loadTeamRadar(force = false) {
  if (appCfg.offlineMode === true || radarLoading) return;
  const seq = ++radarSeq;
  radarLoading = true;
  radarError = '';
  renderTeamRadar();
  const left = (state.repos || []).map((repo) => repo.path);
  const read = async () => {
    while (left.length && seq === radarSeq) {
      const data = await invoke('repos:radar', { force: force === true, path: left.shift() });
      if (seq !== radarSeq) return;
      const rows = new Map((radarSnapshot || []).map((repo) => [repo.path, repo]));
      for (const repo of Array.isArray(data) ? data : []) rows.set(repo.path, repo);
      const order = (state.repos || []).map((repo) => repo.path);
      radarSnapshot = [...rows.values()].sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path));
      radarAt = Date.now();
      if (state.view === 'radar') renderTeamRadar();
    }
  };
  try {
    await Promise.all([read(), read()]);
  } catch (err) {
    if (seq === radarSeq) radarError = String(err && err.message || err || 'error');
  } finally {
    if (seq === radarSeq) {
      radarLoading = false;
      renderTeamRadar();
    }
  }
}

/**
 * The repository to re-open at startup: the one that was active last time, if it is still in
 * the list and still on disk. Null when none is remembered, one is already open, or it is
 * gone - a pure lookup, so the boot path can decide whether to open it without any of
 * selectRepo's side effects leaking into a test.
 */
function pickLastRepo(cfg) {
  const last = cfg && cfg.lastRepo;
  if (!last || state.repo) return null;
  return (state.repos || []).find((x) => x.path === last && x.exists !== false) || null;
}
// Small host badges shown on each repo tab, based on the repo's origin remote.
function hostIcon(host) {
  if (host === 'github')
    return '<svg class="hico" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';
  if (host === 'gitlab')
    return '<svg class="hico" viewBox="0 0 24 24" fill="#e24329"><path d="m23.6 9.6-.03-.09-3.3-8.6a.86.86 0 0 0-.86-.55.85.85 0 0 0-.5.2.86.86 0 0 0-.28.42l-2.23 6.8H7.6L5.37 1a.85.85 0 0 0-.28-.43.86.86 0 0 0-1.36.35L.43 9.5l-.04.1a6.13 6.13 0 0 0 2.03 7.07l.03.02 5.02 3.76 2.48 1.88 1.51 1.14a1 1 0 0 0 1.22 0l1.51-1.14 2.48-1.88 5.05-3.78.01-.01A6.13 6.13 0 0 0 23.6 9.6Z"/></svg>';
  if (host === 'bitbucket')
    return '<svg class="hico" viewBox="0 0 16 16" fill="#2684ff"><path d="M1.3 2a.6.6 0 0 0-.6.7l2 11.6a.8.8 0 0 0 .8.7h9a.6.6 0 0 0 .6-.5l2-11.8a.6.6 0 0 0-.6-.7H1.3zM9.6 10.2H6.4L5.6 6h4.6l-.6 4.2z"/></svg>';
  if (host === 'git')
    return '<svg class="hico" viewBox="0 0 16 16" fill="none" stroke="#6a737d" stroke-width="1.4"><circle cx="4" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><circle cx="12" cy="7" r="1.5"/><path d="M4 5.5v5M4 8h4a2 2 0 0 0 2-2v-.5"/></svg>';
  return '';
}

let projectTabLimit = 5;
function sizeProjectTabs(width) {
  const bar = $('tabbar');
  bar.classList.toggle('mini-projects', width < 540);
  bar.classList.toggle('compact-projects', width < 1130);
  bar.classList.toggle('tight-projects', width < 820);
  const limit = width < 550 ? 1 : width < 680 ? 2 : width < 820 ? 3 : width < 1010 ? 4 : 5;
  if (limit !== projectTabLimit) {
    projectTabLimit = limit;
    renderTabs();
  }
}
function showProjectPicker(open, returnFocus = false) {
  const menu = $('repo-picker');
  const button = $('repo-more');
  button.setAttribute('aria-expanded', String(open));
  menu.classList.toggle('hidden', !open);
  if (open) {
    setRepoAddMenu(false);
    closeUsagePop();
    $('repo-filter').value = '';
    filterProjects();
    menu.style.right = '0px';
    const box = menu.getBoundingClientRect();
    const scale = box.width / menu.offsetWidth || 1;
    menu.style.right = Math.min(0, box.left - 8) / scale + 'px';
    $('repo-filter').focus();
  } else {
    $('repo-options').replaceChildren();
    if (returnFocus) button.focus();
  }
}
function filterProjects() {
  const query = $('repo-filter').value.trim().toLowerCase();
  const list = $('repo-options');
  const rows = document.createDocumentFragment();
  for (const repo of state.repos) {
    if (query && !(repo.name + ' ' + repo.path).toLowerCase().includes(query)) continue;
    const item = document.createElement('button');
    const active = repo.path === state.repo;
    item.setAttribute('aria-current', String(active));
    item.classList.toggle('missing', repo.exists === false);
    item.title = repo.path;
    item.innerHTML = hostIcon(repo.host) + '<strong></strong><span>' + (active ? '✓' : '') + '</span><small><bdi dir="ltr"></bdi></small>';
    item.querySelector('strong').textContent = repo.name;
    item.querySelector('bdi').textContent = repo.path;
    item.onclick = () => { showProjectPicker(false, true); selectRepo(repo); };
    if (active) rows.prepend(item);
    else rows.append(item);
  }
  $('repo-empty').classList.toggle('hidden', !!rows.childElementCount);
  list.replaceChildren(rows);
  list.scrollTop = 0;
}
function wireProjectPicker() {
  const picker = $('repo-switcher');
  const open = () => !$('repo-picker').classList.contains('hidden');
  $('repo-more').onclick = () => showProjectPicker(!open());
  $('repo-filter').oninput = filterProjects;
  picker.onkeydown = event => {
    if (!open()) return;
    event.stopPropagation();
    if (event.key === 'Escape') { event.preventDefault(); showProjectPicker(false, true); return; }
    const rows = $('repo-options');
    if (event.key === 'Enter' && event.target === $('repo-filter')) {
      event.preventDefault();
      rows.firstElementChild?.click();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = event.key === 'ArrowDown';
      const onRow = rows.contains(event.target);
      const row = onRow ? (next ? event.target.nextElementSibling : event.target.previousElementSibling)
        : (next ? rows.firstElementChild : rows.lastElementChild);
      (row || $('repo-filter')).focus();
    }
  };
  const outside = e => { if (open() && !picker.contains(e.target)) showProjectPicker(false); };
  document.addEventListener('pointerdown', outside);
  document.addEventListener('focusin', outside);
  new ResizeObserver(([entry]) => {
    if (open()) showProjectPicker(false);
    sizeProjectTabs(entry.contentRect.width);
  }).observe($('tabbar'));
}

let dragPath = null;
function renderTabs() {
  const ul = $('repo-tabs');
  ul.replaceChildren();
  const tabs = state.repos.slice(0, projectTabLimit);
  const active = repoLoading || state.repo;
  if (state.repos.length > tabs.length && !tabs.some(r => r.path === active)) {
    const selected = state.repos.find(r => r.path === active);
    if (selected) tabs[tabs.length - 1] = selected;
  }
  const extra = state.repos.length - tabs.length;
  $('repo-switcher').classList.toggle('hidden', !extra);
  $('repo-extra').textContent = '+' + extra;
  $('repo-total').textContent = state.repos.length;
  $('repo-more').setAttribute('aria-label', t('repos.all') + ' · ' + state.repos.length);
  if (!$('repo-picker').classList.contains('hidden')) {
    if (!extra || repoLoading) showProjectPicker(false);
    else filterProjects();
  }
  for (const r of tabs) {
    const li = document.createElement('li');
    li.className = (r.path === state.repo && state.view !== 'radar' ? 'active' : '') + (r.exists === false ? ' missing' : '') +
      (r.path === repoLoading ? ' loading' : '');
    li.title =
      r.path + (r.exists === false ? '  (missing)' : '') + (r.host ? `\norigin: ${r.host}` : '') + '\n(drag to reorder)';
    li.innerHTML = `${hostIcon(r.host)}<span class="rn">${esc(r.name)}</span><span class="x" title="Remove">✕</span>`;
    li.onclick = () => selectRepo(r);
    li.querySelector('.x').onclick = (e) => {
      e.stopPropagation();
      closeRepoTab(r).catch(() => {});
    };
    // Everything you might want to do to a project, where the project is.
    li.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const others = state.repos.filter((x) => x.path !== r.path).length;
      openContextMenu(e.clientX, e.clientY, [
        { label: t('menu.openInExplorer'), hint: r.path, action: () => invoke('app:reveal', { path: r.path, folder: true }) },
        { label: t('menu.copyPath'), action: () => navigator.clipboard.writeText(r.path).catch(() => {}) },
        'sep',
        { label: 'Close', hint: 'removes the tab, never the folder', action: () => closeRepoTab(r) },
        ...(others ? [{ label: `Close others (${others})`, action: () => closeRepoTabs(state.repos.filter((x) => x.path !== r.path)) }] : []),
        { label: `Close all (${state.repos.length})`, action: () => closeRepoTabs([...state.repos]) },
      ]);
    };
    // drag & drop reorder
    li.draggable = true;
    li.ondragstart = (e) => { dragPath = r.path; e.dataTransfer.effectAllowed = 'move'; };
    li.ondragend = () => { dragPath = null; ul.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); };
    li.ondragover = (e) => { if (dragPath && dragPath !== r.path) { e.preventDefault(); li.classList.add('drop-target'); } };
    li.ondragleave = () => li.classList.remove('drop-target');
    li.ondrop = (e) => { e.preventDefault(); li.classList.remove('drop-target'); reorderTabs(dragPath, r.path); };
    ul.appendChild(li);
  }
}
/**
 * Close a tab. Nothing on disk is touched - the wording says so, because "Close" next to a
 * folder path reads like it might.
 */
async function closeRepoTab(r) {
  if (state.repo === r.path && !(await mayLeaveFileEditor('', null))) return;
  if (state.repo === r.path) cancelSymbolNavigation();
  dropRepoCaches(r.path);
  await invoke('repos:remove', { path: r.path });
  if (state.repo === r.path) resetToEmpty();
  await loadRepos();
}

async function closeRepoTabs(list) {
  if (list.length > 1 && !(await confirmDialog(`Close ${list.length} projects?\n\nThis only removes the tabs. Nothing on disk changes.`))) return;
  if (list.some((r) => r.path === state.repo) && !(await mayLeaveFileEditor('', null))) return;
  if (list.some((r) => r.path === state.repo)) cancelSymbolNavigation();
  for (const r of list) dropRepoCaches(r.path);
  for (const r of list) await invoke('repos:remove', { path: r.path });
  if (list.some((r) => r.path === state.repo)) resetToEmpty();
  await loadRepos();
}

async function reorderTabs(from, to) {
  if (!from || from === to) return;
  const order = state.repos.map((r) => r.path);
  const fi = order.indexOf(from);
  const ti = order.indexOf(to);
  if (fi < 0 || ti < 0) return;
  order.splice(ti, 0, order.splice(fi, 1)[0]);
  await invoke('repos:reorder', { order });
  await loadRepos();
}
function resetToEmpty() {
  switchSeq++;
  overviewFreshness++;
  closeLockedFile();
  for (const container of progressiveDiffRenders.keys()) cancelProgressiveDiff(container);
  cancelSymbolNavigation();
  const keepRadar = state.view === 'radar';
  state.repo = null;
  aiHints.reset();
  resetUsageChips();
  markRepoLoading(null);
  closeHandoff();
  repositoryAuthentication.reconcile();
  stopCoordSync();
  clearFilePreview();
  clearCommitDetail();
  $('commit-view-banner').classList.add('hidden');
  hideOperationBanner();
  state.overview = null;
  state.branches = null;
  state.commits = [];
  state.graph = null;
  state.selectedCommit = null;
  state.tabFiles = null;
  state.tabDrawn = null;
  state.tree = null;
  state.treeFile = null;
  state.treeOpen.clear();
  changeRowIndex.clear();
  recentVisibility.sync([],false);
  previousChangeRows = null;
  clearTimeout(dirClickTimer);
  dirClickTimer = null;
  closedDirs.staged.clear(); closedDirs.unstaged.clear();
  for (const id of ['list-staged', 'list-unstaged', 'commit-rows']) {
    const list = $(id); if (list) list.replaceChildren();
  }
  window.api.setActiveRepo(null);
  $('sidebar').classList.add('hidden');
  $('split-sidebar').classList.add('hidden');
  $('toolbar').classList.add('hidden');
  for (const v of document.querySelectorAll('.view')) v.classList.add('hidden');
  $('empty').classList.toggle('hidden', keepRadar);
  if (keepRadar) {
    $('view-radar').classList.remove('hidden');
    renderTeamRadar();
  }
}

function showLoading(on, text) {
  const el = $('main-loading');
  if (!el) return;
  if (text) el.querySelector('.ml-text').textContent = text;
  el.classList.toggle('hidden', !on);
}

let switchSeq = 0;
let repoSelectionPending = false;
let repoLoading = null;
function markRepoLoading(repo) {
  repoLoading = repo?.path || null;
  const overlay = $('repo-switch-loading');
  for (const id of ['tabbar', 'body', 'term-panel', 'split-term', 'statusbar', 'commit-view-banner', 'operation-banner', 'reconnect-banner']) {
    const element = $(id);
    if (element) element.inert = !!repo;
  }
  overlay.classList.toggle('hidden', !repo);
  if (repo) {
    $('repo-switch-name').textContent = repo.name;
    overlay.focus();
  }
  renderTabs();
}
/**
 * Per-repo view model, so returning to a tab is instant instead of a full recompute.
 *
 * A tab switch used to re-run everything - overview, branches, tags - about 10-18 git
 * spawns and ~450 ms of wall-clock before anything appeared, even for a repo left two
 * seconds ago whose state had not moved. Fork feels instant because it reads once and
 * shows the last known state immediately. This holds the last overview and branch list
 * for each path; the switch paints them at once and refreshes in the background.
 */
const repoModels = new Map();
const MAX_REPO_MODELS = 24;
function cacheModel(repo, patch) {
  if (!repo) return;
  const next = { ...(repoModels.get(repo) || {}), ...patch };
  // Touch on every update: this is an LRU, not an archive of every repository opened
  // during a weeks-long tray session. Eviction only loses the instant tab-switch paint;
  // the normal refresh recreates it without losing any repository state.
  repoModels.delete(repo);
  repoModels.set(repo, next);
  while (repoModels.size > MAX_REPO_MODELS) repoModels.delete(repoModels.keys().next().value);
}

function dropRepoCaches(repo) {
  repoModels.delete(repo);
  forecastCache.delete(repo);
  forecastJobs.delete(repo);
  if (typeof historyLoadedSig !== 'undefined') historyLoadedSig.delete(repo);
  if (typeof historyLoadedLimit !== 'undefined') historyLoadedLimit.delete(repo);
  if (typeof historyJobs !== 'undefined') historyJobs.delete(repo);
  if (typeof historyJobLimits !== 'undefined') historyJobLimits.delete(repo);
  if (typeof historyJobSignatures !== 'undefined') historyJobSignatures.delete(repo);
  if (typeof subjectCache !== 'undefined') subjectCache.delete(repo);
  if (typeof subjectJobs !== 'undefined') subjectJobs.delete(repo);
  const avatarPrefix = String(repo || '') + '\0';
  for (const key of avatarCache.keys()) {
    if (!key.startsWith(avatarPrefix)) continue;
    avatarCacheChars -= avatarCache.get(key).length;
    avatarCache.delete(key);
  }
  for (const key of avatarAsked.keys()) if (key.startsWith(avatarPrefix)) avatarAsked.delete(key);
}

function repositoryAccessDenied(overview = state.overview) {
  return appCfg.offlineMode !== true && !!(overview && overview.repositoryAccess && overview.repositoryAccess.state === 'denied');
}

function repositoryAuthenticationRequired(overview = state.overview) {
  return appCfg.offlineMode !== true && overview?.repositoryAccess?.state === 'auth-required';
}

async function selectRepo(r) {
  if (repoSelectionPending || repoLoading || (r.path === state.repo && state.overview && state.view !== 'radar')) return;
  repoSelectionPending = true;
  const seq = ++switchSeq;
  try {
    if (!(await mayLeaveFileEditor('', r.path)) || seq !== switchSeq) return;
    markRepoLoading(r);
    await openSelectedRepo(r, seq);
  } finally {
    repoSelectionPending = false;
    if (seq === switchSeq) markRepoLoading(null);
  }
}

async function openSelectedRepo(r, seq) {
  closeContextMenu();
  closeUsagePop();
  closeHandoff();
  closeLockedFile();
  cancelSymbolNavigation();
  stopCoordSync();
  showLoading(false);
  overviewFreshness++;
  clearFilePreview();
  state.repo = r.path;
  aiHints.reset();
  repositoryAuthentication.reconcile();
  const cached = repoModels.get(r.path);
  // Never let a transient first read for repo B reuse repo A's overview. The per-repo
  // model is the only valid fallback; an uncached repository starts genuinely empty.
  state.overview = (cached && cached.overview) || null;
  lastRefsSig = null; // a different repo's refs are always "changed"
  state.repoName = r.name;
  resetUsageChips();
  state.selected = null;
  state.selectedCommit = null;
  historyStateRepo = null;
  commitSeq++;
  // Branch fallback is repository-local. Never let the previous tab's model participate in
  // validation or duplicate-name checks while the next repository is loading.
  state.branches = null;
  // The detail panel is not repainted until something is selected, so without this the
  // previous repository's commit stayed on screen under the new repo's name.
  state.tree = null;
  state.treeFile = null;
  state.treeOpen = new Set();
  if ($('ftree-filter')) $('ftree-filter').value = '';
  clearCommitDetail();
  $('commit-rows').replaceChildren();
  $('commit-view-banner').classList.add('hidden');
  hideOperationBanner();
  clearPicked();
  loadDraft();
  autoInstallHook();
  window.api.setActiveRepo(r.path);
  $('sidebar').classList.remove('hidden');
  $('split-sidebar').classList.remove('hidden'); // no handle while there is no sidebar
  $('toolbar').classList.remove('hidden');
  $('empty').classList.add('hidden');
  $('repo-title').textContent = r.name;
  setPill('n-changes', 0, false);
  setPill('n-coord', 0, true);
  renderStatus(state.overview);
  renderReconnect(state.overview?.coordination);
  for (const id of ['side-branches', 'side-remotes', 'side-tags', 'side-stashes', 'side-hidden']) {
    $(id).replaceChildren();
  }
  if (!cached?.overview) {
    $('list-staged').replaceChildren();
    $('list-unstaged').replaceChildren();
    setStale([]);
  }
  // Render the destination behind the loader while its first refresh runs.
  if (cached && cached.overview) {
    setStale((cached.overview || {}).stale);
    lastRefsSig = cached.overview.refsSig || null;
    if (cached.branches) renderSidebarBranchesFrom(cached.branches);
    if (cached.tags) renderTree('side-tags', 'sec-tags', cached.tags, (t) => `<span class="bico">🏷</span><span class="bname">${esc(t)}</span>`);
    if (cached.stashes) renderStashes(cached.stashes);
    if (cached.hiddenList) renderHidden(cached.hiddenList);
  }
  setView('changes');
  renderTabs();
  invoke('repo:describe', { repo: r.path }).then(display => {
    if (seq !== switchSeq) return;
    const entry = state.repos.find(item => item.path === r.path);
    if (entry) Object.assign(entry, display);
    renderTabs();
  }).catch(() => {});

  try {
    // The file list is what the person opened the repo to see, and it needs one git status
    // (~150 ms). The branch sidebar needs a for-each-ref plus an ahead/behind per branch
    // (~560 ms on a busy repo), and nothing in the file list depends on it. So the list
    // paints as soon as it is ready and the sidebar fills in behind it.
    const refsBeforeRefresh = lastRefsSig;
    await refreshActive({ waitForResult: true });
    if (seq !== switchSeq) return;
    // A changed signature already scheduled the sidebar inside refreshActive. When the
    // cached signature is still current, refresh extras once here; never launch both copies.
    if (lastRefsSig === refsBeforeRefresh) renderSidebarBranches().catch(() => {});
  } catch (e) {
    if (seq === switchSeq && !/^GIT_MODEL_READ_(?:FAILED|TRANSIENT)$/.test(e.code || '')) toast('Failed to load repo: ' + (e.message || e), 'err');
  }
  if (seq !== switchSeq) return;
  // Identity fix-up is not part of opening a repo - do it after, without blocking.
  applyIdentity().then((changed) => { if (changed && seq === switchSeq) refreshActive(); })
    .catch(() => { if (seq === switchSeq) logEvent('warn', t('coord.profilePending')); });
}

// ---- Overview / counts ---------------------------------------------------
/**
 * Reload the overview. `claim:false` skips the auto-claim pass - used by actions that
 * cannot change WHICH files are modified (staging only moves a file between two lists),
 * so they no longer wait on a coordination round trip to feel done. The background
 * poller still refreshes with claim enabled, so a new file is locked within one poll.
 */
/**
 * One refresh per repository at a time; another tab never waits for this tab.
 *
 * The poll fires every 8 s whatever else is happening, and on a large repository a refresh
 * can outlast that. Two of them interleaving is how the older answer ends up painted over
 * the newer one - and how the work doubles just when the machine is already behind.
 */
let refreshBusy = false;
const refreshJobs = new Map();
let refreshPaintRepo = null;
let lastChangesPaint = '';
let lastCoordPaint = '';

function paintChangesOnRefresh() {
  const o = state.overview || {};
  if (refreshPaintRepo !== state.repo) {
    refreshPaintRepo = state.repo;
    lastChangesPaint = '';
    lastCoordPaint = '';
  }
  const c = o.coordination || {};
  const sig = JSON.stringify([
    o.status || null,
    o.locks || null,
    o.stale || null,
    c.remote || '', c.integrationBranch || '',
    o.repositoryAccess && o.repositoryAccess.state,
  ]);
  if (sig === lastChangesPaint) return;
  lastChangesPaint = sig;
  renderChanges();
}

function paintCoordOnRefresh() {
  const o = state.overview || {};
  if (refreshPaintRepo !== state.repo) {
    refreshPaintRepo = state.repo;
    lastChangesPaint = '';
    lastCoordPaint = '';
  }
  const sig = JSON.stringify([
    o.coordination || null,
    o.repositoryAccess && o.repositoryAccess.state,
    o.branch && o.branch.behind,
    o.status && [...coordChanged(o.status)],
  ]);
  if (sig === lastCoordPaint) { paintCoordStatus(); return; }
  lastCoordPaint = sig;
  renderCoord();
}

function mergeRefreshRequests(a, b) {
  if (!a) return b;
  // A full refresh subsumes a local one. Auto-claim is kept if ANY caller asked for it;
  // the old boolean follow-up always forced claim:false and could quietly miss a new file.
  return {
    localOnly: !!a.localOnly && !!b.localOnly,
    // A lock-aware local refresh subsumes a status-only refresh. Keep the narrow route
    // only when every coalesced caller asked for it.
    statusOnly: !!a.statusOnly && !!b.statusOnly,
    claim: a.claim !== false || b.claim !== false,
  };
}

async function refreshActive(opts = {}) {
  const repo = state.repo;
  if (!repo) return;
  const request = {
    localOnly: !!opts.localOnly || !!opts.statusOnly,
    statusOnly: !!opts.statusOnly,
    claim: opts.claim !== false,
  };
  // Coalesce, do not drop.
  //
  // The guard used to return immediately while one was running, which throws that update
  // away. The poll fires on a fixed interval, so any refresh slower than the interval made
  // every subsequent tick a no-op and the view simply stopped changing - which is why
  // switching to another tab and back "fixed" it: that path repaints unconditionally.
  //
  // Now a request that arrives during a refresh is remembered and runs once at the end, so
  // the screen always converges on the latest state without the work piling up.
  const existing = refreshJobs.get(repo);
  if (existing) {
    existing.queued = mergeRefreshRequests(existing.queued, request);
    if (!opts.waitForResult) return undefined;
    // Stage/Unstage needs the status produced by the follow-up refresh before it can say
    // how many paths really moved. Join that one coalesced pass instead of starting a
    // competing `git status` or trusting stale rows.
    return new Promise((resolve, reject) => existing.waiters.push({ resolve, reject }));
  }
  const job = { queued: null, waiters: [] };
  refreshJobs.set(repo, job);
  refreshBusy = true;
  try {
    const refreshed = await refreshActiveInner(request);
    if (typeof updateCommitViewBanner === 'function') updateCommitViewBanner(repo);
    if (typeof updateOperationBanner === 'function') updateOperationBanner(repo);
    return refreshed;
  } finally {
    refreshJobs.delete(repo);
    refreshBusy = refreshJobs.has(state.repo);
    if (job.queued) {
      const queued = job.queued;
      const waiters = job.waiters;
      // Ordinary poll/watch callers remain fire-and-forget. Truth-sensitive mutations may
      // attach waiters, all of which observe this same newest snapshot.
      (repo === state.repo ? refreshActive(queued) : Promise.resolve()).then(
        (value) => { for (const waiter of waiters) waiter.resolve(value); },
        (err) => { for (const waiter of waiters) waiter.reject(err); },
      );
    }
  }
}

let lastRefsSig = null;
// A write can overtake an overview that was already in flight. Git read processes aborted by
// the write barrier historically looked like a perfectly valid empty repository (HEAD, no
// files, no refs), so that older response could erase the sidebar after a successful commit.
// Bump this generation on both sides of the mutation: reads started before OR during it are
// then incapable of painting over the post-mutation snapshot.
let overviewFreshness = 0;

function transientOverview(fresh) {
  if (!fresh || fresh.ok === false || fresh.aborted === true || fresh.transient === true) return true;
  return false;
}

async function refreshActiveInner({ claim = true, localOnly = false, statusOnly = false } = {}) {
  if (!state.repo) return;
  const forRepo = state.repo;
  const freshness = overviewFreshness;
  const cachedOverview = (repoModels.get(forRepo) || {}).overview || null;
  // A watcher event can arrive during the very first load. With no full model to merge
  // into, fall back to the full route once; every later save uses the two-read fast path.
  const useLocal = localOnly && !!cachedOverview;
  let fresh;
  try {
    fresh = await invoke(useLocal ? 'repo:localOverview' : 'repo:overview', {
      repo: forRepo,
      statusOnly: useLocal && statusOnly,
    });
  } catch (err) {
    if (err && err.transient) return cachedOverview;
    throw err;
  }
  // The caller which performed the write owns the follow-up refresh. An older or explicitly
  // aborted model is evidence of no state at all, not evidence that the repository is empty.
  if (freshness !== overviewFreshness || transientOverview(fresh)) {
    return cachedOverview;
  }
  const overview = useLocal ? { ...cachedOverview, ...fresh } : fresh;
  // A switch may have landed while this was in flight: keep the fresh data in that repo's
  // cache, but do not paint it over the repo now on screen.
  cacheModel(forRepo, { overview });
  if (forRepo !== state.repo) return overview;
  const accessBefore = state.overview && state.overview.repositoryAccess
    ? state.overview.repositoryAccess.state : 'unknown';
  state.overview = overview;
  if (!useLocal && state.view === 'changes') aiHints.refresh();
  if (!useLocal && handoff?.repo === forRepo) renderHandoffRecipients();
  if (useLocal) {
    const status = overview.status || { staged: [], unstaged: [], untracked: [], conflicted: [] };
    const coordination = overview.coordination || {};
    const changeCount = status.staged.length + status.unstaged.length +
      status.untracked.length + status.conflicted.length;
    setPill('n-changes', changeCount, false);
    setPill('n-coord', !repositoryAccessDenied() && coordination.initialized
      ? (coordination.others || []).length + (coordination.incomingPublished || []).length : 0, true);
    renderStatus(overview);
    if (state.view === 'changes') paintChangesOnRefresh();
    if (state.view === 'coord') paintCoordOnRefresh();
    return overview;
  }
  const accessNow = overview && overview.repositoryAccess
    ? overview.repositoryAccess.state : 'unknown';
  setStale((overview || {}).stale);
  // Redraw the branch/remote sidebar when the refs actually moved - a push, a fetch, a
  // deleted branch. Keyed off the cheap fingerprint in the overview, so the poll pays one
  // git call for "did anything change" instead of the several branches() costs every tick,
  // and a branch that disappeared on the server leaves the list on the next tick rather
  // than lingering until you click something.
  if (state.overview.refsSig !== lastRefsSig) {
    lastRefsSig = state.overview.refsSig;
    renderSidebarBranches().catch(() => {});
    // A pull or a teammate's push can bring in the very name being typed, so the list the
    // hint checks against is re-read whenever the refs move.
    invalidateSubjects(state.repo);
  }
  // Cached refs do not move when repository access is revoked or restored, so refsSig
  // alone cannot repaint this transition. Redraw from the existing model immediately.
  if (accessBefore !== accessNow && state.branches) renderSidebarBranchesFrom(state.branches);
  const { status, coordination } = state.overview;
  const changeCount = status.staged.length + status.unstaged.length + status.untracked.length + status.conflicted.length;
  setPill('n-changes', changeCount, false);
  setPill('n-coord', !repositoryAccessDenied() && coordination.initialized ? coordination.others.length + (coordination.incomingPublished || []).length : 0, true);
  renderStatus(state.overview);
  renderReconnect(coordination);
  // Global, not per-view: the budget chip lives in the title bar and has to be right
  // whichever view happens to be open.
  renderClaudeUsage();
  if (state.view === 'changes') paintChangesOnRefresh();
  if (state.view === 'coord') paintCoordOnRefresh();
  // A fetch or pull changes which commits are still unsynced. The history kept showing
  // the answer from before it until the view happened to be re-entered.
  if (state.view === 'history') loadHistory(false);
  // Automatic claims run in the main process, including while this renderer is hidden.
  return overview;
}

/**
 * Status bar + the ahead/behind badges on Pull and Push.
 *
 * The badges were markup with nothing ever writing to them, so "3 commits to push" was
 * information the app had and never showed.
 */
/**
 * Branch glyph, matching the app icon.
 *
 * The old `⎇` character branched sideways and rendered in whatever the system font
 * had, so it sat differently next to every label. This is the same shape as the icon
 * in the tray and the title bar: vertical, mirrored on X, one weight everywhere.
 */
const BRANCH_SVG =
  '<svg class="gico" viewBox="0 0 16 16" aria-hidden="true"><g transform="scale(-1,1) translate(-16,0)">' +
  '<path fill="currentColor" d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 ' +
  '2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.492 2.492 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 ' +
  '9.5 3.25Zm-6 8.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0-9a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 ' +
  '0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/></g></svg>';

/** Thousands separated with a space: 12 480 reads faster than 12480 at 10px. */
function groupNum(n) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

function renderStatus(ov) {
  const b = (ov && ov.branch) || {};
  const c = (ov && ov.coordination) || {};
  const denied = repositoryAccessDenied(ov);
  // Total history size, next to the view it belongs to. The list itself is capped at
  // 300 rows, so this is the only place the real number appears.
  const total = ov && ov.commitCount;
  const nHist = $('n-history');
  if (nHist) {
    nHist.textContent = total ? groupNum(total) : '';
    nHist.classList.toggle('show', !!total);
  }

  if (denied) {
    $('behind').textContent = '';
    $('ahead').textContent = '';
    const pullBtn = document.querySelector('[data-act="pull"]');
    if (pullBtn) {
      pullBtn.title = t('access.noRepositoryDetail');
      pullBtn.classList.remove('has-incoming');
    }
    $('sb-branch').textContent = t('access.noRepository');
    $('sb-branch').title = t('access.noRepositoryDetail');
    $('sb-sync').textContent = '⚠ ' + t('access.noRepository');
    return;
  }

  // Behind WHAT, and say so on the button.
  //
  // A branch that tracks nothing has no upstream to be behind, so this badge stayed empty
  // while the shared branch collected commits - and the first sign of it was a push being
  // refused, after the fact, in a toast. `compare` is that same distance measured against
  // the shared branch, which is the thing the push would have hit.
  // On an old commit the shared branch is naturally "ahead"; pulling there would be wrong.
  const detached = b.branch === '(detached)';
  const cmp = !detached && b.compare && b.compare.behind ? b.compare : null;
  const behind = detached ? 0 : b.behind || (cmp ? cmp.behind : 0);
  const againstRef = b.upstream || (cmp ? cmp.ref : '');
  $('behind').textContent = behind ? String(behind) : '';
  $('ahead').textContent = b.ahead ? String(b.ahead) : '';
  const pullBtn = document.querySelector('[data-act="pull"]');
  if (pullBtn) {
    const word = window.i18n.plural(behind, [t('unit.commitOne'), t('unit.commitFew'), t('unit.commitMany')]);
    pullBtn.title = pendingOp ? t('operation.noPull', { name: pendingOp }) : detached ? t('commitView.noPull') : behind
      ? t('tip.pullBehind', { n: behind, commits: word, ref: againstRef })
      : t('tip.pullLevel', { ref: againstRef || t('tip.theRemote') });
    // Not a warning, an invitation - but it has to catch the eye, because the whole
    // complaint was that nothing did.
    pullBtn.classList.toggle('has-incoming', behind > 0);
  }

  $('sb-branch').innerHTML = b.branch ? BRANCH_SVG + '<span>' + esc(b.branch) + '</span>' : '';
  $('sb-branch').title = b.upstream ? `tracking ${b.upstream}` : 'no upstream set';

  if (repositoryAuthenticationRequired(ov)) {
    $('sb-sync').textContent = '⚠ ' + t('access.authenticationRequired');
    $('sb-sync').title = t('access.authenticationRequiredDetail');
  } else if (appCfg.offlineMode === true) {
    $('sb-sync').textContent = '';
  } else if (!c.initialized) {
    $('sb-sync').textContent = '';
  } else {
    const others = (c.others || []).length;
    const mine = (c.mine || []).length;
    const waiting = (c.queue || []).length;
    const bits = [];
    if (mine) bits.push(`${mine} yours`);
    if (others) bits.push(`${others} by others`);
    if (waiting) bits.push(`${waiting} queued`);
    $('sb-sync').textContent = bits.length ? `🔒 ${bits.join(' · ')}` : '🔒 ' + t('status.nothingLocked');
  }
}

function setPill(id, n, warn) {
  const b = $(id);
  b.textContent = n;
  b.className = 'pill' + (n > 0 ? ' show' : '') + (warn ? ' warn' : '');
}

// ---- Views ---------------------------------------------------------------
function setView(view) {
  if ((view === 'radar' || view === 'coord') && appCfg.offlineMode === true) view = 'changes';
  // Coordination without a connector has nothing to enforce, so the tab refuses rather than
  // opening onto controls that cannot do anything.
  if (view === 'coord' && state.coordOn === false && appCfg.offlineMode !== true) { toast(t('coord.needsConnector'), 'warn'); return; }
  const wasRadar = state.view === 'radar';
  const isRadar = view === 'radar';
  state.view = view;
  if (view === 'changes') aiHints.refresh();
  else aiHints.close();
  recency.setActive(view==='changes'&&recentWindowVisible&&!document.hidden);
  syncRecentVisibility();closeRecentMenu();
  for (const it of document.querySelectorAll('.nav-item')) it.classList.toggle('active', it.dataset.view === view);
  $('btn-radar').classList.toggle('active', isRadar);
  for (const v of document.querySelectorAll('.view')) v.classList.add('hidden');
  $('view-' + view).classList.remove('hidden');
  // Radar is app-wide and needs the width. Repo tabs remain available as the fast way back.
  $('sidebar').classList.toggle('hidden', isRadar || !state.repo);
  $('split-sidebar').classList.toggle('hidden', isRadar || !state.repo);
  $('toolbar').classList.toggle('hidden', isRadar || !state.repo);
  if (isRadar) $('empty').classList.add('hidden');
  if (wasRadar !== isRadar) renderTabs();
  if (view === 'changes') renderChanges();
  if (view === 'history') loadHistory(true);
  if (view === 'coord') {
    renderCoord();
    if ($('forecast-section').open) ensureConflictForecast();
    startCoordSync();
  } else {
    stopCoordSync();
  }
  if (isRadar) {
    renderTeamRadar();
    if (!radarLoading && (!radarSnapshot || Date.now() - radarAt > RADAR_FRESH_MS)) loadTeamRadar(false);
  }
  if (view === 'history' && window.api.pollNow) window.api.pollNow();
}

/**
 * Keep the Coordination tab current while it is open.
 *
 * Opening the tab is a request for the shared state as it is now, not for whatever the
 * last background tick happened to find - so it syncs immediately. After that a floor of
 * two minutes: the ordinary poll is faster than this while the window has focus, but it
 * backs off after a network failure and slows right down when the window is hidden, and
 * this view is the one place where stale data reads as a wrong answer rather than as an
 * old one.
 *
 * It publishes claims as well as collecting them, which is why it stops the moment you
 * leave the tab: a window left on another view has no reason to keep talking to the
 * server on a timer of its own.
 */
const COORD_SYNC_MS = 120000;
let coordTimer = null;
const coordSyncing = new Set();

async function coordSyncNow() {
  if (appCfg.offlineMode === true || coordSyncing.has(state.repo) || !state.repo) return;
  const repo = state.repo;
  coordSyncing.add(repo);
  paintCoordStatus();
  try {
    noteCoordSync(repo, await invoke('lock:sync', { repo }));
    // Only paint if the tab is still the one being looked at.
    if (state.repo === repo && state.view === 'coord') await refreshActive({ claim: false });
  } catch {
    // A failed sync is the poller's problem to report; this one is in the background and
    // silence is better than a toast every two minutes on a machine that is offline.
  } finally {
    coordSyncing.delete(repo);
    if (state.repo === repo) paintCoordStatus();
  }
}

/** The repeating half on its own, so a manual sync can restart the countdown. */
function restartCoordInterval() {
  if (coordTimer) clearInterval(coordTimer);
  coordTimer = null;
  if (appCfg.offlineMode === true) return;
  coordTimer = setInterval(() => {
    if (state.view !== 'coord') { stopCoordSync(); return; }
    coordSyncNow();
  }, COORD_SYNC_MS);
}

function startCoordSync() {
  stopCoordSync();
  coordSyncNow();
  restartCoordInterval();
}

function stopCoordSync() {
  if (coordTimer) clearInterval(coordTimer);
  coordTimer = null;
}

/** Show/hide the bottom console panel. */
function toggleTerminal(show) {
  const panel = $('term-panel');
  const on = show === undefined ? panel.classList.contains('hidden') : show;
  panel.classList.toggle('hidden', !on);
  $('split-term').classList.toggle('hidden', !on);
  $('btn-term').classList.toggle('active', on);
  if (on) {
    $('term-cwd').textContent = state.repo || '';
    focusField($('term-cmd'));
  }
  appCfg.termOpen = on;
  invoke('app:setSettings', { termOpen: on }).catch(() => {});
}

// ---- Sidebar branches ----------------------------------------------------
async function renderSidebarBranches() {
  const forRepo = state.repo;
  if (!forRepo) return;
  const freshness = overviewFreshness;
  const b = await invoke('git:branches', { repo: forRepo });
  if (forRepo !== state.repo || freshness !== overviewFreshness) return;
  if (!branchModelCanReplace(b)) return;
  cacheModel(forRepo, { branches: b });
  renderSidebarBranchesFrom(b);
  renderSidebarExtras().catch(() => {});
}

/** Failed/aborted reads are not permission to throw away the last known branch model. */
function branchModelCanReplace(next) {
  if (!next || next.ok === false || next.aborted === true || next.transient === true) return false;
  // Empty arrays are a legitimate model (unborn/detached repositories, or refs just
  // deleted). Only an explicit failed/transient result is prevented from replacing cache.
  return Array.isArray(next.local) && Array.isArray(next.remote);
}

/** Draw the branch/remote sidebar from an already-fetched model - no git call. */
function renderSidebarBranchesFrom(b) {
  if (!branchModelCanReplace(b)) return;
  state.branches = b; // reused by the new-branch dialog to reject duplicate names
  const bl = $('side-branches');
  const br = $('side-remotes');
  bl.innerHTML = '';
  br.innerHTML = '';
  if (repositoryAccessDenied()) {
    const msg = `<li class="who">${esc(t('access.noRepository'))}</li>`;
    bl.innerHTML = msg;
    br.innerHTML = msg;
    return;
  }
  for (const x of b.local) {
    if (x.name === SYNC_BRANCH) continue; // hide the coordination registry
    const li = document.createElement('li');
    li.className = x.current ? 'current' : '';
    const tracking = [];
    if (x.behind) tracking.push(`${x.behind}↓`);
    if (x.ahead) tracking.push(`${x.ahead}↑`);
    li.innerHTML =
      `<span class="bico">${x.current ? '✓' : BRANCH_SVG}</span>` +
      `<span class="bname">${esc(x.name)}</span>` +
      (tracking.length ? `<span class="behind">${tracking.join(' ')}</span>` : '');
    li.title = x.name + (x.upstream ? ' -> ' + x.upstream : '') + '  (' + t('branch.rightClick') + ')';
    if (!x.current) li.onclick = () => checkout(x.name);
    li.oncontextmenu = (e) => {
      e.preventDefault();
      // This right-click is ours. Without it the document-level handler sees the event
      // bubble past, finds no file row, and closes the menu inside the same event.
      e.stopPropagation();
      openContextMenu(e.clientX, e.clientY, localBranchMenu(x));
    };
    bl.appendChild(li);
  }
  for (const x of b.remote) {
    if (x.name.endsWith('/' + SYNC_BRANCH)) continue;
    const li = document.createElement('li');
    li.innerHTML = `<span class="bico">⬡</span><span class="bname">${esc(x.name)}</span>`;
    // Hovering a remote branch also says which repository its remote points at - handy on its
    // own, and after an origin move it tells origin from origin-old without opening a dialog.
    const remoteName = x.name.slice(0, x.name.indexOf('/'));
    const url = b.remoteUrls && b.remoteUrls[remoteName];
    li.title = t('tip.remoteBranchRow', { name: x.name }) +
      (url ? '\n' + t('tip.remoteRepoUrl', { remote: remoteName, url }) : '');
    li.onclick = () => checkoutRemote(x.name);
    li.oncontextmenu = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openContextMenu(e.clientX, e.clientY, remoteBranchMenu(x.name, remoteName, url));
    };
    br.appendChild(li);
  }
}

/** Tags and stashes - their own git reads, so kept off the synchronous branch draw. */
async function renderSidebarExtras() {
  const forRepo = state.repo;
  if (!forRepo) return;
  const [tags, stashes, hiddenList] = await Promise.all([
    invoke('git:tags', { repo: forRepo }),
    invoke('git:stashList', { repo: forRepo }),
    invoke('hidden:list', { repo: forRepo }).catch(() => []),
  ]);
  if (forRepo !== state.repo) return;
  cacheModel(forRepo, { tags, stashes, hiddenList });
  renderTree('side-tags', 'sec-tags', tags, (t) => `<span class="bico">🏷</span><span class="bname">${esc(t)}</span>`);
  renderStashes(stashes);
  renderHidden(Array.isArray(hiddenList) ? hiddenList : []);
}
/**
 * The stash list, with what is actually in each entry.
 *
 * It used to be the display strings git prints - "stash@{0}: On dev: WIP" - which say
 * nothing about which files are inside and lead nowhere. An entry is worth showing only
 * if you can get your work back out of it.
 */
let stashEntries = [];
function renderStashes(list) {
  stashEntries = list || [];
  const ul = $('side-stashes');
  ul.innerHTML = '';
  $('sec-stashes').classList.toggle('hidden', !stashEntries.length);
  for (const e of stashEntries) {
    const li = document.createElement('li');
    const files = e.files || [];
    const label = files.length === 1
      ? files[0].split('/').pop()
      : files.length + ' ' + window.i18n.plural(files.length, [t('unit.fileOne'), t('unit.fileFew'), t('unit.fileMany')]);
    li.innerHTML = '<span class="bico">≡</span><span class="bname">' + esc(label) + '</span>' +
      (e.at ? '<span class="behind">' + esc(shortWhen(e.at)) + '</span>' : '');
    li.title = files.join(String.fromCharCode(10)) + (e.ours ? '' : String.fromCharCode(10) + t('stash.foreign'));
    li.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openContextMenu(ev.clientX, ev.clientY, stashMenu(e));
    };
    li.ondblclick = () => stashRestore(e, false);
    ul.appendChild(li);
  }
}

/**
 * The store of files kept out of the way.
 *
 * Deliberately not a stash and not named like one. A stash takes the work off disk; these
 * files never move. What the row offers is the way back: bring it out again, and it returns
 * to the list on the next refresh with its contents exactly as they were.
 */
let hiddenFiles = [];
/** How many fit in the sidebar before the rest becomes one line. */
const HIDDEN_SHOWN = 3;
function renderHidden(list) {
  hiddenFiles = list || [];
  const ul = $('side-hidden');
  ul.innerHTML = '';
  $('sec-hidden').classList.toggle('hidden', !hiddenFiles.length);
  for (const p of hiddenFiles.slice(0, HIDDEN_SHOWN)) {
    const li = document.createElement('li');
    li.innerHTML = '<span class="bico">◍</span><span class="bname">' + esc(p.split('/').pop()) + '</span>';
    li.title = p + String.fromCharCode(10) + t('hidden.rowTip');
    li.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openContextMenu(ev.clientX, ev.clientY, [
        { label: t('hidden.open'), action: () => openHiddenPanel(p) },
        { label: t('hidden.unhide'), hint: t('hidden.unhideHint'), action: () => unhideFiles([p]) },
        { label: t('menu.copyPath'), action: () => navigator.clipboard.writeText(p).catch(() => {}) },
      ]);
    };
    li.ondblclick = () => openHiddenPanel(p);
    ul.appendChild(li);
  }
  // The sidebar is a glance, not a list. Past a few names it stops being readable and starts
  // pushing everything below it off the panel, so the rest collapses into one line that opens
  // the place where the whole thing is actually usable.
  const rest = hiddenFiles.length - HIDDEN_SHOWN;
  const more = document.createElement('li');
  more.className = 'hf-more';
  more.textContent = rest > 0
    ? '+' + rest + ' ' + window.i18n.plural(rest, [t('unit.fileOne'), t('unit.fileFew'), t('unit.fileMany')])
    : t('hidden.openAll');
  more.title = t('hidden.openTip');
  more.onclick = () => openHiddenPanel(hiddenFiles[0]);
  ul.appendChild(more);
}

// ---- The hidden store, in full -------------------------------------------
let hfRows = [];
let hfPicked = null;

async function openHiddenPanel(select) {
  const rows = await invoke('hidden:info', { repo: state.repo }).catch(() => []);
  hfRows = Array.isArray(rows) ? rows : [];
  hfPicked = hfRows.some((r) => r.path === select) ? select : (hfRows[0] && hfRows[0].path) || null;
  paintHiddenPanel();
  $('hidden-modal').classList.remove('hidden');
  await paintHiddenPreview();
}

function paintHiddenPanel() {
  $('hf-count').textContent = hfRows.length
    ? hfRows.length + ' ' + window.i18n.plural(hfRows.length, [t('unit.fileOne'), t('unit.fileFew'), t('unit.fileMany')])
    : t('hidden.none');
  const ul = $('hf-list');
  ul.innerHTML = '';
  for (const r of hfRows) {
    const li = document.createElement('li');
    li.className = 'hf-row' + (r.path === hfPicked ? ' on' : '') + (r.missing ? ' missing' : '');
    li.innerHTML =
      '<span class="hf-name">' + esc(r.path.split('/').pop()) + '</span>' +
      '<span class="hf-dir">' + esc(r.path.split('/').slice(0, -1).join('/')) + '</span>' +
      '<span class="hf-size">' + esc(r.missing ? t('hidden.missing') : fmtBytes(r.size)) + '</span>';
    li.title = r.path;
    li.onclick = () => { hfPicked = r.path; paintHiddenPanel(); paintHiddenPreview(); };
    ul.appendChild(li);
  }
  const one = hfRows.find((r) => r.path === hfPicked);
  $('hf-unhide').disabled = !one;
  $('hf-remove').disabled = !one || one.missing;
  $('hf-remove-all').disabled = !hfRows.length;
}

async function paintHiddenPreview() {
  const one = hfRows.find((r) => r.path === hfPicked);
  const meta = $('hf-meta');
  const pre = $('hf-preview');
  if (!one) { meta.textContent = ''; pre.textContent = ''; return; }
  const bits = [one.path];
  if (one.missing) bits.push(t('hidden.missingLong'));
  else {
    bits.push(fmtBytes(one.size));
    if (one.mtime) bits.push(t('hidden.changed', { when: new Date(one.mtime).toLocaleString() }));
  }
  // Said plainly, because it changes what the buttons here mean: git already has this one, so
  // hiding it is this app's doing alone and only .gitignore takes it out of the repository.
  if (one.tracked) bits.push(t('hidden.trackedShort'));
  meta.textContent = bits.join('  ·  ');
  pre.textContent = t('hidden.loading');
  const res = await invoke('hidden:read', { repo: state.repo, file: one.path }).catch(() => null);
  if (hfPicked !== one.path) return;   // clicked away while it was being read
  if (!res || res.missing) { pre.textContent = t('hidden.missingLong'); return; }
  if (res.error) { pre.textContent = res.error; return; }
  if (res.binary) { pre.textContent = t('hidden.binary'); return; }
  pre.textContent = res.text + (res.truncated ? '\n\n' + t('hidden.truncated') : '');
}

function closeHiddenPanel() { $('hidden-modal').classList.add('hidden'); }

function wireHiddenPanel() {
  $('hf-close').onclick = closeHiddenPanel;
  $('hidden-modal').onclick = (e) => { if (e.target === $('hidden-modal')) closeHiddenPanel(); };
  $('hf-unhide').onclick = async () => {
    if (!hfPicked) return;
    const p = hfPicked;
    closeHiddenPanel();
    await unhideFiles([p]);
  };
  // Two confirmations, and they ask different questions - the first is "do you mean this
  // file", the second is "do you understand it is gone". A hidden file exists nowhere else:
  // it was never committed, so there is nothing to restore it from.
  $('hf-remove').onclick = async () => {
    if (!hfPicked) return;
    const p = hfPicked;
    if (!(await confirmDialog(t('hidden.removeConfirm', { what: p }), { danger: true, ok: t('hidden.remove') }))) return;
    if (!(await confirmDialog(t('hidden.removeConfirm2'), { danger: true, ok: t('hidden.removeYes') }))) return;
    await withBusy(async () => {
      const result = await invoke('hidden:remove', { repo: state.repo, files: [p] });
      toastCompleted(t('hidden.removed', { n: 1 }), result);
      await refreshHidden();
      hfRows = hfRows.filter((r) => r.path !== p);
      hfPicked = (hfRows[0] && hfRows[0].path) || null;
      paintHiddenPanel();
      await paintHiddenPreview();
    });
  };
  $('hf-remove-all').onclick = async () => {
    const all = hfRows.map((r) => r.path);
    if (!all.length) return;
    if (!(await confirmDialog(t('hidden.removeAllConfirm', { n: all.length }), { danger: true, ok: t('hidden.removeAll') }))) return;
    if (!(await confirmDialog(t('hidden.removeAllConfirm2', { n: all.length }), { danger: true, ok: t('hidden.removeYes') }))) return;
    await withBusy(async () => {
      const res = await invoke('hidden:remove', { repo: state.repo, files: all });
      toastCompleted(t('hidden.removed', { n: (res && res.deleted ? res.deleted.length : all.length) }), res);
      await refreshHidden();
      hfRows = [];
      hfPicked = null;
      paintHiddenPanel();
      await paintHiddenPreview();
      closeHiddenPanel();
    });
  };
}

async function unhideFiles(files) {
  await withBusy(async () => {
    const result = await invoke('hidden:unhide', { repo: state.repo, files });
    toastCompleted(t('hidden.back', { n: files.length }), result);
    await refreshHidden();
    await refreshActive({ claim: false });
  });
}

async function refreshHidden() {
  if (!state.repo) { renderHidden([]); return; }
  const list = await invoke('hidden:list', { repo: state.repo }).catch(() => []);
  renderHidden(Array.isArray(list) ? list : []);
}

/** "3 min", "2 h", "5 d" - enough to tell one entry from another. */
function shortWhen(ms) {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (min < 60) return min + ' min';
  if (min < 60 * 24) return Math.round(min / 60) + ' h';
  return Math.round(min / (60 * 24)) + ' d';
}

function stashMenu(e) {
  return [
    { label: t('stash.restore'), hint: t('stash.restoreHint'), action: () => stashRestore(e, false) },
    { label: t('stash.pop'), hint: t('stash.popHint'), action: () => stashRestore(e, true) },
    'sep',
    { label: t('menu.copyPath'), action: () => navigator.clipboard.writeText((e.files || []).join(String.fromCharCode(10))).catch(() => {}) },
    { label: t('stash.drop'), danger: true, action: () => stashDrop(e) },
  ];
}

/**
 * Take the files out of the working tree and remember them.
 *
 * The claim is deliberately NOT released. Stashing is not finishing: the work exists,
 * it is on this machine only, and telling everyone the scene is free would be the exact
 * failure the whole coordination system is for. The engine knows to look in the stash
 * for it, so the lock stays and the Coordination tab names where the work is.
 */
async function stashFiles(files) {
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) return;
  await withBusy(async () => {
    const r = await invoke('git:stashPush', { repo: state.repo, files: list }).catch(() => null);
    if (!r || !r.ok) {
      toast((r && r.stderr) || t('stash.failed'), 'err');
      return;
    }
    toastCompleted(t('stash.done', { n: list.length }), r);
    clearPicked();
    await refreshActive({ claim: false });
    await renderSidebarExtras();
    // Ask for a lock sync straight away, the way opening Coordination does.
    //
    // Stashing moves work somewhere the ordinary "is this file still being edited?" reading
    // cannot see - the file on disk goes back to the shared version while the change lives
    // on in the stash - so the claim's state has to be re-derived rather than inferred from
    // a working tree that now looks untouched. Waiting for the next tick showed the file
    // with no lock badge for a few seconds, which is exactly the moment someone else looks
    // and decides it is free. Pressing "Sync locks" fixed it by hand; this does it for you.
    try { if (window.api.pollNow) window.api.pollNow(); } catch { /* older main process */ }
  });
}

/**
 * Put an entry back.
 *
 * Restoring writes over whatever is on disk, so anything that has moved on since is
 * named first and the person decides. `pop` only drops the entry once the files are
 * actually back - a drop that runs regardless is how a stash becomes the place work
 * went to die.
 */
async function stashRestore(e, drop) {
  const files = e.files || [];
  if (!files.length) return toast(t('stash.emptyEntry'), 'warn');
  const clash = await invoke('git:stashConflicts', { repo: state.repo, sha: e.sha, files }).catch(() => []);
  if (clash && clash.length) {
    const names = clash.map((f) => f.split('/').pop()).join(', ');
    if (!(await confirmDialog(t('stash.clash', { files: names }), { danger: true }))) return;
  }
  await withBusy(async () => {
    const r = await invoke('git:stashRestore', { repo: state.repo, sha: e.sha, files, drop: drop === true }).catch(() => null);
    if (!r || !r.ok) {
      toast((r && r.stderr) || t('stash.failed'), 'err');
      return;
    }
    toastCompleted(t('stash.restored', { n: files.length }), r);
    await refreshActive();
    await renderSidebarExtras();
  });
}

/** Throw an entry away. The only irreversible thing here, so it asks by name. */
async function stashDrop(e) {
  const files = e.files || [];
  // A stash keeps the working tree AND the index as it stood. When a file was staged and
  // then edited again the two differ, and only the newer one comes back on a restore - so
  // deleting the entry is the moment the other version stops existing anywhere.
  const alsoStaged = (e.staged || []).length ? String.fromCharCode(10, 10) + t('stash.alsoStaged', { files: (e.staged || []).join(', ') }) : '';
  if (!(await confirmDialog(t('stash.dropConfirm', { files: files.join(', ') || e.ref }) + alsoStaged, { danger: true, ok: t('stash.drop') }))) return;
  await withBusy(async () => {
    const r = await invoke('git:stashDrop', { repo: state.repo, sha: e.sha }).catch(() => null);
    if (!r || !r.ok) return toast((r && r.stderr) || t('stash.failed'), 'err');
    toastCompleted(t('stash.dropped'), r);
    await renderSidebarExtras();
  });
}

function renderTree(ulId, secId, items, itemHtml) {
  const ul = $(ulId);
  ul.innerHTML = '';
  $(secId).classList.toggle('hidden', !items || !items.length);
  for (const it of items || []) {
    const li = document.createElement('li');
    li.innerHTML = itemHtml(it);
    li.title = it;
    ul.appendChild(li);
  }
}
/**
 * Switch branches.
 *
 * The three-way question is only asked when there is something to ask about: with a
 * clean tree "keep", "stash" and "discard" all do exactly the same thing, and offering a
 * choice that cannot change the outcome is noise on every single branch switch.
 */
async function checkout(branch) {
  const st = (state.overview && state.overview.status) || { staged: [], unstaged: [], untracked: [] };
  const dirty = st.staged.length + st.unstaged.length + st.untracked.length;
  if (!dirty) return doCheckout(branch, 'keep');

  $('co-target').innerHTML = BRANCH_SVG + ' ' + esc(branch);
  const keep = document.querySelector('#co-choices input[value="keep"]');
  if (keep) keep.checked = true;
  $('co-hint').textContent = dirty === 1
    ? 'You have 1 uncommitted change.'
    : `You have ${dirty} uncommitted changes.`;
  $('checkout-modal').dataset.repo = state.repo;
  $('checkout-modal').dataset.branch = branch;
  $('checkout-modal').classList.remove('hidden');
}

/**
 * Look at an old commit. Local work is parked in an app-owned stash and the branch is
 * remembered; the banner then offers the way back, which restores both.
 */
async function checkoutCommit(c) {
  if (!c || !/^[0-9a-f]{7,64}$/i.test(String(c.sha || '')) || !state.repo) return;
  const repo = state.repo;
  const st = (state.overview && state.overview.status) || { staged: [], unstaged: [], untracked: [] };
  const dirty = st.staged.length + st.unstaged.length + st.untracked.length;
  const ask = t('commitView.ask', { sha: c.short || c.sha.slice(0, 8), subject: c.subject || '' }) +
    (dirty ? '\n\n' + t('commitView.askDirty', { n: dirty }) : '');
  if (!(await confirmDialog(ask)) || repo !== state.repo || repoLoading) return;
  await withBusy(async () => {
    const r = await invoke('git:checkoutCommit', { repo, sha: c.sha });
    if (r && r.ok === false) { showGitFailure(r, null, { repo }); return; }
    toastCompleted(t('commitView.done', { sha: c.short || c.sha.slice(0, 8) }), r);
    if (state.repo !== repo) return;
    await refreshActive({ waitForResult: true });
    await renderSidebarBranches();
  });
}
async function returnFromCommit() {
  if (!state.repo) return;
  await withBusy(async () => {
    const r = await invoke('git:returnFromCommit', { repo: state.repo });
    if (r && r.ok === false) { showGitFailure(r, null, { repo: state.repo }); return; }
    if (r && r.stashConflict) { toast(t('commitView.conflict'), 'warn'); termWrite(r.out || '', 'err'); }
    else toastCompleted(t(r && r.restored ? 'commitView.backRestored' : 'commitView.back', { branch: (r && r.branch) || '' }), r);
    if (r && r.keptAside) toast(t('commitView.keptAside'), 'warn');
    await refreshActive({ waitForResult: true });
    await renderSidebarBranches();
    renderSidebarExtras().catch(() => {});
  });
}
let commitViewActive = false;
/** Cheap unless HEAD is detached or a look is already known to be open. */
async function updateCommitViewBanner(repo) {
  const el = $('commit-view-banner');
  if (!el || repo !== state.repo) return;
  const branch = state.overview && state.overview.branch && state.overview.branch.branch;
  if (!commitViewActive && branch !== '(detached)') { el.classList.add('hidden'); return; }
  const view = await invoke('git:commitView', { repo }).catch(() => null);
  if (repo !== state.repo) return;
  commitViewActive = !!(view && view.active);
  el.classList.toggle('hidden', !commitViewActive);
  if (!commitViewActive) return;
  el.querySelector('.rb-title').textContent = t('commitView.title', { sha: view.target.slice(0, 8) });
  el.querySelector('.rb-urls').textContent = t(view.stash ? 'commitView.detailStash' : 'commitView.detail',
    { branch: view.branch || view.returnTo?.slice(0, 8) || '' });
  const actions = el.querySelector('.rb-actions');
  actions.replaceChildren();
  const back = document.createElement('button');
  back.className = 'accent';
  back.textContent = t('commitView.return', { branch: view.branch || view.returnTo?.slice(0, 8) || '' });
  back.onclick = () => returnFromCommit();
  actions.appendChild(back);
}

let pendingOp = ''; // 'merge', 'rebase', ... while this checkout is stopped in one
function hideOperationBanner() {
  pendingOp = '';
  $('operation-banner').classList.add('hidden');
}
/** A stopped merge or rebase, or work a stopped Pull still owes back. */
async function updateOperationBanner(repo) {
  if (repo !== state.repo) return;
  const op = await invoke('git:pendingOperation', { repo }).catch(() => null);
  if (repo !== state.repo || !op) return;
  pendingOp = op.kind || '';
  const el = $('operation-banner');
  el.classList.toggle('hidden', !pendingOp && !op.parked);
  if (!pendingOp && !op.parked) return;
  const actions = el.querySelector('.rb-actions');
  const button = (label, cls, run) => {
    const b = document.createElement('button');
    b.className = cls;
    b.textContent = label;
    b.onclick = run;
    actions.appendChild(b);
    return b;
  };
  actions.replaceChildren();
  if (!pendingOp) {
    el.querySelector('.rb-title').textContent = t('operation.parkedTitle');
    el.querySelector('.rb-urls').textContent = t('operation.parkedDetail');
    button(t('operation.restore'), 'accent', () => runOperation('git:restoreParked', 'operation.restored'));
    return;
  }
  const name = pendingOp;
  const status = state.overview && state.overview.status;
  const conflicts = ((status && status.conflicted) || []).length;
  el.querySelector('.rb-title').textContent = t('operation.title', { name }) +
    (op.total > 1 ? ' · ' + t('operation.step', { step: op.step, total: op.total }) : '');
  el.querySelector('.rb-urls').textContent =
    (conflicts ? t('operation.conflicts', { n: conflicts }) : t('operation.ready', { name })) +
    (op.parked ? ' ' + t('operation.parkedNote') : '');
  button(t('operation.continue'), 'accent', () => runOperation('git:continueOperation', 'operation.finished', { name })).disabled = !!conflicts;
  button(t('operation.abort', { name }), 'danger', async () => {
    if (!(await confirmDialog(t('operation.abortAsk', { name }), { danger: true, ok: t('operation.abort', { name }) }))) return;
    if (repo === state.repo) await runOperation('git:abortOperation', 'operation.aborted', { name });
  });
}
async function runOperation(channel, doneKey, params) {
  const repo = state.repo;
  if (!repo) return;
  await withBusy(async () => {
    const r = await invoke(channel, { repo });
    if (!r || r.ok === false) showGitFailure(r, null, { repo });
    else if (r.moreConflicts) toast(t('operation.more'), 'warn');
    else if (r.stashConflict) toast(t('operation.restoreConflict'), 'warn');
    else if (r.stashKept) toast(t('operation.stashKept'), 'warn');
    else toastCompleted(t(doneKey, params) + (params && r.restored ? ' · ' + t('operation.restored') : ''), r);
    if (state.repo !== repo) return;
    await refreshActive({ waitForResult: true });
    await renderSidebarBranches();
    renderSidebarExtras().catch(() => {});
  });
}

async function doCheckout(branch, localChanges) {
  await withBusy(async () => {
    const repo = state.repo;
    const r = await invoke('git:checkout', { repo, branch, localChanges });
    if (repo !== state.repo) return;
    if (r?.dropWarning) toast(r.dropWarning, 'warn');
    if (r && r.ok === false) {
      toast(r.stderr || r.error || 'Could not switch branch', 'err');
      return;
    }
    if (r && r.stashConflict) {
      toast('Switched, but your changes conflict - they are safe in the stash', 'warn');
      termWrite(r.out || '', 'err');
    } else {
      toastCompleted('Checked out ' + branch, r);
    }
    await refreshActive({ waitForResult: true });
    await renderSidebarBranches();
  });
}

/** Add a remote. The name and URL are checked before git is asked, so the error is ours. */
function openRemoteDialog() {
  const existing = ((state.branches && state.branches.remote) || []).map((b) => b.name.split('/')[0]);
  $('rm-name').value = existing.includes('origin') ? '' : 'origin';
  $('rm-url').value = '';
  $('rm-hint').textContent = '';
  $('rm-test-result').textContent = '';
  $('remote-modal').classList.remove('hidden');
  focusField($('rm-name'));
}

async function testRemoteUrl() {
  const url = $('rm-url').value.trim();
  const out = $('rm-test-result');
  if (!url) { out.textContent = 'Enter a URL first.'; return; }
  const btn = $('rm-test');
  btn.disabled = true;
  out.textContent = 'Checking…';
  try {
    const r = await invoke('git:testRemote', { repo: state.repo, url });
    out.textContent = r && r.ok
      ? `Reachable - ${r.branches} branch${r.branches === 1 ? '' : 'es'} found.`
      : 'Not reachable: ' + String((r && r.stderr) || 'unknown error').split('\n')[0];
  } finally {
    btn.disabled = false;
  }
}

async function addRemote() {
  const name = $('rm-name').value.trim();
  const url = $('rm-url').value.trim();
  const r = await invoke('git:addRemote', { repo: state.repo, name, url });
  if (r && r.ok === false) {
    $('rm-hint').textContent = String(r.stderr || 'could not add the remote').split('\n')[0];
    return;
  }
  $('remote-modal').classList.add('hidden');
  toastCompleted('Added remote ' + name, r);
  await gitMut('git:fetch', { repo: state.repo });
  await refreshActive();
  await renderSidebarBranches();
}
async function checkoutRemote(remoteRef) {
  const repo = state.repo;
  const local = remoteRef.includes('/') ? remoteRef.slice(remoteRef.indexOf('/') + 1) : remoteRef;
  if (!(await confirmDialog(`Check out remote branch "${remoteRef}"?\n\nThis creates/switches to a local tracking branch "${local}".`))) return;
  await withBusy(async () => {
    if (repo !== state.repo) return;
    const result = await invoke('git:checkoutRemote', { repo, remoteRef });
    if (state.repo !== repo) return;
    if (result?.code === 'TRACKING_MISMATCH') {
      if (await confirmDialog(t('git.trackingMismatch', {local, remoteRef})) && repo === state.repo) openBranchDialog(remoteRef);
      return;
    }
    if (!result?.ok) return showGitFailure(result, null, {repo});
    toastCompleted('Checked out ' + remoteRef, result);
    await refreshActive({ waitForResult: true });
    if (repo === state.repo) await renderSidebarBranches();
  });
}
/**
 * What you can do to a local branch.
 *
 * Delete stays local, always: a branch row in this list IS a local branch, and a menu
 * that sometimes reaches the server would be a menu you have to read twice before
 * clicking. Remote branches have their own list and their own (much shorter) story.
 */
/**
 * Right-click on a remote branch: check it out, or delete it from the server.
 *
 * The second one is not a local action with a remote effect - it is the copy everybody
 * pulls from, so it asks twice and the second question names the branch and the repository
 * it is about to disappear from.
 */
function remoteBranchMenu(fullName, remoteName, url) {
  const short = fullName.slice(fullName.indexOf('/') + 1);
  return [
    { label: t('branch.checkout'), hint: t('remote.checkoutHint', { name: short }),
      action: () => checkoutRemote(fullName) },
    { label: t('branch.copyName'), action: () => copyText(fullName, t('branch.copied')) },
    'sep',
    { label: t('remote.deleteOnServer'), danger: true, hint: url || remoteName,
      action: () => deleteRemoteBranchFlow(fullName, remoteName, short, url) },
  ];
}

/** Two questions, because the branch does not come back and it is not only yours. */
async function deleteRemoteBranchFlow(fullName, remoteName, short, url) {
  if (!(await confirmDialog(t('remote.deleteAsk1', { branch: short, remote: remoteName }), { danger: true }))) return;
  if (!(await confirmDialog(t('remote.deleteAsk2', { branch: short, where: url || remoteName }), { danger: true, ok: t('remote.deleteOnServer') }))) return;
  await withBusy(async () => {
    const r = await invoke('git:deleteRemoteBranch',
      { repo: state.repo, remote: remoteName, branch: short }).catch(() => null);
    if (!r || r.ok === false) { toast((r && r.stderr) || t('remote.deleteFailed'), 'err'); return; }
    logEvent('info', t('remote.deleted', { name: fullName }));
    toastCompleted(t('remote.deleted', { name: fullName }), r);
    await renderSidebarBranches();
  });
}

function localBranchMenu(x) {
  return [
    {
      label: t('branch.checkout'),
      disabled: !!x.current,
      hint: x.current ? t('branch.alreadyOn') : '',
      action: () => checkout(x.name),
    },
    { label: t('branch.new'), hint: t('branch.from', { name: x.name }), action: () => openBranchDialog(x.name) },
    'sep',
    { label: t('branch.rename'), action: () => openRenameBranch(x.name) },
    { label: t('branch.copyName'), action: () => copyText(x.name, t('branch.copied')) },
    'sep',
    {
      label: t('branch.delete'),
      danger: true,
      disabled: !!x.current,
      hint: x.current ? t('branch.switchFirst') : t('branch.localOnly'),
      action: () => deleteLocalBranch(x.name),
    },
  ];
}

/** Clipboard write with the toast, since three menus want exactly this. */
/**
 * The app's own confirmation, in place of window.confirm.
 *
 * A native confirm() is a different program's window: a different font, a different button
 * order, and a title bar reading "gitconnector-desktop" above a question about your own
 * files. It also blocks the renderer outright, so everything behind it - the poll, a diff
 * still painting - stops until it is answered.
 *
 * Returns a promise, so every call site awaits an answer instead of blocking for one. The
 * safe button holds the focus: these are asked before deleting a branch, discarding work or
 * dropping a stash, and Enter should never be the destructive one.
 */
let confirmResolve = null;
function closeConfirm(answer) {
  $('confirm-modal').classList.add('hidden');
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(answer);
}
function confirmDialog(message, opts = {}) {
  return new Promise((resolve) => {
    // A second question while one is open answers the first as declined: whatever asked it
    // is no longer the thing in front of the person.
    if (confirmResolve) closeConfirm(false);
    confirmResolve = resolve;
    $('confirm-title').textContent = opts.title || t('common.confirmTitle');
    $('confirm-text').textContent = String(message == null ? '' : message);
    const yes = $('confirm-yes');
    yes.textContent = opts.ok || t('common.ok');
    yes.classList.toggle('danger', !!opts.danger);
    yes.classList.toggle('accent', !opts.danger);
    $('confirm-no').textContent = opts.cancel || t('common.cancel');
    $('confirm-modal').classList.remove('hidden');
    focusField($('confirm-no'));
  });
}

function copyText(text, okMsg) {
  navigator.clipboard.writeText(text)
    .then(() => toast(okMsg || t('common.copied'), 'ok'))
    .catch(() => toast(t('common.copyFailed'), 'warn'));
}

function openRenameBranch(name) {
  $('rename-from').textContent = name;
  $('rename-modal').dataset.from = name;
  $('rename-name').value = name;
  $('rename-hint').textContent = '';
  $('rename-modal').classList.remove('hidden');
  focusField($('rename-name'));
  // Select the name so typing replaces it, but leave the caret at the end for an edit.
  try { $('rename-name').select(); } catch { /* not fatal */ }
}
function closeRenameBranch() { $('rename-modal').classList.add('hidden'); }

async function renameBranchFromDialog() {
  const from = $('rename-modal').dataset.from;
  const to = $('rename-name').value.trim();
  if (to === from) { closeRenameBranch(); return; }
  // Same rules as creating one - plus "it already exists", which branchNameProblem
  // reports by looking at the list we already have.
  const problem = branchNameProblem(to);
  if (problem) { $('rename-hint').textContent = problem; return; }
  closeRenameBranch();
  await withBusy(async () => {
    const r = await invoke('git:renameBranch', { repo: state.repo, from, to });
    if (r && r.ok === false) { toast(r.stderr || t('branch.renameFailed'), 'err'); return; }
    toastCompleted(t('branch.renamed', { from, to }), r);
    // The rename may have moved HEAD, so the status bar is stale too, not just the list.
    await refreshActive({ claim: false });
    await renderSidebarBranches();
  });
}

async function deleteLocalBranch(name) {
  if (!(await confirmDialog(`Delete LOCAL branch "${name}"?\n\nThis does not touch the remote.`,
    { danger: true }))) return;
  await withBusy(async () => {
    let r = await invoke('git:deleteBranch', { repo: state.repo, name });
    if (r && r.ok === false) {
      if (/not fully merged|use the force|'-D'/i.test(r.stderr || '')) {
        if (!(await confirmDialog(`"${name}" is not fully merged.\n\nForce-delete anyway? Unmerged commits on it will be lost.`,
          { danger: true }))) return;
        r = await invoke('git:deleteBranch', { repo: state.repo, name, force: true });
      }
      if (r && r.ok === false) { toast(r.stderr || 'delete failed', 'err'); return; }
    }
    toastCompleted('Deleted branch ' + name, r);
    await renderSidebarBranches();
  });
}
/**
 * What's new: the last few versions and what changed in each.
 *
 * The changelog is shipped as data (build/stage.js bakes it in), so this never touches
 * the network and works on a machine that has never reached the server. Items marked as
 * highlights - the speed and optimisation work - are lifted into a band of their own at
 * the top of their version, because those are the ones worth restarting for; the rest
 * follow underneath in the order they were written.
 */
async function openWhatsNew() {
  const body = $('whatsnew-body');
  const note = $('whatsnew-note');
  $('whatsnew-modal').classList.remove('hidden');
  body.textContent = t('wn.loading');
  note.textContent = '';
  const res = await invoke('app:whatsNew').catch(() => null);
  const versions = (res && res.versions) || [];
  if (!versions.length) {
    body.textContent = t('wn.none');
    return;
  }
  const current = (res && res.current) || '';
  const item = (i) =>
    '<div class="wn-item' + (i.highlight ? ' big' : '') + '">' +
      '<span class="wn-mark">' + (i.highlight ? '⚡' : '•') + '</span>' +
      '<div class="wn-text">' +
        (i.title ? '<div class="wn-title">' + esc(i.title) + '</div>' : '') +
        (i.body ? '<div class="wn-body">' + esc(i.body) + '</div>' : '') +
      '</div>' +
    '</div>';
  const ru = window.i18n.getLanguage() === 'ru';
  body.innerHTML = versions.map((v) => {
    // A version written before the Russian interface has no Russian entry; showing the
    // English one beats showing nothing, and matches how the rest of the app falls back.
    const list = ru && v.itemsRu && v.itemsRu.length ? v.itemsRu : v.items;
    const big = list.filter((i) => i.highlight);
    const rest = list.filter((i) => !i.highlight);
    // A prerelease tag is what makes a build a beta - the same test the release pipeline
    // uses to pick its channel. Marked wherever the version is named, or an untested build
    // reads exactly like a stable one in the changelog.
    const beta = /-/.test(String(v.version || ''));
    // A big release is marked out, and what makes one big is what is IN it - not its number.
    //
    // The number was tried twice and is wrong both ways round. "Ends in .0" fails the moment a
    // release is withdrawn: 0.27.0 was pulled within the hour and 0.27.1 carried the whole
    // feature unmarked. "First of its line" then marked every x.y.0 whatever it contained, so
    // a one-line change wore the same gold frame as a rewrite, and the frame stopped meaning
    // anything - which is precisely the complaint that produced this rule.
    //
    // So: five or more separate changes is a big release by weight, and a release may also say
    // so for itself with a `<!-- major -->` line in its notes, for the ones that matter because
    // of what changed rather than how much. A single fix can be the reason to restart today.
    const items = (ru && v.itemsRu && v.itemsRu.length ? v.itemsRu : v.items) || [];
    const major = !beta && (v.major === true || items.length >= 5);
    return '<div class="wn-ver' + (major ? ' major' : '') + '">' +
      '<div class="wn-head"><span class="wn-num' + (beta ? ' beta' : '') + '">' + esc(v.version) + '</span>' +
        (major ? '<span class="wn-major">' + esc(t('wn.major')) + '</span>' : '') +
        (beta ? '<span class="wn-beta">beta</span>' : '') +
        (v.version === current ? '<span class="wn-now">' + esc(t('wn.installed')) + '</span>' : '') + '</div>' +
      (big.length
        ? '<div class="wn-big-band"><div class="wn-band-title">' + esc(t('wn.speedBand')) + '</div>' +
            big.map(item).join('') + '</div>'
        : '') +
      rest.map(item).join('') +
    '</div>';
  }).join('');
  note.innerHTML = current
    ? esc(t('wn.installedVersion', { v: current })) +
      (/-/.test(String(current)) ? ' <span class="wn-beta">beta</span>' : '')
    : '';
}
function closeWhatsNew() { $('whatsnew-modal').classList.add('hidden'); }

/**
 * New-branch dialog.
 *
 * This used to call window.prompt(), which Electron does not implement at all - the
 * button silently did nothing. Nothing in the console, no error, just no dialog.
 */
/**
 * @param {string} [from]  branch to start the new one from. Defaults to where you are,
 *   which is what the "+ New" button means; the branch context menu passes the branch it
 *   was opened on, so "New branch" on dev starts from dev without switching to it first.
 */
/**
 * Which repository a starting point belongs to, as {remote, url}, or null.
 *
 * A local branch answers with the remote it tracks - that is the repository the new branch
 * will end up pushed to - and falls back to the coordination remote when it tracks nothing
 * yet. A remote branch names its remote outright. Checked in that order because a local
 * branch may perfectly well be called feature/x, and splitting on the first slash would
 * otherwise read "feature" as a remote.
 */
function startPointRepo(ref) {
  const b = state.branches || {};
  const urls = b.remoteUrls || {};
  const named = (remote) => (remote && urls[remote] ? { remote, url: urls[remote] } : null);
  const local = (b.local || []).find((x) => x.name === ref);
  if (local || ref === 'HEAD' || !ref.includes('/')) {
    const up = local && local.upstream;
    const tracked = up && up.includes('/') ? up.slice(0, up.indexOf('/')) : '';
    return named(tracked) ||
      named((state.overview && state.overview.coordination && state.overview.coordination.remote) || 'origin');
  }
  return named(ref.slice(0, ref.indexOf('/')));
}

function openBranchDialog(from) {
  if (!state.repo) return;
  // Only a string is a branch. Wiring this straight onto a button hands it the click
  // event instead, and "Starting from" then read "[object PointerEvent]" - which git was
  // duly asked to branch from. Guarded here rather than only at the call site, because
  // the next onclick assignment would make the same mistake in the same silent way.
  const base = typeof from === 'string' ? from : '';
  const cur = base || (state.overview && state.overview.branch && state.overview.branch.branch) || 'HEAD';
  $('branch-modal').dataset.from = base;
  $('branch-from').textContent = cur;
  // Which repository that starting point is from, spelled out: "dev" alone does not say
  // whether the branch about to be made belongs to the work repo or somebody's fork.
  const src = startPointRepo(cur);
  $('branch-from-repo').textContent = src ? t('tip.remoteRepoUrl', { remote: src.remote, url: src.url }) : '';
  $('branch-name').value = '';
  $('branch-checkout').checked = true;
  $('branch-hint').textContent = '';
  $('branch-modal').classList.remove('hidden');
  focusField($('branch-name'));
}
function closeBranchDialog() { $('branch-modal').classList.add('hidden'); }

/** git refuses a lot of names; say so before the command fails. */
function branchNameProblem(name) {
  if (!name) return 'Enter a name.';
  if (/\s/.test(name)) return 'Spaces are not allowed in a branch name.';
  if (/^[-.]|[.]$|\.\.|@\{|[~^:?*\[\\]|\/\/|\/$/.test(name)) return 'That name contains characters git does not allow.';
  const existing = (state.branches && state.branches.local) || [];
  if (existing.some((b) => b.name === name)) return 'A branch with this name already exists.';
  return null;
}

async function createBranchFromDialog() {
  const name = $('branch-name').value.trim();
  const problem = branchNameProblem(name);
  if (problem) {
    $('branch-hint').textContent = problem;
    return;
  }
  const checkout = $('branch-checkout').checked;
  // Empty means "from wherever HEAD is", which is what git does with no start point.
  const from = $('branch-modal').dataset.from || '';
  closeBranchDialog();
  await withBusy(async () => {
    const ok = await gitMut('git:createBranch', { repo: state.repo, name, checkout, from },
      t('branch.created', { name }));
    if (ok) {
      await refreshActive();
      await renderSidebarBranches();
    }
  });
}

// ---- Git console ---------------------------------------------------------
/**
 * A console for git, not a shell.
 *
 * Deliberate limits: it runs `git` only, and it runs it non-interactively. A real
 * terminal needs a pseudo-terminal (a native module that has to be rebuilt for every
 * Electron version), and anything interactive - a credential prompt, an editor for a
 * commit message, a pager - would hang forever behind a UI that cannot answer it.
 * So: type the arguments, get the output.
 */
const term = { history: [], pos: -1 };

/**
 * How many lines the console keeps. Beyond this the oldest are dropped.
 *
 * Nothing trimmed this before, and the stall watcher feeds it automatically - one line per
 * long task. Each append then sets scrollTop = scrollHeight, forcing a reflow over
 * everything ever printed: measured at 3.6 ms with 1000 lines and 177 ms with 50 000. A
 * stall detector loud enough to cause the stalls it reports.
 */
const TERM_MAX_LINES = 2000;

function termWrite(text, cls) {
  const out = $('term-out');
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text.endsWith('\n') ? text : text + '\n';
  out.appendChild(span);
  while (out.childElementCount > TERM_MAX_LINES) out.removeChild(out.firstChild);
  out.scrollTop = out.scrollHeight;
  return span;
}

/** Split a command line into argv, respecting quotes: git commit -m "two words". */
function splitArgs(line) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

// Commands that would sit waiting for input nobody can provide.
const TERM_BLOCKED = /^(rebase|add|commit|citool|gui|mergetool|difftool|config)$/;

async function runTermCommand(raw) {
  const line = raw.trim();
  if (!line) return;
  term.history.push(line);
  term.pos = term.history.length;
  termWrite('git ' + line, 'cmd');

  if (line === 'clear' || line === 'cls') { $('term-out').innerHTML = ''; return; }
  let argv = splitArgs(line);
  if (argv[0] === 'git') argv = argv.slice(1); // typing "git status" is a reflex

  // -i / --interactive would block on input this console cannot deliver.
  if (argv.some((a) => a === '-i' || a === '--interactive' || a === '-p' || a === '--patch')) {
    termWrite('Interactive mode is not supported here - this console cannot answer prompts.', 'err');
    return;
  }
  if (TERM_BLOCKED.test(argv[0]) && argv.includes('--edit')) {
    termWrite('That command wants to open an editor, which this console cannot show.', 'err');
    return;
  }

  setBusy(true);
  try {
    const r = await invoke('git:run', { repo: state.repo, argv });
    if (r.stdout) termWrite(r.stdout, '');
    if (r.stderr) termWrite(r.stderr, r.ok ? 'ok' : 'err');
    if (!r.ok && !r.stderr && !r.timedOut) termWrite(`(exit code ${r.code})`, 'err');
    // Anything could have changed the working tree or the refs.
    await refreshActive();
    await renderSidebarBranches();
  } catch (e) {
    termWrite(String((e && e.message) || e), 'err');
  } finally {
    setBusy(false);
  }
}

function wireTerminal() {
  wireChangeFilters();
  const input = $('term-cmd');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const v = input.value;
      input.value = '';
      runTermCommand(v);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (term.pos > 0) input.value = term.history[--term.pos] || '';
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (term.pos < term.history.length - 1) input.value = term.history[++term.pos] || '';
      else { term.pos = term.history.length; input.value = ''; }
    }
  });
  $('term-clear').onclick = () => { $('term-out').innerHTML = ''; };
  $('term-copy').onclick = () => {
    const text = logTabOpen ? eventLog.map(x => `${new Date(x.at).toISOString()}\t${x.level}\t${x.message}${x.count > 1 ? ' ×' + x.count : ''}`).join('\n\n') : $('term-out').textContent;
    const limit = 2 * 1024 * 1024;
    const bounded = text.length > limit ? t('diagnostics.trimmed') + '\n' + text.slice(-limit) : text;
    copyText(`GitConnector ${$('brand-version').textContent}\n${new Date().toISOString()}\n${state.repo || ''}\n\n${bounded}`, t('log.copied'));
  };
  $('term-hide').onclick = () => toggleTerminal(false);
  $('term-tab-console').onclick = () => showLogTab(false);
  $('term-tab-log').onclick = () => showLogTab(true);
  // Right-click a logged line to take it with you. Selecting the text works too, but the
  // thing people actually want is the one message - and dragging across a wrapped line to
  // get it is fiddly enough that it is worth one click instead. Delegated, because the rows
  // are rebuilt from scratch on every render.
  $('log-out').addEventListener('contextmenu', (e) => {
    const row = e.target.closest && e.target.closest('.log-row');
    e.preventDefault();
    e.stopPropagation();
    const items = [];
    if (row) {
      const msg = (row.querySelector('.log-msg') || {}).textContent || '';
      items.push({ label: t('log.copyOne'), action: () => copyText(msg.trim(), t('log.copied')) });
    }
    items.push({
      label: t('log.copyAll'),
      action: () => copyText(eventLog.map((x) =>
        `${shortWhenAgo(x.at)}\t${x.message}${x.count > 1 ? ' ×' + x.count : ''}`).join('\n'), t('log.copied')),
    });
    openContextMenu(e.clientX, e.clientY, items);
  });
  refreshLogCount();
  $('reconnect-close').onclick = () => $('reconnect-modal').classList.add('hidden');
  $('reconnect-cancel').onclick = () => $('reconnect-modal').classList.add('hidden');
  $('btn-term').onclick = () => toggleTerminal();
  // Ctrl+` is the standard "toggle terminal" shortcut in editors.
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && (e.key === '`' || e.code === 'Backquote')) {
      e.preventDefault();
      toggleTerminal();
    }
  });
}

// ---- Resizable panes -----------------------------------------------------
/**
 * Drag handles between the sidebar, the file lists, the diff and the commit box.
 * Sizes are remembered between sessions - a layout you have to redo on every launch is
 * barely better than a fixed one.
 */
function wireSplitters() {
  const layout = { sidebar: 224, leftPane: 0, commitBox: 0, histDetail: 0, detailList: 0, ...(appCfg.layout || {}) };
  layout.stageFraction = Number.isFinite(layout.stageFraction) ? Math.max(.1, Math.min(.9, layout.stageFraction)) : .5;
  layout.commitDock = layout.commitDock === 'right' ? 'right' : 'left';
  delete layout.commitOrder; // Field swapping was not the intended movable composer.
  const stageRoom = () => Math.max(0, document.querySelector('.stage-panes').clientHeight - $('split-stage').offsetHeight);
  const paintStageSize = () => {
    const room = stageRoom();
    if (!room) return;
    const minimum = Math.min(.4, Math.max(72, $('grp-unstaged').querySelector('.group-head').offsetHeight + 26) / room);
    const fraction = Math.max(minimum, Math.min(1 - minimum, layout.stageFraction));
    $('grp-unstaged').style.flex = fraction + ' 1 0px';
    $('grp-staged').style.flex = (1 - fraction) + ' 1 0px';
    $('split-stage').setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
  };
  const boundsOf = {}; // filled in below; used by both fit() and the drag handlers

  const apply = () => {
    paintStageSize();
    if (layout.sidebar) {
      layout.sidebar = fit(layout.sidebar, 'sidebar');
      $('sidebar').style.width = layout.sidebar + 'px';
    }
    const left = document.querySelector('.pane-left');
    if (left && layout.leftPane) {
      layout.leftPane = fit(layout.leftPane, 'leftPane');
      left.style.width = layout.leftPane + 'px';
      left.style.flex = '0 0 auto'; // width only wins once flex stops sizing it
    }
    const det = $('history-detail');
    if (det && layout.histDetail) {
      layout.histDetail = fit(layout.histDetail, 'histDetail');
      det.style.height = layout.histDetail + 'px';
      det.style.flex = '0 0 auto';
    }
    // Both detail panes share one width: they are the same list, asked twice.
    if (layout.detailList) {
      layout.detailList = fit(layout.detailList, 'detailList');
      for (const el of [$('commit-files'), document.querySelector('.ftree-side')]) {
        if (el) { el.style.width = layout.detailList + 'px'; el.style.flex = '0 0 auto'; }
      }
    }
    const box = document.querySelector('.commit-box');
    if (box && layout.commitBox) {
      layout.commitBox = fit(layout.commitBox, 'commitBox');
      box.style.height = layout.commitBox + 'px';
      box.style.flex = '0 0 auto';
    }
  };
  // A size saved on a bigger window (or by an older build with looser limits) must not
  // survive as an unusable layout - pull it back into range instead.
  const fit = (px, which) => {
    const b = boundsOf[which] && boundsOf[which]();
    if (!b || !(b[1] > b[0])) return px; // not laid out yet: leave it alone
    return Math.max(b[0], Math.min(b[1], px));
  };

  let saveTimer = null;
  const save = () => {
    clearTimeout(saveTimer);
    // Debounced: dragging fires continuously and each save is a disk write.
    saveTimer = setTimeout(() => {
      appCfg.layout = layout;
      invoke('app:setSettings', { layout }).catch(() => {});
    }, 400);
  };

  /**
   * @param {string} id      splitter element
   * @param {() => HTMLElement} target  element being resized
   * @param {'x'|'y'} axis
   * @param {(px:number)=>void} commit  store the new size
   * @param {() => [number, number]} bounds  min/max in px, evaluated at drag start so
   *                                         they follow the current window size
   */
  const drag = (id, target, axis, commit, boundsFor) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      closeSuggestions();
      e.preventDefault();
      const node = target();
      if (!node) return;
      const startPos = axis === 'x' ? e.clientX : e.clientY;
      const rect = node.getBoundingClientRect();
      const startSize = axis === 'x' ? rect.width : rect.height;
      // The commit box grows when dragged UP, so its delta is inverted.
      // These two grow when dragged UP, so their delta is inverted.
      const invert = id === 'split-commit' || id === 'split-term' || id === 'split-history';
      const bounds = boundsFor();
      el.classList.add('dragging');
      document.body.classList.add('resizing');
      if (axis === 'y') document.body.classList.add('row');

      const onMove = (ev) => {
        const now = axis === 'x' ? ev.clientX : ev.clientY;
        const delta = (now - startPos) * (invert ? -1 : 1);
        const size = Math.max(bounds[0], Math.min(bounds[1], startSize + delta));
        commit(size);
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onUp);
        window.removeEventListener('pagehide', onUp);
        el.classList.remove('dragging');
        document.body.classList.remove('resizing', 'row');
        save();
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onUp, { once: true });
      window.addEventListener('pagehide', onUp, { once: true });
    });
    // Double-click resets this splitter to its default.
    el.addEventListener('dblclick', () => {
      if (id === 'split-sidebar') layout.sidebar = 224;
      if (id === 'split-diff') layout.leftPane = 0;
      if (id === 'split-commit') layout.commitBox = 0;
      if (id === 'split-stage') layout.stageFraction = .5;
      if (id === 'split-history') layout.histDetail = 0;
      if (id === 'split-detail' || id === 'split-tree') {
        layout.detailList = 0;
        for (const el of [$('commit-files'), document.querySelector('.ftree-side')]) {
          if (el) { el.style.width = ''; el.style.flex = ''; }
        }
      }
      const node = target();
      if (node) { node.style.width = ''; node.style.height = ''; node.style.flex = ''; }
      apply();
      save();
    });
  };

  // Limits follow two rules, and the second is the one that was missing: a pane may
  // grow to at most 3x its normal size, AND it may never squeeze its neighbour below a
  // usable minimum. Fixed pixel maxima looked fine on one window size and let the diff
  // collapse to nothing on another.
  const DEFAULTS = { sidebar: 224, leftPaneFraction: 0.4, commitBox: 156 };
  const clamp = (min, natural, roomFor) => [
    Math.max(min, Math.round(natural * 0.45)),
    Math.max(min + 40, Math.min(Math.round(natural * 3), Math.round(roomFor))),
  ];
  boundsOf.sidebar = () => clamp(150, DEFAULTS.sidebar, window.innerWidth - 620);
  boundsOf.leftPane = () => {
    const split = document.querySelector('.split');
    const w = split ? split.getBoundingClientRect().width : 0;
    if (!w) return null;
    return clamp(260, w * DEFAULTS.leftPaneFraction, w - 340);
  };
  boundsOf.histDetail = () => {
    const view = $('view-history');
    const hh = view ? view.getBoundingClientRect().height : 0;
    if (!hh) return null;
    // Leave at least 8 commit rows visible above it - a commit list you cannot scan is
    // not worth the detail panel it bought.
    return clamp(190, hh * 0.42, hh - 250);
  };
  boundsOf.detailList = () => {
    const pane = document.querySelector('.ctab-body');
    const w = pane ? pane.getBoundingClientRect().width : 0;
    if (!w) return null;
    return clamp(200, w * 0.4, w - 260);
  };
  boundsOf.commitBox = () => {
    const box = $('commit-box'), pane = box.parentElement;
    const h = pane ? pane.getBoundingClientRect().height : 0;
    if (!h) return null;
    const minimum = parseFloat(getComputedStyle(box).minHeight) || 148;
    return clamp(minimum, DEFAULTS.commitBox, h - (layout.commitDock === 'right' ? 120 : 240));
  };

  drag('split-sidebar', () => $('sidebar'), 'x', (px) => {
    layout.sidebar = px;
    $('sidebar').style.width = px + 'px';
  }, () => boundsOf.sidebar());

  drag('split-diff', () => document.querySelector('.pane-left'), 'x', (px) => {
    layout.leftPane = px;
    const el = document.querySelector('.pane-left');
    el.style.width = px + 'px';
    el.style.flex = '0 0 auto';
    // Always leave the diff at least 340px - it is the reason this screen exists.
  }, () => boundsOf.leftPane() || [260, 900]);

  drag('split-commit', () => document.querySelector('.commit-box'), 'y', (px) => {
    layout.commitBox = px;
    const el = document.querySelector('.commit-box');
    el.style.height = px + 'px';
    el.style.flex = '0 0 auto';
    // ...and always leave room for both file lists above it.
  }, () => boundsOf.commitBox() || [148, 390]);

  drag('split-stage', () => $('grp-unstaged'), 'y', (px) => {
    const room = stageRoom();
    if (room) layout.stageFraction = px / room;
    paintStageSize();
  }, () => { const room = stageRoom(), min = Math.min(room * .4, 84); return [min, room - min]; });
  $('split-stage').onkeydown = event => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    layout.stageFraction = event.key === 'Home' ? .1 : event.key === 'End' ? .9
      : Math.max(.1, Math.min(.9, layout.stageFraction + (event.key === 'ArrowDown' ? .05 : -.05)));
    paintStageSize(); save();
  };
  const stageObserver = new ResizeObserver(paintStageSize);
  stageObserver.observe(document.querySelector('.stage-panes'));
  window.addEventListener('pagehide', () => stageObserver.disconnect(), { once: true });
  wireCommitDock(layout, save, apply);

  drag('split-history', () => $('history-detail'), 'y', (px) => {
    layout.histDetail = px;
    const el = $('history-detail');
    el.style.height = px + 'px';
    el.style.flex = '0 0 auto';
  }, () => boundsOf.histDetail() || [190, 600]);

  // Two splitters, one stored width: whichever tab you are on, dragging the boundary
  // means the same thing.
  const setDetailList = (px) => {
    layout.detailList = px;
    for (const el of [$('commit-files'), document.querySelector('.ftree-side')]) {
      if (el) { el.style.width = px + 'px'; el.style.flex = '0 0 auto'; }
    }
  };
  drag('split-detail', () => $('commit-files'), 'x', setDetailList, () => boundsOf.detailList() || [200, 700]);
  drag('split-tree', () => document.querySelector('.ftree-side'), 'x', setDetailList, () => boundsOf.detailList() || [200, 700]);

  drag('split-term', () => $('term-panel'), 'y', (px) => {
    layout.term = px;
    $('term-panel').style.height = px + 'px';
  }, () => [120, Math.max(200, Math.round(window.innerHeight * 0.7))]);
  if (layout.term) $('term-panel').style.height = layout.term + 'px';

  // Restore the saved sizes. This was only ever bound to resize and double-click, so
  // every stored layout sat unused until the window happened to be resized - the
  // "sizes are remembered" promise from 0.3.6 has never actually held at launch.
  apply();

  // Shrinking the window can put a saved size out of range; pull it back.
  // Zoom animation also emits viewport resize events. Do not repeatedly clamp and
  // persist splitters while a scale preview is moving through intermediate sizes.
  window.addEventListener('resize', () => {
    closeSuggestions();
    apply();
    save();
  });
}

function wireCommitDock(layout, save, fitLayout) {
  const box = $('commit-box'), grip = $('commit-dock-grip'), toggle = $('commit-dock-toggle');
  const panes = { left: document.querySelector('#view-changes .pane-left'), right: document.querySelector('#view-changes .pane-right') };
  // The composer clips overflowing inputs so Commit stays reachable. Its suggestions
  // belong to a viewport layer instead, including when the composer changes panes.
  document.body.appendChild($('subject-sugg'));
  const rememberFocus = () => {
    const focus = document.activeElement;
    return { focus, selection: typeof focus?.selectionStart === 'number' ? [focus.selectionStart, focus.selectionEnd, focus.selectionDirection] : null };
  };
  const restoreFocus = current => {
    if (!current?.focus?.isConnected) return;
    current.focus.focus({ preventScroll: true });
    if (current.selection && typeof current.focus.setSelectionRange === 'function') current.focus.setSelectionRange(...current.selection);
  };
  const dock = (side, persist = true, focus = rememberFocus()) => {
    closeSuggestions();
    layout.commitDock = side === 'right' ? 'right' : 'left';
    const pane = panes[layout.commitDock];
    // Move the existing inputs and splitter. Drafts, undo, listeners and Commit stay
    // together; no cloned form or duplicated action is ever created.
    if (box.parentElement !== pane) pane.append($('split-commit'), box);
    toggle.dataset.dock = layout.commitDock;
    const key = layout.commitDock === 'left' ? 'layout.commitRight' : 'layout.commitLeft';
    toggle.dataset.i18nTitle = toggle.dataset.i18nAriaLabel = key;
    toggle.title = t(key); toggle.setAttribute('aria-label', t(key));
    fitLayout(); restoreFocus(focus);
    if (persist) save();
  };
  dock(layout.commitDock, false);
  let gesture = null;
  const targetAt = event => gesture?.zones.find(zone => event.clientX >= zone.rect.left && event.clientX <= zone.rect.right &&
    event.clientY >= zone.rect.top && event.clientY <= zone.rect.bottom)?.side;
  const finish = (event, cancelled = false) => {
    if (!gesture || (event.pointerId !== undefined && gesture.pointerId !== event.pointerId)) return;
    const side = !cancelled && gesture.moved ? targetAt(event) : null;
    const current = gesture; gesture = null;
    current.zones.forEach(zone => zone.node.remove());
    box.classList.remove('moving'); document.body.classList.remove('resizing', 'commit-dragging');
    window.removeEventListener('blur', cancel); window.removeEventListener('pagehide', cancel);
    try { grip.releasePointerCapture(current.pointerId); } catch { /* already released */ }
    if (side && side !== layout.commitDock) dock(side, true, current);
    else restoreFocus(current);
  };
  const cancel = event => finish(event, true);
  grip.onpointerdown = event => {
    if (event.button !== 0 || gesture) return;
    closeSuggestions(); event.preventDefault();
    const zones = Object.entries(panes).map(([side, pane]) => {
      const paneRect = pane.getBoundingClientRect(), height = Math.min(paneRect.height * .5, Math.max(148, box.offsetHeight));
      const rect = { left: paneRect.left, right: paneRect.right, top: paneRect.bottom - height, bottom: paneRect.bottom };
      const node = document.createElement('div'); node.className = 'commit-drop-zone hidden';
      node.textContent = t(side === 'left' ? 'layout.commitLeft' : 'layout.commitRight');
      Object.assign(node.style, { left: rect.left + 3 + 'px', top: rect.top + 3 + 'px', width: Math.max(0, paneRect.width - 6) + 'px', height: Math.max(0, height - 6) + 'px' });
      document.body.appendChild(node); return { side, rect, node };
    });
    gesture = { ...rememberFocus(), pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false, zones };
    try { grip.setPointerCapture(event.pointerId); } catch { cancel(event); return; }
    window.addEventListener('blur', cancel, { once: true }); window.addEventListener('pagehide', cancel, { once: true });
  };
  grip.onpointermove = event => {
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gesture.moved ||= Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 4;
    if (!gesture.moved) return;
    box.classList.add('moving'); document.body.classList.add('resizing', 'commit-dragging');
    const side = targetAt(event);
    gesture.zones.forEach(zone => { zone.node.classList.remove('hidden'); zone.node.classList.toggle('active', zone.side === side); });
  };
  grip.onpointerup = event => finish(event);
  grip.onpointercancel = cancel; grip.onlostpointercapture = cancel;
  grip.onkeydown = event => {
    if (event.key === 'Escape') { cancel(event); return; }
    if (!['ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault(); cancel(event);
    dock(event.key === 'ArrowLeft' ? 'left' : event.key === 'ArrowRight' ? 'right' : layout.commitDock === 'left' ? 'right' : 'left');
  };
  toggle.onclick = () => dock(layout.commitDock === 'left' ? 'right' : 'left');
  // Cached drop rectangles must not survive a window layout change.
  window.addEventListener('resize', cancel);
}

// ---- Commit detail tabs, tree controls, and commit-list keyboard ----------
function wireCommitTabs() {
  for (const b of document.querySelectorAll('#commit-tabs .ctab')) {
    b.onclick = () => setCommitTab(b.dataset.ctab);
  }
  let filterTimer = null;
  $('ftree-filter').oninput = () => {
    // Debounced: every keystroke otherwise rebuilds a list of thousands of paths.
    clearTimeout(filterTimer);
    filterTimer = setTimeout(renderCommitTree, 120);
  };
  $('ftree-changed-only').onchange = renderCommitTree;

  // Redraw the visible slice as the list scrolls. rAF-throttled: a scroll can fire many
  // times per frame and there is no point rebuilding rows more than once per paint.
  let scrollPending = false;
  $('history-top').addEventListener('scroll', () => {
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(() => { scrollPending = false; renderCommitRows(); });
  });

  // Up/Down through history. Once a row is auto-selected the list LOOKS focused, and
  // reaching for the arrow keys is the first thing anyone tries.
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'history') return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    // A dialog is modal: the list behind it must not move, and must certainly not
    // spawn git processes, while the user is typing into a form on top of it.
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
    if (!$('setup-gate').classList.contains('hidden')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (!state.commits || !state.commits.length) return;
    const i = state.commits.findIndex((c) => c.sha === state.selectedCommit);
    const next = e.key === 'ArrowDown' ? Math.min(state.commits.length - 1, i + 1) : Math.max(0, i - 1);
    if (next === i || next < 0) return;
    e.preventDefault();
    selectCommit(state.commits[next], { scroll: true }).catch(() => {});
  });

  // Ctrl/Cmd+F opens the history search. Only there - it is a search OF the commit list, not
  // a global command - and Escape closes it from anywhere inside the view.
  document.addEventListener('keydown', (e) => {
    // e.code, not e.key: e.key is what the key TYPES, and on a Russian layout the F key
    // types "а". Checking for "f" meant the shortcut simply did nothing for anyone not on
    // a Latin layout - which is most of the people this is written for. e.code names the
    // physical key and does not move with the layout; e.key stays as a fallback for the
    // rare input stack that reports no code.
    const isF = e.code === 'KeyF' || (!e.code && (e.key === 'f' || e.key === 'F'));
    if ((e.ctrlKey || e.metaKey) && isF && !e.shiftKey && !e.altKey) {
      if (state.view !== 'history') return;
      if (!$('setup-gate').classList.contains('hidden')) return;
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
      const tag = (e.target && e.target.tagName || '').toLowerCase();
      const editing = tag === 'input' || tag === 'textarea' ||
        (e.target && e.target.isContentEditable);
      if (editing && e.target !== $('csearch-input')) return;
      e.preventDefault();
      openCommitSearch();
      return;
    }
    if (e.key === 'Escape' && commitSearch.open) { e.preventDefault(); closeCommitSearch(); }
  });

  // The search bar's own keys: type to search, Enter/Shift+Enter to step, Esc to close.
  let searchDebounce = null;
  $('csearch-input').addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(applyCommitSearch, 110);
  });
  $('csearch-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); stepCommitSearch(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); closeCommitSearch(); }
  });
  $('csearch-next').onclick = () => stepCommitSearch(1);
  $('csearch-prev').onclick = () => stepCommitSearch(-1);
  $('csearch-close').onclick = () => closeCommitSearch();
  $('csearch-fuzzy').addEventListener('change', (e) => {
    commitSearch.fuzzy = e.target.checked;
    applyCommitSearch();
  });
}

/**
 * Window dragging.
 *
 * The header is the title bar now, so it has to be a drag region - but a drag region
 * swallows mouse input, so everything interactive inside it needs an explicit opt-out,
 * and any full-screen overlay covering the header would otherwise leave the window with
 * NO draggable strip at all. That was the sharp edge: on a fresh install the setup gate
 * covers everything, and the window would simply refuse to move.
 */
let titlebarWired = false;
let captionState = { maximized: false, fullscreen: false };
function paintCaptionLabels() {
  const host = $('window-controls');
  if (!host) return;
  host.setAttribute('aria-label', t('window.controls'));
  for (const [id, key] of [['window-minimize', 'window.minimize'],
    ['window-maximize', captionState.maximized || captionState.fullscreen ? 'window.restore' : 'window.maximize'],
    ['window-close', 'ui.close']]) {
    const button = $(id);
    button.setAttribute('aria-label', t(key));
    button.setAttribute('data-tip', t(key));
  }
}
function paintCaptionState(data) {
  if (!data || data.customControls !== true) return;
  captionState = data;
  $('window-controls').classList.toggle('maximized', !!(data.maximized || data.fullscreen));
  for (const [id, capability] of [['window-minimize', 'minimizable'], ['window-maximize', 'maximizable'], ['window-close', 'closable']]) {
    $(id).disabled = data.available === false || data[capability] === false;
  }
  paintCaptionLabels();
}
function wireTitlebar() {
  // Only where the header actually is the title bar. On macOS the window keeps its
  // normal frame, so a drag strip there would swallow clicks and buy nothing.
  if (!window.api.customWindowControls || titlebarWired) return;
  titlebarWired = true;
  document.documentElement.classList.add('custom-window-controls');
  $('window-controls').classList.remove('hidden');
  paintCaptionLabels();
  for (const action of ['minimize', 'maximize', 'close']) {
    $('window-' + action).onclick = () => {
      // Only native state events paint Maximize/Restore. A delayed command reply
      // must not overwrite a newer OS resize, double-click or restore event.
      window.api.invoke('app:windowAction', { action }).catch(() => {});
    };
  }
  let stateEvents = 0;
  const remove = window.api.on('app:windowState', data => { stateEvents++; paintCaptionState(data); });
  window.addEventListener('pagehide', remove, { once: true });
  window.api.invoke('app:windowState').then(result => {
    if (result?.ok && stateEvents === 0) paintCaptionState(result.data);
  }).catch(() => {});
  // Give every full-viewport overlay its own drag strip along the top.
  const overlays = [...document.querySelectorAll('.modal-backdrop'), $('setup-gate')].filter(Boolean);
  for (const o of overlays) {
    const strip = document.createElement('div');
    strip.className = 'drag-strip';
    o.insertBefore(strip, o.firstChild);
  }
}

// ---- Tooltips ------------------------------------------------------------
/**
 * Custom tooltips, replacing the browser's own.
 *
 * The native ones appear after roughly a second, in the OS style, wherever Windows
 * decides - which in a dark app looks like something from another program. These show
 * in ~250ms, follow the app's theme, wrap long text, and stay inside the window.
 *
 * `title` is moved to `data-tip` on first hover, so markup keeps using plain title
 * attributes and dynamically created elements work with no extra wiring.
 */
const TIP_DELAY_MS = 250;
let tipEl = null;
let tipTimer = null;

function tipNode() {
  if (!tipEl) {
    tipEl = document.createElement('div');
    tipEl.className = 'tip hidden';
    document.body.appendChild(tipEl);
  }
  return tipEl;
}
function hideTip() {
  clearTimeout(tipTimer);
  if (tipEl) tipEl.classList.add('hidden');
}
function showTipFor(el) {
  const text = el.getAttribute('data-tip');
  if (!text) return;
  const tip = tipNode();
  tip.textContent = text;
  const danger = el.getAttribute('data-tip-danger');
  if (danger === 'tip.amendDanger') {
    const warning = document.createElement('span');
    warning.className = 'tip-danger'; warning.textContent = t(danger);
    tip.appendChild(warning);
  }
  tip.classList.remove('hidden');
  const r = el.getBoundingClientRect();
  const tipBounds = tip.getBoundingClientRect();
  // Prefer below; flip above when there is no room. Always clamp horizontally.
  let top = r.bottom + 6;
  if (top + tipBounds.height > window.innerHeight - 4) top = Math.max(4, r.top - tipBounds.height - 6);
  const left = Math.max(6, Math.min(r.left, window.innerWidth - tipBounds.width - 6));
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
}
/**
 * Record anything that blocks the UI thread long enough to be felt.
 *
 * Reported: fields would not accept input for a while, then suddenly did. That is the
 * signature of a blocked renderer, but nothing in the app recorded it, so there was
 * nothing to diagnose afterwards. A long task is one the browser could not interrupt -
 * exactly what stops typing from registering.
 */
function wireStallWatch() {
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    let timer = null, count = 0, longest = 0;
    const report = () => {
      timer = null;
      if (!count) return;
      const line = t('perf.uiStall', {ms: Math.round(longest), n: count});
      count = 0; longest = 0;
      console.warn('[stall] ' + line);
      // A performance diagnostic is not a failed Git command. Coalesce bursts
      // without growing the console for every long task in a large preview.
      try { termWrite('· ' + line, 'out'); } catch { /* console not ready */ }
    };
    const obs = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.duration < 250) continue;
        count++; longest = Math.max(longest, e.duration);
      }
      if (count && timer === null) timer = setTimeout(report, 4000);
    });
    obs.observe({ entryTypes: ['longtask'] });
    window.addEventListener('pagehide', () => {
      obs.disconnect(); clearTimeout(timer); timer = null;
      count = 0; longest = 0;
    }, {once: true});
  } catch { /* not supported here */ }
}

function wireTooltips() {
  const beta = document.querySelector('.hint-beta');
  beta.onfocus = () => { beta.dataset.tip = t('hints.beta'); showTipFor(beta); };
  beta.onblur = hideTip;
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[title], [data-tip]');
    if (!el) return;
    // Move title -> data-tip so the OS tooltip never competes with ours.
    const native = el.getAttribute('title');
    if (native) {
      el.setAttribute('data-tip', native);
      el.removeAttribute('title');
    }
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => showTipFor(el), TIP_DELAY_MS);
  });
  document.addEventListener('mouseout', (e) => {
    const el = e.target.closest && e.target.closest('[data-tip]');
    if (el) hideTip();
  });
  // Anything that means "the pointer moved on" should dismiss it.
  document.addEventListener('mousedown', hideTip);
  document.addEventListener('scroll', hideTip, true);
  window.addEventListener('blur', hideTip);
}

// ---- Context menu --------------------------------------------------------
/**
 * A single reusable menu. Items are `{label, action, danger, disabled, hint}` or the
 * string 'sep'. Actions are grouped so the destructive one is never adjacent to the
 * one you press all the time.
 */
function openContextMenu(x, y, items) {
  const menu = $('ctx-menu');
  menu.innerHTML = '';
  for (const it of items) {
    if (it === 'sep') {
      const hr = document.createElement('div');
      hr.className = 'ctx-sep';
      menu.appendChild(hr);
      continue;
    }
    const row = document.createElement('div');
    row.className = 'ctx-item' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : '');
    row.innerHTML = `<span class="ctx-label">${esc(it.label)}</span>` +
      (it.hint ? `<span class="ctx-hint">${esc(it.hint)}</span>` : '');
    if (!it.disabled) {
      row.onclick = () => {
        closeContextMenu();
        it.action();
      };
    }
    menu.appendChild(row);
  }
  // Show first so the size is measurable, then keep it inside the window.
  menu.classList.remove('hidden');
  const r = menu.getBoundingClientRect();
  const left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  // A queued scroll notification from before this click may arrive after the
  // menu opens. Only actual movement since opening should dismiss a file menu.
  menu._changeScroll = new Map(['list-unstaged', 'list-staged'].map(id => {
    const list = $(id);
    return [list, { top: list.scrollTop, left: list.scrollLeft }];
  }));
}
function closeContextMenu() {
  const menu = $('ctx-menu');
  if (menu) {
    menu.classList.add('hidden');
    menu._changeScroll = null;
  }
}
function closeContextMenuOnScroll(event) {
  const menu = $('ctx-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  const before = menu._changeScroll && menu._changeScroll.get(event.target);
  if (before && event.target.scrollTop === before.top && event.target.scrollLeft === before.left) return;
  closeContextMenu();
}

/** What you can do to a file right now, in a sensible order. */
/** Every changed file under a folder, in the pane that folder is drawn in. */
function filesUnder(dir, staged) {
  const st = (state.overview && state.overview.status) || {};
  const src = staged
    ? (st.staged || [])
    : [...(st.unstaged || []), ...(st.conflicted || []), ...(st.untracked || [])];
  const pre = dir.endsWith('/') ? dir : dir + '/';
  return src.map((f) => (typeof f === 'string' ? f : f.path)).filter((p) => p.startsWith(pre) && matchesChangeFilter(p));
}

/**
 * What you can do to a whole folder.
 *
 * Right-clicking one used to run the FILE menu against a row with no path, which git
 * rejected as pathspec 'undefined'. Folders are how this list is read now, so they are
 * also how it should be acted on - staging twenty files one at a time is not a workflow.
 */
function folderMenuItems(dir, staged) {
  const files = filesUnder(dir, staged);
  const n = files.length;
  const items = [
    staged
      ? { label: t('menu.unstageFolder', { n }), action: () => rowAction('unstage', files) }
      : { label: t('menu.stageFolder', { n }), action: () => rowAction('stage', files) },
    'sep',
    { label: t('menu.showInExplorer'), action: () => invoke('app:reveal', { path: absPath(dir), folder: true }) },
    { label: t('menu.copyPath'), action: () => navigator.clipboard.writeText(dir).catch(() => {}) },
  ];
  // Unstaged only: for a staged folder, Unstage already says the reversible thing.
  if (!staged) {
    items.push('sep');
    items.push({ label: t('menu.discardFolder', { n }), danger: true, action: () => rowAction('discard', files) });
  }
  return items;
}

function fileMenuItems(p, staged, lock) {
  const items = [];
  // Acts on the whole selection when you right-click inside it - otherwise on the one
  // row you pointed at.
  const targets = actionTargets(p, staged);
  const n = targets.length > 1 ? ` (${targets.length})` : '';
  if (staged) {
    items.push({ label: t('menu.unstage') + n, action: () => rowAction('unstage', targets) });
  } else {
    items.push({ label: t('menu.stage') + n, action: () => rowAction('stage', targets) });
  }
  // Where the file actually is. Coordination talks about paths all day and there was no
  // way to go and look at one.
  items.push({
    label: t('menu.showInExplorer'),
    hint: 'open the folder and select it',
    action: () => invoke('app:reveal', { path: absPath(p) }),
  });
  items.push({ label: t('menu.copyPath'), action: () => navigator.clipboard.writeText(p).catch(() => {}) });
  // Set the change aside without losing it. Only where there is something to set aside:
  // offering it on a file with no local change would make an entry holding nothing.
  if (!staged) {
    items.push({
      label: 'Stash' + n,
      hint: t('menu.stashHint'),
      action: () => stashFiles(targets),
    });
  }
  items.push('sep');

  const busy = lock && (lock.state === 'busy' || lock.state === 'stale');
  if (lock && lock.state === 'self') {
    // On code, holding a file and shutting it are different things, and the difference is
    // the teammate who wants line 900 while you are in line 38. Say which one is on, and
    // make the other one click away.
    if (lock.mergeable) {
      items.push(lock.escalated
        ? { label: t('menu.liteLock'), hint: 'let others edit other lines', action: () => rowAction('lite', p) }
        : { label: t('menu.fullLock'), hint: 'nobody else may edit this file at all', action: () => rowAction('full', p) });
    }
    items.push({ label: t('menu.handOff'), hint: 'give the lock away', action: () => rowAction('handoff', p) });
    items.push({ label: t('menu.unlock') + n, hint: 'release your lock', action: () => rowAction('release', targets) });
  } else if (busy && lock.queued) {
    items.push({ label: t('menu.leaveQueue'), hint: `#${lock.queuePos}`, action: () => rowAction('leave', targets) });
  } else if (busy) {
    items.push({ label: t('menu.wait') + n, hint: 'claimed for you when free', action: () => rowAction('wait', targets) });
  } else {
    items.push({ label: t('menu.lock') + n, hint: 'mark it as yours', action: () => rowAction('claim', targets) });
    items.push({ label: t('menu.fullLock') + n, hint: 'nobody else may edit it at all', action: () => rowAction('full', targets) });
  }

  // Files that belong on disk but not in the repository. Two of them, and the difference
  // between them is who it applies to: hiding is yours alone and reversible, ignoring is a
  // rule the whole team gets and a change they will have to pull.
  //
  // ABOVE Discard, not below it. Discard changes the working tree immediately (even though
  // a short Undo is now offered), and keeps the bottom of the menu to itself - a rule the
  // smoke test enforces, and it caught these two sitting underneath it.
  items.push('sep');
  items.push({
    label: t('menu.hide') + n,
    hint: t('menu.hideHint'),
    action: () => rowAction('hide', targets),
  });
  items.push({
    label: t('menu.gitignore') + n,
    hint: t('menu.gitignoreHint'),
    action: () => rowAction('gitignore', targets),
  });

  // Last, behind a rule of its own. Its Undo is intentionally short-lived, so it sits where
  // nothing else follows it - away from Stage, which is one row up in every other menu and
  // is what the hand is usually reaching for.
  //
  // Unstaged only: in the Staged pane the answer is Unstage, which loses nothing, and a
  // second destructive option beside it would be a trap.
  if (!staged) {
    items.push('sep');
    items.push({
      label: t('menu.discard') + n,
      danger: true,
      hint: t('menu.discardHint'),
      action: () => rowAction('discard', targets),
    });
  }

  return items;
}

// ---- Multi-select --------------------------------------------------------
/**
 * Selection across the two file lists.
 *
 * Plain click selects one file and shows its diff. Shift+click extends from the last
 * clicked row; Ctrl/Cmd+click toggles one. Selection is per list ("staged" vs not),
 * because Stage and Unstage are different operations and a range spanning both would
 * mean nothing.
 */
const picked = { staged: new Set(), unstaged: new Set(), anchor: null, anchorStaged: null };

const bucket = (staged) => (staged ? picked.staged : picked.unstaged);
const isPicked = (p, staged) => bucket(staged).has(p);
/** Paths currently shown in a list, in display order - the axis a Shift range walks. */
function visiblePaths(staged) {
  const ul = $(staged ? 'list-staged' : 'list-unstaged');
  return [...ul.children].map((li) => li.dataset.path).filter(Boolean);
}

function pickFile(p, staged, e) {
  const set = bucket(staged);
  const other = bucket(!staged);
  if (e && e.shiftKey && picked.anchor && picked.anchorStaged === staged) {
    const order = visiblePaths(staged);
    const a = order.indexOf(picked.anchor);
    const b = order.indexOf(p);
    if (a >= 0 && b >= 0) {
      set.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) set.add(order[i]);
      other.clear();
    }
  } else if (e && (e.ctrlKey || e.metaKey)) {
    if (set.has(p)) set.delete(p);
    else set.add(p);
    picked.anchor = p;
    picked.anchorStaged = staged;
  } else {
    set.clear();
    other.clear();
    set.add(p);
    picked.anchor = p;
    picked.anchorStaged = staged;
  }
  selectFile(p, staged); // the diff always follows the row you actually clicked
}

/** Files the next action applies to: the selection, or just `p` if it is outside it. */
function actionTargets(p, staged) {
  const set = bucket(staged);
  if (set.has(p) && set.size > 1) return [...set];
  return [p];
}
function clearPicked() {
  picked.staged.clear();
  picked.unstaged.clear();
  picked.anchor = null;
}

/**
 * Del on a selection of files.
 *
 * What Del can mean depends on which list the files are in, and the two meanings are not
 * equally serious - so it asks rather than picking one:
 *
 *   staged   - take them out of the index, or throw the change away entirely
 *   unstaged - only the second of those exists; there is no index entry to remove
 *
 * The names are listed, not just counted. "Discard 12 files?" is a number to agree with;
 * a list is a decision, and Discard changes the working copy immediately.
 */



/**
 * Report files staging refused because a teammate is holding them.
 *
 * Said out loud, naming who: silence would look like the click missed, and the person would
 * try again rather than go and ask.
 */
function reportStageBlocked(res) {
  const blocked = (res && res.blocked) || [];
  if (!blocked.length) return false;
  const who = [...new Set(blocked.map((b) => shortOwner(b.owner)).filter(Boolean))].join(', ');
  const first = blocked[0].path.split('/').pop();
  toast(blocked.length === 1
    ? t('stage.blockedOne', { file: first, who })
    : t('stage.blockedMany', { n: blocked.length, who }), 'warn');
  return true;
}

// ---- Changes -------------------------------------------------------------
function lockFor(file) {
  const locks = state.overview && state.overview.locks;
  return locks && Object.hasOwn(locks, file) ? locks[file] : null;
}
/**
 * Has the shared branch moved this file on without us?
 *
 * Not a lock: nobody is holding it. The person who changed it pushed and their claim
 * released, correctly - but this checkout still has the old bytes, and for a file that is
 * coordinated whole nothing good comes of editing them.
 */
let staleSet = new Set();
function isStale(file) {
  return staleSet.has(file);
}
function setStale(list) {
  staleSet = new Set(list || []);
}
/**
 * File-type marks.
 *
 * Drawn, not typed. The list used Unicode symbols, and a font without the glyph renders
 * "?" - which is how a column of scenes and scripts became a column of question marks. An
 * inline SVG looks the same on every machine.
 */
const FICONS = {
  folder: '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.2l1.2 1.5H13A1.5 1.5 0 0 1 14.5 5v6.5A1.5 1.5 0 0 1 13 13H3a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
  image: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.6" cy="6.4" r="1.1" fill="currentColor" stroke="none"/><path d="M2.6 11.5 6 8.4l2.2 2 2-1.7 2.9 2.8"/></svg>',
  scene: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 2.2 14 5.5 8 8.8 2 5.5z"/><path d="M2 8.2 8 11.5l6-3.3"/><path d="M2 10.9 8 14.2l6-3.3"/></svg>',
  asset: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8 2.2 13.4 5.3v5.4L8 13.8 2.6 10.7V5.3z"/><path d="M8 8.1 13.4 5.3M8 8.1v5.7M8 8.1 2.6 5.3"/></svg>',
  code: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3.5h7L13 6.5v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M9.6 3.6v3h3.2"/><path d="M6 9.6 4.9 10.7 6 11.8M9.6 9.6l1.1 1.1-1.1 1.1"/></svg>',
  audio: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M8.6 3 5.4 5.6H3v4.8h2.4L8.6 13z" fill="currentColor"/><path d="M10.8 5.9a3 3 0 0 1 0 4.2M12.6 4.2a5.4 5.4 0 0 1 0 7.6"/></svg>',
  video: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><rect x="2" y="3.4" width="12" height="9.2" rx="1.4"/><path d="M6.6 6.3 10.3 8l-3.7 1.7z" fill="currentColor"/></svg>',
  file: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="M3.5 2.5h5.6L12.5 6v7.5a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1z"/><path d="M8.9 2.6v3.3h3.4"/></svg>',
};

const EXT_KIND = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', bmp: 'image', tga: 'image',
  psd: 'image', tif: 'image', tiff: 'image', webp: 'image', svg: 'image', ico: 'image',
  wav: 'audio', mp3: 'audio', ogg: 'audio', aiff: 'audio', flac: 'audio',
  mp4: 'video', mov: 'video', avi: 'video', webm: 'video', mkv: 'video',
  unity: 'scene', prefab: 'asset', asset: 'asset', mat: 'asset', controller: 'asset',
  fbx: 'asset', obj: 'asset', anim: 'asset',
  cs: 'code', js: 'code', ts: 'code', shader: 'code', cginc: 'code', hlsl: 'code',
  json: 'code', xml: 'code', yml: 'code', yaml: 'code', md: 'code', asmdef: 'code',
};

function fileKind(name) {
  const n = String(name).toLowerCase();
  // A Unity .meta describes the file beside it, so it reads better as that file's
  // companion than as a document of its own.
  const base = n.endsWith('.meta') ? n.slice(0, -5) : n;
  const ext = base.split('.').pop();
  return Object.hasOwn(EXT_KIND, ext) ? EXT_KIND[ext] : 'file';
}

/** Status letter -> what actually happened, for the badge's tooltip. */
const CODE_MEANS = {
  M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied',
  U: 'conflicted', '?': 'new, not tracked yet', '!': 'ignored',
};

/**
 * Group a flat list of paths into folders.
 *
 * A repository path is mostly repetition: eleven rows beginning
 * "Assets/_Project/Develop/Scripts/Core/" say the same thing eleven times and push the
 * name - the only part that differs - off the right edge. A folder carries that once and
 * the row is left showing the file.
 *
 * Folders with a single child fold into one row ("Core/Game/Dialogue&VOSystem"), so depth
 * costs a line only where something actually branches.
 */
function buildFileTree(items) {
  const root = { dirs: new Map(), files: [] };
  for (const it of items) {
    const parts = it.path.split('/');
    const name = parts.pop();
    let node = root;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
      node = node.dirs.get(part);
    }
    node.files.push({ ...it, name });
  }
  return root;
}

function foldersOf(node, prefix) {
  const out = [];
  for (const [name, child] of node.dirs) {
    let label = name;
    let cur = child;
    let path = prefix ? prefix + '/' + name : name;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const [onlyName, onlyChild] = [...cur.dirs][0];
      label += '/' + onlyName;
      path += '/' + onlyName;
      cur = onlyChild;
    }
    out.push({ label, path, node: cur });
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

/** Folders the user has collapsed, per pane. Open by default - this is a list of changes. */
const closedDirs = { staged: new Set(), unstaged: new Set() };

/** Pending folder-collapse, held briefly so a double-click can cancel it. */
let dirClickTimer = null;
/** One nesting level, in pixels. */
const TREE_STEP = 16;
/**
 * Extra indent for a file that sits inside a folder.
 *
 * Without it a file lined up under its folder's twisty rather than under its NAME, so a
 * folder and its contents read as siblings and the tree looked flat. Only files at depth
 * are inset - a file at the repository root has no folder to sit inside.
 */
const TREE_FILE_INSET = 14;
/**
 * How far a .meta sits inside its asset. Enough for the elbow to be legible without
 * pushing the name off the right edge of an already deep Unity path.
 */
const META_INSET = 14;

/**
 * Put a Unity .meta directly under the asset it describes.
 *
 * Unity writes one beside every asset, so they always change in pairs and the list reads
 * as twice as many things as actually happened - nine rows for four scripts, with the eye
 * left to match the names up itself. This is the pairing the Coordination lists already
 * use (nestMeta), applied to the files of ONE folder. They stay separate changes and stay
 * separately stageable; this only says which asset each one is about.
 *
 * A .meta whose asset is not in the list stands on its own - it is then the change, not a
 * companion to one.
 */
function pairMeta(files) {
  const byName = new Map(files.map((f) => [f.name, f]));
  const out = [];
  for (const f of files) {
    if (f.name.endsWith('.meta') && byName.has(f.name.slice(0, -5))) continue; // drawn below its asset
    out.push(f);
    const companion = byName.get(f.name + '.meta');
    if (companion) out.push({ ...companion, nested: true });
  }
  return out;
}

function renderChangeTree(rows, items, staged) {
  const closed = closedDirs[staged ? 'staged' : 'unstaged'];
  const directories = new Map();
  for (const row of $(staged ? 'list-staged' : 'list-unstaged').children) {
    if (row.dataset.dir) directories.set(row.dataset.dir, row);
  }
  const walk = (node, prefix, depth) => {
    for (const d of foldersOf(node, prefix)) {
      const dirPath = d.path;
      const shut = closed.has(dirPath);
      let li = directories.get(dirPath);
      if (!li) {
        li = document.createElement('li');
        li.className = 'dirrow';
        li.dataset.dir = dirPath;
        li.dataset.staged = staged ? '1' : '';
        // Capture only the path, not d.node and its obsolete whole subtree.
        // The delay lets a folder double-click cancel its single-click collapse.
        li.onclick = () => {
          clearTimeout(dirClickTimer);
          dirClickTimer = setTimeout(() => {
            if (closed.has(dirPath)) closed.delete(dirPath); else closed.add(dirPath);
            renderChanges();
          }, 200);
        };
        li.ondblclick = () => {
          clearTimeout(dirClickTimer);
          const files = filesUnder(dirPath, staged);
          if (files.length) rowAction(staged ? 'unstage' : 'stage', files);
        };
        li.title = dirPath + (staged ? '  (double-click to unstage the folder)' : '  (double-click to stage the folder)');
      }
      const fingerprint = JSON.stringify([d.label, depth, shut]);
      if (li._dirFingerprint !== fingerprint) {
        li._dirFingerprint = fingerprint;
        li.style.paddingLeft = (6 + depth * TREE_STEP) + 'px';
        li.style.setProperty('--depth', depth);
        li.innerHTML =
          '<span class="tw">' + (shut ? '▸' : '▾') + '</span>' +
          '<span class="fico dir">' + FICONS.folder + '</span>' +
          '<span class="dname">' + esc(d.label) + '</span>';
      }
      rows.push(li);
      if (!shut) walk(d.node, d.path, depth + 1);
    }
    // Files after folders: the folders are the route, the files are the destination.
    for (const f of pairMeta([...node.files].sort((a, b) => a.name.localeCompare(b.name)))) {
      rows.push(fileRow(f, staged, depth, f.nested === true));
    }
  };
  walk(buildFileTree(items), '', 0);
}

// Rebuilding a large Unity change tree already visits every row once. Index it during that
// pass so move feedback can find N moved files in O(N), without querying and filtering the
// entire destination DOM after it has been attached.
let changeRowIndex = new Map();
let previousChangeRows = null;
const changeRowKey = (path, staged) => (staged ? 's:' : 'u:') + path;

function paintChangeRowIndent(row, depth, nested) {
  if (row._changeDepth === depth && row._changeNested === nested) return;
  row._changeDepth = depth;
  row._changeNested = nested;
  const indent = 6 + depth * TREE_STEP + (depth ? TREE_FILE_INSET : 0);
  row.style.paddingLeft = (indent + (nested ? META_INSET : 0)) + 'px';
  row.style.setProperty('--depth', depth);
  row.classList.toggle('metarow', nested);
  if (nested) row.style.setProperty('--elbow', (indent + 4) + 'px');
  else row.style.removeProperty('--elbow');
}

const RECENCY_ICONS={
  fresh:'<g class="bolt-spark"><path d="M2 2 3 3m10-1-1 1M1 12l2-1m11 2-2-1"/></g><path class="bolt" d="M9 1 3 9h4l-1 6 7-9H9z"/>',
};
const RECENCY_CLOCK='<circle class="clock-face" cx="8" cy="8" r="6"/><path class="clock-hour" d="M8 8h3"/><path class="clock-minute" d="M8 8V3.5"/>';
const RECENCY_LABELS={fresh:'recent.fresh',recent:'recent.recent',fading:'recent.fading',old:'recent.old'};
function paintRecentFileIcon(row,file) {
  const badge=row.querySelector('.recent-badge');if(!badge)return;
  const at=window.appearance.timestamp(recency.times.get(file.path),file.untracked===true);
  const phase=window.appearance.phase(at),lang=window.i18n.getLanguage();
  row.classList.toggle('recent-expiring',appCfg.changeSort==='recent'&&recentVisibility.isVisible(row)&&phase==='old'&&Date.now()-at>=599500);
  if(phase==='fresh'&&recentVisibility.isVisible(row)&&row._recentFlashAt!==at){row._recentFlashAt=at;row.classList.add('recent-flash');}
  if(phase!=='fresh')row.classList.remove('recent-flash');
  const signature=`${at}:${phase}:${lang}`;if(badge.dataset.signature===signature)return;
  badge.dataset.signature=signature;badge.className='recent-badge '+(phase||'inactive');
  badge.innerHTML=phase?`<svg viewBox="0 0 16 16" aria-hidden="true">${phase==='fresh'?RECENCY_ICONS.fresh:RECENCY_CLOCK}</svg>`:'';
  badge.tabIndex=phase?0:-1;
  if(!phase){badge.removeAttribute('title');badge.removeAttribute('aria-label');badge.setAttribute('aria-hidden','true');return;}
  badge.removeAttribute('aria-hidden');
  const when=new Intl.DateTimeFormat(lang,{dateStyle:'medium',timeStyle:'medium'}).format(at);
  const tip=t(RECENCY_LABELS[phase])+'\n'+t(file.untracked?'recent.addedAt':'recent.changedAt',{time:when});
  badge.title=tip;badge.setAttribute('aria-label',tip);
}
function paintRecentFileIcons() {
  if(!appCfg.recentFileIndicators)return;
  for(const [key,row] of changeRowIndex)if(key.startsWith('u:'))paintRecentFileIcon(row,row._recentFile);
  syncRecentVisibility();
}
function closeRecentMenu(){ $('recent-menu').classList.add('hidden');$('change-sort').setAttribute('aria-expanded','false'); }
function selectRecentFilter(kind){
  appCfg.changeSort=kind==='path'?'path':'recent';appCfg.recentFilter=window.appearance.recentFilter(kind);
  closeRecentMenu();clearPicked();renderChanges();
  invoke('app:setSettings',{changeSort:appCfg.changeSort,recentFilter:appCfg.recentFilter}).catch(()=>{});
}
function paintChangeSort() {
  const button=$('change-sort');if(!button)return;
  button.classList.toggle('hidden',!appCfg.recentFileIndicators);
  const newest=appCfg.recentFileIndicators&&appCfg.changeSort==='recent';
  const key=newest?'recent.sortRecent':'recent.sortPath';
  button.setAttribute('aria-pressed',String(newest));button.title=t(key);button.setAttribute('aria-label',t(key));
  button.dataset.i18nTitle=key;button.dataset.i18nAriaLabel=key;
  for(const item of $('recent-menu').querySelectorAll('[data-recent-filter]'))item.setAttribute('aria-checked',String(newest&&item.dataset.recentFilter===window.appearance.recentFilter(appCfg.recentFilter)));
}
function fileRow(f, staged, depth = 0, nested = false, flat = false) {
  const code = typeof f === 'string' ? '?' : f.code;
  const p = typeof f === 'string' ? f : f.path;
  const name = (typeof f === 'object' && f.name) || p.split('/').pop();
  const lock = lockFor(p);
  const coordination = (state.overview && state.overview.coordination) || {};
  // Staging one file does not change the other thousands of rows. Reuse their DOM and
  // event handlers while keeping every input to their visible state in the fingerprint.
  // The previous index exists only during this synchronous paint; removed/collapsed rows
  // and their handlers are not retained as a historical DOM cache.
  const key = changeRowKey(p, staged);
  const fingerprint = JSON.stringify([
    state.repo, name, code, f && f.from, f && f.untracked, lock,
    isStale(p), coordination.remote, coordination.integrationBranch, window.i18n.getLanguage(),
    !staged&&appCfg.recentFileIndicators,flat,aiHints.count(p),
  ]);
  const old = previousChangeRows && previousChangeRows.get(key);
  if (old && old._changeFingerprint === fingerprint) {
    // Adding a second directory can expand a compressed folder chain and change
    // the indent of every file. That is a style update, not 1,500 new DOM rows.
    paintChangeRowIndent(old, depth, nested);
    old.classList.toggle('selected', isPicked(p, staged));
    if(!staged&&appCfg.recentFileIndicators){old._recentFile=f;paintRecentFileIcon(old,f);}
    changeRowIndex.set(key, old);
    return old;
  }
  const li = document.createElement('li');
  li._changeFingerprint = fingerprint;
  paintChangeRowIndent(li, depth, nested);
  let lockHtml = '';
  if (lock && lock.state) {
    const tip = esc(lock.owner || '') + ' · ' + esc(lock.branch || '') +
      (lock.regions ? ' · lines ' + fmtRegionsFull(lock.regions) : '');
    // Two kinds of claim, and they must not wear the same face. A Lite Lock covers
    // LINES - others can edit the rest of the file - so it shows a pencil and the
    // ranges. A Full Lock covers the file, so it keeps the padlock. Before this, both
    // rendered "🔒 you", and the only way to know which one you held was the tooltip.
    //
    // The question is whether this claim SHUTS the file to everyone, which is exactly
    // what `escalated` says. `mode` answers something else - which record the line came
    // from - and a manual claim always writes a whole-file record, so reading it here
    // meant the badge kept the padlock after a switch back to Lite Lock and the switch
    // looked like it had not worked.
    const lite = lock.mergeable !== false && lock.escalated !== true;
    if (lock.state === 'self') {
      const where = lite && lock.regions ? ' · ' + fmtRegionsShort(lock.regions) : '';
      const label = lock.granted
        ? '🟢 ' + t('lock.yourTurn')
        : (lite ? '✎ ' + t('lock.you') : '🔒 ' + t('lock.you'));
      const wait = lock.waiters ? ' · ' + esc(lock.waiters) + ' ' + esc(t('lock.waiting')) : '';
      const cls = lock.granted ? 'granted' : lite ? 'self lite' : 'self';
      const kindTip = lite ? t('lock.liteTipSelf') : t('lock.fullTipSelf');
      lockHtml = '<span class="lockbadge ' + cls + '" title="' + tip + ' - ' + esc(kindTip) + '">' +
        label + where + wait + '</span>';
    } else if (lock.state === 'lines') {
      const where = lock.regions ? fmtRegionsShort(lock.regions) : '';
      lockHtml = '<span class="lockbadge lines" title="' + tip + ' - ' + esc(t('lock.liteTipOther')) + '">✎ ' +
        esc(lock.owner) + (where ? ' · ' + where : '') + '</span>';
    } else if (lock.state === 'busy') {
      const pos = lock.queued ? ' · #' + esc(lock.queuePos) : '';
      lockHtml = '<span class="lockbadge busy' + (lock.queued ? ' queued' : '') + '" title="' + tip + ' - ' + esc(t('lock.fullTipOther')) + '">🔒 ' + esc(lock.owner) + pos + '</span>';
    } else if (lock.state === 'stale') {
      lockHtml = '<span class="lockbadge stale" title="' + tip + '">⚠ stale</span>';
    }
  }
  // Out of date here, whatever the locks say. Shown even when the row already carries a
  // lock badge: they answer different questions - who is holding it, and whether what you
  // are looking at is still the current version.
  if (isStale(p)) {
    const shared = (state.overview && state.overview.coordination &&
      ((state.overview.coordination.remote || 'origin') + '/' + state.overview.coordination.integrationBranch)) || 'the shared branch';
    lockHtml += '<span class="lockbadge behind" title="' + esc(t('stale.tip', { ref: shared })) + '">↓ ' +
      esc(t('stale.badge')) + '</span>';
  }
  const kind = fileKind(name);
  // An untracked file borrows A's letter and colour, so say which kind of "added" it is;
  // a rename's row names only where the file landed, so say where it came from.
  const means = f && f.untracked
    ? 'new, not tracked yet'
    : (f && f.from ? 'renamed from ' + f.from : CODE_MEANS[code] || code);
  li.innerHTML =
    '<span class="code ' + codeClass(code) + '" title="' + esc(means) + '">' + esc(code) + '</span>' +
    '<span class="fico ' + kind + '">' + FICONS[kind] + '</span>' +
    (!staged&&appCfg.recentFileIndicators?'<span class="recent-badge inactive" role="img" aria-hidden="true"></span>':'')+
    '<span class="fname">' + esc(flat?p:name) + '</span>' + lockHtml;
  if(!staged&&appCfg.recentFileIndicators){li._recentFile=f;paintRecentFileIcon(li,f);}
  li.title = p + (f && f.from ? '\nrenamed from ' + f.from : '') +
    (staged ? '  (double-click to unstage · right-click for actions)' : '  (double-click to stage · right-click for actions)');
  li.onclick = (e) => pickFile(p, staged, e);
  aiHints.badge(li,p);
  li.dataset.path = p;
  li.dataset.staged = staged ? '1' : '';
  changeRowIndex.set(changeRowKey(p, staged), li);
  if (isPicked(p, staged)) li.classList.add('selected');
  li.ondblclick = () => rowAction(staged ? 'unstage' : 'stage', p);
  return li;
}

/** A row can arrive as a bare path or as {path, code}; the tree wants one shape. */
function asItem(f) {
  return typeof f === 'string' ? { path: f, code: '?' } : f;
}

// A git refresh rebuilds both lists from scratch. Keep the just-completed move separately
// until that new DOM exists, then mark the destination rows - otherwise a fast refresh can
// erase feedback before the browser has painted even one frame.
const pendingStageMoveHighlights = [];
const STAGE_MOVE_HIGHLIGHT_TTL = 8000;
const STAGE_MOVE_HIGHLIGHT_MS = 1900;
// Animating thousands of rows at once makes Chromium recompute style and paint for rows no
// human can see simultaneously. Ordinary operations still mark every moved row; bulk moves
// are bounded so the confirmation effect can never become the operation's bottleneck.
const MAX_STAGE_MOVE_ANIMATIONS = 120;

function queueStageMoveHighlight(toStaged, files) {
  if (appCfg.stageMoveHighlight === false || !state.repo) return;
  const paths = new Set((files || []).map((f) => typeof f === 'string' ? f : f.path).filter(Boolean));
  if (!paths.size) return;
  const now = Date.now();
  for (let i = pendingStageMoveHighlights.length - 1; i >= 0; i--) {
    if (now - pendingStageMoveHighlights[i].created > STAGE_MOVE_HIGHLIGHT_TTL) {
      pendingStageMoveHighlights.splice(i, 1);
    }
  }
  pendingStageMoveHighlights.push({ repo: state.repo, toStaged: !!toStaged, paths, created: now });
}

/** Return only paths the staging gate actually allowed through. */
function stageMovedFiles(requested, res) {
  if (!res || Number(res.staged) <= 0) return [];
  const blocked = new Set((res.blocked || []).map((b) => b.path));
  return requested.filter((path) => !blocked.has(path));
}

function statusPathSet(list) {
  return new Set((list || []).map((item) => typeof item === 'string' ? item : item && item.path).filter(Boolean));
}

function stageSourcePathSet(status) {
  return new Set([
    ...statusPathSet((status || {}).unstaged),
    ...statusPathSet((status || {}).untracked),
  ]);
}

function retryInRepository(repo, run) {
  if (state.repo !== repo) {
    toast(t('git.retryRepositoryChanged'), 'warn');
    return false;
  }
  return run();
}

/** Old halves of staged renames are already in the model; pass them to Unstage so main does
 *  not scan the complete working tree once before reset and once again after it. */
function stagedRenameSources(files, status = (state.overview || {}).status) {
  const wanted = new Set(files || []);
  return (((status || {}).staged) || [])
    .filter((f) => f && f.from && wanted.has(f.path))
    .map((f) => f.from);
}

/** Every Stage entry point shares one truthful result/error/retry path. */
async function runStageFiles(files, targetRepo = state.repo) {
  const repo = targetRepo;
  if (!repo || repo !== state.repo) return false;
  const requested = withMetaSiblings(files || []);
  if (!requested.length) return false;
  const beforeStatus = ((state.overview || {}).status) || {};
  const beforeSource = stageSourcePathSet(beforeStatus);
  let res;
  overviewFreshness++;
  try {
    res = await invoke('git:stage', { repo, files: requested });
  } catch {
    // invoke() already showed a transport/main-process error. Keep the selection intact.
    return false;
  } finally {
    overviewFreshness++;
  }
  if (!res || res.ok === false) {
    showGitFailure(res, () => retryInRepository(repo, () => withBusy(() => runStageFiles(files, repo))), { repo });
    return false;
  }
  if (state.repo !== repo) return Number(res.staged) > 0;
  const blocked = reportStageBlocked(res);
  const refreshed = await refreshGitAfterCommit(repo);
  // The command was already sent to the captured repository. If the user changed tabs
  // while Git was waiting for index.lock, never clear or repaint the new repository.
  if (state.repo !== repo) return Number(res.staged) > 0;
  const afterStatus = (refreshed && refreshed.status) || ((state.overview || {}).status) || {};
  const afterSource = stageSourcePathSet(afterStatus);
  const afterStaged = statusPathSet(afterStatus.staged);
  const blockedPaths = new Set(((res && res.blocked) || []).map((item) => item.path));
  const moved = requested.filter((path) => beforeSource.has(path) && !blockedPaths.has(path) &&
    afterStaged.has(path) && !afterSource.has(path));
  if (Array.isArray(res.skipped) && res.skipped.length) toast(t('stage.skippedMissing', { n: res.skipped.length }), 'warn');
  if (moved.length) {
    queueStageMoveHighlight(true, moved);
    paintPendingStageMoveHighlights();
    clearPicked();
    // Keep the file identity while its working-copy editor is open. The status refresh
    // moves its chip to the real side without replacing a dirty editor buffer.
    if (!fileEditorState.open) state.selected = null;
    toastCompleted(t('stage.done', { n: moved.length }), res, null, { messageKey: 'stage.done', messageParams: { n: moved.length } });
  }
  else if (!blocked && !(res.skipped || []).length) toast(t((res.unchanged || []).length ? 'stage.alreadyStaged' : 'stage.noChanges'), (res.unchanged || []).length ? 'ok' : 'warn', null, { durationMs: res.durationMs });
  return moved.length > 0;
}

/** Every Unstage entry point gets the same structured index-lock recovery. */
async function runUnstageFiles(files, targetRepo = state.repo) {
  const repo = targetRepo;
  if (!repo || repo !== state.repo) return false;
  const requested = Array.isArray(files) ? files.filter(Boolean) : [];
  if (!requested.length) return false;
  const beforeStatus = ((state.overview || {}).status) || {};
  const beforeStaged = statusPathSet(beforeStatus.staged);
  const renameSources = stagedRenameSources(requested, beforeStatus);
  let res;
  overviewFreshness++;
  try {
    res = await invoke('git:unstage', { repo, files: requested, renameSources });
  } catch {
    return false;
  } finally {
    overviewFreshness++;
  }
  if (!res || res.ok === false) {
    showGitFailure(res, () => retryInRepository(repo, () => withBusy(() => runUnstageFiles(requested, repo))), { repo });
    return false;
  }
  if (state.repo !== repo) return true;
  const refreshed = await refreshGitAfterCommit(repo);
  if (state.repo !== repo) return true;
  const afterStatus = (refreshed && refreshed.status) || ((state.overview || {}).status) || {};
  const afterStaged = statusPathSet(afterStatus.staged);
  const moved = requested.filter((path) => beforeStaged.has(path) && !afterStaged.has(path));
  if (!moved.length) {
    toast(t('unstage.noChanges'), 'warn');
    return false;
  }
  queueStageMoveHighlight(false, moved);
  paintPendingStageMoveHighlights();
  clearPicked();
  if (!fileEditorState.open) state.selected = null;
  toastCompleted(t('unstage.done', { n: moved.length }), res, null, { messageKey: 'unstage.done', messageParams: { n: moved.length } });
  return true;
}

function paintPendingStageMoveHighlights() {
  if (appCfg.stageMoveHighlight === false || !state.repo) return;
  const now = Date.now();
  for (let i = pendingStageMoveHighlights.length - 1; i >= 0; i--) {
    const move = pendingStageMoveHighlights[i];
    if (now - move.created > STAGE_MOVE_HIGHLIGHT_TTL) {
      pendingStageMoveHighlights.splice(i, 1);
      continue;
    }
    if (move.repo !== state.repo) continue;
    const rows = [];
    for (const path of move.paths) {
      const row = changeRowIndex.get(changeRowKey(path, move.toStaged));
      if (row) rows.push(row);
      if (rows.length >= MAX_STAGE_MOVE_ANIMATIONS) break;
    }
    if (!rows.length) continue;
    const direction = move.toStaged ? 'to-staged' : 'to-unstaged';
    for (const row of rows) {
      row.classList.add('stage-move-feedback', direction);
    }
    // One timer per move, not per file: Stage All can contain thousands of rows and visual
    // feedback must not turn that into thousands of live timers. Reduced-motion mode has no
    // animationend, so time-based cleanup also keeps that static highlight temporary.
    setTimeout(() => {
      for (const row of rows) {
        row.classList.remove('stage-move-feedback', 'to-staged', 'to-unstaged');
      }
    }, STAGE_MOVE_HIGHLIGHT_MS);
    // Do not scroll automatically. scrollIntoView synchronously lays out the entire
    // content-visibility tree on Chromium/Windows; that single line caused the regression
    // where a visual confirmation made Stage itself appear to take seconds.
    pendingStageMoveHighlights.splice(i, 1);
  }
}

function clearStageMoveHighlights() {
  pendingStageMoveHighlights.length = 0;
  for (const row of document.querySelectorAll('.stage-move-feedback')) {
    row.classList.remove('stage-move-feedback', 'to-staged', 'to-unstaged');
  }
}

/** Selection changes do not change tree structure. Keep rows attached (and the
 * browser's scroll/focus state intact), especially while opening a context menu. */
function paintChangeSelection() {
  for (const [key, row] of changeRowIndex) {
    row.classList.toggle('selected', isPicked(key.slice(2), key.startsWith('s:')));
  }
  paintChangeActionLabels();
}

function paintChangeActionLabels() {
  $('btn-stage').textContent = t('ui.stageAll');
  $('btn-unstage').textContent = t('ui.unstageAll');
  $('btn-stage').title = t('indexProgress.stageAllHint');
  $('btn-unstage').title = t('indexProgress.unstageAllHint');
  const status = state.overview?.status;
  const busy = [...activeOperations.values()].some(op => op.repo === state.repo && ['git:stage', 'git:unstage'].includes(op.channel));
  $('btn-stage').disabled = busy || !(status?.unstaged?.length || status?.untracked?.length || status?.conflicted?.length);
  $('btn-unstage').disabled = busy || !status?.staged?.length;
}

const FILTER_ICONS = {
  all: '<path d="M4 7h16M7 12h10M10 17h4"/>',
  code: '<path d="m8 6-6 6 6 6m8-12 6 6-6 6m-3-15-2 18"/>',
  assets: '<path d="m12 2 9 5v10l-9 5-9-5V7Zm0 10v10M3 7l9 5 9-5M7 5l9 5"/>',
  images: '<rect x="2" y="3" width="20" height="18" rx="2"/><circle cx="8" cy="8" r="2"/><path d="m2 17 6-5 4 3 4-6 6 8"/>',
  hints: $('hints-open').querySelector('svg').innerHTML,
};
function matchesChangeFilter(file) {
  return changeFilter === 'hints' ? aiHints.count(typeof file === 'string' ? file : file.path) > 0
    : window.changeTools.matches(file, changeFilter);
}
function paintChangeFilters() {
  for (const host of [$('filters-unstaged'), $('filters-staged')]) {
    if (!host) continue;
    host.setAttribute('aria-label', t('filter.label'));
    for (const button of host.children) {
      const key = `filter.${button.dataset.filter}`;
      button.setAttribute('aria-pressed', String(button.dataset.filter === changeFilter));
      button.setAttribute('aria-label', t(key));
      button.title = t(key);
    }
  }
}
const hintFilters = new Map();
function toggleHintFilters(enabled) {
  for (const [host,button] of hintFilters) {
    if (enabled) host.appendChild(button);
    else button.remove();
  }
  if (enabled) paintChangeFilters();
}
function wireChangeFilters() {
  for (const host of [$('filters-unstaged'), $('filters-staged')]) {
    for (const [filter, icon] of Object.entries(FILTER_ICONS)) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'filter-btn'; button.dataset.filter = filter;
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`;
      button.onclick = () => {
        changeFilter = changeFilter === filter ? 'all' : filter;
        clearPicked(); paintChangeFilters();
        if (state.overview) renderChanges();
      };
      if (filter === 'hints') hintFilters.set(host,button);
      else host.appendChild(button);
    }
  }
  paintChangeFilters();
}
function visibleChangeFiles(staged) {
  const status = state.overview && state.overview.status;
  if (!status) return [];
  const list = staged ? status.staged : [...status.unstaged, ...status.untracked, ...status.conflicted];
  return [...new Set(list.map(f => typeof f === 'string' ? f : f.path).filter(matchesChangeFilter))];
}

function allChangeFiles(staged) {
  const status = state.overview?.status;
  if (!status) return [];
  const list = staged ? status.staged : [...status.unstaged, ...status.untracked, ...status.conflicted];
  return [...new Set(list.map(f => typeof f === 'string' ? f : f.path).filter(Boolean))];
}

/** Build the desired order without detaching reused rows. Insert new/reordered
 * nodes first and retire obsolete ones last: the live scroll range never briefly
 * collapses to an empty list. No per-row geometry reads or delayed scroll repair. */
function reconcileChangeRows(list, rows) {
  if (!list.firstChild) {
    const fragment = document.createDocumentFragment();
    for (const row of rows) fragment.appendChild(row);
    list.replaceChildren(fragment);
    return;
  }
  const wanted = new Set(rows);
  let cursor = list.firstChild;
  for (const row of rows) {
    // Skip obsolete rows without deleting them yet. For example, staging the
    // first file must not reinsert every subsequent file before that old row.
    while (cursor && !wanted.has(cursor)) cursor = cursor.nextSibling;
    if (row === cursor) cursor = cursor.nextSibling;
    else list.insertBefore(row, cursor);
  }
  for (let child = list.firstChild; child;) {
    const next = child.nextSibling;
    if (!wanted.has(child)) child.remove();
    child = next;
  }
}

function paintMarkerWarning(status) {
  const box = $('marker-warning');
  if (!box) return;
  const files = status.markerConflicts || [];
  const count = files.length + (status.hiddenMarkerCount || 0);
  box.classList.toggle('hidden', !count && !status.markerScanFailed);
  box.classList.toggle('unverified', status.markerScanFailed === true);
  box.setAttribute('role', status.markerScanFailed ? 'status' : 'alert');
  box.replaceChildren();
  if (!count && !status.markerScanFailed) return;
  const title = document.createElement('strong');
  title.textContent = t(status.markerScanFailed ? 'markers.failed' : 'markers.title', { n: count });
  box.appendChild(title);
  if (!status.markerScanFailed && count) {
    const note = document.createElement('p'); note.textContent = t('markers.explain');
    box.appendChild(note);
  }
  const list = document.createElement('div'); list.className = 'marker-warning-files';
  for (const row of files.slice(0, 50)) {
    const button = document.createElement('button'); button.type = 'button';
    button.textContent = row.path + ':' + row.line;
    button.onclick = async () => { diffFullMode = true; await selectFile(row.path, false); };
    list.appendChild(button);
  }
  box.appendChild(list);
}

const changeSizeMeter = window.changeSizes.create({
  load: (repo, staged, unstaged) => invoke('repo:changeSizes', {repo, staged, unstaged}),
  changed: () => paintChangeSizeLabels(),
});
window.addEventListener('beforeunload', () => changeSizeMeter.dispose(), {once:true});
function paintChangeSizeLabels() {
  const sizes = changeSizeMeter.value();
  for (const side of ['staged','unstaged']) {
    const header = $('h-' + side);
    if (!header?.dataset.countLabel) continue;
    const bytes = sizes?.[side]?.bytes;
    const label = header.dataset.fileCount === '0' ? fmtBytes(0) : !sizes ? '…' :
      Number.isSafeInteger(bytes) && bytes >= 0 ? fmtBytes(bytes) : '—';
    header.textContent = header.dataset.countLabel + ' · ' + label;
    header.title = side === 'staged' ? t('changes.size.staged') : t('changes.size.unstaged');
  }
}
function renderChanges() {
  if (!state.overview) return;
  const { status } = state.overview;
  paintMarkerWarning(status);
  const stagedList = $('list-staged');
  const unstaged = $('list-unstaged');
  const scrollPositions = [stagedList, unstaged].map(list => ({
    list, top: list.scrollTop, left: list.scrollLeft,
  }));
  previousChangeRows = changeRowIndex;
  changeRowIndex = new Map();
  const stagedTree = [];
  const unstagedTree = [];
  const changed = [
    ...status.unstaged,
    ...status.conflicted.map((p) => ({ path: p, code: 'U' })),
    // "A", not "?". A file you just created is an addition waiting to be staged, and that
    // is what every other client calls it; "?" is git's plumbing word for the same thing
    // and it rendered as an unstyled grey glyph next to properly coloured M and D rows.
    ...status.untracked.map((p) => ({ path: p, code: 'A', untracked: true })),
  ];
  const visibleStaged = status.staged.filter(matchesChangeFilter);
  const recentMode=appCfg.recentFileIndicators&&appCfg.changeSort==='recent';
  recency.sync(state.repo,appCfg.recentFileIndicators===true,changed);
  const visibleChanged = changed.filter(f => matchesChangeFilter(f)&&(!recentMode||window.appearance.matchesRecent(f,recency.times,appCfg.recentFilter)));
  paintChangeSort();
  try {
    renderChangeTree(stagedTree, visibleStaged.map(asItem), true);
    if(appCfg.recentFileIndicators&&appCfg.changeSort==='recent') {
      for(const file of visibleChanged.map(asItem).sort((a,b)=>window.appearance.newest(a,b,recency.times)))unstagedTree.push(fileRow(file,false,0,false,true));
    } else renderChangeTree(unstagedTree, visibleChanged.map(asItem), false);
  } finally {
    previousChangeRows = null;
  }
  // Planning above never removes rows from either live pane. Keep unchanged rows
  // attached so Stage, Unstage and polling cannot invalidate Chromium's viewport.
  reconcileChangeRows(stagedList, stagedTree);
  reconcileChangeRows(unstaged, unstagedTree);
  syncRecentVisibility();
  // Both sections always visible, with live counts.
  const count = (visible, total) => changeFilter === 'all' ? total : `${visible}/${total}`;
  $('h-staged').dataset.countLabel = `${t('ui.staged')} (${count(visibleStaged.length, status.staged.length)})`;
  $('h-unstaged').dataset.countLabel = `${t('ui.unstaged')} (${recentMode?`${visibleChanged.length}/${changed.length}`:count(visibleChanged.length, changed.length)})`;
  $('h-staged').dataset.fileCount = String(status.staged.length);
  $('h-unstaged').dataset.fileCount = String(changed.length);
  const indexBusy = [...activeOperations.values()].some(op => op.repo === state.repo && ['git:stage','git:unstage','git:pull','git:commit'].includes(op.channel));
  changeSizeMeter.request(state.repo, status.staged.filter(f=>f.code!=='D').map(f=>f.path), [...new Set(changed.map(f=>f.path))], indexBusy);
  paintChangeSizeLabels();
  // Header buttons always act on the full list; selected-file actions live in the menu.
  paintChangeActionLabels();
  indexOperationProgress.sync(state.repo, [...activeOperations.values()], busyCount > 0);
  // Commit needs something staged - except when amending, where the point can be to fix
  // the message of a commit whose files are already in it.
  const canCommit = status.staged.length > 0 || $('amend').checked;
  $('btn-commit').disabled = !canCommit;
  $('btn-commit').title = canCommit
    ? (changeFilter === 'all' ? '' : t('filter.commitAll'))
    : t('ui.commitEmptyHint');
  $('grp-staged').classList.remove('hidden');
  const emptyS = $('empty-staged');
  const emptyU = $('empty-unstaged');
  if (emptyS) {
    emptyS.classList.toggle('hidden', visibleStaged.length > 0);
    emptyS.textContent = t(status.staged.length && changeFilter !== 'all' ? changeFilter === 'hints' ? 'hints.filterEmpty' : 'filter.empty' : 'ui.nothingStaged');
  }
  if (emptyU) {
    emptyU.classList.toggle('hidden', visibleChanged.length > 0);
    emptyU.textContent = t(recentMode?'recent.empty':changed.length && changeFilter !== 'all' ? changeFilter === 'hints' ? 'hints.filterEmpty' : 'filter.empty' : 'ui.noLocalChanges');
  }
  paintPendingStageMoveHighlights();
  // Preserve both axes if replacement heights/font rounding clamped a viewport.
  // One synchronous restoration per pane; never scroll a row into view or queue
  // callbacks which could overwrite a later user scroll or repository switch.
  for (const { list, top, left } of scrollPositions) {
    if (top) list.scrollTop = top;
    if (left) list.scrollLeft = left;
  }
  // A file that left every list is no longer a change to show. Committing it, discarding it,
  // or unstaging-then-committing all take it out of staged AND unstaged - but its working
  // copy is unchanged and still on disk, so a preview would happily keep drawing it. That is
  // how an audio player stayed on screen with "No local changes" beside it: the file was
  // committed, the preview never heard. Clear the selection and the pane instead.
  if (state.selected && !fileStillListed(state.selected.file)) {
    // A background status event must not erase text being typed. The stale-token guard will
    // decide whether it can still be saved; until then the buffer remains visible and owned
    // by the person, not by the poller.
    if (!(fileEditorState.open && (fileEditorState.dirty || fileEditorState.saving ||
        (state.selected.fromHint && fileEditorState.file === state.selected.file)))) clearFilePreview();
  } else if (state.selected && diffSigFor(state.selected.file) !== shownDiffSig) {
    // Re-open the selected file's diff only when something about IT changed. This runs on
    // every poll and after every stage; re-fetching the open diff unconditionally meant
    // staging file A re-diffed whatever was open - megabytes of git output for a .asset.
    selectFile(
      state.selected.file,
      actualStageSide(state.selected.file, state.selected.staged),
      true
    );
  }
}

/** Is the given path still somewhere in the change lists (staged, unstaged, or new)? */
function fileStillListed(file) {
  const st = (state.overview && state.overview.status) || {};
  const has = (arr) => (arr || []).some((f) => (typeof f === 'string' ? f : f.path) === file);
  return has(st.staged) || has(st.unstaged) || has(st.untracked) || has(st.conflicted) || has(st.markerConflicts || []);
}

/** Forget the selected file and empty the pane it was drawn in. */
function clearFilePreview() {
  // This helper is called by status refreshes, Discard Undo and conflict actions. None of
  // those owns a typed editor buffer, so they may never erase it as a side effect.
  if (fileEditorState.open && (fileEditorState.dirty || fileEditorState.saving)) return false;
  fileSelectionSeq++;
  cancelSymbolNavigation();
  state.selected = null;
  shownDiffSig = null;
  aiHints.selection();
  if (fileEditorState.open) closeFileEditorSurface();
  clearDiffLineSelection(true);
  previewSeq++;   // cancel any preview still reading from disk
  painted = null; // and drop the "this file is already shown" memo
  const pane = $('diff');
  if (pane) cancelProgressiveDiff(pane);
  if (pane) pane.innerHTML = '';
  const head = $('diff-head');
  if (head) { head.textContent = ''; head.title = ''; }
  updateDiffModeBtn();
  return true;
}
// The signature of the diff currently on screen, so an unchanged one is not re-fetched.
let shownDiffSig = null;
/**
 * The same set, plus the .meta of anything in it that has one waiting to be staged.
 *
 * Unity writes a .meta beside every asset and the two belong together: a commit with the
 * sprite but not its .meta is one the next person has to fix. Staging is where that pairing
 * is obvious - you are saying "this change goes in" - so the .meta goes with it.
 *
 * Deliberately one-way. Unstaging is where you take something back out, often precisely to
 * split a commit, and a helpful hand pulling the .meta out with it would be undoing a
 * decision rather than following one. The stage direction guesses; the unstage direction
 * does exactly what it is told.
 */
function withMetaSiblings(files) {
  const st = (state.overview && state.overview.status) || {};
  const stageable = new Set([...(st.unstaged || []), ...(st.untracked || [])]
    .map((f) => (typeof f === 'string' ? f : f.path)));
  const out = new Set(files);
  for (const f of files) {
    if (f.endsWith('.meta')) continue; // its asset is not implied by it
    const meta = f + '.meta';
    if (stageable.has(meta)) out.add(meta);
  }
  return [...out];
}

let discardingRepo = null;
/** Restore the snapshot produced by git:discard while its short-lived token is valid. */
async function undoDiscard(repo, undoToken, force = false) {
  try {
    const res = await invoke('git:undoDiscard', { repo, undoToken, ...(force ? { force: true } : {}) });
    if (res && res.ok === false) {
      if (res.conflict && !res.unreadable && !force) {
        if (await confirmDialog(t('discard.undoConflictConfirm'), { danger: true, ok: t('discard.undo') })) {
          return undoDiscard(repo, undoToken, true);
        }
        return; // Cancellation never turns into a forced write.
      }
      toast(res.error || t('discard.undoFailed'), 'err');
      return;
    }
    toastCompleted(t('discard.restored'), res);
    if (repo === state.repo) {
      clearPicked();
      clearFilePreview();
      await refreshActive({ claim: true, statusOnly: true });
    }
  } catch {
    // invoke() already surfaces transport/main-process errors. Keep the action spent.
  }
}

function showDiscardUndo(repo, result, count) {
  const token = result && result.undoToken;
  const action = token ? {
    label: t('discard.undo'),
    labelKey: 'discard.undo',
    expiresAt: result.undoExpiresAt,
    run: () => undoDiscard(repo, token),
  } : null;
  toastCompleted(t('discard.done', { n: count }), result, action, {
    messageKey: 'discard.done', messageParams: { n: count },
  });
}

/** `file` may be one path or several - every action here works on a set. */
async function rowAction(action, file, opts = {}) {
  const files = Array.isArray(file) ? file : [file];
  const one = files[0];
  const many = files.length > 1 ? ` (${files.length} files)` : '';
  // Lock/Unlock: optimistic + background (feels instant), syncs via origin.
  if (action === 'claim') return runClaim(files, undefined, 'Locked ' + (many ? files.length + ' files' : one));
  // Full and Lite are the same claim with one flag flipped, so switching between them is
  // just re-claiming - no release in between, and nobody can slip in during the gap.
  if (action === 'full') return runClaim(files, true, 'Full Lock on ' + (many ? files.length + ' files' : one));
  if (action === 'lite') return runClaim(files, false, 'Back to Lite Lock - others may edit other lines');
  if (action === 'release') return runRelease('lock:release', files);
  if (action === 'wait') return queueAction('lock:enqueue', files);
  if (action === 'leave') return queueAction('lock:dequeue', files);
  if (action === 'handoff') {
    const c = (state.overview && state.overview.coordination) || {};
    return openHandoff(one, (c.waitersByPath || {})[one] || []);
  }
  if (action === 'discard' && !opts.confirmed) {
    const what = files.length > 1 ? `${files.length} ${t('unit.fileMany')}` : one;
    if (!(await confirmDialog(t('discard.confirm', { what }), { danger: true, ok: t('menu.discard') }))) return;
  }
  // Yours alone, and undone from the store in the sidebar whenever you like. Nothing on disk
  // is touched, which is the whole point - Discard would have deleted these.
  if (action === 'hide') {
    const res = await invoke('hidden:hide', { repo: state.repo, files });
    if (res && res.alreadyTracked && res.alreadyTracked.length) {
      // Said out loud rather than glossed over: an exclude rule cannot hide a file git
      // already has, so this one is hidden in the app and still in the repository.
      toast(t('hidden.tracked', { n: res.alreadyTracked.length }), 'warn');
    } else {
      toastCompleted(t('hidden.done', { n: files.length }), res);
    }
    clearPicked();
    await refreshActive({ claim: false });
    return;
  }
  if (action === 'gitignore') {
    if (!(await confirmDialog(t('gitignore.confirm', { what: many ? files.length + '' : one }),
      { ok: t('menu.gitignoreOk') }))) return;
    const res = await invoke('hidden:ignore', { repo: state.repo, files });
    if (!res || res.ok === false) { toast((res && res.error) || 'failed', 'err'); return; }
    if (res.notIgnored && res.notIgnored.length) {
      // git was asked and said no. Better a refusal that names the file than a rule that
      // looks right and does nothing - which is the failure this option was asked to avoid.
      toast(t('gitignore.notReally', { what: res.notIgnored.join(', ') }), 'err');
    } else if (res.untracked && res.untracked.length) {
      toast(t('gitignore.untracked', { n: res.untracked.length }), 'warn');
    } else {
      toastCompleted(t('gitignore.done', { n: files.length }), res);
    }
    clearPicked();
    await refreshActive({ claim: false });
    return;
  }
  await withBusy(async () => {
    if (action === 'stage') {
      await runStageFiles(files);
      return;
    }
    else if (action === 'discard') {
      const repo = state.repo;
      let res;
      discardingRepo = repo;
      try { res = await invoke('git:discard', { repo, files }); }
      finally { if (discardingRepo === repo) discardingRepo = null; }
      if (res && res.ok === false) {
        if (res.undoToken) {
          toast(t('discard.failedSaved'), 'err', {
            label: t('discard.undo'), labelKey: 'discard.undo', expiresAt: res.undoExpiresAt,
            run: () => undoDiscard(repo, res.undoToken),
          });
        } else toast(res.code === 'UNDO_MANIFEST_TOO_LARGE' ? t('discard.tooLarge') :
          res.stderr || res.error || 'discard failed', 'err');
        // Watcher refreshes were held back while it ran; show whatever it did change.
        refreshActive({ claim: false }).catch(() => {});
        return;
      }
      showDiscardUndo(repo, res, files.length);
    }
    else if (action === 'unstage') {
      await runUnstageFiles(files);
      return;
    }
    clearPicked();
    await refreshActive({ claim: true });
  });
}
/** Types worth looking at rather than reading. */
const PREVIEW_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
};

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * Show a binary file instead of printing it.
 *
 * A PNG rendered as a unified diff is several thousand lines of mojibake: it tells you
 * nothing, it is slow to lay out, and it buries the one thing you wanted - what the
 * picture looks like. Images, audio and video are shown; anything else binary says what it
 * is and how big, which is the whole of what text can honestly convey about it.
 *
 * Returns true when it took over the pane.
 */
/**
 * Which preview is allowed to paint.
 *
 * Selecting a file starts one, and the refresh that follows starts another for the same
 * file. Both clear the pane and both then await a read, so both appends land - which is
 * why the same picture appeared twice, one under the other. Only the newest may paint.
 */
let previewSeq = 0;
let fileSelectionSeq = 0;
// What the pane is showing now, and the file it was made from. Staging a file does not
// change one byte of it, but the refresh that follows asked for the whole thing again -
// read, base64-encoded, and pushed across to the renderer. On a 46 MB sound that is 286 ms
// of doing nothing, twice, for a click that moves a row from one list to the other. That is
// what "audio files are slow to stage" was.
let painted = null; // { repo, file, size, mtimeMs }

/** Larger files still play; only the drawing of their waveform is skipped. */
const WAVE_DECODE_LIMIT = 24 * 1024 * 1024;

/**
 * Audio as its waveform instead of the stock Chromium player: you can see where the sound
 * is, how loud it gets and where you are, and click anywhere to jump there. Decoding is
 * local; a format the browser cannot decode keeps a flat line and still plays if it can.
 */
function wavePlayer(src, base64) {
  const box = document.createElement('div'); box.className = 'wave-player';
  const audio = document.createElement('audio'); audio.src = src; audio.preload = 'metadata';
  const play = document.createElement('button'); play.type = 'button'; play.className = 'wave-play';
  play.setAttribute('aria-label', t('preview.play')); play.title = t('preview.play');
  const canvas = document.createElement('canvas'); canvas.className = 'wave-canvas';
  const row = document.createElement('div'); row.className = 'wave-row'; row.append(play, canvas);
  const time = document.createElement('div'); time.className = 'wave-time';
  const now = document.createElement('span'), total = document.createElement('span'); time.append(now, total);
  box.append(row, time, audio);
  const PLAY = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 2.5v11l9-5.5z"/></svg>';
  const PAUSE = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2.5h3v11H4zM9 2.5h3v11H9z"/></svg>';
  play.innerHTML = PLAY;
  let peaks = null;
  const clock = (s) => Number.isFinite(s) ? Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0') : '0:00';
  const draw = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const g = canvas.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const on = css.getPropertyValue('--accent').trim(), off = css.getPropertyValue('--line-2').trim();
    const bars = Math.max(16, Math.floor(w / 4));
    const at = audio.duration ? audio.currentTime / audio.duration : 0;
    for (let i = 0; i < bars; i++) {
      const v = peaks ? peaks[Math.floor(i * peaks.length / bars)] : 0.08;
      const bh = Math.max(2, v * h);
      g.fillStyle = i / bars < at ? on : off;
      g.fillRect(i * 4, (h - bh) / 2, 2.5, bh);
    }
  };
  const tick = () => { now.textContent = clock(audio.currentTime); draw(); };
  audio.addEventListener('loadedmetadata', () => { total.textContent = clock(audio.duration); tick(); });
  audio.addEventListener('timeupdate', tick);
  audio.addEventListener('play', () => { play.innerHTML = PAUSE; });
  audio.addEventListener('pause', () => { play.innerHTML = PLAY; });
  play.onclick = () => { if (audio.paused) audio.play().catch(() => {}); else audio.pause(); };
  canvas.onclick = (e) => {
    if (!audio.duration) return;
    const r = canvas.getBoundingClientRect();
    audio.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * audio.duration;
    tick();
  };
  now.textContent = '0:00';
  new ResizeObserver(draw).observe(canvas);
  if (base64 && base64.length * 0.75 <= WAVE_DECODE_LIMIT) (async () => {
    try {
      const raw = atob(base64), bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const buf = await ctx.decodeAudioData(bytes.buffer).finally(() => ctx.close().catch(() => {}));
      const data = buf.getChannelData(0), n = 360, step = Math.max(1, Math.floor(data.length / n));
      const out = new Float32Array(n); let max = 0;
      for (let i = 0; i < n; i++) {
        let m = 0;
        for (let j = i * step, end = Math.min(data.length, j + step); j < end; j += 4) { const a = Math.abs(data[j]); if (a > m) m = a; }
        out[i] = m; if (m > max) max = m;
      }
      peaks = max ? out.map((v) => v / max) : out;
      draw();
    } catch { /* undecodable here: the flat line stays */ }
  })();
  return box;
}

async function previewBinary(file) {
  const repo = state.repo;
  const ext = file.toLowerCase().split('.').pop();
  const mime = Object.hasOwn(PREVIEW_MIME, ext) ? PREVIEW_MIME[ext] : '';
  const pane = $('diff');
  if (!mime) return false;
  // Ask the cheap question first: a stat is free, and if nothing moved the picture already
  // on screen is the right one. Keyed on size AND mtime, so a file that really did change -
  // re-imported audio, an edited sprite - still repaints.
  const seq = ++previewSeq;
  const previous = painted;
  if (previous && previous.repo === repo && previous.file === file) {
    const st = await invoke('app:readFile', { path: absPath(file), statOnly: true }).catch(() => null);
    if (repo !== state.repo || seq !== previewSeq) return true;
    if (st && st.ok && st.size === previous.size && st.mtimeMs === previous.mtimeMs) return true;
  }
  painted = null; // whatever was there is about to be replaced
  pane.textContent = '';
  // A deleted file is not on disk. Reading it from HEAD shows the version being removed,
  // which is both the only thing there is to show and the thing worth seeing - you are
  // deciding whether to delete THAT picture. Asking the filesystem for it produced an
  // ENOENT toast and an empty pane.
  let r = await invoke('app:readFile', { path: absPath(file) }).catch(() => null);
  if (repo !== state.repo || seq !== previewSeq) return true;
  let deleted = false;
  if (!r || !r.ok) {
    const fromHead = await invoke('git:blobBase64', { repo, rev: 'HEAD', file }).catch(() => null);
    if (fromHead && fromHead.ok) { r = fromHead; deleted = true; }
  }
  if (!r || !r.ok) {
    if (repo !== state.repo || seq !== previewSeq) return true;
    // Centred, with the file's own icon and name. A line of grey text in the top-left
    // corner of an empty pane reads as something having gone wrong; this is the app
    // saying it chose not to load 65 MB, which is a different message.
    const name = file.split('/').pop();
    const kind = fileKind(name);
    pane.innerHTML =
      '<div class="bin-note centred">' +
        `<div class="bd-icon">${FICONS[kind] || FICONS.file}</div>` +
        `<div class="bd-title">${esc(r && r.tooBig ? t('preview.tooLarge') : t('preview.unreadable'))}</div>` +
        `<div class="bd-name">${esc(name)}</div>` +
        (r && r.tooBig && r.size ? `<div class="muted">${esc(fmtBytes(r.size))}</div>` : '') +
      '</div>';
    return true;
  }
  if (repo !== state.repo || seq !== previewSeq) return true;
  const src = `data:${mime};base64,${r.base64}`;
  const wrap = document.createElement('div');
  wrap.className = 'preview';
  // Declared before the image, because the image's onload writes into it.
  const meta = document.createElement('div');
  meta.className = 'preview-meta';
  // Say which version is on screen. Without it a deleted file looks like it is still there.
  meta.textContent = (deleted ? 'being deleted · ' : '') + fmtBytes(r.size);
  if (mime.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = src;
    // The checkerboard is behind the image, so transparency reads as transparency rather
    // than as whatever colour the theme happens to be.
    img.className = 'checker';
    img.onload = () => {
      meta.textContent = (deleted ? 'being deleted · ' : '') +
        `${img.naturalWidth} × ${img.naturalHeight} px · ${fmtBytes(r.size)}`;
    };
    wrap.appendChild(img);
  } else if (mime.startsWith('audio/')) {
    wrap.appendChild(wavePlayer(src, r.base64));
  } else {
    const v = document.createElement('video');
    v.controls = true; v.src = src;
    wrap.appendChild(v);
  }
  wrap.appendChild(meta);
  // A newer selection started while this one was reading: the pane is its, not ours.
  if (repo !== state.repo || seq !== previewSeq) return true;
  pane.textContent = '';
  pane.appendChild(wrap);
  // Remember what this was made from, so the next refresh can skip it. Not for a file read
  // out of HEAD: there is no working copy to compare a stat against.
  painted = deleted ? null : { repo, file, size: r.size, mtimeMs: r.mtimeMs };
  return true;
}

/** The actual list membership and status letters of a file. The selected row's old
 * `staged` flag cannot be the source of truth: Stage/Unstage moves the row before this
 * refresh runs, and keeping that old flag left the header chip and editor warning stale. */
function diffSigFor(file) {
  const st = (state.overview && state.overview.status) || {};
  const code = (list) => {
    const row = (list || []).find((f) => (typeof f === 'string' ? f : f.path) === file);
    return row ? ((typeof row === 'string' ? '?' : row.code) || '?') : '';
  };
  return `S:${code(st.staged)}|U:${code(st.unstaged)}|N:${(st.untracked || []).includes(file) ? '?' : ''}` +
    `|C:${(st.conflicted || []).includes(file) ? 'U' : ''}`;
}

/** Which side currently owns the only visible row. An MM file intentionally keeps the
 * side the person selected; a file that moved completely adopts its destination. */
function actualStageSide(file, fallback) {
  const st = (state.overview && state.overview.status) || {};
  const has = (list) => (list || []).some((f) => (typeof f === 'string' ? f : f.path) === file);
  const inStaged = has(st.staged);
  const inUnstaged = has(st.unstaged) || (st.untracked || []).includes(file);
  if (inStaged && !inUnstaged) return true;
  if (!inStaged && inUnstaged) return false;
  return !!fallback;
}

// Whether the right pane shows only the changed hunks or the whole file with the
// changes highlighted. Session-wide rather than per file: reading mode is a way of
// working, not a property of one path.
let diffFullMode = false;

// The editor always writes the working copy, even when the row being inspected is staged.
// Keeping this state outside `state.selected` matters: a status refresh may move the row
// between lists, but it must never make an unsaved buffer disappear.
const fileEditorState = {
  open: false,
  dirty: false,
  saving: false,
  repo: '',
  file: '',
  staged: false,
  snapshot: '',
  encoding: 'utf8',
  bom: false,
  eol: '\n',
  size: 0,
};
let fileEditorSeq = 0;
let fileEditorStatusTimer = 0;
let fileEditorBufferRevision = 0;

// The textarea owns editing, selection, undo and the exact Save payload. This small mirror
// owns only paint. It keeps line offsets rather than one string/DOM node per line and draws
// a viewport-sized slice, so the 2 MiB / 50,000-line editor limit stays responsive.
const FILE_EDITOR_HIGHLIGHT_OVERSCAN = 4;
const FILE_EDITOR_HIGHLIGHT_MAX_CHARS = 512 * 1024;
const FILE_EDITOR_HIGHLIGHT_MAX_LINE_CHARS = 20000;
const FILE_EDITOR_HIGHLIGHT_MAX_TOKENS = 20000;
const FILE_EDITOR_HIGHLIGHT_MAX_STYLED_TOKENS = 2500;
const fileEditorHighlightState = {
  source: '',
  starts: [0],
  lang: '',
  frame: 0,
  rebuild: false,
  composing: false,
  maxLineChars: 0,
  revision: 0,
  paintedKey: '',
};
let fileEditorResizeObserver = null;

function rebuildFileEditorLineStarts(source) {
  const starts = [0];
  let lineStart = 0;
  let maxLineChars = 0;
  let newline = source.indexOf('\n');
  while (newline >= 0) {
    maxLineChars = Math.max(maxLineChars, newline - lineStart);
    starts.push(newline + 1);
    lineStart = newline + 1;
    newline = source.indexOf('\n', lineStart);
  }
  maxLineChars = Math.max(maxLineChars, source.length - lineStart);
  fileEditorHighlightState.source = source;
  fileEditorHighlightState.starts = starts;
  fileEditorHighlightState.maxLineChars = maxLineChars;
  fileEditorHighlightState.revision++;
  fileEditorHighlightState.paintedKey = '';
  fileEditorHighlightState.rebuild = false;
}

function resetFileEditorHighlight() {
  if (fileEditorHighlightState.frame) cancelAnimationFrame(fileEditorHighlightState.frame);
  fileEditorHighlightState.source = '';
  fileEditorHighlightState.starts = [0];
  fileEditorHighlightState.lang = '';
  fileEditorHighlightState.frame = 0;
  fileEditorHighlightState.rebuild = false;
  fileEditorHighlightState.composing = false;
  fileEditorHighlightState.maxLineChars = 0;
  fileEditorHighlightState.revision++;
  fileEditorHighlightState.paintedKey = '';
  const host = $('file-editor-code');
  const layer = $('file-editor-highlight');
  if (host) host.classList.remove('syntax-on');
  if (layer) {
    layer.replaceChildren();
    layer.style.transform = '';
    delete layer.dataset.firstLine;
    delete layer.dataset.renderedLines;
  }
}

function boundedFileEditorCodeHtml(line, lang, budget) {
  const plain = () => esc(line == null ? '' : line);
  if (budget.exhausted) return plain();
  const tokens = tokenize(String(line == null ? '' : line), lang, {
    maxTokens: FILE_EDITOR_HIGHLIGHT_MAX_TOKENS - budget.tokens,
    maxStyled: FILE_EDITOR_HIGHLIGHT_MAX_STYLED_TOKENS - budget.styled,
  });
  budget.tokens += tokens.classifiedCount;
  budget.styled += tokens.styledCount;
  // Keep the source visible, but stop classifying the plain remainder and later lines.
  // This applies the DOM budget during tokenization rather than allocating an unbounded
  // temporary token array and throwing it away afterwards.
  if (tokens.truncated) budget.exhausted = true;
  return tokens
    .map((token) => (token.t
      ? `<span class="tk-${token.t}">${esc(token.s)}</span>`
      : esc(token.s)))
    .join('');
}

function paintFileEditorHighlight() {
  fileEditorHighlightState.frame = 0;
  const host = $('file-editor-code');
  const layer = $('file-editor-highlight');
  const input = $('file-editor-text');
  if (!host || !layer || !input || !fileEditorState.open) return;
  const lang = langOf(fileEditorState.file);
  const value = input.value;
  fileEditorHighlightState.lang = lang;
  if (!lang) {
    // Unsupported formats stay a plain textarea and retain no duplicate line index.
    fileEditorHighlightState.source = '';
    fileEditorHighlightState.starts = [0];
    fileEditorHighlightState.maxLineChars = 0;
    fileEditorHighlightState.rebuild = false;
    fileEditorHighlightState.paintedKey = '';
    host.classList.remove('syntax-on');
    layer.replaceChildren();
    layer.style.transform = '';
    return;
  }
  if (fileEditorHighlightState.composing) {
    // IME can emit many intermediate input events. Rebuild once from the committed value.
    host.classList.remove('syntax-on');
    layer.replaceChildren();
    layer.style.transform = '';
    return;
  }
  if (value.length > FILE_EDITOR_HIGHLIGHT_MAX_CHARS) {
    // A generated/minified file must stay editable even when colouring it would not be.
    // Do not retain a second multi-megabyte string merely to decide that it is too large.
    fileEditorHighlightState.source = '';
    fileEditorHighlightState.starts = [0];
    fileEditorHighlightState.maxLineChars = value.length;
    fileEditorHighlightState.paintedKey = '';
  } else if (fileEditorHighlightState.rebuild || fileEditorHighlightState.source !== value) {
    rebuildFileEditorLineStarts(value);
  }
  const enabled = value.length <= FILE_EDITOR_HIGHLIGHT_MAX_CHARS &&
    fileEditorHighlightState.maxLineChars <= FILE_EDITOR_HIGHLIGHT_MAX_LINE_CHARS;
  host.classList.toggle('syntax-on', enabled);
  if (!enabled) {
    layer.replaceChildren();
    layer.style.transform = '';
    return;
  }
  const style = getComputedStyle(input);
  const fontSize = parseFloat(style.fontSize) || 12;
  const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.55;
  const first = Math.max(0,
    Math.floor(input.scrollTop / lineHeight) - FILE_EDITOR_HIGHLIGHT_OVERSCAN);
  const count = Math.max(1,
    Math.ceil(input.clientHeight / lineHeight) + FILE_EDITOR_HIGHLIGHT_OVERSCAN * 2);
  const last = Math.min(fileEditorHighlightState.starts.length, first + count);
  const paintedKey = `${fileEditorHighlightState.revision}:${lang}:${first}:${last}`;
  if (paintedKey !== fileEditorHighlightState.paintedKey) {
    const html = [];
    const budget = { tokens: 0, styled: 0, exhausted: false };
    for (let line = first; line < last; line++) {
      const start = fileEditorHighlightState.starts[line];
      const next = line + 1 < fileEditorHighlightState.starts.length
        ? fileEditorHighlightState.starts[line + 1] - 1
        : fileEditorHighlightState.source.length;
      const painted = boundedFileEditorCodeHtml(
        fileEditorHighlightState.source.slice(start, next), lang, budget);
      html.push(painted || '\u200b');
    }
    layer.innerHTML = html.join('\n');
    fileEditorHighlightState.paintedKey = paintedKey;
  }
  // The layer already owns the same padding as the textarea. Translate only the scroll and
  // the omitted leading lines; adding the padding again would make the two carets drift.
  layer.style.transform = `translate(${-input.scrollLeft}px, ${first * lineHeight - input.scrollTop}px)`;
  layer.dataset.firstLine = String(first + 1);
  layer.dataset.renderedLines = String(Math.max(0, last - first));
}

function scheduleFileEditorHighlight(contentChanged = false) {
  if (contentChanged) fileEditorHighlightState.rebuild = true;
  if (!fileEditorState.open || fileEditorHighlightState.frame) return;
  fileEditorHighlightState.frame = requestAnimationFrame(paintFileEditorHighlight);
}

function selectedChangeCode(file, staged) {
  const status = (state.overview && state.overview.status) || {};
  const list = staged ? (status.staged || []) : (status.unstaged || []);
  const row = list.find((f) => (typeof f === 'string' ? f : f.path) === file);
  return row && typeof row !== 'string' ? row.code : '';
}

function selectedCanEdit() {
  if (!state.selected || state.view !== 'changes') return false;
  const file = state.selected.file;
  const conflicted = (state.overview && state.overview.status.conflicted) || [];
  if (conflicted.includes(file)) return false;
  // A deleted row has no working file. Added/untracked files and staged files do.
  return selectedChangeCode(file, state.selected.staged) !== 'D';
}

function paintDiffHead(file, staged) {
  const head = $('diff-head');
  if (!head) return;
  head.textContent = '';
  head.title = file || '';
  if (!file) return;
  const pathBox = document.createElement('span');
  pathBox.className = 'diff-path';
  if (staged) {
    const chip = document.createElement('span');
    chip.className = 'diff-stage-chip';
    chip.textContent = t('diff.stagedChip');
    pathBox.appendChild(chip);
  }
  const slash = file.lastIndexOf('/');
  if (slash >= 0) {
    const dir = document.createElement('span');
    dir.className = 'diff-file-dir';
    dir.textContent = file.slice(0, slash + 1);
    pathBox.appendChild(dir);
  }
  const name = document.createElement('strong');
  name.className = 'diff-file-name';
  name.textContent = file.slice(slash + 1);
  pathBox.appendChild(name);
  head.appendChild(pathBox);
}

function editorReasonText(reason) {
  const key = {
    binary: 'editor.binary',
    'too-large': 'editor.tooLarge',
    too_large: 'editor.tooLarge',
    'too-many-lines': 'editor.tooLarge',
    'unsupported-encoding': 'editor.encodingUnsupported',
    encoding: 'editor.encodingUnsupported',
    invalid_utf8: 'editor.encodingUnsupported',
    'mixed-newlines': 'editor.mixedNewlines',
    missing: 'editor.missing',
    not_file: 'editor.missing',
    symlink: 'editor.symlink',
  }[String(reason || '').toLowerCase()] || 'editor.unavailable';
  return t(key);
}

function paintFileEditorMeta() {
  if (!fileEditorState.open) return;
  const staged = fileEditorState.staged ? t('editor.stagedWarning') : '';
  $('file-editor-flags').textContent = staged;
  const encoding = fileEditorState.encoding === 'utf8-bom' || fileEditorState.bom ? 'UTF-8 BOM' :
    String(fileEditorState.encoding || 'utf8').toUpperCase();
  const eol = fileEditorState.eol === '\r\n' ? 'CRLF' : fileEditorState.eol === '\r' ? 'CR' : 'LF';
  $('file-editor-format').textContent = `${encoding} · ${eol} · ${fmtBytes(fileEditorState.size)}`;
}

function scheduleFileEditorStatus() {
  clearTimeout(fileEditorStatusTimer);
  // Cursor accounting is linear in the caret position. Debounce it until typing pauses and
  // scan the textarea in place, without allocating a multi-megabyte prefix on every key.
  fileEditorStatusTimer = setTimeout(() => {
    fileEditorStatusTimer = 0;
    if (!fileEditorState.open) return;
    const input = $('file-editor-text');
    const value = input.value;
    const at = input.selectionStart || 0;
    let line = 1;
    let lastBreak = -1;
    for (let i = 0; i < at; i++) {
      if (value.charCodeAt(i) === 10) { line++; lastBreak = i; }
    }
    const col = at - lastBreak;
    $('file-editor-position').textContent = t('editor.position', { line, col });
  }, 80);
}

function closeFileEditorSurface() {
  fileEditorSeq++;
  cancelSymbolNavigation();
  clearTimeout(fileEditorStatusTimer);
  fileEditorStatusTimer = 0;
  fileEditorState.open = false;
  fileEditorState.dirty = false;
  fileEditorState.saving = false;
  fileEditorBufferRevision++;
  fileEditorState.repo = '';
  fileEditorState.file = '';
  fileEditorState.snapshot = '';
  // Drop large Unity YAML strings promptly rather than retaining them behind a hidden pane.
  const input = $('file-editor-text');
  if (input) { input.value = ''; input.disabled = false; }
  resetFileEditorHighlight();
  const save = $('file-editor-save');
  if (save) { save.disabled = true; save.textContent = t('editor.save'); }
  const cancel = $('file-editor-cancel');
  if (cancel) cancel.disabled = false;
  const edit = $('diff-edit');
  if (edit) edit.disabled = false;
  $('file-editor').classList.add('hidden');
  $('diff').classList.remove('hidden');
  $('file-editor-dirty').classList.add('hidden');
  updateDiffModeBtn();
}

async function mayLeaveFileEditor(nextFile, nextRepo = state.repo) {
  if (!fileEditorState.open) return true;
  if (fileEditorState.file === nextFile && fileEditorState.repo === nextRepo) return true;
  if (fileEditorState.saving) {
    toast(t('editor.waitForSave'), 'warn');
    return false;
  }
  if (fileEditorState.dirty && !(await confirmDialog(t('editor.discardPrompt', { file: fileEditorState.file }), {
    danger: true,
    ok: t('editor.discardEdits'),
  }))) return false;
  closeFileEditorSurface();
  return true;
}

async function openFileEditor() {
  if (fileEditorState.open) return;
  const selected = state.selected && { ...state.selected };
  const repo = state.repo;
  if (!selected || !selectedCanEdit()) return;
  const seq = ++fileEditorSeq;
  const editButton = $('diff-edit');
  editButton.disabled = true;
  editButton.textContent = t('editor.loading');
  try {
    const result = await invoke('git:readWorkingFile', { repo, file: selected.file });
    if (seq !== fileEditorSeq || repo !== state.repo || !state.selected || state.selected.file !== selected.file) return;
    if (!result || result.editable === false) {
      toast(editorReasonText(result && (result.reason || result.code)), 'warn');
      return;
    }
    Object.assign(fileEditorState, {
      open: true,
      dirty: false,
      saving: false,
      repo,
      file: selected.file,
      staged: !!selected.staged,
      snapshot: result.snapshot || result.token || '',
      encoding: result.encoding || 'utf8',
      bom: result.bom === true,
      eol: result.eol || '\n',
      size: Number(result.size) || 0,
    });
    const input = $('file-editor-text');
    input.value = result.text || '';
    fileEditorBufferRevision++;
    input.disabled = false;
    $('file-editor-save').disabled = true;
    $('file-editor-save').textContent = t('editor.save');
    $('diff').classList.add('hidden');
    $('diff-line-actions').classList.add('hidden');
    $('file-editor').classList.remove('hidden');
    $('file-editor-dirty').classList.add('hidden');
    paintFileEditorMeta();
    updateDiffModeBtn();
    scheduleFileEditorStatus();
    scheduleFileEditorHighlight(true);
    input.focus();
  } catch {
    // invoke() already surfaced the main-process error.
  } finally {
    if (seq === fileEditorSeq) {
      editButton.disabled = false;
      updateDiffModeBtn();
    }
  }
}

async function reloadFileEditor() {
  if (!fileEditorState.open) return;
  if (fileEditorState.dirty && !(await confirmDialog(t('editor.reloadPrompt'), {
    danger: true,
    ok: t('editor.reload'),
  }))) return;
  closeFileEditorSurface();
  await openFileEditor();
}

async function saveFileEditor() {
  if (!fileEditorState.open || fileEditorState.saving || !fileEditorState.dirty) return;
  const seq = fileEditorSeq;
  const repo = fileEditorState.repo;
  const file = fileEditorState.file;
  const input = $('file-editor-text');
  fileEditorState.saving = true;
  input.disabled = true;
  $('file-editor-save').disabled = true;
  $('file-editor-cancel').disabled = true;
  $('diff-edit').disabled = true;
  $('file-editor-save').textContent = t('editor.saving');
  try {
    const result = await invoke('git:writeWorkingFile', {
      repo,
      file,
      text: input.value,
      expectedSnapshot: fileEditorState.snapshot,
    });
    if (seq !== fileEditorSeq || !fileEditorState.open) return;
    if (!result || result.ok === false) {
      if (result && (result.conflict || result.stale || result.code === 'STALE_FILE')) {
        toast(t('editor.stale'), 'warn', {
          label: t('editor.reload'),
          labelKey: 'editor.reload',
          run: () => reloadFileEditor(),
        }, { messageKey: 'editor.stale' });
      } else if (result && result.blocked && result.blocked.length) {
        const owner = result.blocked[0].owner || t('editor.someone');
        toast(t('editor.locked', { owner }), 'warn');
      } else if (result && result.code === 'LOCK_CHECK_FAILED') {
        toast(t('editor.lockCheckFailed'), 'err');
      } else {
        // Main returns stable reasons in English for API callers; the person sees the same
        // localized explanations on Save that they see when opening an unsupported file.
        toast(result && result.reason ? editorReasonText(result.reason) : t('editor.saveFailed'), 'err');
      }
      return;
    }
    fileEditorState.snapshot = result.snapshot || fileEditorState.snapshot;
    fileEditorState.size = Number(result.size) || new Blob([input.value]).size;
    fileEditorState.dirty = false;
    $('file-editor-dirty').classList.add('hidden');
    paintFileEditorMeta();
    // M -> M has the same status signature, so force the next diff to be read from the
    // new bytes instead of trusting the status-letter cache.
    shownDiffSig = null;
    toastCompleted(result.written === false ? t('editor.noChanges') : t('editor.saved'), result);
    await refreshActive({ claim: true, statusOnly: true });
  } catch {
    // invoke() already reported transport / filesystem failures.
  } finally {
    if (seq === fileEditorSeq && fileEditorState.open) {
      fileEditorState.saving = false;
      input.disabled = false;
      $('file-editor-cancel').disabled = false;
      $('diff-edit').disabled = false;
      $('file-editor-save').disabled = !fileEditorState.dirty;
      $('file-editor-save').textContent = t('editor.save');
      input.focus();
    }
  }
}

async function cancelFileEditor() {
  if (!fileEditorState.open) return;
  const file = fileEditorState.file;
  const staged = state.selected ? state.selected.staged : fileEditorState.staged;
  if (fileEditorState.dirty && !(await confirmDialog(t('editor.discardPrompt', { file }), {
    danger: true,
    ok: t('editor.discardEdits'),
  }))) return;
  closeFileEditorSurface();
  if (state.selected && state.selected.file === file) await selectFile(file, staged, true);
  const edit = $('diff-edit');
  if (edit && !edit.classList.contains('hidden')) edit.focus();
}

function updateDiffModeBtn() {
  const b = $('diff-mode');
  const edit = $('diff-edit');
  if (!b || !edit) return;
  b.classList.toggle('hidden', !state.selected || fileEditorState.open);
  b.classList.toggle('active', diffFullMode);
  b.setAttribute('aria-pressed', diffFullMode ? 'true' : 'false');
  const canEdit = selectedCanEdit();
  edit.classList.toggle('hidden', !canEdit);
  edit.classList.toggle('active', fileEditorState.open);
  edit.setAttribute('aria-pressed', fileEditorState.open ? 'true' : 'false');
  edit.textContent = t(fileEditorState.open ? 'editor.editing' : 'editor.edit');
}

/**
 * The whole file with its changes highlighted.
 *
 * Reading past three thousand lines in a diff pane is not reading - past that the
 * honest offer is the real editor, so the pane says how long the file is and opens
 * the folder instead. Below it, the wait is a moment, and the placeholder covers it.
 */
async function renderFullFile(file, staged) {
  const repo = state.repo, selection = state.selected;
  const pane = $('diff');
  pane.innerHTML = '<div class="bin-note centred"><div class="bd-title">' +
    esc(t('diff.loadingFull')) + '</div></div>';
  const d = await invoke('git:fullFile', { repo, file, staged }).catch(() => null);
  // A slow answer must not paint over whatever the user selected meanwhile.
  if (repo !== state.repo || selection !== state.selected || !selection || selection.file !== file || selection.staged !== staged) return;
  if (!d) { pane.textContent = ''; return; }
  if (d.refused) {
    pane.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'bin-note centred';
    box.innerHTML =
      '<div class="bd-title">' + esc(t('diff.tooLong', { n: d.lines })) + '</div>' +
      '<div class="bd-name">' + esc(file.split('/').pop()) + '</div>' +
      '<div class="muted">' + esc(t('diff.tooLongHint')) + '</div>';
    const btn = document.createElement('button');
    btn.textContent = t('menu.showInExplorer');
    btn.onclick = () => invoke('app:reveal', { path: absPath(file) }).catch(() => {});
    box.appendChild(btn);
    pane.appendChild(box);
    return;
  }
  // No hunk buttons here: a hunk whose context is the entire file IS the entire file,
  // and a button that quietly stages everything is not a hunk button.
  renderDiff(pane, d.text, null);
}
/**
 * The choice a conflicted file actually needs: whose copy wins.
 *
 * Both sides are offered by name rather than by git's --ours/--theirs, because those swap
 * meaning during a rebase and a button that hands back the opposite side is how work gets
 * destroyed. The mapping is done in the main process, which knows what operation is running.
 *
 * The difference between the two sides is drawn underneath, so the decision is made looking at
 * what actually differs instead of from the file name.
 */
async function renderConflictPane(file) {
  const repo = state.repo, selection = state.selected;
  const pane = $('diff');
  pane.innerHTML = '';
  const info = await invoke('git:conflictInfo', { repo, file }).catch(() => null);
  if (repo !== state.repo || selection !== state.selected) return;
  if (!info || !info.ok) { pane.textContent = t('conflict.gone'); return; }

  const box = document.createElement('div');
  box.className = 'conflict-pane';
  const side = (which, label, gone) =>
    '<button class="cf-side" data-side="' + which + '"' + (gone ? ' data-gone="1"' : '') + '>' +
      '<b>' + esc(label) + '</b>' +
      '<span>' + esc(gone ? t('conflict.deletedThere') : t('conflict.keepWhole')) + '</span>' +
    '</button>';
  // Offered only when both sides merely added code (checked in the main process): the
  // usual "two new methods in the same spot" conflict, where the answer is to keep both.
  const names = list => list.slice(0, 4).join(', ') + (list.length > 4 ? ' +' + (list.length - 4) : '');
  const both = info.both ? { mine: names(info.both.mine), server: names(info.both.server) } : null;
  box.innerHTML =
    '<div class="cf-head"><b>' + esc(t('conflict.title')) + '</b>' +
      '<span>' + esc(t(info.rebase ? 'conflict.duringRebase' : info.stash ? 'conflict.duringStash' : 'conflict.duringMerge')) + '</span></div>' +
    '<div class="cf-sides">' +
      (both ? '<button class="cf-side" data-side="both"><b>' + esc(t('conflict.both')) + '</b>' +
        '<span>' + esc(t('conflict.bothDetail', both)) + '</span></button>' : '') +
      side('mine', t('conflict.mine'), info.mineDeleted) +
      side('server', t('conflict.server'), info.serverDeleted) +
    '</div>' +
    '<div class="cf-note">' + esc(t('conflict.note')) + '</div>';
  pane.appendChild(box);

  for (const b of box.querySelectorAll('.cf-side')) {
    b.onclick = async () => {
      const which = b.dataset.side;
      // Taking a side throws the other one away, and there is no undo once the index is
      // rewritten - so it is confirmed, naming which side is being kept.
      const label = which === 'mine' ? t('conflict.mine') : t('conflict.server');
      const question = which === 'both' ? t('conflict.bothConfirm', { ...both, file }) : t('conflict.confirm', { side: label, file });
      if (!(await confirmDialog(question, { danger: which !== 'both' }))) return;
      if (repo !== state.repo || selection !== state.selected) return;
      const r = await invoke('git:resolveConflict', { repo, file, side: which });
      if (!r || r.ok === false) { toast((r && r.error) || t('conflict.failed'), 'err'); return; }
      if (repo !== state.repo || selection !== state.selected) return;
      toastCompleted(which === 'both' ? t('conflict.bothResolved') : t('conflict.resolved', { side: label }), r);
      clearFilePreview();
      await refreshActive();
    };
  }

  // The two sides, side by side, under the buttons.
  if (info.tooBig) {
    const big = document.createElement('div');
    big.className = 'bin-note';
    big.textContent = t('conflict.tooBig', { n: fmtBytes(info.bytes) });
    pane.appendChild(big);
  } else if (info.text) {
    const host = document.createElement('div');
    pane.appendChild(host);
    renderSplitDiff(host, info.text);
  }
}

async function selectFile(file, staged, keep) {
  const repo = state.repo;
  const selectionSeq = ++fileSelectionSeq;
  if (!(await mayLeaveFileEditor(file, repo))) {
    if (selectionSeq !== fileSelectionSeq || repo !== state.repo) return false;
    // pickFile() updates the multi-selection before the async leave check. Put the visible
    // selection back on the buffer that stayed open when the user chose Cancel.
    clearPicked();
    bucket(fileEditorState.staged).add(fileEditorState.file);
    paintChangeSelection();
    return false;
  }
  if (selectionSeq !== fileSelectionSeq || repo !== state.repo) return false;
  state.selected = { file, staged };
  aiHints.selection();
  // Record what is now on screen, so the poll's renderChanges leaves it alone until this
  // file's own status changes. Set here rather than only in renderChanges so a click and a
  // background refresh cannot both draw the same diff.
  shownDiffSig = diffSigFor(file);
  if (!keep) paintChangeSelection();
  paintDiffHead(file, staged);
  updateDiffModeBtn();
  // Both Stage and Unstage rows refer to the same working file. Keep an open editor alive
  // if the row moves, and only update the explanatory staged warning.
  if (fileEditorState.open && fileEditorState.repo === repo && fileEditorState.file === file) {
    fileEditorState.staged = !!staged;
    paintFileEditorMeta();
    return true;
  }
  // Every preview mode reuses the same pane. Drop a selection before an await so a click
  // cannot apply lines from the previous file while the next preview is loading.
  clearDiffLineSelection(true);
  // A conflicted file gets a decision, not a diff. Until now the only way out of one was
  // Discard, which silently means "take the server's copy and lose mine" - the destructive
  // choice, offered as if it were the only one.
  const conflicted = (state.overview && state.overview.status.conflicted) || [];
  if (conflicted.includes(file)) return renderConflictPane(file);
  if (await previewBinary(file)) return;
  if (selectionSeq !== fileSelectionSeq || repo !== state.repo) return;
  // Untracked files aside: their ordinary view is already the whole file.
  const isUntrackedRow = !staged && (state.overview && state.overview.status.untracked || []).includes(file);
  if (diffFullMode && !isUntrackedRow) return renderFullFile(file, staged);
  const d = await invoke('git:diff', { repo, file, staged });
  if (selectionSeq !== fileSelectionSeq || repo !== state.repo || !state.selected || state.selected.file !== file || state.selected.staged !== staged) return;
  // Too big to be worth drawing unasked. A Unity .asset with a texture inside it is
  // megabytes of "0000000..." - not an answer to "what changed here", just a slower way
  // of not answering. Offered rather than imposed: the button is there for the rare
  // occasion when somebody does want to look.
  if (d.truncated) {
    const pane = $('diff');
    pane.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'bin-note big-diff';
    box.innerHTML =
      `<div class="bd-title">This change is ${esc(fmtBytes(d.bytes))} of diff - too large to draw.</div>` +
      '<div class="muted">In a file like this it is mostly embedded data, not lines anybody wrote.</div>';
    const btn = document.createElement('button');
    btn.textContent = 'Load it anyway';
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = 'Loading…';
      const whole = await invoke('git:diff', { repo, file, staged, full: true }).catch(() => null);
      if (whole && selectionSeq === fileSelectionSeq && repo === state.repo) renderDiff(pane, whole.text, null);
    };
    box.appendChild(btn);
    pane.appendChild(box);
    return;
  }
  const lineSelection = !d.untracked && !/^(?:new file mode|deleted file mode|Binary files)/m.test(d.text)
    ? { repo, file, staged, text: d.text }
    : null;
  const hunkAction = d.untracked
    ? null
    : {
        label: t(staged ? 'diff.unstageHunk' : 'diff.stageHunk'),
        i18nKey: staged ? 'diff.unstageHunk' : 'diff.stageHunk',
        fn: (i) => applyHunk(file, staged, i, repo),
        lineSelection,
      };
  // Only somebody ELSE's claim is worth drawing here: our own lines are not a collision.
  const lk = lockFor(file);
  const theirs = lk && lk.owner && (lk.state === 'lines' || lk.state === 'busy') && lk.regions
    ? { owner: lk.owner, regions: lk.regions }
    : null;
  renderDiff($('diff'), d.untracked ? d.text.split('\n').map((l) => '+' + l).join('\n') : d.text, hunkAction, theirs);
}

/** Split a file diff into its header (before first @@) and individual hunks. */
function splitDiff(text) {
  const lines = text.split('\n');
  const hi = lines.findIndex((l) => l.startsWith('@@'));
  if (hi < 0) return { header: '', hunks: [] };
  const header = lines.slice(0, hi).join('\n');
  const hunks = [];
  let cur = null;
  for (let i = hi; i < lines.length; i++) {
    if (lines[i].startsWith('@@')) { if (cur) hunks.push(cur); cur = [lines[i]]; }
    else if (cur) cur.push(lines[i]);
  }
  if (cur) hunks.push(cur);
  return { header, hunks: hunks.map((h) => h.join('\n')) };
}

// Line selection belongs only to the live Local Changes diff. Commit diffs and plain/full
// file previews share renderDiff(), so the context is explicit instead of inferred later.
const diffLineSelection = {
  enabled: false,
  repo: null,
  file: null,
  staged: false,
  text: '',
  selected: new Set(),
  anchor: null,
  dragging: false,
  dragValue: true,
};

function clearDiffLineSelection(disable = false) {
  diffLineSelection.selected.clear();
  diffLineSelection.anchor = null;
  diffLineSelection.dragging = false;
  if (disable) {
    diffLineSelection.enabled = false;
    diffLineSelection.repo = null;
    diffLineSelection.file = null;
    diffLineSelection.text = '';
  }
  const pane = $('diff');
  if (pane) {
    pane.classList.toggle('line-select-enabled', diffLineSelection.enabled);
    for (const line of pane.querySelectorAll('.line-picked')) line.classList.remove('line-picked');
  }
  updateDiffLineActionBar();
}

function configureDiffLineSelection(info) {
  clearDiffLineSelection(true);
  if (!info) return;
  diffLineSelection.enabled = true;
  diffLineSelection.repo = info.repo;
  diffLineSelection.file = info.file;
  diffLineSelection.staged = !!info.staged;
  diffLineSelection.text = info.text || '';
  const pane = $('diff');
  if (pane) pane.classList.add('line-select-enabled');
}

function updateDiffLineActionBar() {
  const bar = $('diff-line-actions');
  const count = diffLineSelection.selected.size;
  if (!bar) return;
  bar.classList.toggle('hidden', !diffLineSelection.enabled || count === 0);
  if (!count) return;
  $('diff-line-count').textContent = t('diff.selectedLines', { n: count });
  $('diff-lines-apply').textContent = t(diffLineSelection.staged ? 'diff.unstageLines' : 'diff.stageLines', { n: count });
}

function setDiffLinePicked(line, picked) {
  if (!line) return;
  const key = line.dataset.selectionKey;
  if (!key) return;
  if (picked) diffLineSelection.selected.add(key);
  else diffLineSelection.selected.delete(key);
  line.classList.toggle('line-picked', picked);
}

function selectDiffLineRange(fromKey, toKey, additive) {
  const lines = [...$('diff').querySelectorAll('.diff-selectable')];
  const a = lines.findIndex((line) => line.dataset.selectionKey === fromKey);
  const b = lines.findIndex((line) => line.dataset.selectionKey === toKey);
  if (a < 0 || b < 0) return;
  if (!additive) {
    diffLineSelection.selected.clear();
    for (const line of lines) line.classList.remove('line-picked');
  }
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  for (let i = lo; i <= hi; i++) setDiffLinePicked(lines[i], true);
}

async function applySelectedDiffLines(saved = null) {
  if (!saved && (!diffLineSelection.enabled || !diffLineSelection.selected.size)) return;
  const operation = saved || {
    repo: diffLineSelection.repo,
    file: diffLineSelection.file,
    staged: diffLineSelection.staged,
    selections: [...diffLineSelection.selected],
    diff: diffLineSelection.text,
  };
  const { repo, file, staged, selections, diff } = operation;
  if (!repo || repo !== state.repo) return false;
  const count = selections.length;
  await withBusy(async () => {
    // Main owns patch construction and git apply. Besides keeping filesystem mutation out
    // of the renderer, this makes a stale on-screen diff fail atomically instead of ever
    // applying a best-effort client patch to a file that changed underneath it.
    const res = await invoke('git:applyLines', {
      repo,
      file,
      diff,
      selections,
      reverse: staged,
    });
    if (res && res.ok === false) {
      showGitFailure(res, () => retryInRepository(repo, () => applySelectedDiffLines(operation)), { repo });
      return;
    }
    if (repo !== state.repo) return;
    if (reportStageBlocked(res)) return;
    const appliedCount = Number(res && res.selectedCount) || count;
    toastCompleted(t(staged ? 'diff.unstagedLines' : 'diff.stagedLines', { n: appliedCount }), res);
    queueStageMoveHighlight(!staged, [file]);
    clearDiffLineSelection();
    await refreshActive({ claim: false, statusOnly: true });
    if (repo === state.repo && state.selected && state.selected.file === file) {
      await selectFile(file, actualStageSide(file, staged), true);
    }
  });
}

/** One delegated pointer stream for every line, including lines added by later renders. */
function wireDiffLineSelection() {
  const pane = $('diff');
  pane.addEventListener('pointerdown', (e) => {
    if (!diffLineSelection.enabled || e.button !== 0 || e.target.closest('.hint-mark')) return;
    // Ctrl/Cmd+click on a method is navigation, even when the token sits on a stageable
    // +/- line. Do not consume its pointerdown as additive line selection.
    if ((e.ctrlKey || e.metaKey) && e.target.closest('.tk-fn[data-symbol]')) return;
    const line = e.target.closest('.diff-selectable');
    if (!line || !pane.contains(line)) return;
    e.preventDefault();
    const key = line.dataset.selectionKey;
    const additive = e.ctrlKey || e.metaKey;
    if (e.shiftKey && diffLineSelection.anchor) {
      selectDiffLineRange(diffLineSelection.anchor, key, additive);
      diffLineSelection.dragging = false;
    } else if (additive) {
      const next = !diffLineSelection.selected.has(key);
      setDiffLinePicked(line, next);
      diffLineSelection.dragValue = next;
      diffLineSelection.dragging = true;
      diffLineSelection.anchor = key;
    } else {
      diffLineSelection.selected.clear();
      for (const old of pane.querySelectorAll('.line-picked')) old.classList.remove('line-picked');
      setDiffLinePicked(line, true);
      diffLineSelection.dragValue = true;
      diffLineSelection.dragging = true;
      diffLineSelection.anchor = key;
    }
    updateDiffLineActionBar();
  });
  pane.addEventListener('pointerover', (e) => {
    if (!diffLineSelection.dragging || !(e.buttons & 1)) return;
    const line = e.target.closest('.diff-selectable');
    if (!line || !pane.contains(line)) return;
    setDiffLinePicked(line, diffLineSelection.dragValue);
    updateDiffLineActionBar();
  });
  window.addEventListener('pointerup', () => { diffLineSelection.dragging = false; });
  $('diff-lines-clear').onclick = () => clearDiffLineSelection();
  $('diff-lines-apply').onclick = () => { applySelectedDiffLines().catch(() => {}); };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && diffLineSelection.selected.size) clearDiffLineSelection();
  });
}

async function applyHunk(file, staged, idx, targetRepo = state.repo) {
  const repo = targetRepo;
  if (!repo || repo !== state.repo) return false;
  const d = await invoke('git:diff', { repo, file, staged });
  const { header, hunks } = splitDiff(d.text);
  if (!hunks[idx]) return;
  const patch = header + '\n' + hunks[idx] + '\n';
  await withBusy(async () => {
    const res = await invoke('git:apply', { repo, patch, reverse: staged });
    // Staging one hunk of a file somebody else holds is still staging it.
    if (res && res.ok === false) {
      showGitFailure(res, () => retryInRepository(repo, () => applyHunk(file, staged, idx, repo)), { repo });
      return;
    }
    if (repo !== state.repo) return;
    if (reportStageBlocked(res)) return;
    toastCompleted(t(staged ? 'unstage.hunkDone' : 'stage.hunkDone'), res);
    queueStageMoveHighlight(!staged, [file]);
    await refreshActive({ claim: false, statusOnly: true });
    if (repo === state.repo && state.selected && state.selected.file === file) {
      await selectFile(file, actualStageSide(file, staged), true);
    }
  });
}

// ---- Diff ----------------------------------------------------------------
const DIFF_LINE_CAP = 4000;
const DIFF_MAX_LINE_CHARS = 20000;
const DIFF_MAX_STYLED_TOKENS = 40000;
/** Count omitted lines without allocating an array for every newline of a generated file. */
function previewLines(text, limit = DIFF_LINE_CAP) {
  const source = String(text);
  const lines = [];
  let start = 0, end, count = 0;
  do {
    end = source.indexOf('\n', start);
    if (count < limit) lines.push(source.slice(start, end < 0 ? source.length : end));
    count++;
    start = end + 1;
  } while (end >= 0);
  return { lines, omitted: Math.max(0, count - lines.length) };
}

function diffCodeTokens(line, lang, budget) {
  // Generated/minified lines remain completely readable/copyable, but cannot create a
  // DOM node per token. Normal source keeps its colouring and Ctrl+click method markers.
  if (line.length > DIFF_MAX_LINE_CHARS || (budget && budget.styled >= DIFF_MAX_STYLED_TOKENS)) {
    return [{ t: '', s: line }];
  }
  const tokens = tokenize(line, lang, {
    maxTokens: 4000,
    maxStyled: Math.min(2000, DIFF_MAX_STYLED_TOKENS - (budget ? budget.styled : 0)),
  });
  if (budget) budget.styled += tokens.styledCount;
  return tokens;
}
/** File contents, NOT a diff: no +/- colouring, and honest wording when truncated. */
function renderPlain(container, text) {
  cancelProgressiveDiff(container);
  container.innerHTML = '';
  const { lines, omitted } = previewLines(text);
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const span = document.createElement('span');
    span.className = 'ln';
    span.textContent = line || ' ';
    frag.appendChild(span);
  }
  if (omitted) {
    const more = document.createElement('span');
    more.className = 'ln meta';
    more.textContent = t('preview.omittedLines', { n: omitted });
    frag.appendChild(more);
  }
  container.appendChild(frag);
}

/**
 * Where somebody else is working, drawn on the diff itself.
 *
 * A badge on the file row says a teammate holds lines 29-232. It does not say whether YOUR
 * change is one of them, and that is the only question worth answering before you keep
 * typing. The claim is marked down the gutter, and a line you changed inside it is marked
 * again, harder - that is a real collision, and it is the one thing here that should be
 * impossible to scroll past.
 *
 * Their ranges are recorded against the shared branch, so the OLD side of the diff is the
 * axis they belong on. An added line has no old number; it is judged at the position it is
 * being inserted into, which is where a collision would actually happen.
 */
function claimMatcher(claim) {
  const regions = (claim && claim.regions) || [];
  if (!regions.length) return null;
  return (n) => n != null && regions.some((r) => n >= r.s && n <= (r.e >= 1e9 ? Infinity : r.e));
}

// ---- Syntax colours ------------------------------------------------------
/**
 * Which colour scheme the code is painted in: the JetBrains one or the Visual Studio one.
 *
 * Not a re-implementation of either editor - the same words simply carry the colours a person
 * already reads without thinking, because they spend the day in that editor. The two disagree
 * about almost everything: JetBrains paints keywords orange and strings green, Visual Studio
 * paints keywords blue and strings brick. Neither is more correct; what matters is that the
 * diff stops looking foreign.
 */
function codeTheme() {
  return appCfg && appCfg.codeTheme === 'vs' ? 'vs' : 'jb';
}

async function setCodeTheme(v) {
  if (codeTheme() === v) return;
  appCfg = { ...appCfg, codeTheme: v };
  paintCodeThemeButtons();
  // All token colours inherit the body palette, including open hint cards.
  // Switching it needs neither a Git diff nor a fresh working-file read.
  invoke('app:setSettings', { codeTheme: v }).catch(() => {});
}

function paintCodeThemeButtons() {
  const v = codeTheme();
  const a = $('ct-jb');
  const b = $('ct-vs');
  if (!a || !b) return;
  a.classList.toggle('on', v === 'jb');
  b.classList.toggle('on', v === 'vs');
  a.setAttribute('aria-pressed', v === 'jb' ? 'true' : 'false');
  b.setAttribute('aria-pressed', v === 'vs' ? 'true' : 'false');
  document.body.dataset.codeTheme = v;
}

function wireCodeTheme() {
  $('ct-jb').onclick = () => setCodeTheme('jb');
  $('ct-vs').onclick = () => setCodeTheme('vs');
  paintCodeThemeButtons();
}

/** Words the C family treats as keywords. C# first, since that is what this project is. */
const KEYWORDS = new Set((
  'abstract as async await base bool break byte case catch char checked class const continue ' +
  'decimal default delegate do double dynamic else enum event explicit extern false finally ' +
  'fixed float for foreach get goto if implicit in int interface internal is lock long ' +
  'namespace new null object operator out override params private protected public readonly ' +
  'ref return sbyte sealed set short sizeof stackalloc static string struct switch this throw ' +
  'true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while ' +
  'yield record init required nameof when where select from let global partial value ' +
  'function let const export import default extends super typeof instanceof of'
).split(' '));

/** Which colouring rules a file gets, from its name alone. */
function langOf(file) {
  const ext = String(file || '').toLowerCase().split('.').pop();
  if (['cs', 'js', 'ts', 'tsx', 'jsx', 'java', 'cpp', 'c', 'h', 'hpp', 'shader', 'hlsl', 'glsl', 'go', 'rs'].includes(ext)) return 'c';
  if (['json', 'asset', 'unity', 'prefab', 'meta', 'mat', 'anim', 'controller', 'overridecontroller', 'yaml', 'yml'].includes(ext)) return 'data';
  return '';
}

/**
 * One line of code, split into coloured pieces.
 *
 * A tokeniser, not a parser: it reads left to right and never looks at another line. That is a
 * deliberate ceiling - a diff shows fragments, so a block comment opened above the first hunk
 * or a string spanning lines cannot be resolved from what is on screen, and guessing would
 * paint half a file the colour of a comment. Whatever it cannot classify stays plain, which
 * reads as ordinary code rather than as a mistake.
 */
function tokenize(line, lang, limits = null) {
  const out = [];
  let classified = 0;
  let styled = 0;
  let truncated = false;
  const maxTokens = limits && Number.isFinite(limits.maxTokens) ? Math.max(0, limits.maxTokens) : Infinity;
  const maxStyled = limits && Number.isFinite(limits.maxStyled) ? Math.max(0, limits.maxStyled) : Infinity;
  const finish = () => {
    out.classifiedCount = classified;
    out.styledCount = styled;
    out.truncated = truncated;
    return out;
  };
  if (!lang) {
    if (line) out.push({ t: '', s: line });
    classified = line ? 1 : 0;
    return finish();
  }
  let i = 0;
  const push = (t, start, end) => {
    if (end <= start) return true;
    if (classified >= maxTokens || (t && styled >= maxStyled)) {
      out.push({ t: '', s: line.slice(start) });
      truncated = true;
      i = line.length;
      return false;
    }
    out.push({ t, s: line.slice(start, end) });
    classified++;
    if (t) styled++;
    return true;
  };
  const isWordStart = (c) => c === '_' ||
    (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
  const isWord = (c) => isWordStart(c) || (c >= '0' && c <= '9');
  const isSpace = (c) => /\s/.test(c);
  const number = /(?:0[xX][0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][-+]?[0-9]+)?)[fFdDmMlLuU]*/y;
  while (i < line.length) {
    const c = line[i];
    // Comments run to the end of the line, so nothing after one needs looking at.
    if (lang === 'c' && (line.startsWith('//', i) || line.startsWith('/*', i))) {
      push('cm', i, line.length); break;
    }
    if (lang === 'data' && c === '#') { push('cm', i, line.length); break; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue; }
        if (line[j] === c) { j++; break; }
        j++;
      }
      if (!push('st', i, j)) break;
      i = j;
      continue;
    }
    // A verbatim or interpolated string keeps its prefix in the string's colour.
    if (lang === 'c' && (c === '@' || c === '$')) {
      let prefixEnd = i;
      while (line[prefixEnd] === '@' || line[prefixEnd] === '$') prefixEnd++;
      if (line[prefixEnd] === '"') {
        let j = prefixEnd + 1;
        while (j < line.length && line[j] !== '"') j++;
        j = Math.min(j + 1, line.length);
        if (!push('st', i, j)) break;
        i = j;
        continue;
      }
    }
    if (c >= '0' && c <= '9' && !isWord(line[i - 1] || '')) {
      number.lastIndex = i;
      const match = number.exec(line);
      if (match) {
        const end = i + match[0].length;
        if (!push('nu', i, end)) break;
        i = end;
        continue;
      }
    }
    if (isWordStart(c)) {
      let end = i + 1;
      while (end < line.length && isWord(line[end])) end++;
      const w = line.slice(i, end);
      let after = end;
      while (after < line.length && isSpace(line[after])) after++;
      if (line[after] === '<') {
        const close = line.indexOf('>', after + 1);
        if (close > after + 1) {
          after = close + 1;
          while (after < line.length && isSpace(line[after])) after++;
        }
      }
      const callable = line[after] === '(';
      // A capital first letter is the only clue to a type there is without a compiler. It is
      // right often enough to help and wrong quietly enough not to hurt: the worst case is an
      // ordinary name wearing the type colour.
      const type = KEYWORDS.has(w) ? 'kw' : callable ? 'fn' : /^[A-Z]/.test(w) ? 'ty' : '';
      if (!push(type, i, end)) break;
      i = end;
      continue;
    }
    if (!isSpace(c)) {
      let end = i + 1;
      while (end < line.length && !isWord(line[end]) && line[end] !== '"' &&
        line[end] !== "'" && !isSpace(line[end])) end++;
      if (!push('pn', i, end)) break;
      i = end;
      continue;
    }
    let end = i + 1;
    while (end < line.length && isSpace(line[end])) end++;
    if (!push('', i, end)) break;
    i = end;
  }
  return finish();
}

/** The same colouring as HTML, for the places that build their markup as a string. */
function codeHtml(line, lang, budget = null) {
  if (!lang) return esc(line == null ? '' : line);
  return diffCodeTokens(String(line == null ? '' : line), lang, budget)
    .map((tk) => (tk.t ? `<span class="tk-${tk.t}">${esc(tk.s)}</span>` : esc(tk.s)))
    .join('');
}

/** Paint one diff line into `el`, keeping its +/- prefix out of the colouring. */
function paintCode(el, line, lang, budget = null) {
  if (!lang || !line) { el.textContent = line || ' '; return; }
  const head = /^[-+ ]/.test(line) ? line[0] : '';
  const body = head ? line.slice(1) : line;
  if (head) el.appendChild(document.createTextNode(head));
  for (const tk of diffCodeTokens(body, lang, budget)) {
    if (!tk.t) { el.appendChild(document.createTextNode(tk.s)); continue; }
    const s = document.createElement('span');
    s.className = 'tk-' + tk.t;
    s.textContent = tk.s;
    if (tk.t === 'fn') s.dataset.symbol = tk.s;
    el.appendChild(s);
  }
}

// ---- Changed-script method navigation -----------------------------------
// This is intentionally not a project-wide language server. Ctrl+click searches only the
// changed C# files already visible in Stage / Unstage / Untracked, which keeps the answer
// quick and prevents a Unity Library tree from being indexed behind the person's back.
const SYMBOL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SYMBOL_FILE_LIMIT = 200;
const SYMBOL_CURRENT_TEXT_LIMIT = 768 * 1024;
const SYMBOL_NAVIGATION_COALESCE_MS = 30;
let symbolNavigationSeq = 0;
let symbolNavigationDelayTimer = 0;
let symbolNavigationDelayResolve = null;
let symbolNavigationMainRequest = null;

function waitForLatestSymbolNavigation() {
  if (symbolNavigationDelayTimer) clearTimeout(symbolNavigationDelayTimer);
  if (symbolNavigationDelayResolve) symbolNavigationDelayResolve(false);
  return new Promise((resolve) => {
    symbolNavigationDelayResolve = resolve;
    symbolNavigationDelayTimer = setTimeout(() => {
      symbolNavigationDelayTimer = 0;
      symbolNavigationDelayResolve = null;
      resolve(true);
    }, SYMBOL_NAVIGATION_COALESCE_MS);
  });
}

function cancelMainSymbolNavigation() {
  const active = symbolNavigationMainRequest;
  symbolNavigationMainRequest = null;
  if (active && active.repo) {
    window.api.invoke('git:cancelWorkingSymbol', { repo: active.repo }).catch(() => {});
  }
}

function cancelSymbolNavigation() {
  symbolNavigationSeq++;
  if (symbolNavigationDelayTimer) clearTimeout(symbolNavigationDelayTimer);
  symbolNavigationDelayTimer = 0;
  if (symbolNavigationDelayResolve) symbolNavigationDelayResolve(false);
  symbolNavigationDelayResolve = null;
  cancelMainSymbolNavigation();
  paintSymbolNavigationHint();
}

function identifierAtEditorCaret(input) {
  const text = input.value;
  let start = input.selectionStart || 0;
  let end = input.selectionEnd || start;
  if (end > start) {
    const selected = text.slice(start, end);
    const callable = /^\s*(?:<[^>\r\n]+>\s*)?\(/.test(text.slice(end, end + 256));
    return SYMBOL_NAME_RE.test(selected) && callable ? selected : '';
  }
  if (start >= text.length || !/[A-Za-z0-9_]/.test(text[start] || '')) {
    if (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
    else return '';
  }
  end = start + 1;
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end++;
  const symbol = text.slice(start, end);
  const callable = /^\s*(?:<[^>\r\n]+>\s*)?\(/.test(text.slice(end, end + 256));
  return SYMBOL_NAME_RE.test(symbol) && !KEYWORDS.has(symbol) && callable ? symbol : '';
}

function changedCsharpFiles(sourceFile = '') {
  const status = (state.overview && state.overview.status) || {};
  const files = [];
  const seen = new Set();
  const add = (entry) => {
    const file = typeof entry === 'string' ? entry : entry && entry.path;
    if (!file || !/\.cs$/i.test(file)) return;
    const key = file.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    files.push(file);
  };
  for (const entry of status.staged || []) add(entry);
  for (const entry of status.unstaged || []) add(entry);
  for (const entry of status.untracked || []) add(entry);
  const dir = String(sourceFile || '').replace(/[^/]*$/, '');
  files.sort((a, b) => {
    if (a === sourceFile) return -1;
    if (b === sourceFile) return 1;
    const nearA = dir && a.startsWith(dir) ? 0 : 1;
    const nearB = dir && b.startsWith(dir) ? 0 : 1;
    return nearA - nearB || a.localeCompare(b);
  });
  return {
    files: files.slice(0, SYMBOL_FILE_LIMIT),
    limited: files.length > SYMBOL_FILE_LIMIT,
  };
}

function editorOffsetAt(text, line, column) {
  let at = 0;
  for (let current = 1; current < line; current++) {
    const next = text.indexOf('\n', at);
    if (next < 0) return text.length;
    at = next + 1;
  }
  return Math.min(text.length, at + Math.max(0, Number(column || 1) - 1));
}

function focusEditorMatch(match, symbol) {
  const input = $('file-editor-text');
  if (!input || !fileEditorState.open || fileEditorState.file !== match.file) return false;
  const at = editorOffsetAt(input.value, Number(match.line) || 1, Number(match.column) || 1);
  input.focus({ preventScroll: true });
  input.setSelectionRange(at, Math.min(input.value.length, at + symbol.length));
  const style = getComputedStyle(input);
  const lineHeight = parseFloat(style.lineHeight) || (parseFloat(style.fontSize) || 12) * 1.55;
  input.scrollTop = Math.max(0, (Math.max(1, Number(match.line) || 1) - 4) * lineHeight);
  scheduleFileEditorStatus();
  scheduleFileEditorHighlight();
  return true;
}

async function openSymbolMatch(match, symbol, expectedRepo = state.repo, sourceContext = null) {
  if (!match || !match.file || state.repo !== expectedRepo) return false;
  if (sourceContext && match.file === sourceContext.file &&
      (!fileEditorState.open || fileEditorState.repo !== expectedRepo ||
       fileEditorState.file !== sourceContext.file ||
       fileEditorBufferRevision !== sourceContext.revision)) {
    toast(t('editor.sourceChanged'), 'warn');
    return false;
  }
  if (fileEditorState.open && fileEditorState.repo === expectedRepo && fileEditorState.file === match.file) {
    return focusEditorMatch(match, symbol);
  }
  // The search and an optional chooser are asynchronous. Never let a result produced for an
  // old repository select a same-named file in the repository the user opened meanwhile.
  if (state.repo !== expectedRepo) return false;
  const staged = actualStageSide(match.file, false);
  clearPicked();
  bucket(staged).add(match.file);
  picked.anchor = match.file;
  picked.anchorStaged = staged;
  if ((await selectFile(match.file, staged, false)) === false) return false;
  if (state.repo !== expectedRepo) return false;
  if (!state.selected || state.selected.file !== match.file) return false;
  if (!fileEditorState.open) await openFileEditor();
  if (state.repo !== expectedRepo || !fileEditorState.open || fileEditorState.repo !== expectedRepo) return false;
  return focusEditorMatch(match, symbol);
}

function chooseSymbolMatch(matches, symbol, x, y, expectedRepo, sourceContext) {
  if (!matches.length) return false;
  if (matches.length === 1) {
    openSymbolMatch(matches[0], symbol, expectedRepo, sourceContext).catch(() => {});
    return true;
  }
  openContextMenu(x, y, matches.map((match) => ({
    label: match.preview || `${symbol}()`,
    hint: t('editor.definitionHint', { file: match.file, line: match.line }),
    action: () => { openSymbolMatch(match, symbol, expectedRepo, sourceContext).catch(() => {}); },
  })));
  return true;
}

function paintSymbolNavigationHint(symbol = '') {
  const hint = $('file-editor-nav-hint');
  if (!hint) return;
  hint.classList.toggle('searching', !!symbol);
  hint.textContent = symbol ? t('editor.searchingSymbol', { symbol }) : t('editor.navHint');
}

async function navigateChangedSymbol(symbol, {
  x = 12,
  y = 12,
  sourceFile = '',
  currentText = null,
  editorSource = false,
} = {}) {
  if (!SYMBOL_NAME_RE.test(symbol) || KEYWORDS.has(symbol)) return false;
  const seq = ++symbolNavigationSeq;
  const repo = state.repo;
  cancelMainSymbolNavigation();
  const fromEditor = editorSource || typeof currentText === 'string';
  const sourceRevision = fileEditorBufferRevision;
  // Clear a previous in-flight label before any early return in this newer request.
  paintSymbolNavigationHint();
  // A short trailing window collapses a double-click or rapid Ctrl+click burst before large
  // dirty buffers are copied over IPC. One intentional click remains below a frame-and-a-half.
  if (!(await waitForLatestSymbolNavigation()) || seq !== symbolNavigationSeq || repo !== state.repo) {
    return false;
  }
  const scope = changedCsharpFiles(sourceFile);
  const files = scope.files;
  if (!files.length) {
    toast(t('editor.symbolNotFound', { symbol }), 'warn');
    return false;
  }
  paintSymbolNavigationHint(symbol);
  try {
    const payload = { repo, symbol, files, scopeLimited: scope.limited };
    if (fromEditor && sourceFile && files.includes(sourceFile)) {
      payload.currentFile = sourceFile;
      // A clean buffer can use the fast disk index only while it still matches the snapshot
      // on screen. Dirty buffers (including oversized ones) must never fall back to disk.
      if (typeof currentText !== 'string' && typeof fileEditorState.snapshot === 'string') {
        payload.expectedSnapshot = fileEditorState.snapshot;
      }
      // Always identify the live buffer. If it is too large to send, main excludes the stale
      // disk copy and still searches the other changed scripts with a limited-result warning.
      if (typeof currentText === 'string' && currentText.length <= SYMBOL_CURRENT_TEXT_LIMIT) {
        payload.currentText = currentText;
      }
    }
    const mainRequest = { repo, seq };
    symbolNavigationMainRequest = mainRequest;
    const result = await invoke('git:findWorkingSymbol', payload);
    if (seq !== symbolNavigationSeq || repo !== state.repo) return false;
    if (sourceFile) {
      if (fromEditor) {
        if (!fileEditorState.open || fileEditorState.repo !== repo || fileEditorState.file !== sourceFile ||
            fileEditorBufferRevision !== sourceRevision ||
            (typeof currentText === 'string' && $('file-editor-text').value !== currentText)) return false;
      } else if (!state.selected || state.selected.file !== sourceFile) {
        return false;
      }
    }
    const matches = (result && result.matches) || [];
    const sourceContext = fromEditor
      ? { file: sourceFile, revision: sourceRevision }
      : null;
    if (chooseSymbolMatch(matches, symbol, x, y, repo, sourceContext)) return true;
    toast(t(result && result.limited ? 'editor.symbolSearchLimited' : 'editor.symbolNotFound', { symbol }), 'warn');
    return false;
  } finally {
    if (symbolNavigationMainRequest && symbolNavigationMainRequest.seq === seq) {
      symbolNavigationMainRequest = null;
    }
    if (seq === symbolNavigationSeq) paintSymbolNavigationHint();
  }
}

async function navigateEditorSymbol(event) {
  if (!fileEditorState.open || fileEditorState.saving) return false;
  const input = $('file-editor-text');
  const symbol = identifierAtEditorCaret(input);
  if (!symbol) return false;
  event.preventDefault();
  return navigateChangedSymbol(symbol, {
    x: event.clientX,
    y: event.clientY,
    sourceFile: fileEditorState.file,
    // Clean text is already represented by the validated disk index. Sending it on every
    // click bypasses that cache and synchronously reparses up to 768 KiB in the main process.
    currentText: fileEditorState.dirty ? input.value : null,
    editorSource: true,
  });
}

const progressiveDiffRenders = new Map();
const DIFF_BATCH_LINES = 120;
const DIFF_BATCH_MS = 6;
function cancelProgressiveDiff(container) {
  const job = progressiveDiffRenders.get(container);
  if (!job) return;
  if (job.timer) clearTimeout(job.timer);
  progressiveDiffRenders.delete(container);
}
window.addEventListener('pagehide', () => {
  for (const container of progressiveDiffRenders.keys()) cancelProgressiveDiff(container);
});

function renderDiff(container, text, hunkAction, claim) {
  // Removed panes and superseded selections must not remain in the registry
  // while a hidden/background window has its animation frames throttled.
  for (const [pane, job] of progressiveDiffRenders) {
    if (!pane.isConnected || job.repo !== state.repo || job.selection !== fileSelectionSeq) cancelProgressiveDiff(pane);
  }
  cancelProgressiveDiff(container);
  if (container === $('diff')) aiHints.startLines();
  if (container === $('diff')) configureDiffLineSelection(hunkAction && hunkAction.lineSelection);
  container.innerHTML = '';
  if (!text) { container.innerHTML = '<span class="ln meta">(no changes)</span>'; return; }
  const held = claimMatcher(claim);
  let clashes = 0;
  let frag;
  let hunkIdx = -1;
  let hunkBodyIdx = -1;
  // One <span> per line with no ceiling: a regenerated Unity scene or a vendored bundle
  // is tens of thousands of lines, and building that synchronously locks the window.
  const { lines, omitted } = previewLines(text);
  const syntaxBudget = { styled: 0 };
  // Line numbers, both sides, the way every other git client shows them: the old file on
  // the left, the new one beside it. A hunk header carries where it starts, so the
  // counters are read from it and stepped per line - deletions advance only the old
  // side, additions only the new, context both.
  let oldNo = 0;
  let newNo = 0;
  let widest = 0;
  let claimOld = 0, claimNew = 0, totalClashes = 0;
  for (const l of lines) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?/.exec(l);
    if (m) {
      widest = Math.max(widest,
        Number(m[1]) + Number(m[2] || 1), Number(m[3]) + Number(m[4] || 1));
      claimOld = Number(m[1]); claimNew = Number(m[3]);
      continue;
    }
    if (!held) continue;
    const meta = /^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|Binary )/.test(l);
    let oldLine = null;
    if (!meta && l.startsWith('+')) claimNew++;
    else if (!meta && l.startsWith('-')) oldLine = claimOld++;
    else if (!meta && (claimOld || claimNew)) { oldLine = claimOld++; claimNew++; }
    if (!meta && /^[+-]/.test(l) && held(oldLine == null ? claimOld : oldLine)) totalClashes++;
  }
  const gutter = Math.max(2, String(Math.max(1, widest)).length);
  container.style.setProperty('--gut', gutter + 'ch');
  // Which language to colour as, taken from the patch itself rather than from whatever the
  // window happens to have selected - the same renderer draws a commit's files too, and a
  // .cs painted with the rules of the .json beside it would be worse than no colour at all.
  const named = /^\+\+\+ b\/(.+)$/m.exec(text) || /^--- a\/(.+)$/m.exec(text);
  const lang = langOf(named ? named[1].trim() : (state.selected && state.selected.file) || '');
  const num = (cls, v) => {
    const i = document.createElement('i');
    i.className = cls;
    // Not selectable: copying a block of code out of the pane must not bring the
    // numbering with it.
    i.textContent = v == null ? '' : String(v);
    return i;
  };
  const progressive = container.isConnected && lines.length > DIFF_BATCH_LINES;
  const job = { timer: 0, repo: state.repo, selection: fileSelectionSeq };
  let at = 0;
  if (progressive) progressiveDiffRenders.set(container, job);
  const paintBatch = () => {
    if (progressive && (progressiveDiffRenders.get(container) !== job || !container.isConnected ||
        job.repo !== state.repo || job.selection !== fileSelectionSeq)) {
      if (progressiveDiffRenders.get(container) === job) cancelProgressiveDiff(container);
      return;
    }
    job.timer = 0;
    frag = document.createDocumentFragment();
    const batchStarted = performance.now();
    let paintedLines = 0;
    while (at < lines.length && (!progressive || (paintedLines < DIFF_BATCH_LINES &&
        (!paintedLines || performance.now() - batchStarted < DIFF_BATCH_MS)))) {
      const line = lines[at++];
      paintedLines++;
      const span = document.createElement('span');
      let cls = 'ln';
      let o = null;
      let n = null;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)?/.exec(line);
      if (hunk) {
        cls += ' hunk';
        hunkIdx++;
        hunkBodyIdx = -1;
        oldNo = Number(hunk[1]);
        newNo = Number(hunk[2]);
        span.className = cls;
        span.appendChild(num('lno', null));
        span.appendChild(num('lnn', null));
        const body = document.createElement('span');
        body.className = 'lc';
        body.textContent = line + (hunkAction ? '  ' : '');
        span.appendChild(body);
        if (hunkAction) {
          const btn = document.createElement('button');
          btn.className = 'hunk-btn';
          btn.textContent = hunkAction.label;
          if (hunkAction.i18nKey) btn.dataset.i18n = hunkAction.i18nKey;
          const idx = hunkIdx;
          btn.onclick = (e) => { e.stopPropagation(); hunkAction.fn(idx); };
          body.appendChild(btn);
        }
        frag.appendChild(span);
        continue;
      }
      if (hunkIdx >= 0) hunkBodyIdx++;
      const meta = /^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|Binary )/.test(line);
      if (!meta && line.startsWith('+')) { cls += ' add'; n = newNo++; }
      else if (!meta && line.startsWith('-')) { cls += ' del'; o = oldNo++; }
      else if (meta) cls += ' meta';
      else if (oldNo || newNo) { o = oldNo++; n = newNo++; } // context, once a hunk has begun
      // An added line carries no old number, so it is judged where it lands.
      if (held && !meta && held(o != null ? o : oldNo)) {
        const changed = / add| del/.test(cls);
        cls += changed ? ' clash' : ' claimed';
        if (changed) clashes++;
      }
      const selectable = !!(hunkAction && hunkAction.lineSelection && !meta && /^[+-]/.test(line));
      if (selectable) cls += ' diff-selectable';
      span.className = cls;
      if (selectable) span.dataset.selectionKey = `${hunkIdx}:${hunkBodyIdx}`;
      span.appendChild(num('lno', o));
      span.appendChild(num('lnn', n));
      if (n && container.id === 'diff') aiHints.line(span,n);
      const body = document.createElement('span');
      body.className = 'lc';
      if (meta || !lang) body.textContent = line || ' ';
      else paintCode(body, line, lang, syntaxBudget);
      span.appendChild(body);
      frag.appendChild(span);
    }
    container.appendChild(frag);
    if (at < lines.length) {
      // Hidden/minimized Chromium windows can pause animation frames entirely.
      // A bounded task yields to input but cannot strand a half-rendered preview.
      job.timer = setTimeout(paintBatch, 0);
      return;
    }
    progressiveDiffRenders.delete(container);
    if (omitted) {
      const more = document.createElement('span');
      more.className = 'ln meta';
      more.textContent = t('preview.omittedLines', { n: omitted });
      container.appendChild(more);
    }
    // Said once, at the top, where it is read before the scrolling starts.
    if (clashes) {
      const warn = document.createElement('div');
      warn.className = 'clash-note';
      warn.textContent = t('diff.clash')
        .replace('{n}', String(clashes))
        .replace('{who}', claim.owner || '')
        .replace('{where}', fmtRegionsShort(claim.regions));
      container.prepend(warn);
    }
  };
  paintBatch();
  return { shown: lines.length, total: lines.length + omitted, clashes: totalClashes };
}

// ---- Commit --------------------------------------------------------------
const POST_COMMIT_READ_ATTEMPTS = 3;
let postCommitRefreshSeq = 0;

function statusSnapshotValid(status) {
  return !!status && ['staged', 'unstaged', 'untracked', 'conflicted']
    .every((key) => Array.isArray(status[key]));
}

function postCommitSnapshotValid(status, branch) {
  if (!statusSnapshotValid(status) || !branch || typeof branch.branch !== 'string') return false;
  if (branch.aborted === true || branch.transient === true || branch.ok === false) return false;
  return true;
}

/**
 * Refresh index mutation facts without entering the coordination overview queue.
 * A slow/offline lock worker must never delay `Push 1` or leave committed paths in Stage.
 */
async function refreshGitAfterCommit(repo) {
  const seq = ++postCommitRefreshSeq;
  const priorModel = repo === state.repo
    ? state.overview
    : ((repoModels.get(repo) || {}).overview || null);
  let snapshot = null;
  for (let attempt = 0; attempt < POST_COMMIT_READ_ATTEMPTS; attempt++) {
    let combined = null;
    try {
      combined = await invoke('git:statusAndBranch', { repo });
    } catch (err) {
      if (!(err && err.transient)) throw err;
    }
    if (seq !== postCommitRefreshSeq) return null;
    const status = combined && combined.status;
    const branch = combined && combined.branch;
    if (postCommitSnapshotValid(status, branch)) {
      snapshot = { status, branch };
      break;
    }
    // A just-finished Windows git.exe can take a moment to release inherited handles. This
    // is bounded (three reads, 120 ms total) and does not retain timers after completion.
    if (attempt + 1 < POST_COMMIT_READ_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
  if (!snapshot || seq !== postCommitRefreshSeq) return null;

  const current = repo === state.repo
    ? state.overview
    : ((repoModels.get(repo) || {}).overview || priorModel);
  const overview = { ...(current || priorModel || {}), ...snapshot };
  cacheModel(repo, { overview });
  if (repo !== state.repo) return overview;

  state.overview = overview;
  const status = overview.status;
  const changeCount = status.staged.length + status.unstaged.length +
    status.untracked.length + status.conflicted.length;
  setPill('n-changes', changeCount, false);
  renderStatus(overview);
  if (state.view === 'changes') paintChangesOnRefresh();
  // Branch tracking rows are also pure Git reads. Do not await them: the Push badge above
  // is already correct, while the larger sidebar can arrive independently a moment later.
  renderSidebarBranches().catch(() => {});
  return overview;
}

async function doCommit() {
  // Git convention: short subject, blank line, then the free-form description.
  const draft = {subject: $('commit-subject').value, body: $('commit-msg').value};
  const subject = draft.subject.trim();
  const body = draft.body.trim();
  if (!subject) return toast('Enter a commit subject', 'warn');
  const msg = body ? `${subject}\n\n${body}` : subject;
  const amend = $('amend').checked;
  const repo = state.repo;
  if (amend && await invoke('git:headPushed', { repo }).catch(() => true) === true) {
    if (state.repo !== repo) return;
    const go = await confirmDialog(t('git.amendPushedAsk'), { danger: true, ok: t('git.amendPushedOk') });
    if (!go || state.repo !== repo) return;
  }
  if (!repo || state.repo !== repo) return;
  await withBusy(async () => {
    overviewFreshness++;
    let committed = false;
    let committedResult = null;
    try {
      committed = await gitMut('git:commit', { repo, message: msg, amend }, null, { onSuccess: result => { committedResult = result; } });
    } finally {
      // Invalidates reads which began after the first bump but before git released the repo.
      overviewFreshness++;
    }
    if (committed) {
      // A hook can take long enough for a new draft or another tab to be active.
      if (state.repo !== repo) {
        try {
          if (localStorage.getItem(draftKey(repo)) === JSON.stringify(draft)) localStorage.removeItem(draftKey(repo));
        } catch { /* storage is optional */ }
        invalidateSubjects(repo);
        repoModels.delete(repo);
        historyLoadedSig.delete(repo);
        return;
      }
      if ($('commit-subject').value === draft.subject && $('commit-msg').value === draft.body) {
        $('commit-subject').value = '';
        $('commit-msg').value = '';
        $('amend').checked = false;
        saveDraft();
        $('subject-hint').classList.add('hidden');
        $('subject-badge').classList.add('hidden');
        subjectHintSeq++;
        closeSuggestions();
      }
      // The name just used is now taken; the next one must be checked against it.
      invalidateSubjects(repo);
      let refreshed = null;
      try { refreshed = await refreshGitAfterCommit(repo); } catch { /* invoke() reported it */ }
      toastCompleted(t('git.committed'), committedResult, null, { messageKey: 'git.committed' });
      // Coordination and access state still converge, but never sit on Commit's critical
      // path. If the direct read failed, this also supplies a later full recovery.
      if (state.repo === repo) refreshActive({ claim: false }).catch(() => {});
      return refreshed;
    }
  });
}

// ---- History + commit graph ----------------------------------------------
const LANE_COLORS = ['#d68a1e', '#d1495b', '#17968b', '#8a5cd1', '#3f9d52', '#2f6fed', '#a86b3c', '#d1519e'];
const LANE_W = 14;
const GRAPH_PAD = 6; // .c-graph padding-left, in styles.css
const ROW_H = 30;
const AVATAR_COLORS = ['#2f6fed', '#3f9d52', '#d68a1e', '#8a5cd1', '#d1495b', '#17968b', '#a86b3c', '#d1519e'];
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
/**
 * The picture GitLab shows for an author, once it is known.
 *
 * The coloured initial is drawn first and always: it needs nothing, it is never wrong, and
 * the list must not wait on a network call to show who wrote a commit. Real avatars arrive
 * afterwards and replace it in place. Anyone without one - or on a machine with no way to
 * reach GitLab - simply keeps the initial.
 */
const avatarCache = new Map(); // repo + lowercased email -> data: URI
const avatarAsked = new Map(); // bounded negative cache; a temporary failure may be retried
const MAX_AVATAR_ENTRIES = 256;
const MAX_AVATAR_CACHE_CHARS = 4 * 1024 * 1024;
const AVATAR_RETRY_MS = 5 * 60 * 1000;
let avatarCacheChars = 0;
const avatarKey = (email, repo = state.repo) => String(repo || '') + '\0' + email;

function rememberAvatar(email, uri, repo = state.repo) {
  // Only raster data returned by the image service belongs in a renderer <img>. Enforce
  // the boundary again here so future providers cannot add network/file/SVG image loads.
  if (typeof uri !== 'string' || uri.length > 384 * 1024 ||
      !/^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon);base64,[A-Za-z0-9+/=]+$/.test(uri)) return false;
  const key = avatarKey(email, repo);
  avatarCacheChars -= (avatarCache.get(key) || '').length;
  avatarCache.delete(key);
  avatarCache.set(key, uri);
  avatarCacheChars += uri.length;
  while (avatarCache.size > MAX_AVATAR_ENTRIES || avatarCacheChars > MAX_AVATAR_CACHE_CHARS) {
    const oldest = avatarCache.keys().next().value;
    avatarCacheChars -= avatarCache.get(oldest).length;
    avatarCache.delete(oldest);
  }
  return true;
}

function avatarHTML(author, email) {
  const customized = profileEditor.avatar(author, email);
  if (customized) return customized;
  const key = String(email || '').trim().toLowerCase();
  const color = AVATAR_COLORS[hashHue(author || '?') % AVATAR_COLORS.length];
  const at = key ? ` data-av="${esc(key)}"` : '';
  const scoped = avatarKey(key);
  const pic = key && avatarCache.get(scoped);
  if (pic) {
    avatarCache.delete(scoped); avatarCache.set(scoped, pic);
    return `<span class="avatar has-pic"${at}><img src="${esc(pic)}" alt="" /></span>`;
  }
  return `<span class="avatar"${at} style="background:${color}">${esc((author || '?').trim()[0] || '?')}</span>`;
}

/** Ask for the ones we have not asked about, then swap them in wherever they are drawn. */
async function loadAvatars(emails) {
  profileEditor.load(emails);
  const repo = state.repo;
  const now = Date.now();
  for (const [email, askedAt] of avatarAsked) {
    if (now - askedAt >= AVATAR_RETRY_MS) avatarAsked.delete(email);
  }
  const want = [...new Set((emails || [])
    .map((e) => String(e || '').trim().toLowerCase())
    .filter((e) => e && e.length <= 254 && !avatarCache.has(avatarKey(e, repo)) && !avatarAsked.has(avatarKey(e, repo))))].slice(0, 100);
  if (!want.length) return;
  for (const e of want) avatarAsked.set(avatarKey(e, repo), now);
  while (avatarAsked.size > MAX_AVATAR_ENTRIES * 2) avatarAsked.delete(avatarAsked.keys().next().value);
  const got = await invoke('app:avatars', { repo, emails: want }).catch(() => null);
  if (!got || repo !== state.repo) return;
  let any = false;
  for (const [email, uri] of Object.entries(got)) {
    if (!want.includes(email) || !rememberAvatar(email, uri, repo)) continue;
    any = true;
    for (const el of document.querySelectorAll(`.avatar[data-av="${CSS.escape(email)}"]`)) {
      if (el.classList.contains('profile-avatar')) continue;
      el.classList.add('has-pic');
      el.style.background = '';
      el.innerHTML = `<img src="${esc(uri)}" alt="" />`;
    }
  }
  return any;
}
/**
 * The chips on a commit row: which branches and tags point at it.
 *
 * Three chips in a row all saying a branch name told you nothing about how they differ -
 * that one is where you are standing, one is a local branch you could switch to, and one
 * is where the server had it last. Each kind now carries its own mark and says what it is
 * on hover; the remote's name is dimmed so the eye reads "dev, on origin" rather than a
 * single long word.
 */
function reflabelHTML(refs) {
  return refs
    .map((r) => {
      if (r.startsWith('tag:')) {
        const name = r.slice(4).trim();
        return `<span class="reflabel tag" title="${esc(t('ref.tagTip', { name }))}">🏷 ${esc(name)}</span>`;
      }
      if (r.startsWith('HEAD -> ')) {
        const name = r.slice(8);
        return `<span class="reflabel head" title="${esc(t('ref.headTip', { name }))}">✓ ${esc(name)}</span>`;
      }
      // A bare HEAD means it is detached: say plainly that this is where the files are now.
      if (r === 'HEAD') return `<span class="reflabel head detached" title="${esc(t('ref.detachedTip'))}">📍 ${esc(t('ref.detached'))}</span>`;
      if (r.includes('/')) {
        const at = r.indexOf('/');
        const remote = r.slice(0, at);
        const name = r.slice(at + 1);
        // One flex item, or the chip's 3px gap opens between "origin/" and the name and
        // reads as two separate words.
        return `<span class="reflabel remote" title="${esc(t('ref.remoteTip', { name, remote }))}">` +
          `⬡ <span><span class="rl-dim">${esc(remote)}/</span>${esc(name)}</span></span>`;
      }
      return `<span class="reflabel local" title="${esc(t('ref.localTip', { name: r }))}">${BRANCH_SVG}${esc(r)}</span>`;
    })
    .join('');
}
const SYNC_BRANCH = 'claude-connector';

/**
 * Compute a railway-style commit graph. For each commit returns its lane column and
 * the lane arrays entering (top) and leaving (bottom) its row, so we can draw the lines.
 */
function computeGraph(commits) {
  const lanes = []; // lanes[i] = sha the lane is waiting for
  // Colour belongs to the LINE, not to the column it happens to occupy.
  //
  // Colouring by index meant a lane that emptied and was refilled by an unrelated branch
  // came back in the same colour, in the same place - so one red line appeared to stop and
  // then start again a few rows lower with nothing between. A colour is taken when a line
  // opens and given back when it closes, and a colour another line is currently wearing is
  // skipped, so two lines side by side are never the same.
  const laneCol = [];
  let nextCol = 0;
  const takeColor = () => {
    const used = new Set();
    for (let i = 0; i < lanes.length; i++) if (lanes[i] && laneCol[i] != null) used.add(laneCol[i]);
    for (let i = 0; i < LANE_COLORS.length; i++) {
      const c = (nextCol + i) % LANE_COLORS.length;
      if (!used.has(c)) { nextCol = (c + 1) % LANE_COLORS.length; return c; }
    }
    const c = nextCol;
    nextCol = (nextCol + 1) % LANE_COLORS.length;
    return c;
  };
  const rows = [];
  let maxLanes = 1;
  const firstFree = () => {
    const k = lanes.indexOf(null);
    return k >= 0 ? k : lanes.length;
  };
  for (const c of commits) {
    const cols = [];
    lanes.forEach((s, j) => s === c.sha && cols.push(j));
    const node = cols.length ? cols[0] : firstFree();
    if (node >= lanes.length) { lanes.push(null); laneCol.push(null); }
    // Nobody was waiting for this commit, so a line starts here: a branch tip.
    if (!cols.length || laneCol[node] == null) laneCol[node] = takeColor();
    const nodeColor = laneCol[node];
    const top = lanes.slice();
    const topColor = laneCol.slice();
    // this commit consumes every lane waiting for it (they merge into `node`)
    for (const col of cols) {
      lanes[col] = null;
      if (col !== node) laneCol[col] = null; // those lines end here
    }
    lanes[node] = null;
    // route parents: first parent stays in `node`, others open/rejoin lanes
    c.parents.forEach((p, pi) => {
      if (lanes.indexOf(p) >= 0) return; // already routed into an existing lane
      let target;
      if (pi === 0) target = node;
      else {
        target = firstFree();
        if (target >= lanes.length) { lanes.push(null); laneCol.push(null); }
        laneCol[target] = takeColor();
      }
      lanes[target] = p;
    });
    // No first parent to carry it on - a root commit, or one whose parent already had a
    // lane. Either way this line is done and its colour goes back.
    if (!lanes[node]) laneCol[node] = null;
    const bottom = lanes.slice();
    const bottomColor = laneCol.slice();
    maxLanes = Math.max(maxLanes, top.length, bottom.length);
    rows.push({ node, nodeColor, top, bottom, topColor, bottomColor, sha: c.sha, parents: c.parents });
  }
  return { rows, maxLanes };
}

function rowGraphSVG(g, width) {
  const w = width * LANE_W;
  const mid = ROW_H / 2;
  const x = (k) => k * LANE_W + LANE_W / 2;
  const pick = (i) => LANE_COLORS[(i == null ? 0 : i) % LANE_COLORS.length];
  const topCol = (k) => pick(g.topColor ? g.topColor[k] : k);
  const botCol = (k) => pick(g.bottomColor ? g.bottomColor[k] : k);
  const seg = (x1, y1, x2, y2, col) =>
    `<path d="M${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}" stroke="${col}" fill="none" stroke-width="1.6"/>`;
  let paths = '';
  const maxCols = Math.max(g.top.length, g.bottom.length);
  for (let k = 0; k < maxCols; k++) {
    const t = g.top[k];
    const b = g.bottom[k];
    // straight passthrough lane
    if (t && k !== g.node && b === t) paths += seg(x(k), 0, x(k), ROW_H, topCol(k));
  }
  // incoming lines: lanes at top that were waiting for this commit -> node
  g.top.forEach((s, k) => {
    if (s === g.sha) paths += seg(x(k), 0, x(g.node), mid, topCol(k));
  });
  // node's own continuation downward (first parent) + branch-outs
  g.bottom.forEach((s, k) => {
    if (!s || !g.parents.includes(s)) return;
    // A parent already carried by ANOTHER lane is where this line was cut from, and the
    // fork used to be left undrawn: the branch's oldest commit had a line above it and
    // nothing below, which reads as a line starting out of nowhere. Ten of them in the
    // last forty commits of a two-person repository.
    paths += seg(x(g.node), mid, x(k), ROW_H, botCol(k));
  });
  const node = `<circle cx="${x(g.node)}" cy="${mid}" r="4" fill="${pick(g.nodeColor == null ? g.node : g.nodeColor)}" stroke="#fff" stroke-width="1"/>`;
  return `<svg width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}">${paths}${node}</svg>`;
}

const isHeadRef = (r) => r === 'HEAD' || r.startsWith('HEAD -> ');
function historySignature() {
  const overview = state.overview;
  return JSON.stringify([overview?.refsSig, overview?.branch?.branch, overview?.branch?.head]);
}

/**
 * The newest commit on the CURRENT branch.
 *
 * Not simply row 0: git log runs with --all, so the top row is the newest commit across
 * every branch and frequently belongs to somebody else's feature branch. Falls back to
 * row 0 only when HEAD is off the end of the 300-commit window - showing a real commit
 * that is visibly not the bold HEAD row beats showing an empty panel.
 */
function headCommit() {
  return state.commits.find((c) => c.refs.some(isHeadRef)) || state.commits[0] || null;
}

function clearCommitDetail() {
  $('commit-meta').textContent = '';
  $('commit-files-head').textContent = t('ui.changedFiles');
  $('commit-info').innerHTML = '';
  $('commit-files-info').innerHTML = '';
  $('commit-files').innerHTML = '';
  $('commit-diff').innerHTML = '';
  $('commit-tree').innerHTML = '';
  $('commit-file').innerHTML = '';
  $('commit-file-head').textContent = '';
}

async function loadHistory(showLoad) {
  if (!state.repo) return;
  const repo = state.repo;
  const refsSig = historySignature();
  const wantedLimit = commitSearch.open ? 2000 : 300;
  // The poll and setView used to launch the same four Git reads back-to-back. Reuse a
  // completed result while source refs are unchanged, and let concurrent callers share one
  // in-flight Promise. Coordination heartbeats are filtered out of refsSig in main.
  if (historyStateRepo === repo && historyLoadedSig.has(repo) && historyLoadedSig.get(repo) === refsSig &&
      (historyLoadedLimit.get(repo) || 0) >= wantedLimit) {
    return;
  }
  let job = historyJobs.get(repo);
  // If opening search races the ordinary 300-row history load, let that single Git process
  // finish and then deepen it. Starting 300 and 2000 simultaneously costs more and lets the
  // smaller response win the screen by timing alone.
  if (job && ((historyJobLimits.get(repo) || 0) < wantedLimit || historyJobSignatures.get(repo) !== refsSig)) {
    historySeq++; // an older graph cannot paint after its source refs moved
    try { await job; } catch { /* the retry below reports its own error */ }
    if (state.repo !== repo || state.view !== 'history') return;
    return loadHistory(showLoad);
  }
  const ownsJob = !job;
  if (!job) {
    job = loadHistoryInner(wantedLimit).then((applied) => {
      if (applied) rememberHistorySignature(repo, refsSig, wantedLimit);
      return applied;
    }).finally(() => {
      if (historyJobs.get(repo) === job) {
        historyJobs.delete(repo);
        historyJobLimits.delete(repo);
        historyJobSignatures.delete(repo);
      }
    });
    historyJobs.set(repo, job);
    historyJobLimits.set(repo, wantedLimit);
    historyJobSignatures.set(repo, refsSig);
  }
  if (showLoad && ownsJob) showLoading(true, 'Loading history…');
  try {
    const applied = await job;
    // The first caller owns selection/detail work. Everyone else awaited the same load and
    // would only repeat commit detail IPC calls here.
    if (!ownsJob || !applied || state.repo !== repo || refsSig !== historySignature()) return;
    // Keep whatever the user picked, as long as it still exists in this window; only
    // pick for them when there is nothing selected. Doing this here rather than inside
    // loadHistoryInner matters: selectCommit used to call the inner function back, so
    // auto-selecting there would re-enter it.
    const stillThere = state.selectedCommit && state.commits.some((c) => c.sha === state.selectedCommit);
    if (!stillThere) {
      const target = headCommit();
      if (target) await selectCommit(target, { scroll: true });
      else clearCommitDetail();
    }
  } catch (e) {
    // invoke() already told the user; do not let this escape into an unhandled rejection
    // (setView calls loadHistory without awaiting it).
    console.error('history load failed', e);
  } finally {
    if (showLoad && ownsJob && state.repo === repo) showLoading(false);
  }
}
let historySeq = 0;
let historyStateRepo = null;
const historyLoadedSig = new Map();
const historyLoadedLimit = new Map();
const historyJobs = new Map();
const historyJobSignatures = new Map();
const historyJobLimits = new Map();
const MAX_HISTORY_REPOS = 24;

function rememberHistorySignature(repo, sig, limit = 300) {
  historyLoadedSig.delete(repo);
  historyLoadedSig.set(repo, sig);
  historyLoadedLimit.delete(repo);
  historyLoadedLimit.set(repo, limit);
  while (historyLoadedSig.size > MAX_HISTORY_REPOS) {
    const oldest = historyLoadedSig.keys().next().value;
    historyLoadedSig.delete(oldest);
    historyLoadedLimit.delete(oldest);
  }
}
/**
 * Levenshtein distance, abandoned as soon as it passes `limit`.
 *
 * Bounded on purpose: this runs against every subject in the history while somebody types,
 * and the answer past the threshold is never needed - only whether it is under it.
 *
 * @returns the distance, or -1 once it is known to exceed the limit
 */
function editDistance(a, b, limit) {
  if (a === b) return 0;
  const n = a.length, m2 = b.length;
  if (Math.abs(n - m2) > limit) return -1;
  let prev = new Array(m2 + 1);
  let cur = new Array(m2 + 1);
  for (let j = 0; j <= m2; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    let best = cur[0];
    for (let j = 1; j <= m2; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      if (cur[j] < best) best = cur[j];
    }
    if (best > limit) return -1; // no later row can come back under it
    const t = prev; prev = cur; cur = t;
  }
  return prev[m2];
}

/**
 * Is this commit subject already taken, and if it is numbered, which number is free?
 *
 * Two people naming a commit "Arena Update #3" a week apart is not a merge conflict and git
 * will not say a word - it just leaves a history nobody can navigate. This answers while the
 * name is still being typed.
 *
 * NUMBERING IS FOUND, NOT REQUIRED. The trailing digits are taken as the number and everything
 * before them as the family, so "Arena Update #4", "Arena update 4", "Arena Update No. 4" and
 * "Arena-Update!4" all land in the same family: the separator is punctuation, and punctuation
 * is exactly what people are inconsistent about. Comparison is case- and punctuation-blind for
 * the same reason.
 *
 * @returns {{state:'empty'|'free'|'taken', suggestion:?string, near:number[], num:?number}}
 */
function commitNameCheck(subject, subjects) {
  // One parser powers the field, its dropdown and Ctrl+F. Keeping the old implementation
  // below as a defensive fallback means a damaged/partial installation still renders, while
  // every normal build uses the indexed semantic matcher loaded before app.js.
  if (window.SubjectSearch) {
    return window.SubjectSearch.analyze(subject, window.SubjectSearch.buildIndex(subjects || []));
  }
  const raw = String(subject || '').trim().replace(/\s+/g, ' ');
  if (!raw) return { state: 'empty', suggestion: null, near: [], num: null, like: null };
  const all = Array.isArray(subjects) ? subjects : [];
  // Punctuation-blind key: "Arena Update #3" and "arena-update 3" are the same name.
  const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9а-яё]+/gi, ' ').trim();
  const taken = new Set(all.map(key));

  // The family is whatever comes before the trailing number.
  const m = /^(.*?)(\d+)\s*$/.exec(raw);
  const num = m ? parseInt(m[2], 10) : null;
  const family = m ? key(m[1]) : null;

  // How many single-character slips to forgive, by length. A fixed number would either miss
  // a typo in a long name or fuse short unrelated ones ("fix" and "six" are one edit apart).
  const slack = (s) => Math.max(1, Math.min(3, Math.round(s.length / 6)));
  const digitsOf = (s) => s.replace(/\D+/g, '');
  const closeEnough = (a, b) => {
    // Digits must match exactly. A typo is a slip of a letter; a different digit is a
    // different thing - measured on this repository's own history, every false positive was a
    // version number ("release 0.21.0" read as a typo of "release 0.20.4"), and letters alone
    // removed all of them without missing a single real slip.
    if (digitsOf(a) !== digitsOf(b)) return false;
    const limit = slack(a.length >= b.length ? a : b);
    if (Math.abs(a.length - b.length) > limit) return false;
    const d = editDistance(a, b, limit);
    return d >= 0 && d <= limit;
  };

  // Every subject that ends in a number, split into series and number once.
  const series = [];
  for (const s of all) {
    const mm = /^(.*?)(\d+)\s*$/.exec(String(s || '').trim());
    if (!mm) continue;
    const n = parseInt(mm[2], 10);
    if (Number.isFinite(n)) series.push({ text: String(s || '').trim(), fam: key(mm[1]), n });
  }

  const near = [];
  let likeFamily = null; // an existing series this one is probably a misspelling of
  if (family !== null) {
    const exact = series.filter((x) => x.fam === family);
    // A near-miss series is only worth looking for when the name as typed matches none. With
    // an exact series present, "release 0.20.5" would otherwise be called a typo of
    // "release 0.19.9" - two edits apart, and a completely different release.
    let pool = exact;
    if (!exact.length && family.length >= 4) {
      let bestFam = null;
      for (const x of series) {
        if (bestFam === null && closeEnough(x.fam, family)) bestFam = x.fam;
      }
      if (bestFam !== null) {
        pool = series.filter((x) => x.fam === bestFam);
        likeFamily = pool[0].text;
      }
    }
    for (const x of pool) if (!near.includes(x.n)) near.push(x.n);
    near.sort((a, b) => a - b);
  }

  const isTaken = taken.has(key(raw));
  const takenAs = isTaken ? (all.find((x) => key(x) === key(raw)) || raw) : null;
  if (!isTaken) {
    // Free as typed - but if it reads like an existing name with a slip, say so. A near-miss
    // creates the same unnavigable history as a duplicate, and is harder to spot afterwards.
    if (likeFamily) {
      const used = new Set(near);
      let next = near.length ? near[near.length - 1] + 1 : num;
      while (used.has(next)) next++;
      const fix = /^(.*?)(\d+)\s*$/.exec(likeFamily);
      const stem = fix ? likeFamily.slice(0, fix.index + fix[1].length) : likeFamily + ' ';
      return { state: 'similar', suggestion: stem + next, near, num, like: likeFamily };
    }
    if (family === null && key(raw).length >= 5) {
      let best = null;
      for (const s of all) {
        if (closeEnough(key(s), key(raw))) { best = String(s || '').trim(); break; }
      }
      if (best) return { state: 'similar', suggestion: null, near, num, like: best };
    }
    return { state: 'free', suggestion: null, near, num, like: null };
  }

  // Taken. Offer the next number that is not: one past the highest reads as "carry on", which
  // is what people mean, and only if that is somehow occupied does it hunt for a gap.
  let suggestion = null;
  if (num !== null) {
    const used = new Set(near);
    let next = Math.max(num, near.length ? near[near.length - 1] : num) + 1;
    while (used.has(next)) next++;
    suggestion = raw.slice(0, m.index + m[1].length) + next;
  }
  return { state: 'taken', suggestion, near, num, like: takenAs };
}

// repo -> the subjects already in this repository's history. Loaded once and refreshed when
// the refs move, so typing costs nothing.
const subjectCache = new Map();
const subjectJobs = new Map();
// Two repositories cover the common quick-switch case without retaining several full
// 2,000-subject semantic indexes for the lifetime of the renderer.
const MAX_SUBJECT_REPOS = 2;
let subjectEpoch = 0;

function invalidateSubjects(repo) {
  subjectEpoch++;
  if (!repo) return;
  subjectCache.delete(repo);
  // IPC cannot be cancelled, but dropping the shared pointer lets the refreshed hint start
  // an authoritative read. Its old Promise is epoch-guarded and cannot refill the cache.
  subjectJobs.delete(repo);
  if (repo === state.repo) {
    subjectHintSeq++;
    const input = $('commit-subject');
    if (input && input.value.trim()) renderSubjectHint().catch(() => {});
  }
}

function rememberSubjects(repo, subjects) {
  subjectCache.delete(repo);
  subjectCache.set(repo, subjects);
  while (subjectCache.size > MAX_SUBJECT_REPOS) {
    subjectCache.delete(subjectCache.keys().next().value);
  }
  return subjects;
}

async function loadSubjects(force) {
  const repo = state.repo;
  if (!repo) return [];
  const hit = subjectCache.get(repo);
  if (hit && !force) return rememberSubjects(repo, hit);
  if (!force && subjectJobs.has(repo)) return subjectJobs.get(repo);
  const startedAt = subjectEpoch;
  const job = invoke('git:subjects', { repo, limit: 2000 })
    .then((list) => {
      // `null` is deliberately different from an empty repository. A failed Git read must
      // not paint a green "free" badge and then remain cached as if it were authoritative.
      if (!Array.isArray(list)) return null;
      if (startedAt === subjectEpoch) rememberSubjects(repo, list);
      return list;
    })
    .catch(() => null)
    .finally(() => {
      if (subjectJobs.get(repo) === job) subjectJobs.delete(repo);
    });
  subjectJobs.set(repo, job);
  return job;
}

/**
 * Recent commit names that match what is being typed.
 *
 * Naming a commit is mostly recalling how the last one was named, and that answer is already
 * in the history - so it is offered rather than remembered. Matching is case-blind, because
 * nobody types "Build" with the same capitals twice, and the history is already newest-first,
 * so recency needs no sorting: whatever matched most recently is simply found first.
 *
 * A name that starts with what was typed beats one that merely contains it - typing "Build 1."
 * means the beginning of a name, not a fragment buried in one.
 */
function subjectSuggestions(typed, subjects, limit = 4) {
  if (window.SubjectSearch) {
    return window.SubjectSearch.suggest(typed, window.SubjectSearch.buildIndex(subjects || []), limit);
  }
  const q = String(typed || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (q.length < 2) return [];
  const key = (s) => s.toLowerCase().replace(/[^a-z0-9а-яё]+/gi, ' ').trim();
  const seen = new Set();
  const starts = [], holds = [];
  for (const s of subjects || []) {
    const text = String(s || '').trim();
    if (!text) continue;
    const low = text.toLowerCase();
    const k = key(text);
    if (!k || seen.has(k)) continue;
    if (low.startsWith(q)) { seen.add(k); starts.push(text); }
    else if (low.includes(q)) { seen.add(k); holds.push(text); }
    if (starts.length >= limit) break;
  }
  return starts.concat(holds).slice(0, limit);
}

/** Which suggestion the keyboard is on, and what is currently offered. */
const sugg = { items: [], cur: -1 };

/**
 * Draw the matches, each offering the number that is actually free.
 *
 * The row leads with what you would commit, not with what exists: an existing name is by
 * definition taken, so filling the field with it verbatim only moves the work along one step.
 * The name it came from is shown underneath, because that is what makes the offer trustworthy.
 */
function renderSubjectSuggestions(typed, subjects) {
  const host = $('subject-sugg');
  if (!host) return;
  const found = subjectSuggestions(typed, subjects);
  // Once the field already holds one of them exactly, the list has nothing left to offer.
  const nameKey = (value) => window.SubjectSearch
    ? window.SubjectSearch.normalized(value)
    : String(value).trim().toLowerCase();
  const same = (a, b) => nameKey(a) === nameKey(b);
  // Deduplicated by what would be COMMITTED, not by where it came from. A whole series maps
  // onto one free number - #1, #2 and #3 all point at #4 - and offering that number three
  // times over is three rows saying one thing. Measured on the real history: typing "Build 1."
  // produced the identical suggestion three times.
  const byUse = new Set();
  sugg.items = [];
  for (const candidate of found) {
    // SubjectSearch returns an actionable row. Keep the legacy string branch solely for a
    // partially updated installation, where app.js may be newer than subject-search.js.
    let use; let from; let taken; let reason;
    if (candidate && typeof candidate === 'object') {
      use = String(candidate.use || candidate.subject || '').trim();
      from = String(candidate.from || '').trim();
      taken = !!candidate.taken;
      reason = candidate.reason || '';
    } else {
      const text = String(candidate || '').trim();
      const next = commitNameCheck(text, subjects).suggestion;
      use = next || text;
      from = next ? text : '';
      taken = !next;
      reason = next ? 'series' : '';
    }
    const useKey = nameKey(use);
    if (!use || same(use, typed) || byUse.has(useKey)) continue;
    byUse.add(useKey);
    // No numbering to advance means the offer IS an existing name; saying so keeps it useful
    // for recall without pretending it is free.
    sugg.items.push({ use, from, taken, reason });
  }
  sugg.cur = -1;
  $('commit-subject').removeAttribute('aria-activedescendant');
  if (!sugg.items.length) {
    host.classList.add('hidden'); host.innerHTML = '';
    $('commit-subject').setAttribute('aria-expanded', 'false');
    $('commit-subject').removeAttribute('aria-activedescendant');
    return;
  }

  host.innerHTML = sugg.items.map((it, i) => {
    const sourceKey = it.reason === 'unnumbered-first' ? 'commit.afterUnnumbered'
      : it.reason === 'series' ? 'commit.afterSeries' : 'commit.after';
    return '<div class="ss-row" id="subject-sugg-' + i + '" role="option" aria-selected="false" tabindex="-1" data-i="' + i + '">' +
      '<span class="ss-use">' + esc(it.use) + '</span>' +
      (it.from ? '<span class="ss-from' + (it.reason ? ' related' : '') + '">' + esc(t(sourceKey, { name: it.from })) + '</span>'
        : it.taken ? '<span class="ss-from taken">' + esc(t('commit.alreadyThere')) + '</span>' : '') +
    '</div>';
  }).join('');
  host.classList.remove('hidden');
  positionSubjectSuggestions();
  $('commit-subject').setAttribute('aria-expanded', 'true');
  for (const row of host.querySelectorAll('.ss-row')) {
    // mousedown, not click: the field loses focus first otherwise and the list is gone by the
    // time the click lands.
    row.onmousedown = (e) => { e.preventDefault(); acceptSuggestion(+row.dataset.i); };
  }
}

function positionSubjectSuggestions() {
  const host = $('subject-sugg'), rect = $('commit-subject').getBoundingClientRect();
  const above = rect.top - 12, below = innerHeight - rect.bottom - 12;
  const up = below < 190 && above > below;
  host.style.maxHeight = Math.max(24, Math.min(190, up ? above : below)) + 'px';
  const width = Math.min(rect.width, innerWidth - 24);
  host.style.width = width + 'px';
  host.style.left = Math.max(12, Math.min(innerWidth - width - 12, rect.left)) + 'px';
  host.style.top = (up ? rect.top - host.getBoundingClientRect().height - 3 : rect.bottom + 3) + 'px';
}

function highlightSuggestion(i) {
  const host = $('subject-sugg');
  sugg.cur = i;
  for (const row of host.querySelectorAll('.ss-row')) {
    const on = +row.dataset.i === i;
    row.classList.toggle('on', on);
    row.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  const input = $('commit-subject');
  if (i >= 0) input.setAttribute('aria-activedescendant', 'subject-sugg-' + i);
  else input.removeAttribute('aria-activedescendant');
}

function acceptSuggestion(i) {
  const it = sugg.items[i];
  if (!it) return;
  const input = $('commit-subject');
  input.value = it.use;
  input.focus();
  closeSuggestions();
  renderSubjectHint().catch(() => {});
}

function closeSuggestions() {
  sugg.items = []; sugg.cur = -1;
  const host = $('subject-sugg');
  if (host) { host.classList.add('hidden'); host.innerHTML = ''; }
  const input = $('commit-subject');
  if (input) {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
}

let subjectHintSeq = 0;

/** Say whether the name being typed has been used, and offer the next free number if it has. */
async function renderSubjectHint() {
  const el = $('subject-hint');
  const input = $('commit-subject');
  if (!el || !input) return;
  const typed = input.value;
  const forRepo = state.repo;
  const seq = ++subjectHintSeq;
  if (!typed.trim()) {
    closeSuggestions();
    el.classList.add('hidden');
    const emptyBadge = $('subject-badge');
    if (emptyBadge) emptyBadge.classList.add('hidden');
    return;
  }
  const subjects = await loadSubjects(false);
  // A repository switch or another keystroke can land while Git is reading 2000 subjects.
  // An older response must never overwrite the newer query's hint or dropdown.
  if (seq !== subjectHintSeq || state.repo !== forRepo || input.value !== typed) return;
  if (!Array.isArray(subjects)) {
    closeSuggestions();
    el.classList.add('hidden');
    const failedBadge = $('subject-badge');
    if (failedBadge) failedBadge.classList.add('hidden');
    return;
  }
  const r = commitNameCheck(typed, subjects);
  const badge = $('subject-badge');
  renderSubjectSuggestions(typed, subjects);

  // A good name needs no sentence: a tick in the field says it, and the words are kept for
  // the cases that need a decision. Nothing on screen has to be read when nothing is wrong.
  if (badge) {
    badge.className = 'subject-badge ' + r.state;
    badge.textContent = r.state === 'free' ? '✓' : r.state === 'related' ? '~' : r.state === 'empty' ? '' : '!';
    badge.title = r.state === 'free' ? t('commit.nameFree')
      : r.state === 'similar' ? t('commit.nameSimilar', { name: r.like })
      : r.state === 'related' ? t(r.reason === 'unnumbered-first'
        ? 'commit.nameUnnumberedFirst' : 'commit.nameRelated',
      { name: r.reason === 'unnumbered-first' ? (r.like || r.series) : (r.series || r.like) })
      : r.state === 'taken' ? t('commit.nameTaken') : '';
    badge.classList.toggle('hidden', r.state === 'empty');
  }
  if (r.state === 'empty') { el.className = 'subject-hint hidden'; el.textContent = ''; return; }
  if (r.state === 'free') {
    // The visible tick is intentionally quiet; this live, visually-hidden equivalent keeps
    // the same answer available to screen-reader users.
    el.className = 'subject-hint sr-only';
    el.textContent = t('commit.nameFree');
    return;
  }
  el.classList.remove('hidden');
  el.className = 'subject-hint ' + r.state;
  // The neighbours matter as much as the verdict: seeing "already: 1, 2, 3" is what tells you
  // the numbering is a real series rather than a coincidence.
  const nearValues = (r.near || []).filter((n) => !(r.inferredFirst && n === 1));
  const near = nearValues.length
    ? ' · ' + t('commit.nameNear', { list: nearValues.slice(-6).join(', ') })
    : '';
  // A near-miss is worth more warning than a duplicate, not less: an exact repeat is at least
  // findable afterwards, while "Arena updatea #3" hides from every search for the real name.
  const verdict = r.state === 'similar' ? t('commit.nameSimilar', { name: r.like })
    : r.state === 'related' ? t(r.reason === 'unnumbered-first'
      ? 'commit.nameUnnumberedFirst' : 'commit.nameRelated',
    { name: r.reason === 'unnumbered-first' ? (r.like || r.series) : (r.series || r.like) })
    : t('commit.nameTakenAs', { name: r.like || typed });
  el.innerHTML = '<b>' + esc(verdict) +
    '</b>' + esc(near);

  // Naming the commit is not enough on its own - it has to be checkable. This jumps to All
  // Commits with that exact subject already in the search, so the claim can be verified in a
  // click instead of hunted for by hand.
  if (r.like) {
    const show = document.createElement('button');
    show.className = 'sh-use';
    show.textContent = t('commit.nameShow');
    show.onclick = (e) => {
      e.preventDefault();
      openCommitSearch();
      const inp = $('csearch-input');
      inp.value = r.like;
      commitSearch.q = r.like;
      computeSearch();
      updateSearchCount();
      renderCommitRows(true);
    };
    el.appendChild(show);
  }
  if (r.suggestion) {
    const b = document.createElement('button');
    b.className = 'sh-use';
    b.textContent = t('commit.nameUse', { name: r.suggestion });
    b.onclick = (e) => {
      e.preventDefault();
      input.value = r.suggestion;
      input.focus();
      renderSubjectHint().catch(() => {});
    };
    el.appendChild(b);
  }
}

async function loadHistoryInner(limit = 300) {
  const seq = ++historySeq;
  const forRepo = state.repo;
  const freshness = overviewFreshness, refsSig = historySignature();
  const commits = await invoke('git:log', { repo: forRepo, limit });
  // Two loads can interleave (setView does not await). Whoever started last owns the
  // table - and a load started before a repo switch must never paint into the new one.
  if (seq !== historySeq || state.repo !== forRepo || freshness !== overviewFreshness || refsSig !== historySignature()) return false;
  // A repository git cannot read yet - mid-clone, a bad path, no commits at all - answers
  // with something that is not a list. Storing it turned the next step into "commits is
  // not iterable" and left History showing the previous repository's rows.
  state.commits = Array.isArray(commits) ? commits : [];
  historyStateRepo = forRepo;
  state.graph = computeGraph(state.commits);
  // The history reloaded under an open search (a fetch, a poll): recompute against the new
  // list so highlights and the count follow it rather than pointing at rows that moved.
  if (commitSearch.q.trim()) { computeSearch(); updateSearchCount(); }
  renderCommitRows(true);
  return true;
}

const ROW_BUFFER = 12; // drawn above and below the viewport, so scrolling is not blank

/** Which slice of the history is currently on screen. */
function rowWindow() {
  const box = $('history-top');
  const total = state.commits.length;
  if (!box || !total) return { start: 0, end: 0, total };
  const first = Math.floor(box.scrollTop / ROW_H);
  const visible = Math.ceil((box.clientHeight || 400) / ROW_H);
  const start = Math.max(0, first - ROW_BUFFER);
  const end = Math.min(total, first + visible + ROW_BUFFER);
  return { start, end, total };
}

/** The one-glyph answer to "is this commit shared yet?". */
function syncDot(c) {
  if (c.incoming) return '<span class="sync-dot in" title="Not pulled yet - on the server, not in your branch">↓</span>';
  if (c.unpushed) return '<span class="sync-dot out" title="Not pushed yet - only on this machine">↑</span>';
  return '';
}

/**
 * Ctrl+F over the whole history.
 *
 * Highlight in place, never filter: a filtered list loses the graph and the sense of when a
 * commit sits relative to its neighbours, which is half of why you open the history at all.
 * So matches are marked, non-matches dimmed, and you step between them. "Similar" is the
 * bounded near-miss layer: ordered related phrases and a word one or two typos away. It is
 * shown more faintly and stays toggleable, because "find that message I half-remember" is
 * the actual task as often as an exact spelling is.
 */
const commitSearch = { open: false, q: '', tokens: [], fuzzy: true, hits: [], cur: -1, byIndex: new Map() };

function csEsc(s) { return esc(s); }
/** Every [start,end) where `token` occurs in `text` (case-insensitive). */
function csRanges(text, token) {
  const out = [];
  if (!text || !token) return out;
  // `ё` and `е` share a search key. They are both one UTF-16 code unit, so normalising just
  // this pair preserves the raw offsets used to wrap <mark>.
  const low = text.toLowerCase().replace(/ё/g, 'е');
  const wanted = String(token).toLowerCase().replace(/ё/g, 'е');
  let from = 0; let k;
  while ((k = low.indexOf(wanted, from)) !== -1) {
    out.push([k, k + wanted.length]); from = k + wanted.length;
  }
  return out;
}
function csRangesAll(text, tokens) {
  let out = [];
  for (const t of tokens) out = out.concat(csRanges(text, t));
  return out;
}
function csMerge(ranges) {
  if (!ranges || ranges.length < 2) return ranges || [];
  const rs = ranges.slice().sort((a, b) => a[0] - b[0]);
  const out = [rs[0].slice()];
  for (let i = 1; i < rs.length; i++) {
    const last = out[out.length - 1];
    if (rs[i][0] <= last[1]) last[1] = Math.max(last[1], rs[i][1]);
    else out.push(rs[i].slice());
  }
  return out;
}
/** Escape `text`, wrapping the given ranges in <mark>. */
function csMark(text, ranges) {
  const m = csMerge(ranges);
  if (!m.length) return csEsc(text);
  let html = ''; let pos = 0;
  for (const [s, e] of m) { html += csEsc(text.slice(pos, s)) + '<mark>' + csEsc(text.slice(s, e)) + '</mark>'; pos = e; }
  return html + csEsc(text.slice(pos));
}
/** Letters of `needle` appear in order somewhere in `hay` (a fuzzy-finder subsequence). */
function csSubseq(needle, hay) {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) if (hay[j] === needle[i]) i++;
  return i === needle.length;
}
/** Levenshtein(a,b) <= thr, bailing out the moment a whole row exceeds it. */
function csClose(a, b, thr) {
  if (Math.abs(a.length - b.length) > thr) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < best) best = cur[j];
    }
    if (best > thr) return false;
    prev = cur;
  }
  return prev[b.length] <= thr;
}
function csWords(s) { return (s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean); }

function computeSearch() {
  commitSearch.byIndex = new Map();
  commitSearch.hits = [];
  const q = (commitSearch.q || '').trim().slice(0, 256);
  commitSearch.tokens = window.SubjectSearch
    ? window.SubjectSearch.normalized(q).split(/\s+/).filter(Boolean)
    : q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!q) { commitSearch.cur = -1; return; }
  const toks = commitSearch.tokens;
  const flat = q.toLowerCase().replace(/\s+/g, '');
  const commits = state.commits || [];
  const ranked = [];
  // Parse the query once and reuse the immutable metadata already built for every commit.
  // Calling match(query, subject) here used to rebuild both sides 2,000 times per keypress.
  const semanticByRank = window.SubjectSearch
    ? new Map(window.SubjectSearch.search(q, commits, commitSearch.fuzzy)
      .map((row) => [row.rank, row.match]))
    : null;
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    const subj = c.subject || ''; const auth = c.author || ''; const em = c.email || '';
    const sha = (c.sha || '').toLowerCase(); const sh = c.short || '';
    let type = null;
    let score = 0;
    let markTokens = toks;
    if (window.SubjectSearch) {
      const semantic = semanticByRank.get(i);
      if (semantic && semantic.matched) {
        // A related clause/series is a real semantic hit, not a typo. It keeps the solid hit
        // treatment; only bounded edit-distance results obey the "similar" toggle.
        type = semantic.type === 'similar' ? 'similar' : 'exact';
        score = Number(semantic.score) || (type === 'exact' ? 700 : 400);
        if (Array.isArray(semantic.tokens) && semantic.tokens.length) markTokens = semantic.tokens;
      }
      // Authors and hashes are not commit subjects. Preserve their literal search without
      // weakening the ordered-clause rules used for messages.
      const metadata = (auth + '\0' + em + '\0' + sha + '\0' + sh).toLowerCase();
      if (toks.length && toks.every((token) => metadata.includes(token)) && score < 920) {
        type = 'exact'; score = 920;
      }
    } else {
      // Defensive fallback for a partial update where subject-search.js is unavailable.
      const hay = (subj + '\0' + auth + '\0' + em + '\0' + sha + '\0' + sh).toLowerCase();
      type = toks.every((token) => hay.includes(token)) ? 'exact' : null;
      score = type ? 900 : 0;
      if (!type && commitSearch.fuzzy) {
        const words = csWords(subj).concat(csWords(auth));
        const covered = toks.every((token) => hay.includes(token) ||
          (token.length >= 3 && words.some((word) => csClose(token, word, token.length >= 6 ? 2 : 1))));
        const asSubseq = flat.length >= 4 && csSubseq(flat,
          (subj + ' ' + auth).toLowerCase().replace(/\s+/g, ''));
        if (covered || asSubseq) { type = 'similar'; score = 400; }
      }
    }
    if (!type) continue;
    commitSearch.byIndex.set(i, {
      type,
      score,
      subj: csRangesAll(subj, markTokens),
      auth: csRangesAll(auth, markTokens),
      sha: csRangesAll(sh, markTokens),
    });
    ranked.push({ i, score });
  }
  // The graph stays chronological; only Enter/Shift+Enter navigation starts at the strongest
  // result. Exact subject > related clause > bounded typo, with recency as the tie-breaker.
  ranked.sort((a, b) => b.score - a.score || a.i - b.i);
  commitSearch.hits = ranked.map((row) => row.i);
  commitSearch.cur = commitSearch.hits.length ? 0 : -1;
}

function updateSearchCount() {
  const el = $('csearch-count'); if (!el) return;
  const n = commitSearch.hits.length;
  if (!commitSearch.q.trim()) { el.textContent = ''; el.classList.remove('none'); return; }
  if (!n) { el.textContent = t('search.none'); el.classList.add('none'); return; }
  el.classList.remove('none');
  const exact = commitSearch.hits.filter((i) => commitSearch.byIndex.get(i).type === 'exact').length;
  const tail = exact < n ? ' (~' + (n - exact) + ')' : '';
  el.textContent = (commitSearch.cur + 1) + '/' + n + tail;
}

function applyCommitSearch() {
  commitSearch.q = $('csearch-input').value;
  computeSearch();
  updateSearchCount();
  renderCommitRows(true);
  if (commitSearch.cur >= 0) revealCommit(commitSearch.hits[commitSearch.cur]);
}
function stepCommitSearch(dir) {
  const n = commitSearch.hits.length; if (!n) return;
  commitSearch.cur = (commitSearch.cur + dir + n) % n;
  updateSearchCount();
  renderCommitRows(true);
  revealCommit(commitSearch.hits[commitSearch.cur]);
}
function openCommitSearch() {
  if (!state.repo) return;
  commitSearch.open = true;
  if (state.view !== 'history') setView('history');
  else loadHistory(false).catch(() => {});
  $('commit-search').classList.remove('hidden');
  const inp = $('csearch-input');
  inp.focus(); inp.select();
}
function closeCommitSearch() {
  commitSearch.open = false;
  commitSearch.q = '';
  const inp = $('csearch-input'); if (inp) inp.value = '';
  $('commit-search').classList.add('hidden');
  computeSearch();
  updateSearchCount();
  renderCommitRows(true);
}

// Preserve local date order, with a fixed eight-character 24-hour clock.
const historyDate = new Intl.DateTimeFormat(undefined, {
  calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
});
function historyTimestamp(ts) {
  const at = new Date(ts);
  if (!Number.isFinite(at.getTime())) return '—';
  const date = esc(historyDate.format(at));
  const time = String(at.getHours()).padStart(2, '0') + ':' +
    String(at.getMinutes()).padStart(2, '0') + ':' + String(at.getSeconds()).padStart(2, '0');
  return `<span title="${date} ${time}"><span class="commit-day">${date}</span> ${time}</span>`;
}

function commitRowEl(c, i, gw) {
  const tr = document.createElement('tr');
  const isHead = c.refs.some(isHeadRef);
  const m = commitSearch.q ? commitSearch.byIndex.get(i) : null;
  const searching = !!commitSearch.q.trim();
  const searchCls = searching
    ? (m ? ' csearch-hit' + (m.type === 'similar' ? ' csearch-similar' : '') +
        (commitSearch.hits[commitSearch.cur] === i ? ' csearch-current' : '') : ' csearch-dim')
    : '';
  tr.className = (state.selectedCommit === c.sha ? 'selected' : '') +
    (c.unpushed ? ' unpushed' : '') + (c.incoming ? ' incoming' : '') + searchCls +
    (isHead ? ' current-head' : '');
  if (isHead) tr.setAttribute('aria-current', 'true');
  const subjHtml = m ? csMark(c.subject, m.subj) : esc(c.subject);
  const authHtml = m ? csMark(c.author, m.auth) : esc(c.author);
  const shaHtml = m ? csMark(c.short, m.sha) : esc(c.short);
  tr.innerHTML =
    `<td class="c-graph">${rowGraphSVG(state.graph.rows[i], state.graph.maxLanes)}</td>` +
    `<td class="c-msg${isHead ? ' head' : ''}">${isHead ? `<span class="current-head-badge">${esc(t('commitView.current'))}</span>` : ''}${reflabelHTML(c.refs)}<span class="c-subj">${subjHtml}</span></td>` +
    `<td class="c-author"><span class="who">${avatarHTML(c.author, c.email)}${profileEditor.nameHTML(c.author, c.email, authHtml)}</span></td>` +
    `<td class="c-sha">${syncDot(c)}${shaHtml}</td>` +
    `<td class="c-date">${historyTimestamp(c.ts)}</td>`;
  // Keyed by sha, not by row index: the day an "Uncommitted changes" pseudo-row is
  // added at the top, index-based lookup would silently select the neighbour.
  tr.dataset.sha = c.sha;
  tr.onclick = () => selectCommit(c);
  tr.oncontextmenu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e.clientX, e.clientY, [
      { label: t('commitView.menu'), hint: t('commitView.menuHint'), action: () => checkoutCommit(c) },
      { label: t('commitView.copySha'), action: () => navigator.clipboard.writeText(c.sha).catch(() => {}) },
    ]);
  };
  return tr;
}

/** A spacer standing in for rows that are not drawn, so the scrollbar stays honest. */
function spacerRow(rows) {
  const tr = document.createElement('tr');
  tr.className = 'vspace';
  tr.innerHTML = `<td colspan="5" style="height:${rows * ROW_H}px;padding:0;border:0"></td>`;
  return tr;
}

let drawnWindow = { start: -1, end: -1 };
function renderCommitRows(force) {
  if (!state.commits) return;
  const { start, end, total } = rowWindow();
  if (!force && start === drawnWindow.start && end === drawnWindow.end) return;
  drawnWindow = { start, end };
  const gw = state.graph.maxLanes * LANE_W;
  // Defensive: a missing element here should not take the whole history view down
  // with it - the columns would merely fall back to their CSS widths.
  const gcol = $('col-graph');
  // + GRAPH_PAD: the cell has a left padding, which comes out of the SAME column width.
  // Sizing the column to the drawing alone clipped the leftmost lane by exactly that.
  if (gcol) gcol.style.width = (gw + GRAPH_PAD) + 'px';
  const tb = $('commit-rows');
  const frag = document.createDocumentFragment();
  if (start > 0) frag.appendChild(spacerRow(start));
  for (let i = start; i < end; i++) frag.appendChild(commitRowEl(state.commits[i], i, gw));
  if (end < total) frag.appendChild(spacerRow(total - end));
  tb.innerHTML = '';
  tb.appendChild(frag);
  // Only the rows actually on screen: scrolling a long history should not fetch a picture
  // for every author who ever committed.
  loadAvatars(state.commits.slice(start, end).map((c) => c && c.email));
}

/** Bring a commit into view by index, drawing its row if it is outside the window. */
function revealCommit(i) {
  const box = $('history-top');
  if (!box || i < 0) return;
  const top = i * ROW_H;
  if (top < box.scrollTop) box.scrollTop = top;
  else if (top + ROW_H > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW_H - box.clientHeight;
  renderCommitRows();
}
let commitSeq = 0;
let fileSeq = 0; // bumped per file request, so a slow read cannot overwrite a newer one
/**
 * Show one commit in the detail panel.
 *
 * @param {object} c              the commit from state.commits
 * @param {{scroll?: boolean}} o  scroll the row into view - only when WE picked the
 *                                commit. Doing it on a user click yanks the list out
 *                                from under the cursor mid-click.
 */
async function selectCommit(c, { scroll = false } = {}) {
  const seq = ++commitSeq;
  state.selectedCommit = c.sha;

  // Repaint the selection directly. This used to call loadHistoryInner(), i.e. re-run
  // git log and rebuild all 300 rows (each with a generated SVG graph cell) to move one
  // highlight - which is why clicking down a run of commits flickered.
  if (scroll) revealCommit(state.commits.findIndex((x) => x.sha === c.sha));
  for (const tr of $('commit-rows').children) {
    if (tr.dataset.sha) tr.classList.toggle('selected', tr.dataset.sha === c.sha);
  }

  $('commit-meta').innerHTML =
    `<b>${esc(c.subject)}</b> · <span class="c-sha">${esc(c.short)}</span> · ${esc(c.author)} · ${new Date(c.ts).toLocaleString()}`;
  $('commit-meta').title = c.subject;

  // Everything below belongs to the commit being replaced.
  state.tree = null;
  $('commit-tree').innerHTML = '';
  $('commit-file').innerHTML = '';
  $('commit-file-head').textContent = '';
  const files = await invoke('git:commitFiles', { repo: state.repo, sha: c.sha, parents: c.parents });
  if (seq !== commitSeq) return; // a newer click won while we were fetching

  // Only the visible tab. Rendering all three meant a commit touching 1900 files built
  // 1900 rows twice over and fetched commitDetail even when you were looking at the
  // diff. The others are drawn the first time they are opened, and remembered.
  state.tabDrawn = { commit: false, changes: false, tree: false };
  state.tabFiles = files;
  drawTab(state.commitTab, c, seq);
}

/** Tab 1: what this commit is, and everything it touched. */
async function renderCommitTab(c, files) {
  const info = $('commit-info');
  const d = await invoke('git:commitDetail', { repo: state.repo, sha: c.sha }).catch(() => null);
  if (state.selectedCommit !== c.sha) return;
  const det = d || { subject: c.subject, body: '', parents: [], refs: c.refs, author: c.author, email: c.email, ts: c.ts, sha: c.sha };
  const when = new Date(det.ts || c.ts).toLocaleString();
  const parents = (det.parents || []).map((p) =>
    `<a class="plink" data-sha="${esc(p.sha)}">${esc(p.short)}</a> <span class="muted">${esc(p.subject)}</span>`).join('<br />');
  info.innerHTML =
    // Fork's order, which is what this panel is measured against: who and when, then the
    // identifying rows, then the message. The message last means it can run as long as it
    // likes without pushing anything the reader needs above it off the top.
    `<div class="ci-head">${avatarHTML(det.author || c.author, det.email || c.email)}<div class="ci-who">` +
      `<div><b>${profileEditor.nameHTML(det.author || c.author, det.email || c.email, esc(det.author || c.author))}</b> <span class="muted">${esc(det.email || '')}</span></div>` +
      `<div class="muted ci-when">${esc(when)}</div></div></div>` +
    (det.refs && det.refs.length ? `<div class="ci-row"><span class="ci-k">Refs</span><span class="ci-v">${reflabelHTML(det.refs)}</span></div>` : '') +
    `<div class="ci-row"><span class="ci-k">SHA</span><span class="ci-v mono">${esc(det.sha || c.sha)}</span></div>` +
    (parents ? `<div class="ci-row"><span class="ci-k">Parents</span><span class="ci-v">${parents}</span></div>` : '') +
    `<div class="ci-subject">${esc(det.subject || c.subject)}</div>` +
    (det.body ? `<div class="ci-body">${esc(det.body)}</div>` : '');
  loadAvatars([det.email || c.email]);
  for (const a of info.querySelectorAll('.plink')) {
    a.onclick = () => {
      const p = state.commits.find((x) => x.sha === a.dataset.sha);
      if (p) selectCommit(p, { scroll: true }).catch(() => {});
      else toast('That commit is outside the loaded history', 'warn');
    };
  }
  $('commit-files-head').textContent = files.length
    ? `Changed files · ${files.length}`
    : 'Changed files';
  const ul = $('commit-files-info');
  ul.innerHTML = '';
  ul.appendChild(fileListFrag(files, (f) => {
    // The Commit tab lists the files; clicking one is a request to SEE it, so hand over
    // to the tab that shows diffs rather than making them find it again.
    setCommitTab('changes');
    const row = [...$('commit-files').children].find((li) => li.dataset.path === f.path);
    if (row) row.click();
  }));
  if (!files.length) ul.innerHTML = '<li class="empty">No file changes in this commit.</li>';
}

/** Shared builder for both flat file lists, so their look and behaviour cannot drift. */
function fileListFrag(files, onPick) {
  const frag = document.createDocumentFragment();
  for (const f of files) {
    const li = document.createElement('li');
    li.dataset.path = f.path;
    li.innerHTML = `<span class="code ${codeClass(f.code)}">${esc(f.code)}</span><span class="fp">${esc(f.path)}</span>`;
    // A rename shows only its destination, which on its own reads as a brand-new file.
    if (f.from) li.title = `renamed from ${f.from}`;
    li.onclick = () => onPick(f, li);
    frag.appendChild(li);
  }
  return frag;
}

/** Tab 2: the file list and diff this panel has always had. */
function renderChangesTab(c, files) {
  const ul = $('commit-files');
  ul.innerHTML = '';
  $('commit-diff').innerHTML = '';
  ul.appendChild(fileListFrag(files, async (f, li) => {
    for (const x of ul.children) x.classList.remove('selected');
    li.classList.add('selected');
    const my = ++fileSeq;
    const d = await invoke('git:commitFileDiff', { repo: state.repo, sha: c.sha, file: f.path, from: f.from })
      .catch(() => ({ text: '' }));
    if (my !== fileSeq || state.selectedCommit !== c.sha) return;
    renderDiff($('commit-diff'), d.text);
  }));
  if (ul.firstChild && ul.firstChild.dataset) ul.firstChild.click();
}

// ---- Commit detail tabs --------------------------------------------------
/**
 * Which tab is showing. Deliberately NOT reset when a different commit is selected:
 * the usual reason to click down a run of commits is one fixed question ("what did each
 * of these touch?"), and snapping back to Commit every time would cost a click per row.
 */
/** Draw one detail tab if it has not been drawn for the current commit yet. */
function drawTab(tab, c, seq) {
  if (!c || (state.tabDrawn && state.tabDrawn[tab])) return;
  const files = state.tabFiles || [];
  if (state.tabDrawn) state.tabDrawn[tab] = true;
  if (tab === 'commit') renderCommitTab(c, files);
  else if (tab === 'changes') renderChangesTab(c, files);
  else if (tab === 'tree') loadTreeTab(c, files, seq === undefined ? commitSeq : seq);
}

function setCommitTab(tab) {
  state.commitTab = tab;
  for (const b of document.querySelectorAll('#commit-tabs .ctab')) {
    b.classList.toggle('active', b.dataset.ctab === tab);
  }
  for (const p of document.querySelectorAll('.ctab-pane')) {
    p.classList.toggle('hidden', p.id !== 'cpane-' + tab);
  }
  const c = state.commits.find((x) => x.sha === state.selectedCommit);
  if (c) drawTab(tab, c);
}

// ---- File tree -----------------------------------------------------------
/** Fold a flat path list into nested nodes. 24k paths cost ~16ms, so this is eager. */
function buildTree(paths, changed) {
  const root = { name: '', path: '', dir: true, kids: new Map() };
  for (const p of paths) {
    const parts = p.split('/');
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      const name = parts[i];
      let kid = node.kids.get(name);
      if (!kid) {
        kid = { name, path: parts.slice(0, i + 1).join('/'), dir: !last, kids: last ? null : new Map() };
        node.kids.set(name, kid);
      }
      node = kid;
    }
  }
  // Mark folders that contain something this commit touched, so a collapsed tree still
  // shows where to look.
  const changedDirs = new Set();
  for (const p of changed.keys()) {
    let i = p.indexOf('/');
    while (i > -1) { changedDirs.add(p.slice(0, i)); i = p.indexOf('/', i + 1); }
  }
  return { root, changedDirs };
}

const TREE_AUTO_EXPAND_CAP = 40; // above this, opening every changed folder is a wall of rows

async function loadTreeTab(c, files, seq) {
  const box = $('commit-tree');
  box.innerHTML = '<div class="ftree-msg">Loading…</div>';
  const paths = await invoke('git:treeFiles', { repo: state.repo, sha: c.sha }).catch(() => []);
  if (seq !== commitSeq || state.selectedCommit !== c.sha) return; // a newer commit won
  const changed = new Map(files.map((f) => [f.path, f]));
  const { root, changedDirs } = buildTree(paths, changed);
  state.tree = { sha: c.sha, root, changed, changedDirs, paths };
  // Keep only folders that actually exist in THIS tree: a Set that only ever grows
  // leaks expanded paths across commits and, worse, across repositories.
  const live = new Set();
  for (const p of paths) {
    let i = p.indexOf('/');
    while (i > -1) { live.add(p.slice(0, i)); i = p.indexOf('/', i + 1); }
  }
  state.treeOpen = new Set([...(state.treeOpen || [])].filter((d) => live.has(d)));
  // Open the way to what changed, unless that means opening half the project.
  if (changedDirs.size <= TREE_AUTO_EXPAND_CAP) {
    for (const d of changedDirs) if (live.has(d)) state.treeOpen.add(d);
  }
  renderCommitTree();
}

function renderCommitTree() {
  const box = $('commit-tree');
  const t = state.tree;
  box.innerHTML = '';
  if (!t) return;
  const filter = ($('ftree-filter').value || '').trim().toLowerCase();
  const only = $('ftree-changed-only').checked;

  if (filter || only) {
    // Filtering is a different question ("where is X?"), so answer it with a flat list
    // of full paths rather than a tree the user still has to walk.
    let list = only ? [...t.changed.keys()] : t.paths;
    if (filter) list = list.filter((p) => p.toLowerCase().includes(filter));
    const frag = document.createDocumentFragment();
    for (const p of list.slice(0, 500)) frag.appendChild(treeFileRow(p, p, 8));
    if (!list.length) frag.appendChild(msgRow(only ? 'This commit changed nothing.' : 'No file matches.'));
    else if (list.length > 500) frag.appendChild(msgRow(`… ${list.length - 500} more matches - narrow the filter.`));
    box.appendChild(frag);
    return;
  }
  box.appendChild(dirChildren(t.root, 0));
}

function msgRow(text) {
  const d = document.createElement('div');
  d.className = 'ftree-msg';
  d.textContent = text;
  return d;
}

/** Children of one folder. Sorted folders-first, then by name, like every file browser. */
function dirChildren(node, depth) {
  const frag = document.createDocumentFragment();
  const kids = [...node.kids.values()].sort((a, b) =>
    a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name));
  for (const k of kids) {
    if (k.dir) frag.appendChild(dirNode(k, depth));
    else frag.appendChild(treeFileRow(k.path, k.name, 8 + depth * 14));
  }
  return frag;
}

function dirNode(node, depth) {
  const t = state.tree;
  const wrap = document.createElement('div');
  wrap.className = 'ftnode';
  const row = document.createElement('div');
  const open = state.treeOpen.has(node.path);
  row.className = 'ftrow dir' + (t.changedDirs.has(node.path) ? ' has-changed' : '');
  row.style.paddingLeft = (8 + depth * 14) + 'px';
  row.innerHTML = `<span class="tw">${open ? '▾' : '▸'}</span><span class="fn">${esc(node.name)}</span>`;
  const kidsBox = document.createElement('div');
  kidsBox.className = 'ftkids';
  // Children are built on first expand: a Unity project is thousands of folders, and
  // building all of them up front is the difference between instant and a stall.
  if (open) kidsBox.appendChild(dirChildren(node, depth + 1));
  row.onclick = () => {
    const nowOpen = !state.treeOpen.has(node.path);
    if (nowOpen) {
      state.treeOpen.add(node.path);
      if (!kidsBox.firstChild) kidsBox.appendChild(dirChildren(node, depth + 1));
      kidsBox.classList.remove('hidden');
    } else {
      state.treeOpen.delete(node.path);
      kidsBox.classList.add('hidden');
    }
    row.querySelector('.tw').textContent = nowOpen ? '▾' : '▸';
  };
  wrap.appendChild(row);
  wrap.appendChild(kidsBox);
  return wrap;
}

function treeFileRow(path, label, pad) {
  const t = state.tree;
  const ch = t && t.changed.get(path);
  const row = document.createElement('div');
  row.className = 'ftrow' + (ch ? ' changed' : '') + (state.treeFile === path ? ' selected' : '');
  row.style.paddingLeft = pad + 'px';
  row.dataset.path = path;
  row.innerHTML = (ch ? `<span class="code ${codeClass(ch.code)}">${esc(ch.code)}</span>` : '<span class="tw sp"></span>') +
    `<span class="fn">${esc(label)}</span>`;
  if (ch && ch.from) row.title = `renamed from ${ch.from}`;
  row.onclick = () => openTreeFile(path);
  return row;
}

/**
 * Show one file from the tree.
 *
 * A file this commit changed opens as a DIFF, because it carries the same M/A/D badge as
 * the Changes tab and clicking that badge there gives a diff - same marker, same result.
 * Everything else opens as its content at that commit, which is the point of the tab.
 */
async function openTreeFile(path) {
  const t = state.tree;
  if (!t) return;
  state.treeFile = path;
  for (const r of $('commit-tree').querySelectorAll('.ftrow')) {
    r.classList.toggle('selected', r.dataset.path === path);
  }
  const ch = t.changed.get(path);
  const head = $('commit-file-head');
  const pre = $('commit-file');
  head.textContent = path + (ch ? '  ·  diff in this commit' : '  ·  contents at this commit');
  pre.innerHTML = '<span class="ln meta">Loading…</span>';
  const my = ++fileSeq;
  const sha = t.sha;
  const stale = () => my !== fileSeq || !state.tree || state.tree.sha !== sha;
  if (ch) {
    const d = await invoke('git:commitFileDiff', { repo: state.repo, sha, file: path, from: ch.from })
      .catch(() => ({ text: '' }));
    if (stale()) return;
    renderDiff(pre, d.text);
    return;
  }
  const r = await invoke('git:fileAtCommit', { repo: state.repo, sha, file: path }).catch(() => ({ error: 'read failed' }));
  if (stale()) return;
  if (r.binary) { pre.innerHTML = `<span class="ln meta">Binary file · ${esc(r.size)} bytes</span>`; return; }
  if (r.tooLarge) { pre.innerHTML = '<span class="ln meta">File too large to preview.</span>'; return; }
  // A submodule is a gitlink, not a blob, so git's own message is plumbing noise.
  if (r.error) {
    const msg = /exists on disk, but not in|does not exist in/.test(r.error)
      ? 'Not a file in this commit (it may be a submodule).' : r.error;
    pre.innerHTML = `<span class="ln meta">${esc(msg)}</span>`;
    return;
  }
  renderPlain(pre, r.text || '(empty file)');
}

/**
 * The git hook that speaks to people who never open this app.
 *
 * Reported plainly, including the case we refuse to touch: a repository that already has
 * its own pre-commit hook keeps it, because that hook might be the thing running their
 * tests.
 */



/** One list, or the reason it could not be read - never an empty list standing in for both. */
function fillTeamList(listId, countId, result, key, rowHtml) {
  const ul = $(listId);
  ul.innerHTML = '';
  if (!result.ok) {
    ul.innerHTML = `<li class="empty">${esc(result.error || 'could not read this')}</li>`;
    $(countId).textContent = '';
    return;
  }
  const items = result[key] || [];
  $(countId).textContent = items.length || '';
  if (!items.length) { ul.innerHTML = '<li class="empty">Nothing here.</li>'; return; }
  for (const it of items) {
    const li = document.createElement('li');
    li.innerHTML = rowHtml(it);
    ul.appendChild(li);
  }
}

// ---- Coordination --------------------------------------------------------
/**
 * The integration branch decides when a claim frees: a lock resolves once the file stops
 * differing from it. Point it at a branch the team does not merge into and nothing ever
 * resolves - which is how two people ended up holding 35 and 5 claims on files they had
 * not touched in weeks.
 */
function sharedBranches(current) {
  const remotes = ((state.branches && state.branches.remote) || []).map((b) => b.name);
  // Shared branches only: "Dani/feature-3" is somebody's own work, never the one
  // everyone merges into.
  const shared = [...new Set(remotes
    .map((n) => n.replace(/^[^/]+\//, ''))
    .filter((n) => n && !n.includes('/') && n !== 'HEAD'))];
  if (current && !shared.includes(current)) shared.unshift(current);
  return shared;
}
function fillIntegrationBranch(current, shared_, setBy) {
  const sel = $('integration-select'), shared = sharedBranches(current);
  sel.innerHTML = shared.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  sel.value = current || '';
  // Say where the value came from. Without this the select looks like a personal
  // preference, which is exactly the misreading that let two machines disagree.
  $('integ-by').textContent = shared_
    ? (setBy ? t('coord.teamSettingBy', { name: shortOwner(setBy) }) : t('coord.teamSetting'))
    : t('coord.notShared');
  $('integ-by').title = shared_
    ? 'Everyone on this project resolves locks against this branch.'
    : 'Only this machine uses this branch. Pick it again to publish it to the team.';
}

/**
 * Say so when the setting cannot be right.
 *
 * If your branch tracks origin/dev but coordination resolves against main, every claim
 * you make is permanent. From the outside that just looks like locking is broken, so it
 * is worth stating plainly, with the fix one click away.
 */
function warnIntegrationMismatch(current, shared) {
  const up = (state.overview && state.overview.branch && state.overview.branch.upstream) || '';
  const tracked = up.includes('/') ? up.slice(up.indexOf('/') + 1) : '';
  const looksWrong = current && tracked && !tracked.includes('/') && tracked !== current && shared.includes(tracked);
  $('coord-warn').classList.toggle('hidden', !looksWrong);
  if (!looksWrong) return;
  $('coord-warn-text').innerHTML =
    esc(t('coord.mismatch', { current, tracked }));
  $('btn-fix-integration').textContent = t('coord.useBranch', { branch: tracked });
  $('btn-fix-integration').onclick = () => setIntegrationBranch(tracked);
}

async function setIntegrationBranch(name) {
  if (!name || !state.repo) return;
  const res = await invoke('lock:setIntegrationBranch', { repo: state.repo, value: name });
  // Either the whole project moved, or nothing did. There is no third outcome worth
  // offering: a branch set on one machine only is the bug this setting exists to prevent.
  if (res && res.ok === false) toast(res.error || 'could not change the integration branch', 'err');
  else toastCompleted(`Locks now resolve against ${name}, for everyone on this project`, res);
  await refreshActive();
  if (state.view === 'coord') renderCoord();
}

/** Release every claim in one call - the engine already batches, the UI never asked. */
async function unlockAllMine() {
  const mine = ((state.overview && state.overview.coordination && state.overview.coordination.mine) || [])
    .map((m) => m.path).filter(Boolean);
  if (!mine.length) return;
  await runRelease('lock:release', mine);
}

/**
 * Files the shared branch changed that this checkout has not taken.
 *
 * They are almost never in Local Changes - a file you have not touched is not a local
 * change - so the row badge has nothing to draw on and this is the only place the
 * person can be told at all.
 */
/**
 * The owner announced origin moved: show it on every view, never a broken git.
 *
 * Two things share this banner. The louder one first: if the recorded repo owner has
 * CHANGED from the one this machine last saw, that is surfaced as a blocking notice and
 * nothing else is shown or applied until it is acknowledged - an owner change is exactly
 * what a takeover would look like, so it is never silent. Otherwise, a trusted move whose
 * new URL this origin is not yet at gets the reconnect banner.
 */
function ownerSeenKey(repo) { return 'gc-owner-seen:' + repo; }
function moveDismissKey(repo, url, at) { return 'gc-move-dismiss:' + repo + ':' + url + ':' + at; }

function renderReconnect(c) {
  const el = $('reconnect-banner');
  if (!el || !c || !c.initialized) { if (el) el.classList.add('hidden'); return; }
  const repo = state.repo;
  const ownerId = c.remoteMoveOwnerId || '';

  // Owner change: adopt the first one silently, shout about a later change.
  let seen = '';
  try { seen = localStorage.getItem(ownerSeenKey(repo)) || ''; } catch { seen = ''; }
  if (ownerId && !seen) { try { localStorage.setItem(ownerSeenKey(repo), ownerId); } catch {} seen = ownerId; }
  if (ownerId && seen && ownerId !== seen) {
    el.classList.remove('hidden');
    el.className = 'reconnect-banner danger';
    el.querySelector('.rb-title').textContent = t('reconnect.ownerChanged', { from: shortOwner(seen), to: shortOwner(ownerId) });
    el.querySelector('.rb-urls').textContent = t('reconnect.ownerChangedBody');
    const acts = el.querySelector('.rb-actions'); acts.innerHTML = '';
    const ack = document.createElement('button'); ack.className = 'accent'; ack.textContent = t('reconnect.ownerChangedAck');
    ack.onclick = () => { try { localStorage.setItem(ownerSeenKey(repo), ownerId); } catch {} renderReconnect(state.overview && state.overview.coordination); };
    acts.appendChild(ack);
    return;
  }

  const move = c.remoteMoveTrusted ? c.remoteMove : null;
  const already = move && sameUrlClient(c.originUrl, move.newUrl);
  let dismissed = false;
  try { dismissed = move && localStorage.getItem(moveDismissKey(repo, move.newUrl, move.updatedAt)) === '1'; } catch {}
  if (!move || already || dismissed) { el.classList.add('hidden'); return; }

  el.classList.remove('hidden');
  el.className = 'reconnect-banner';
  el.querySelector('.rb-title').textContent = t('reconnect.title', { who: move.announcedByName || shortOwner(move.announcedBy) });
  // Host first, in full: the eye should land on WHERE it is being pointed.
  el.querySelector('.rb-urls').innerHTML =
    '<span class="rb-old">' + esc(hostOf(move.oldUrl)) + '</span> \u2192 ' +
    '<b class="rb-new">' + esc(hostOf(move.newUrl)) + '</b><br>' +
    '<span class="rb-full">' + esc(move.newUrl) + '</span>';
  const acts = el.querySelector('.rb-actions'); acts.innerHTML = '';
  const go = document.createElement('button'); go.className = 'accent'; go.textContent = t('reconnect.button');
  go.onclick = () => openReconnect(move);
  const no = document.createElement('button'); no.className = 'link'; no.textContent = t('reconnect.dismiss');
  no.onclick = () => { try { localStorage.setItem(moveDismissKey(repo, move.newUrl, move.updatedAt), '1'); } catch {} el.classList.add('hidden'); };
  acts.appendChild(go); acts.appendChild(no);
}

/** The move currently up in the banner, if any - so runPull knows whether to suppress. */
function trustedActiveMove() {
  const c = state.overview && state.overview.coordination;
  if (!c || !c.remoteMoveTrusted || !c.remoteMove) return null;
  if (sameUrlClient(c.originUrl, c.remoteMove.newUrl)) return null;
  try {
    if (localStorage.getItem(moveDismissKey(state.repo, c.remoteMove.newUrl, c.remoteMove.updatedAt)) === '1') return null;
  } catch {}
  return c.remoteMove;
}

function hostOf(url) {
  const u = String(url || '');
  const m = /^[a-z]+:\/\/([^/]+)/i.exec(u) || /^[^@]+@([^:]+):/.exec(u);
  return m ? m[1] : u;
}
function sameUrlClient(a, b) {
  // Must match normUrl in the engine (lock-core.js) byte-for-byte. scp `user@host:path` and
  // `ssh://user@host/path` are one remote: drop the userinfo from BOTH so an origin already
  // at the new address is recognised and the banner does not nag. Scheme is left alone. Only
  // scheme+host is lowercased - the path is case-sensitive on self-hosted backends, so
  // folding it would equate two different repos and hide a real move.
  const norm = (u) => String(u || '').trim()
    .replace(/^[\w.-]+@([^:/]+):/, 'ssh://$1/')
    .replace(/^(ssh:\/\/)[^/@]+@/, '$1')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/^[a-z]+:\/\/[^/]+/i, (m) => m.toLowerCase());
  return norm(a) === norm(b);
}

/** Confirm before repointing this origin. The URL is FROZEN here. */
async function openReconnect(move) {
  const newUrl = move.newUrl;
  const oldUrl = move.oldUrl || (state.overview && state.overview.coordination && state.overview.coordination.originUrl) || '';
  $('reconnect-old').textContent = oldUrl;
  $('reconnect-new').textContent = newUrl;
  $('reconnect-warn').textContent = '';
  // Wire the confirm button to THIS url synchronously, before any await. The button is a
  // static modal control, so if the handler were installed only after the pre-flight
  // awaited, a click during that window would fire the handler left by a PREVIOUS open -
  // frozen to a different move - and repoint origin to a URL other than the one on screen.
  // Setting the URL text and the handler together, before yielding, keeps them in lockstep.
  $('reconnect-go').disabled = false;
  $('reconnect-go').onclick = async () => {
    $('reconnect-go').disabled = true;
    const r = await invoke('git:setRemoteUrl', { repo: state.repo, name: (state.overview.coordination.remote || 'origin'), url: newUrl }).catch(() => null);
    $('reconnect-go').disabled = false;
    if (!r || !r.ok) { toast((r && r.stderr) || t('reconnect.failed'), 'err'); return; }
    logEvent('info', t('reconnect.done', { url: newUrl }));
    toastCompleted(t('reconnect.doneToast'), r);
    $('reconnect-modal').classList.add('hidden');
    await refreshActive();
  };
  $('reconnect-modal').classList.remove('hidden');
  focusField($('reconnect-cancel'));
  // Pre-flight: is the new URL reachable, and does it carry the coordination branch? This
  // only annotates a warning - it must not gate the button. A result that lands after the
  // modal has moved on to a different URL is stale and is dropped.
  const reg = await invoke('git:remoteHasRegistry', { repo: state.repo, url: newUrl }).catch(() => null);
  if ($('reconnect-new').textContent !== newUrl) return;
  if (reg && reg.ok === false) $('reconnect-warn').textContent = t('reconnect.unreachable');
  else if (reg && reg.ok && !reg.hasRegistry) $('reconnect-warn').textContent = t('reconnect.noRegistry');
}

/**
 * Read what a teammate is doing to a file they hold.
 *
 * A claim tells you a file is busy. It does not tell you whether their change is anywhere
 * near the part you wanted, which is the only thing that decides between waiting, asking, or
 * working elsewhere - so this shows the change itself when it can be read.
 *
 * It can be read once they have pushed it somewhere this clone has fetched. Work that is
 * still only on their disk is genuinely unavailable, and the dialog says so rather than
 * showing an empty pane and letting it look broken.
 */
/**
 * A unified diff drawn as two columns: what the file was, and what they have made of it.
 *
 * Reading somebody else's change is a different job from reading your own. In your own you
 * already know what was there; in theirs you do not, and a unified diff makes you rebuild
 * the before-state in your head from the minus lines. Side by side, the question people
 * actually have - "is their change anywhere near mine" - is answered by looking.
 *
 * Hunks are kept as hunks: the gaps between them carry a marker rather than being closed up,
 * so it stays obvious that the two columns are not the whole file.
 */
function renderSplitDiff(host, text, file) {
  cancelProgressiveDiff(host);
  // The same colours as the ordinary diff. Reading a teammate's file is still reading code,
  // and it was the one place left in monochrome.
  const lang = langOf(file || (state.selected && state.selected.file) || '');
  const rows = [];
  const { lines, omitted } = previewLines(text);
  const syntaxBudget = { styled: 0 };
  let ln = 0; let rn = 0;
  const pend = { del: [], add: [] };
  const flush = () => {
    const n = Math.max(pend.del.length, pend.add.length);
    for (let i = 0; i < n; i++) {
      rows.push({ kind: 'change', l: pend.del[i] || null, r: pend.add[i] || null });
    }
    pend.del = []; pend.add = [];
  };
  for (const raw of lines) {
    if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(raw)) continue;
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (m) { flush(); ln = +m[1]; rn = +m[2]; rows.push({ kind: 'gap', text: raw }); continue; }
    if (raw.startsWith('-')) { pend.del.push({ n: ln++, text: raw.slice(1) }); continue; }
    if (raw.startsWith('+')) { pend.add.push({ n: rn++, text: raw.slice(1) }); continue; }
    flush();
    if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
    rows.push({ kind: 'same', l: { n: ln++, text: raw.slice(1) }, r: { n: rn++, text: raw.slice(1) } });
  }
  flush();
  const cell = (c, side) => c
    ? `<td class="sd-n">${c.n}</td><td class="sd-t ${side}">${codeHtml(c.text, lang, syntaxBudget)}</td>`
    : '<td class="sd-n"></td><td class="sd-t sd-none"></td>';
  const html = rows.map((r) => {
    if (r.kind === 'gap') return `<tr class="sd-gap"><td colspan="4">${esc(r.text)}</td></tr>`;
    const cls = r.kind === 'change' ? 'sd-change' : '';
    return `<tr class="${cls}">${cell(r.l, r.l && r.kind === 'change' ? 'sd-del' : '')}` +
      `${cell(r.r, r.r && r.kind === 'change' ? 'sd-add' : '')}</tr>`;
  }).join('');
  const more = omitted ? `<tr class="sd-gap"><td colspan="4">${esc(t('preview.omittedLines', { n: omitted }))}</td></tr>` : '';
  host.innerHTML = `<table class="split-diff"><tbody>${html}${more}</tbody></table>`;
}

let lockedFilePath = '';
const lockedFilePreview = window.lockedPreview.create({
  load: payload => invoke('git:wipRead', payload),
  cancel: requestId => { invoke('preview:close', { requestId }); },
  visible: () => !document.hidden && !$('locked-modal').classList.contains('hidden'),
  paint: (result, meta) => {
    const body = $('locked-body'), status = $('locked-status');
    cancelProgressiveDiff(body);
    if (meta.closed) {
      body.replaceChildren(); status.textContent = ''; lockedFilePath = '';
      $('locked-modal').classList.add('hidden');
      return;
    }
    $('locked-diff-mode').classList.toggle('active', meta.mode === 'diff');
    $('locked-full-mode').classList.toggle('active', meta.mode === 'full');
    $('locked-diff-mode').setAttribute('aria-pressed', String(meta.mode === 'diff'));
    $('locked-full-mode').setAttribute('aria-pressed', String(meta.mode === 'full'));
    status.classList.remove('preview-warning');
    if (!result) { body.textContent = t('diff.loadingFull'); status.textContent = ''; return; }
    $('locked-full-mode').disabled = Number(result.bytes) > 5 * 1024 * 1024;
    if (!result.ok) {
      body.replaceChildren();
      status.classList.add('preview-warning');
      if (result.reason === 'confirmation') {
        status.textContent = t(result.warning === 'large' ? 'live.warnLarge' : 'live.warnMedium', { size: fmtBytes(result.bytes) });
        const button = document.createElement('button');
        button.className = 'accent'; button.textContent = t('live.load');
        const permission = result.warning;
        button.onclick = () => { body.replaceChildren(); lockedFilePreview.allow(permission); };
        body.appendChild(button);
      } else status.textContent = t(result.reason === 'too-large' ? 'live.tooLarge' : result.reason === 'offline' ? 'live.offline' :
        result.reason === 'not-published' ? 'live.notShared' : result.reason === 'excluded' ? 'live.excluded' : 'live.unavailable');
      return;
    }
    status.textContent = t(result.committed ? 'live.committed' : 'live.updating') +
      (result.at ? ' · ' + new Date(result.at).toLocaleTimeString() : '') +
      (result.truncated ? ' · ' + t('live.truncated') : '');
    if (result.full) body.textContent = result.text;
    else if (result.same) body.textContent = t('lock.sameAsHere');
    else {
      const scroll = body.scrollTop;
      renderSplitDiff(body, result.text || '', lockedFilePath);
      body.scrollTop = scroll;
    }
  },
});
function openLockedFile(l) {
  $('locked-title').textContent = l.path.split('/').pop();
  $('locked-sub').textContent = t('lock.heldBy', { who: shortOwner(l.owner), branch: l.branch || '?' });
  $('locked-modal').classList.remove('hidden');
  lockedFilePath = l.path;
  $('locked-full-mode').disabled = false;
  lockedFilePreview.open({ repo: state.repo, owner: l.owner, file: l.path, blob: l.divergedBlob });
  focusField($('locked-close'));
}
function closeLockedFile() { lockedFilePreview.close(); }

/** Short form for a token count: nobody reads 42189327. */
function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return Math.round(v / 1e3) + 'K';
  return String(v);
}

/**
 * What this AI connector has actually cost on the working repository - real tokens, nothing
 * invented.
 *
 * NO PERCENTAGE OF A LIMIT, AND NOTHING TO SET. The plan allowance is not published as a token
 * count - Claude Code shows it live but writes it nowhere on disk - so a "% of limit" could
 * only ever come from a number typed in by hand. That control was confusing and easy to get
 * wrong, so it is gone: this shows the measured token spend and only that. If the allowance
 * ever becomes readable locally, a real percentage can come back then.
 *
 * SCOPED TO THIS REPOSITORY. Only this repo's own Claude Code chats are read; other projects
 * are never counted. Weekly means since the reset (a fixed weekday/time, adjustable below);
 * five-hour is a rolling window.
 *
 * FRESH TOKENS in the headline - input, output and cache writes. Cache reads are the same
 * context handed back every turn and far larger, so they are named separately, not summed in.
 *
 * ONE CHIP PER CONNECTOR, drawn from a list the main process returns; a second connector is
 * an entry in connectors.js, not a change here.
 */
const DEFAULT_RESET = { dow: 3, min: 17 * 60 + 59 };
// The connectors whose per-machine settings this side owns. The main process is still the
// authority on which are actually connected; this only decides whose reset to send.
const KNOWN_CONNECTORS = ['claude', 'codex'];
let usageRequestSeq = 0;

function usageKey(id, what) { return 'gc-usage-' + what + '-' + id; }

function resetOf(id) {
  let raw = '';
  try { raw = localStorage.getItem(usageKey(id, 'reset')) || ''; } catch { raw = ''; }
  const m = /^(\d)\|(\d{1,4})$/.exec(raw);
  return m ? { dow: +m[1], min: +m[2] } : { dow: DEFAULT_RESET.dow, min: DEFAULT_RESET.min };
}

/** "6d 17h" / "3h 47m" - the same shape Claude Code uses for its own reset countdown. */
function fmtLeft(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return t('usage.dh', { d: d, h: h });
  if (h) return t('usage.hm', { h: h, m: mm });
  return t('usage.m', { m: mm });
}

/**
 * Each connector's own mark, so a chip says whose budget it is without being read.
 *
 * With more than one connector on screen the label is the only thing telling them apart, and a
 * label is exactly what nobody reads on a title bar. Colour and shape do that work: Claude's
 * burst in its orange, Codex's hexagon in ChatGPT green.
 */
function connectorIcon(id) {
  if (id === 'claude') {
    let spokes = '';
    for (let i = 0; i < 12; i++) {
      const a = (i * Math.PI) / 6;
      spokes += '<line x1="' + (8 + 2.6 * Math.sin(a)).toFixed(2) + '" y1="' + (8 - 2.6 * Math.cos(a)).toFixed(2) +
        '" x2="' + (8 + 6.6 * Math.sin(a)).toFixed(2) + '" y2="' + (8 - 6.6 * Math.cos(a)).toFixed(2) + '"/>';
    }
    return '<svg class="uc-ico" viewBox="0 0 16 16" aria-hidden="true" stroke="#d97757" ' +
      'stroke-width="1.7" stroke-linecap="round">' + spokes + '</svg>';
  }
  if (id === 'codex') {
    // A hexagon ring, drawn from its six corners rather than a path literal so the geometry
    // stays legible and adjustable.
    let pts = '';
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3 - Math.PI / 2;
      pts += (8 + 6.2 * Math.cos(a)).toFixed(2) + ',' + (8 + 6.2 * Math.sin(a)).toFixed(2) + ' ';
    }
    return '<svg class="uc-ico" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="#10a37f" ' +
      'stroke-width="1.6" stroke-linejoin="round"><polygon points="' + pts.trim() + '"/>' +
      '<circle cx="8" cy="8" r="1.9"/></svg>';
  }
  return '';
}

// A watcher burst can repaint the repository many times. Even a usage cache
// hit checks local hook files, so gate automatic requests before IPC.
let nextUsageRead = 0, usagePending = false, usageRetry;
async function renderClaudeUsage(force = false) {
  if (!$('usage-chips') || !state.repo) return;
  if (!force && (usagePending || performance.now() < nextUsageRead)) return;
  clearTimeout(usageRetry);
  usagePending = true;
  const repo = state.repo;
  const seq = ++usageRequestSeq;
  // One reset per connector, not one for all of them. Sending Claude's to everybody meant
  // Codex's own setting was saved and then ignored - it showed Claude's boundary forever.
  const resets = {};
  for (const id of KNOWN_CONNECTORS) resets[id] = resetOf(id);
  const res = await invoke('ai:usage', { repo, resets })
    .catch(() => null);
  // Repo switches and reset edits can overtake an older worker request. Last request wins;
  // never paint prompts or spend from repository A into the already-selected repository B.
  if (seq !== usageRequestSeq || repo !== state.repo) return;
  usagePending = false;
  const usage = res?.connectors || [];
  const partial = usage.some(u => u.partial);
  nextUsageRead = performance.now() + (partial ? 5000 : 30000);
  if (partial) usageRetry = setTimeout(() => {
    if (!document.hidden && seq === usageRequestSeq && repo === state.repo) renderClaudeUsage();
  }, 5050);
  paintUsageChips(KNOWN_CONNECTORS.map(id => usage.find(u => u.id === id) || emptyUsage(id)));
}

let connectorStatus = new Map();
function emptyUsage(id) {
  return {id, label:id === 'claude' ? 'Claude Code' : 'Codex', unavailable:true};
}
function resetUsageChips() {
  clearTimeout(usageRetry);
  ++usageRequestSeq;
  nextUsageRead = 0;
  usagePending = false;
  closeUsagePop();
  paintUsageChips(KNOWN_CONNECTORS.map(emptyUsage));
}
function connectionFor(id) {
  const a = connectorStatus.get(id);
  if (!a) return {status:'unknown', label:t('integration.statusUnknown')};
  const check = integrationChecks.get(id);
  const configured = a.configured ?? a.installed;
  const ready = configured && a.installed && a.detected && (!check || (check.ok && check.code === 'ready'));
  return {status:ready ? 'on' : 'off', label:t(ready ? 'integration.connected' :
    configured ? 'integration.attention' : 'integration.disconnected')};
}
function updateConnectionChips() {
  for (const chip of document.querySelectorAll('#usage-chips .usage-chip')) {
    const {status,label} = connectionFor(chip.dataset.id);
    chip.dataset.status = status;
    chip.title = chip.dataset.name + ' · ' + label + '\n' + chip.dataset.usage;
    chip.setAttribute('aria-label',chip.title);
  }
  const info = $('usage-pop')?.querySelector('.up-connection');
  if (info) {
    const {status,label} = connectionFor(state.usagePopFor);
    info.dataset.status = status;
    info.textContent = label;
  }
}
function rememberConnections(list) {
  connectorStatus = new Map((list || []).map(a => [a.id,a]));
  if (!$('usage-chips').childElementCount) resetUsageChips();
  else updateConnectionChips();
}

/** The painting half, kept apart from the fetch so it can be driven directly. */
function paintUsageChips(list) {
  state.usage = list || [];
  state.usageRepo = state.repo;
  paintIntegrationDetails();
  const host = $('usage-chips');
  host.innerHTML = '';
  if (!state.usage.length) { closeUsagePop(); return; }
  for (const u of state.usage) {
    // This repository's real token spend this week - the whole of it. No ring, because a ring
    // implies a fraction of something, and there is no honest denominator to draw it against.
    //
    // Only the spend is blank when there is no usage history.
    const empty = !u.files;
    const b = document.createElement('button');
    b.className = 'usage-chip' + (empty ? ' empty' : '');
    b.dataset.id = u.id;
    b.dataset.name = u.label;
    b.dataset.usage = u.unavailable ? t('settings.activityNoData') : t(empty ? 'usage.chipEmpty' : 'usage.chipTip',
      { name: u.label, used: fmtTokens(tokenTotal(u.week)) });
    b.innerHTML = '<span class="uc-status" aria-hidden="true"></span>' + connectorIcon(u.id) +
      '<span class="uc-name">' + esc(u.id === 'claude' ? 'Claude' : 'Codex') + '</span>' +
      '<span class="uc-sub">' + (empty ? '—' : (u.partial ? '≈' : '') + esc(fmtTokens(tokenTotal(u.week)))) + '</span>';
    b.onclick = (e) => { e.stopPropagation(); toggleUsagePop(u.id); };
    host.appendChild(b);
  }
  updateConnectionChips();
  if (!$('usage-pop').classList.contains('hidden')) paintUsagePop();
}

/** The one figure the chip, the panel and the prompt bars all quote. */
function tokenTotal(bucket) {
  return (Number(bucket?.fresh)||0) + (Number(bucket?.cached)||0);
}

function currentUsage() {
  return (state.usage || []).find((u) => u.id === state.usagePopFor) || null;
}

function paintUsagePop() {
  const u = currentUsage();
  const pop = $('usage-pop');
  if (!u) { pop.classList.add('hidden'); return; }
  const connection = connectionFor(u.id);
  const status = '<div class="up-connection" data-status="' + connection.status + '">' + esc(connection.label) + '</div>';
  const r = resetOf(u.id);
  const hh = String(Math.floor(r.min / 60)).padStart(2, '0') + ':' + String(r.min % 60).padStart(2, '0');
  // Weekday names come from the platform in the app's own language rather than seven more
  // translation keys. 2024-01-07 was a Sunday, so +i lands on weekday i.
  let days = '';
  for (let i = 0; i < 7; i++) {
    const nm = new Date(2024, 0, 7 + i).toLocaleDateString(window.i18n.getLanguage() === 'ru' ? 'ru-RU' : 'en-GB', { weekday: 'short' });
    days += '<option value="' + i + '"' + (i === r.dow ? ' selected' : '') + '>' + esc(nm) + '</option>';
  }

  // Distinguish an incomplete scan from an empty period.
  if (!u.files) {
    pop.innerHTML =
      '<div class="up-head">' + connectorIcon(u.id) +
        '<span>' + esc(u.label) + ' · ' + esc(state.repoName || '') + '</span>' +
        '<button class="up-x" id="up-close" title="Close">✕</button></div>' +
      status + '<div class="up-empty">' + esc(u.unavailable ? t('settings.activityNoData') : u.partial ? t('usage.scanning') : t('usage.emptyTitle', { name: u.label })) + '</div>' +
      (u.unavailable || u.partial ? '' : '<div class="up-note">' + esc(t('usage.emptyWhy', { name: u.label })) + '</div>' +
      (u.searched ? '<details><summary>' + esc(t('usage.source')) + '</summary><div class="up-path">' + esc(u.searched) + '</div></details>' : ''));
    pop.querySelector('#up-close').onclick = (e) => { e.stopPropagation(); closeUsagePop(); };
    return;
  }

  // The two headline numbers sit side by side with their labels directly above them, so the
  // eye lands on the figures together instead of tracking across a wide row to find each one.
  const stat = (k, v, sub, tip) =>
    '<div class="up-stat"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' +
      '<span class="up-k">' + esc(k) + '</span>' +
      '<b class="up-v">' + esc(v) + '</b>' +
      '<span class="up-x2">' + esc(sub) + '</span>' +
    '</div>';

  // Prompts are ranked against each other, not against an absolute scale: "big" only means
  // anything next to the others on screen. The bar is the fast read; the colour flags the ones
  // that took a real bite out of the week.
  const ps = (u.prompts || []).filter((p) => p && p.text);
  const top = ps.reduce((m, p) => Math.max(m, p.fresh), 0) || 1;
  const shareLevel = (p) => {
    // Against the week's RAW figure, not the weighted one: a prompt's own number is raw too,
    // and dividing one by the other would compare two different quantities.
    const share = u.week.fresh > 0 ? p.fresh / u.week.fresh : 0;
    return share >= 0.1 ? 'hot' : share >= 0.03 ? 'warn' : 'ok';
  };
  const promptRows = ps.map((p) =>
    '<div class="up-p" title="' + esc(p.text) + '">' +
      '<b class="up-pv lvl-' + shareLevel(p) + '">' + esc(fmtTokens(p.fresh)) + '</b>' +
      '<span class="up-pt">' + esc(p.text.length > 64 ? p.text.slice(0, 64) + '…' : p.text) + '</span>' +
      '<i class="up-pw"><s class="lvl-' + shareLevel(p) + '" style="width:' +
        Math.max(4, Math.round((p.fresh / top) * 100)) + '%"></s></i>' +
    '</div>').join('');

  pop.innerHTML =
    '<div class="up-head">' + connectorIcon(u.id) +
      '<span>' + esc(u.label) + ' · ' + esc(state.repoName || '') + '</span>' +
      '<button class="up-x" id="up-close" title="Close">✕</button></div>' +

    '<div class="up-meta">' + status + '<span>' +
      esc(u.partial ? t('usage.scanning') : t('usage.sessions',{n:u.files})) + '</span></div>' +
    // Everything below is THIS repository's real spend - other projects are never counted,
    // and no figure is derived from a limit the app cannot read.
    '<div class="up-stats">' +
      stat(t('usage.weekLbl'), fmtTokens(tokenTotal(u.week)),
        t('usage.resetsIn', { t: fmtLeft(u.nextResetAt - u.now) })) +
      stat(t('usage.fiveLbl'), fmtTokens(tokenTotal(u.five)),
        t('usage.fiveSub')) +
    '</div>' +
    '<div class="up-parts">' + [
      ['usage.input',Math.max(0,u.week.fresh-(u.week.out||0))],
      ['usage.output',u.week.out||0],['usage.readLabel',u.week.cached||0]
    ].map(([label,value]) => '<div><span>' + esc(t(label)) + '</span><b>' +
      esc(fmtTokens(value)) + '</b></div>').join('') + '</div>' +
    // Where the weekly figure comes from. Claude Code's own footer reports roughly the reply,
    // while most of the real cost is context written to the cache - so a correct total looks
    // impossible to reconcile with what you just read on screen unless it is broken out.
    (u.week.weighted != null
      ? '<details class="up-weight"><summary>' + esc(t('usage.weight',{n:fmtTokens(u.week.weighted)})) +
        '</summary><div class="up-split" title="' + esc(t('usage.writeTip')) + '">' +
          esc(t('usage.breakdown', {
            out: fmtTokens(u.week.out * 5),
            write: fmtTokens(u.week.write * 1.25),
            read: fmtTokens(u.week.cached * 0.1),
          })) +
        '</div></details>'
      : '') +

    (promptRows
      ? '<details class="up-prompts"><summary class="up-ph">' + esc(t('usage.lastPrompts')) + '</summary>' +
          promptRows + '</details>'
      : '') +

    '<div class="up-setup">' +
      '<div class="up-f"><span>' + esc(t('usage.resetLbl')) + '</span>' +
        '<select id="up-dow">' + days + '</select>' +
        '<input id="up-time" type="time" value="' + hh + '" /></div>' +
    '</div>' +
    '<div class="up-note">' + esc(t('usage.note', { name: u.label })) + '</div>';

  pop.querySelector('#up-close').onclick = (e) => { e.stopPropagation(); closeUsagePop(); };
  pop.querySelector('#up-dow').onchange = () => saveReset(u.id);
  pop.querySelector('#up-time').onchange = () => saveReset(u.id);
}

function saveReset(id) {
  const dow = parseInt($('usage-pop').querySelector('#up-dow').value, 10) || 0;
  const m = /^(\d{1,2}):(\d{2})$/.exec($('usage-pop').querySelector('#up-time').value || '');
  const min = m ? (+m[1] * 60 + +m[2]) : DEFAULT_RESET.min;
  try { localStorage.setItem(usageKey(id, 'reset'), dow + '|' + min); } catch {}
  renderClaudeUsage(true).catch(() => {});
}

function closeUsagePop() {
  state.usagePopFor = null;
  $('usage-pop').classList.add('hidden');
}

function toggleUsagePop(id) {
  const pop = $('usage-pop');
  if (state.usagePopFor === id) { closeUsagePop(); return; }
  state.usagePopFor = id;
  paintUsagePop();
  // Anchored off the chip's real box rather than a hard-coded header height: the title bar
  // and its reserved window-control area both follow the interface scale.
  const chip = $('usage-chips').querySelector('[data-id="' + id + '"]');
  const r = (chip || $('usage-chips')).getBoundingClientRect();
  pop.style.top = Math.round(r.bottom + 6) + 'px';
  pop.style.right = Math.max(6, Math.min(window.innerWidth - 366, Math.round(window.innerWidth - r.right))) + 'px';
  pop.classList.remove('hidden');
}

// The origin-move announce/withdraw control that used to live in the Coordination bar has
// been removed: the team has migrated to the new origin, so there is nothing left to announce
// or retract. The reconnect banner is kept as a safety net for anyone not yet moved over.

// ---- Conflict Forecast ---------------------------------------------------
// The analysis is intentionally not part of renderCoord(): that function is reached by the
// normal poll. Each repository is analyzed once when this section is opened and then only
// when the person presses Analyze again.
const forecastCache = new Map();
const forecastJobs = new Map();
const FORECAST_KIND = {
  'git-conflict': 'gitConflict',
  'incoming-local': 'incomingLocal',
  'incoming-branch': 'incomingBranch',
  'incoming-handoff-overwrite': 'incomingHandoffOverwrite',
  'unity-pair-claim': 'unityPairClaim',
  'whole-claim-local': 'wholeClaimLocal',
  'whole-claim-branch': 'wholeClaimBranch',
  'line-overlap': 'lineOverlap',
  'same-file-lines': 'sameFileLines',
  'branch-lines': 'branchLines',
};

function forecastKindKey(kind, part) {
  const suffix = FORECAST_KIND[kind] || 'unknown';
  return `forecast.${part}.${suffix}`;
}

function renderConflictForecast(repo = state.repo) {
  if (!repo || repo !== state.repo) return;
  const entry = forecastCache.get(repo);
  const stateEl = $('forecast-state');
  const list = $('forecast-list');
  const count = $('forecast-count');
  const button = $('forecast-refresh');
  list.innerHTML = '';
  count.textContent = '';
  button.disabled = !!(entry && entry.status === 'loading');
  if (!entry) {
    stateEl.className = 'forecast-state';
    stateEl.textContent = t('forecast.notRun');
    return;
  }
  if (entry.status === 'loading') {
    stateEl.className = 'forecast-state loading';
    stateEl.textContent = t('forecast.loading');
    return;
  }
  if (entry.status === 'error') {
    stateEl.className = 'forecast-state error';
    stateEl.textContent = t('forecast.failed');
    return;
  }
  const result = entry.data || {};
  const risks = Array.isArray(result.risks) ? result.risks : [];
  count.textContent = risks.length ? String(risks.length) : '';
  stateEl.className = 'forecast-state ' + (risks.length ? 'has-risks' : 'clear');
  stateEl.textContent = risks.length
    ? t('forecast.summary', { n: risks.length, time: new Date(result.analyzedAt || Date.now()).toLocaleTimeString() })
    : t('forecast.clear', { time: new Date(result.analyzedAt || Date.now()).toLocaleTimeString() });

  const frag = document.createDocumentFragment();
  for (const risk of risks) {
    const li = document.createElement('li');
    const level = ['critical', 'high', 'medium', 'low'].includes(risk.level) ? risk.level : 'medium';
    li.className = `forecast-risk ${level}`;
    const owner = risk.owner ? shortOwner(risk.owner) : '';
    const related = risk.relatedPath
      ? `<span title="${esc(risk.relatedPath)}">${esc(t('forecast.related', { path: risk.relatedPath }))}</span>` : '';
    const overlap = risk.overlap && risk.overlap.length
      ? `<span>${esc(t('forecast.lines', { lines: fmtRegionsShort(risk.overlap) }))}</span>` : '';
    li.innerHTML =
      `<span class="forecast-edge"></span><span class="forecast-risk-body">` +
      `<span class="forecast-risk-top"><strong title="${esc(risk.path || '')}">${esc(risk.path || '')}</strong>` +
      `<span class="forecast-level">${esc(t(`forecast.level.${level}`))}</span></span>` +
      `<span class="forecast-kind">${esc(t(forecastKindKey(risk.kind, 'kind')))}</span>` +
      `<span class="forecast-detail">${esc(t(forecastKindKey(risk.kind, 'detail')))}</span>` +
      ((owner || related || overlap)
        ? `<span class="forecast-risk-meta">${owner ? `<span title="${esc(risk.owner)}">${esc(t('forecast.owner', { owner }))}</span>` : ''}${related}${overlap}</span>`
        : '') + `</span>`;
    li.ondblclick = () => invoke('app:reveal', { path: absPath(risk.path) }).catch(() => {});
    frag.appendChild(li);
  }
  if (result.lineAnalysisLimited) {
    const li = document.createElement('li');
    li.className = 'forecast-limit';
    li.textContent = t('forecast.limited');
    frag.appendChild(li);
  }
  list.appendChild(frag);
}

function ensureConflictForecast(force = false) {
  const repo = state.repo;
  if (appCfg.offlineMode === true || !repo || repositoryAccessDenied()) return Promise.resolve(null);
  if (!force && forecastCache.has(repo)) {
    renderConflictForecast(repo);
    return forecastJobs.get(repo) || Promise.resolve(forecastCache.get(repo).data || null);
  }
  if (forecastJobs.has(repo)) return forecastJobs.get(repo);
  forecastCache.set(repo, { status: 'loading', data: null });
  renderConflictForecast(repo);
  const job = invoke('repo:forecast', { repo })
    .then((data) => {
      forecastCache.delete(repo);
      forecastCache.set(repo, { status: 'ready', data: data || { risks: [], analyzedAt: Date.now() } });
      while (forecastCache.size > MAX_REPO_MODELS) forecastCache.delete(forecastCache.keys().next().value);
      if (repo === state.repo && state.view === 'coord') renderConflictForecast(repo);
      return data;
    })
    .catch((err) => {
      forecastCache.set(repo, { status: 'error', error: String(err && err.message || err) });
      if (repo === state.repo && state.view === 'coord') renderConflictForecast(repo);
      return null;
    })
    .finally(() => forecastJobs.delete(repo));
  forecastJobs.set(repo, job);
  return job;
}

/** Whether git merges this path line by line - the same list the engine uses. */
function isMergeablePath(p) {
  const dot = p.lastIndexOf('.');
  const ext = dot >= 0 ? p.slice(dot).toLowerCase() : '';
  return MERGEABLE_EXT.includes(ext);
}
const MERGEABLE_EXT = ['.cs', '.shader', '.cginc', '.hlsl', '.js', '.ts', '.py', '.java',
  '.cpp', '.cc', '.h', '.hpp', '.c', '.go', '.rs', '.css', '.json'];

// ---- Coordination panel ----------------------------------------------------
// When each project last exchanged locks with the server, and what went wrong if it did not.
const coordSyncState = new Map();
function noteCoordSync(repo, result) {
  if (!repo || !result) return;
  const failed = result.ok === false || result.synchronized === false || (result.pushed && result.pushed.ok === false);
  const known = coordSyncState.get(repo) || {};
  coordSyncState.set(repo, failed ? { ...known, trouble: true } : { at: Date.now(), trouble: false });
}

/** Files changed in this working copy, by path. */
function coordChanged(status) {
  const out = new Set();
  for (const key of ['staged', 'unstaged', 'untracked', 'conflicted']) {
    for (const row of (status && status[key]) || []) out.add(typeof row === 'string' ? row : row.path || row.file);
  }
  return out;
}

/**
 * Who is behind an owner id, with one entry per person.
 *
 * A reinstall leaves several ids behind and GitLab ties them to one account, so the same
 * teammate must not become three columns.
 */
function coordPeople(c) {
  const byOwner = new Map(), byAccount = new Map(), strangers = new Map();
  const seen = value => Number(value) || Date.parse(value || '') || 0;
  const own = (c.members || []).find(m => m.self);
  const self = { id: 'self', owner: c.owner || '', name: appCfg.username || shortOwner(c.owner), self: true, style: own && own.style, sig: '' };
  const people = handoffRecipients(c.members || [], [], teamMembers.accountId).map(m => {
    const account = teamMembers.accountId(m.owner, false);
    const person = { id: account ? 'account:' + account : 'owner:' + m.owner, owner: m.owner, name: m.ownerName || shortOwner(m.owner),
      self: false, away: m.away, lastSeen: seen(m.lastSeen), style: m.style || null, sig: (account || '') + JSON.stringify(m.style || null) };
    if (account) byAccount.set(account, person);
    for (const id of [m.owner, ...(m.aliases || [])]) byOwner.set(id, person);
    return person;
  });
  const lookup = (owner, kind) => {
    if (kind === 'mine' || owner === c.owner) return self;
    const known = byOwner.get(owner); if (known) return known;
    const member = (c.members || []).find(m => m.owner === owner || (m.aliases || []).includes(owner));
    const account = teamMembers.accountId(member ? member.owner : owner, false);
    if (account && byAccount.has(account)) return byAccount.get(account);
    if (!strangers.has(owner)) strangers.set(owner, { id: 'owner:' + owner, owner, name: shortOwner(owner), self: false,
      away: member && member.away, lastSeen: seen(member && member.lastSeen), style: null, sig: '' });
    return strangers.get(owner);
  };
  return { people, lookup };
}

function paintCoordStatus() {
  if (state.view !== 'coord') return;
  const c = state.overview?.coordination || {}, known = coordSyncState.get(state.repo) || {};
  const waiting = [...(c.mine || []), ...(c.published || [])].filter(rec => rec.publicationPending).length;
  const [tone, text] = coordSyncing.has(state.repo) ? ['busy', t('board.syncing')]
    : !c.initialized ? ['', t('board.starting')]
      : known.trouble ? ['bad', t('board.trouble')]
        : waiting ? ['wait', t('board.pending', { n: waiting })]
          : ['ok', t((c.mine || []).length ? 'board.on' : 'board.onEmpty')];
  $('coord-status').className = 'cb-status ' + tone;
  const behind = behindCount();
  const sub = [known.at ? t('board.updated', { when: shortWhenAgo(known.at) }) : '',
    c.integrationBranch ? t('board.branch', { branch: c.integrationBranch }) : '',
    behind ? t('board.behind', { n: behind }) : ''].filter(Boolean).join(' · ');
  if ($('coord-status-text').textContent !== text) $('coord-status-text').textContent = text;
  if ($('coord-status-sub').textContent !== sub) $('coord-status-sub').textContent = sub;
}

/** What is on the server and has to be received first; git joins the mergeable rest by itself. */
function coordUpdates(c) {
  const paths = new Set([...(c.incomingPublished || []).map(rec => rec.path), ...[...staleSet].filter(file => !isMergeablePath(file))]);
  return [...paths].filter(file => !file.endsWith('.meta') || !paths.has(file.slice(0, -5))).sort();
}

function paintCoordBoard(c) {
  const status = state.overview?.status, { people, lookup } = coordPeople(c);
  coordBoard.render({ repo: state.repo, coordination: c, changed: coordChanged(status), people, person: lookup,
    conflicts: ((status && status.conflicted) || []).length, updates: coordUpdates(c), behind: behindCount() });
}

const coordSettingsOpen = () => !$('coord-settings').classList.contains('hidden');
function renderCoordSettings(c) {
  if (!coordSettingsOpen()) return;
  if (!c || !c.initialized) $('coord-meta').textContent = t('board.starting');
  else {
    const privacy = t('coord.privacyState', { claim: t('coord.on'), preview: t(c.publishWorkingCopy === true ? 'coord.on' : 'coord.off') });
    $('coord-meta').innerHTML = `${esc(t('coord.owner'))} <b>${esc(shortOwner(c.owner))}</b> · ${esc(privacy)}`;
    fillIntegrationBranch(c.integrationBranch, c.integrationBranchShared, c.integrationBranchSetBy);
  }
  renderRoster(c?.members || [], [...(c?.others || []), ...(c?.mine || [])]);
}
function toggleCoordSettings() {
  const open = !coordSettingsOpen();
  $('coord-settings').classList.toggle('hidden', !open);
  $('coord-gear').setAttribute('aria-expanded', String(open));
  if (!open) return;
  renderCoordSettings(state.overview?.coordination);
  refreshCoordSettings();
}
/** Names, avatars and accounts arrive later than the locks themselves. */
function repaintCoordPeople() {
  const c = state.overview?.coordination;
  if (state.view !== 'coord' || !c) return;
  if (coordSettingsOpen()) renderRoster(c.members || [], [...(c.others || []), ...(c.mine || [])]);
  if (c.initialized && !repositoryAccessDenied() && appCfg.offlineMode !== true) { paintCoordBoard(c); coordBoard.repaint(); }
}

async function renderCoord() {
  const c = (state.overview && state.overview.coordination) || (await invoke('lock:summary', { repo: state.repo }));
  const offline = appCfg.offlineMode === true;
  const denied = offline || repositoryAccessDenied();
  $('coord-connection').classList.toggle('hidden', denied || !repositoryAuthenticationRequired());
  $('coord-connection-text').textContent = repositoryAuthenticationRequired() ? t('access.authenticationRequiredDetail') : '';
  $('coord-connection-retry').onclick = () => coordSyncNow();
  teamMembers.refresh(state.repo, denied);
  $('integration-select').disabled = denied;
  $('rules-text').disabled = denied;
  $('btn-rules-save').disabled = denied;
  for (const sel of ['.cb-top', '.lock-sections']) document.querySelector('#view-coord ' + sel).classList.toggle('hidden', denied);
  if (denied) {
    $('coord-settings').classList.add('hidden');
    $('coord-gear').setAttribute('aria-expanded', 'false');
    $('coord-warn').classList.remove('hidden');
    $('coord-warn-text').textContent = t(offline ? 'offline.detail' : 'access.noRepositoryDetail');
    $('btn-fix-integration').classList.add('hidden');
    renderPublishedClaims({});
    paintCoordBoard({});
    return;
  }
  $('btn-fix-integration').classList.remove('hidden');
  $('coord-warn').classList.add('hidden');
  if (c && c.initialized) warnIntegrationMismatch(c.integrationBranch, sharedBranches(c.integrationBranch));
  paintCoordStatus();
  paintCoordBoard(c || {});
  renderPublishedClaims(c || {});
  renderCoordSettings(c);
  renderTransfers();
}

function renderPublishedClaims(c) {
  const details = $('coord-published');
  const rows = c.published || [];
  details.classList.toggle('hidden', !rows.length);
  $('cnt-published').textContent = rows.length || '';
  // A thousand receipts are data, not a thousand hidden DOM nodes or listeners.
  if (details.open) fillLockCol('locks-published', rows.map(rec => ({ path: rec.path,
    phase: rec.publicationPending ? 'pending' : 'published', note: t('coord.protectsOlderCheckouts'),
  })), t('coord.noPublished'));
  else {
    $('locks-published').replaceChildren(); claimPanels.delete('locks-published');
    $('locks-published-search').oninput = null; $('locks-published-more').onclick = null;
  }
  details.ontoggle = () => {
    if (appCfg.offlineMode === true || repositoryAccessDenied()) return;
    renderPublishedClaims(state.overview?.coordination || {});
  };
}

/** The shared rules, read when the settings are opened and never by the poll. */
async function refreshCoordSettings() {
  if (!state.repo) return;
  const text = await invoke('lock:rulesGet', { repo: state.repo });
  if (document.activeElement !== $('rules-text')) $('rules-text').value = text || '';
}

/**
 * Put the commit guard in place without being asked, and without saying anything.
 *
 * It writes one file into .git/hooks, which is never pushed and never leaves this machine. It
 * warns before a commit lands on a file somebody else has claimed - including from Fork or the
 * terminal, where this app is not watching - never blocks on error, and `--no-verify` always
 * skips it. There is no switch for it anywhere: everyone should have it, and a toggle only
 * invited people to turn off the one thing that catches the mistake outside this window.
 */
async function autoInstallHook() {
  if (!state.repo) return;
  await invoke('hooks:autoInstall', { repo: state.repo }).catch(() => null);
}


/**
 * One row per AI agent found on this machine, each connectable on its own.
 *
 * Several at once is the normal case, not an edge case: coordination is enforced by the hooks,
 * so an agent left unconnected edits files without claiming them and teammates get no warning.
 * An agent that is not installed at all is listed greyed rather than hidden - otherwise "where
 * is ChatGPT?" has no answer on screen.
 */
let agentStatusRequest = 0;
let lastConnectionRefresh = -Infinity;
let statusPending = null;
async function readConnections(force = false) {
  if (!force && statusPending) return statusPending;
  if (!force && connectorStatus.size && performance.now() - lastConnectionRefresh < 60000)
    return [...connectorStatus.values()];
  lastConnectionRefresh = performance.now();
  const request = ++agentStatusRequest;
  const job = invoke('agents:status').catch(() => null).then(list => {
    if (request !== agentStatusRequest) return statusPending || [...connectorStatus.values()];
    if (Array.isArray(list)) rememberConnections(list);
    return Array.isArray(list) ? list : null;
  }).finally(() => { if (statusPending === job) statusPending = null; });
  statusPending = job;
  return job;
}
window.addEventListener('focus', async () => {
  if (document.hidden || performance.now() - lastConnectionRefresh < 60000 ||
      !$('settings-modal').classList.contains('hidden')) return;
  await readConnections();
});
const integrationChecks = new Map();
const integrationPending = new Set();
const INTEGRATION_CHECK_KEYS = {
  programMissing: 'integration.programMissing', programBroken: 'integration.programBroken',
  detectionFailed: 'integration.detectionFailed',
  nodeMissing: 'integration.nodeMissing', configInvalid: 'integration.configInvalid',
  notConnected: 'integration.notConnected', hooksIncomplete: 'integration.hooksIncomplete',
  hookPathMismatch: 'integration.hookPathMismatch', engineInvalid: 'integration.engineInvalid',
  checkTimeout: 'integration.checkTimeout', checkFailed: 'integration.checkFailed',
  unknownAgent: 'integration.unknownAgent', ready: 'integration.ready',
};
async function renderSetupAgents(force = true) {
  const list = await readConnections(force);
  if (list && !integrationPending.size) paintSetupAgents(list);
  return list;
}

/**
 * The painting half, kept apart from the fetch so it can be driven directly.
 *
 * The same rows are drawn in two places - the first-run screen and Settings > AI connectors -
 * because they are the same decision made at different moments, and keeping one implementation
 * means the two can never drift into disagreeing about what is connected.
 */
function paintSetupAgents(list) {
  rememberConnections(list);
  for (const hostId of ['setup-agents', 'settings-agents']) paintAgentRows(hostId, list);
}

function paintAgentRows(hostId, list) {
  const host = $(hostId);
  if (!host) return;
  host.innerHTML = '';
  for (const a of list) {
    const configured = a.configured === undefined ? !!a.installed : !!a.configured;
    const stateKey = configured
      ? (a.installed ? 'setup.configured' : 'setup.needsAttention')
      : (a.detected ? 'setup.found' : 'setup.notFound');
    const stateLabel = t(stateKey);
    const connected = configured && a.installed && a.detected;
    const row = document.createElement('div');
    row.className = 'setup-agent' + (connected ? ' on' : '') + (configured && !connected ? ' needs-attention' : '') + (a.detected ? '' : ' absent');
    row.innerHTML = '<span class="sa-name">' + esc(a.label) + '</span>' +
      '<span class="sa-state">' +
      esc(stateLabel) +
      '</span>';
    const b = document.createElement('button');
    b.className = configured ? 'danger-btn sa-disconnect' : 'accent';
    b.textContent = configured ? t('setup.disconnect') : t('setup.connect');
    b.disabled = !a.detected && !configured;
    b.onclick = () => withBusy(async () => {
      const r = await invoke(configured ? 'agents:uninstall' : 'agents:install', { id: a.id });
      if (!r || r.ok === false) { toast((r && r.error) || t('setup.failed'), 'err'); return; }
      integrationChecks.delete(a.id);
      toast(t(configured ? 'setup.disconnected' : 'setup.connectedToast', { name: a.label }), 'ok');
      const list = await renderSetupAgents(true);
      await enforceGate(list);
      renderClaudeUsage(true).catch(() => {});
    });
    row.appendChild(b);
    if (hostId === 'settings-agents') {
      row.dataset.agentId = a.id;
      row.dataset.stateKey = stateKey;
      row.dataset.configured = String(configured);
      row.dataset.connected = String(!!connected);
      const copy = document.createElement('div');
      copy.className = 'sa-copy';
      const heading = document.createElement('div'); heading.className = 'sa-heading';
      const connection = document.createElement('span'); connection.className = 'sa-connection';
      const connectionKey = connected ? 'integration.connected' : configured ? 'integration.attention' : 'integration.disconnected';
      connection.dataset.i18n = connectionKey; connection.textContent = t(connectionKey);
      if (connected) { connection.dataset.i18nTitle = 'integration.connectedHint'; connection.title = t('integration.connectedHint'); }
      heading.append(row.querySelector('.sa-name'), connection);
      copy.append(heading, row.querySelector('.sa-state'));
      const usage = document.createElement('span'); usage.className = 'sa-usage'; copy.appendChild(usage);
      const actions = document.createElement('div'); actions.className = 'sa-actions'; actions.appendChild(b);
      const check = document.createElement('button'); check.className = 'sa-check';
      check.onclick = async () => {
        if (integrationPending.has(a.id)) return;
        integrationPending.add(a.id); paintIntegrationDetails();
        try {
          const result = await invoke('agents:check', { id: a.id });
          integrationChecks.set(a.id, result || { ok: false, code: 'checkFailed' });
        } catch { integrationChecks.set(a.id, { ok: false, code: 'checkFailed' }); }
        finally {
          integrationPending.delete(a.id);
          paintIntegrationDetails();
          await renderSetupAgents(true);
        }
      };
      actions.appendChild(check);
      const result = document.createElement('div'); result.className = 'sa-check-result hidden'; result.setAttribute('role', 'status');
      row.replaceChildren(copy, actions, result);
    }
    host.appendChild(row);
  }
  if (hostId === 'settings-agents') paintIntegrationDetails();
}

/** Uses the existing incremental worker result, not another transcript scan or UI timer. */
function paintIntegrationDetails() {
  if (typeof integrationChecks === 'undefined') return;
  updateConnectionChips();
  for (const row of document.querySelectorAll('#settings-agents [data-agent-id]')) {
    const id = row.dataset.agentId;
    const usage = state.usageRepo === state.repo ? (state.usage || []).find(item => item.id === id) : null;
    const activity = usage?.activity;
    row.querySelector('.sa-usage').textContent = activity ? t('settings.activity', {
      time: formatDuration(activity.durationMs), partial: activity.partial ? t('settings.activityPartial') : '' }) : t('settings.activityNoData');
    row.querySelector('.sa-usage').title = t('settings.activityHint');
    const check = row.querySelector('.sa-check'); check.disabled = integrationPending.has(id);
    check.textContent = t(check.disabled ? 'settings.checking' : 'settings.checkConnection');
    const result = integrationChecks.get(id), output = row.querySelector('.sa-check-result');
    const passed = result?.ok === true && result.code === 'ready', failed = !!result && !passed && !check.disabled;
    const configured = row.dataset.configured === 'true', connected = row.dataset.connected === 'true';
    // A configured hook is not proof that its program still works. Keep a failed
    // check in the attention state, including while another check is pending.
    const problem = !!result && !passed;
    row.classList.toggle('on', connected && !problem);
    row.classList.toggle('needs-attention', configured && (!connected || problem));
    const connection = row.querySelector('.sa-connection');
    const connectionKey = connected && !problem ? 'integration.connected' : configured ? 'integration.attention' : 'integration.disconnected';
    connection.dataset.i18n = connectionKey; connection.textContent = t(connectionKey);
    output.classList.toggle('hidden', !failed);
    output.classList.toggle('failed', failed);
    row.classList.toggle('check-failed', failed);
    row.classList.toggle('check-passed', passed && !check.disabled);
    const status = row.querySelector('.sa-state');
    status.setAttribute('role', 'status');
    status.textContent = t(check.disabled ? 'settings.checking' : passed ? 'integration.ready' : result ? 'integration.notPassed' : 'integration.notChecked');
    // A successful LOCAL check is one line, not a claim about provider auth or sync.
    // Keep only an actionable cause on failure; never turn an unexpected response green.
    output.textContent = failed ? t(result.code !== 'ready' && INTEGRATION_CHECK_KEYS[result.code] || 'integration.checkFailed') : '';
  }
}

const SKIP_KEY = 'gc-setup-skipped';
function setupSkipped() {
  try { return localStorage.getItem(SKIP_KEY) === '1'; } catch { return false; }
}

/**
 * The setup screen, and what happens when nothing is connected.
 *
 * With no agent wired up, coordination genuinely cannot work - the locks are enforced by each
 * agent's hooks. But the rest of the app is a working git client, so this is a first-run
 * prompt, not a wall: it can be skipped, and skipping simply switches the Coordination tab
 * off rather than blocking the repository. The tab stays visible but disabled, because a
 * feature that silently disappears is one nobody can find their way back to.
 *
 * Connecting an agent later, from Settings, turns it straight back on.
 */
async function enforceGate(list = undefined) {
  if (list === undefined) list = await readConnections();
  // An error must not lock the user out of their own repositories.
  const any = list ? list.some((a) => a.installed) : true;
  $('setup-gate').classList.toggle('hidden', any || setupSkipped());
  if (!any) paintSetupAgents(list);
  applyCoordAvailability(any);
  return any;
}

/** Coordination is only meaningful with a connector; without one it is visibly switched off. */
function applyCoordAvailability(any) {
  state.coordOn = !!any;
  const nav = document.querySelector('.nav-item[data-view="coord"]');
  if (!nav) return;
  nav.classList.toggle('disabled', !any);
  nav.title = any ? t('tip.coordination') : t('coord.needsConnector');
  // Leaving someone stranded on a view that no longer works would be worse than moving them.
  if (!any && state.view === "coord") setView("changes");
}
function projectPrivacyChanges() {
  if (!state.repo || settingsProjectPrivacy?.repo !== state.repo) return [];
  const patterns = $('ignore-text').value.split('\n').map((s) => s.trim()).filter(Boolean);
  const publishWorkingCopy = $('set-share-wip').checked;
  const changes = [];
  if ($('set-ai-hints').checked !== settingsProjectPrivacy.aiHints) changes.push({key:'aiHints', value:$('set-ai-hints').checked});
  if (JSON.stringify(patterns) !== JSON.stringify(settingsProjectPrivacy.patterns)) changes.push({ key: 'lockIgnore', value: patterns });
  if (publishWorkingCopy !== settingsProjectPrivacy.publishWorkingCopy) changes.push(
    { key: 'publishWorkingCopy', value: publishWorkingCopy }, { key: 'publishWorkingCopyConsent', value: publishWorkingCopy });
  return changes;
}
async function saveProjectPrivacy({ quiet = false } = {}) {
  const repo = state.repo;
  for (const patch of projectPrivacyChanges()) {
    await invoke('lock:setConfig', { repo, ...patch });
    if (state.repo !== repo) throw new Error(t('settings.projectOpenFirst'));
    if (patch.key === 'lockIgnore') settingsProjectPrivacy.patterns = patch.value;
    if (patch.key === 'aiHints') {
      settingsProjectPrivacy.aiHints = patch.value;
      if (state.overview?.coordination) state.overview.coordination.aiHints = patch.value;
      if (!patch.value || state.view === 'changes') aiHints.refresh();
    }
    // Consent and value are a pair: retry both if the second write fails.
    if (patch.key === 'publishWorkingCopyConsent') settingsProjectPrivacy.publishWorkingCopy = patch.value;
  }
  if (!quiet) toast('Project privacy settings saved', 'ok');
}
/** "a/b/c.cs" -> { dir: "a/b/", name: "c.cs" } so each part can be styled separately. */
function splitPath(p) {
  const i = String(p).lastIndexOf('/');
  return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}
/** "toolumini@DESKTOP-KU3HSG9#f813f447" -> "toolumini" (full id stays in the tooltip). */
const ownerNameCache = new WeakMap();
function shortOwner(o) {
  const c = state.overview?.coordination;
  if (c && typeof c === 'object') {
    if (o === c.owner && appCfg.username) return appCfg.username;
    let names = ownerNameCache.get(c);
    if (!names) {
      names = new Map();
      for (const m of c.members || []) for (const alias of [m.owner, ...(m.aliases || [])]) names.set(alias, m.ownerName);
      ownerNameCache.set(c, names);
    }
    if (names.get(o)) return names.get(o);
  }
  return String(o || '').split('@')[0].split('#')[0] || String(o || '');
}

/**
 * Put a Unity .meta file directly under the asset it belongs to.
 *
 * Unity writes one beside every asset, so they always travel in pairs - and sorted by path
 * they end up separated by whatever falls between them alphabetically, which is how
 * "portraits 108x121.png" and "portraits 108x121.png.meta" ended up at opposite ends of
 * the same list. They remain separate claims that can be released on their own; this only
 * says which asset each one is about, so the eye does not have to match up two names.
 */
function nestMeta(items) {
  const byPath = new Map(items.map((i) => [i.path, i]));
  const out = [];
  for (const it of items) {
    // Placed with its asset below, unless the asset is not in this list at all.
    if (it.path.endsWith('.meta') && byPath.has(it.path.slice(0, -5))) continue;
    out.push(it);
    const child = byPath.get(it.path + '.meta');
    if (child) out.push({ ...child, nested: true });
  }
  return out;
}

/**
 * A mark for what KIND of file this is, drawn from its extension.
 *
 * A list of thirty Unity paths is a wall of near-identical text: the extension is the thing
 * that tells you whether a teammate is holding a scene, a prefab or a script, and it is the
 * last few characters of the longest column. A glyph in front puts that first.
 *
 * Shapes are drawn here rather than shipped as images because the page runs under a strict
 * CSP, and they carry Unity's own colour associations - scenes and prefabs blue, code green,
 * shaders violet - so the type reads before the name does.
 */
const FILE_KINDS = [
  { re: /\.unity$/i, cls: 'k-scene', d: 'M2.5 5.5 8 2.5l5.5 3v5L8 13.5l-5.5-3z M2.5 5.5 8 8.5l5.5-3 M8 8.5v5' },
  { re: /\.prefab$/i, cls: 'k-prefab', d: 'M8 2.2 13.4 5v6L8 13.8 2.6 11V5z M8 8v5.8 M2.6 5 8 8l5.4-3' },
  { re: /\.cs$/i, cls: 'k-cs', d: 'M4 2.5h5l3.2 3.2V13.5H4z M9 2.5v3.4h3.2' },
  { re: /\.(shader|hlsl|cginc|compute|shadergraph)$/i, cls: 'k-shader', d: 'M8 2.4 12 8.2a4.4 4.4 0 1 1-8 0z' },
  { re: /\.(mat|physicmaterial)$/i, cls: 'k-mat', d: 'M8 2.6a5.4 5.4 0 1 0 0 10.8 5.4 5.4 0 0 0 0-10.8z M4.2 6.4c2.4 1.6 5.2 1.6 7.6 0' },
  { re: /\.(anim|controller|overridecontroller)$/i, cls: 'k-anim', d: 'M3 11.5c2.5 0 2.5-7 5-7s2.5 7 5 7' },
  { re: /\.(png|jpg|jpeg|tga|psd|gif|bmp|exr|webp|svg)$/i, cls: 'k-img', d: 'M2.6 3.5h10.8v9H2.6z M2.6 10.6l3-3 2.6 2.5 2.3-2.2 2.9 2.7 M6 6.4a.9.9 0 1 1-1.8 0 .9.9 0 0 1 1.8 0z' },
  { re: /\.(wav|mp3|ogg|aiff|flac)$/i, cls: 'k-snd', d: 'M4 6.4h2.2L9 3.8v8.4L6.2 9.6H4z M11 6a3.2 3.2 0 0 1 0 4' },
  { re: /\.(asset|assets|preset|playable|mixer)$/i, cls: 'k-asset', d: 'M8 2.5 13.5 8 8 13.5 2.5 8z' },
  { re: /\.meta$/i, cls: 'k-meta', d: 'M4 2.5h5l3.2 3.2V13.5H4z M9 2.5v3.4h3.2 M6 9h4 M6 11h3' },
  { re: /\.(json|txt|md|xml|yaml|yml|cfg|ini)$/i, cls: 'k-doc', d: 'M4 2.5h5l3.2 3.2V13.5H4z M9 2.5v3.4h3.2 M6 8.5h4 M6 10.7h4' },
];

function fileIcon(p) {
  const path = String(p || '');
  const k = FILE_KINDS.find((x) => x.re.test(path));
  const d = k ? k.d : 'M4 2.5h5l3.2 3.2V13.5H4z M9 2.5v3.4h3.2'; // a plain document
  return '<svg class="fkind ' + (k ? k.cls : 'k-any') + '" viewBox="0 0 16 16" aria-hidden="true" ' +
    'fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" ' +
    'stroke-linecap="round"><path d="' + d + '"/></svg>';
}

const claimPanels = new Map();
const CLAIM_PHASE_KEYS = { working: 'coord.phase.working', committed: 'coord.phase.committed',
  reserved: 'coord.phase.reserved', published: 'coord.phase.published', pending: 'coord.phase.pending' };
function fillLockCol(id, items, emptyText) {
  const search = $(id + '-search');
  if (search) {
    const previous = claimPanels.get(id);
    const panel = { items, emptyText, limit: previous?.limit || 90 };
    claimPanels.set(id, panel);
    search.oninput = () => { panel.limit = 90; drawClaimPanel(id); };
    $(id + '-more').onclick = () => { panel.limit += 90; drawClaimPanel(id); };
    drawClaimPanel(id); return;
  }
  drawLockItems(id, items, emptyText);
}
function drawClaimPanel(id) {
  const panel = claimPanels.get(id); if (!panel) return;
  const query = $(id + '-search').value.trim().toLocaleLowerCase();
  const filtered = query ? panel.items.filter(it => [it.path, it.owner, it.note].some(v => String(v || '').toLocaleLowerCase().includes(query))) : panel.items;
  const visible = filtered.slice(0, panel.limit);
  $(id + '-result').textContent = t('team.results', { visible: visible.length, filtered: filtered.length, total: panel.items.length });
  $(id + '-more').classList.toggle('hidden', visible.length >= filtered.length);
  drawLockItems(id, visible, query ? t('team.noResults') : panel.emptyText);
}
function drawLockItems(id, items, emptyText) {
  const ul = $(id);
  ul.innerHTML = '';
  if (!items.length) { ul.innerHTML = `<li class="who">${esc(emptyText || '(none)')}</li>`; return; }
  for (const it of nestMeta(items)) {
    const li = document.createElement('li');
    if (it.nested) li.classList.add('nested');
    if (it.onOpen) {
      li.classList.add('readable');
      li.title = t('lock.openHint');
      li.onclick = (e) => { if (!e.target.closest('button')) it.onOpen(); };
    }
    const { dir, name } = splitPath(it.path);
    const meta = [dir, it.note].filter(Boolean).join(' ');
    li.innerHTML =
      `<span class="lp">` +
      `<span class="lock-name" title="${esc(it.path)}">${fileIcon(it.path)}${esc(name)}</span>` +
      (Object.hasOwn(CLAIM_PHASE_KEYS, it.phase)
        ? `<span class="coord-phase ${it.phase}">${esc(t(CLAIM_PHASE_KEYS[it.phase]))}</span>` : '') +
      (meta ? `<span class="lock-dir" title="${esc(it.path)}"><bdi>${esc(meta)}</bdi></span>` : '') +
      `</span>` +
      (it.owner
        ? `<span class="who"><span class="owner-chip" title="${esc(it.owner)}">${esc(shortOwner(it.owner))}</span>` +
          (it.who ? `<span title="${esc(it.whoTip || '')}">${esc(it.who)}</span>` : '') + '</span>'
        : `<span class="who" title="${esc(it.whoTip || '')}">${esc(it.who || '')}</span>`);
    // Generic extra buttons (Hand off, Wait for it, Leave queue, ...).
    for (const a of it.actions || []) {
      const btn = document.createElement('button');
      btn.textContent = a.label;
      if (a.className) btn.className = a.className;
      if (a.title) btn.title = a.title;
      btn.onclick = a.onClick;
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
}

/** One plain sentence for every way a forced unlock can end. */
function reportForce(result, { file, who, take }) {
  const r = result || {};
  if (r.ok !== false) { toastCompleted(t(take ? 'force.tookOver' : 'force.done', { file }), r); return; }
  const key = { COORDINATION_UNAVAILABLE: 'force.unavailable', COORDINATION_PUBLISH_PENDING: 'force.pending', COORDINATION_STILL_HELD: 'force.stillHeld' }[r.errorCode];
  if (!key) { showGitFailure(r); return; }
  toast(t(key, { file, who: (r.still && r.still[0] && r.still[0].ownerName) || who }), 'warn');
}

/** Clear a teammate's claim, or take the file over in the same step. Waits for the server. */
async function forceUnlock(row, take) {
  const repo = state.repo, file = row.name, who = row.person.name;
  if (!(await confirmDialog(t(take ? 'force.confirmTake' : 'force.confirm', { file, who }), { danger: true, ok: t(take ? 'inspect.take' : 'inspect.free') }))) return;
  coordBoard.busy([row.key], t('force.asking'));
  try {
    reportForce(await invoke('lock:forceRelease', { repo, files: row.paths, takeOver: take }), { file, who, take });
  } catch { toast(t('force.failed'), 'err'); }
  finally {
    coordBoard.busy([row.key], null);
    if (state.repo === repo) await refreshActive().catch(() => {});
  }
}
/** Everything one teammate holds, under every id they are known by here. */
async function forceUnlockPerson(owners, who, count) {
  const repo = state.repo;
  if (!(await confirmDialog(t('force.confirmAll', { who, n: count }), { danger: true, ok: t('board.freeAll') }))) return;
  setBusy(true);
  try {
    for (const owner of owners) {
      const r = await invoke('lock:forceReleaseOwner', { repo, owner });
      if (r && r.ok === false) { reportForce(r, { file: t('force.theirFiles', { who }), who }); return; }
    }
    toast(t('force.doneAll', { who }), 'ok');
  } catch { toast(t('force.failed'), 'err'); }
  finally {
    setBusy(false);
    if (state.repo === repo) await refreshActive().catch(() => {});
  }
}
/** A teammate unlocked or took files that are being edited here: say who and which. */
function reportTakenAway(rows) {
  for (const taken of [true, false]) {
    const byName = new Map();
    for (const row of rows.filter(r => !!r.taken === taken)) {
      const who = row.byName || shortOwner(row.by);
      byName.set(who, [...(byName.get(who) || []), row.path.split('/').pop()]);
    }
    for (const [who, names] of byName) {
      const file = names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '');
      toast(t(taken ? 'force.takenFromYou' : 'force.freedFromYou', { who, file }), 'warn');
    }
  }
}

/** Fire a release in the background; optimistically drop the badge first. Syncs via origin. */
function runRelease(channel, files) {
  if (state.overview && state.overview.locks) for (const f of files) delete state.overview.locks[f];
  if (state.view === 'changes') renderChanges();
  setBusy(true);
  // Returns the promise so a caller can wait: releasing 35 files one at a time was 35
  // registry writes, 35 pushes and 35 refreshes, with no way to tell when it was done.
  return invoke(channel, { repo: state.repo, files })
    .then(result => {
      if (result && result.ok === false) { showGitFailure(result); return result; }
      toastCompleted(t('lock.unlocked', { file: fileWord(files) }), result);
      return result;
    })
    .catch(() => toast(t('lock.syncFailed'), 'err'))
    .finally(async () => {
      setBusy(false);
      await refreshActive();
      if (state.view === 'coord') renderCoord();
    });
}
/** "Level.unity", or "3 files": an asset and its .meta are one file to the reader. */
function fileWord(files) {
  const list = files.filter(file => !file.endsWith('.meta') || !files.includes(file.slice(0, -5)));
  return list.length === 1 ? list[0].split('/').pop()
    : list.length + ' ' + window.i18n.plural(list.length, [t('board.fileOne'), t('board.fileFew'), t('board.fileMany')]);
}
/** Fire a claim in the background; optimistically show the lock badge first. */
function runClaim(files, full, okMessage) {
  if (state.overview && state.overview.locks) {
    for (const f of files) {
      // Keep what is already known about this file - the line ranges above all, and
      // whether it is mergeable at all. Replacing the whole entry with a bare one made
      // the badge drop its line numbers and call a scene mergeable until the refresh
      // landed, so the row changed twice for one click.
      const prev = state.overview.locks[f] || {};
      state.overview.locks[f] = {
        ...prev, state: 'self', owner: 'you', branch: prev.branch || '',
        escalated: full === true,
        mergeable: prev.mergeable !== undefined ? prev.mergeable : true,
      };
    }
  }
  if (state.view === 'changes') renderChanges();
  setBusy(true);
  return invoke('lock:claim', { repo: state.repo, files, note: 'via desktop', full: full === true })
    .then((res) => {
      if (res && res.ok === false) { showGitFailure(res); return res; }
      const failed = ((res && res.result) || []).filter((row) => row && row.ok === false);
      if (failed.length) {
        const one = failed[0];
        toast(`Lock conflict: ${one.path}${one.reason ? ` (${one.reason})` : ''}`, 'err');
      } else {
        toastCompleted(okMessage || 'Locked ' + (files.length > 1 ? files.length + ' files' : files[0]), res);
      }
      return res;
    })
    .catch(() => toast('Lock failed - will retry on next sync', 'err'))
    .finally(async () => {
      setBusy(false);
      await refreshActive();
      if (state.view === 'coord') renderCoord();
    });
}

/** Join / leave the shared line. Optimistic like Lock/Unlock. */
function queueAction(channel, file) {
  const files = Array.isArray(file) ? file : [file];
  setBusy(true);
  return invoke(channel, { repo: state.repo, files })
    .then(result => {
      if (result && result.ok === false) { showGitFailure(result); return result; }
      toastCompleted(t(channel === 'lock:enqueue' ? 'lock.queued' : 'lock.left', { file: fileWord(files) }), result);
      return result;
    })
    .catch(() => toast(t('lock.syncFailed'), 'err'))
    .finally(async () => {
      setBusy(false);
      await refreshActive();
      if (state.view === 'coord') renderCoord();
    });
}

/**
 * Admin roster: everyone the registry knows about (not just current lock holders,
 * so you can hand a file to someone who happens to hold nothing right now).
 */
/**
 * The commit message you were part-way through writing, kept per repository.
 *
 * A message is often the most considered thing on the screen - and it was thrown away by
 * an update, a restart, or switching tabs to check something. Losing it costs the one part
 * of a commit a person actually composed, so it survives until it becomes a commit.
 */
function draftKey(repo) {
  return `gc:draft:${repo || ''}`;
}
function saveDraft() {
  if (!state.repo) return;
  const subject = $('commit-subject').value;
  const body = $('commit-msg').value;
  try {
    if (subject || body) localStorage.setItem(draftKey(state.repo), JSON.stringify({ subject, body }));
    else localStorage.removeItem(draftKey(state.repo));
  } catch { /* private mode, quota - never worth an error over a draft */ }
}
function loadDraft() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(draftKey(state.repo)) || 'null'); } catch { d = null; }
  $('commit-subject').value = (d && d.subject) || '';
  $('commit-msg').value = (d && d.body) || '';
}

/** Repo-relative path -> absolute, for handing to the OS. */
function absPath(rel) {
  const root = String(state.repo || '').replace(/[\\/]+$/, '');
  return root ? `${root}\\${String(rel).replace(/\//g, '\\')}` : rel;
}

/** Human size for a transfer row. Bytes are meaningless; "2.4 MB" is the useful part. */
function fmtSize(n) {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

let transferRenderSeq = 0;
let incomingPreviewState = null;

function closeIncomingPreview() {
  incomingPreviewState = null;
  $('handoff-receive-modal').classList.add('hidden');
}

function localStateLabel(value) {
  const allowed = ['modified', 'untracked', 'deleted', 'clean', 'missing', 'identical'];
  return t(`handoff.localState.${allowed.includes(value) ? value : 'unknown'}`);
}

function paintIncomingPreview(repo, item, preview) {
  incomingPreviewState = { repo, item, preview };
  $('receive-file').textContent = item.path;
  const from = shortOwner(preview.from || item.from || '');
  const stats = [];
  if (Number.isFinite(preview.additions)) stats.push(t('handoff.additions', { n: preview.additions }));
  if (Number.isFinite(preview.deletions)) stats.push(t('handoff.deletions', { n: preview.deletions }));
  $('receive-meta').textContent = t('handoff.previewMeta', {
    who: from || '—', size: fmtSize(preview.size || item.size), stats: stats.join(' · ') || '—',
  });
  const warning = $('receive-warning');
  warning.classList.toggle('hidden', !preview.needsConfirmation);
  warning.textContent = preview.needsConfirmation
    ? t('handoff.overwriteWarning', { state: localStateLabel(preview.localState) }) : '';
  $('receive-note').textContent = item.note ? t('handoff.note', { note: item.note }) : '';
  const pane = $('receive-preview');
  if (preview.binary) {
    pane.className = 'diff receive-preview receive-placeholder';
    pane.textContent = t('handoff.binaryPreview');
  } else if (preview.diff) {
    pane.className = 'diff receive-preview';
    renderDiff(pane, preview.diff, null);
    if (preview.truncated) {
      const more = document.createElement('span');
      more.className = 'ln meta';
      more.textContent = t('handoff.previewTruncated');
      pane.appendChild(more);
    }
  } else {
    pane.className = 'diff receive-preview receive-placeholder';
    pane.textContent = preview.identical ? t('handoff.identical') : t('handoff.noTextDiff');
  }
  const go = $('receive-go');
  go.disabled = false;
  go.className = preview.needsConfirmation ? 'danger' : 'accent';
  go.textContent = t(preview.needsConfirmation ? 'handoff.replaceMine' : 'handoff.take');
  $('handoff-receive-modal').classList.remove('hidden');
}

async function openIncomingPreview(item, button) {
  const repo = state.repo;
  if (!repo) return;
  if (button) button.disabled = true;
  try {
    const preview = await invoke('lock:handoffPreview', { repo, path: item.path, blob: item.blob });
    if (repo !== state.repo) return;
    if (!preview || preview.ok === false) {
      toast((preview && preview.error) || t('handoff.previewFailed'), 'err');
      return;
    }
    paintIncomingPreview(repo, item, preview);
  } catch {
    // invoke() has already surfaced the concrete main-process error.
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
}

async function undoReceivedHandoff(repo, undoToken) {
  try {
    const result = await invoke('lock:undoReceive', { repo, undoToken });
    if (!result || result.ok === false) {
      toast(t(result && result.conflict ? 'handoff.undoChanged' : 'handoff.undoFailed'), 'err');
      return;
    }
    toastCompleted(t('handoff.undoDone'), result);
    if (repo === state.repo) await refreshActive();
  } catch {
    // invoke() already showed the failure and the spent action is removed by toast().
  }
}

async function receiveIncomingPreview() {
  const context = incomingPreviewState;
  if (!context) return;
  const { repo, item, preview } = context;
  if (preview.needsConfirmation) {
    const ok = await confirmDialog(t('handoff.overwriteConfirm', {
      file: item.path,
      state: localStateLabel(preview.localState),
    }), { danger: true, ok: t('handoff.replaceMine') });
    if (!ok) return;
  }
  const button = $('receive-go');
  button.disabled = true;
  try {
    const result = await invoke('lock:receive', {
      repo,
      path: item.path,
      blob: item.blob,
      force: preview.needsConfirmation === true,
      // This closes the preview/apply race. Even a safe preview becomes a refusal if the
      // editor saves different bytes before Take is pressed.
      expectedLocalBlob: preview.localBlob,
    });
    if (!result || result.ok === false) {
      toast(t(result && result.conflict ? 'handoff.changedAfterPreview' : 'handoff.receiveFailed'), 'err');
      return;
    }
    closeIncomingPreview();
    const action = result.undoToken ? {
      label: t('handoff.undo'),
      labelKey: 'handoff.undo',
      expiresAt: result.undoExpiresAt,
      run: () => undoReceivedHandoff(repo, result.undoToken),
    } : null;
    const receivedParams = { file: item.path.split('/').pop() };
    toastCompleted(t('handoff.received', receivedParams), result, action, {
      messageKey: 'handoff.received', messageParams: receivedParams,
    });
    if (repo === state.repo) await refreshActive();
  } catch {
    // invoke() already surfaced the error.
  } finally {
    if (incomingPreviewState === context) button.disabled = false;
  }
}

/** Files handed to us. Preview fetches/verifies the dedicated ref before receive is enabled. */
async function renderTransfers() {
  const sec = $('transfers-section');
  const ul = $('transfers-list');
  const repo = state.repo;
  if (!sec || !repo) return;
  const seq = ++transferRenderSeq;
  const list = (await invoke('lock:incoming', { repo }).catch(() => [])) || [];
  if (seq !== transferRenderSeq || repo !== state.repo) return;
  sec.classList.toggle('hidden', !list.length);
  $('cnt-transfers').textContent = list.length || '';
  ul.innerHTML = '';
  for (const item of list) {
    const li = document.createElement('li');
    if (item.wouldOverwrite) li.classList.add('incoming-overwrite');
    const from = shortOwner(item.from || '');
    const bits = [item.path.split('/').slice(0, -1).join('/'), fmtSize(item.size), t('handoff.from', { who: from })];
    if (item.note) bits.push(`“${item.note}”`);
    li.innerHTML =
      `<span class="lp"><span class="lock-name">${esc(item.path.split('/').pop())}</span>` +
      `<span class="lock-dir">${esc(bits.filter(Boolean).join(' · '))}</span></span>` +
      (item.wouldOverwrite ? `<span class="who incoming-warning">${esc(t('handoff.localChanges'))}</span>` : '');
    const preview = document.createElement('button');
    preview.className = 'accent';
    preview.textContent = t('handoff.preview');
    preview.title = t('handoff.previewTip');
    preview.onclick = () => { openIncomingPreview(item, preview); };
    li.appendChild(preview);
    ul.appendChild(li);
  }
}

/** How many commits are waiting on the remote for the current branch. */
function behindCount() {
  const b = (state.overview && state.overview.branch) || {};
  return b.branch === '(detached)' ? 0 : Number(b.behind) || 0;
}

/** The branch this team has agreed to merge into, for messages that compare against it. */
function teamIntegration() {
  const c = (state.overview && state.overview.coordination) || {};
  return c.integrationBranch || 'the shared branch';
}

const teamMembers = window.createTeamMembers({ invoke, t, confirm: confirmDialog, toast,
  accountChanged: () => profileEditor.modeChanged(),
  changed: () => {
    profileEditor.refreshTeam();
    if (handoff?.repo === state.repo) renderHandoffRecipients();
    repaintCoordPeople();
  },
});
const profileEditor = window.createProfileEditor({ invoke, t, toast, confirm: confirmDialog,
  scope: () => ({ repo: state.repo, offline: appCfg.offlineMode === true, style: appCfg.profileStyle, username: appCfg.username }),
  account: teamMembers.account, verify: teamMembers.verify,
  saved: style => { appCfg.profileStyle = style; },
  changed: () => {
    if (handoff?.repo === state.repo) renderHandoffRecipients();
    repaintCoordPeople();
  },
});
const coordBoard = window.createCoordBoard({ t, esc, plural: window.i18n.plural, fileIcon, ranges: fmtRegionsShort, allRanges: fmtRegions, ago: relTime,
  decorate: (node, p) => {
    teamMembers.decorate(node, p.owner, p.name, p.self, 0, { manage: false, hint: false });
    profileEditor.decorate(node, p.owner, p.self, p.style);
  },
  act: {
    name: owner => shortOwner(owner),
    compare: row => openLockedFile(row.lock),
    wait: files => queueAction('lock:enqueue', files),
    leave: files => queueAction('lock:dequeue', files),
    force: forceUnlock,
    release: files => runRelease('lock:release', files),
    handoff: (row, owner) => openHandoff(row.path, row.waiters || [], { owner, files: row.paths }),
    reveal: file => invoke('app:reveal', { path: absPath(file) }).catch(() => {}),
    pull: () => openPullDialog(),
    changes: () => setView('changes'),
    all: (id, rows) => id === 'self' ? unlockAllMine()
      : forceUnlockPerson([...new Set(rows.map(row => row.lock.owner))], rows[0].person.name, rows.length),
  },
});
function renderRoster(members, others) {
  teamMembers.observeOwners(members);
  const ul = $('roster');
  ul.innerHTML = '';
  const byOwner = new Map();
  const memberByOwner = new Map();
  for (const m of members) for (const alias of [m.owner, ...(m.aliases || [])]) memberByOwner.set(alias, m);
  for (const m of members) {
    byOwner.set(m.owner, {
      count: 0, stale: false, away: m.away, lastSeen: m.lastSeen,
      paths: new Set(),
      self: m.self, aliases: m.aliases || [], ownerName: m.ownerName, style: m.style || null,
      integ: m.integrationBranch, mismatch: m.integrationMismatch,
    });
  }
  for (const l of others) {
    const member = memberByOwner.get(l.owner);
    const key = member?.owner || l.owner;
    if (!byOwner.has(key)) byOwner.set(key, { count: 0, paths: new Set(), stale: false, away: l.away, lastSeen: null });
    const o = byOwner.get(key);
    if (!o.paths.has(l.path)) { o.paths.add(l.path); o.count++; }
    if (l.stale) o.stale = true;
  }
  // One person seen under several installation keys (a reinstall, two first starts racing):
  // once GitLab ties the keys to one account, an idle older key holding nothing folds into
  // that person's current row instead of being listed as another participant.
  const newestByAccount = new Map();
  const recency = x => x.self ? Infinity : Date.parse(x.lastSeen || '') || 0;
  for (const [owner, o] of byOwner) {
    o.account = teamMembers.accountId(owner, o.self);
    if (!o.account) continue;
    const best = newestByAccount.get(o.account);
    if (!best || recency(o) > recency(byOwner.get(best))) newestByAccount.set(o.account, owner);
  }
  for (const [owner, o] of [...byOwner]) {
    if (o.account && newestByAccount.get(o.account) !== owner && !o.count) byOwner.delete(owner);
  }
  const represented = new Set();
  if (!byOwner.size) {
    teamMembers.renderUnconfirmed(ul, represented);
    if (!ul.children.length) ul.innerHTML = '<li class="who">' + esc(t('coord.noOneYet')) + '</li>';
    return;
  }
  for (const [owner, o] of byOwner) {
    const accountId = teamMembers.accountId(owner, o.self) || profileEditor.accountId(owner, o.self);
    if (accountId) represented.add(accountId);
    const li = document.createElement('li');
    // Last seen is the useful signal here: it is what tells you whether waiting for
    // this person is reasonable or whether you should force-unlock.
    const seen = o.lastSeen ? relTime(o.lastSeen) : o.self ? '' : t('handoff.neverSeen');
    li.innerHTML =
      `<span class="lp">` +
      `<span class="lock-name">${esc(o.self && appCfg.username ? appCfg.username : o.ownerName || shortOwner(owner))}${o.self ? ' · ' + esc(t('coord.you')) : ''}${o.stale ? ` (${esc(t('board.expired'))})` : ''}</span>` +
      `<span class="seen ${o.away ? 'away' : 'on'}">${o.away ? '⚠ ' : ''}${esc(seen)}</span></span>` +
      // A teammate whose machine resolves against a different branch holds every claim
      // forever. Until this, the only symptom was somebody asking why a file never freed.
      (o.mismatch
        ? `<span class="who"><span class="owner-chip" title="Their machine resolves claims against ${esc(o.integ)}, but this team merges into ${esc(teamIntegration())}. Nothing they touch ever stops differing from ${esc(o.integ)}, so their claims are never released. They need a newer version of the app.">⚠ resolving against ${esc(o.integ)}</span></span>`
        : '') +
      `<span class="who">${o.count ? o.count + ' ' + window.i18n.plural(o.count, [t('coord.lockOne'), t('coord.lockFew'), t('coord.lockMany')]) : t('coord.noLocks')}</span>`;
    teamMembers.decorate(li, owner, o.ownerName || shortOwner(owner), o.self, o.count);
    profileEditor.decorate(li, owner, o.self, o.style);
    if (!o.count || o.self) { ul.appendChild(li); continue; }
    const btn = document.createElement('button');
    btn.textContent = t('board.freeAll');
    btn.className = 'danger';
    btn.onclick = () => forceUnlockPerson([owner], o.ownerName || shortOwner(owner), o.count);
    li.appendChild(btn);
    ul.appendChild(li);
  }
  teamMembers.renderUnconfirmed(ul, represented);
}
let handoff = null;
function openHandoff(file, waiters, { owner = null, files = [file] } = {}) {
  if (repoLoading || !state.repo) return;
  const { name, dir } = splitPath(file);
  handoff = { repo: state.repo, file, files, waiters, recipient: owner };
  $('ho-file').textContent = name;
  $('ho-directory').textContent = dir;
  $('ho-file').parentElement.title = file;
  $('ho-note').value = '';
  $('handoff-modal').classList.remove('hidden');
  renderHandoffRecipients();
  ($('ho-owner').querySelector(':checked') || $('ho-cancel')).focus();
  teamMembers.observeOwners(state.overview?.coordination?.members || []);
  teamMembers.refresh(state.repo, appCfg.offlineMode === true || repositoryAccessDenied());
}

function handoffRecipients(members, waiters, accountId) {
  const waiting = new Set(waiters.map(w => w.owner));
  const selfAccounts = new Set(members.filter(m => m.self).map(m => accountId(m.owner, true)).filter(Boolean));
  const recipients = new Map();
  const ordered = members.filter(m => m.owner && !m.self).map(member => {
    const keys = [member.owner, ...(member.aliases || [])];
    const waitingOwner = keys.find(key => waiting.has(key));
    return { ...member, waitingOwner, account: accountId(member.owner, false) };
  }).sort((a, b) => Number(!!b.waitingOwner) - Number(!!a.waitingOwner) || (b.lastSeen || 0) - (a.lastSeen || 0));
  for (const member of ordered) {
    if (member.account && selfAccounts.has(member.account)) continue;
    const key = member.account ? 'account:' + member.account : 'owner:' + member.owner;
    if (!recipients.has(key)) recipients.set(key, member);
  }
  return [...recipients.values()];
}

function renderHandoffRecipients() {
  if (!handoff || handoff.repo !== state.repo) return;
  const coordination = state.overview?.coordination;
  const byPath = coordination?.waitersByPath;
  const waiters = byPath ? (Object.hasOwn(byPath, handoff.file) ? byPath[handoff.file] : []) : handoff.waiters || [];
  const ordered = appCfg.offlineMode === true || repositoryAccessDenied()
    ? [] : handoffRecipients(coordination?.members || [], waiters, teamMembers.accountId);
  const sel = $('ho-owner');
  const restoreFocus = sel.contains(document.activeElement);
  const selectFirst = handoff.recipient === null;
  const previous = ordered.find(m => m.owner === handoff.recipient || m.aliases?.includes(handoff.recipient));
  handoff.recipient = previous?.owner || (selectFirst ? ordered[0]?.owner || null : undefined);
  sel.replaceChildren();
  for (const m of ordered) {
    const li = document.createElement('li');
    const name = m.ownerName || shortOwner(m.owner);
    const when = m.lastSeen ? relTime(m.lastSeen) : t('handoff.neverSeen');
    li.innerHTML = `<label class="handoff-person">
      <input type="radio" name="handoff-recipient">
      <span class="handoff-person-card"><span class="handoff-person-details">
        <span class="lock-name">${esc(name)}</span>
        <span class="handoff-presence${m.away ? ' away' : ''}">${esc(when)}
          ${m.waitingOwner ? `<span class="handoff-waiting">${esc(t('handoff.waiting'))}</span>` : ''}
        </span>
      </span></span>
    </label>`;
    const radio = li.querySelector('input');
    radio.checked = m.owner === handoff.recipient;
    radio.onchange = () => {
      if (!handoff || !radio.checked) return;
      handoff.recipient = m.owner;
      $('ho-go').disabled = false;
    };
    teamMembers.decorate(li, m.owner, name, false, 0, { manage: false });
    profileEditor.decorate(li, m.owner, false, m.style);
    sel.appendChild(li);
  }
  if (!ordered.length) {
    sel.innerHTML = '<li class="handoff-empty">' + esc(t('handoff.noTeammates')) + '</li>';
  }
  $('ho-go').disabled = !handoff.recipient;
  if (restoreFocus) (sel.querySelector(':checked') || sel.querySelector('input') || $('ho-cancel')).focus();
}
function closeHandoff() {
  handoff = null;
  $('handoff-modal').classList.add('hidden');
}
async function doHandoff() {
  if (!handoff?.recipient || handoff.repo !== state.repo || repoLoading) return;
  const { repo, file, files, recipient: toOwner } = handoff;
  const who = shortOwner(toOwner);
  const note = $('ho-note').value.trim();
  closeHandoff();
  setBusy(true);
  try {
    const r = await invoke('lock:handoffSend', { repo, files, toOwner, note });
    const one = r && r.sent && r.sent[0];
    const name = file.split('/').pop();
    if (one && one.ok && one.delivered) {
      const key = one.changedAfterSend
        ? 'handoff.sentNewerKept'
        : one.kept === 'sender-copy' || one.kept === 'untracked' ? 'handoff.sentSafetyCopy' : 'handoff.sent';
      toastCompleted(t(key, { file: name, who }), r);
    } else {
      toast((one && one.error) || t('handoff.sendFailed'), 'err');
    }
  } catch {
    toast('Hand-off failed - will retry on next sync', 'err');
  } finally {
    setBusy(false);
    if (state.repo === repo) await refreshActive();
  }
}
function relTime(ts) {
  const min = Math.round((Date.now() - ts) / 60000);
  if (min < 1) return t('time.activeNow');
  if (min < 60) return t('time.activeMin', { n: min });
  const h = Math.round(min / 60);
  return h < 48 ? t('time.activeHours', { n: h }) : t('time.activeDays', { n: Math.round(h / 24) });
}

async function saveRules() {
  const result = await invoke('lock:rulesSet', { repo: state.repo, text: $('rules-text').value });
  if (result && result.ok === false) { showGitFailure(result); return; }
  toastCompleted('Rules saved & queued for sync', result);
}

// ---- Updates -------------------------------------------------------------
/**
 * Update UI: a dismissible bar, never a modal. The user decides when to download and
 * when to restart - an update that interrupts a commit is worse than a late update.
 */
/**
 * Turn the release notes into a short, readable list for the update dialog: only the
 * section for the version being offered, bullets kept, markdown markers dropped.
 */
/**
 * The feed carries a ready-made short list (see build/release-notes.js), so the only job
 * here is to render it. The long path below stays for a build published before that
 * existed, where releaseNotes is the whole markdown file.
 */
function formatNotes(raw, version) {
  const text0 = String(raw || '').replace(/<[^>]+>/g, '').trim();
  if (/^Изменения:|^Changes:/.test(text0)) return esc(text0);

  if (!raw) return '';
  const text = String(raw).replace(/<[^>]+>/g, ''); // electron-updater may hand us HTML
  let body = '';
  const start = version ? text.indexOf(`## ${version}`) : -1;
  if (start >= 0) {
    const rest = text.slice(start + 3 + version.length);
    const next = rest.indexOf('\n## ');
    body = next >= 0 ? rest.slice(0, next) : rest;
  } else {
    // No section for this version: show nothing rather than the file's own preamble,
    // which is instructions for whoever writes the notes, not for the user reading them.
    return '';
  }
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 14);
  return lines
    .map((l) => esc(l.replace(/^[-*]\s*/, '• ').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`/g, '')))
    .join('\n');
}

function wireUpdates() {
  const modal = $('update-modal');
  const title = $('update-title');
  const ver = $('update-version');
  const text = $('update-text');
  const notesEl = $('update-notes');
  const go = $('update-go');
  const wrap = $('update-bar-wrap');
  const fill = $('update-bar-fill');
  let stage = 'available'; // available | downloading | ready

  const open = () => modal.classList.remove('hidden');
  const showButtons = () => { go.classList.remove('hidden'); $('update-later').classList.remove('hidden'); };
  const close = () => modal.classList.add('hidden');

  $('update-later').onclick = close;
  $('update-close').onclick = close;
  // Clicking the backdrop closes it too - consistent with the other dialogs.
  modal.onclick = (e) => { if (e.target === modal) close(); };

  window.api.on('update:available', async (info) => {
    // Main can replay an update as soon as the window loads. Wait for the persisted
    // language before choosing the note field, or a Russian window flashes English on
    // every reopen merely because settings IPC lost a race with the updater event.
    await appSettingsReady;
    showButtons();
    // Opened from Settings in the common case - get Settings out of the way rather
    // than stacking two dialogs.
    closeSettings();
    stage = 'available';
    title.textContent = t('upd.availableTitle');
    ver.textContent = t('upd.version', { version: info.version });
    text.textContent = t('upd.availableText');
    // Show only THIS version's section of the notes: the whole file would be a wall of
    // history, and what matters is what changed since the version you are running.
    const notes = window.i18n.getLanguage() === 'ru' && info && info.releaseNotesRu
      ? info.releaseNotesRu
      : info && info.releaseNotes;
    notesEl.innerHTML = formatNotes(notes, info && info.version);
    notesEl.classList.toggle('hidden', !notesEl.textContent.trim());
    wrap.classList.add('hidden');
    fill.style.width = '0%';
    go.textContent = t('ui.downloadInstall');
    go.disabled = false;
    open();
  });

  window.api.on('update:progress', async ({ percent }) => {
    // Keep replayed updater events behind the same settings barrier as `available`.
    // Otherwise a progress event can paint first, then the delayed available event can
    // roll the dialog back to an enabled Download button.
    await appSettingsReady;
    stage = 'downloading';
    title.textContent = t('upd.downloadingTitle');
    text.textContent = t('upd.downloadingText');
    wrap.classList.remove('hidden');
    fill.style.width = `${percent}%`;
    go.textContent = `${percent}%`;
    go.disabled = true;
  });

  window.api.on('update:downloaded', async ({ version }) => {
    // A download may finish while the window is closed. Its replay must use the saved
    // language too, rather than briefly painting the default English strings on reopen.
    await appSettingsReady;
    // No second question. Pressing "Download and install" already said install, and
    // asking again after the download is asking the same thing twice - the only new
    // information is that it is ready, which is not a decision.
    // Show the bar completing before moving on. The download really did finish, so this
    // is not a fake: it is the last frame of a real measurement, which the old code threw
    // away by switching screens the instant the event arrived - the bar visibly never
    // reached the end.
    stage = 'installing';
    fill.style.width = '100%';
    wrap.classList.remove('hidden');
    title.textContent = t('upd.downloadedTitle');
    ver.textContent = t('upd.version', { version });
    text.textContent = t('upd.finishing');
    go.classList.add('hidden');
    $('update-later').classList.add('hidden');
    open();
    setTimeout(() => {
      title.textContent = t('upd.installingTitle');
      text.textContent = t('upd.restarting');
      wrap.classList.add('hidden');
    }, 1400);
    notesEl.classList.add('hidden');
    // The install itself waits for any git work in flight before quitting, so this delay
    // only governs what the user sees, never what is safe.
    setTimeout(() => { invoke('update:install').catch(() => {}); }, 2600);
  });

  // While the updater waits for a git command to finish, say so on the button rather
  // than looking frozen.
  window.api.on('update:waiting', async () => {
    await appSettingsReady;
    if (stage === 'ready') {
      go.disabled = true;
      go.textContent = t('upd.finishingButton');
      text.textContent = t('upd.waiting');
    }
  });

  go.onclick = async () => {
    if (stage === 'ready') {
      go.disabled = true;
      const r = await invoke('update:install');
      // Only reached if it gave up waiting - it will install on quit instead.
      if (r && r.ok === false) {
        go.disabled = false;
        go.textContent = t('upd.restartNow');
        close();
      }
      return;
    }
    go.disabled = true;
    await invoke('update:download');
  };
}

/** Last few updater log lines, for when something went wrong and words are not enough. */
function tailOf(st) {
  const tail = (st && st.log ? st.log.slice(-5) : []).join('\n');
  return tail ? `\n${tail}` : '';
}

/**
 * What to put on screen for an update error.
 *
 * Recognised ones get a sentence in the reader's language, because the raw text is written
 * for whoever wrote the updater. A server that refuses a whole country is the case worth
 * naming: there is nothing to retry and nothing to fix in the app, and without saying so
 * the panel just shows a number.
 */
function updateErrorText(st) {
  if (!st || !st.lastError) return '';
  if (st.lastErrorKind === 'blocked') {
    return t('upd.blocked') + (st.lastErrorWhere ? ' (' + st.lastErrorWhere + ')' : '');
  }
  if (st.lastErrorKind === 'proxy') return t('upd.proxy');
  if (st.lastErrorKind === 'network') return t('upd.network');
  const known = {
    'electron-updater is not available in this build': 'upd.errorComponentUnavailable',
    'this build was made without an update token': 'upd.errorTokenMissing',
    'the updater declined to run (is this a packaged build?)': 'upd.errorDeclined',
  };
  if (Object.prototype.hasOwnProperty.call(known, st.lastError)) return t(known[st.lastError]);
  return st.lastError;
}

/** Translate the human part of updater transfer diagnostics while preserving sizes. */
function updateTransferText(value) {
  const raw = String(value || '');
  if (raw === 'full download (no usable diff)') return t('upd.transferFull');
  const measured = /^(.+?) of (.+?) \((.+)\)$/.exec(raw);
  return measured
    ? t('upd.transferOf', { part: measured[1], total: measured[2], percent: measured[3] })
    : raw;
}

function updateAgo(ts) {
  const min = Math.max(0, Math.round((Date.now() - Number(ts || 0)) / 60000));
  if (min < 1) return t('upd.justNow');
  if (min < 60) return t('upd.minutesAgo', { n: min });
  const hours = Math.round(min / 60);
  if (hours < 48) return t('upd.hoursAgo', { n: hours });
  return t('upd.daysAgo', { n: Math.round(hours / 24) });
}

/** Settings: show the running version and let the user check on demand. */
async function refreshVersionRow() {
  const hint = $('set-update-hint');
  let v = null;
  let st = null;
  try {
    v = await invoke('app:version');
    st = await invoke('update:state');
  } catch {
    hint.textContent = '';
    return; // an older main process without these channels: show nothing rather than break
  }
  $('set-version').textContent = v || '';
  if (!st) return;
  if (!st.enabled) {
    hint.textContent = t('upd.autoUnavailable') + (st.lastError ? ` (${updateErrorText(st)})` : '');
    return;
  }
  const last = st.lastSuccessfulCheckAt ? updateAgo(st.lastSuccessfulCheckAt) : '—';
  hint.textContent = t('upd.checked', { last }) +
    (st.transfer ? ' ' + t('upd.lastDownload', { transfer: updateTransferText(st.transfer) }) : '');
  // When something is wrong, show what the updater actually did. Without this, "the
  // check does nothing" is unanswerable without shipping a debug build.
  if (st.lastError || !st.lastSuccessfulCheckAt) {
    const tail = (st.log || []).slice(-6).join('\n');
    hint.textContent += (st.lastError ? '\n' + t('upd.lastError', { error: updateErrorText(st) }) : '') +
      (tail ? `\n${tail}` : '');
    hint.style.whiteSpace = 'pre-wrap';
  } else {
    hint.style.whiteSpace = '';
  }
}

// ---- Toolbar -------------------------------------------------------------
/**
 * Push dialog, laid out like Fork: pick the LOCAL branch, then pick the target as a
 * single list of every existing remote branch (plus "default" and "Custom…").
 * Splitting remote and branch into two fields was technically correct but made you
 * type a branch name you could already see in the sidebar.
 */
/**
 * Pull dialog.
 *
 * Pull used to be a single button running `git pull --ff`, which meant no say in where
 * from, and a hard stop whenever the tree was dirty. This offers the same three
 * questions Fork asks - remote, branch, and what it merges into - plus the two options
 * that decide how the incoming commits land.
 */
// Bind a toolbar request to the selection that started it. A late reply
// from another tab or an earlier click must not reconfigure a live dialog.
let toolbarRequest = 0;
function toolbarContext() {
  const repo = state.repo, seq = switchSeq, request = ++toolbarRequest;
  return {repo, current: () => !!repo && state.repo === repo && seq === switchSeq && request === toolbarRequest};
}
let pullContext, pushContext, fetchContext;

async function openPullDialog() {
  const context = toolbarContext();
  const {repo, current} = context;
  if (!current()) return;
  const ov = state.overview || {};
  const cur = (ov.branch && ov.branch.branch) || '';
  if (pendingOp) { toast(t('operation.noPull', { name: pendingOp }), 'warn'); return; }
  if (cur === '(detached)') { toast(t('commitView.noPull'), 'warn'); return; }
  const upstream = (ov.branch && ov.branch.upstream) || '';
  $('pull-into').textContent = cur || '(no branch)';
  $('pull-rebase').checked = false;
  $('pull-stash').checked = false;

  const remotes = await invoke('git:remotes', { repo }).catch(() => null);
  if (!current() || !remotes) return;
  const names = (remotes || []).map((r) => (typeof r === 'string' ? r : r.name)).filter(Boolean);
  const rSel = $('pull-remote');
  rSel.innerHTML = (names.length ? names : ['origin'])
    .map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  // Default to the remote this branch already tracks.
  if (names.includes(upstream.split('/')[0]) && upstream.includes('/')) rSel.value = upstream.slice(0, upstream.indexOf('/'));

  let branchRequest = 0;
  const fillBranches = async () => {
    const remote = rSel.value, request = ++branchRequest;
    const pick = $('pull-branch');
    pick.replaceChildren();
    pick.disabled = $('pull-go').disabled = true;
    pullHint();
    const list = await invoke('git:remoteBranches', {repo, remote}).catch(() => null);
    if (!list) return false;
    if (!current() || request !== branchRequest || rSel.value !== remote) return false;
    const names = (list || []).map(b => typeof b === 'string' ? b : b.name).filter(Boolean);
    const wanted = upstream.startsWith(remote + '/') ? upstream.slice(remote.length + 1) : cur;
    // Never silently pull the alphabetically first unrelated branch.
    if (!names.length && wanted) names.push(wanted);
    if (!names.includes(wanted)) pick.add(new Option(t('git.pickBranch'), ''));
    for (const name of names) pick.add(new Option(name, name));
    pick.value = names.includes(wanted) ? wanted : '';
    pick.disabled = !names.length;
    pullHint();
    return true;
  };
  const pullHint = () => {
    const src = $('pull-branch').value || '';
    $('pull-go').disabled = !src || $('pull-branch').disabled;
    $('pull-hint').textContent = !src ? '' : $('pull-rebase').checked
      ? cur + ' → ' + rSel.value + '/' + src + ' (rebase)'
      : rSel.value + '/' + src + ' → ' + cur + ' (merge)';
  };
  rSel.onchange = fillBranches;
  $('pull-branch').onchange = pullHint;
  $('pull-rebase').onchange = pullHint;
  if (!await fillBranches() || !current()) return;
  pullContext = context;
  $('pull-modal').classList.remove('hidden');
}
async function runPull() {
  if (!pullContext?.current() || $('pull-go').disabled || !$('pull-branch').value) return;
  const request = {
    repo: pullContext.repo,
    remote: $('pull-remote').value,
    branch: $('pull-branch').value,
    rebase: $('pull-rebase').checked,
    stash: $('pull-stash').checked,
  };
  $('pull-modal').classList.add('hidden');
  pullContext = null;
  return runPullRequest(request);
}

// A recovery card can outlive the dialog and the selected repository. Retry the
// captured request, never whatever happens to be selected when the user clicks it.
async function runPullRequest(payload) {
  const request = { ...payload };
  const { repo, stash } = request;
  if (!repo || state.repo !== repo) {
    toast(t('git.retryRepositoryChanged'), 'warn');
    return KEEP_TOAST_OPEN;
  }
  return withBusy(async () => {
    const r = await invoke('git:pull', request);
    if (r?.dropWarning) toast(r.dropWarning, 'warn');
    if (r && r.ok === false) {
      const err = String(r.stderr || r.error || '');
      // Pull includes Fetch's progress before the lock error. Keep that output in
      // the log, but use the same checked recovery controls as Stage/Unstage.
      if (isIndexLockError(r)) {
        showGitFailure(r, () => runPullRequest(request), { repo });
        return false;
      }
      // Stopped on a conflict, or refused because an earlier one is still open: the banner
      // carries the way out, and work set aside before the Pull is named, never implied.
      if (r.pendingOperation) {
        const key = r.errorCode === 'OPERATION_IN_PROGRESS' ? 'operation.noPull'
          : r.stashKept ? 'operation.pullStoppedParked' : 'operation.pullStopped';
        const params = { name: r.pendingOperation };
        termWrite([r.stdout, err].filter(Boolean).join('\n'), 'err');
        toast(t(key, params), 'warn', null, { critical: true, messageKey: key, messageParams: params });
        if (state.repo === repo) {
          await refreshActive({ waitForResult: true });
          renderSidebarExtras().catch(() => {});
        }
        return false;
      }
      if (r.stashKept) toast(t('operation.stashKept'), 'warn', null, { critical: true, messageKey: 'operation.stashKept' });
      // Local changes block the merge. The app already has a stash option; offer to
      // use it and retry rather than leaving the person with a wall of git text.
      if (!stash && /would be overwritten by merge|commit your changes or stash/i.test(err)) {
        logEvent('warn', t('pull.wouldOverwrite'));
        if (await confirmDialog(t('pull.stashOffer'))) {
          // Re-enter the same failure handler: an auto-stash retry can itself hit
          // index.lock, and must retain both the recovery token and stash option.
          return runPullRequest({ ...request, stash: true });
        }
        return false;
      }
      // No shared history. Never auto --allow-unrelated-histories: it fuses two
      // unrelated trees and is almost always the wrong answer. Explain it instead -
      // it usually means the repository was re-created or origin moved.
      if (/refusing to merge unrelated histories/i.test(err)) {
        logEvent('err', t('pull.unrelated'));
        toast(t('pull.unrelatedToast'), 'err');
        termWrite(err, 'err');
        return;
      }
      showGitFailure(r, () => runPullRequest(request), { repo });
      return false;
    }
    // A stash that would not reapply is the one outcome the user MUST notice: the pull
    // worked, so a plain "Pulled" would hide the fact that their edits are parked.
    if (r && (r.contentConflicts?.length || r.conflictScanFailed)) {
      const key = r.conflictScanFailed ? 'markers.failed' : 'markers.pulled';
      toast(t(key), 'warn', null, { critical: true, messageKey: key });
    } else if (r && r.stashConflict) {
      toast(t('pull.stashedConflict'), 'warn', null, { durationMs: r.durationMs, messageKey: 'pull.stashedConflict' });
      termWrite(r.out || 'git stash pop conflicted', 'err');
    } else {
      const key = stash ? 'pull.stashedOk' : 'git.pulled';
      toastCompleted(t(key), r, null, { messageKey: key });
    }
    if (state.repo === repo) await refreshActive();
    return true;
  });
}

async function openPushDialog() {
  const context = toolbarContext();
  const {repo, current} = context;
  if (!current()) return;
  const [bi, br] = await Promise.all([
    state.overview?.branch || invoke('git:branchInfo', {repo}),
    invoke('git:branches', {repo, includePush:true}),
  ]).catch(() => []);
  if (!current() || !bi || !br) return;
  const info = br.pushRemotes || [];
  pushContext = context;
  state.pushRemotes = info.length ? info : [{ name: 'origin', url: '' }];
  state.pushLocal = br.local && br.local.length ? br.local : [{ name: bi.branch, upstream: bi.upstream }];
  state.pushRemoteBranches = (br.remote || []).map((b) => b.name);

  const bsel = $('push-branch');
  bsel.innerHTML = '';
  for (const b of state.pushLocal) {
    const o = document.createElement('option');
    o.value = b.name;
    o.textContent = b.name;
    if (b.name === bi.branch) o.selected = true;
    bsel.appendChild(o);
  }

  const rsel = $('push-remote');
  rsel.innerHTML = '';
  for (const r of state.pushRemotes) {
    const o = document.createElement('option');
    o.value = r.name;
    o.textContent = r.name + (r.url ? '  -  ' + r.url.replace(/^\w+:\/\//, '').replace(/\.git$/, '') : '');
    rsel.appendChild(o);
  }

  $('push-tags').checked = false;
  $('push-force').checked = false;

  // GitLab push options require server support. A server can reject an unsupported request.
  $('push-mr').checked = false;
  $('push-mr-target').value = '';
  $('push-mr-title').value = '';
  $('push-mr-remove').checked = false;
  $('push-mr-opts').classList.add('hidden');
  // This also builds the MR-target list for the selected remote and paints the actual
  // two-step route. Do it after resetting the MR controls so a previous dialog opening
  // cannot leak its checked state into this one.
  fillPushTargets();

  $('push-modal').classList.remove('hidden');
}

/** The upstream of the currently selected local branch, e.g. "origin/main". */
function pushUpstream() {
  const name = $('push-branch').value;
  const b = (state.pushLocal || []).find((x) => x.name === name);
  return b && b.upstream ? b.upstream : null;
}

/** The remote selected by the ordinary destination picker (MR reuses only its remote). */
function selectedPushDestination() {
  const value = $('push-to').value;
  if (value === '__custom__') {
    return {
      remote: $('push-remote').value,
      remoteBranch: $('push-remote-branch').value.trim() || $('push-branch').value,
    };
  }
  return splitTarget(value);
}

/**
 * MR targets belong to the selected remote, not to every remote in the application.
 * Rebuild on source/remote changes, dedupe remote-tracking aliases and never suggest the
 * source branch as its own target. The field remains editable: a narrow clone may know
 * only origin/dev locally even though origin/main exists on the server, and opening this
 * dialog must not add a network round-trip or mutate the user's fetch refspec.
 */
function fillPushMrTargets() {
  const input = $('push-mr-target');
  const list = $('push-mr-target-list');
  if (!input || !list) return;
  const source = $('push-branch').value;
  const { remote } = selectedPushDestination();
  const previous = input.dataset.remote === remote ? input.value.trim() : '';
  input.dataset.remote = remote;
  const prefix = `${remote}/`;
  const tracked = (state.pushRemoteBranches || [])
    .filter((full) => full.startsWith(prefix))
    .map((full) => full.slice(prefix.length))
    .filter((name) => name && name !== source);
  const integration =
    (state.overview && state.overview.coordination && state.overview.coordination.integrationBranch) || 'main';
  // Always lead with the configured integration branch, even when a single-branch
  // refspec has not fetched it. The person can also type any other server branch.
  const names = [...new Set([
    ...(integration && integration !== source ? [integration] : []),
    ...tracked,
  ])];
  list.innerHTML = '';
  for (const name of names) {
    const o = document.createElement('option');
    o.value = name;
    list.appendChild(o);
  }
  // `openPushDialog` clears the old value first, so reopening always defaults to the
  // current integration branch. Rebuilds inside one open dialog preserve typed input.
  input.value = previous && previous !== source ? previous : (names[0] || '');
  const mrOn = $('push-mr').checked;
  $('push-go').disabled = mrOn && (!input.value.trim() || input.value.trim() === source);
}

/** Rebuild the "To" list for the selected local branch. */
function fillPushTargets() {
  const branch = $('push-branch').value;
  const up = pushUpstream();
  const defTarget = up || `${(state.pushRemotes[0] || {}).name || 'origin'}/${branch}`;
  const sel = $('push-to');
  // Changing source branches also changes the default destination.
  $('push-remote-branch').value = '';
  sel.innerHTML = '';
  const add = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    sel.appendChild(o);
    return o;
  };
  add(defTarget, `default (${defTarget})`);
  for (const rb of state.pushRemoteBranches) {
    if (rb === defTarget) continue;
    add(rb, rb);
  }
  add('__custom__', 'Custom…');
  sel.value = defTarget;
  onPushTargetChange();
}

/**
 * What git said, in a sentence.
 *
 * A rejected push answers with a wall: the refspec, "non-fast-forward", four hint lines
 * and a pointer to the manual. All of it true, none of it saying which of the two things
 * happened or what to do about it - and it arrives in a toast, where a paragraph cannot be
 * read at all.
 */
function explainPushFailure(stderr, branch, remote, remoteBranch) {
  const key = 'push.failure.' + window.pushDiagnostics.category(stderr);
  return t(key, {remote, branch:remoteBranch});
}
function showPushFailure(result, branch, remote, remoteBranch) {
  if (result?._timeoutShown) return;
  const detail = window.pushDiagnostics.detail(result);
  const code = result?.code;
  const key = 'push.' + code;
  const message = typeof code === 'string' && /^(?:LFS_[A-Z_]+|PUSH_UNCONFIRMED)$/.test(code)
    ? t(key) : explainPushFailure(detail, branch, remote, remoteBranch);
  const entry = result?._diagnosticEntry || termWrite(detail || message, 'err');
  toast(message, 'err', {logMessage:detail || message,
    actions:[{label:t('operation.openConsole'), labelKey:'operation.openConsole',
      run:() => {openOperationDiagnostic(entry, detail || message); return KEEP_TOAST_OPEN;}}]}, {critical:true});
}

/** Show the custom remote+name row only for "Custom…", and explain the target. */
function onPushTargetChange() {
  const v = $('push-to').value;
  const branch = $('push-branch').value;
  const custom = v === '__custom__';
  $('push-custom-row').classList.toggle('hidden', !custom);
  if (custom && !$('push-remote-branch').value.trim()) $('push-remote-branch').value = branch;
  fillPushMrTargets();
  const { remote, remoteBranch } = selectedPushDestination();

  if ($('push-mr').checked) {
    const target = $('push-mr-target').value;
    $('push-hint').innerHTML = target
      ? `<b>${esc(branch)}</b> → <b>${esc(remote)}/${esc(branch)}</b>` +
        `<br><span class="muted">${esc(t('push.mrRoute', {
          remote, source: branch, target,
        }))}</span>`
      : `<div class="push-warn">${esc(t('push.mrNoTarget', { remote }))}</div>`;
    return;
  }

  if (custom) {
    $('push-hint').innerHTML =
      `<b>${esc(branch)}</b> → <b>${esc(remote)}/${esc(remoteBranch)}</b>` +
      `<br><span class="muted">created on the server if it does not exist yet</span>`;
    return;
  }
  const known = state.pushRemoteBranches.includes(v);
  const up = pushUpstream();
  // Two short lines beat one long sentence: what happens, then the caveats.
  const extras = [];
  if (!known) extras.push('will be created on the server');
  if (!up) extras.push('will become this branch’s upstream');
  $('push-hint').innerHTML =
    `<b>${esc(branch)}</b> → <b>${esc(remote)}/${esc(remoteBranch)}</b>` +
    (extras.length ? `<br><span class="muted">${esc(extras.join(' · '))}</span>` : '');
  // Ask git what is over there BEFORE the push, not after it comes back refused. The
  // answer used to arrive as a red toast explaining a failure; the same fact belongs in
  // the dialog, next to the target that carries it.
  if (known) checkPushTarget(`${remote}/${remoteBranch}`, branch);
}

/**
 * Whether the chosen target holds commits this branch does not, shown under the hint.
 *
 * Fires per target change and lands late by design - the dialog must open at once. The
 * token guards against a slower answer for an earlier target overwriting a newer one.
 */
let pushProbeToken = 0;
async function checkPushTarget(ref, branch) {
  const mine = ++pushProbeToken;
  const r = await invoke('git:aheadBehind', { repo: state.repo, ref }).catch(() => null);
  if (mine !== pushProbeToken) return;
  const el = $('push-hint');
  if (!el || !r || !r.behind) return;
  const word = window.i18n.plural(r.behind, [t('unit.commitOne'), t('unit.commitFew'), t('unit.commitMany')]);
  el.innerHTML += `<div class="push-warn">${esc(t('push.targetAhead', {
    ref, n: r.behind, commits: word, branch,
  }))}</div>`;
}

/** "origin/feature/x" -> { remote: "origin", remoteBranch: "feature/x" } (remotes have no "/"). */
function splitTarget(v) {
  const i = v.indexOf('/');
  return i < 0
    ? { remote: v, remoteBranch: $('push-branch').value }
    : { remote: v.slice(0, i), remoteBranch: v.slice(i + 1) };
}
function closePush() { pushContext = null; $('push-modal').classList.add('hidden'); }
async function doPush() {
  if (!pushContext?.current()) return closePush();
  const repo = pushContext.repo;
  const branch = $('push-branch').value;
  const target = $('push-to').value;
  const custom = target === '__custom__';
  const remote = custom ? $('push-remote').value : splitTarget(target).remote;
  let remoteBranch = custom
    ? $('push-remote-branch').value.trim() || branch
    : splitTarget(target).remoteBranch;
  const force = $('push-force').checked;
  const tags = $('push-tags').checked;
  const mergeRequest = $('push-mr').checked;
  const mrTarget = mergeRequest ? $('push-mr-target').value.trim() : '';
  if (mergeRequest && (!mrTarget || mrTarget === branch)) {
    toast(t('push.mrInvalidTarget'), 'warn');
    return;
  }
  // "Push onto dev" and "open a merge request into dev" are opposite instructions, and
  // both dropdowns list dev, so picking it in the wrong one asked for the first while
  // meaning the second. The first is also the destructive one - it puts your branch
  // straight onto the shared branch, which is what a merge request exists to avoid.
  //
  // A merge request always pushes the branch under its own name. There is nothing to
  // choose here, so nothing is asked.
  if (mergeRequest && remoteBranch !== branch) {
    toast(t('push.mrOwnBranch', {
      branch, remote, target: mrTarget || remoteBranch,
    }), 'ok');
    remoteBranch = branch;
  }
  const mrTitle = mergeRequest ? $('push-mr-title').value.trim() : '';
  const mrRemoveSource = mergeRequest && $('push-mr-remove').checked;
  // Track the branch we just pushed to, unless it already has an upstream.
  const setUpstream = !pushUpstream();
  closePush();
  await withBusy(async () => {
    const plan = await invoke('git:inspectLargePush', {repo, remote, branch, remoteBranch, force, tags});
    if (state.repo !== repo) return;
    if (!plan?.ok) {showPushFailure(plan, branch, remote, remoteBranch); return;}
    if (plan.count) {
      const accepted = await confirmDialog(t('push.largeConfirm', {count:plan.count,
        size:(plan.largestBytes / (1024 * 1024)).toFixed(1)}),
        {title:t('push.largeTitle'), ok:t('push.prepareLfs'), danger:true});
      if (!accepted || state.repo !== repo) return;
      const prepared = await invoke('git:prepareLargePush', {repo, token:plan.token});
      await refreshPushModel(repo);
      if (state.repo !== repo) return;
      if (!prepared?.ok) {showPushFailure(prepared, branch, remote, remoteBranch); return;}
      toast(t('push.lfsPrepared'), 'ok');
    }
    const r = await invoke('git:push', {
      repo, remote, branch, remoteBranch, force, tags, setUpstream,
      mergeRequest, mrTarget, mrTitle, mrRemoveSource,
    });
    if (r && r.ok === false) {
      showPushFailure(r, branch, remote, remoteBranch);
      await refreshPushModel(repo);
      return;
    }
    await refreshPushModel(repo); // fresh counters/graph BEFORE reporting success
    // The merge request is the point of the checkbox, and GitLab hands back its link. A
    // toast you cannot click is a link you have to retype - so it opens. The pattern used
    // to match only "merge_requests/<number>", which is the link to an EXISTING one;
    // GitLab answers a fresh push with ".../merge_requests/new?..." instead, so the one
    // case that mattered most was the one that never matched.
    // Only when a merge request was actually asked for.
    //
    // GitLab prints "To create a merge request, visit ..." after EVERY push of a branch -
    // it is standing advice, not a report that one was made. Treating any such link as
    // "open this" hijacked the browser on an ordinary push, onto a New-merge-request page
    // GitLab had prefilled from the branch's last commit, which is why the title and
    // description looked like somebody else's work.
    const url = (mergeRequest && r.mrUrl) || '';
    if (mergeRequest && r.mrWarning) {
      termWrite(t('push.mrServerWarning', { warning: r.mrWarning }), 'err');
    }
    if (url) {
      const opensForm = /\/merge_requests\/new(?:[/?]|$)/.test(url);
      termWrite(`${opensForm ? 'merge request form' : 'merge request'}: ${url}`, 'ok');
      const key = opensForm ? 'push.mrOpeningForm' : 'push.mrOpening';
      toastCompleted(t(key), r, null, { messageKey: key });
      try {
        await invoke('app:openExternal', { url });
      } catch {
        // The push is already safely on the server. Keep the exact URL in the log and
        // offer a one-click copy so a broken Windows browser association does not turn
        // a successful MR flow into a dead end.
        toast(t('push.mrBrowserFailed'), 'warn', {
          label: t('push.copyMrLink'),
          labelKey: 'push.copyMrLink',
          messageKey: 'push.mrBrowserFailed',
          run: () => copyText(url, t('push.mrLinkCopied')),
          logMessage: `${t('push.mrBrowserFailed')} ${url}`,
        });
      }
    } else if (mergeRequest) {
      toast(t('push.mrUnconfirmed'), 'warn', null, { messageKey: 'push.mrUnconfirmed' });
    } else {
      // The link is still worth keeping where it can be found, just not acted on.
      if (r.mrUrl) termWrite(`merge request (if you want one): ${r.mrUrl}`, '');
      toastCompleted(t('git.pushed'), r, null, { messageKey: 'git.pushed' });
    }
    // A push is the event that releases claims - pushed means shared. Sync right now,
    // in the background, so the locks let go within seconds of the work going up rather
    // than whenever the next poll or tab visit happens to run. Not awaited: the push
    // already succeeded, and holding the spinner for a lock round-trip would make the
    // push feel slower than it was.
    if (appCfg.offlineMode !== true) {
      invoke('lock:sync', { repo })
        .then(() => state.repo === repo && refreshActive({ claim: false }))
        .catch(() => {});
    }
  });
}

async function refreshPushModel(repo) {
  historyLoadedSig.delete(repo); historyLoadedLimit.delete(repo);
  historyJobs.delete(repo); historyJobLimits.delete(repo); historyJobSignatures.delete(repo);
  invalidateSubjects(repo);
  repoModels.delete(repo);
  if (state.repo !== repo) return;
  overviewFreshness++; historySeq++; lastRefsSig=null;
  await refreshActive({waitForResult:true,claim:false});
  if (state.repo===repo && state.view==='history') await loadHistory(false);
}

/**
 * Fetch. The picker only appears with more than one remote - with a single origin the
 * question has one possible answer, and asking it is a click for nothing.
 */
async function openFetchDialog() {
  const context = toolbarContext();
  if (!context.current()) return;
  // A newly added remote has no remote-tracking refs until its first fetch.
  const names = await invoke('git:remotes', {repo:context.repo}).catch(() => null);
  if (!context.current() || !names) return;
  if (names.length < 2) return runFetch({repo:context.repo, remote:names[0] || 'origin'});
  fetchContext = context;
  const sel = $('fetch-remote');
  sel.innerHTML = names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
  const up = (state.overview && state.overview.branch && state.overview.branch.upstream) || '';
  if (up.includes('/') && names.includes(up.split('/')[0])) sel.value = up.slice(0, up.indexOf('/'));
  $('fetch-all').checked = false;
  $('fetch-modal').classList.remove('hidden');
}

async function runFetch({ repo, remote = '', all = false } = {}) {
  if (!repo || repo !== state.repo || (!all && !remote)) return;
  await withBusy(async () => {
    if (!await gitMut('git:fetch', { repo, remote, all }, t('git.fetched'), { messageKey: 'git.fetched' }) || repo !== state.repo) return;
    $('sb-updated').textContent = 'updated ' + new Date().toLocaleTimeString();
    await refreshActive();
    await renderSidebarBranches();
  });
}

async function toolbar(act) {
  if (act === 'sync' && appCfg.offlineMode === true) { toast(t('offline.detail'), 'warn'); return; }
  if (act === 'push') return openPushDialog();
  if (act === 'pull') return openPullDialog();
  if (act === 'fetch') return openFetchDialog();
  await withBusy(async () => {
    if (act === 'sync') {
      const repo = state.repo;
      const r = await invoke('lock:sync', { repo });
      noteCoordSync(repo, r);
      if (repo !== state.repo) return;
      if (r && r.takenAway && r.takenAway.length) reportTakenAway(r.takenAway);
      if (r && r.access && r.access.state === 'denied') {
        toast(t('access.noRepository'), 'err');
      } else if (r?.ok === false || r?.synchronized === false || r?.pushed?.ok === false) {
        toast(t(r?.syncIssue === 'publish-failed' ? 'coord.syncPublishFailed' : 'coord.syncUnverified'), 'warn');
      } else {
        toastCompleted(t('lock.synced') + (r.freed && r.freed.length ? ' · ' + t('lock.freed', { n: r.freed.length }) : ''), r);
      }
      // Pressing the button is a fresh start for the interval - otherwise the automatic
      // pass could land seconds later and do the same work twice.
      if (state.view === 'coord') restartCoordInterval();
    }
    $('sb-updated').textContent = 'updated ' + new Date().toLocaleTimeString();
    await refreshActive();
  });
}

// ---- Wiring --------------------------------------------------------------
function setOfflinePopoverOpen(open) {
  const visible = !!open && appCfg.offlineMode === true;
  $('sb-offline-menu').classList.toggle('hidden', !visible);
  $('sb-offline-toggle').setAttribute('aria-expanded', String(visible));
}

function wireOfflineStatus() {
  const host = $('sb-offline'), button = $('sb-offline-toggle');
  let restoringFocus = false;
  host.onpointerenter = () => setOfflinePopoverOpen(true);
  host.onpointerleave = () => { if (!host.contains(document.activeElement)) setOfflinePopoverOpen(false); };
  host.addEventListener('focusin', () => { if (!restoringFocus) setOfflinePopoverOpen(true); });
  host.addEventListener('focusout', event => { if (!host.contains(event.relatedTarget)) setOfflinePopoverOpen(false); });
  button.onclick = () => setOfflinePopoverOpen(true);
  host.onkeydown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation(); setOfflinePopoverOpen(false);
    restoringFocus = true; try { button.focus({preventScroll:true}); } finally { restoringFocus = false; }
  };
  document.addEventListener('pointerdown', event => { if (!host.contains(event.target)) setOfflinePopoverOpen(false); });
  $('sb-offline-enable').onclick = async () => {
    setOfflinePopoverOpen(false); showSettingsPage('profile');
    await openSettings();
    if ($('settings-modal').classList.contains('hidden')) return;
    const control = $('set-offline-mode');
    control.scrollIntoView({block:'nearest'}); control.focus({preventScroll:true});
  };
}

function wire() {
  document.addEventListener('keydown', event => {
    if (!repoLoading || event.target.closest?.('#window-controls')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  wireProjectPicker();
  wireDiffLineSelection();
  wireOfflineStatus();
  $('set-offline-mode').onchange = () => {
    const disabled = $('set-offline-mode').checked || !state.repo;
    $('settings-project-notice').textContent = !state.repo ? t('settings.projectOpenFirst')
      : $('set-offline-mode').checked ? t('settings.projectOffline') : '';
    for (const id of ['set-share-wip', 'set-ai-hints', 'ignore-text']) $(id).disabled = disabled;
  };
  $('btn-radar').onclick = () => setView('radar');
  $('radar-refresh').onclick = () => { loadTeamRadar(true); };
  $('forecast-refresh').onclick = () => { ensureConflictForecast(true); };
  $('btn-add').onclick = () => setRepoAddMenu($('repo-add-menu').classList.contains('hidden'), true);
  $('repo-add-local').onclick = async () => {
    setRepoAddMenu(false);
    const res = await window.api.pickFolder();
    if (res && res.ok && res.data) {
      const add = await invoke('repos:add', { path: res.data });
      if (add.ok === false) { toast(add.error, 'err'); return; }
      await loadRepos();
      const added = state.repos.find(repo => repo.path === res.data);
      if (added) await selectRepo(added);
    }
  };
  $('repo-add-clone').onclick = openCloneDialog;
  $('repo-add-connect').onclick = () => openCloneDialog('connect');
  $('clone-form').onsubmit = startClone;
  $('clone-close').onclick = $('clone-cancel').onclick = cancelCloneDialog;
  $('connect-manual').onclick = () => { if (cloneUi.review) { cloneUi.review.manualMany = true; renderConnectReview(); } };
  $('connect-clone-instead').onclick = async () => { const url = $('clone-url').value; await cancelCloneDialog(); openCloneDialog('clone'); $('clone-url').value = url; };
  $('connect-search').oninput = () => { if (cloneUi.review) { cloneUi.review.filter = $('connect-search').value; cloneUi.review.page = 0; renderConnectReview(); } };
  for (const keep of ['local', 'remote']) $('connect-all-' + keep).onclick = () => {
    if (cloneUi.review) { for (const row of cloneUi.review.files) if (row.kind === 'conflict') cloneUi.review.choices.set(row.index, keep); renderConnectReview(); }
  };
  for (const [id, delta] of [['connect-page-prev', -1], ['connect-page-next', 1]]) $(id).onclick = () => {
    if (cloneUi.review) { cloneUi.review.page += delta; renderConnectReview(); }
  };
  window.api.on('repos:cloneProgress', cloneProgress);
  window.api.on('repos:connectProgress', cloneProgress);
  document.addEventListener('pointerdown', event => {
    if (!$('repo-add-actions').contains(event.target)) setRepoAddMenu(false);
  });
  window.addEventListener('resize', () => setRepoAddMenu(false));
  $('repo-add-actions').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); setRepoAddMenu(false, true); }
    if (['ArrowDown','ArrowUp'].includes(event.key)) {
      event.preventDefault(); setRepoAddMenu(true);
      const items = [...$('repo-add-menu').querySelectorAll('[role="menuitem"]')];
      const index = items.indexOf(document.activeElement);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = index < 0 ? (direction > 0 ? 0 : items.length - 1) : (index + direction + items.length) % items.length;
      items[next].focus();
    }
  });
  $('clone-modal').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelCloneDialog(); }
  });
  for (const it of document.querySelectorAll('.nav-item')) it.onclick = () => setView(it.dataset.view);
  for (const btn of document.querySelectorAll('#toolbar button')) btn.onclick = () => toolbar(btn.dataset.act);
  for (const btn of document.querySelectorAll('#view-coord [data-act="sync"]')) btn.onclick = () => toolbar('sync');
  $('coord-gear').onclick = toggleCoordSettings;
  $('forecast-section').ontoggle = () => { if ($('forecast-section').open) ensureConflictForecast(); };
  $('integration-select').onchange = (e) => setIntegrationBranch(e.target.value);
  teamMembers.bind(() => ({ repo: state.repo, offline: appCfg.offlineMode === true }));
  profileEditor.bind();
  $('btn-commit').onclick = doCommit;
  // Ticking Amend makes an empty stage committable, so the button has to be told.
  $("amend").onchange = () => renderChanges();
  $('btn-new-branch').onclick = () => openBranchDialog();
  $('btn-new-remote').onclick = openRemoteDialog;
  $('rm-close').onclick = $('rm-cancel').onclick = () => $('remote-modal').classList.add('hidden');
  $('rm-test').onclick = testRemoteUrl;
  $('rm-go').onclick = addRemote;
  $('fetch-close').onclick = $('fetch-cancel').onclick = () => $('fetch-modal').classList.add('hidden');
  $('fetch-go').onclick = () => {
    const remote = $('fetch-remote').value;
    const all = $('fetch-all').checked;
    $('fetch-modal').classList.add('hidden');
    if (fetchContext?.current()) runFetch({repo:fetchContext.repo, remote, all});
    fetchContext = null;
  };
  $('co-close').onclick = $('co-cancel').onclick = () => $('checkout-modal').classList.add('hidden');
  $('co-go').onclick = () => {
    const picked = document.querySelector('#co-choices input[name="co-mode"]:checked');
    const branch = $('checkout-modal').dataset.branch;
    $('checkout-modal').classList.add('hidden');
    if (branch && $('checkout-modal').dataset.repo === state.repo) doCheckout(branch, picked ? picked.value : 'keep');
  };
  $('branch-close').onclick = closeBranchDialog;
  $('branch-cancel').onclick = closeBranchDialog;

  // Del acts on the current selection in Local Changes. Guarded so it cannot fire
  // while a dialog is open, while typing a commit message, or from another view -
  // a key that throws away work must be certain about what it was aimed at.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete') return;
    if (state.view !== 'changes') return;
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    // Unstage, and only that. Del used to open a dialog whose other button threw the
    // work away for good; a key that close to Backspace should not be able to do that.
    // Nothing is staged means nothing to undo, so the key stays quiet.
    const files = [...picked.staged];
    if (!files.length) return;
    e.preventDefault();
    rowAction('unstage', files).catch(() => {});
  });

  $('rename-close').onclick = closeRenameBranch;
  $('rename-cancel').onclick = closeRenameBranch;
  $('rename-go').onclick = () => { renameBranchFromDialog().catch(() => {}); };
  $('rename-modal').onclick = (e) => { if (e.target === $('rename-modal')) closeRenameBranch(); };
  $('rename-name').onkeydown = (e) => { if (e.key === 'Enter') renameBranchFromDialog().catch(() => {}); };
  $('diff-mode').onclick = () => {
    diffFullMode = !diffFullMode;
    updateDiffModeBtn();
    if (state.selected) selectFile(state.selected.file, state.selected.staged, true);
  };
  $('diff-edit').onclick = () => {
    if (fileEditorState.open) cancelFileEditor().catch(() => {});
    else openFileEditor().catch(() => {});
  };
  $('file-editor-cancel').onclick = () => cancelFileEditor().catch(() => {});
  $('file-editor-save').onclick = () => saveFileEditor().catch(() => {});
  $('file-editor-save').disabled = true;
  const editorInput = $('file-editor-text');
  editorInput.oninput = () => {
    if (!fileEditorState.open || fileEditorState.saving) return;
    fileEditorBufferRevision++;
    fileEditorState.dirty = true;
    $('file-editor-dirty').classList.remove('hidden');
    $('file-editor-save').disabled = false;
    scheduleFileEditorStatus();
    scheduleFileEditorHighlight(true);
  };
  editorInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's') {
      e.preventDefault();
      saveFileEditor().catch(() => {});
      return;
    }
    if (e.key === 'Escape') {
      // Tab deliberately indents in a code editor. Escape gives keyboard users an explicit
      // way out, and Shift+Tab below follows the browser's normal focus order.
      e.preventDefault();
      $('file-editor-cancel').focus();
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      const start = editorInput.selectionStart;
      const end = editorInput.selectionEnd;
      if (start === end && !e.shiftKey) {
        editorInput.setRangeText('    ', start, end, 'end');
      } else {
        const value = editorInput.value;
        const lineStart = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
        const nextBreak = value.indexOf('\n', end);
        const lineEnd = nextBreak < 0 ? value.length : nextBreak;
        const block = value.slice(lineStart, lineEnd);
        const replacement = block.replace(/^/gm, '    ');
        editorInput.setRangeText(replacement, lineStart, lineEnd, 'select');
      }
      editorInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  editorInput.addEventListener('keyup', scheduleFileEditorStatus);
  editorInput.addEventListener('click', (e) => {
    scheduleFileEditorStatus();
    if (e.ctrlKey || e.metaKey) navigateEditorSymbol(e).catch(() => {});
  });
  editorInput.addEventListener('scroll', () => scheduleFileEditorHighlight(), { passive: true });
  editorInput.addEventListener('compositionstart', () => {
    if (fileEditorHighlightState.frame) {
      cancelAnimationFrame(fileEditorHighlightState.frame);
      fileEditorHighlightState.frame = 0;
    }
    fileEditorHighlightState.composing = true;
    paintFileEditorHighlight();
  });
  editorInput.addEventListener('compositionend', () => {
    fileEditorHighlightState.composing = false;
    scheduleFileEditorHighlight(true);
  });
  if (typeof ResizeObserver === 'function') {
    fileEditorResizeObserver = new ResizeObserver(() => scheduleFileEditorHighlight());
    fileEditorResizeObserver.observe($('file-editor-code'));
  }
  $('diff').addEventListener('click', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    const target = e.target && e.target.closest ? e.target.closest('.tk-fn[data-symbol]') : null;
    if (!target || !$('diff').contains(target)) return;
    e.preventDefault();
    navigateChangedSymbol(target.dataset.symbol, {
      x: e.clientX,
      y: e.clientY,
      sourceFile: state.selected && state.selected.file,
    }).catch(() => {});
  });
  // Electron emits `will-prevent-unload` in main, where a native confirmation decides
  // whether closing/reloading may discard this buffer. Clean editors do not interfere.
  window.addEventListener('beforeunload', (e) => {
    if (!fileEditorState.open || (!fileEditorState.dirty && !fileEditorState.saving)) return;
    e.preventDefault();
    e.returnValue = '';
  });
  $('brand').onclick = () => { openWhatsNew().catch(() => {}); };
  // The brand is a div, so the keyboard needs telling it is a button.
  $('brand').onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openWhatsNew().catch(() => {}); }
  };
  // Chips are rebuilt on every refresh, so their handlers are attached as they are made.
  $('usage-pop').onclick = (e) => e.stopPropagation();
  // Click-away and Escape, so the panel never becomes something you dismiss twice.
  document.addEventListener('click', () => {
    if (!$('usage-pop').classList.contains('hidden')) closeUsagePop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('usage-pop').classList.contains('hidden')) closeUsagePop();
  });

  $('whatsnew-close').onclick = closeWhatsNew;
  $('whatsnew-ok').onclick = closeWhatsNew;
  $('whatsnew-modal').onclick = (e) => { if (e.target === $('whatsnew-modal')) closeWhatsNew(); };
  $('branch-go').onclick = createBranchFromDialog;
  $('branch-modal').onclick = (e) => { if (e.target === $('branch-modal')) closeBranchDialog(); };
  $('branch-name').onkeydown = (e) => { if (e.key === 'Enter') createBranchFromDialog(); };
  // git forbids spaces in a ref name, so typing one can only ever be a mistake on the way
  // to a separator. Refusing it afterwards makes the person go back and retype; turning it
  // into an underscore as they type is the same answer, given at the moment it is useful.
  // One handler. There were two, and the second silently replaced the first - oninput is a
  // property, not a listener list, so the space-to-underscore rule never ran at all.
  $('branch-name').oninput = (e) => {
    $('branch-hint').textContent = '';
    const el = e.target;
    if (!/\s/.test(el.value)) return;
    const at = el.selectionStart;
    el.value = el.value.replace(/\s/g, '_');
    el.setSelectionRange(at, at);
  };
  // Debounced: the check is against a list already in memory, but repainting on every
  // keystroke makes the hint flicker while a name is half-typed.
  let hintTimer = null;
  $("commit-subject").oninput = () => {
    saveDraft();
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => renderSubjectHint().catch(() => {}), 180);
  };
  // Arrows move through the offers, Enter takes one, Escape dismisses them. Enter only when a
  // row is actually picked - otherwise it would hijack the key from somebody who has finished
  // typing and simply wants to move on.
  $("commit-subject").onkeydown = (e) => {
    if (!sugg.items.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      const n = sugg.items.length;
      highlightSuggestion(((sugg.cur < 0 ? (step > 0 ? -1 : 0) : sugg.cur) + step + n) % n);
    } else if ((e.key === 'Enter' || e.key === 'Tab') && sugg.cur >= 0) {
      // Enter stays in the field; Tab accepts and then continues normal focus traversal.
      if (e.key === 'Enter') e.preventDefault();
      acceptSuggestion(sugg.cur);
    } else if (e.key === 'Escape') {
      closeSuggestions();
    }
  };
  $("commit-subject").onblur = () => setTimeout(closeSuggestions, 120);
  $("commit-msg").oninput = saveDraft;
  wireTerminal();
  $('push-mr').onchange = (e) => {
    $('push-mr-opts').classList.toggle('hidden', !e.target.checked);
    fillPushMrTargets();
    onPushTargetChange();
  };
  $('push-mr-target').onchange = onPushTargetChange;
  $('push-mr-target').oninput = onPushTargetChange;
  $('btn-rules-save').onclick = saveRules;
  // Settings modal
  $('btn-settings').onclick = openSettings;
  // Skipping setup is a real choice, not a nag to be re-shown every launch: it is remembered,
  // and Coordination simply stays off until a connector is added from Settings.
  $('setup-skip').onclick = () => {
    try { localStorage.setItem(SKIP_KEY, '1'); } catch {}
    $('setup-gate').classList.add('hidden');
    applyCoordAvailability(false);
    toast(t('setup.skipped'), 'ok');
  };
  $('set-close').onclick = closeSettings;
  $('set-cancel').onclick = closeSettings;
  $('set-save').onclick = saveSettings;
  $('set-username').oninput = paintSettingsProfile;
  const settingsNav = [...document.querySelectorAll('.settings-nav-item')];
  for (const button of settingsNav) {
    button.onclick = () => showSettingsPage(button.dataset.settingsPage);
    button.onkeydown = (e) => {
      if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft'].includes(e.key)) return;
      e.preventDefault();
      const step = (e.key === 'ArrowDown' || e.key === 'ArrowRight') ? 1 : -1;
      const at = settingsNav.indexOf(button);
      const next = settingsNav[(at + step + settingsNav.length) % settingsNav.length];
      showSettingsPage(next.dataset.settingsPage, { focus: true });
    };
  }
  $('pull-close').onclick = $('pull-cancel').onclick = () => $('pull-modal').classList.add('hidden');
  $('pull-go').onclick = runPull;
  $('sb-sync').onclick = () => setView('coord');
  $('settings-modal').onclick = (e) => { if (e.target === $('settings-modal')) closeSettings(); };
  $('push-close').onclick = closePush;
  $('push-cancel').onclick = closePush;
  $('push-go').onclick = doPush;
  // The menu must go away on anything that means "I'm doing something else now" -
  // a menu left hanging over the UI after a scroll or an alt-tab is worse than no menu.
  document.addEventListener('mousedown', (e) => {
    if (!$('ctx-menu').contains(e.target)) closeContextMenu();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeContextMenu(); });
  // The confirmation dialog. Escape and the ✕ decline, because a question you dismissed is
  // not a question you answered yes to.
  $('locked-x').onclick = closeLockedFile;
  $('locked-close').onclick = closeLockedFile;
  $('locked-diff-mode').onclick = () => lockedFilePreview.mode('diff');
  $('locked-full-mode').onclick = () => lockedFilePreview.mode('full');
  $('locked-modal').addEventListener('click', event => { if (event.target === $('locked-modal')) closeLockedFile(); });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !$('locked-modal').classList.contains('hidden') && $('confirm-modal').classList.contains('hidden')) closeLockedFile();
  });
  document.addEventListener('visibilitychange', () => lockedFilePreview.visibility());
  window.addEventListener('beforeunload', closeLockedFile, { once: true });
  $('confirm-yes').onclick = () => closeConfirm(true);
  $('confirm-no').onclick = () => closeConfirm(false);
  $('confirm-x').onclick = () => closeConfirm(false);
  document.addEventListener('keydown', (e) => {
    if (!confirmResolve) return;
    if (e.key === 'Escape') { e.preventDefault(); closeConfirm(false); }
    else if (e.key === 'Enter') { e.preventDefault(); closeConfirm(document.activeElement === $('confirm-yes')); }
  });
  document.addEventListener('scroll', closeContextMenuOnScroll, true);
  window.addEventListener('blur', closeContextMenu);
  window.addEventListener('resize', closeContextMenu);
  // ONE handler for right-click, on the document. It must read the row's identity
  // BEFORE anything re-renders: selecting a file rebuilds the list, and the previous
  // version of this code then failed its own "was the click outside?" test against a
  // detached element and closed the menu the instant it opened.
  document.addEventListener('contextmenu', (e) => {
    // Scoped to the WORKING-TREE lists by id, not to .filelist: the commit-history
    // panel reuses that class, and its rows now carry a real dataset.path - so a
    // right-click on a file inside a months-old commit was offering "Discard changes"
    // against the live working copy of that path.
    const li = e.target.closest ? e.target.closest('#list-unstaged li, #list-staged li') : null;
    if (!li) {
      // Somewhere else may have just opened its OWN menu for this right-click: the branch
      // rows and the repo tabs both do. Their handlers run first, on the element; this one
      // runs afterwards as the event bubbles, and closing here shut the menu inside the
      // same event - which looks precisely like right-click doing nothing at all.
      // preventDefault is the mark of "handled", since every such handler suppresses the
      // system menu anyway.
      if (!e.defaultPrevented) closeContextMenu();
      return;
    }
    e.preventDefault();
    const staged = li.dataset.staged === '1';
    // A folder row carries no path. Handing its undefined to the file menu is what produced
    // "pathspec 'undefined' did not match any files" - and folders had no actions at all,
    // which is the more useful half of this.
    if (li.dataset.dir) {
      openContextMenu(e.clientX, e.clientY, folderMenuItems(li.dataset.dir, staged));
      return;
    }
    const p = li.dataset.path;
    openContextMenu(e.clientX, e.clientY, fileMenuItems(p, staged, lockFor(p)));
    selectFile(p, staged); // after the menu exists, so its re-render cannot disturb it
  });

  // Coming back to the window is when a dialog that never got the caret can finally have
  // it. Both events, because Electron delivers them differently depending on how focus
  // was lost - a click, alt-tab, or a child process taking the foreground and giving it
  // back. Nothing happens unless a dialog is actually waiting.
  window.addEventListener('focus', refocusOpenDialog);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refocusOpenDialog();
  });

  wireUpdates();
  $('set-show-builds').onclick = () => { showBuilds().catch(() => {}); };
  $('set-check-update').onclick = async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = t('upd.checking');
    let st = null;
    try {
      st = await invoke('update:check');
    } catch {
      /* invoke already reported it */
    }
    btn.disabled = false;
    btn.textContent = t('ui.checkUpdates');
    // If an update exists, the dialog opens on its own via the update:available event.
    // Everything else has to say SOMETHING - a button that silently does nothing is the
    // single most confusing outcome, and it was possible here whenever the updater was
    // disabled or a check quietly declined to run.
    const hint = $('set-update-hint');
    hint.style.whiteSpace = 'pre-wrap';
    if (!st) {
      hint.textContent = t('upd.checkStartFailed');
    } else if (!st.enabled) {
      hint.textContent = t('upd.autoOff', {
        error: st.lastError ? ` (${updateErrorText(st)})` : '',
      });
    } else if (st.available) {
      hint.textContent = t('upd.availableVersion', { version: st.available.version });
    } else if (st.lastError) {
      hint.textContent = t('upd.couldNotCheck', { error: updateErrorText(st) }) + tailOf(st);
    } else if (!st.lastSuccessfulCheckAt) {
      hint.textContent = t('upd.checkIncomplete') + tailOf(st);
    } else {
      hint.textContent = t('upd.latest');
    }
  };
  $('ho-close').onclick = closeHandoff;
  $('ho-cancel').onclick = closeHandoff;
  $('ho-go').onclick = doHandoff;
  $('handoff-modal').onclick = (e) => { if (e.target === $('handoff-modal')) closeHandoff(); };
  $('handoff-modal').onkeydown = event => {
    if (event.key === 'Escape') closeHandoff();
  };
  $('receive-close').onclick = closeIncomingPreview;
  $('receive-cancel').onclick = closeIncomingPreview;
  $('receive-go').onclick = () => { receiveIncomingPreview(); };
  $('handoff-receive-modal').onclick = (e) => {
    if (e.target === $('handoff-receive-modal')) closeIncomingPreview();
  };
  $('push-branch').onchange = fillPushTargets;
  $('push-to').onchange = onPushTargetChange;
  $('push-remote').onchange = onPushTargetChange;
  $('push-remote-branch').oninput = onPushTargetChange;
  $('push-modal').onclick = (e) => { if (e.target === $('push-modal')) closePush(); };
  for (const b of document.querySelectorAll('#theme-seg button')) {
    b.onclick = () => {
      for (const x of document.querySelectorAll('#theme-seg button')) x.classList.remove('active');
      b.classList.add('active');
      applyTheme(b.dataset.theme, terminalOptions()); // live preview
    };
  }
  $('set-terminal-sounds').onchange = () => {
    applyTerminalOptions(terminalOptions());
    if ($('set-terminal-sounds').checked) playKeyClick();
  };
  $('set-terminal-animations').onchange = () => applyTerminalOptions(terminalOptions());
  for (const b of document.querySelectorAll('#textsize-seg button')) {
    b.onclick = () => {
      settingsCustomScale=b.dataset.scale==='custom';
      if(!settingsCustomScale)applyTextScale(b.dataset.scale);else paintScaleControls();
    };
  }
  $('notify-sound').onchange=()=>{ if ($('notify-sound').checked) quietChime(); };
  window.api.on('app:notificationSound',quietChime);
  $('text-scale-slider').oninput=()=>{
    settingsCustomScale=true;
    settingsTextScale=window.appearance.scale($('text-scale-slider').value);
    $('text-scale-value').textContent=settingsTextScale+'%';
    $('text-scale-slider').setAttribute('aria-valuetext',settingsTextScale+'%');
  };
  $('text-scale-slider').onchange=()=>applyTextScale($('text-scale-slider').value);
  $('text-scale-reset').onclick=()=>applyTextScale(100);
  $('change-sort').onclick=()=>{
    const menu=$('recent-menu'),open=menu.classList.contains('hidden');menu.classList.toggle('hidden',!open);
    $('change-sort').setAttribute('aria-expanded',String(open));
    if(open){
      const r=$('change-sort').getBoundingClientRect();
      menu.style.left=Math.max(8,Math.min(innerWidth-menu.offsetWidth-8,r.right-menu.offsetWidth))+'px';
      menu.style.top=Math.max(8,Math.min(innerHeight-menu.offsetHeight-8,r.bottom+6))+'px';
      (menu.querySelector('[aria-checked="true"]')||menu.querySelector('button')).focus();
    }
  };
  document.body.appendChild($('recent-menu'));
  for(const button of $('recent-menu').querySelectorAll('[data-recent-filter]'))button.onclick=()=>selectRecentFilter(button.dataset.recentFilter);
  $('recent-path').onclick=()=>selectRecentFilter('path');
  $('recent-menu').onkeydown=event=>{
    if(event.key==='Escape'){event.preventDefault();closeRecentMenu();$('change-sort').focus();}
    else if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
      event.preventDefault();const buttons=[...$('recent-menu').querySelectorAll('button')],i=buttons.indexOf(document.activeElement);
      buttons[event.key==='Home'?0:event.key==='End'?buttons.length-1:(i+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();
    }
  };
  document.addEventListener('pointerdown',event=>{if(!event.target.closest('.recent-picker,#recent-menu'))closeRecentMenu();});
  window.addEventListener('resize',closeRecentMenu);
  $('list-unstaged').addEventListener('animationend',event=>{
    if(event.animationName==='recent-lightning-flash')event.target.closest('li')?.classList.remove('recent-flash');
  });
  document.addEventListener('visibilitychange',()=>{recency.setActive(state.view==='changes'&&recentWindowVisible&&!document.hidden);syncRecentVisibility();});
  for (const b of document.querySelectorAll('#channel-seg button')) {
    b.onclick = () => {
      for (const x of document.querySelectorAll('#channel-seg button')) x.classList.remove('active');
      b.classList.add('active');
    };
  }
  $('language-current').onclick=()=>{
    if(!$('language-menu').classList.contains('hidden')){closeLanguageMenu();return;}
    $('language-search').value='';languageIndex=0;$('language-menu').classList.remove('hidden');
    $('language-current').setAttribute('aria-expanded','true');paintLanguageOptions();$('language-search').focus();
  };
  $('language-search').oninput=()=>{languageIndex=0;paintLanguageOptions();};
  $('language-search').onkeydown=event=>{
    if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeLanguageMenu();$('language-current').focus();return;}
    if(event.key==='Enter'){event.preventDefault();if(languageMatches[languageIndex])chooseLanguage(languageMatches[languageIndex].code);return;}
    if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
    event.preventDefault();
    languageIndex=event.key==='Home'?0:event.key==='End'?languageMatches.length-1:Math.max(0,Math.min(languageMatches.length-1,languageIndex+(event.key==='ArrowDown'?1:-1)));
    paintLanguageOptions();$(`language-option-${languageIndex}`)?.scrollIntoView({block:'nearest'});
  };
  document.addEventListener('pointerdown',event=>{if(!$('language-picker').contains(event.target))closeLanguageMenu();});
  document.addEventListener('keydown',event=>{
    if(!(event.ctrlKey||event.metaKey)||event.altKey)return;
    if(event.code==='Digit0'||event.code==='Numpad0') {
      event.preventDefault();applyTextScale(100);
      if($('settings-modal').classList.contains('hidden')){appCfg.textScale=100;invoke('app:setSettings',{textScale:100}).catch(()=>{});}
    } else if(event.key===','){event.preventDefault();showSettingsPage('appearance');openSettings();}
  });
  window.addEventListener('unload',()=>{removeRecentWindowVisibility();recency.dispose();recentVisibility.dispose();},{once:true});
  // The single "Enable" button is gone: each agent connects from its own row, drawn by
  // renderSetupAgents() when the gate is shown.
  $('btn-stage').onclick = async () => {
    const files = allChangeFiles(false);
    if (files.length) {
      await withBusy(() => runStageFiles(files));
    }
  };
  $('btn-unstage').onclick = async () => {
    const files = allChangeFiles(true);
    if (files.length) {
      await withBusy(() => runUnstageFiles(files));
    }
  };
  // The server refused to take our claims. Loud, because the failure mode is silence: locks
  // stop reaching anybody and the screen still looks like a working coordination tool.
  const removeOperationState = window.api.on('git:operationState', handleOperationState);
  window.addEventListener('beforeunload', () => removeOperationState?.(), {once:true});
  const removeStageProgress = window.api.on('git:stageProgress', ({repo, progressId, phase, completed, total} = {}) => {
    if (operationPageClosed || !['prepare', 'pack', 'index'].includes(phase) ||
        !Number.isSafeInteger(completed) || !Number.isSafeInteger(total) ||
        completed < 0 || completed > total || total > 100000) return;
    const operation = Number.isSafeInteger(progressId) ? activeOperations.get(progressId) :
      [...activeOperations.values()].find(x => x.channel === 'git:stage' && x.repo === repo);
    if (!operation || operation.channel !== 'git:stage' || operation.repo !== repo) return;
    // Delayed counters/phases cannot rewind the same operation or its visible caption.
    const order = {prepare: 0, pack: 1, index: 2};
    if (operation.bulk && (order[phase] < order[operation.bulk.phase] ||
        (phase === 'prepare' && operation.bulk.phase === phase && total === operation.bulk.total && completed < operation.bulk.completed))) return;
    operation.bulk = {phase, completed, total};
    paintOperationTime();
  });
  window.addEventListener('beforeunload', () => removeStageProgress?.(), {once: true});
  const coordinationNoticeVersions = new Map();
  window.api.on('coord:pushRefused', async ({ repo, recovered, authRequired, protectedBranch, syncUnverified, syncPublishFailed, localReadTimeout, detail } = {}) => {
    if (appCfg.offlineMode === true) return;
    const version = {};
    coordinationNoticeVersions.delete(repo); coordinationNoticeVersions.set(repo, version);
    while (coordinationNoticeVersions.size > 48) coordinationNoticeVersions.delete(coordinationNoticeVersions.keys().next().value);
    const previous = typeof repo === 'string' ? [...$('toast-stack').children].filter(box => box._coordinationRepo === repo) : [];
    previous.forEach(dismissToast);
    coordSyncState.set(repo, { ...coordSyncState.get(repo), trouble: !recovered });
    while (coordSyncState.size > 48) coordSyncState.delete(coordSyncState.keys().next().value);
    if (repo === state.repo) paintCoordStatus();
    if (recovered) {
      if (previous.length && repo === state.repo) toast(t('coord.publishRecovered'), 'ok');
      return;
    }
    if (authRequired) {
      if (repo !== state.repo) return;
      const offered = await repositoryAuthentication.notice({ repo, authRequired: true });
      if (repo !== state.repo || appCfg.offlineMode === true || coordinationNoticeVersions.get(repo) !== version) return;
      const message = t(offered ? 'auth.required' : 'coord.authRequired');
      const box = toast(message, 'err', { label: t('auth.signIn'), run: () => repositoryAuthentication.open(repo) }, {scope:repo});
      if (box) box._coordinationRepo = repo;
      return;
    }
    const msg = localReadTimeout ? t('coord.localReadTimeout') : syncUnverified ? t('coord.syncUnverified') : syncPublishFailed ? t('coord.syncPublishFailed') : authRequired ? t('coord.authRequired') : protectedBranch ? t('coord.pushProtected') : t('coord.pushRefused');
    const warning = localReadTimeout || syncUnverified || syncPublishFailed;
    const box = toast(msg, warning ? 'warn' : 'err', {logMessage: msg + (detail ? '\n' + window.pushDiagnostics.summary(detail) : '')}, {scope:repo});
    if (box) box._coordinationRepo = repo;
  });
  // A Discard replaces its files one after another, and every replacement is a watcher
  // event: the list redrew mid-way and rows vanished one at a time, like a stalled app.
  // The Discard refreshes once when it is done.
  window.api.on('repo:changed', ({ repo, localOnly, changedPaths, synchronized, takenAway } = {}) => {
    if (synchronized) noteCoordSync(repo, { ok: true });
    if (takenAway && takenAway.length) reportTakenAway(takenAway);
    if (repo !== state.repo) return;
    aiHints.invalidate(changedPaths);
    if(localOnly){recency.invalidate(changedPaths);changeSizeMeter.invalidate(repo);}
    if (discardingRepo === repo) return;
    refreshActive({ localOnly: !!localOnly });
  });
}

// Splitters wait for the saved sizes to arrive, otherwise the first paint would use
// defaults and then jump.
const aiHints = window.createAiHints({
  toggleHintFilters,
  paint: (node,text,file,budget) => paintCode(node,text,langOf(file),budget),
  $, t, state, online: () => appCfg.offlineMode !== true && !repositoryAccessDenied() && !repositoryAuthenticationRequired(),
  editing: file => fileEditorState.open && fileEditorState.file === file && fileEditorState.dirty,
  ask: confirmDialog, notify: toast,
  repaint: () => { if (state.view === 'changes' && state.overview?.status) renderChanges(); },
  navigate: async (file, line, hash) => {
    const repo = state.repo;
    if (!repo || fileEditorState.dirty || fileEditorState.saving) return false;
    const staged = actualStageSide(file,false);
    if (state.selected?.file !== file) {
      clearPicked();
      if (fileStillListed(file)) bucket(staged).add(file);
      if (await selectFile(file,staged) === false) return false;
    }
    if (repo !== state.repo || state.selected?.file !== file || fileEditorState.dirty) return false;
    state.selected.fromHint = !fileStillListed(file);
    if (!fileEditorState.open) await openFileEditor();
    if (repo !== state.repo || fileEditorState.file !== file || fileEditorState.dirty) return false;
    const text = $('file-editor-text').value;
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text.replace(/^\uFEFF/,'')));
    if (repo !== state.repo || fileEditorState.file !== file || fileEditorState.dirty ||
        Array.from(new Uint8Array(digest),x => x.toString(16).padStart(2,'0')).join('') !== hash) return false;
    const start = editorOffsetAt(text,line,1);
    const end = text.indexOf('\n',start);
    return focusEditorMatch({file,line},text.slice(start,end < 0 ? undefined : end));
  },
  clearFilter: () => { if (changeFilter === 'hints') { changeFilter = 'all'; paintChangeFilters(); } },
});
wireTitlebar(); // Caption controls must not wait on settings, Git or network work.
appSettingsReady = loadAppSettings();
appSettingsReady.then(() => {
  wireSplitters();
  wireTooltips();
  wireStallWatch();
  wireCommitTabs();
  wireHiddenPanel();
  wireCodeTheme();
  if (appCfg.termOpen) toggleTerminal(true); // reopen the console if it was left open
}); // apply theme ASAP
wire();
enforceGate(); // locked until Claude Code coordination is enabled
// Open last time's repository on launch, so its shared state is fetched right away and a
// lock a teammate made while the app was closed shows up on its own - rather than the app
// sitting on nothing until a repo is clicked, which read as "it did not sync".
loadRepos().then(async () => {
  let cfg = appCfg;
  try { cfg = await invoke('app:getSettings'); } catch { /* keep whatever loaded */ }
  const r = pickLastRepo(cfg);
  if (r) selectRepo(r);
});
// Show which version is running, next to the app name.
invoke('app:version').then((v) => { if (v) $('brand-version').textContent = 'v' + v; }).catch(() => {});
