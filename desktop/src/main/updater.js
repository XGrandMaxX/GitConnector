'use strict';

/**
 * Auto-update client (electron-updater over a GitLab generic package feed).
 *
 * Design rules, each of them a decision rather than a default:
 *
 *  - autoDownload = false. An update is offered, never imposed; one developer here
 *    has connectivity that drops, and a surprise 78 MB download is hostile.
 *  - Automatic checks fail SILENTLY (logged only). Only a check the user asked for
 *    reports errors. A modal on launch because a check timed out is worse than no
 *    updater at all.
 *  - Installing quits the app, so it is gated behind a quiescence check: this app
 *    coordinates git state and holds soft locks, and being killed mid-write is the
 *    one failure users would never forgive.
 *  - allowDowngrade = true from day one. It is the only rollback lever that exists:
 *    without it, re-publishing an older version does nothing for clients that already
 *    took the bad one.
 */

const path = require('path');
const fs = require('fs');
const { dialog, shell } = require('electron');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch {
  autoUpdater = null; // not installed (e.g. a stripped dev checkout)
}

// First check is driven by the window, not by a timer from app start: the result is a
// dialog, and a dialog fired before the renderer has subscribed goes nowhere. main.js
// calls checkOnStartup() once the window has loaded.
const CHECK_DELAY_MS = 4 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

const state = {
  enabled: false,
  checking: false,
  available: null, // { version, releaseNotes }
  downloaded: false,
  lastSuccessfulCheckAt: null,
  lastError: null,
  progress: 0,
  transfer: null, // human-readable: how much actually had to be downloaded
};

// Small rolling log, surfaced in About. Support questions about updates are
// unanswerable without it.
const LOG_MAX = 60;
const logLines = [];
function log(line) {
  logLines.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (logLines.length > LOG_MAX) logLines.shift();
  // Also to the console: with only an in-memory buffer, diagnosing "the check does
  // nothing" on someone else's machine was impossible. Visible via --enable-logging.
  try { process.stdout.write(`[updater] ${line}\n`); } catch { /* no console */ }
}

let win = null;
let downloadedPayload = null; // the last update:downloaded payload, for replay()
let isBusy = () => false; // set by the host: "a git/lock operation is in flight"
let timer = null;

function readToken() {
  // Written into the packaged app by build/stage.js from the environment.
  try {
    const file = path.join(__dirname, 'update-config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg.readToken || '';
  } catch {
    return '';
  }
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * @param {object} opts
 * @param {BrowserWindow} opts.window
 * @param {() => boolean} opts.isBusy  true while it would be unsafe to quit
 */
/**
 * The check that runs once, shortly after the window appears.
 *
 * It used to be a 60-second timer started at app launch, which in practice meant the
 * offer arrived long after you had stopped thinking about the app - or never, if you
 * closed the window first. A few seconds is enough for the window to finish loading and
 * subscribe; the periodic 4-hourly check carries on independently.
 */
let startupChecked = false;
function checkOnStartup(delayMs = 4000) {
  if (startupChecked) return; // a reopened window must not re-announce on every open
  startupChecked = true;
  setTimeout(() => { check({ silent: true }).catch(() => {}); }, delayMs);
}

/** Point the updater at the current window - closing to the tray destroys the old one. */
function setWindow(w) { win = w || null; }

/**
 * Re-announce what we already know to a freshly created window.
 *
 * Update events are fire-and-forget: anything that happened while the window was closed
 * to the tray went nowhere, and the renderer never asks on boot.
 */
function replay() {
  if (!win || win.isDestroyed()) return;
  if (state.downloaded && downloadedPayload) send('update:downloaded', downloadedPayload);
  else if (state.available) send('update:available', state.available);
}

function init(opts = {}) {
  win = opts.window || null;
  if (typeof opts.isBusy === 'function') isBusy = opts.isBusy;

  if (!autoUpdater) {
    state.lastError = 'electron-updater is not available in this build';
    return state;
  }
  const token = readToken();
  if (!token) {
    // A build made without the update token can never update itself. Saying so plainly
    // matters: the alternative is a Check button that does nothing at all.
    state.lastError = 'this build was made without an update token';
    log('updater disabled: ' + state.lastError);
    return state;
  }

  // GitLab uses a DIFFERENT header per token type, and the wrong one is a bare 401.
  // The embedded read token is normally a deploy token (gldt-), because that is the
  // only kind that can be scoped to read_package_registry alone - so it must go out as
  // DEPLOY-TOKEN. addAuthHeader() cannot express this; requestHeaders can.
  autoUpdater.requestHeaders = token.startsWith('gldt-')
    ? { 'DEPLOY-TOKEN': token }
    : { 'PRIVATE-TOKEN': token };
  autoUpdater.autoDownload = false;

  // Which feed to read: latest.yml or beta.yml. A stable release is published to both,
  // so choosing beta means "sooner", never "older" - the beta channel always points at
  // the newest build of either kind.
  const channel = opts.channel === 'beta' ? 'beta' : 'latest';
  autoUpdater.channel = channel;
  // Without this, electron-updater refuses a version carrying a prerelease tag no matter
  // which feed it came from - so the beta channel would offer nothing at all.
  autoUpdater.allowPrerelease = channel === 'beta';
  log('channel: ' + channel);

  // Block-level differential download is OFF, and this is not a tuning choice.
  // GitLab redirects a package download to a SINGLE-USE signed storage URL. The
  // differential downloader resolves that redirect once and then replays the same
  // signed URL for every subsequent range request - measured: the first range returns
  // 206, every one after it returns 401. The download stalls at ~1% forever.
  // Re-requesting the API URL per range works fine (6/6 measured), but electron-updater
  // does not do that, so a full download is the only reliable path here.
  autoUpdater.disableDifferentialDownload = true;
  autoUpdater.autoInstallOnAppQuit = false; // flipped on once an update is downloaded
  // Deliberately OFF. With it on, any client running a version NEWER than the feed is
  // offered a "downgrade" - so one build handed out before it was published would tell
  // everyone to move backwards. Rolling back is done by publishing a HIGHER version
  // containing the old code (e.g. 0.3.1 that reverts 0.3.0), which is unambiguous.
  autoUpdater.allowDowngrade = false;

  // Updates are delivered as block-level diffs: only the changed parts of the
  // installer are fetched. Whether that actually happened is reported ONLY through
  // the logger - there is no event for it - so a silent fallback to a full 75 MB
  // download would otherwise be invisible. These three lines are the whole signal.
  autoUpdater.logger = {
    info: (m) => {
      const s = String(m);
      // Only keep a line that actually states a SIZE. Matching any "Downloading…"
      // line put the installer's file name into the UI where a size belonged.
      const size = /Full:\s*([\d.,]+\s*\w+).*?To download:\s*([\d.,]+\s*\w+)\s*\(([^)]+)\)/i.exec(s);
      if (size) state.transfer = `${size[2]} of ${size[1]} (${size[3]})`;
      log(s);
    },
    warn: (m) => log(String(m)),
    error: (m) => {
      const s = String(m);
      if (s.includes('fallback to full download')) state.transfer = 'full download (no usable diff)';
      log(s);
    },
    debug: () => {},
  };

  autoUpdater.on('checking-for-update', () => {
    state.checking = true;
    send('update:state', publicState());
  });
  autoUpdater.on('update-available', (info) => {
    state.checking = false;
    state.lastSuccessfulCheckAt = Date.now();
    state.available = { version: info.version, releaseNotes: info.releaseNotes || '' };
    send('update:available', state.available);
  });
  autoUpdater.on('update-not-available', () => {
    state.checking = false;
    state.lastSuccessfulCheckAt = Date.now();
    state.available = null;
    send('update:state', publicState());
  });
  autoUpdater.on('download-progress', (p) => {
    state.progress = Math.round(p.percent || 0);
    send('update:progress', { percent: state.progress });
  });
  autoUpdater.on('update-downloaded', (info) => {
    state.downloaded = true;
    state.progress = 100;
    // "Later" should mean "install when I close the app", not "hold this forever":
    // a downloaded-but-uninstalled update left sitting across the NEXT release makes
    // the cached installer and the running version disagree, and the following update
    // then cannot diff against anything and falls back to a full download.
    autoUpdater.autoInstallOnAppQuit = true;
    // Kept so a window created LATER can be told about it - the boolean flag above is
    // read as a condition elsewhere and cannot carry the payload.
    downloadedPayload = { version: info.version, transfer: state.transfer };
    send('update:downloaded', downloadedPayload);
  });
  autoUpdater.on('error', (err) => {
    state.checking = false;
    state.lastError = err && err.message ? err.message : String(err);
    send('update:state', publicState());
  });

  state.enabled = true;
  timer = setTimeout(function tick() {
    check({ silent: true });
    timer = setTimeout(tick, CHECK_EVERY_MS);
  }, CHECK_DELAY_MS);

  return state;
}

function publicState() {
  return { ...state, log: logLines.slice(-12) };
}

async function check({ silent = true } = {}) {
  if (!state.enabled) {
    log(`check skipped: updater disabled (${state.lastError || 'no reason recorded'})`);
    return publicState();
  }
  // A check that never emitted a terminal event used to leave this stuck true forever,
  // silently swallowing every later attempt. Time it out instead.
  if (state.checking) {
    if (Date.now() - (state.checkStartedAt || 0) < 60000) {
      log('check skipped: another check is already running');
      return publicState();
    }
    log('previous check never finished - starting a new one');
  }
  state.checkStartedAt = Date.now();
  try {
    log('checkForUpdates()');
    const r = await autoUpdater.checkForUpdates();
    // electron-updater returns null (no events, no error) when it decides not to run,
    // e.g. an unpacked build. That looked identical to "nothing happened".
    if (r == null) {
      state.checking = false;
      state.lastError = 'the updater declined to run (is this a packaged build?)';
      log('checkForUpdates() returned null');
      if (!silent) {
        dialog.showMessageBox(win, {
          type: 'warning',
          title: 'Update check did not run',
          message: state.lastError,
          buttons: ['OK'],
        });
      }
      return publicState();
    }
    log(`checkForUpdates() -> version ${r.updateInfo && r.updateInfo.version}`);
  } catch (err) {
    state.lastError = err && err.message ? err.message : String(err);
    if (!silent) {
      dialog.showMessageBox(win, {
        type: 'warning',
        title: 'Could not check for updates',
        message: state.lastError,
        detail: 'Your work is unaffected. This is only the update check.',
        buttons: ['OK'],
      });
    }
  }
  return publicState();
}

async function download() {
  if (!state.enabled || !state.available) return publicState();
  try {
    await autoUpdater.downloadUpdate();
  } catch (err) {
    state.lastError = err && err.message ? err.message : String(err);
    send('update:state', publicState());
  }
  return publicState();
}

/**
 * Install and restart. Refuses while the app is mid-operation: quitAndInstall kills
 * the process, and this app may be holding a half-written coordination registry.
 */
async function install() {
  if (!state.downloaded) return { ok: false, reason: 'nothing downloaded' };
  // WAIT for in-flight work instead of refusing. Git commands finish in seconds, and
  // "press Restart, get told no" is a far worse outcome than a two-second pause. Only
  // if something is STILL running after the deadline do we fall back to install-on-quit.
  const deadline = Date.now() + 25000;
  let waited = false;
  while (isBusy() && Date.now() < deadline) {
    waited = true;
    send('update:waiting', {});
    await new Promise((r) => setTimeout(r, 250));
  }
  if (isBusy()) {
    log('install deferred: a git operation was still running after 25s');
    await dialog.showMessageBox(win, {
      type: 'info',
      title: 'Still finishing a git operation',
      message: 'The update will be installed when you close the app.',
      detail: 'Nothing is lost - it is already downloaded.',
      buttons: ['OK'],
    });
    return { ok: false, reason: 'busy' };
  }
  if (waited) log('waited for a git operation to finish, installing now');
  // isSilent = true: run the NSIS installer without showing its window at all. The
  // visible installer during an UPDATE is pure noise - the user already said yes.
  setImmediate(() => autoUpdater.quitAndInstall(true, true));
  return { ok: true };
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Fallback for builds with no working feed: send the user somewhere useful. */
function openReleasesPage(url) {
  if (url) shell.openExternal(url);
}

module.exports = {
  setWindow,
  checkOnStartup,
  replay, init, check, download, install, stop, publicState, openReleasesPage };
