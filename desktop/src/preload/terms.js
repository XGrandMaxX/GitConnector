'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('agreement', {
  read: () => ipcRenderer.invoke('terms:read'),
  accept: version => ipcRenderer.invoke('terms:accept', version)
});
