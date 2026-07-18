'use strict';

/**
 * GitConnector Desktop - Electron main process.
 * Owns the window, the tray, the background lock poller, and wires up IPC.
 */

const { app, BrowserWindow, Tray, Menu, nativeImage, Notification, ipcMain, dialog } = require('electron');
const path = require('path');

const { RepoManager } = require('./repo-manager');
const { registerIpc } = require('./ipc');
const { LockService } = require('./lock-service');
const appSettings = require('./app-settings');

// This is a lightweight local git UI - it needs no GPU acceleration or HTTP disk
// cache. Disabling them avoids the noisy Chromium "Unable to create/move cache"
// and "Gpu Cache Creation failed" errors seen on some Windows setups (0x5 = access
// denied to the cache dir), and makes startup more robust.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

let win = null;
let tray = null;
let repoManager = null;
let activeRepo = null;
let pollTimer = null;
const knownOthers = new Map(); // repo -> Set of "owner:path" of others' locks (for notifications)

// App icon: prefer the generated build/icon.ico; fall back to a tiny embedded PNG.
const ICON = (() => {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'build', 'icon.ico'));
    if (img && !img.isEmpty()) return img;
  } catch { /* fall through */ }
  return nativeImage.createFromDataURL(
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAY0lEQVR4nGP8//8/AzUBEwOVwagBo' +
      'wYMPQMY0QUYGRn/E6MJlyZ87mJioBIYNWDUgBFgAKMkAxTgi0F8mnBpwqcJHzBqwKgBowaMGjBqwKgBQ88ARmoXpQBhUwPZ' +
      'W0m0/QAAAABJRU5ErkJggg=='
  );
})();

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#1e2127',
    title: 'GitConnector Desktop',
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => {
    win = null;
  });
}

function createTray() {
  try {
    tray = new Tray(ICON);
  } catch {
    return; // some environments have no tray
  }
  const menu = Menu.buildFromTemplate([
    { label: 'Open GitConnector', click: () => showWindow() },
    { label: 'Sync active repo', click: () => activeRepo && LockService.sync(activeRepo) },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setToolTip('GitConnector Desktop');
  tray.setContextMenu(menu);
  tray.on('click', () => showWindow());
}

function showWindow() {
  if (!win) createWindow();
  else {
    win.show();
    win.focus();
  }
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body, icon: ICON }).show();
}

/**
 * Background poll of the active repo: fetch + reconcile + gc, then push a fresh
 * overview to the renderer and raise a notification when a NEW file gets locked by
 * someone else. Never blocks the UI; all work is in the main process.
 */
let polling = false;
async function pollActiveRepo() {
  if (!activeRepo || polling) return;
  const repo = activeRepo;
  polling = true;
  try {
    if (await LockService.isInitialized(repo)) {
      await LockService.sync(repo, 8000); // fetch+gc+push in worker, network bounded to 8s
    }
    const summary = await LockService.summary(repo);
    // Notify about newly-appeared locks by others - BATCHED per owner, and never on the
    // first poll (otherwise every pre-existing lock would fire a separate notification).
    if (summary.initialized) {
      const now = new Set(summary.others.map((l) => `${l.owner}:${l.path}`));
      const first = !knownOthers.has(repo);
      if (!first && appSettings.get().notifications !== false) {
        const prev = knownOthers.get(repo) || new Set();
        const newByOwner = new Map();
        for (const key of now) {
          if (prev.has(key)) continue;
          const sep = key.indexOf(':');
          const owner = key.slice(0, sep);
          const p = key.slice(sep + 1);
          if (!newByOwner.has(owner)) newByOwner.set(owner, []);
          newByOwner.get(owner).push(p);
        }
        for (const [owner, paths] of newByOwner) {
          if (paths.length === 1) notify('File locked', `${paths[0]} - by ${owner}`);
          else notify('Files locked', `${paths.length} files now locked by ${owner}`);
        }
      }
      knownOthers.set(repo, now);
    }
    if (win && !win.isDestroyed()) win.webContents.send('repo:changed', { repo });
  } catch { /* best effort */ } finally {
    polling = false;
  }
}

app.whenReady().then(() => {
  appSettings.init(app.getPath('userData'));
  repoManager = new RepoManager(app.getPath('userData'));
  registerIpc(ipcMain, { repoManager });

  // App-only settings (theme, display name, notifications) - never touches git/Fork.
  ipcMain.handle('app:getSettings', () => ({ ok: true, data: appSettings.get() }));
  ipcMain.handle('app:setSettings', (_e, patch) => ({ ok: true, data: appSettings.set(patch) }));

  // Renderer tells us which repo is in focus (drives the background poller).
  ipcMain.on('app:setActiveRepo', (_e, repo) => {
    activeRepo = repo;
  });
  ipcMain.handle('app:pickFolder', async () => {
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return { ok: true, data: res.canceled ? null : res.filePaths[0] };
  });

  createWindow();
  createTray();

  // Self-scheduling poll loop so the interval honours the current pollSeconds setting
  // (lower = teammates' locks show up faster). Bounded, non-overlapping.
  const scheduleNextPoll = () => {
    const secs = Math.max(3, Math.min(120, appSettings.get().pollSeconds || 8));
    pollTimer = setTimeout(async () => {
      await pollActiveRepo();
      scheduleNextPoll();
    }, secs * 1000);
  };
  scheduleNextPoll();

  // Poll immediately when the window regains focus (fast refresh after switching back).
  app.on('browser-window-focus', () => { pollActiveRepo(); });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // Keep running in the tray on Windows/Linux; standard behaviour on macOS.
  if (process.platform === 'darwin') return;
  // If there is no tray, quit; otherwise stay resident.
  if (!tray) app.quit();
});

app.on('before-quit', () => {
  if (pollTimer) clearInterval(pollTimer);
});
