'use strict';

// A normal Quit must honor the same write boundary as an update. The hard exit
// deadline belongs AFTER working-file writes, never around a receive/discard.
function createSafeQuit({ isBusy, reserve, release, retryQuit, onWait = () => {}, schedule = setTimeout, cancelTimer = clearTimeout }) {
  let timer = null, token = null, waiting = false;
  function cancel() {
    waiting = false;
    if (timer) cancelTimer(timer);
    timer = null;
    if (token) release(token);
    token = null;
  }
  function check() {
    timer = null;
    if (!waiting) return;
    if (!isBusy()) token = reserve();
    if (token) { waiting = false; retryQuit(); }
    else timer = schedule(check, 50);
  }
  function beforeQuit(event) {
    if (event.defaultPrevented || token) return;
    if (!isBusy()) token = reserve();
    if (token) return;
    event.preventDefault();
    if (waiting) return;
    waiting = true; onWait(); timer = schedule(check, 50);
  }
  return { beforeQuit, cancel };
}
module.exports = { createSafeQuit };
