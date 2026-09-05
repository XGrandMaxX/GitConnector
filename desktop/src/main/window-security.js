'use strict';

// A repository preview is not a browser. Permission decisions remain explicit
// even if untrusted text finds a future HTML injection bug.
function secureWindow(webContents, rendererUrl) {
  const session = webContents.session;
  const mayWriteClipboard = (contents, permission, origin) =>
    contents === webContents && permission === 'clipboard-sanitized-write' &&
    webContents.getURL() === rendererUrl && (!origin || origin === rendererUrl || origin === 'file://');
  session.setPermissionCheckHandler((contents, permission, origin) =>
    mayWriteClipboard(contents, permission, origin));
  session.setPermissionRequestHandler((contents, permission, callback, details = {}) =>
    callback(mayWriteClipboard(contents, permission, details.requestingUrl)));
  // Navigation of subframes is covered separately from top-level will-navigate.
  webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame || event.url !== rendererUrl) event.preventDefault();
  });
  webContents.on('will-redirect', (event, url) => {
    if (url !== rendererUrl) event.preventDefault();
  });
}

module.exports = { secureWindow };
