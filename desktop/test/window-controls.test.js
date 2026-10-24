'use strict';
const assert = require('assert/strict');
const { usesCustomControls, state, perform } = require('../src/main/window-controls');
let count = 0;
const check = (ok, message) => { assert(ok, message); count++; };
for (const platform of ['win32', 'linux']) check(usesCustomControls(platform), platform + ' uses scalable controls');
check(!usesCustomControls('darwin'), 'macOS keeps its native frame');
const calls = [];
let destroyed = false, maximized = false, fullscreen = false, allowed = true;
const window = {
  isDestroyed: () => destroyed, isMaximized: () => maximized, isFullScreen: () => fullscreen,
  isMinimizable: () => allowed, isMaximizable: () => allowed, isClosable: () => allowed,
  minimize: () => calls.push('minimize'), maximize: () => { calls.push('maximize'); maximized = true; },
  unmaximize: () => { calls.push('unmaximize'); maximized = false; },
  setFullScreen: value => { calls.push('fullscreen:' + value); fullscreen = value; },
  close: () => calls.push('close'),
  destroy: () => { throw Error('Close must not destroy a window or bypass beforeunload'); },
};
check(state(window, 'win32').available && !state(window, 'darwin').customControls, 'state contains only current window capabilities');
for (const payload of [null, undefined, [], 'close', {}, {action:'destroy'}, {action:'close',id:2}, {action:['close']}, Object.create({action:'close'})]) {
  check(!perform(window, payload).ok, 'malformed/arbitrary actions are refused');
}
check(calls.length === 0, 'invalid requests have no side effects');
check(perform(window, {action:'minimize'}).ok && calls.at(-1) === 'minimize', 'minimize uses native lifecycle');
check(perform(window, {action:'maximize'}).data.maximized, 'maximize reports actual state');
check(!perform(window, {action:'maximize'}).data.maximized && calls.at(-1) === 'unmaximize', 'maximize toggles back to restore');
fullscreen = true;
check(!perform(window, {action:'maximize'}).data.fullscreen && calls.at(-1) === 'fullscreen:false', 'restore leaves full screen');
check(perform(window, {action:'close'}).ok && calls.at(-1) === 'close', 'close honors normal window events and vetoes');
allowed = false;
const before = calls.length;
for (const action of ['minimize', 'maximize', 'close']) check(!perform(window, {action}).ok, 'disabled capability is refused');
check(calls.length === before, 'disabled controls have no effects');
destroyed = true;
check(!state(window).available && !perform(window, {action:'close'}).ok, 'destroyed windows are harmless');
check(!state(null).available && !perform(null, {action:'minimize'}).ok, 'missing windows are harmless');
console.log(`ALL PASS: window controls ${count} checks`);
