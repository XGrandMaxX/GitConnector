'use strict';

/**
 * GitConnector Desktop - Electron main process.
 * Owns the window, the tray, the background lock poller, and wires up IPC.
 */

const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const { RepoManager } = require('./repo-manager');
const {
  registerIpc, mutationsInFlight, reserveMutationShutdown, releaseMutationShutdown,
} = require('./ipc');
const { LockService, dispose: disposeLockWorkers } = require('./lock-service');
const gitSvc = require('./git-service');
const repoAccess = require('./repo-access');
const { createCoordinationPushTracker, coordinationFailureResult } = require('./coordination-publish-state');
const appSettings = require('./app-settings');
const updater = require('./updater');
const { watchRepo } = require('./fs-watch');
const { trackRenderer, forceRendererShutdown } = require('./renderer-lifecycle');
const { secureWindow } = require('./window-security');
const windowControls = require('./window-controls');
const {
  APP_FILE_READ_MAX_BYTES,
  readRegisteredFile,
  registeredRepo,
  resolveRegisteredTarget,
  trustedRendererEvent,
} = require('./ipc-security');

// Match the AppUserModelID written by the NSIS installer, including tray launches.
const windowsAppId = 'com.gitconnector.desktop';
if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId(windowsAppId);

// This is a lightweight local git UI - it needs no GPU acceleration or HTTP disk
// cache. Disabling them avoids the noisy Chromium "Unable to create/move cache"
// and "Gpu Cache Creation failed" errors seen on some Windows setups (0x5 = access
// denied to the cache dir), and makes startup more robust.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

// One instance only. The installer launches the app on finish, and it is easy to end up
// with a second copy from a shortcut or a leftover tray icon - two copies poll the same
// repositories and fight over the same git locks, which reads as the app being slow.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

let win = null;
let agreementWindow = null;
let desktopEnabled = false;
let tray = null;
const RENDERER_FILE = path.join(__dirname, '..', 'renderer', 'index.html');
const RENDERER_URL = pathToFileURL(RENDERER_FILE).toString();

function isTrustedIpcSender(event) {
  return trustedRendererEvent(event, () => win, RENDERER_URL);
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedIpcSender(event)) {
      return { ok: false, error: 'IPC request rejected: untrusted renderer' };
    }
    return handler(event, ...args);
  });
}

function onTrusted(channel, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (isTrustedIpcSender(event)) handler(event, ...args);
  });
}
// Launched by Windows at login carries --autostart, and then the window starts in the
// tray rather than in front of whatever the person is doing. A launch from the Start
// menu or the installer has no such arg and opens normally.
let startHidden = process.argv.includes('--autostart');

/**
 * Register (or clear) the "launch at login" entry.
 *
 * Never in development: that would put a dev electron.exe in the person's Startup, and it
 * would still be there after the checkout moved. Only a packaged install writes it, and it
 * carries --autostart so the login launch goes straight to the tray.
 */
function applyAutoStart(enabled) {
  // In development the executable is a dev electron.exe, and registering THAT would leave a
  // stale entry in the person's Startup once the checkout moved. Reported as "the setting
  // does nothing" rather than left silent, so a dev build does not look broken.
  if (!app.isPackaged) return { ok: false, reason: 'dev-build', actual: false };
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled, path: process.execPath, args: ['--autostart'] });
    // Read it back. Asking Windows for something is not the same as Windows having done it,
    // and a setting that shows a tick while nothing is registered is worse than no setting:
    // there is nothing to notice and nothing to investigate. Said out loud, it lands in the
    // app's own log next to whatever else happened at startup.
    const got = app.getLoginItemSettings({ path: process.execPath, args: ['--autostart'] });
    if (!!got.openAtLogin !== !!enabled) {
      console.log(`[autostart] asked for ${enabled ? 'on' : 'off'}, Windows reports ${got.openAtLogin ? 'on' : 'off'}`);
      // Windows can simply decline - a policy on a managed machine, a locked-down Startup, an
      // antivirus guarding that registry key. Reported back rather than swallowed: a ticked box
      // that registers nothing is worse than no box, because there is nothing to notice.
      return { ok: false, reason: 'refused', actual: !!got.openAtLogin };
    }
    return { ok: true, actual: !!got.openAtLogin };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e), actual: false };
  }
}
let repoManager = null;
let activeRepo = null;
let desktopCoordinationBridge = null;
let pollTimer = null;
let unwatch = null;
let previewPublishTimer = null;
// True while somebody is waiting on a file - us, or a teammate on us. The poll runs much
// faster during that, and only during that.
let waitingOnSomething = false;
const knownOthers = new Map(); // repo -> last lock snapshot and notification time

// Icons live in assets/ because build/ is excluded from the packaged app - an icon
// left there resolves to nothing at runtime and the tray silently shows a blank stub.
// Several candidates so it works in dev, packaged, and if assets ever move.
function loadIcon(name) {
  const candidates = [
    path.join(__dirname, '..', '..', 'assets', name),
    path.join(app.getAppPath(), 'assets', name),
    process.resourcesPath ? path.join(process.resourcesPath, 'assets', name) : null,
    path.join(__dirname, '..', '..', 'build', name), // legacy location
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const img = nativeImage.createFromPath(p);
      if (img && !img.isEmpty()) return img;
    } catch { /* try next */ }
  }
  return null;
}

const FALLBACK = nativeImage.createFromDataURL(
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAY0lEQVR4nGP8//8/AzUBEwOVwagBo' +
    'wYMPQMY0QUYGRn/E6MJlyZ87mJioBIYNWDUgBFgAKMkAxTgi0F8mnBpwqcJHzBqwKgBowaMGjBqwKgBQ88ARmoXpQBhUwPZ' +
    'W0m0/QAAAABJRU5ErkJggg=='
);
const ICON = loadIcon('icon.ico') || FALLBACK;
// The tray needs its own small, simplified art. Resizing to 16 explicitly stops
// Windows from picking the 256 px entry and scaling it down to a smudge.
const TRAY_ICON = (() => {
  const img = loadIcon('tray.ico') || loadIcon('icon.ico');
  if (!img) return FALLBACK;
  try {
    return img.resize({ width: 16, height: 16, quality: 'best' });
  } catch {
    return img;
  }
})();

// DOM caption controls share the exact renderer zoom, including the sub-25% CSS
// compensation. Native overlay glyphs do not follow web zoom. macOS keeps its frame.
const USE_CUSTOM_TITLEBAR = windowControls.usesCustomControls(process.platform);

function createWindow() {
  // Choose the pre-paint background before loading the renderer, avoiding a dark
  // flash on a light/Rose installation. Caption colours inherit the renderer theme.
  const saved = (() => { try { return appSettings.get().theme; } catch { return 'dark'; } })();
  const isLight = saved === 'light' || saved === 'pink';
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    // A login launch builds the window but does not paint it: the app runs in the tray,
    // ready, until the person opens it. Everything else - the poller, the updater, the
    // tray icon - works against a hidden window exactly as against a shown one.
    show: !startHidden,
    // The BODY colour, not the header colour: this paints the pre-load flash and the
    // gutter while a window edge is dragged, both of which are body area.
    backgroundColor: saved==='pink'?'#faedf3':saved==='terminal'?'#0b0e0d':isLight ? '#e9e9ec' : '#171a1f',
    title: 'GitConnector Desktop',
    icon: ICON,
    ...(USE_CUSTOM_TITLEBAR ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: false,
    } : {}),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform === 'win32' && app.isPackaged) {
    // Use the actual executable resource for taskbar pinning. The .ico inside
    // app.asar is available to Electron, but not directly to Windows Explorer.
    try {
      win.setAppDetails({appId:windowsAppId, appIconPath:process.execPath, appIconIndex:0,
        relaunchCommand:'"'+process.execPath+'"', relaunchDisplayName:'GitConnector Desktop'});
      win.setIcon(ICON);
    } catch { /* Keep the constructor icon if Explorer is unavailable. */ }
  }
  win.setMenuBarVisibility(false);
  const visibilityWindow=win;
  const publishVisibility=()=>{
    if(!visibilityWindow.isDestroyed()&&!visibilityWindow.webContents.isDestroyed())visibilityWindow.webContents.send('app:visibility',
      {visible:visibilityWindow.isVisible()&&!visibilityWindow.isMinimized()});
  };
  for(const event of ['show','hide','minimize','restore'])visibilityWindow.on(event,publishVisibility);
  visibilityWindow.webContents.on('did-finish-load',publishVisibility);
  const publishWindowState = () => {
    if (!visibilityWindow.isDestroyed() && !visibilityWindow.webContents.isDestroyed()) {
      visibilityWindow.webContents.send('app:windowState', windowControls.state(visibilityWindow));
    }
  };
  for (const event of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore']) {
    visibilityWindow.on(event, publishWindowState);
  }
  visibilityWindow.webContents.on('did-finish-load', publishWindowState);
  win.webContents.setZoomFactor(Math.max(25,appSettings.get().textScale)/100);
  trackRenderer(win.webContents);
  secureWindow(win.webContents, RENDERER_URL);
  // The app has no embedded browser. Links are opened through the validated http(s)-only
  // IPC handler below; popups, webviews and renderer navigation have no legitimate use.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());
  win.webContents.on('will-navigate', (event, url) => {
    if (String(url) !== RENDERER_URL) event.preventDefault();
  });
  win.loadFile(RENDERER_FILE);
  win.webContents.on('will-prevent-unload', (event) => {
    const ru = (() => {
      try { return appSettings.get().language === 'ru'; } catch { return false; }
    })();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: ru ? 'Несохранённые правки' : 'Unsaved edits',
      message: ru
        ? 'Во встроенном редакторе остались несохранённые правки.'
        : 'The built-in editor still has unsaved changes.',
      detail: ru
        ? 'Закрыть окно и потерять их?'
        : 'Close the window and discard them?',
      buttons: ru ? ['Остаться', 'Закрыть без сохранения'] : ['Stay', 'Close without saving'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    // For this Electron event preventDefault means “ignore beforeunload and continue”.
    if (choice === 1) event.preventDefault();
    else {
      // An updater may already own the atomic mutation reservation while it waits for this
      // exact unload decision. Keeping the editor open must also return that reservation;
      // otherwise every later Stage/Commit is rejected until the whole process restarts.
      try { updater.cancelInstallReservation('unsaved editor changes were kept'); } catch { /* no install pending */ }
      safeQuit.cancel();
    }
  });
  win.on('closed', () => {
    win = null;
  });
  // Point the updater at the CURRENT window. Closing to the tray destroys the old one,
  // and the captured reference then sent update events to a dead webContents - so an
  // update found after a close/reopen showed no dialog at all.
  updater.setWindow(win);
  // A silent check can find (and download) an update while the window is closed to the
  // tray, where every event is dropped for want of a webContents. Replay the state into
  // the new window, or the dialog stays invisible until the next check hours later.
  win.webContents.once('did-finish-load', () => {
    try { updater.replay(); } catch { /* ignore */ }
    // Offer an update as soon as the app is usable, rather than a minute later.
    try { updater.checkOnStartup(); } catch { /* ignore */ }
  });
}

function createTray() {
  try {
    tray = new Tray(TRAY_ICON);
  } catch {
    return; // some environments have no tray
  }
  const menu = Menu.buildFromTemplate([
    { label: 'Open GitConnector', click: () => showWindow() },
    { label: 'Sync active repo', click: () => activeRepo && LockService.sync(activeRepo, 20000) },
    { type: 'separator' },
    { label: 'Check for updates', click: () => { showWindow(); updater.check({ silent: false }); } },
    { label: 'About', click: () => showAbout() },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setToolTip('GitConnector Desktop');
  tray.setContextMenu(menu);
  tray.on('click', () => showWindow());
}

function showWindow() {
  if (!desktopEnabled) {
    if (agreementWindow && !agreementWindow.isDestroyed()) {
      agreementWindow.restore();
      agreementWindow.show();
      agreementWindow.focus();
    }
    return;
  }
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const desktopAlerts = require('./desktop-alerts').createDesktopAlerts({
  getWindow: () => win, settings:appSettings.get, showWindow, icon:ICON,
});
const {notify} = desktopAlerts;

const branchAlerts = require('./branch-notifications').createWatcher({
  settings: appSettings.get,
  saved: () => (repoManager?.repos || []).map(r => r.path),
  ready: repo => !shuttingDown && !require('./engine').coordinationMode.isOffline() &&
    !['denied','auth-required'].includes(repoAccess.get(repo).state) && netReady(repo),
  git: gitSvc.runGit,
  changed(repo,remote,updates) {
    const ru = appSettings.get().language === 'ru';
    const name = repoManager.repos.find(r => r.path === repo)?.name || path.basename(repo);
    const names = updates.slice(0,3).map(x=>remote+'/'+x.branch).join(', ');
    const more = updates.length > 3 ? ' +' + (updates.length-3) : '';
    const tip = updates.length === 1 ? ' · ' + updates[0].tip.slice(0,8) : '';
    notify(name + (ru ? ' · Новые коммиты на сервере' : ' · New commits on remote'),
      (ru ? (updates.length === 1 ? 'Ветка ' : 'Ветки ') : '') + names + more + tip);
  },
});

/**
 * The app had no way to report its own version, which makes every support
 * conversation guesswork. "Last checked" is here too: a silently dead update feed
 * (revoked token, frozen manifest) is otherwise invisible for months.
 */
function showAbout() {
  const u = updater.publicState();
  const last = u.lastSuccessfulCheckAt ? new Date(u.lastSuccessfulCheckAt).toLocaleString() : 'never';
  dialog.showMessageBox(win, {
    type: 'info',
    title: 'About GitConnector Desktop',
    message: `GitConnector Desktop ${app.getVersion()}`,
    detail:
      `Electron ${process.versions.electron} · Node ${process.versions.node}\n` +
      `Updates: ${u.enabled ? 'enabled' : 'disabled'}\n` +
      `Last successful check: ${last}` +
      (u.transfer ? `\nLast download: ${u.transfer}` : '') +
      (u.lastError ? `\nLast error: ${u.lastError}` : ''),
    buttons: ['OK'],
  });
}

// Queue notifications, deduped per repo. The rule: notify when something becomes
// ACTIONABLE BY YOU (a file is now yours), not every time the world moves.
const notifiedGrants = new Map(); // repo -> Set<path>
const knownWaiters = new Map(); // repo -> Map<path, count>
function notifyQueue(repo, granted, summary) {
  if (!summary || !summary.initialized || !appSettings.get().notifications || !appSettings.get().notificationOptions.queue) return;
  const ru = appSettings.get().language === 'ru';
  const seen = notifiedGrants.get(repo) || new Set();
  const fresh = granted.filter(p => !seen.has(p));
  notifiedGrants.set(repo,new Set([...(summary.grantedToMe || []), ...granted]));
  const fileList = paths => path.basename(paths[0]) + (paths.length > 1 ? ' +' + (paths.length-1) : '');
  if (fresh.length) notify(ru ? 'Ваша очередь' : 'Your turn', fileList(fresh) +
    (ru ? ' · Если у вас нет последних правок, выполните Pull.' : ' · Pull if their changes are missing.'));
  const prev = knownWaiters.get(repo);
  const now = new Map(Object.entries(summary.waitersByPath || {}).map(([p, w]) => [p, w.length]));
  if (prev) {
    const joined = [...now.keys()].filter(p => now.get(p) > (prev.get(p) || 0));
    if (joined.length) {
      const first = summary.waitersByPath[joined[0]].at(-1);
      const who = first?.displayName || String(first?.owner || '').split(/[@#]/)[0];
      notify(ru ? 'Коллеги ждут файлы' : 'Waiting for your files', [who,fileList(joined)].filter(Boolean).join(' · '));
    }
  }
  knownWaiters.set(repo, now);
}

/** The foreground UI already reports changes in ownership. */
function notifyTakenAway(rows) {
  if (!rows.length || !appSettings.get().notificationOptions.removed || win && !win.isDestroyed() && win.isFocused()) return;
  const ru = appSettings.get().language === 'ru', { byName, by, path: file } = rows[0];
  const who = byName || String(by || '').split(/[@#]/)[0], name = file.split('/').pop() + (rows.length > 1 ? ` +${rows.length - 1}` : '');
  notify(ru ? 'Замок снят' : 'Lock removed', ru ? `${name}: теперь этим файлом распоряжается ${who}. Ваши правки на месте.`
    : `${name}: ${who} released it from you. Your edits are still here.`);
}

/**
 * Background poll of the active repo: fetch + reconcile + gc, then push a fresh
 * overview to the renderer and raise a notification when a NEW file gets locked by
 * someone else. Never blocks the UI; all work is in the main process.
 */
/**
 * Back off from an unreachable remote.
 *
 * Without this, a repo whose remote is down (or behind a VPN that just dropped) pays
 * the full network timeout on EVERY poll, forever. Local coordination keeps working
 * throughout - only the trip to the server is postponed - and one success resets it.
 */
const netHealth = new Map(); // repo -> { fails, nextAt }
const coordinationRecovery = require('./coordination-recovery').createRecovery({
  currentRepo: () => activeRepo,
  isOffline: () => require('./engine').coordinationMode.isOffline(),
  retry: () => { pollActiveRepo(); },
});
function netReady(repo) {
  // Do not start another short-lived helper against the same saved OAuth session
  // while its longer, quiet renewal is still in progress.
  if (authenticationNotices.pending(repo)) return false;
  const h = netHealth.get(repo);
  return !h || performance.now() >= h.nextAt;
}
function noteNetResult(repo, r) {
  if (!r || !r.hasRemote) return; // no remote configured: nothing to back off from
  // A skipped push never touched the network, so it proves nothing about reachability.
  const reached = r.fetched || (r.pushed && r.pushed.ok && !r.pushed.skipped);
  if (reached) {
    netHealth.delete(repo);
    if (r.syncIssue === 'publish-failed' && (r.pushed?.reason === 'timeout' || r.pushed?.contended)) coordinationRecovery.schedule(repo);
    return;
  }
  const h = netHealth.get(repo) || { fails: 0, nextAt: 0 };
  h.fails++;
  // Recover transient outages promptly; persistent failures still back off to 30s.
  const retryable = r.access?.state !== 'denied' && !['rejected', 'exhausted-retries', 'access-denied'].includes(r.pushed?.reason);
  const delay = retryable ? Math.min(30000, 1000 * 2 ** Math.min(h.fails - 1, 5)) :
    Math.min(120000, 8000 * 2 ** Math.min(h.fails - 1, 4));
  h.nextAt = performance.now() + delay;
  netHealth.set(repo, h);
  if (retryable) {
    coordinationRecovery.schedule(repo, delay);
  }
}

/**
 * The server refusing our claims, said out loud.
 *
 * A coordination tool that has quietly stopped coordinating is worse than one that is
 * plainly off: everybody keeps trusting an empty screen. This is not hypothetical - after a
 * repository moved, the new project had the coordination branch protected, GitLab denies a
 * force push to a protected branch, and the old registry used rewritten orphan commits.
 * Modern append-v1 supports protected branches. Historical failures must still be visible:
 * every publish once failed, in silence, for two days. Locks stopped
 * reaching anyone, a teammate who was working all along read as "active 3 days ago", and the
 * only clue was that nothing ever changed.
 *
 * Said once per repository per run, not once per poll: a warning repeated every eight
 * seconds is one people learn to click away.
 */
const pushRefused = createCoordinationPushTracker();
const authenticationNotices = require('./git-auth').createRecoveryNotices({
  recover: repo => require('./ipc').recoverAuthentication(repo),
  show: reportPushRefused,
  retry: repo => coordinationRecovery.schedule(repo),
  isOffline: () => require('./engine').coordinationMode.isOffline(),
});
function notePushRefused(repo, r) {
  authenticationNotices(repo, r);
}
function reportPushRefused(repo, r) {
  const notice = pushRefused.note(repo, r);
  if (!notice) return;
  if (win && !win.isDestroyed()) {
    win.webContents.send('coord:pushRefused', notice);
  }
}

function noteCoordinationError(repo, error) {
  const result = coordinationFailureResult(error);
  if (!result) return;
  // A slow local disk/process is not evidence of a network failure. In particular it
  // must not postpone the next server sync for up to two minutes via netHealth backoff.
  if (result.syncIssue !== 'local-read-timeout') noteNetResult(repo, result);
  else coordinationRecovery.schedule(repo);
  notePushRefused(repo, result);
}

let polling = false;
let pollAgain = false;
const automaticCoordination = require('./automatic-coordination').createAutomaticCoordination({
  status: async repo => ({ ...await gitSvc.status(repo), unpublished: await LockService.unpublishedPaths(repo) }),
  lockMap: repo => LockService.lockMap(repo),
  claim: (repo, paths) => LockService.autoClaimChanges(repo, paths),
  isOffline: () => require('./engine').coordinationMode.isOffline(),
  available: repo => repoAccess.get(repo).state !== 'denied' && netReady(repo),
  ensure: async repo => {
    if (!await LockService.isInitialized(repo)) await LockService.init(repo, { owner: 'participant#' + require('crypto').randomBytes(16).toString('hex') });
    if (require('./engine').coordinationMode.isOffline()) return;
    const profile = appSettings.get();
    await LockService.setProfile(repo, { displayName: profile.username, installId: profile.installId });
  },
  onResult: (repo, result) => {
    if (result?.ok === false) { noteNetResult(repo, { hasRemote: true, synchronized: false }); notePushRefused(repo, result); }
    if (win && !win.isDestroyed() && ((result?.claimed || []).length || (result?.regioned || []).length)) win.webContents.send('repo:changed', { repo, localOnly: true });
    if (result?.ok) requestWorkingPreview(repo);
  },
  onError: (repo, error) => noteCoordinationError(repo, error),
});

// A tab is a view, not permission to stop protecting another open project.
// One background job services saved tabs fairly; filesystem saves request claims,
// while idle heartbeats avoid repeatedly scanning every work tree.
const backgroundAcquisitions = new Map();
let announceAccountIdentity = () => {};
const backgroundCoordination = require('./background-coordination').createBackgroundCoordination({
  // Saved projects that are not on screen. Each pass is a fetch plus a registry check, and
  // each scan a full `git status` of a tree that, for Unity, holds tens of thousands of
  // files; six of those every half minute kept a slow disk saturated while the app idled.
  // A save in such a project still triggers its scan through the watcher.
  intervalMs: 5 * 60 * 1000, scanIntervalMs: 15 * 60 * 1000, retryMs: 30 * 1000,
  // Launch and the restart after an update: first scans wait and then go one by one.
  startupDelayMs: 20 * 1000, startupStaggerMs: 10 * 1000,
  watch: watchRepo,
  isOffline: () => require('./engine').coordinationMode.isOffline(),
  canRun: () => !polling,
  onChange: (repo, paths) => require('./file-recency').invalidate(repo, paths),
  onError: (repo, error) => noteCoordinationError(repo, error),
  run: async (repo, { scan, revision, isCurrent }) => {
    const current = () => isCurrent() && repoManager?.repos.some(entry => entry.path === repo);
    if (!current() || !netReady(repo)) return false;
    let acquisitionComplete = true;
    let acquisitionRejected = false;
    let scannedRevision = revision;
    const ensure = async () => {
      if (!current()) return;
      if (!await LockService.isInitialized(repo)) {
        if (!current()) return;
        await LockService.init(repo, { owner: 'participant#' + require('crypto').randomBytes(16).toString('hex') });
      }
      if (!current()) return;
      const profile = appSettings.get();
      await LockService.setProfile(repo, { displayName: profile.username, installId: profile.installId });
    };
    if (scan) {
      let continuation = backgroundAcquisitions.get(repo);
      if (!continuation) {
        continuation = { revision }; backgroundAcquisitions.set(repo, continuation);
        while (backgroundAcquisitions.size > 48) backgroundAcquisitions.delete(backgroundAcquisitions.keys().next().value);
      }
      scannedRevision = continuation.revision;
      acquisitionComplete = await require('./automatic-coordination').coordinateChanges(repo, {
        continuation, maxBatches: 1,
        current,
        ensure,
        status: async target => ({ ...await gitSvc.status(target), unpublished: await LockService.unpublishedPaths(target) }),
        lockMap: target => LockService.lockMap(target),
        claim: (target, paths) => LockService.autoClaimChanges(target, paths),
        onResult: (target, result) => {
          if (result?.ok !== true) {
            acquisitionRejected = true;
            noteNetResult(target, { hasRemote: true, synchronized: false }); notePushRefused(target, result);
          }
        },
      });
      if (acquisitionComplete || acquisitionRejected) backgroundAcquisitions.delete(repo);
    } else await ensure();
    if (!current() || !netReady(repo)) return false;
    const result = await LockService.sync(repo, 15000);
    if (!current()) return false;
    noteNetResult(repo, result);
    notePushRefused(repo, result);
    Promise.resolve().then(() => announceAccountIdentity(repo)).catch(() => {});
    if (win && !win.isDestroyed()) win.webContents.send('repo:changed', { repo });
    return acquisitionComplete && result?.synchronized === true ? { scannedRevision } : false;
  },
});

let watchedProjects;
function reconcileBackgroundProjects() {
  const repos = (repoManager?.listSaved() || []).map(entry => entry.path);
  const signature = JSON.stringify(repos);
  if (signature !== watchedProjects) {
    watchedProjects = signature;
    branchAlerts.refresh();
  }
  for (const repo of backgroundAcquisitions.keys()) if (repo === activeRepo || !repos.includes(repo)) backgroundAcquisitions.delete(repo);
  backgroundCoordination.setRepos(repos);
  backgroundCoordination.setActive(activeRepo);
}

function publishWorkingPreview(repo, summary) {
  if (!summary?.owner || require('./engine').coordinationMode.isOffline()) return;
  const wip = require('./live-preview');
  const job = summary.publishWorkingCopy === true
    ? wip.publish(repo, summary.owner, summary.mine || [], summary.remote || 'origin', summary.integrationBranch || '').then(result => {
      // Retire the older preview format after successful migration, including its
      // persisted owner namespaces. It must not leave a stale readable copy behind.
      if (result?.ok && !require('./engine').coordinationMode.isOffline()) return require('./wip').withdraw(repo, summary.owner, summary.remote || 'origin');
    })
    : Promise.all([wip.withdraw(repo, summary.owner, summary.remote || 'origin'),
      require('./wip').withdraw(repo, summary.owner, summary.remote || 'origin')]);
  job.catch(() => {});
}

function requestWorkingPreview(repo) {
  if (repo !== activeRepo || require('./engine').coordinationMode.isOffline()) return;
  if (previewPublishTimer) clearTimeout(previewPublishTimer);
  // Editor saves publish even while the app is in the background. Coalesce save
  // bursts; live-preview serializes network work and retains only the latest request.
  previewPublishTimer = setTimeout(async () => {
    previewPublishTimer = null;
    if (repo !== activeRepo || require('./engine').coordinationMode.isOffline()) return;
    const summary = await LockService.summary(repo).catch(() => null);
    if (repo === activeRepo) publishWorkingPreview(repo, summary);
  }, 350);
  previewPublishTimer.unref?.();
}
// Watch the working tree of whichever repo is on screen, so a save in Rider or Unity
// reaches Local Changes when it happens rather than at the next tick of the poll. The
// poll is paced for SHARED state, which has to come over the network; the file list is
// on this disk, and had no reason to wait for it.
function watchActiveRepo() {
  coordinationRecovery.reset();
  if (previewPublishTimer) clearTimeout(previewPublishTimer);
  previewPublishTimer = null;
  if (unwatch) { unwatch(); unwatch = null; }
  automaticCoordination.setRepo(activeRepo);
  reconcileBackgroundProjects();
  if (!activeRepo) return;
  unwatch = watchRepo(activeRepo, (repo,paths) => {
    automaticCoordination.request(repo);
    requestWorkingPreview(repo);
    // Same message the poll sends: the renderer re-reads local state (status, locks) on
    // the read worker and repaints. Mark it local so a save does not also walk history,
    // refs and commit counts; the network poll still sends a full refresh separately.
    if (repo === activeRepo && win && !win.isDestroyed()) {
      require('./file-recency').invalidate(repo,paths);
      win.webContents.send('repo:changed', { repo, localOnly: true, changedPaths:paths });
    }
  });
}

async function pollActiveRepo() {
  if (!activeRepo || require('./engine').coordinationMode.isOffline()) return;
  // A poll asked for while one is running is remembered, not dropped. Opening the
  // Coordination tab asks for one, and landing on an in-flight poll meant the tab showed
  // whatever the previous round had found - occasionally minutes old, with nothing to say
  // it was stale.
  if (polling) { pollAgain = true; return; }
  const repo = activeRepo;
  polling = true;
  try {
    let granted = [];
    let synchronized = false, takenAway = [];
    const initialized = require('./engine').coordinationMode.isOffline()
      ? !!await LockService.getConfig(repo) : await LockService.isInitialized(repo);
    if (initialized) {
      const profile = appSettings.get();
      await LockService.setProfile(repo, { displayName: profile.username, installId: profile.installId });
    }
    if (require('./engine').coordinationMode.isOffline()) return;
    if (initialized && netReady(repo)) {
      // fetch+gc+push on the NET worker (reads use a separate one, so this can never
      // delay the UI). gc is also where the queue promotes us, so `granted` is
      // "files that just became yours".
      const r = await LockService.sync(repo, 15000, { idle: !waitingOnSomething });
      synchronized = r?.synchronized === true;
      granted = (r && r.granted) || [];
      takenAway = (r && r.takenAway) || [];
      notifyTakenAway(takenAway);
      noteNetResult(repo, r);
      notePushRefused(repo, r);
    } else if (!initialized && netReady(repo) && repoAccess.shouldProbe(repo)) {
      // Without coordination there is no registry fetch to reveal revoked credentials.
      // Probe once on the existing poll cadence so cached remote-tracking branches cannot
      // impersonate live access forever. Bounded and async: it never blocks local status.
      const remotes = await gitSvc.remotes(repo).catch(() => []);
      if (require('./engine').coordinationMode.isOffline()) return;
      const remote = remotes.includes('origin') ? 'origin' : remotes[0];
      if (remote) {
        const probe = await gitSvc.probeRemoteAccess(repo, remote, 4000);
        repoAccess.noteGit(repo, probe);
        noteNetResult(repo, { hasRemote: true, fetched: !!(probe && probe.ok), pushed: null });
      }
    }
    if (require('./engine').coordinationMode.isOffline()) return;
    const summary = await LockService.summary(repo);
    automaticCoordination.request(repo);
    if (require('./engine').coordinationMode.isOffline()) return;
    // Sharing working-copy bytes is independent from sharing claims and requires an explicit
    // project opt-in.  While off, reconcile/withdraw only refs this installation owns; this
    // also cleans up a former opt-in after a restart without uploading any content.
    publishWorkingPreview(repo, summary);
    // Is anyone waiting on anything right now - us on a file, or a teammate on us? That is
    // the window where poll latency is felt, and the only one.
    waitingOnSomething =
      (summary.queue || []).length > 0 ||
      Object.keys(summary.waitersByPath || {}).length > 0 ||
      (summary.grantedToMe || []).length > 0;
    notifyQueue(repo, granted, summary);
    // One quiet digest for a burst, never replay the existing locks on first sync.
    const cfg = appSettings.get();
    if (summary.initialized && synchronized && cfg.notifications && cfg.notificationOptions.locks) {
      const prev = knownOthers.get(repo);
      const now = new Set();
      const added = [];
      for (const row of summary.others) {
        const key = JSON.stringify([row.owner,row.path]);
        now.add(key);
        if (prev && !prev.keys.has(key)) added.push(row);
      }
      let last = prev?.last || 0;
      if (added.length && Date.now()-last >= 60000) {
        last = Date.now();
        const first = added[0], ru = cfg.language === 'ru';
        const who = first.displayName || String(first.owner || '').split(/[@#]/)[0];
        notify(path.basename(repo) + (ru ? ' · Заняты файлы' : ' · Files locked'),
          [who,path.basename(first.path)].filter(Boolean).join(' · ') + (added.length>1 ? ' +' + (added.length-1) : ''));
      }
      knownOthers.set(repo,{keys:now,last});
    }
    if (win && !win.isDestroyed()) win.webContents.send('repo:changed', { repo, synchronized, takenAway });
    // Network success alone cannot clear a repeating local-read timeout. Reset only
    // after the complete pass, including summary/lock reads, has actually succeeded.
    if (synchronized) coordinationRecovery.success(repo);
  } catch (error) {
    if (!require('./engine').coordinationMode.isOffline()) {
      noteCoordinationError(repo, error);
    }
  } finally {
    polling = false;
  }
  // Serve whoever asked while this one was busy. Once, not once per request: the flag is
  // cleared before the run, so a burst of requests collapses into a single extra pass.
  if (pollAgain) {
    pollAgain = false;
    pollActiveRepo();
  }
}

if (primaryInstance) app.whenReady().then(() => {
  try {
    const { agreement, openAgreement } = require('./terms');
    const profile = app.getPath('userData');
    const terms = agreement(app.isPackaged, profile);
    if (terms.accepted) return startDesktop();
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(path.join(profile, 'app-settings.json'), 'utf8')) || {}; }
    catch { /* Use the system locale on first launch. */ }
    agreementWindow = openAgreement({
      terms, icon: ICON, theme: prefs.theme,
      language: prefs.language || app.getLocale(),
      proceed(accepted) {
        if (!accepted || !agreementWindow || agreementWindow.isDestroyed()) return app.quit();
        startHidden = false;
        startDesktop();
        if (!agreementWindow.isDestroyed()) agreementWindow.destroy();
        agreementWindow = null;
      }
    });
  } catch {
    dialog.showErrorBox('GitConnector', 'Could not open the license agreement. Please reinstall GitConnector.');
    app.quit();
  }
});

function startDesktop() {
  try {
    require('./git-runtime').activateBundledGit({ packaged: app.isPackaged });
    require('./git-lfs-runtime').activateBundledLfs({ packaged: app.isPackaged });
  } catch (error) {
    dialog.showErrorBox('GitConnector', String(error.message));
    app.quit();
    return;
  }
  desktopEnabled = true;
  appSettings.init(app.getPath('userData'));
  // The atomically saved shared preference is authoritative even if the app-only
  // settings file could not be saved last time. A fresh installation defaults online.
  appSettings.set({ offlineMode: require('./engine').coordinationMode.isOffline() });
  require('./avatars').init(app.getPath('userData'));
  require('./git-service').keepConflictChecks(app.getPath('userData'));
  // Keep the OS "launch at login" entry in step with the setting on every start, so the
  // default-on takes effect on the first packaged run and a later change is honoured.
  applyAutoStart(appSettings.get().autoStart !== false);
  repoManager = new RepoManager(app.getPath('userData'));
  const membership = require('./gitlab-members');
  const accountModule = require('./account-auth');
  const accountVault = membership.createVault(app.getPath('userData'), require('electron').safeStorage);
  const accountOffline = () => require('./engine').coordinationMode.isOffline();
  const accountTokens = accountModule.createTokens({ vault: accountVault, offline: accountOffline });
  const accountConfig = repo => require('./engine').config.loadLocalConfig(repo);
  const gitlabIdentities = require('./gitlab-identity').createDirectory({ config: accountConfig, offline: accountOffline });
  const gitlabMembers = membership.createManager({
    identities: gitlabIdentities,
    vault: accountVault,
    remote: membership.createRemoteResolver({ getConfig: accountConfig, runGit: gitSvc.runGit }),
    snapshot: (...args) => LockService.participantSnapshot(...args),
    retire: (...args) => LockService.retireParticipant(...args),
    offline: () => require('./engine').coordinationMode.isOffline(),
    credential: require('./gitlab-credential').createReader(gitSvc.runGit),
    oauthToken: () => accountTokens.token('gitlab'),
  });
  const accountAuth = accountModule.createManager({ members: gitlabMembers, vault: accountVault, tokens: accountTokens,
    remote: accountModule.createRemote({ getConfig: accountConfig, runGit: gitSvc.runGit }),
    offline: accountOffline, openExternal: url => shell.openExternal(url) });
  const identityPasses = new Map();
  announceAccountIdentity = repo => {
    if (accountOffline()) return;
    const stored = accountVault.get();
    if (!stored.token && !stored.oauth && stored.credentialSource !== true) return;
    const key = accountAuth.revision() + ':' + (accountConfig(repo)?.owner || '');
    const old = identityPasses.get(repo);
    if (old?.key === key && (old.running || Date.now() < old.nextAt)) return;
    if ([...identityPasses.values()].filter(value => value.running).length >= 2) return;
    const entry = { key, running: true, nextAt: Date.now() + 60000 };
    identityPasses.set(repo, entry);
    while (identityPasses.size > 48) identityPasses.delete(identityPasses.keys().next().value);
    // Existing confirmed accounts register after an update even when no profile
    // or coordination view is opened. Never hold the Sync result for API writes.
    Promise.resolve().then(() => accountAuth.withAccount(repo, c => c.provider === 'gitlab'
      ? gitlabIdentities.announce(repo, c) : false)).then(ok => {
      entry.nextAt = Date.now() + (ok ? 86400000 : 60000);
    }).catch(() => {}).finally(() => { entry.running = false; });
  };
  require('./lock-service').configureAuthentication(require('./coordination-authentication').createProvider({
    remote: membership.createRemoteResolver({ getConfig: accountConfig, runGit: gitSvc.runGit }),
    oauthSession: () => { const value = accountVault.get(); return !!value.oauth && value.credentialSource !== true; },
    token: () => accountTokens.token('gitlab'),
    withAccount: (repo, work) => accountAuth.withAccount(repo, work),
    isOffline: accountOffline,
  }));
  desktopCoordinationBridge = require(path.join(require('./engine').base, 'desktop-coordination')).createBridge({
    registered: repo => !!registeredRepo(repoManager, repo),
    offline: accountOffline,
    verify: (repo, timeout) => require('./operation-deadline').run('coord:verifyRegistry',
      () => LockService.verifyRegistry(repo, timeout), timeout),
    publish: (repo, timeout) => require('./operation-deadline').run('coord:publishRegistry', async () => {
      const result = await LockService.pushNow(repo);
      if (result?.pushed?.ok !== true || accountOffline()) return { ok: false };
      const proof = await LockService.verifyRegistry(repo, Math.min(6000, timeout));
      return { ...proof, published: proof.ok === true };
    }, timeout),
  });
  desktopCoordinationBridge.start().catch(() => {
    desktopCoordinationBridge?.close().catch(() => {});
    desktopCoordinationBridge = null;
  });
  const profiles = require('./profile-manager').createManager({ members: accountAuth, settings: appSettings,
    nativeImage: require('electron').nativeImage, config: LockService.getConfig,
    offline: () => require('./engine').coordinationMode.isOffline() });
  // Updating the installed agent engine must not block first-window creation.
  // Agent IPC waits for this worker, and the updater counts it as pending work.
  const engineReady = require('./startup-engine').prepare();
  engineReady.catch(() => console.warn('[agents] engine preparation failed'));
  registerIpc(ipcMain, { repoManager, engineReady, isTrustedSender: isTrustedIpcSender, gitlabMembers, profiles, accountAuth,
    pickCloneParent: async name => {
      const ru = appSettings.get().language === 'ru';
      const res = await dialog.showOpenDialog(win, {
        title: ru ? `Куда скачать ${name}?` : `Where to download ${name}?`,
        buttonLabel: ru ? 'Скачать сюда' : 'Download here',
        properties: ['openDirectory', 'createDirectory'],
      });
      return res.canceled ? null : res.filePaths[0];
    },
    pickProjectFolder: async () => {
      const ru = appSettings.get().language === 'ru';
      const res = await dialog.showOpenDialog(win, {
        title: ru ? 'Выберите проект без Git' : 'Choose a project without Git',
        buttonLabel: ru ? 'Подключить эту папку' : 'Connect this folder',
        properties: ['openDirectory'],
      });
      return res.canceled ? null : res.filePaths[0];
    },
    onAuthenticationVerified: repo => {
      netHealth.delete(repo);
      coordinationRecovery.success(repo);
      if (repo === activeRepo) pollActiveRepo();
    },
    onPushed: branchAlerts.pushed,
  });

  // No renderer-provided window ID, method name or arbitrary Electron invocation.
  handleTrusted('app:windowState', () => ({ ok: true, data: windowControls.state(win) }));
  handleTrusted('app:windowAction', (_e, payload) => windowControls.perform(win, payload));
  handleTrusted('app:textScale', (event, {percent}={}) => {
    const value=require('../renderer/appearance').scale(percent);
    event.sender.setZoomFactor(Math.max(25,value)/100);
    return {ok:true,data:{percent:value}};
  });
  // ---- GitLab: the roles and push rules that are actually enforced -------
  // Reveal a path in the OS file manager. Selects the file itself where the platform
  // supports it, which is the difference between "here is the folder" and "here it is".
  handleTrusted('app:reveal', (_e, { path: p, folder } = {}) => {
    try {
      if (!p) return { ok: false, error: 'no path' };
      const safe = resolveRegisteredTarget(repoManager, p, { allowRoot: true, mustExist: true });
      if (folder) shell.openPath(safe.path);
      else shell.showItemInFolder(safe.path);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  });

  // Read a working-tree file for the preview pane. Capped, because the point is to SHOW
  // the file - a 200 MB video is not going to be shown, and reading it would only stall
  // the app to produce something unusable.
  handleTrusted('app:readFile', (_e, { path: p, max = APP_FILE_READ_MAX_BYTES, statOnly = false } = {}) => {
    try {
      // Always a successful ENVELOPE, with the answer inside it. A missing file is an
      // ordinary state here - a deleted file has no working copy - and reporting that as
      // a transport failure made the generic wrapper raise a red error toast for it, over
      // a pane that had already recovered by reading the file from HEAD.
      return { ok: true, data: readRegisteredFile(repoManager, p, { max, statOnly }) };
    } catch (e) {
      if (e && ['UNKNOWN_REPOSITORY', 'INVALID_PATH', 'SYMLINK', 'NOT_FILE', 'REPOSITORY_INTERNAL'].includes(e.code)) {
        return { ok: false, error: String(e.message || e) };
      }
      return { ok: true, data: { ok: false, error: String(e.message || e) } };
    }
  });

  // Open a link in the real browser. Restricted to http(s) on purpose: the only URLs
  // handed here come from git output, and shell.openExternal will happily run a
  // file:// or a custom scheme if given one.
  handleTrusted('app:openExternal', async (_e, { url } = {}) => {
    try {
      const u = new URL(String(url || ""));
      if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, error: "not a web link" };
      // shell.openExternal is asynchronous on Windows. Returning before it settles made
      // the renderer report success even when no browser was registered or Windows
      // rejected the launch, which is exactly the same on screen as a missing MR URL.
      await shell.openExternal(u.toString());
      return { ok: true, data: { ok: true } };
    } catch (e) {
      return { ok: false, error: String(e.message || e) };
    }
  });

  handleTrusted('app:getSettings', () => ({ ok: true, data: appSettings.getPublic() }));
  handleTrusted('app:testNotification', async (_event, options) => ({
    ok:true, data:await desktopAlerts.test(options),
  }));
  handleTrusted('app:setSettings', async (_e, patch) => {
    // Still stripped rather than trusted: a stored token from an older install is dropped
    // by getPublic, and a bulk patch must not be able to put one back.
    const { gitlabTokens, gitlabHosts, gitOAuthClientIds, profileStyle, profileStyleSavedAt, profileStyleLocalDirty, profileStyleRemoteVersion, ...safe } = patch || {};
    const wasOffline = appSettings.get().offlineMode === true;
    const identityChanged = Object.prototype.hasOwnProperty.call(safe, 'username') && safe.username !== appSettings.get().username;
    if (Object.prototype.hasOwnProperty.call(safe, 'offlineMode')) {
      require('./engine').coordinationMode.setOffline(safe.offlineMode);
      require('./live-preview').setOffline(safe.offlineMode);
    }
    appSettings.set(safe);
    if ('notifications' in safe || 'notificationOptions' in safe || 'offlineMode' in safe) {
      if (!appSettings.get().notifications || !appSettings.get().notificationOptions.locks) knownOthers.clear();
      if (!appSettings.get().notifications || !appSettings.get().notificationOptions.queue) knownWaiters.clear();
      branchAlerts.refresh();
    }
    if (identityChanged) profiles.clear();
    if (identityChanged) {
      const profile = appSettings.get();
      await Promise.allSettled(repoManager.list().map(r => LockService.setProfile(r.path, { displayName: profile.username, installId: profile.installId })));
    }
    if (wasOffline !== (appSettings.get().offlineMode === true)) {
      gitlabMembers.invalidate();
      profiles.clear();
      require('./ipc').cancelAuthentication();
      automaticCoordination.pause();
      backgroundCoordination.pause();
      backgroundAcquisitions.clear();
      waitingOnSomething = false;
      knownOthers.clear();
      netHealth.clear();
      coordinationRecovery.reset();
      pollAgain = false;
      if (!appSettings.get().offlineMode) {
        reconcileBackgroundProjects();
        backgroundCoordination.resume();
        // Catch up local edits immediately, including when a prior network poll is
        // still settling. A hidden window has no renderer refresh to wake this job.
        automaticCoordination.request(activeRepo);
        pollActiveRepo();
      }
      if (win && !win.isDestroyed()) win.webContents.send('repo:changed', { repo: activeRepo });
    }
    // The OS entry is the truth for "launch at login"; the setting mirrors it, so a
    // change here is pushed straight to Windows rather than waiting for the next start.
    let autoStart = null;
    if (Object.prototype.hasOwnProperty.call(safe, 'autoStart')) {
      autoStart = applyAutoStart(safe.autoStart !== false);
    }
    // The OS answer travels back with the settings, so the window can say plainly that the
    // switch did not take rather than showing a tick over nothing.
    return { ok: true, data: { ...appSettings.getPublic(), autoStartResult: autoStart } };
  });

  // Renderer tells us which repo is in focus (drives the background poller).
  onTrusted('app:setActiveRepo', (_e, repo) => {
    if (repo && !registeredRepo(repoManager, repo)) return;
    const previousRepo = activeRepo;
    const changed = repo !== activeRepo;
    if (changed) require('./ipc').cancelAuthentication(previousRepo);
    activeRepo = repo;
    // Reads requested for the old tab must not keep git.exe/credential helpers alive and
    // later paint a stale answer. Mutations and interactive network operations are never
    // cancelled by this API; only replaceable read-only work for the repo we just left.
    if (changed && previousRepo && gitSvc.cancelRepoReads) gitSvc.cancelRepoReads(previousRepo);
    // Remember it so the next launch re-opens it and syncs at once. Only a real repo -
    // clearing the view to none must not erase which one to restore.
    if (repo) { try { appSettings.set({ lastRepo: repo }); } catch { /* best effort */ } }
    // Sync THIS repo now rather than at the next tick.
    //
    // Opening or switching to a repo only moved this variable, so the first fetch of its
    // branches waited for the poll - up to 8 seconds, plus the 1.5 s start delay on a cold
    // launch. Until then Pull and Push showed no counts and Coordination showed whatever
    // was last written locally, which reads as the app not noticing. Nothing here blocks
    // the UI: the poll runs on the net worker and the renderer repaints when it reports.
    if (changed && repo) pollActiveRepo();
    if (changed) watchActiveRepo();
  });
  // Opening a view that shows shared state - Coordination, the commit list - is a direct
  // request for current information, so it syncs rather than waiting out the interval.
  onTrusted('app:pollNow', () => { pollActiveRepo(); });

  handleTrusted('app:pickFolder', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return { ok: true, data: res.canceled ? null : res.filePaths[0] };
  });

  createWindow();
  createTray();

  // Update checks start a minute after launch, never during window creation.
  // `isBusy` gates the install: quitAndInstall kills the process, and this app may be
  // holding a half-written coordination registry.
  // Busy means "a git command that writes the index is running", not "a background
  // sync is in progress" - the latter is safe to interrupt and happens constantly.
  updater.init({
    window: win,
    isBusy: () => mutationsInFlight() > 0,
    reserveQuit: reserveMutationShutdown,
    releaseQuit: releaseMutationShutdown,
    channel: appSettings.get().updateChannel,
    language: () => appSettings.get().language || 'en',
  });
  handleTrusted('update:state', () => ({ ok: true, data: updater.publicState() }));
  handleTrusted('update:check', () => updater.check({ silent: false }).then((d) => ({ ok: true, data: d })));
  handleTrusted('update:download', () => updater.download().then((d) => ({ ok: true, data: d })));
  handleTrusted('update:install', () => updater.install().then((d) => ({ ok: true, data: d })));
  handleTrusted('app:version', () => ({ ok: true, data: app.getVersion() }));
  // Avatars are fetched here, never in the renderer: its CSP allows images from 'self' and
  // data: only, and that is worth keeping. Failure is silent - the interface keeps initials.
  handleTrusted('app:avatars', async (_e, { repo, emails, size } = {}) => {
    // Commit email lookup is a network disclosure, so it is opt-in and its destination is
    // derived from the active repository's remote. The renderer cannot nominate a host.
    if (appSettings.get().avatarsEnabled !== true || !activeRepo || repo !== activeRepo) return { ok: true, data: {} };
    try { return { ok: true, data: await require('./avatars').forRepository(activeRepo, emails, size || 48) }; }
    catch { return { ok: true, data: {} }; }
  });
  handleTrusted('update:builds', () => updater.builds().then((d) => ({ ok: true, data: d })));
  handleTrusted('update:installBuild', (_e, { file } = {}) =>
    updater.installBuild(file).then((d) => ({ ok: true, data: d })));

  // The changelog, baked in at build time (see build/stage.js). Running from source there
  // is no baked copy, so parse RELEASE_NOTES.md directly - otherwise the panel would be
  // empty for exactly the person most likely to be editing it.
  handleTrusted('app:whatsNew', () => {
    try {
      const baked = path.join(__dirname, 'whatsnew.json');
      if (fs.existsSync(baked)) {
        return { ok: true, data: { current: app.getVersion(), versions: JSON.parse(fs.readFileSync(baked, 'utf8')) } };
      }
      const md = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'RELEASE_NOTES.md'), 'utf8');
      const { parseVersions } = require('../../build/release-notes');
      return { ok: true, data: { current: app.getVersion(), versions: parseVersions(md, 5) } };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // Self-scheduling poll loop so the interval honours the current pollSeconds setting
  // (lower = teammates' locks show up faster). Bounded, non-overlapping.
  // Self-measuring loop: the wait is the configured interval MINUS however long the
  // sync took. Sleeping the full interval after a 2-5s sync made the real period
  // nearly double the configured one, which is a large part of why a teammate's lock
  // appeared late.
  // Start polling only AFTER the window has actually painted. Kicking off git and
  // network work while Electron is still warming up (which is exactly what happens when
  // the installer launches the app on finish, on a machine still busy with the install
  // and an antivirus scanning a fresh 75 MB binary) is what makes the first few seconds
  // feel like the app has hung.
  const startPolling = () => {
    reconcileBackgroundProjects();
    (async function loop() {
      reconcileBackgroundProjects();
      const secs = Math.max(3, Math.min(120, appSettings.get().pollSeconds || 3));
      const started = Date.now();
      // A timer tick is not another explicit refresh request. Otherwise a slow
      // foreground pass keeps pollAgain permanently set and starves saved tabs.
      if (!polling) await pollActiveRepo();
      // Check far more often while somebody is actually waiting on the answer.
      //
      // Eight seconds is right for "has anything changed lately". It is badly wrong for
      // the minute you are sitting in a queue watching for a file to come free: a
      // teammate discards a change and you stare at a stale row long enough to wonder
      // whether the app is working at all. Waiting is a state the app knows it is in, so
      // it should pay attention during it and go back to idle afterwards.
      // Idle in the background costs more than it looks. A poll is a dozen git processes,
      // and on Windows every process creation is inspected by Defender's real-time
      // protection - so a hidden window quietly asking "anything new?" every eight
      // seconds shows up as an antivirus service burning CPU while you work in Unity.
      // Nobody is reading the window, so slow down; focus polls immediately anyway, and
      // anything actually being waited on keeps the fast cadence regardless.
      // Hidden in the tray or minimized nobody can read the window at all, so it costs a
      // slow pass; merely behind another window it may still be glanced at.
      const awake = !win || win.isDestroyed() || (win.isFocused() && !win.isMinimized());
      const hidden = !!win && !win.isDestroyed() && (win.isMinimized() || !win.isVisible());
      // An open window nobody has touched for a minute is not being read either.
      const away = require('electron').powerMonitor.getSystemIdleTime() >= 60;
      const idleMs = awake ? (away ? Math.max(secs * 1000, 15000) : Math.min(secs * 1000, 3000))
        : Math.max(secs * 1000, hidden ? 120000 : 30000);
      const wait = waitingOnSomething
        ? Math.max(500, 2000 - (Date.now() - started))
        : Math.max(500, idleMs - (Date.now() - started));
      pollTimer = setTimeout(loop, wait);
    })();
  };
  if (win) win.webContents.once('did-finish-load', () => setTimeout(startPolling, 1500));
  else setTimeout(startPolling, 2500);

  // Poll immediately when the window regains focus, and give the network another try:
  // coming back to the app is a strong signal that you want current information.
  app.on('browser-window-focus', () => {
    if (activeRepo) netHealth.delete(activeRepo);
    // Repaint from local state FIRST. The poll sends its "changed" only after the network
    // sync it starts with, so coming back from Rider with a saved file meant the list sat
    // on the old contents for as long as the fetch took - the app looking like it had not
    // noticed an edit that was already on disk.
    if (activeRepo && win && !win.isDestroyed()) {
      win.webContents.send('repo:changed', { repo: activeRepo, localOnly: true });
    }
    pollActiveRepo();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

app.on('window-all-closed', () => {
  // Keep running in the tray on Windows/Linux; standard behaviour on macOS.
  if (process.platform === 'darwin') return;
  // ...except when an update is waiting. "Later" promises it installs when you close
  // the app, and hiding to the tray instead would quietly break that promise.
  try {
    if (updater.publicState().downloaded) {
      app.quit();
      return;
    }
  } catch { /* ignore */ }
  // If there is no tray, quit; otherwise stay resident.
  if (!tray) app.quit();
});

// "Later" must pass the same atomic mutation barrier as the Restart button. The library's
// automatic install-on-quit hook is disabled; cancel this quit once, wait through our
// updater.install(), then allow quitAndInstall because it already owns the reservation.
let deferredUpdateQuit = false;
app.on('before-quit', (event) => {
  let downloaded = false;
  try { downloaded = updater.publicState().downloaded === true; } catch { /* updater absent */ }
  if (!downloaded || updater.hasInstallReservation()) return;
  event.preventDefault();
  if (deferredUpdateQuit) return;
  deferredUpdateQuit = true;
  // This is already the user's request to close the app. Keep waiting for the current
  // mutation instead of applying the Restart button's 25-second UI deadline and silently
  // cancelling the original quit when that deadline expires.
  updater.install({ waitUntilReady: true })
    .catch(() => {})
    .finally(() => { deferredUpdateQuit = false; });
});

const safeQuit = require('./safe-quit').createSafeQuit({
  isBusy: () => mutationsInFlight() > 0,
  reserve: reserveMutationShutdown,
  release: releaseMutationShutdown,
  retryQuit: () => app.quit(),
  onWait: () => {
    const ru = appSettings.get().language === 'ru';
    if (win && !win.isDestroyed()) dialog.showMessageBox(win, {
      type: 'info', title: 'GitConnector',
      message: ru ? 'Завершение текущих операций' : 'Finishing current operations',
      detail: ru ? 'Приложение закроется после безопасного завершения записи файлов. Можно отменить закрытие.' : 'The app will close after file writes finish safely. You can cancel quitting.',
      buttons: ru ? ['Продолжить ожидание', 'Отменить закрытие'] : ['Keep waiting', 'Cancel quitting'], cancelId: 1,
    }).then(r => { if (r.response === 1) safeQuit.cancel(); }).catch(() => {});
  },
});
app.on('before-quit', event => {
  if (!updater.hasInstallReservation()) safeQuit.beforeQuit(event);
});

/**
 * Shut down fast and completely.
 *
 * The update installer refuses to proceed while the app is still running, and this
 * process was outliving its own quit: two coordination worker threads (each of which
 * can be mid git call) and a tray icon all keep Electron alive. That is why an update
 * ended with "close the application first" instead of just restarting.
 */
let shuttingDown = false;
// How long the polite shutdown gets before the process is ended outright.
const EXIT_GRACE_MS = 1500;
// Git that the app itself started and that is still running when the app leaves. A
// registry worker runs git synchronously inside this process; quitting ends the process
// but not its children, and on Windows a fetch left behind kept going without a parent -
// one held a repack in another project for two hours after the window was closed. A
// detached reaper outlives the exit and ends only direct git.exe children of THIS
// process, with their trees. The update installer is not git.exe, so it is never touched.
function reapGitChildren(pid = process.pid) {
  if (process.platform !== 'win32') return;
  const script = `Get-CimInstance Win32_Process -Filter "ParentProcessId=${Number(pid)} and Name='git.exe'" | ` +
    `ForEach-Object { taskkill.exe /T /F /PID $_.ProcessId | Out-Null }`;
  try {
    require('child_process').spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* never block quitting */ }
}
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  branchAlerts.stop();
  desktopAlerts.dispose();
  require('./ipc').cancelAuthentication();
  if (pollTimer) clearTimeout(pollTimer); // the poll loop self-schedules with setTimeout
  if (previewPublishTimer) clearTimeout(previewPublishTimer);
  require('./live-preview').setOffline(true);
  if (unwatch) { try { unwatch(); } catch { /* ignore */ } unwatch = null; }
  automaticCoordination.dispose();
  backgroundCoordination.dispose();
  backgroundAcquisitions.clear();
  desktopCoordinationBridge?.close().catch(() => {});
  desktopCoordinationBridge = null;
  coordinationRecovery.dispose();
  try { updater.stop(); } catch { /* ignore */ }
  try { disposeLockWorkers(); } catch { /* ignore */ }
  // Usage scans live in their own persistent worker too. Reject pending IPC promptly and
  // ask it to stop; the hard exit below remains the final bound for a synchronous read.
  try { require('./usage-service').dispose(); } catch { /* ignore */ }
  if (tray) {
    try { tray.destroy(); } catch { /* ignore */ }
    tray = null;
  }
  // `will-quit` runs only after the editor's beforeunload choice is settled. Reap the
  // recorded renderer now, while the main process still exists to do it; waiting until
  // app.exit() would miss the normal-exit path that created the orphan in the first place.
  // This targets only renderer PIDs from this app generation, never the NSIS child.
  forceRendererShutdown(BrowserWindow);
  // A background repack must not keep the bundled git.exe busy into the next install.
  // Git's repack/prune are crash-safe; the next session recovers the orphaned lock.
  try { gitSvc.stopBackgroundMaintenance(); } catch { /* never block quitting */ }
  // ...and then leave, whatever the workers are doing.
  //
  // terminate() cannot interrupt a worker that is inside a SYNCHRONOUS call, and every git
  // call is one: it only lands when the worker next returns to its event loop. A fetch
  // against a remote that is not answering - a dropped VPN, a blocked host - sits there for
  // the whole network timeout, and Electron will not exit while that thread is alive. So
  // the process outlived its own quit: still in Task Manager with the window and tray icon
  // gone, and the next update's installer found its files locked and gave up with "cannot
  // delete the old application files". Both complaints, one cause.
  //
  // Working-file mutations have drained through safeQuit/updater before will-quit.
  // The remaining registry reads/fetches are disposable: an interrupted fetch
  // or push is exactly what the installer's force-kill already produces, and settings are
  // written synchronously as they change. So the tidy path gets a moment, and then the
  // process ends on its own terms rather than lingering into the next install.
  setTimeout(() => {
    reapGitChildren();
    try { app.exit(0); } catch { process.exit(0); }
  }, EXIT_GRACE_MS);
}
// `before-quit` is cancellable: an unsaved editor may keep the window open. Starting the
// force-exit timer there would kill the app 1.5s after the person chose “Stay”. `will-quit`
// only runs after every beforeunload guard has allowed the windows to close.
app.on('will-quit', shutdown);
