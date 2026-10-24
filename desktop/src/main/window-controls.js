'use strict';

// Keep caption actions on the current trusted window. In particular, Close must
// use the normal beforeunload/closed lifecycle, never destroy() or app.exit().
const usesCustomControls = platform => platform === 'win32' || platform === 'linux';
function state(window, platform = process.platform) {
  const available = !!window && !window.isDestroyed();
  return {
    customControls: usesCustomControls(platform),
    available,
    maximized: available && window.isMaximized(),
    fullscreen: available && window.isFullScreen(),
    minimizable: available && window.isMinimizable(),
    maximizable: available && window.isMaximizable(),
    closable: available && window.isClosable(),
  };
}
function perform(window, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'action') ||
      !['minimize', 'maximize', 'close'].includes(payload.action)) {
    return { ok: false, error: 'Invalid window action' };
  }
  const current = state(window);
  if (!current.available) return { ok: false, error: 'Window is unavailable' };
  if (payload.action === 'minimize' && current.minimizable) window.minimize();
  else if (payload.action === 'maximize' && current.maximizable) {
    if (current.fullscreen) window.setFullScreen(false);
    else if (current.maximized) window.unmaximize();
    else window.maximize();
  } else if (payload.action === 'close' && current.closable) window.close();
  else return { ok: false, error: 'Window action is unavailable' };
  return { ok: true, data: state(window) };
}
module.exports = { usesCustomControls, state, perform };
