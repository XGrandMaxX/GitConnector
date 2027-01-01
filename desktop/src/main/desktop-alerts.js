'use strict';

const path = require('path');
const { Notification, WebContentsView } = require('electron');

// The main window is destroyed on close-to-tray. Only start a temporary,
// sandboxed audio page if there is no renderer available to play the chime.
function createDesktopAlerts({ getWindow, settings, showWindow, icon }) {
  let player, lastChime = 0, lastTest = 0, disposed = false;
  const active = new Set();

  function chime() {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed() &&
        !win.webContents.isLoadingMainFrame() && !win.webContents.isCrashed()) {
      win.webContents.send('app:notificationSound');
      return;
    }
    if (player) return;
    const view = new WebContentsView({webPreferences:{
      sandbox:true, nodeIntegration:false, contextIsolation:true, autoplayPolicy:'no-user-gesture-required',
    }});
    player = view;
    const contents = view.webContents;
    const cleanup = () => {
      clearTimeout(timeout);
      if (player === view) player = null;
      if (!contents.isDestroyed()) contents.close();
    };
    const timeout = setTimeout(cleanup, 4000);
    timeout.unref();
    contents.setWindowOpenHandler(() => ({action:'deny'}));
    contents.on('will-navigate', event => event.preventDefault());
    contents.once('destroyed', () => {
      clearTimeout(timeout);
      if (player === view) player = null;
    });
    contents.on('audio-state-changed', event => {
      if (!event.audible) cleanup();
    });
    contents.loadFile(path.join(__dirname,'..','renderer','notification-chime.html')).catch(cleanup);
  }

  function send(title, body, sound, test = false) {
    return new Promise(resolve => {
      if (disposed || !Notification.isSupported()) return resolve('unsupported');
      const toast = new Notification({title,body,icon,silent:true});
      // Keep native notifications alive through delivery, even without a window.
      active.add(toast);
      const release = () => { clearTimeout(retire); active.delete(toast); };
      const retire = setTimeout(release, 60000);
      retire.unref();
      const deadline = setTimeout(() => resolve('unknown'), 5000);
      deadline.unref();
      toast.once('click', () => { if (!disposed) showWindow(); });
      toast.once('close', release);
      toast.once('failed', () => {
        clearTimeout(deadline);
        release();
        resolve('failed');
      });
      toast.once('show', () => {
        clearTimeout(deadline);
        resolve('sent');
        if (!disposed && sound && (test || Date.now()-lastChime >= 5000)) {
          lastChime = Date.now();
          try { chime(); } catch { /* Audio is optional. */ }
        }
      });
      toast.show();
    }).catch(() => 'failed');
  }

  function notify(title,body) {
    const cfg = settings();
    if (!cfg.notifications || cfg.offlineMode) return;
    return send(title,body,cfg.notificationOptions.sound);
  }

  function test(options) {
    if (Date.now()-lastTest < 5000) return 'busy';
    lastTest = Date.now();
    const ru = options?.language === 'ru';
    return send(ru ? 'GitConnector · Проверка уведомлений' : 'GitConnector · Notification test',
      ru ? 'Пример · DemoGame — новые коммиты на сервере. Ветка origin/main.'
         : 'Example · DemoGame — new commits on the server. Branch origin/main.',
      options?.sound === true, true);
  }

  return { notify, test, dispose() {
    disposed = true;
    if (player && !player.webContents.isDestroyed()) player.webContents.close();
    active.clear();
  }};
}

module.exports = {createDesktopAlerts};
