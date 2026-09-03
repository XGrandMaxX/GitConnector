'use strict';

/**
 * Keep the native process ids of renderers that belonged to this app generation.
 *
 * Electron normally reaps them when BrowserWindow closes. A forced app.exit(), however,
 * can win the race with Chromium's child-process teardown on Windows and leave a busy
 * renderer behind after an update. Keeping the ids lets the final shutdown deadline reap
 * only our renderers, without using taskkill /T (which could also kill the NSIS updater).
 */
const rendererPids = new Set();
const trackedContents = new WeakSet();

function rendererPid(webContents) {
  try {
    const pid = Number(webContents && webContents.getOSProcessId());
    return Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid ? pid : 0;
  } catch {
    return 0;
  }
}

function trackRenderer(webContents) {
  if (!webContents || trackedContents.has(webContents)) return;
  trackedContents.add(webContents);
  let currentPid = 0;
  const remember = () => {
    const pid = rendererPid(webContents);
    if (pid) {
      currentPid = pid;
      rendererPids.add(pid);
    }
  };
  remember();
  // A crash/reload can replace the OS renderer while keeping the same webContents.
  if (typeof webContents.on === 'function') {
    webContents.on('did-start-loading', remember);
    webContents.on('did-finish-load', remember);
    webContents.on('render-process-gone', () => {
      if (currentPid) rendererPids.delete(currentPid);
      currentPid = 0;
    });
  }
}

function forceRendererShutdown(BrowserWindow, kill = process.kill.bind(process)) {
  // Respect beforeunload first: this is called only from will-quit's hard deadline, after
  // the person has already chosen whether to keep unsaved editor text.
  try {
    for (const window of BrowserWindow.getAllWindows()) {
      try {
        if (!window.isDestroyed()) window.destroy();
      } catch { /* a concurrently closing window is already harmless */ }
    }
  } catch { /* minimal/test Electron host */ }

  let terminated = 0;
  for (const pid of rendererPids) {
    try {
      kill(pid);
      terminated++;
    } catch { /* ESRCH means Chromium already completed normal teardown */ }
  }
  rendererPids.clear();
  return terminated;
}

module.exports = { trackRenderer, forceRendererShutdown };
