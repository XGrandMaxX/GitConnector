'use strict';

/**
 * Preload - the only bridge between the sandboxed renderer and the main process.
 * Exposes a minimal, explicit API over contextBridge (no Node in the renderer).
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // Request/response to a main-process handler. Returns { ok, data } | { ok:false, error }.
  invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),

  // Pick a folder via the native dialog.
  pickFolder: () => ipcRenderer.invoke('app:pickFolder'),
  pollNow: () => ipcRenderer.send('app:pollNow'),

  // Tell main which repo is active (drives background polling).
  setActiveRepo: (repo) => ipcRenderer.send('app:setActiveRepo', repo),

  // Subscribe to main-process events (e.g. background lock updates).
  on: (channel, cb) => {
    const allowed = ['repo:changed', 'update:available', 'update:downloaded', 'update:progress', 'update:state', 'update:waiting'];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_e, data) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
});
