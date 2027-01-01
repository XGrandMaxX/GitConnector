'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { trustedRendererEvent } = require('./ipc-security');
const { secureWindow } = require('./window-security');

function agreement(packaged, userData) {
  const source = packaged ? path.join(__dirname, 'terms.txt') : path.join(__dirname, '../../../LICENSE');
  const text = fs.readFileSync(source, 'utf8').replace(/\r\n/g, '\n');
  const version = /^Terms version ([\w.-]+)$/m.exec(text)?.[1];
  if (!version || !text.includes('THIRD-PARTY COMPONENTS')) throw new Error('Missing license text');
  const digest = crypto.createHash('sha256').update(text).digest('hex');
  const file = path.join(userData, 'terms-acceptance.json');
  let accepted = false;
  try {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    accepted = receipt.version === version && receipt.digest === digest &&
      typeof receipt.acceptedAt === 'string' && Number.isFinite(Date.parse(receipt.acceptedAt));
  } catch { /* First use or invalid receipt. */ }

  function accept() {
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version, digest, acceptedAt: new Date().toISOString() }),
      { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(tmp, file); }
    finally { try { fs.unlinkSync(tmp); } catch { /* moved */ } }
  }
  return { accepted, accept, text, version };
}

function openAgreement({ terms, icon, language, theme, proceed }) {
  const { BrowserWindow, ipcMain } = require('electron');
  const html = path.join(__dirname, '../renderer/terms.html');
  const url = pathToFileURL(html).href;
  const win = new BrowserWindow({
    title: 'GitConnector', width: 720, height: 744, minWidth: 410, minHeight: 435,
    show: false, icon, backgroundColor: theme === 'light' ? '#f6f8fb' : '#12171f',
    autoHideMenuBar: true, webPreferences: {
      preload: path.join(__dirname, '../preload/terms.js'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, partition: 'terms'
    }
  });
  win.removeMenu();
  const wc = win.webContents;
  secureWindow(wc, url);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', event => event.preventDefault());
  wc.on('will-attach-webview', event => event.preventDefault());
  const trusted = event => trustedRendererEvent(event, () => win, url);
  let delivered = false, finished = false;
  ipcMain.handle('terms:read', event => {
    if (!trusted(event)) return null;
    delivered = true;
    return { text: terms.text, version: terms.version, language, theme };
  });
  ipcMain.handle('terms:accept', (event, version) => {
    if (!trusted(event) || !delivered || finished || version !== terms.version) return false;
    try { terms.accept(); } catch { return false; }
    finished = true;
    setImmediate(() => proceed(true));
    return true;
  });
  win.once('closed', () => {
    ipcMain.removeHandler('terms:read');
    ipcMain.removeHandler('terms:accept');
    if (!finished) proceed(false);
  });
  wc.once('render-process-gone', () => { if (!win.isDestroyed()) win.destroy(); });
  win.once('ready-to-show', () => win.show());
  win.loadFile(html).catch(() => { if (!win.isDestroyed()) win.destroy(); });
  return win;
}

module.exports = { agreement, openAgreement };
