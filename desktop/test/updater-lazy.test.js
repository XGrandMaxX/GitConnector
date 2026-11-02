'use strict';

const assert = require('assert/strict');
const Module = require('module');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

async function scenario({ token = 'gldt-test-only', publicUpdates = false, safeTransport = true, missingRuntime = false } = {}, test) {
  const events = [];
  const timers = [];
  const deliveries = [];
  const autoUpdater = new EventEmitter();
  autoUpdater.checkForUpdates = async () => {
    events.push('request');
    if (publicUpdates) assert.deepEqual(autoUpdater.requestHeaders, {});
    else assert.equal(autoUpdater.requestHeaders['DEPLOY-TOKEN'], token);
    assert.deepEqual(events.slice(0, 2), ['protect:DEPLOY-TOKEN', 'load']);
    assert.equal(autoUpdater.listenerCount('update-downloaded'), 1);
    autoUpdater.emit('checking-for-update');
    autoUpdater.emit('update-available', { version: '1.2.3', releaseNotesRu: 'Обновление' });
    return { updateInfo: { version: '1.2.3' } };
  };
  const window = () => ({
    isDestroyed: () => false,
    webContents: { isLoading: () => false, send: (...args) => deliveries.push(args) },
  });
  const originalLoad = Module._load;
  const originalRead = fs.readFileSync;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const updaterPath = require.resolve('../src/main/updater');
  let updater;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return {
        app: { getVersion: () => '1.0.0' },
        dialog: { showMessageBox: async () => ({ response: 0 }) },
        shell: { openExternal() {} },
      };
      if (request === 'electron-updater') {
        events.push('load');
        if (missingRuntime) throw new Error('stripped dependency');
        return { autoUpdater };
      }
      if (String(request).replace(/\\/g, '/').endsWith('/builder-util-runtime/out/httpExecutor.js')) {
        return safeTransport ? { addSensitiveRedirectHeader: (key) => events.push(`protect:${key}`) } : {};
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    fs.readFileSync = function (file, ...args) {
      if (String(file).endsWith(`${path.sep}update-config.json`)) return JSON.stringify({ readToken: token, publicUpdates });
      return originalRead.call(this, file, ...args);
    };
    global.setTimeout = (fn, ms) => {
      const timer = { fn, ms, cancelled: false, unref() {} };
      timers.push(timer);
      return timer;
    };
    global.clearTimeout = (timer) => { timer.cancelled = true; };
    delete require.cache[updaterPath];
    updater = require(updaterPath);
    assert.equal(events.length, 0, 'importing updater.js must not load the updater dependency tree');
    updater.init({ window: window() });
    assert.equal(events.length, 0, 'pre-paint init must only store lightweight settings');
    await test({ updater, events, timers, deliveries, autoUpdater, window });
  } finally {
    updater?.stop();
    Module._load = originalLoad;
    fs.readFileSync = originalRead;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    delete require.cache[updaterPath];
  }
}

(async () => {
  await scenario({}, async ({ updater, events, timers, deliveries, autoUpdater, window }) => {
    assert.equal(updater.publicState().enabled, true, 'configured builds keep the Check control enabled');
    updater.checkOnStartup();
    updater.checkOnStartup();
    assert.equal(events.length, 0, 'scheduling a post-load check must not import the runtime');
    assert.equal(timers.filter((timer) => timer.ms === 4000).length, 1);
    const currentWindow = window();
    updater.setWindow(currentWindow);
    timers.find((timer) => timer.ms === 4000).fn();
    await new Promise(setImmediate);
    assert.deepEqual(events, ['protect:DEPLOY-TOKEN', 'load', 'request']);
    assert.equal(updater.publicState().available.version, '1.2.3');
    assert(deliveries.some(([channel, value]) => channel === 'update:available' && value.releaseNotesRu === 'Обновление'));
    updater.init({ window: currentWindow, channel: 'beta' });
    await updater.check({ silent: false });
    assert.equal(events.filter((event) => event === 'load').length, 1);
    assert.equal(autoUpdater.listenerCount('update-downloaded'), 1);
    assert.equal(autoUpdater.listenerCount('error'), 1);
    assert.equal(autoUpdater.channel, 'beta');
    assert.equal(autoUpdater.autoDownload, false);
    assert.equal(autoUpdater.autoInstallOnAppQuit, false);
    assert.equal(autoUpdater.allowDowngrade, false);
    autoUpdater.emit('update-downloaded', { version: '1.2.3' });
    updater.replay();
    assert.equal(deliveries.at(-1)[0], 'update:downloaded');
  });
  await scenario({}, async ({ updater, events, timers }) => {
    updater.checkOnStartup();
    updater.stop();
    assert(timers.every((timer) => timer.cancelled), 'quit cancels startup and periodic imports');
    assert.equal(events.length, 0);
  });
  await scenario({}, async ({ updater, events }) => {
    await updater.check({ silent: false });
    assert.deepEqual(events, ['protect:DEPLOY-TOKEN', 'load', 'request'], 'manual Check initializes immediately');
  });
  await scenario({ token: '' }, async ({ updater, events }) => {
    await updater.check();
    assert.equal(updater.publicState().enabled, false);
    assert.equal(events.length, 0, 'tokenless builds never load the heavy dependency');
  });
  await scenario({ publicUpdates: true }, async ({ updater, events, autoUpdater }) => {
    assert.equal(updater.publicState().enabled, true, 'public builds work without a credential');
    await updater.check();
    assert.deepEqual(autoUpdater.requestHeaders, {}, 'a stray legacy credential is never sent by a public build');
    assert.deepEqual(events, ['protect:DEPLOY-TOKEN', 'load', 'request']);
  });
  await scenario({ safeTransport: false }, async ({ updater, events }) => {
    await updater.check();
    assert.equal(updater.publicState().enabled, false);
    assert.equal(events.length, 0, 'missing redirect protection fails before loading or requesting');
  });
  await scenario({ missingRuntime: true }, async ({ updater, events }) => {
    await updater.check();
    assert.equal(updater.publicState().enabled, false);
    assert(!events.includes('request'));
    assert.equal(updater.publicState().lastError, 'electron-updater is not available in this build');
  });
  console.log('ALL PASS: updater lazy startup, pre-request credentials, state/event order and shutdown');
})().catch((error) => { console.error(error); process.exitCode = 1; });
