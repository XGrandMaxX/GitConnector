'use strict';

/**
 * Preload - the only bridge between the sandboxed renderer and the main process.
 * Exposes a minimal, explicit API over contextBridge (no Node in the renderer).
 */

const { contextBridge, ipcRenderer, webFrame } = require('electron');

// This is a capability list, not a channel pass-through. A compromised renderer cannot
// reach a newly added or Electron-internal handler merely by knowing its string name.
const INVOKE_CHANNELS = new Set([
  'agents:install', 'agents:status', 'agents:check', 'agents:uninstall', 'ai:usage',
  'app:avatars', 'app:getSettings', 'app:openExternal', 'app:readFile', 'app:reveal', 'app:testNotification',
  'app:setSettings', 'app:textScale', 'app:version', 'app:whatsNew', 'app:windowState', 'app:windowAction',
  'claude:install', 'claude:status', 'claude:uninstall',
  'git:addRemote', 'git:aheadBehind', 'git:apply', 'git:applyLines', 'git:blobBase64',
  'git:authenticate', 'git:authenticationTarget', 'git:cancelAuthentication', 'repo:describe',
  'git:branchInfo', 'git:branches', 'git:cancelWorkingSymbol', 'git:checkout',
  'git:checkoutRemote', 'git:checkoutCommit', 'git:returnFromCommit', 'git:commitView',
  'git:pendingOperation', 'git:continueOperation', 'git:abortOperation', 'git:restoreParked', 'git:headPushed', 'git:commit', 'git:commitDetail', 'git:commitFileDiff',
  'git:commitFiles', 'git:conflictInfo', 'git:createBranch', 'git:deleteBranch',
  'git:deleteRemoteBranch', 'git:diff', 'git:discard', 'git:fetch', 'git:fileAtCommit',
  'git:findWorkingSymbol', 'git:fullFile', 'git:lockedFileDiff', 'git:log', 'git:pull',
  'git:push', 'git:inspectLargePush', 'git:prepareLargePush', 'git:readWorkingFile', 'git:recoverIndexLock', 'git:remoteBranches',
  'git:remoteHasRegistry', 'git:remoteInfo', 'git:remotes', 'git:renameBranch',
  'git:resolveConflict', 'git:run', 'git:setRemoteUrl', 'git:stage', 'git:stashConflicts',
  'git:stashDrop', 'git:stashList', 'git:stashPush', 'git:stashRestore', 'git:stashes',
  'git:status', 'git:statusAndBranch', 'git:subjects', 'git:tags', 'git:testRemote', 'git:treeFiles',
  'git:undoDiscard', 'git:unstage', 'git:wipRead', 'preview:close', 'git:writeWorkingFile', 'git:stopOperation',
  'hidden:hide', 'hidden:ignore', 'hidden:info', 'hidden:list', 'hidden:read',
  'hidden:remove', 'hidden:unhide',
  'hooks:autoInstall', 'hooks:install', 'hooks:optOut', 'hooks:status', 'hooks:uninstall',
  'lock:announceRemoteMove', 'lock:autoClaim', 'lock:claim', 'lock:clearRemoteMove',
  'lock:dequeue', 'lock:enqueue', 'lock:forceRelease', 'lock:forceReleaseOwner',
  'team:gitlabState', 'team:gitlabConnect', 'team:gitlabReuse', 'team:gitlabDisconnect', 'team:gitlabLink',
  'profile:state', 'profile:save', 'profile:resolve', 'profile:image',
  'account:describe', 'account:state', 'account:begin', 'account:poll', 'account:cancel', 'account:disconnect',
  'team:gitlabPrepare', 'team:gitlabConfirm', 'team:gitlabRemove', 'team:gitlabRetry',
  'lock:getConfig', 'lock:handoff', 'lock:handoffPreview', 'lock:handoffSend',
  'lock:incoming', 'lock:init', 'lock:map', 'lock:receive', 'lock:release',
  'lock:renameOwner', 'lock:profile', 'lock:rulesGet', 'lock:rulesSet', 'lock:setConfig',
  'lock:setIntegrationBranch', 'lock:summary', 'lock:sync', 'lock:undoReceive',
  'repo:forecast', 'repo:localOverview', 'repo:overview', 'repo:fileTimes', 'repo:changeSizes',
  'repo:aiHints', 'repo:hintPreview', 'lock:teamHints', 'lock:shareHint',
  'repos:add', 'repos:importFork', 'repos:list', 'repos:radar', 'repos:readFork',
  'repos:remove', 'repos:reorder', 'repos:clone', 'repos:cancelClone', 'repos:connect', 'repos:cancelConnect', 'repos:connectApply', 'repos:connectFile',
  'update:builds', 'update:check', 'update:download', 'update:install',
  'update:installBuild', 'update:state',
]);
const EVENT_CHANNELS = new Set([
  'app:notificationSound',
  'app:visibility', 'app:windowState', 'repos:cloneProgress', 'repos:connectProgress',
  'coord:pushRefused', 'git:stageProgress', 'git:operationState', 'repo:changed', 'update:available', 'update:downloaded',
  'update:progress', 'update:state', 'update:waiting',
]);

function invoke(channel, payload) {
  if (!INVOKE_CHANNELS.has(channel)) {
    return Promise.reject(new Error(`IPC channel is not available: ${String(channel)}`));
  }
  return ipcRenderer.invoke(channel, payload);
}

contextBridge.exposeInMainWorld('api', Object.freeze({
  customWindowControls: process.platform === 'win32' || process.platform === 'linux',
  // Request/response to an explicitly allowed main-process handler.
  invoke,

  // Renderer-local, synchronous zoom: CSS compensation and Chromium scale change
  // in the same frame, rather than in two separate main-process IPC turns.
  setTextScale: (percent) => {
    if (typeof percent !== 'number' || !Number.isFinite(percent)) return false;
    const n = Math.max(60, Math.min(120, percent));
    const zoom = Math.max(25, n) / 100;
    const style = document.documentElement.style;
    style.setProperty('--fs', '1');
    style.setProperty('--ui-scale', String(zoom));
    style.setProperty('--zoom-inverse', String(100 / n));
    style.setProperty('--shell-scale', String(n / 100 / zoom));
    webFrame.setZoomFactor(zoom);
    return true;
  },

  // Pick a folder via the native dialog.
  pickFolder: () => ipcRenderer.invoke('app:pickFolder'),
  pollNow: () => ipcRenderer.send('app:pollNow'),

  // Tell main which repo is active (drives background polling).
  setActiveRepo: (repo) => ipcRenderer.send('app:setActiveRepo', repo),

  // Subscribe to main-process events (e.g. background lock updates).
  on: (channel, cb) => {
    if (!EVENT_CHANNELS.has(channel) || typeof cb !== 'function') return () => {};
    const listener = (_e, data) => cb(data);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },
}));
