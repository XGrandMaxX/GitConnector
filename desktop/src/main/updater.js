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
 *  - allowDowngrade = false. Rollback is a new, higher version containing the last good
 *    code; re-advertising an older version can otherwise drag pre-release clients back.
 */

const path = require('path');
const fs = require('fs');
const { app, dialog, shell } = require('electron');
const { verifiedBuilds, verifyFile } = require('./update-integrity');
const { transfer } = require('./bounded-http');

let autoUpdater = null;
let runtimeConfigured = false;
let configuredToken = '';
let configuredChannel = 'latest';

// Loading electron-updater and its dependency tree is expensive in a packaged ASAR.
// Do not put it on the first-window critical path: startup checks run after load/paint,
// while an explicit Check request can initialize it immediately when actually needed.
function ensureUpdater() {
  if (runtimeConfigured) return true;
  if (!state.enabled) return false;
  try {
    if (app.isPackaged || fs.existsSync(path.join(__dirname, 'updater-runtime.cjs'))) {
      // The generated bundle registers redirect protection before loading its updater.
      // A missing/corrupt packaged bundle fails closed rather than silently reverting
      // to the slow dependency tree or an unprotected transport.
      ({ autoUpdater } = require('./updater-runtime.cjs'));
    } else {
      // Source/development fallback. Register against the exact dependency instance
      // BEFORE loading the updater or issuing any request.
      const runtime = require(require.resolve('builder-util-runtime/out/httpExecutor', {
        paths: [path.dirname(require.resolve('electron-updater'))],
      }));
      if (typeof runtime.addSensitiveRedirectHeader !== 'function') {
        throw new Error('Updater transport is missing safe credential redirects');
      }
      runtime.addSensitiveRedirectHeader('DEPLOY-TOKEN');
      ({ autoUpdater } = require('electron-updater'));
    }
    if (!autoUpdater) throw new Error('Updater component is unavailable');
    configureUpdater();
    return true;
  } catch {
    autoUpdater = null;
    state.enabled = false;
    state.lastError = 'electron-updater is not available in this build';
    log('updater disabled: ' + state.lastError);
    return false;
  }
}

// First check is driven by the window, not by a timer from app start: the result is a
// dialog, and a dialog fired before the renderer has subscribed goes nowhere. main.js
// calls checkOnStartup() once the window has loaded.
const CHECK_DELAY_MS = 4 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;

const state = {
  enabled: false,
  checking: false,
  available: null, // { version, releaseNotes, releaseNotesRu }
  downloaded: false,
  lastSuccessfulCheckAt: null,
  lastError: null,
  lastErrorKind: null, // 'blocked' when the server refused this location outright
  lastErrorWhere: '',  // the country code it named, when it named one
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
let reserveQuit = () => null; // atomically blocks new mutations once install is inevitable
let releaseQuit = () => false;
let installReservation = null;
let pendingHistoricalInstall = null;
let pendingAutoInstall = null;
let getLanguage = () => 'en';
let timer = null;

function local(en, ru) {
  return getLanguage() === 'ru' ? ru : en;
}

/** A user-facing updater error in the current interface language. Raw details stay logged. */
function localizedError() {
  const raw = state.lastError || '';
  if (getLanguage() !== 'ru') return raw;
  if (state.lastErrorKind === 'blocked') {
    return 'Сервер обновлений отклонил запрос из вашего региона' +
      (state.lastErrorWhere ? ' (' + state.lastErrorWhere + ')' : '');
  }
  if (state.lastErrorKind === 'proxy') return 'Не удалось подключиться к серверу обновлений через системный прокси.';
  if (state.lastErrorKind === 'network') return 'Не удалось подключиться к серверу обновлений.';
  const known = {
    'electron-updater is not available in this build': 'Компонент автоматического обновления недоступен в этой сборке.',
    'this build was made without an update token': 'Эта сборка создана без токена автоматического обновления.',
    'the updater declined to run (is this a packaged build?)':
      'Компонент обновления не запустил проверку — возможно, это непакетная сборка.',
  };
  // Unknown technical failures cannot be translated safely (signature failures and HTTP
  // status codes must stay exact), but the primary sentence still follows the UI locale.
  return Object.prototype.hasOwnProperty.call(known, raw)
    ? known[raw]
    : ('Служба обновлений вернула ошибку' + (raw ? ': ' + raw : '.'));
}

function updateConfiguration() {
  try {
    const file = path.join(__dirname, 'update-config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {};
  } catch { return {}; }
}

function publicUpdates() { return updateConfiguration().publicUpdates === true; }

function readToken() {
  const cfg = updateConfiguration();
  // Public builds never use a credential, including one in a malformed old config.
  if (cfg.publicUpdates === true) return '';
  const token = String(cfg.readToken || '');
  // Compatibility with previously supplied private builds; never accept account tokens.
  return token.startsWith('gldt-') ? token : '';
}

function acquireInstallReservation(kind) {
  if (installReservation) return false;
  const token = reserveQuit();
  if (!token) return false;
  installReservation = { token, kind: String(kind || 'update') };
  return installReservation;
}

function releaseInstallReservation(expected = null) {
  if (!installReservation) return false;
  // A delayed watchdog from a cancelled attempt must not release a NEW attempt merely
  // because both are auto-updates. Accept the exact reservation object where one exists;
  // the string form remains for synchronous owner-specific cleanup paths.
  if (expected && typeof expected === 'object' && installReservation !== expected) return false;
  if (typeof expected === 'string' && installReservation.kind !== expected) return false;
  const { token } = installReservation;
  installReservation = null;
  try { releaseQuit(token); } catch { /* host is already shutting down */ }
  return true;
}

const hasInstallReservation = () => !!installReservation;

function cleanupHistoricalInstall(pending) {
  if (!pending) return;
  if (pending.window && pending.onClosed) {
    try { pending.window.removeListener('closed', pending.onClosed); } catch { /* closed already */ }
  }
  if (!pending.launched && pending.dir) {
    try { fs.rmSync(pending.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function cleanupAutoInstall(pending) {
  if (!pending) return;
  if (pending.window && pending.onClosed) {
    try { pending.window.removeListener('closed', pending.onClosed); } catch { /* closed already */ }
  }
}

/**
 * Release an install attempt whose app quit was cancelled (normally by unsaved editor
 * content). This is called by main.js from will-prevent-unload; without it the reservation
 * would reject every later Stage/Commit operation for the rest of the process lifetime.
 */
function cancelInstallReservation(reason = '') {
  const historical = pendingHistoricalInstall;
  pendingHistoricalInstall = null;
  cleanupHistoricalInstall(historical);
  const automatic = pendingAutoInstall;
  pendingAutoInstall = null;
  cleanupAutoInstall(automatic);
  const released = releaseInstallReservation();
  if (released && reason) log('install cancelled: ' + reason);
  return released || !!historical || !!automatic;
}

/** Spawn a staged historical installer only after the editor window really closed. */
function launchHistoricalInstall(pending) {
  if (!pending || pendingHistoricalInstall !== pending) return false;
  const { spawn } = require('child_process');
  try {
    const child = spawn(pending.dest, [], { detached: true, stdio: 'ignore' });
    // On a successful native spawn Node exposes the pid before returning. Do not let the
    // app disappear on an asynchronous ENOENT/permission failure with no installer alive.
    if (!child || !child.pid) throw new Error('the installer process did not start');
    child.once('error', (err) => log('historical installer: ' + String(err.message || err)));
    child.unref();
    pending.launched = true;
    pendingHistoricalInstall = null;
    return true;
  } catch (err) {
    pendingHistoricalInstall = null;
    cleanupHistoricalInstall(pending);
    releaseInstallReservation(pending.reservation);
    log('installBuild: ' + String(err.message || err));
    return false;
  }
}

/**
 * Close the renderer first so its beforeunload guard gets the final say about unsaved work.
 * Only the window's `closed` event is authority to launch the external installer.
 */
function beginHistoricalInstall(dest, dir, reservation) {
  const pending = { dest, dir, reservation, window: null, onClosed: null, launched: false };
  pendingHistoricalInstall = pending;
  const targetWindow = win && !win.isDestroyed() ? win : null;
  const launchAndQuit = () => {
    pending.onClosed = null;
    if (!launchHistoricalInstall(pending)) return;
    try { app.quit(); } catch (err) {
      releaseInstallReservation(pending.reservation);
      log('installBuild quit: ' + String(err.message || err));
    }
  };
  if (!targetWindow) {
    launchAndQuit();
    return pending.launched;
  }
  pending.window = targetWindow;
  pending.onClosed = launchAndQuit;
  targetWindow.once('closed', launchAndQuit);
  try {
    targetWindow.close();
  } catch (err) {
    cancelInstallReservation(String(err.message || err));
    return false;
  }
  // will-prevent-unload calls cancelInstallReservation synchronously when the person keeps
  // editing. If close completes asynchronously, the pending object remains the authority.
  return pendingHistoricalInstall === pending || pending.launched;
}

/**
 * Hand control to electron-updater only after the renderer has really closed. Its
 * quitAndInstall() starts NSIS synchronously and calls app.quit() afterwards, so invoking
 * it while beforeunload can still choose “Stay” would run an installer while mutations
 * have been re-enabled.
 */
function launchAutoInstall(pending) {
  if (!pending || pendingAutoInstall !== pending) return false;
  pending.onClosed = null;
  pending.launched = true;
  pendingAutoInstall = null;

  let quitCommitted = false;
  const onWillQuit = () => { quitCommitted = true; };
  try { app.once('will-quit', onWillQuit); } catch { /* test/minimal host */ }
  try {
    autoUpdater.quitAndInstall(true, true);
  } catch (err) {
    try { app.removeListener('will-quit', onWillQuit); } catch { /* minimal host */ }
    releaseInstallReservation(pending.reservation);
    noteError(err);
    return false;
  }
  // quitAndInstall has no completion Promise. If it neither reaches will-quit nor throws,
  // release the gate instead of freezing the app forever. This timer belongs to the exact
  // reservation object, so a stale attempt cannot release a later install attempt.
  const watchdog = setTimeout(() => {
    try { app.removeListener('will-quit', onWillQuit); } catch { /* minimal host */ }
    if (!quitCommitted && releaseInstallReservation(pending.reservation)) {
      noteError(new Error('the updater did not start application shutdown'));
    }
  }, 5000);
  if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();
  return true;
}

function beginAutoInstall(reservation) {
  // install() intentionally schedules this after replying to IPC. A cancellation between
  // those two turns invalidates the exact reservation and makes the scheduled work a no-op.
  if (installReservation !== reservation) return false;
  const pending = { reservation, window: null, onClosed: null, launched: false };
  pendingAutoInstall = pending;
  const targetWindow = win && !win.isDestroyed() ? win : null;
  const launch = () => launchAutoInstall(pending);
  if (!targetWindow) return launch();

  pending.window = targetWindow;
  pending.onClosed = launch;
  targetWindow.once('closed', launch);
  try {
    targetWindow.close();
  } catch (err) {
    cancelInstallReservation(String(err.message || err));
    return false;
  }
  // will-prevent-unload calls cancelInstallReservation synchronously when unsaved work is
  // kept. Only a surviving pending object (or a completed close) means installation may run.
  return pendingAutoInstall === pending || pending.launched;
}

/**
 * Where the update feed lives. electron-builder writes app-update.yml beside the packaged
 * app; a dev checkout has none, so the same value is read from package.json.
 */
function feedBase() {
  const candidates = [
    path.join(process.resourcesPath || '', 'app-update.yml'),
    path.join(__dirname, '..', '..', 'app-update.yml'),
  ];
  for (const p of candidates) {
    try {
      const m = /^url:\s*(.+)$/m.exec(fs.readFileSync(p, 'utf8'));
      if (m) return approvedFeed(m[1]);
    } catch { /* try the next one */ }
  }
  try {
    const pkg = require(path.join(__dirname, '..', '..', 'package.json'));
    const u = pkg.build && pkg.build.publish && pkg.build.publish.url;
    if (u) return approvedFeed(u);
  } catch { /* nothing to fall back to */ }
  return '';
}

function approvedFeed(value) {
  // Bind each access mode to one exact project. Legacy credentials must never
  // follow a rewritten config to a different package or the new public channel.
  const approved = publicUpdates()
    ? 'https://gitlab.com/api/v4/projects/84578514/packages/generic/gitconnector/latest/'
    : 'https://gitlab.com/api/v4/projects/84583184/packages/generic/gitconnector/latest/';
  return String(value).trim().replace(/\/?$/, '/') === approved ? approved : '';
}

async function fetchUrl(urlStr, token, _depth = 0, options = {}) {
  const result = await transfer(urlStr, { ...options,
    headers: token ? { 'DEPLOY-TOKEN': token } : {}, totalTimeoutMs: 45000 });
  return result.buffer;
}

/**
 * The builds this installation could switch to.
 *
 * Published by the release as versions.json, because the token shipped inside the app can
 * download package files and nothing else - by design, it cannot ask the registry what
 * exists. So the release writes the answer down where that token can reach it.
 */
async function fetchBuildList(token, base) {
  const buf = await fetchUrl(base + 'versions.json', token, 0, {
    maxBytes: 2 * 1024 * 1024,
    timeoutMs: 15000,
  });
  const document = JSON.parse(buf.toString('utf8'));
  if (!document || document.schemaVersion !== 2 || !Array.isArray(document.builds)) {
    throw new Error('versions.json has an unsupported or missing schema');
  }
  return verifiedBuilds(document.builds);
}

async function builds() {
  const token = readToken();
  const base = feedBase();
  if (!base || (!token && !publicUpdates())) return { ok: false, error: 'this build has no update feed' };
  try {
    const buf = await fetchUrl(base + 'versions.json', token, 0, {
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 15000,
    });
    const document = JSON.parse(buf.toString('utf8'));
    if (!document || document.schemaVersion !== 2 || !Array.isArray(document.builds)) {
      throw new Error('versions.json has an unsupported or missing schema');
    }
    const list = verifiedBuilds(document.builds);
    return {
      ok: true,
      builds: list,
      current: app.getVersion(),
      rejected: document.builds.length - list.length,
    };
  } catch (e) {
    log('builds: ' + e.message);
    return { ok: false, error: String(e.message || e) };
  }
}

/**
 * Download one specific build and hand it to Windows to install.
 *
 * Deliberately not routed through electron-updater: that decides for itself which version
 * is appropriate, and the whole point here is that the person chose. The file is the same
 * installer the updater would have fetched, run the same way.
 */
async function installBuild(file) {
  const token = readToken();
  const base = feedBase();
  if (!base || (!token && !publicUpdates())) return { ok: false, error: 'this build has no update feed' };
  // Re-read the manifest at the moment of installation. A build withdrawn after the
  // list was opened must not remain executable merely because it is cached in memory.
  let firstList;
  try { firstList = await fetchBuildList(token, base); }
  catch (err) { return { ok: false, error: String(err.message || err) }; }
  // Resolve the request back to a validated, SHA-512-bearing versions.json entry. A
  // filename alone is never authority to download and execute a program.
  const entry = firstList.find((item) => item.file === String(file || ''));
  if (!entry) return { ok: false, error: 'build is missing verified release metadata' };
  if (isBusy && isBusy()) {
    return { ok: false, error: 'a git operation is still running - try again in a moment' };
  }
  let dir = null;
  let reservation = null;
  try {
    dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'gitconnector-update-'));
    const dest = path.join(dir, entry.file);
    await transfer(base + encodeURIComponent(entry.file), {
      destination: dest,
      headers: token ? { 'DEPLOY-TOKEN': token } : {},
      maxBytes: entry.size || 1024 * 1024 * 1024,
      expectedSize: entry.size,
      timeoutMs: 30000,
      totalTimeoutMs: 15 * 60 * 1000,
    });
    if (!await verifyFile(dest, entry.sha512, entry.size)) {
      log('installBuild: SHA-512 mismatch for ' + entry.file);
      await fs.promises.rm(dir, { recursive: true, force: true });
      return { ok: false, error: 'downloaded installer failed SHA-512 verification' };
    }
    // The download can take minutes. Atomically reserve shutdown: this both checks that
    // no mutation is active and prevents a new one from entering before app.quit().
    reservation = acquireInstallReservation('historical');
    if (!reservation) {
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: 'a git operation started during the download - try again when it finishes' };
    }
    // A release can be withdrawn while those bytes are downloading. Re-read the verified
    // metadata *after* reservation and require the exact same entry before executing it.
    let finalEntry;
    try {
      finalEntry = (await fetchBuildList(token, base)).find((item) => item.file === entry.file);
    } catch (err) {
      releaseInstallReservation(reservation);
      reservation = null;
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: String(err.message || err) };
    }
    const immutableFields = ['version', 'channel', 'file', 'size', 'sha512', 'sourceCommit', 'sourceTag'];
    if (!finalEntry || immutableFields.some((key) => finalEntry[key] !== entry[key])) {
      releaseInstallReservation(reservation);
      reservation = null;
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: 'build metadata changed or was withdrawn during download' };
    }
    if (!await verifyFile(dest, finalEntry.sha512, finalEntry.size)) {
      releaseInstallReservation(reservation);
      reservation = null;
      fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error: 'installer changed before execution' };
    }
    log('installing verified build: ' + entry.file);
    // Never launch NSIS while the editor can still veto closing. beginHistoricalInstall()
    // waits for BrowserWindow's `closed` event; choosing “Stay” releases the reservation
    // and removes the staged executable without ever starting an external process.
    if (!beginHistoricalInstall(dest, dir, reservation)) {
      reservation = null; // cancellation/launch failure already released it
      return { ok: false, error: 'installation was cancelled before the app closed' };
    }
    return { ok: true, path: dest };
  } catch (e) {
    if (reservation) releaseInstallReservation(reservation);
    if (dir && (!pendingHistoricalInstall || pendingHistoricalInstall.dir !== dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    log('installBuild: ' + e.message);
    return { ok: false, error: String(e.message || e) };
  }
}

function send(channel, payload) {
  if (!win || win.isDestroyed()) return;
  // While a window is loading it has no reliable renderer subscription yet. Dropping a
  // live event here is intentional: createWindow() calls replay() at did-finish-load,
  // which sends the newest monotonic updater state once the listeners exist. Sending
  // both creates a narrow race where late `available` can roll a progress dialog back,
  // or `downloaded` can schedule installation twice.
  if (typeof win.webContents.isLoading === 'function' && win.webContents.isLoading()) return;
  win.webContents.send(channel, payload);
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
let startupTimer = null;
function checkOnStartup(delayMs = 4000) {
  if (startupChecked) return; // a reopened window must not re-announce on every open
  startupChecked = true;
  startupTimer = setTimeout(() => {
    startupTimer = null;
    check({ silent: true }).catch(() => {});
  }, delayMs);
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
  if (typeof opts.reserveQuit === 'function') reserveQuit = opts.reserveQuit;
  if (typeof opts.releaseQuit === 'function') releaseQuit = opts.releaseQuit;
  if (typeof opts.language === 'function') getLanguage = opts.language;

  const token = readToken();
  if (!token && (!publicUpdates() || !feedBase())) {
    state.lastError = 'this build has no update feed';
    state.enabled = false;
    log('updater disabled: ' + state.lastError);
    return state;
  }
  configuredToken = token;
  configuredChannel = opts.channel === 'beta' ? 'beta' : 'latest';
  state.enabled = true;
  // Reinitialization may update callbacks/window/channel, but must not duplicate the
  // runtime event listeners or its periodic timer. The usual first init imports nothing.
  if (runtimeConfigured) configureUpdater();
  if (timer) clearTimeout(timer);
  timer = setTimeout(function tick() {
    check({ silent: true }).catch(() => {});
    timer = setTimeout(tick, CHECK_EVERY_MS);
  }, CHECK_DELAY_MS);
  return state;
}

function configureUpdater() {
  // Explicitly clear all headers for public builds, even when reinitializing a
  // previously configured runtime. Legacy builds retain only their scoped read token.
  autoUpdater.requestHeaders = configuredToken ? { 'DEPLOY-TOKEN': configuredToken } : {};
  autoUpdater.autoDownload = false;

  // Which feed to read: latest.yml or beta.yml. A stable release is published to both,
  // so choosing beta means "sooner", never "older" - the beta channel always points at
  // the newest build of either kind.
  const channel = configuredChannel;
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
  // main.js owns the quit path and acquires the atomic mutation reservation first. Letting
  // electron-updater hook app quit on its own could run before our before-quit listener.
  autoUpdater.autoInstallOnAppQuit = false;
  // Deliberately OFF. With it on, any client running a version NEWER than the feed is
  // offered a "downgrade" - so one build handed out before it was published would tell
  // everyone to move backwards. Rolling back is done by publishing a HIGHER version
  // containing the old code (e.g. 0.3.1 that reverts 0.3.0), which is unambiguous.
  autoUpdater.allowDowngrade = false;

  // Differential download is disabled above. Keep transfer-size parsing only as
  // diagnostics in case the transport changes later; current GitLab updates are full
  // installer downloads.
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

  if (runtimeConfigured) return;
  autoUpdater.on('checking-for-update', () => {
    state.checking = true;
    send('update:state', publicState());
  });
  autoUpdater.on('update-available', (info) => {
    state.checking = false;
    state.lastSuccessfulCheckAt = Date.now();
    state.available = {
      version: info.version,
      releaseNotes: info.releaseNotes || '',
      // Additive custom field from latest.yml. Older feeds simply leave it empty and the
      // renderer falls back to English; older clients ignore it and keep using releaseNotes.
      releaseNotesRu: info.releaseNotesRu || '',
    };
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
    // "Later" is installed by main.js's guarded before-quit path. Keep the library's own
    // unreserved install-on-quit hook disabled.
    // Kept so a window created LATER can be told about it - the boolean flag above is
    // read as a condition elsewhere and cannot carry the payload.
    downloadedPayload = { version: info.version, transfer: state.transfer };
    send('update:downloaded', downloadedPayload);
  });
  autoUpdater.on('error', (err) => {
    // An updater error can belong to a concurrent manual Check/Download. It is not proof
    // that the install which owns the shutdown reservation failed, so it must never release
    // somebody else's atomic gate. install() handles its own synchronous failure and a
    // no-quit watchdog; historical install has a separate launch/error path above.
    state.checking = false;
    noteError(err);
    send('update:state', publicState());
  });

  runtimeConfigured = true;
}

function publicState() {
  return { ...state, log: logLines.slice(-12) };
}

/**
 * A line a person can act on, out of an updater error.
 *
 * electron-updater puts the WHOLE exchange in err.message: method, URL, every response
 * header, and the response body. When the far end answers with an HTML page instead of a
 * feed, that body is an entire document - and it went into the settings panel verbatim,
 * markup and all, which tells the reader nothing and hides the one line that matters.
 *
 * The case seen in the wild: gitlab.com sits behind Cloudflare, which answers a request
 * from a blocked country with 403 and an interstitial page. Nothing about that is fixable
 * from inside the app, so the least it can do is say so in one sentence.
 */
function readableError(err) {
  const raw = String((err && err.message) || err || '').replace(/\s+/g, ' ').trim();
  const lead = /^(?:HttpError:\s*)?(\d{3})\b/.exec(raw) || /\bHTTP\s*(\d{3})\b/.exec(raw);
  const code = lead ? lead[1] : '';
  if (/blocked IP address or country/i.test(raw)) {
    const at = /Location:\s*([A-Za-z]{2})\b/.exec(raw);
    return {
      kind: 'blocked',
      where: at ? at[1].toUpperCase() : '',
      text: 'the update server refused this location' + (at ? ' (' + at[1].toUpperCase() + ')' : '') +
        (code ? ' - HTTP ' + code : ''),
    };
  }
  // Chromium's own network stack, from electron-updater's check. A VPN routed through a
  // system proxy that is not answering shows up here, which is a mystery as a raw net::
  // code but is really "your proxy is down" - see it a lot on a VPN that set a proxy and
  // then dropped. Kept distinct from a plain connectivity failure so the advice can differ.
  const net = /\b(ERR_[A-Z_]+)/.exec(raw);
  if (net) {
    const c = net[1];
    if (/PROXY/.test(c)) return { kind: 'proxy', where: '', text: 'could not reach the update server through the system proxy (' + c + ')' };
    return { kind: 'network', where: '', text: 'could not reach the update server (' + c + ')' };
  }
  // Anything else: a message that runs past a line is a document, not an error.
  return { kind: null, where: '', text: raw.length > 200 ? raw.slice(0, 197) + '...' : raw };
}
/** Record an error in the one shape the interface reads. */
function noteError(err) {
  const e = readableError(err);
  state.lastError = e.text;
  state.lastErrorKind = e.kind;
  state.lastErrorWhere = e.where;
  return e;
}

async function check({ silent = true } = {}) {
  if (!state.enabled || !ensureUpdater()) {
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
      // Do not let a previous network/region classification relabel this new, distinct
      // failure when the native dialog asks localizedError() for its message.
      state.lastErrorKind = null;
      state.lastErrorWhere = '';
      state.lastError = 'the updater declined to run (is this a packaged build?)';
      log('checkForUpdates() returned null');
      if (!silent) {
        dialog.showMessageBox(win, {
          type: 'warning',
          title: local('Update check did not run', 'Проверка обновлений не запустилась'),
          message: localizedError(),
          buttons: ['OK'],
        });
      }
      return publicState();
    }
    log(`checkForUpdates() -> version ${r.updateInfo && r.updateInfo.version}`);
  } catch (err) {
    noteError(err);
    if (!silent) {
      dialog.showMessageBox(win, {
        type: 'warning',
        title: local('Could not check for updates', 'Не удалось проверить обновления'),
        message: localizedError(),
        detail: local(
          'Your work is unaffected. This is only the update check.',
          'Ваши изменения не затронуты — не удалась только проверка обновлений.'),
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
    noteError(err);
    send('update:state', publicState());
  }
  return publicState();
}

/**
 * Install and restart. Refuses while the app is mid-operation: quitAndInstall kills
 * the process, and this app may be holding a half-written coordination registry.
 */
async function install({ waitUntilReady = false } = {}) {
  if (!state.downloaded) return { ok: false, reason: 'nothing downloaded' };
  if (hasInstallReservation()) return { ok: false, reason: 'installing' };
  // WAIT for in-flight work instead of refusing. Git commands finish in seconds, and
  // "press Restart, get told no" is a far worse outcome than a two-second pause. Only
  // if something is STILL running after the deadline do we fall back to install-on-quit.
  const deadline = waitUntilReady ? Infinity : Date.now() + 25000;
  let waited = false;
  let reservation = null;
  while (Date.now() < deadline && !(reservation = acquireInstallReservation('auto-update'))) {
    waited = true;
    send('update:waiting', {});
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!reservation) {
    log('install deferred: a git operation was still running after 25s');
    await dialog.showMessageBox(win, {
      type: 'info',
      title: local('Still finishing a git operation', 'Завершается операция Git'),
      message: local(
        'The update will be installed when you close the app.',
        'Обновление установится после закрытия приложения.'),
      detail: local(
        'Nothing is lost - it is already downloaded.',
        'Ничего не потеряно — обновление уже загружено.'),
      buttons: ['OK'],
    });
    return { ok: false, reason: 'busy' };
  }
  if (waited) log('waited for a git operation to finish, installing now');
  // isSilent = true: run the NSIS installer without showing its window at all. The
  // visible installer during an UPDATE is pure noise - the user already said yes. More
  // importantly, beginAutoInstall waits for BrowserWindow `closed`: electron-updater
  // starts NSIS before it asks Electron to quit, so beforeunload must be settled first.
  setImmediate(() => beginAutoInstall(reservation));
  return { ok: true };
}

/** Reserve a normal app quit so electron-updater cannot interrupt an index mutation. */
function reserveForQuit() {
  return hasInstallReservation() || acquireInstallReservation();
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
}

/** Fallback for builds with no working feed: send the user somewhere useful. */
function openReleasesPage(url) {
  if (url) shell.openExternal(url);
}

module.exports = {
  setWindow,
  checkOnStartup,
  replay, init, check, download, install, stop, publicState, openReleasesPage, builds, installBuild,
  reserveForQuit, hasInstallReservation, cancelInstallReservation,
  readableError };
