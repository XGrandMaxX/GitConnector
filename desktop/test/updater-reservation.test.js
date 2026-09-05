#!/usr/bin/env node
'use strict';

const { EventEmitter } = require('events');
const Module = require('module');
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function check(name, condition, detail = '') {
  if (condition) { pass++; console.log('  ✓ ' + name); }
  else {
    fail++;
    console.log('  ✗ ' + name + (detail ? ` (${detail})` : ''));
  }
}

class MockAutoUpdater extends EventEmitter {
  constructor() {
    super();
    this.quitCalls = 0;
  }
  quitAndInstall() { this.quitCalls++; }
  async checkForUpdates() { return { updateInfo: { version: '9.9.9' } }; }
  async downloadUpdate() { return []; }
}

(async () => {
  console.log('\n[updater shutdown reservation]');
  const autoUpdater = new MockAutoUpdater();
  const app = new EventEmitter();
  app.getVersion = () => '1.0.0';
  app.getPath = () => process.cwd();
  app.quit = () => {};
  const electron = {
    app,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    shell: { openExternal: async () => {} },
  };

  const originalLoad = Module._load;
  const originalReadFileSync = fs.readFileSync;
  const originalSetTimeout = global.setTimeout;
  const watchdogs = [];
  let updater;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return electron;
      if (request === 'electron-updater') return { autoUpdater };
      return originalLoad.call(this, request, parent, isMain);
    };
    fs.readFileSync = function (file, ...args) {
      if (String(file).endsWith(`${path.sep}update-config.json`)) {
        return JSON.stringify({ readToken: 'gldt-test-fixture' });
      }
      return originalReadFileSync.call(this, file, ...args);
    };
    const updaterPath = require.resolve('../src/main/updater');
    delete require.cache[updaterPath];
    updater = require(updaterPath);
    let gateOpen = true;
    let tokenNumber = 0;
    const released = [];
    const window = new EventEmitter();
    window.isDestroyed = () => false;
    window.webContents = { isLoading: () => false, send: () => {} };
    window.closeCalls = 0;
    // BrowserWindow emits `closed` only after beforeunload has accepted closing. Keep it
    // manual so this test can exercise both “Stay” and “Leave” outcomes.
    window.close = () => { window.closeCalls++; };
    updater.init({
      window,
      reserveQuit: () => gateOpen ? { id: ++tokenNumber } : null,
      releaseQuit: (token) => { released.push(token); return true; },
    });
    // The runtime deliberately stays unloaded until the first post-paint/user check.
    await updater.check();
    const { HttpExecutor } = require('builder-util-runtime');
    const redirected = HttpExecutor.prepareRedirectUrlOptions('https://storage.example/file', {
      protocol: 'https:', hostname: 'gitlab.com', path: '/package',
      headers: { 'DEPLOY-TOKEN': 'test-only', Authorization: 'test-only', 'user-agent': 'GitConnector' },
    });
    check('updater strips its custom deploy credential on cross-origin redirects',
      !redirected.headers['DEPLOY-TOKEN'] && !redirected.headers.Authorization &&
      redirected.headers['user-agent'] === 'GitConnector');
    fs.readFileSync = originalReadFileSync;
    Module._load = originalLoad;
    global.setTimeout = function (fn, ms, ...args) {
      if (ms === 5000) {
        watchdogs.push(() => fn(...args));
        return { unref() {} };
      }
      return originalSetTimeout(fn, ms, ...args);
    };

    autoUpdater.emit('update-downloaded', { version: '1.1.0' });
    const first = await updater.install();
    await new Promise((resolve) => setImmediate(resolve));
    check('Restart reserves shutdown and asks the renderer to close first',
      first.ok === true && updater.hasInstallReservation() && window.closeCalls === 1 &&
      autoUpdater.quitCalls === 0);

    autoUpdater.emit('error', new Error('an unrelated update check failed'));
    check('an unrelated updater error cannot release an install reservation',
      updater.hasInstallReservation() && released.length === 0);

    check('a cancelled unload explicitly releases its reservation',
      updater.cancelInstallReservation('test kept unsaved edits') === true &&
      !updater.hasInstallReservation() && released.length === 1);
    window.emit('closed');
    check('choosing Stay prevents the native updater from launching later',
      autoUpdater.quitCalls === 0);

    // The before-quit path uses an unbounded wait: the original quit remains pending until
    // the current mutation finishes, rather than disappearing at the Restart button's 25s.
    gateOpen = false;
    const waiting = updater.install({ waitUntilReady: true });
    setTimeout(() => { gateOpen = true; }, 30);
    const resumed = await waiting;
    await new Promise((resolve) => setImmediate(resolve));
    check('quit-triggered install resumes when the mutation gate becomes free',
      resumed.ok === true && updater.hasInstallReservation() && window.closeCalls === 2 &&
      autoUpdater.quitCalls === 0);
    window.emit('closed');
    check('the native updater starts only after BrowserWindow emitted closed',
      autoUpdater.quitCalls === 1 && watchdogs.length === 1);

    updater.cancelInstallReservation('test replaces stalled attempt');
    const replacement = await updater.install();
    await new Promise((resolve) => setImmediate(resolve));
    window.emit('closed');
    check('a replacement install owns a distinct reservation',
      replacement.ok === true && updater.hasInstallReservation() && autoUpdater.quitCalls === 2);
    watchdogs[0]();
    check('an old cancelled attempt watchdog cannot release a newer reservation',
      updater.hasInstallReservation() && released.length === 2);
    updater.cancelInstallReservation('test cleanup');

    const mainSource = originalReadFileSync(
      path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    check('unsaved-editor cancellation is wired to release the updater gate',
      /will-prevent-unload[\s\S]*updater\.cancelInstallReservation/.test(mainSource));
    check('before-quit uses the wait-until-ready install path',
      /updater\.install\(\{ waitUntilReady: true \}\)/.test(mainSource));
  } finally {
    fs.readFileSync = originalReadFileSync;
    Module._load = originalLoad;
    global.setTimeout = originalSetTimeout;
    if (updater) {
      try { updater.cancelInstallReservation('test cleanup'); } catch { /* not initialised */ }
      try { updater.stop(); } catch { /* not initialised */ }
    }
  }

  console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'}: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
