#!/usr/bin/env node
'use strict';

/**
 * Runtime smoke test over the BUILT renderer.
 *
 * This is what replaces "install it and click around". That human step is exactly how
 * 0.4.8 shipped: every row of Local Changes rendered the word "false", and whoever ran
 * the check happened to have no local changes at that moment, so the list was empty and
 * there was nothing to notice. A machine does not get to be unlucky that way - this test
 * always has changes to show, and always looks.
 *
 * It runs against build/stage, i.e. the OBFUSCATED sources that actually ship, so it also
 * catches an obfuscation pass that breaks the renderer. window.api is stubbed, so no git
 * repository, no network and no installer are involved.
 *
 * Run: node test/smoke.js      (re-spawns itself under Electron)
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const STAGE = path.join(DESKTOP, 'build', 'stage', 'src', 'renderer');
const SRC = path.join(DESKTOP, 'src', 'renderer');
const scrollFixture = require('./renderer-scroll-fixture');
const bulkFixture = require('./renderer-bulk-fixture');
const toastFixture = require('./renderer-toast-fixture');
const changeToolsFixture = require('./renderer-change-tools-fixture');
const indexProgressFixture = require('./renderer-index-progress-fixture');
const settingsLayoutFixture = require('./renderer-settings-layout-fixture');
const statusUxFixture = require('./renderer-status-ux-fixture');
const appearanceFixture = require('./renderer-appearance-fixture');
const teamFixture = require('./renderer-team-fixture');
const deliveryFixture = require('./renderer-delivery-fixture');
const profileFixture = require('./renderer-profile-fixture');
const markerFixture = require('./renderer-conflict-markers-fixture');
const discardSafetyFixture = require('./renderer-discard-safety-fixture');
const cloneFixture = require('./renderer-clone-fixture');
const livePreviewFixture = require('./renderer-live-preview-fixture');

// ---------------------------------------------------------------------------
// Parent: pick the renderer to test, then re-run under Electron.
// ---------------------------------------------------------------------------
if (!process.versions.electron) {
  // `--source` is useful while developing: an existing stage intentionally represents the
  // last built release and may not contain the source change being verified yet.
  const sourceOnly = process.argv.includes('--source');
  const useStage = !sourceOnly && fs.existsSync(path.join(STAGE, 'index.html'));
  if (!useStage) {
    console.log(sourceOnly
      ? '  · --source requested - testing src/renderer'
      : '  · build/stage not found - testing src/renderer instead');
    if (!sourceOnly) console.log('    (run `node build/stage.js` first to test what actually ships)');
  }
  const electron = require('electron'); // resolves to the executable path
  // Software rendering keeps this UI test deterministic on headless/restricted Windows
  // hosts where Chromium cannot start its GPU cache or D3D helper process.
  const smokeRoot = fs.mkdtempSync(path.join(DESKTOP, 'build', 'smoke-electron-'));
  let status = 1;
  try {
    const r = spawnSync(electron, ['--disable-gpu', __filename, useStage ? STAGE : SRC], {
      stdio: 'inherit',
      // Keep Chromium cache, spellcheck and preload data together. Restricted Windows
      // runners may otherwise create garbled fallback directories in the repository cwd.
      env: {
        ...process.env,
        ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
        GC_SMOKE_ROOT: smokeRoot,
        GC_RENDERER_AUDIT_ONLY: process.argv.includes('--audit') ? '1' : '',
        GC_RENDERER_SCROLL_ONLY: process.argv.includes('--scroll') ? '1' : '',
        GC_RENDERER_TOAST_ONLY: process.argv.includes('--toasts') ? '1' : '',
        GC_RENDERER_TOAST_CAPTURE: process.argv.includes('--capture-toasts') ? '1' : '',
        GC_RENDERER_PROGRESS_ONLY: process.argv.includes('--progress') ? '1' : '',
        GC_RENDERER_PROGRESS_CAPTURE: process.argv.includes('--capture-progress') ? '1' : '',
        GC_RENDERER_STATUS_UX_ONLY: process.argv.includes('--status-ux') ? '1' : '',
        GC_RENDERER_CLONE_ONLY: process.argv.includes('--clone') ? '1' : '',
        GC_RENDERER_STATUS_UX_CAPTURE: process.argv.includes('--capture-status-ux') ? '1' : '',
        APPDATA: smokeRoot,
        LOCALAPPDATA: smokeRoot,
        TEMP: smokeRoot,
        TMP: smokeRoot,
      },
    });
    status = r.status === null ? 1 : r.status;
  } finally {
    // The parent owns cleanup after every Electron child and file handle has exited.
    try { fs.rmSync(smokeRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  process.exit(status);
}

// ---------------------------------------------------------------------------
// Child: drive the renderer.
// ---------------------------------------------------------------------------
const { app, BrowserWindow } = require('electron');
const RENDERER = process.argv[process.argv.length - 1];
// Chromium's default cache lives under AppData and its GPU helper needs D3D. Neither is
// guaranteed in a restricted Windows CI session, and neither is relevant to DOM behaviour.
// Keep the harness inside the workspace. Restricted Windows runners can launch Electron
// while denying its child renderer access to the parent user's global %TEMP%; putting the
// preload there makes a healthy build fail before app.js runs.
const PARENT_SMOKE_ROOT = String(process.env.GC_SMOKE_ROOT || '');
const SMOKE_ROOT = PARENT_SMOKE_ROOT || fs.mkdtempSync(path.join(DESKTOP, 'build', 'smoke-electron-'));
const SMOKE_USER_DATA = path.join(SMOKE_ROOT, 'user-data');
fs.mkdirSync(SMOKE_USER_DATA, { recursive: true });
app.setPath('userData', SMOKE_USER_DATA);
app.setPath('sessionData', path.join(SMOKE_ROOT, 'session-data'));
app.setPath('logs', path.join(SMOKE_ROOT, 'logs'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('js-flags', '--expose-gc');
app.commandLine.appendSwitch('enable-precise-memory-info');
app.on('will-quit', () => {
  // A direct `electron test/smoke.js` has no parent to clean it. Normal npm/ship runs do,
  // and wait until the renderer and Chromium helpers have released every file first.
  if (!PARENT_SMOKE_ROOT) {
    try { fs.rmSync(SMOKE_ROOT, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

let PASS = 0;
let FAIL = 0;
const fails = [];

function checkRendererAudit(out) {
  check('large Stage refresh reuses 2,999 unchanged rows', out.treeCorrect && out.treeRetainsUnchanged && out.treeReused === 2999);
  check('reused rows still update status, locks, collapse and expand correctly',
    out.reusedRowsUpdateStatus && out.reusedRowsUpdateLocks && out.collapsedRowsReleased && out.expandedRowsRestored);
  check('repository and owner quotes cannot inject HTML attributes', out.attributeSafe && out.statusCodeSafe);
  check('generated diff lines retain all text with bounded syntax DOM', out.diffTextComplete && out.diffNodes <= 2000);
  check('ordinary code retains syntax colors and Ctrl+click symbols', out.normalCodeStillColored);
  check('large teammate diffs have an explicit preview ceiling', out.splitDiffBounded);
  check('avatar memory is bounded, host provenance retained and remote/SVG payloads refused',
    out.avatarMemoryBounded && out.avatarUnsafeRejected && out.avatarRepoScoped);
  check('late previews cannot overwrite another repository', out.staleConflictIgnored && out.staleBinaryIgnored && out.staleFullFileIgnored);
  check('reverse replies for the same file preserve the latest diff and Stage-lines patch', out.staleSameFileDiffIgnored);
  check('A-to-B-to-A navigation rejects superseded diffs and preserves the hunk repository', out.staleReturningDiffIgnored && out.hunkRepoCaptured);
  check('repeated Stage/Unstage releases detached rows and does not grow heap',
    out.rowCacheBounded && Number.isFinite(out.heapGrowthBytes) && out.heapGrowthBytes < 8 * 1024 * 1024,
    JSON.stringify({ heapGrowthBytes: out.heapGrowthBytes }));
  check('closing the last repository releases history and file DOM', out.closedRepoReleased);
}
function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}

/**
 * The preload body. window.api must exist BEFORE app.js runs, so it goes through the
 * same mechanism the real app uses rather than an injection that would race it.
 */
const PRELOAD = `
'use strict';
const { contextBridge, webFrame } = require('electron');
const CANNED = {
  'app:getSettings': { theme: 'dark', username: 'dev', notifications: true, autoStart: true, stageMoveHighlight: true, installId: 'x', layout: ${JSON.stringify(process.env.GC_RENDERER_COMMIT_DOCK === 'right' ? {commitDock:'right',commitOrder:'description-first'} : {})} },
  'repos:list': [],
  'claude:status': { installed: true },
  'app:version': '0.0.0-test',
  'app:windowState': { customControls:true, available:true, maximized:false, fullscreen:false, minimizable:true, maximizable:true, closable:true },
  'update:state': { enabled: false, log: [] },
  'update:builds': { ok: true, current: '0.17.2', builds: [
    { version: '0.18.0-beta.1', channel: 'beta', file: 'GitConnector-Setup-0.18.0-beta.1.exe', size: 9 },
    { version: '0.17.2', channel: 'stable', file: 'GitConnector-Setup-0.17.2.exe', size: 9 },
    { version: '0.17.0', channel: 'stable', file: 'GitConnector-Setup-0.17.0.exe', size: 9 },
  ] },
  'git:diff': { text: '', staged: false },
  'git:readWorkingFile': { editable: true, text: 'public class Arena\\n{\\n  int speed = 10;\\n  void Tick()\\n  {\\n    DeathRoutine();\\n  }\\n  private void DeathRoutine()\\n  {\\n    int value = 42;\\n  }\\n}\\n', snapshot: 'sha256:before', size: 156, encoding: 'utf8', eol: '\\n', finalNewline: true, lines: 12 },
  'git:writeWorkingFile': { ok: true, written: true, snapshot: 'sha256:after', size: 43, encoding: 'utf8', eol: '\\n' },
  'git:findWorkingSymbol': { ok: true, matches: [{ file: 'Assets/_Project/Develop/Scripts/Core/Game/SanctumScene/ArenaChoiceCardView.cs', line: 8, column: 16, preview: 'private void DeathRoutine()' }], scanned: 1, limited: false },
  'git:recoverIndexLock': { ok: true, removed: true, state: 'quarantined' },
  'git:stage': { ok: true, staged: 1, blocked: [] },
  'git:unstage': { ok: true },
  'git:push': { ok: true, mrUrl: '' },
  'git:inspectLargePush': {ok:true,count:0},
  'git:prepareLargePush': {ok:true,prepared:true},
  'git:pull': { ok: true },
  'git:fetch': { ok: true },
  'git:commit': { ok: true },
  'git:branches': {
    local: [{ name: 'dev', current: true, upstream: 'origin/dev' }],
    remote: [{ name: 'origin/dev' }, { name: 'origin/main' }],
    pushRemotes: [{name: 'origin', url:'https://gitlab.example.test/team/demo.git'}],
  },
  'git:remotes': ['origin', 'other'],
  'git:remoteBranches': ['dev', 'main'],
  'git:remoteInfo': [{ name: 'origin', url: 'https://gitlab.com/ashen-depths/ashen-swarm.git' }],
  'git:aheadBehind': { ref: 'origin/dev', behind: 3, ahead: 2 },
  'git:stashPush': { ok: true, sha: 'abc1234' },
  'git:stashConflicts': [],
  'git:stashList': [
    { sha: 'aaaa111', ref: 'stash@{0}', subject: 'GitConnector: Assets/Scenes/UI/MainMenu.unity',
      at: 0, files: ['Assets/Scenes/UI/MainMenu.unity'], ours: true },
    { sha: 'bbbb222', ref: 'stash@{1}', subject: 'On dev: WIP', at: 0,
      files: ['a.txt', 'b.txt'], ours: false },
  ],
  'repo:overview': { refsSig: 'x', status: { staged: [], unstaged: [], untracked: [], conflicted: [] }, locks: {}, branch: { branch: 'dev', ahead: 0, behind: 0, upstream: null }, coordination: { initialized: false, mine: [], others: [], queue: [] } },
  // 72 M of a 100 M ceiling: inside the amber band, so the colour thresholds get exercised.
  // Claude connected, Codex present but not yet connected - the state the picker exists for.
  'agents:status': [
    { id: 'claude', label: 'Claude Code', installed: true, detected: true },
    { id: 'codex', label: 'Codex (ChatGPT)', installed: false, detected: true },
  ],
  // This repository only - week and five are this repo's own spend, no account total.
  'ai:usage': { connectors: [{ id: 'claude', label: 'Claude Code', ok: true,
    week: { fresh: 40_000_000, cached: 1_050_000_000, out: 2_000_000, write: 30_000_000 },
    five: { fresh: 3_000_000, cached: 90_000_000, out: 200_000, write: 2_500_000 }, resetAt: 0, nextResetAt: 0, now: 0 }] },
};
// The REAL baked changelog, not a fixture: the point of this check is that what the build
// produced renders, so a hand-written stub would test nothing.
try {
  CANNED['app:whatsNew'] = {
    current: '0.0.0-test',
    versions: JSON.parse(require('fs').readFileSync(__WHATSNEW__, 'utf8')),
  };
} catch (e) {
  CANNED['app:whatsNew'] = { current: '0.0.0-test', versions: [] };
}
// One synthetic version with a highlight, so the band is exercised whatever the real
// changelog happens to contain right now - the last five versions may carry none.
CANNED['app:whatsNew'].versions = [{
  version: '9.9.9',
  items: [
    { title: 'Something got faster', body: 'measured', highlight: true },
    { title: 'Something got fixed', body: 'also measured', highlight: false },
  ],
  itemsRu: [
    { title: 'Что-то стало быстрее', body: 'это измерено', highlight: true },
    { title: 'Что-то исправлено', body: 'это тоже проверено', highlight: false },
  ],
}, {
  // A prerelease alongside it: the panel has to mark this one and leave 9.9.9 alone.
  version: '9.9.0-beta.1',
  items: [{ title: 'Something untested', body: 'shipped as a beta', highlight: false }],
  itemsRu: [{ title: 'Что-то ещё не обкатано', body: 'выпущено как beta', highlight: false }],
}].concat(CANNED['app:whatsNew'].versions || []);
// One transparent pixel: enough to prove a real picture replaces the initial.
CANNED['app:avatars'] = {
  'grandmax@example.com': 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
};
let syncCalls = 0;
let cloneReply = {ok:false,errorCode:'CANCELLED'}, cloneResolve = null, clonePayloads = [], cloneCancelled = [];
let fullFileCalls = 0;
let stageCalls = 0;
let unstageCalls = 0;
let stashPushCalls = 0;
let pollNowCalls = 0;
let installBuildCalls = 0; let lastInstallFile = null;
let lastStashFiles = null;
let setRemoteUrlCalls = [];
let readFileCalls = [];
let pushCalls = [];
let pullCalls = [];
let pullResults = [];
let openExternalCalls = [];
let openExternalFailure = false;
let workingFileReads = [];
let workingFileWrites = [];
let workingSymbolCalls = [];
let indexLockRecoveryCalls = [];
const eventListeners = new Map();
const windowControlCalls = [];
let stageDelay = 0;
let profileSaveDelay = 0;
let unstageDelay = 0;
let modelReadFailure = null;
let modelReadFailureChannel = 'git:status';
let overviewDelay = 0, historyDelay = 0;
// A 1x1 png, so a preview has something real to paint.
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
contextBridge.exposeInMainWorld('probe', {
  setCloneReply: reply => { cloneReply=reply; },
  clonePayloads: () => clonePayloads.slice(),
  cloneCancelled: () => cloneCancelled.slice(),
  finishClone: reply => { const resolve=cloneResolve;cloneResolve=null;resolve?.({ok:true,data:reply}); },
  windowControlCalls: () => windowControlCalls.slice(),
  resetWindowControlCalls: () => { windowControlCalls.length = 0; },
  setProfileReply: (state, resolved) => { CANNED['profile:state'] = state; CANNED['profile:resolve'] = resolved; CANNED['team:gitlabState'] = state; CANNED['account:state'] = state; },
  setProfileSaveDelay: ms => { profileSaveDelay = Math.max(0, Number(ms) || 0); },
  setModelReadFailure: (failure, channel = 'git:status') => { modelReadFailure = failure; modelReadFailureChannel = channel; },
  syncCalls: () => syncCalls,
  resetSyncCalls: () => { syncCalls = 0; },
  fullFileCalls: () => fullFileCalls,
  stageCalls: () => stageCalls,
  unstageCalls: () => unstageCalls,
  stashPushCalls: () => stashPushCalls,
  pollNowCalls: () => pollNowCalls,
  installBuildCalls: () => installBuildCalls,
  resetInstallBuild: () => { installBuildCalls = 0; },
  resetUnstageCalls: () => { unstageCalls = 0; },
  setStageResult: (result) => { CANNED['git:stage'] = result; },
  setStageDelay: (ms) => { stageDelay = Math.max(0, Number(ms) || 0); },
  setUnstageDelay: (ms) => { unstageDelay = Math.max(0, Number(ms) || 0); },
  setUnstageResult: (result) => { CANNED['git:unstage'] = result; },
  setIndexLockRecoveryResult: (result) => { CANNED['git:recoverIndexLock'] = result; },
  indexLockRecoveryCalls: () => indexLockRecoveryCalls.slice(),
  resetIndexLockRecovery: () => { indexLockRecoveryCalls = []; },
  setLocalOverview: (result) => { CANNED['repo:localOverview'] = result; },
  setStatusAndBranch: (result) => { CANNED['git:statusAndBranch'] = result; },
  setFullFile: (d) => { CANNED['git:fullFile'] = d; },
  // window.api is an immutable contextBridge proxy, so a test cannot spy on it - the stub
  // records what it needs and hands it back through here.
  setRemoteUrlCalls: () => setRemoteUrlCalls.slice(),
  readFileCalls: () => readFileCalls.slice(),
  resetReadFileCalls: () => { readFileCalls = []; },
  resetSetRemoteUrlCalls: () => { setRemoteUrlCalls = []; },
  pushCalls: () => pushCalls.slice(),
  openExternalCalls: () => openExternalCalls.slice(),
  resetPushProbe: () => { pushCalls = []; openExternalCalls = []; openExternalFailure = false; },
  setPushResult: (result) => { CANNED['git:push'] = result; },
  setLargePushPlan: (result) => { CANNED['git:inspectLargePush'] = result; },
  graphReplies: () => ({overview:CANNED['repo:overview'],history:CANNED['git:log']}),
  setOverviewReply: (reply,ms) => { CANNED['repo:overview']=reply;overviewDelay=ms||0; },
  setHistoryReply: (reply,ms) => { CANNED['git:log']=reply;historyDelay=ms||0; },
  pullCalls: () => pullCalls.slice(),
  setPullResults: (results) => { pullResults = results.slice(); },
  resetPullProbe: () => { pullCalls = []; pullResults = []; },
  setOpenExternalFailure: (failed) => { openExternalFailure = !!failed; },
  workingFileReads: () => workingFileReads.slice(),
  workingFileWrites: () => workingFileWrites.slice(),
  workingSymbolCalls: () => workingSymbolCalls.slice(),
  setWorkingSymbolResult: (result) => { CANNED['git:findWorkingSymbol'] = result; },
  resetWorkingFileCalls: () => { workingFileReads = []; workingFileWrites = []; workingSymbolCalls = []; },
  // The real preload forwards updater events from ipcRenderer. Keep the same subscription
  // shape here, but let the smoke driver emit a payload deterministically.
  emit: (channel, payload) => Promise.all(
    Array.from(eventListeners.get(channel) || []).map((cb) => Promise.resolve(cb(payload)))
  ),
});
contextBridge.exposeInMainWorld('api', {
  customWindowControls: true,
  setTextScale: percent => {
    const n=Math.max(60,Math.min(120,percent)),zoom=Math.max(25,n)/100,style=document.documentElement.style;
    style.setProperty('--fs','1');style.setProperty('--ui-scale',String(zoom));
    style.setProperty('--zoom-inverse',String(100/n));style.setProperty('--shell-scale',String(n/100/zoom));
    webFrame.setZoomFactor(zoom);return true;
  },
  invoke: (ch, payload) => {
    if(ch==='repos:connectFile') return Promise.resolve({ok:true,data:{ok:true,data:{local:'local preview',remote:'server preview'}}});
    if(ch==='repos:clone'||ch==='repos:connect'||ch==='repos:connectApply') { clonePayloads.push({...payload,channel:ch});return cloneReply === null
      ? new Promise(resolve=>{cloneResolve=resolve;}) : Promise.resolve({ok:true,data:cloneReply}); }
    if(ch==='repos:cancelClone'||ch==='repos:cancelConnect') { cloneCancelled.push({...payload,channel:ch});const resolve=cloneResolve;cloneResolve=null;
      resolve?.({ok:true,data:{ok:false,errorCode:'CANCELLED',partial:true,path:'D:/Projects/Incomplete'}});return Promise.resolve({ok:true,data:{ok:true}}); }
    if(ch==='app:windowAction'){
      windowControlCalls.push(payload.action);
      if(payload.action==='maximize')CANNED['app:windowState'].maximized=!CANNED['app:windowState'].maximized;
      for(const listener of eventListeners.get('app:windowState')||[])listener({...CANNED['app:windowState']});
      return Promise.resolve({ok:true,data:{...CANNED['app:windowState']}});
    }
    if ((ch==='repo:overview'&&overviewDelay) || (ch==='git:log'&&historyDelay)) {
      const reply=CANNED[ch],delay=ch==='repo:overview'?overviewDelay:historyDelay;
      return new Promise(resolve=>setTimeout(()=>resolve({ok:true,data:reply}),delay));
    }
    if (ch === modelReadFailureChannel && modelReadFailure) return Promise.resolve(modelReadFailure);
    if (ch === 'app:readFile') {
      const statOnly = !!(payload && payload.statOnly);
      readFileCalls.push(statOnly ? 'stat' : 'full');
      const d = { ok: true, size: 70, mtimeMs: 1234 };
      if (!statOnly) d.base64 = TINY_PNG;
      return Promise.resolve({ ok: true, data: d });
    }
    if (ch === 'lock:sync') syncCalls++;
    if (ch === 'profile:save') {
      const reply = { ok: true, data: { style: payload.style, published: payload.publish === true } };
      return profileSaveDelay ? new Promise(resolve => setTimeout(() => resolve(reply), profileSaveDelay)) : Promise.resolve(reply);
    }
    if (ch === 'git:fullFile') fullFileCalls++;
    if (ch === 'git:stage') {
      stageCalls++;
      if (stageDelay) return new Promise(resolve => setTimeout(() => resolve({ok: true, data: CANNED[ch]}), stageDelay));
    }
    if (ch === 'git:unstage') {
      unstageCalls++;
      if (unstageDelay) return new Promise(resolve => setTimeout(() => resolve({ok: true, data: CANNED[ch]}), unstageDelay));
    }
    if (ch === 'git:stashPush') { stashPushCalls++; }
    if (ch === 'git:push') { pushCalls.push(payload); }
    if (ch === 'git:pull') {
      pullCalls.push(payload);
      if (pullResults.length) return Promise.resolve({ ok: true, data: pullResults.shift() });
    }
    if (ch === 'git:readWorkingFile') { workingFileReads.push(payload); }
    if (ch === 'git:writeWorkingFile') { workingFileWrites.push(payload); }
    if (ch === 'git:findWorkingSymbol') { workingSymbolCalls.push(payload); }
    if (ch === 'git:recoverIndexLock') { indexLockRecoveryCalls.push(payload); }
    if (ch === 'app:openExternal') {
      openExternalCalls.push(payload && payload.url);
      return Promise.resolve(openExternalFailure
        ? { ok: false, error: 'Windows refused the browser launch' }
        : { ok: true, data: { ok: true } });
    }
    if (ch === 'git:setRemoteUrl') { setRemoteUrlCalls.push(payload && payload.url); }
    if (ch === 'update:installBuild') { installBuildCalls++; lastInstallFile = payload && payload.file; }
    if (ch === 'update:installBuild') return Promise.resolve({ ok: true, data: { ok: true } });
    return Promise.resolve({ ok: true, data: ch in CANNED ? CANNED[ch] : null });
  },
  on: (channel, cb) => {
    if (!eventListeners.has(channel)) eventListeners.set(channel, new Set());
    eventListeners.get(channel).add(cb);
    return () => eventListeners.get(channel).delete(cb);
  },
  pollNow: () => { pollNowCalls++; },
  setActiveRepo: () => {},
  pickFolder: () => Promise.resolve({ ok: true, data: null }),
});
`;

const ERR_HOOK = `(() => {
  window.__errors = [];
  window.addEventListener('error', (e) => window.__errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', (e) => window.__errors.push('unhandled: ' + String(e.reason)));
  return true;
})()`;

// Bounded, synthetic repositories exercise the real DOM without reading user projects.
// --source --audit runs just this workload for before/after profiling.
const DRIVE_AUDIT = `(async () => {
  const saved = { repo: state.repo, overview: state.overview, selected: state.selected };
  const out = {};
  state.repo = 'D:/renderer-audit';
  state.selected = null;
  const files = Array.from({ length: 3000 }, (_, i) => ({
    path: 'Assets/Scripts/Group' + Math.floor(i / 100) + '/Script' + i + '.cs', code: 'M',
  }));
  state.overview = { status: { staged: [], unstaged: files, untracked: [], conflicted: [] }, locks: {} };
  const started = performance.now();
  renderChanges();
  out.treeFirstMs = Math.round(performance.now() - started);
  const original = document.querySelector('#list-unstaged li[data-path="' + files[1].path + '"]');
  const rowRefs = new Set(document.querySelectorAll('#list-unstaged li[data-path]'));
  state.overview = { ...state.overview, status: {
    staged: [files[0]], unstaged: files.slice(1), untracked: [], conflicted: [],
  } };
  const movedAt = performance.now();
  renderChanges();
  out.treeMoveMs = Math.round(performance.now() - movedAt);
  out.treeReused = Array.from(document.querySelectorAll('#list-unstaged li[data-path]')).filter((li) => rowRefs.has(li)).length;
  out.treeRetainsUnchanged = document.querySelector('#list-unstaged li[data-path="' + files[1].path + '"]') === original;
  out.treeCorrect = document.querySelectorAll('#list-unstaged li[data-path]').length === 2999 &&
    document.querySelectorAll('#list-staged li[data-path]').length === 1;
  state.overview.locks = { [files[1].path]: { state: 'busy', owner: 'dev" data-injected="yes', queued: true, queuePos: 2 } };
  renderChanges();
  const held = changeRowIndex.get('u:' + files[1].path);
  out.reusedRowsUpdateLocks = held !== original && !!held.querySelector('.lockbadge.busy') && !held.querySelector('[data-injected]');
  state.overview.locks = {};
  state.overview.status.unstaged = files.slice(1).map((f, i) => i === 1 ? { ...f, code: 'D' } : f);
  renderChanges();
  out.reusedRowsUpdateStatus = changeRowIndex.get('u:' + files[2].path).querySelector('.code').textContent === 'D';
  closedDirs.unstaged.add('Assets/Scripts/Group0'); renderChanges();
  out.collapsedRowsReleased = !changeRowIndex.has('u:' + files[1].path) && previousChangeRows === null;
  closedDirs.unstaged.delete('Assets/Scripts/Group0'); renderChanges();
  out.expandedRowsRestored = changeRowIndex.has('u:' + files[1].path);
  const malicious = 'A" data-injected="yes';
  const fragment = document.createElement('div');
  fillLockCol('transfers-list', [{ path: malicious + '/File.cs', owner: malicious, whoTip: malicious }], '');
  const lockName = document.querySelector('#transfers-list .lock-name');
  out.attributeSafe = !document.querySelector('#transfers-list [data-injected]') &&
    lockName && lockName.title === malicious + '/File.cs';
  fragment.appendChild(fileListFrag([{ path: 'safe.cs', code: 'M" data-injected="yes' }], () => {}));
  out.statusCodeSafe = !fragment.querySelector('[data-injected]');
  const diff = document.createElement('pre');
  const line = '+Foo(123); '.repeat(15000);
  const diffAt = performance.now();
  renderDiff(diff, 'diff --git a/Test.cs b/Test.cs\\n--- a/Test.cs\\n+++ b/Test.cs\\n@@ -0,0 +1 @@\\n' + line);
  out.diffMs = Math.round(performance.now() - diffAt);
  out.diffNodes = diff.querySelectorAll('span[class^="tk-"]').length;
  out.diffTextComplete = Array.from(diff.querySelectorAll('.lc')).some((el) => el.textContent === line);
  diff.replaceChildren();

  renderDiff(diff, 'diff --git a/Test.cs b/Test.cs\\n--- a/Test.cs\\n+++ b/Test.cs\\n@@ -1 +1 @@\\n+private void Tick() { Foo(42); }');
  out.normalCodeStillColored = Array.from(diff.querySelectorAll('.tk-kw')).some((el) => el.textContent === 'private') &&
    !!diff.querySelector('[data-symbol="Foo"]');
  renderSplitDiff(diff, '@@ -0,0 +1,9000 @@\\n' + '+hello\\n'.repeat(9000), 'Test.cs');
  out.splitDiffBounded = diff.querySelectorAll('tr').length <= 4001 && /5002/.test(diff.textContent);
  diff.replaceChildren();

  const cacheSaved = [...avatarCache], askedSaved = [...avatarAsked], charsSaved = avatarCacheChars;
  avatarCache.clear(); avatarAsked.clear(); avatarCacheChars = 0;
  const img = 'data:image/png;base64,' + 'A'.repeat(65536);
  for (let i = 0; i < 1200; i++) rememberAvatar('author' + i + '@test.local', img + 'AA==');
  out.avatarMemoryBounded = avatarCache.size <= MAX_AVATAR_ENTRIES && avatarCacheChars <= MAX_AVATAR_CACHE_CHARS;
  out.avatarUnsafeRejected = !rememberAvatar('bad@test', 'https://example.com/tracker') &&
    !rememberAvatar('bad@test', 'data:image/svg+xml;base64,PHN2Zz4=');
  rememberAvatar('scope@test', img + 'AA==');
  const sourceHasAvatar = avatarHTML('Scoped', 'scope@test').includes('has-pic');
  const oldRepo = state.repo; state.repo = 'D:/another-avatar-repository';
  out.avatarRepoScoped = sourceHasAvatar && !avatarHTML('Scoped', 'scope@test').includes('has-pic');
  state.repo = oldRepo;
  avatarCache.clear(); avatarAsked.clear(); avatarCacheChars = charsSaved;
  for (const [k, v] of cacheSaved) avatarCache.set(k, v);
  for (const [k, v] of askedSaved) avatarAsked.set(k, v);

  // A later response from repo A may never draw or resolve a conflict under repo B.
  const originalInvoke = invoke;
  let releaseConflict;
  invoke = (channel, payload) => channel === 'git:conflictInfo'
    ? new Promise((resolve) => { releaseConflict = resolve; }) : originalInvoke(channel, payload);
  state.selected = { file: 'same.cs', staged: false };
  const conflictJob = renderConflictPane('same.cs');
  state.repo = 'D:/renderer-audit-other';
  state.selected = { file: 'same.cs', staged: false };
  $('diff').textContent = 'New repository preview';
  releaseConflict({ ok: true, text: '', mineDeleted: false, serverDeleted: false });
  await conflictJob;
  out.staleConflictIgnored = $('diff').textContent === 'New repository preview';

  let releaseBinary;
  state.repo = 'D:/renderer-audit';
  invoke = (channel, payload) => channel === 'app:readFile'
    ? new Promise((resolve) => { releaseBinary = resolve; }) : originalInvoke(channel, payload);
  const binaryJob = previewBinary('same.png');
  state.repo = 'D:/renderer-audit-other';
  $('diff').textContent = 'New repository binary';
  releaseBinary({ ok: true, size: 4, mtimeMs: 1, base64: 'AAAA' });
  await binaryJob;
  out.staleBinaryIgnored = $('diff').textContent === 'New repository binary';

  let releaseFull;
  state.repo = 'D:/renderer-audit';
  state.selected = { file: 'same.cs', staged: false };
  invoke = (channel, payload) => channel === 'git:fullFile'
    ? new Promise((resolve) => { releaseFull = resolve; }) : originalInvoke(channel, payload);
  const fullJob = renderFullFile('same.cs', false);
  state.repo = 'D:/renderer-audit-other';
  state.selected = { file: 'same.cs', staged: false };
  $('diff').textContent = 'New repository full file';
  releaseFull({ text: '+Old repository content' });
  await fullJob;
  out.staleFullFileIgnored = $('diff').textContent === 'New repository full file';

  // A request identity must survive equal file names and returning to the original repo.
  // File/repo equality alone accepts an old patch, including its Stage-lines payload.
  const auditOverview = state.overview;
  const savedFullMode = diffFullMode;
  const originalRenderDiff = renderDiff;
  const originalApplyHunk = applyHunk;
  let latestHunkAction;
  const diffReplies = [];
  const settleSelection = () => new Promise((resolve) => setTimeout(resolve, 0));
  const patchFor = (marker) => 'diff --git a/same.cs b/same.cs\\n--- a/same.cs\\n+++ b/same.cs\\n@@ -1 +1 @@\\n-old\\n+' + marker;
  state.overview = { status: { staged: [], unstaged: [{ path: 'same.cs', code: 'M' }], untracked: [], conflicted: [] }, locks: {} };
  diffFullMode = false;
  renderDiff = (pane, text, hunk, theirs) => {
    latestHunkAction = hunk;
    return originalRenderDiff(pane, text, hunk, theirs);
  };
  invoke = (channel, payload) => channel === 'git:diff'
    ? new Promise((resolve) => { diffReplies.push({ repo: payload.repo, resolve }); }) : originalInvoke(channel, payload);
  const beginDiff = async (repo) => {
    state.repo = repo;
    const job = selectFile('same.cs', false, true);
    await settleSelection();
    return { job, reply: diffReplies.shift() };
  };
  const assertCurrentDiff = (patch, marker, oldMarker) => $('diff').textContent.includes(marker) &&
    !$('diff').textContent.includes(oldMarker) && diffLineSelection.enabled &&
    diffLineSelection.repo === 'D:/renderer-audit' && diffLineSelection.file === 'same.cs' &&
    diffLineSelection.text === patch;
  const firstSame = await beginDiff('D:/renderer-audit');
  const lastSame = await beginDiff('D:/renderer-audit');
  const newestSamePatch = patchFor('NEWEST_SAME_DIFF');
  lastSame.reply.resolve({ text: newestSamePatch }); await lastSame.job;
  firstSame.reply.resolve({ text: patchFor('SUPERSEDED_SAME_DIFF') }); await firstSame.job;
  out.staleSameFileDiffIgnored = assertCurrentDiff(newestSamePatch, 'NEWEST_SAME_DIFF', 'SUPERSEDED_SAME_DIFF');

  const firstA = await beginDiff('D:/renderer-audit');
  const middleB = await beginDiff('D:/renderer-audit-other');
  const lastA = await beginDiff('D:/renderer-audit');
  const newestReturnPatch = patchFor('NEWEST_RETURN_DIFF');
  lastA.reply.resolve({ text: newestReturnPatch }); await lastA.job;
  middleB.reply.resolve({ text: patchFor('SUPERSEDED_RETURN_B') }); await middleB.job;
  firstA.reply.resolve({ text: patchFor('SUPERSEDED_RETURN_A') }); await firstA.job;
  out.staleReturningDiffIgnored = assertCurrentDiff(newestReturnPatch, 'NEWEST_RETURN_DIFF', 'SUPERSEDED_RETURN');
  let hunkTarget;
  applyHunk = (file, staged, index, repo) => { hunkTarget = { file, staged, index, repo }; };
  state.repo = 'D:/renderer-audit-other';
  latestHunkAction.fn(0);
  out.hunkRepoCaptured = hunkTarget.file === 'same.cs' && hunkTarget.staged === false &&
    hunkTarget.index === 0 && hunkTarget.repo === 'D:/renderer-audit';
  applyHunk = originalApplyHunk;
  renderDiff = originalRenderDiff;
  diffFullMode = savedFullMode;
  state.overview = auditOverview;
  invoke = originalInvoke;
  state.repo = 'D:/renderer-audit'; state.selected = null;

  // Repeated Stage/Unstage refreshes must not accumulate detached trees/closures.
  renderChanges();
  const collect = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); if (window.gc) window.gc(); };
  await collect();
  const heapBefore = performance.memory && performance.memory.usedJSHeapSize;
  const soakAt = performance.now();
  for (let i = 0; i < 80; i++) {
    state.overview.status = { staged: i % 2 ? [files[0]] : [], unstaged: i % 2 ? files.slice(1) : files, untracked: [], conflicted: [] };
    renderChanges();
    if (i % 10 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  out.refreshSoakMs = Math.round(performance.now() - soakAt);
  await collect();
  out.heapGrowthBytes = heapBefore ? performance.memory.usedJSHeapSize - heapBefore : null;
  out.rowCacheBounded = changeRowIndex.size === 3000 && previousChangeRows === null;
  state.commits = [{ subject: 'retained history' }];
  resetToEmpty();
  out.closedRepoReleased = state.overview === null && state.commits.length === 0 &&
    changeRowIndex.size === 0 && document.querySelectorAll('#list-staged li, #list-unstaged li, #commit-rows tr').length === 0;
  state.repo = saved.repo; state.overview = saved.overview; state.selected = saved.selected;
  if (saved.overview) renderChanges();
  return out;
})()`;

/**
 * Opening a dialog must leave the caret in its field, or you type and nothing happens.
 * Separate from DRIVE because focusField retries across animation frames, so this has to
 * await them rather than read the answer synchronously.
 */
const DRIVE_FOCUS = `(async () => {
  const frames = (n) => new Promise((r) => {
    const next = (fn) => {
      let done = false;
      const finish = () => { if (!done) { done = true; fn(); } };
      requestAnimationFrame(finish);
      // Hidden/headless Electron windows may throttle rAF indefinitely. The timeout is a
      // fallback, not a replacement: a real frame wins whenever Chromium supplies one.
      setTimeout(finish, 20);
    };
    const step = () => (--n <= 0 ? r() : next(step));
    next(step);
  });
  const seen = {};
  // Interface text size: one variable has to move every rule, since each font-size is
  // written as calc(Npx * var(--fs)). Measure a real row, not the variable.
  const probe = document.querySelector('#list-unstaged li[data-path] .fname') ||
    document.querySelector('#list-unstaged li[data-path]');
  const sizeAt = (v) => {
    document.documentElement.style.setProperty('--fs', String(v));
    return probe ? parseFloat(getComputedStyle(probe).fontSize) : 0;
  };
  seen.fsNormal = sizeAt(1);
  seen.fsCompact = sizeAt(0.85);
  seen.fsSmall = sizeAt(0.75);
  applyTextScale(85);

  // What's new: clicking the brand must actually fill the panel, and the speed items must
  // land in their own band rather than being mixed into the ordinary list.
  document.getElementById('brand').click();
  for (let i = 0; i < 40 && !document.querySelector('#whatsnew-body .wn-ver'); i++) await frames(2);
  seen.wnVersions = document.querySelectorAll('#whatsnew-body .wn-ver').length;
  seen.wnItems = document.querySelectorAll('#whatsnew-body .wn-item').length;
  seen.wnBands = document.querySelectorAll('#whatsnew-body .wn-big-band').length;
  seen.wnBigOutsideBand = Array.from(document.querySelectorAll('#whatsnew-body .wn-item.big'))
    .filter((el) => !el.closest('.wn-big-band')).length;
  seen.wnEmptyText = (document.getElementById('whatsnew-body').textContent || '').trim().slice(0, 40);
  // How many highlights the built changelog actually carries. Requiring at least one
  // would tie this check to whatever the last five versions happen to contain.
  const wn = await window.api.invoke('app:whatsNew');
  const vs = (wn && wn.data && wn.data.versions) || [];
  seen.wnExpectedBig = vs.reduce((n, v) => n + v.items.filter((i) => i.highlight).length, 0);
  seen.wnBigRendered = document.querySelectorAll('#whatsnew-body .wn-item.big').length;
  // A beta has to say so wherever it is named, or its entry reads like a stable release.
  const headOf = (num) => Array.from(document.querySelectorAll('#whatsnew-body .wn-ver'))
    .find((h) => { const n = h.querySelector('.wn-num'); return n && n.textContent.trim() === num; });
  const betaHead = headOf('9.9.0-beta.1');
  const stableHead = headOf('9.9.9');
  seen.wnBetaBadged = !!(betaHead && betaHead.querySelector('.wn-beta') &&
    betaHead.querySelector('.wn-num').classList.contains('beta'));
  seen.wnStableUnbadged = !!(stableHead && !stableHead.querySelector('.wn-beta') &&
    !stableHead.querySelector('.wn-num').classList.contains('beta'));
  seen.wnEnSynthetic = stableHead ? stableHead.textContent : '';
  seen.wnEnBand = stableHead && stableHead.querySelector('.wn-band-title')
    ? stableHead.querySelector('.wn-band-title').textContent : '';
  closeWhatsNew();

  // The same baked object carries both languages. Switching the interface must select
  // itemsRu, including the deliberately highlighted item and the surrounding panel text.
  const savedLanguage = appCfg.language || 'en';
  appCfg.language = 'ru';
  applyLanguage('ru');
  await openWhatsNew();
  await frames(2);
  const ruStableHead = headOf('9.9.9');
  seen.wnRuSynthetic = ruStableHead ? ruStableHead.textContent : '';
  seen.wnRuBand = ruStableHead && ruStableHead.querySelector('.wn-band-title')
    ? ruStableHead.querySelector('.wn-band-title').textContent : '';
  seen.wnRuTitle = document.querySelector('#whatsnew-modal .modal-head span')
    ? document.querySelector('#whatsnew-modal .modal-head span').textContent : '';
  seen.wnRuClose = document.getElementById('whatsnew-ok').textContent;
  closeWhatsNew();

  // Drive the real update subscriptions. A localized feed gives a Russian client its
  // additive releaseNotesRu field; English keeps using the standard field, and a feed
  // predating releaseNotesRu falls back to English instead of showing an empty box.
  const updateSnapshot = () => ({
    title: document.getElementById('update-title').textContent,
    version: document.getElementById('update-version').textContent,
    text: document.getElementById('update-text').textContent,
    notes: document.getElementById('update-notes').textContent,
    go: document.getElementById('update-go').textContent,
    later: document.getElementById('update-later').textContent,
    visible: !document.getElementById('update-modal').classList.contains('hidden'),
  });
  const bilingualUpdate = {
    version: '9.8.7',
    releaseNotes: ['Changes:', '-English update marker'].join(String.fromCharCode(10)),
    releaseNotesRu: ['Изменения:', '-Русский маркер обновления'].join(String.fromCharCode(10)),
  };
  await window.probe.emit('update:available', bilingualUpdate);
  await frames(3);
  seen.updateRu = updateSnapshot();
  document.getElementById('update-later').click();

  appCfg.language = 'en';
  applyLanguage('en');
  await window.probe.emit('update:available', bilingualUpdate);
  await frames(3);
  seen.updateEn = updateSnapshot();
  document.getElementById('update-later').click();

  appCfg.language = 'ru';
  applyLanguage('ru');
  await window.probe.emit('update:available', {
    version: '9.8.6',
    releaseNotes: ['Changes:', '-English fallback marker'].join(String.fromCharCode(10)),
  });
  await frames(3);
  seen.updateRuFallback = updateSnapshot();
  document.getElementById('update-later').click();
  appCfg.language = savedLanguage;
  applyLanguage(savedLanguage);

  // Coordination keeps itself current: opening the tab syncs at once rather than
  // waiting out an interval, and leaving it stops the timer - a window parked on
  // another view has no reason to keep talking to the server on a schedule.
  setView('changes');
  await frames(3);
  window.probe.resetSyncCalls();
  setView('coord');
  await frames(6);
  seen.syncOnOpen = window.probe.syncCalls();
  seen.coordTimerWhileOpen = !!coordTimer;
  setView('changes');
  seen.coordTimerAfterLeaving = !!coordTimer;
  // Full-file reading mode: the toggle appears with a selection, requests the whole
  // file when on, and a refusal offers the file manager instead of text.
  setView('changes');
  window.probe.setFullFile({ text: ['diff --git a/x b/x', '@@ -1,3 +1,3 @@', ' line1', '-line2', '+line2 CHANGED', ' line3'].join(String.fromCharCode(10)), lines: 3 });
  await selectFile('Assets/Scenes/UI/MainMenu.unity', false, true);
  seen.modeBtnVisible = !document.getElementById('diff-mode').classList.contains('hidden');
  const callsBefore = window.probe.fullFileCalls();
  document.getElementById('diff-mode').click();
  await frames(6);
  seen.fullRequested = window.probe.fullFileCalls() > callsBefore;
  seen.modeBtnActive = document.getElementById('diff-mode').classList.contains('active');
  seen.fullDrawn = (document.getElementById('diff').textContent || '').includes('line2 CHANGED');

  window.probe.setFullFile({ refused: true, lines: 4200 });
  await selectFile('Assets/Scenes/UI/MainMenu.unity', false, true);
  await frames(4);
  seen.refusalShown = (document.getElementById('diff').textContent || '').includes('4200');
  seen.refusalOffersExplorer = !!Array.from(document.querySelectorAll('#diff button'))
    .find((b) => (b.textContent || '').length > 0);
  document.getElementById('diff-mode').click(); // back to hunks for the rest of the run
  await frames(3);

  // The file toolbar is sized by the resizable right pane, not by the window. A long Unity
  // path must shorten inside it while every action remains clickable and padded from the edge.
  const longEditorPath = 'Assets/_Project/Develop/Scripts/Core/Game/SanctumScene/ArenaChoiceCardView.cs';
  await selectFile(longEditorPath, false, true);
  const rightPane = document.querySelector('.pane-right');
  const oldPaneStyle = rightPane.getAttribute('style') || '';
  rightPane.style.flex = '0 0 360px';
  rightPane.style.width = '360px';
  await frames(4);
  const paneRect = rightPane.getBoundingClientRect();
  const toolsRect = document.querySelector('.diff-tools').getBoundingClientRect();
  const head = document.getElementById('diff-head');
  seen.diffToolbarFits = toolsRect.right <= paneRect.right + 1 && toolsRect.left >= paneRect.left - 1;
  seen.diffPathHasTooltip = head.title === longEditorPath;
  seen.diffPathContained = head.getBoundingClientRect().right <= paneRect.right + 1;
  seen.diffToolbarUsesShortThemeLabels = getComputedStyle(document.querySelector('#ct-jb .theme-short')).display !== 'none';
  rightPane.setAttribute('style', oldPaneStyle);
  await frames(3);

  // Real edit/save path: the textarea remains the Save source while a bounded mirror paints
  // the visible C# lines using the selected IDE theme.
  state.overview.status = {
    staged: [], conflicted: [], untracked: [],
    unstaged: [
      { path: longEditorPath, code: 'M' },
      { path: 'Assets/Scripts/OtherChanged.cs', code: 'M' },
    ],
  };
  renderChanges();
  await selectFile(longEditorPath, false, true);
  window.probe.resetWorkingFileCalls();
  document.getElementById('diff-edit').click();
  await frames(6);
  paintFileEditorHighlight();
  const editorText = document.getElementById('file-editor-text');
  const editorMirror = document.getElementById('file-editor-highlight');
  seen.editorOpened = !document.getElementById('file-editor').classList.contains('hidden') &&
    document.getElementById('diff').classList.contains('hidden');
  seen.editorSyntaxOn = document.getElementById('file-editor-code').classList.contains('syntax-on');
  seen.editorSyntaxTokens = {
    keywords: editorMirror.querySelectorAll('.tk-kw').length,
    methods: editorMirror.querySelectorAll('.tk-fn').length,
    numbers: editorMirror.querySelectorAll('.tk-nu').length,
    rendered: Number(editorMirror.dataset.renderedLines || 0),
  };
  const editorOriginal = editorText.value;
  editorText.value = (('Call() + '.repeat(1500)) + '\\n').repeat(8);
  editorText.dispatchEvent(new Event('input', { bubbles: true }));
  await frames(5);
  paintFileEditorHighlight();
  seen.editorDenseHighlightBounded = document.getElementById('file-editor-code').classList.contains('syntax-on') &&
    editorMirror.querySelectorAll('[class^="tk-"]').length <= 2500;
  editorText.value = editorOriginal;
  editorText.dispatchEvent(new Event('input', { bubbles: true }));
  await frames(4);
  paintFileEditorHighlight();
  const readsBeforeTheme = window.probe.workingFileReads().length;
  const methodBeforeTheme = editorMirror.querySelector('.tk-fn');
  const methodColourBefore = methodBeforeTheme ? getComputedStyle(methodBeforeTheme).color : '';
  editorText.value = editorText.value.replace('speed = 10', 'speed = 25') + '// <img data-editor-injection="1">\\n';
  editorText.dispatchEvent(new Event('input', { bubbles: true }));
  await frames(4);
  paintFileEditorHighlight();
  seen.editorDirtyShown = !document.getElementById('file-editor-dirty').classList.contains('hidden') &&
    !document.getElementById('file-editor-save').disabled;
  document.getElementById('ct-vs').click();
  await frames(4);
  paintFileEditorHighlight();
  const methodAfterTheme = editorMirror.querySelector('.tk-fn');
  seen.editorThemeLive = !!methodAfterTheme && methodColourBefore !== getComputedStyle(methodAfterTheme).color &&
    window.probe.workingFileReads().length === readsBeforeTheme && editorText.value.includes('speed = 25') &&
    fileEditorState.dirty === true;
  seen.editorMirrorEscapesHtml = !editorMirror.querySelector('img') &&
    editorMirror.textContent.includes('<img data-editor-injection="1">');
  document.getElementById('ct-jb').click();
  await frames(3);

  const callAt = editorText.value.indexOf('DeathRoutine();');
  editorText.setSelectionRange(callAt + 2, callAt + 2);
  const symbolCallsBeforePlain = window.probe.workingSymbolCalls().length;
  editorText.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 24, clientY: 80 }));
  await frames(2);
  seen.editorPlainClickDoesNotNavigate = window.probe.workingSymbolCalls().length === symbolCallsBeforePlain;
  editorText.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, clientX: 24, clientY: 80 }));
  await frames(8);
  seen.editorCtrlClickNavigates = editorText.value.slice(editorText.selectionStart, editorText.selectionEnd) === 'DeathRoutine' &&
    editorText.value.slice(0, editorText.selectionStart).split('\\n').length === 8 &&
    window.probe.workingSymbolCalls().length === symbolCallsBeforePlain + 1;
  seen.editorSymbolScope = (window.probe.workingSymbolCalls()[0] || {}).files || [];
  seen.editorDirtySymbolPayload = window.probe.workingSymbolCalls()[0] || {};

  editorText.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
  await frames(12);
  seen.editorReadCalls = window.probe.workingFileReads();
  seen.editorWriteCalls = window.probe.workingFileWrites();
  seen.editorSavedClean = !fileEditorState.open || fileEditorState.dirty === false;

  // Exercise the real cross-file path as well: selectFile resolves with undefined on success,
  // which used to be mistaken for a failure before the target editor could open.
  const otherEditorPath = 'Assets/Scripts/OtherChanged.cs';
  window.probe.setWorkingSymbolResult({
    ok: true,
    matches: [{ file: otherEditorPath, line: 4, column: 8, preview: 'void Tick()' }],
    scanned: 2,
    limited: false,
  });
  const tickAt = editorText.value.indexOf('Tick()');
  editorText.setSelectionRange(tickAt + 1, tickAt + 1);
  editorText.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, clientX: 24, clientY: 80 }));
  await frames(12);
  seen.editorCrossFileNavigation = fileEditorState.open && fileEditorState.file === otherEditorPath &&
    editorText.value.slice(editorText.selectionStart, editorText.selectionEnd) === 'Tick' &&
    editorText.value.slice(0, editorText.selectionStart).split('\\n').length === 4;

  {
    const symbolCalls = window.probe.workingSymbolCalls();
    seen.editorCleanSymbolPayload = symbolCalls[symbolCalls.length - 1] || {};
  }

  // Moving the open file between Unstage and Stage updates its header/warning in place;
  // the working-copy textarea stays mounted and is never re-read.
  const openEditorPath = otherEditorPath;
  state.overview.status = {
    staged: [{ path: openEditorPath, code: 'M' }], unstaged: [], untracked: [], conflicted: [],
  };
  renderChanges();
  await frames(6);
  seen.editorFollowedStage = fileEditorState.open && fileEditorState.staged === true &&
    state.selected && state.selected.staged === true &&
    !!document.querySelector('#diff-head .diff-stage-chip') &&
    document.getElementById('file-editor-flags').textContent.length > 0;
  state.overview.status = {
    staged: [], unstaged: [{ path: openEditorPath, code: 'M' }], untracked: [], conflicted: [],
  };
  renderChanges();
  await frames(6);
  seen.editorFollowedUnstage = fileEditorState.open && fileEditorState.staged === false &&
    state.selected && state.selected.staged === false &&
    !document.querySelector('#diff-head .diff-stage-chip') &&
    document.getElementById('file-editor-flags').textContent === '';

  // ---- executable merge-request flow ----
  // Drive the real dialog and doPush(), not a source-code regexp. The ordinary Push
  // destination deliberately says origin/main: once MR is enabled, main is the target
  // while dev must still be pushed under its own remote name.
  const mrUrl = 'https://gitlab.com/ashen-depths/ashen-swarm/-/merge_requests/new?' +
    'merge_request%5Bsource_branch%5D=dev&merge_request%5Btarget_branch%5D=main';
  const configurePush = async (mergeRequest) => {
    state.overview.branch = { branch: 'dev', ahead: 2, behind: 0, upstream: 'origin/dev' };
    state.overview.coordination = Object.assign({}, state.overview.coordination || {}, {
      initialized: true, integrationBranch: 'main', mine: [], others: [], queue: [],
    });
    await openPushDialog();
    document.getElementById('push-branch').value = 'dev';
    fillPushTargets();
    document.getElementById('push-to').value = 'origin/main';
    document.getElementById('push-to').dispatchEvent(new Event('change', { bubbles: true }));
    const mr = document.getElementById('push-mr');
    mr.checked = !!mergeRequest;
    mr.dispatchEvent(new Event('change', { bubbles: true }));
    if (mergeRequest) {
      document.getElementById('push-mr-target').value = 'main';
      onPushTargetChange();
    }
  };

  // A narrow clone may have fetched only origin/dev. The MR target is deliberately an
  // editable combo: it should still default to the configured integration branch without
  // waiting on the network or broadening the user's fetch refspec.
  await openPushDialog();
  state.pushRemoteBranches = ['origin/dev'];
  document.getElementById('push-mr-target').value = '';
  fillPushMrTargets();
  seen.narrowMrTarget = {
    tag: document.getElementById('push-mr-target').tagName,
    value: document.getElementById('push-mr-target').value,
  };
  document.getElementById('push-mr-target').value = 'release/old';
  closePush();
  await openPushDialog();
  seen.reopenedMrTarget = document.getElementById('push-mr-target').value;
  closePush();

  window.probe.resetSyncCalls();
  await configurePush(true);
  window.probe.resetPushProbe();
  window.probe.setPushResult({ ok: true, mrUrl: mrUrl });
  await doPush();
  await frames(6);
  seen.syncAfterPush = window.probe.syncCalls();
  seen.mrPushCalls = window.probe.pushCalls();
  seen.mrOpenCalls = window.probe.openExternalCalls();

  // GitLab can print its standing new-MR hint on an ordinary push. It must remain
  // inert unless the person explicitly checked Create merge request.
  await configurePush(false);
  window.probe.resetPushProbe();
  window.probe.setPushResult({ ok: true, mrUrl: mrUrl });
  await doPush();
  await frames(3);
  seen.plainPushCalls = window.probe.pushCalls();
  seen.plainOpenCalls = window.probe.openExternalCalls();

  // The main process reports shell.openExternal rejection through the normal IPC
  // envelope. The pushed branch is already safe, so the renderer must stay alive and
  // offer the exact URL as a one-click copy action.
  await configurePush(true);
  window.probe.resetPushProbe();
  window.probe.setPushResult({ ok: true, mrUrl: mrUrl });
  window.probe.setOpenExternalFailure(true);
  const errorsBeforeMrBrowser = (window.__errors || []).length;
  await doPush();
  await frames(3);
  const mrToast = document.querySelector('#toast-stack .toast:last-child');
  const copyMr = mrToast && mrToast.querySelector('.toast-action');
  seen.mrBrowserFailure = {
    opens: window.probe.openExternalCalls(),
    actionVisible: !!copyMr && !copyMr.classList.contains('hidden'),
    actionText: copyMr ? copyMr.textContent : '',
    toastText: mrToast ? (mrToast.querySelector('.toast-message').textContent || '') : '',
    eventLog: eventLog.map((item) => item.message),
    errors: (window.__errors || []).slice(errorsBeforeMrBrowser),
  };
  window.probe.setOpenExternalFailure(false);

  // Generic server hook rejection is not proof of branch protection.
  await configurePush(false);
  window.probe.setPushResult({ok:false,stderr:'remote: Demo server push rule rejected this commit\\nremote rejected: pre-receive hook declined'});
  await doPush();
  const pushErrorToast=document.querySelector('#toast-stack .toast:last-child');
  seen.pushDiagnostic={text:pushErrorToast?.textContent||'',console:$('term-out').textContent,
    journal:eventLog.some(x=>x.message.includes('Demo server push rule')),action:!!pushErrorToast?.querySelector('.toast-action')};
  window.probe.setPushResult({ok:true,mrUrl:''});

  await configurePush(false);
  window.probe.resetPushProbe();
  window.probe.setLargePushPlan({ok:true,count:2,largestBytes:113000000,token:'Demo-plan'});
  const cancelledLarge=doPush();
  await frames(4);
  seen.largePushWarning=$('confirm-text').textContent;
  seen.largePushDanger=$('confirm-yes').classList.contains('danger');
  $('confirm-no').click();await cancelledLarge;
  seen.largePushCancelled=window.probe.pushCalls().length===0;
  await configurePush(false);
  const acceptedLarge=doPush();await frames(4);$('confirm-yes').click();await acceptedLarge;
  seen.largePushConfirmed=window.probe.pushCalls().length===1;
  window.probe.setLargePushPlan({ok:true,count:0});

  const graphReplies=window.probe.graphReplies();
  const staleOverview=JSON.parse(JSON.stringify(graphReplies.overview));
  staleOverview.branch.ahead=6;staleOverview.refsSig='before-lfs';
  window.probe.setOverviewReply(staleOverview,100);
  const oldOverview=refreshActive({claim:false});await frames(2);
  window.probe.setOverviewReply(graphReplies.overview,0);
  state.overview.branch.ahead=6;renderStatus(state.overview);
  await configurePush(false);await doPush();await oldOverview;await frames(2);
  seen.pushFreshCounter=state.overview.branch.ahead===0 && !$('ahead').textContent.trim();
  window.probe.setHistoryReply([{sha:'demo-old-backup',subject:'Old backup',parents:[],refs:[],ts:0}],100);
  const oldHistory=loadHistoryInner(300);
  window.probe.setHistoryReply(graphReplies.history,0);
  await refreshPushModel(state.repo);const oldApplied=await oldHistory;
  seen.pushStaleHistoryRejected=!oldApplied&&!state.commits.some(x=>x.sha==='demo-old-backup');
  const lfsId=9001;
  activeOperations.set(lfsId,{id:lfsId,repo:state.repo,channel:'git:push',name:'push',started:performance.now()});
  handleOperationState({operationId:lfsId,state:'progress',phase:'lfsUpload',percent:63,unit:'file',current:1,total:2,bytes:66060288,totalBytes:104857600});
  seen.lfsProgressCard=!$('lfs-progress').classList.contains('hidden') && /63%/.test($('lfs-progress').textContent) && $('lfs-progress').textContent.includes('63.0/100.0');
  activeOperations.delete(lfsId);paintLfsProgress();
  seen.lfsProgressCardReleased=$('lfs-progress').classList.contains('hidden');

  document.getElementById('branch-modal').classList.add('hidden');
  openBranchDialog();
  await frames(12);
  seen.branch = document.activeElement ? document.activeElement.id : '';
  // A dialog that opened while the WINDOW had no focus - Fetch, Pull and Push run git
  // interactively, and on Windows the credential helper can take the foreground and not
  // give it back. Every focus attempt is refused, so the caret must land the moment the
  // window comes back rather than leaving the person to click the field.
  closeBranchDialog();
  var bn = document.getElementById('branch-name');
  var realFocus = bn.focus.bind(bn);
  bn.focus = function () { realFocus(); bn.blur(); };
  openBranchDialog();
  await frames(16);
  seen.branchWhileUnfocused = document.activeElement ? document.activeElement.id : '';
  bn.focus = realFocus;
  window.dispatchEvent(new Event('focus'));
  await frames(10);
  seen.branchAfterWindowFocus = document.activeElement ? document.activeElement.id : '';
  closeBranchDialog();
  // Headless Chromium can leave focus on a control after its ancestor becomes hidden;
  // a real window evicts it. Blur explicitly so this assertion tests only the thing it
  // promises: a queued window-focus retry must not focus a dialog that is already closed.
  bn.blur();
  window.dispatchEvent(new Event('focus'));
  await frames(6);
  seen.branchAfterClose = document.activeElement ? document.activeElement.id : '';

  closeBranchDialog();
  openRemoteDialog();
  await frames(12);
  seen.remote = document.activeElement ? document.activeElement.id : '';
  document.getElementById('remote-modal').classList.add('hidden');

  // ---- the builds list, and the beta guard ----
  openSettings();
  await showBuilds();
  await frames(4);
  var betaRow = document.querySelector('#build-list .beta-row');
  var stableRow = [].slice.call(document.querySelectorAll('#build-list .build-row'))
    .filter(function (li) { return !li.classList.contains('beta-row') && li.querySelector('button'); })[0];
  seen.betaIsRed = betaRow
    ? getComputedStyle(betaRow.querySelector('.build-tag.beta')).color : '(no beta row)';
  // The app asks with its own dialog now, not window.confirm - so the test answers that
  // dialog the way a person would, by clicking one of its two buttons.
  var dlgOpen = function () { return !document.getElementById('confirm-modal').classList.contains('hidden'); };
  var dlgText = function () { return document.getElementById('confirm-text').textContent; };
  var answer = function (yes) { document.getElementById(yes ? 'confirm-yes' : 'confirm-no').click(); };

  // Cancelling the warning must NOT install.
  window.probe.resetInstallBuild();
  betaRow.querySelector('button').click();
  await frames(4);
  seen.betaWarnShown = dlgOpen() ? dlgText() : null;
  seen.betaWarnIsDanger = dlgOpen() && document.getElementById('confirm-yes').classList.contains('danger');
  // It is asked from inside Settings, so it has to paint ON TOP of Settings. At the shared
  // backdrop layer it lost to whichever dialog came later in the markup, and the question
  // sat behind the window that asked it.
  var zOf = function (id) { return parseInt(getComputedStyle(document.getElementById(id)).zIndex, 10) || 0; };
  seen.confirmAboveSettings = zOf('confirm-modal') > zOf('settings-modal');
  seen.confirmAboveUpdate = zOf('confirm-modal') > zOf('update-modal');
  answer(false);
  await frames(4);
  seen.betaCancelledInstalls = window.probe.installBuildCalls();

  // Accepting it installs.
  window.probe.resetInstallBuild();
  betaRow.querySelector('button').click();
  await frames(4);
  answer(true);
  await frames(4);
  seen.betaAcceptedInstalls = window.probe.installBuildCalls();

  // A STABLE build installs with no warning at all.
  window.probe.resetInstallBuild();
  if (stableRow) stableRow.querySelector('button').click();
  await frames(4);
  seen.stableAskedFirst = dlgOpen();
  if (dlgOpen()) answer(true);
  await frames(4);
  seen.stableInstalls = window.probe.installBuildCalls();
  closeSettings();

  setView('changes');
  // ---- being behind is visible before the push, not after it is refused ----
  // A branch that tracks nothing has no upstream to be behind, so the Pull badge stayed
  // empty while the shared branch moved on and the first word about it was a red toast.
  var savedBranch = state.overview.branch;
  state.overview.branch = { branch: 'UI_Update_#6', ahead: 2, behind: 0, upstream: null,
    compare: { ref: 'origin/dev', behind: 3, ahead: 2 } };
  renderStatus(state.overview);
  var pullBtn = document.querySelector('[data-act="pull"]');
  seen.behindBadge = document.getElementById('behind').textContent;
  seen.behindGlow = pullBtn.classList.contains('has-incoming');
  seen.behindTip = pullBtn.title;

  // Level again: the badge and the glow must both go.
  state.overview.branch = { branch: 'dev', ahead: 0, behind: 0, upstream: 'origin/dev' };
  renderStatus(state.overview);
  seen.levelBadge = document.getElementById('behind').textContent;
  seen.levelGlow = pullBtn.classList.contains('has-incoming');
  state.overview.branch = savedBranch;
  renderStatus(state.overview);

  // And the push dialog says it about the target you picked.
  document.getElementById('push-hint').innerHTML = 'x';
  await checkPushTarget('origin/dev', 'UI_Update_#6');
  await frames(4);
  var warn = document.querySelector('#push-hint .push-warn');
  seen.pushWarn = warn ? warn.textContent : '';

  // ---- the diff pane numbers both sides ----
  var dtext = [
    'diff --git a/x.cs b/x.cs',
    'index 1111111..2222222 100644',
    '--- a/x.cs',
    '+++ b/x.cs',
    '@@ -232,4 +232,5 @@ void TakeDamage()',
    ' keep one',
    '-gone',
    '+added one',
    '+added two',
    ' keep two',
  ].join(String.fromCharCode(10));
  renderDiff(document.getElementById('diff'), dtext, null);
  var rows = [].slice.call(document.querySelectorAll('#diff .ln')).map(function (el) {
    return {
      o: (el.querySelector('.lno') || {}).textContent || '',
      n: (el.querySelector('.lnn') || {}).textContent || '',
      code: (el.querySelector('.lc') || {}).textContent || '',
      cls: el.className,
    };
  });
  seen.diffRows = rows;

  // ---- the code carries syntax colours, in one of two schemes ----
  var cstext = [
    'diff --git a/W.cs b/W.cs',
    '--- a/W.cs',
    '+++ b/W.cs',
    '@@ -1,4 +1,4 @@',
    String.fromCharCode(32) + 'public class Wave // spawns them',
    '-    private int count = 3;',
    '+    private int count = 42;',
    String.fromCharCode(32) + '    var name = "combat";',
  ].join(String.fromCharCode(10));
  renderDiff(document.getElementById('diff'), cstext, null);
  var pick = function (cls) {
    return [].slice.call(document.querySelectorAll('#diff .' + cls)).map(function (e) { return e.textContent; });
  };
  seen.tkKeywords = pick('tk-kw');
  seen.tkStrings = pick('tk-st');
  seen.tkNumbers = pick('tk-nu');
  seen.tkComments = pick('tk-cm');
  seen.tkTypes = pick('tk-ty');
  seen.themeBefore = document.body.dataset.codeTheme;
  document.getElementById('ct-vs').click();
  seen.themeAfter = document.body.dataset.codeTheme;
  document.getElementById('ct-jb').click();
  seen.themeBack = document.body.dataset.codeTheme;
  // A file with no language of its own must stay plain rather than be guessed at.
  var plain = ['diff --git a/notes.txt b/notes.txt', '+++ b/notes.txt', '@@ -1 +1 @@', '+public class not code'].join(String.fromCharCode(10));
  renderDiff(document.getElementById('diff'), plain, null);
  seen.plainHasColour = document.querySelectorAll('#diff .tk-kw').length > 0;

  // Two-digit numbers on both sides: the case where a too-narrow column pushes its
  // digits out of their box and into the column beside it.
  var wide = [
    'diff --git a/x.cs b/x.cs',
    '@@ -95,6 +95,7 @@',
    ' keep',
    '+added',
    ' keep two',
  ].join(String.fromCharCode(10));
  renderDiff(document.getElementById('diff'), wide, null);
  var ink = null;
  var ctx = [].slice.call(document.querySelectorAll('#diff .ln')).filter(function (el) {
    var o = el.querySelector('.lno'), n = el.querySelector('.lnn');
    return o && n && o.textContent && n.textContent;
  })[0];
  if (ctx) {
    var rg = document.createRange();
    rg.selectNodeContents(ctx.querySelector('.lno'));
    var a = rg.getBoundingClientRect();
    rg.selectNodeContents(ctx.querySelector('.lnn'));
    var b = rg.getBoundingClientRect();
    ink = { gap: Math.round(b.left - a.right), old: ctx.querySelector(".lno").textContent, nw: ctx.querySelector(".lnn").textContent };
  }
  seen.gutterInk = ink;

  // The list has been re-rendered from the canned (empty) overview by the push above,
  // so the fixture is put back before anything is read off a row.
  state.overview.status = {
    staged: [], conflicted: [], untracked: [],
    unstaged: [
      { path: 'Assets/Scenes/UI/MainMenu.unity', code: 'M' },
      { path: 'Assets/Art/Sprites/HUD-32x32.png', code: 'M' },
      { path: 'Assets/Scripts/Boot.cs', code: 'M' },
    ],
  };
  state.overview.locks = {
    'Assets/Scenes/UI/MainMenu.unity': { state: 'self', owner: 'dev#1', branch: 'dev', mode: 'file', mergeable: false },
  };
  renderChanges();
  // ---- a .meta belongs to the asset beside it ----
  // Unity writes one per asset, so they always change in pairs; listed flat, four
  // scripts read as eight unrelated rows.
  state.overview.status = {
    staged: [], conflicted: [], untracked: [],
    unstaged: [
      { path: 'Assets/Scripts/Boot.cs', code: 'A' },
      { path: 'Assets/Scripts/Boot.cs.meta', code: 'A' },
      { path: 'Assets/Scripts/Player.cs', code: 'M' },
      { path: 'Assets/Scripts/Player.cs.meta', code: 'M' },
      // No asset for this one in the list: it IS the change, not a companion.
      { path: 'Assets/Scripts/Orphan.png.meta', code: 'M' },
    ],
  };
  renderChanges();
  var metaRows = [].map.call(document.querySelectorAll('#list-unstaged li[data-path]'), function (li) {
    return {
      path: li.dataset.path,
      nested: li.classList.contains('metarow'),
      pad: parseFloat(li.style.paddingLeft) || 0,
    };
  });
  seen.metaRows = metaRows;
  var one = document.querySelector('#list-unstaged li[data-path="Assets/Scripts/Boot.cs.meta"]');
  seen.metaStillARow = !!(one && one.ondblclick && one.onclick);
  seen.metaMenu = one ? fileMenuItems(one.dataset.path, false, null).filter(function (i) { return i !== 'sep'; }).length : 0;
  // Put the shared fixture back: the blocks after this one read rows off it.
  state.overview.status = {
    staged: [], conflicted: [], untracked: [],
    unstaged: [
      { path: 'Assets/Scenes/UI/MainMenu.unity', code: 'M' },
      { path: 'Assets/Art/Sprites/HUD-32x32.png', code: 'M' },
      { path: 'Assets/Scripts/Boot.cs', code: 'M' },
    ],
  };
  renderChanges();

  // A persistent index.lock is a recoverable Git problem, never a green Stage result.
  // Exercise the real renderer helper in Russian so both the decision and the translation
  // are visible at runtime. A failed operation must preserve the selection for Retry.
  var savedFailureLanguage = appCfg.language;
  appCfg.language = 'ru';
  applyLanguage('ru');
  var lockFailure = {
    ok: false, errorCode: 'GIT_INDEX_LOCKED', retryable: true,
    lockPath: 'D:/Projects/DemoGame/.git/index.lock', lockAgeMs: 10 * 60 * 1000,
    cleanupEligible: true, lockToken: 'lock-token-1',
    stderr: "fatal: Unable to create 'D:/Projects/DemoGame/.git/index.lock': File exists.",
  };
  window.probe.setStageResult(lockFailure);
  clearPicked();
  picked.unstaged.add('Assets/Scripts/Boot.cs');
  var moveCountBeforeFailure = pendingStageMoveHighlights.length;
  var failedStageResult = await runStageFiles(['Assets/Scripts/Boot.cs']);
  var stageErrorCard = document.querySelector('#toast-stack .toast:last-child');
  seen.failedStageTruthful = failedStageResult === false &&
    pendingStageMoveHighlights.length === moveCountBeforeFailure &&
    picked.unstaged.has('Assets/Scripts/Boot.cs');
  seen.indexLockHumanizedRu = !!stageErrorCard &&
    /блокиров|индекс/i.test(stageErrorCard.textContent) &&
    /index\.lock/i.test(stageErrorCard.textContent) &&
    !/fatal:/i.test(stageErrorCard.textContent);
  var lockActions = stageErrorCard ? [].slice.call(stageErrorCard.querySelectorAll('.toast-action')) : [];
  seen.indexLockHasRetry = lockActions.length === 2 && lockActions[0].textContent === 'Повторить';
  seen.indexLockHasCleanup = lockActions.length === 2 &&
    lockActions[1].classList.contains('danger') && /Удалить зависший index\.lock/i.test(lockActions[1].textContent);
  seen.indexLockActionsWrap = !!stageErrorCard &&
    getComputedStyle(stageErrorCard.querySelector('.toast-controls')).flexWrap === 'wrap';
  // A five-minute card must follow a live language change, including both actions.
  applyLanguage('en');
  lockActions = stageErrorCard ? [].slice.call(stageErrorCard.querySelectorAll('.toast-action')) : [];
  seen.indexLockRepaintsLanguage = !!stageErrorCard && /index/i.test(stageErrorCard.textContent) &&
    lockActions.length === 2 && lockActions[0].textContent === 'Retry' &&
    /Remove stale index\.lock/i.test(lockActions[1].textContent);
  applyLanguage('ru');
  lockActions = stageErrorCard ? [].slice.call(stageErrorCard.querySelectorAll('.toast-action')) : [];

  // Cancelling the destructive confirmation keeps the useful five-minute card and both
  // actions. The safe answer owns initial focus, so Enter can never delete a lock.
  window.probe.resetIndexLockRecovery();
  var stageCallsBeforeCleanup = window.probe.stageCalls();
  lockActions[1].click();
  await frames(4);
  seen.indexLockCleanupConfirmSafe = dlgOpen() &&
    document.activeElement === document.getElementById('confirm-no') &&
    document.getElementById('confirm-yes').classList.contains('danger');
  answer(false);
  await frames(4);
  lockActions = [].slice.call(stageErrorCard.querySelectorAll('.toast-action'));
  seen.indexLockCleanupCancelKeepsCard = stageErrorCard.isConnected &&
    window.probe.indexLockRecoveryCalls().length === 0 &&
    window.probe.stageCalls() === stageCallsBeforeCleanup &&
    lockActions.every(function (button) { return !button.disabled; });

  // A main-process safety refusal is a normal outcome: do not retry, do not hide the
  // original recovery route, and show a translated explanation beside it.
  window.probe.setIndexLockRecoveryResult({
    ok: false, errorCode: 'GIT_INDEX_LOCK_ACTIVE',
    lockPath: 'D:/Projects/DemoGame/.git/index.lock',
  });
  lockActions[1].click();
  await frames(3);
  answer(true);
  await frames(8);
  var recoveryCallsAfterRefusal = window.probe.indexLockRecoveryCalls();
  var activeLockCard = [].slice.call(document.querySelectorAll('#toast-stack .toast'))
    .filter(function (card) { return card !== stageErrorCard && /всё ещё используется/i.test(card.textContent); })[0];
  lockActions = [].slice.call(stageErrorCard.querySelectorAll('.toast-action'));
  seen.indexLockCleanupRefusalKeepsCard = stageErrorCard.isConnected && !!activeLockCard &&
    recoveryCallsAfterRefusal.length === 1 && window.probe.stageCalls() === stageCallsBeforeCleanup &&
    lockActions.every(function (button) { return !button.disabled; });
  if (activeLockCard) dismissToast(activeLockCard);

  // Once main safely quarantines the exact token, the captured operation is retried once.
  window.probe.setIndexLockRecoveryResult({ ok: true, removed: true, state: 'quarantined' });
  window.probe.setStageResult({ ok: true, staged: 1, blocked: [] });
  var recoveriesBeforeSuccess = window.probe.indexLockRecoveryCalls().length;
  var stagesBeforeSuccess = window.probe.stageCalls();
  lockActions[1].click();
  await frames(3);
  answer(true);
  await frames(16);
  var recoveryCallsAfterSuccess = window.probe.indexLockRecoveryCalls();
  var successfulRecoveryPayload = recoveryCallsAfterSuccess[recoveryCallsAfterSuccess.length - 1] || {};
  seen.indexLockCleanupRetriesOnce = recoveryCallsAfterSuccess.length === recoveriesBeforeSuccess + 1 &&
    window.probe.stageCalls() === stagesBeforeSuccess + 1 &&
    successfulRecoveryPayload.repo === state.repo && successfulRecoveryPayload.expectedToken === 'lock-token-1' &&
    !stageErrorCard.isConnected;

  // Eligibility is fail-closed in the renderer too: an age/token without the verified flag
  // keeps the ordinary safe Retry action and never draws a destructive control.
  showGitFailure({ ...lockFailure, cleanupEligible: false }, function () {}, { repo: state.repo });
  var ineligibleLockCard = document.querySelector('#toast-stack .toast:last-child');
  seen.indexLockIneligibleHasNoCleanup = !!ineligibleLockCard &&
    ineligibleLockCard.querySelectorAll('.toast-action').length === 1 &&
    !ineligibleLockCard.querySelector('.toast-action').classList.contains('danger');
  if (ineligibleLockCard) dismissToast(ineligibleLockCard);

  // Retry remains bound to the repository that failed. Switching tabs must never stage
  // the old path list in whichever repository happens to be open five minutes later.
  window.probe.setStageResult(lockFailure);
  clearPicked();
  picked.unstaged.add('Assets/Scripts/Boot.cs');
  await runStageFiles(['Assets/Scripts/Boot.cs']);
  stageErrorCard = document.querySelector('#toast-stack .toast:last-child');
  var repoBeforeRetryProbe = state.repo;
  var stageCallsBeforeWrongRepoRetry = window.probe.stageCalls();
  state.repo = 'C:/another/repository';
  var safeRetryAction = stageErrorCard && stageErrorCard.querySelector('.toast-action:not(.danger)');
  if (safeRetryAction) {
    safeRetryAction.click();
    await Promise.resolve();
  }
  seen.indexLockRetryBoundToRepo = window.probe.stageCalls() === stageCallsBeforeWrongRepoRetry;
  state.repo = repoBeforeRetryProbe;
  if (stageErrorCard && stageErrorCard.isConnected) dismissToast(stageErrorCard);

  window.probe.setUnstageResult(lockFailure);
  clearPicked();
  picked.staged.add('Assets/Scripts/Boot.cs');
  var failedUnstageResult = await runUnstageFiles(['Assets/Scripts/Boot.cs']);
  seen.failedUnstageTruthful = failedUnstageResult === false && picked.staged.has('Assets/Scripts/Boot.cs');
  var unstageErrorCard = document.querySelector('#toast-stack .toast:last-child');
  if (unstageErrorCard) dismissToast(unstageErrorCard);
  window.probe.setStageResult({ ok: true, staged: 1, blocked: [] });
  window.probe.setUnstageResult({ ok: true });
  clearPicked();

  // Pull used to bypass showGitFailure and display the raw Fetch + index.lock
  // paragraph with no actions. Drive the real dialog and both recovery buttons.
  var overviewBeforePullProbe = state.overview;
  var repoBeforePullProbe = state.repo;
  var pullLockFailure = { ...lockFailure, stderr:
    'From https://gitlab.com/ashen-depths/ashen-swarm\\n * branch dev -> FETCH_HEAD\\n' +
    lockFailure.stderr.replace('fatal:', 'error:') };
  document.querySelectorAll('#toast-stack .toast').forEach(dismissToast);
  window.probe.resetPullProbe();
  window.probe.resetIndexLockRecovery();
  window.probe.setIndexLockRecoveryResult({ ok: true, removed: true, state: 'quarantined' });
  await openPullDialog();
  document.getElementById('pull-remote').value = 'origin';
  document.getElementById('pull-branch').value = 'dev';
  document.getElementById('pull-branch').dispatchEvent(new Event('change'));
  document.getElementById('pull-rebase').checked = true;
  document.getElementById('pull-stash').checked = false;
  window.probe.setPullResults([pullLockFailure]);
  var pullFailed = await runPull();
  var pullCard = document.querySelector('#toast-stack .toast:last-child');
  var pullActions = pullCard ? Array.from(pullCard.querySelectorAll('.toast-action')) : [];
  var {operationId:capturedPullId, ...capturedPull} = window.probe.pullCalls()[0];
  seen.pullIndexLockHumanized = pullFailed === false && pullActions.length === 2 &&
    pullActions[0].textContent === 'Повторить' && pullActions[1].classList.contains('danger') &&
    /Удалить зависший index.lock/.test(pullActions[1].textContent) &&
    !/FETCH_HEAD|From https|Unable to create/.test(pullCard.textContent);
  seen.pullIndexLockDurable = !!pullCard && !!pullCard.querySelector('.toast-close') &&
    !!pullCard._dismissTimer && TOAST_ERROR_MS >= 300000 &&
    eventLog.some(function (entry) { return entry.message.includes(pullLockFailure.stderr); });
  // Changing the dialog must not change the old card's captured Pull options.
  document.getElementById('pull-remote').value = 'other';
  document.getElementById('pull-branch').value = 'main';
  document.getElementById('pull-rebase').checked = false;
  document.getElementById('pull-stash').checked = true;
  if (pullActions[1]) pullActions[1].click();
  await frames(3);
  answer(true);
  await frames(16);
  var pullRecovery = window.probe.indexLockRecoveryCalls()[0] || {};
  var pullRetry = window.probe.pullCalls()[1] || {};
  var {operationId:pullRetryId, ...pullRetryOptions} = pullRetry;
  var {operationId:pullRecoveryId, ...pullRecoveryOptions} = pullRecovery;
  seen.pullCleanupRetriesCapturedRequest = window.probe.pullCalls().length === 2 &&
    JSON.stringify(pullRetryOptions) === JSON.stringify(capturedPull) && Number.isSafeInteger(pullRetryId) &&
    pullRetryId !== capturedPullId &&
    pullRecovery.repo === capturedPull.repo && pullRecovery.expectedToken === lockFailure.lockToken &&
    Object.keys(pullRecoveryOptions).length === 2 && Number.isSafeInteger(pullRecoveryId) && !pullCard.isConnected;

  window.probe.setPullResults([pullLockFailure]);
  await runPullRequest(capturedPull);
  pullCard = document.querySelector('#toast-stack .toast:last-child');
  var pullsBeforeWrongRepo = window.probe.pullCalls().length;
  var recoveriesBeforeWrongRepo = window.probe.indexLockRecoveryCalls().length;
  state.repo = 'C:/another/repository';
  pullCard.querySelector('.toast-action:not(.danger)').click();
  await frames(3);
  seen.pullRetryRefusesAnotherRepo = window.probe.pullCalls().length === pullsBeforeWrongRepo && pullCard.isConnected;
  state.repo = repoBeforePullProbe;
  pullCard.querySelector('.toast-action.danger').click();
  await frames(3);
  state.repo = 'C:/another/repository';
  answer(true);
  await frames(4);
  seen.pullCleanupRefusesChangedRepo = window.probe.indexLockRecoveryCalls().length === recoveriesBeforeWrongRepo &&
    window.probe.pullCalls().length === pullsBeforeWrongRepo && pullCard.isConnected;
  state.repo = repoBeforePullProbe;
  dismissToast(pullCard);

  window.probe.setPullResults([{ ...pullLockFailure, cleanupEligible: false }]);
  await runPullRequest(capturedPull);
  pullCard = document.querySelector('#toast-stack .toast:last-child');
  seen.pullFreshLockRetryOnly = pullCard.querySelectorAll('.toast-action').length === 1 &&
    !pullCard.querySelector('.toast-action.danger');
  dismissToast(pullCard);
  window.probe.setPullResults([{ ok: false, stderr: "Unable to create 'D:/repo/.git/index.lock': Permission denied" }]);
  await runPullRequest(capturedPull);
  pullCard = document.querySelector('#toast-stack .toast:last-child');
  seen.pullPermissionErrorNotLockCleanup = !pullCard.querySelector('.toast-action') && /Permission denied/.test(pullCard.textContent);
  dismissToast(pullCard);

  // The automatic-stash retry must route failures through the same checked card.
  window.probe.resetPullProbe();
  window.probe.setPullResults([{ ok: false, stderr: 'Local changes would be overwritten by merge' }, pullLockFailure]);
  var stashPullPromise = runPullRequest(capturedPull);
  await frames(4);
  answer(true);
  await stashPullPromise;
  pullCard = document.querySelector('#toast-stack .toast:last-child');
  seen.pullStashFailureHasRecovery = window.probe.pullCalls().length === 2 &&
    window.probe.pullCalls()[0].stash === false && window.probe.pullCalls()[1].stash === true &&
    pullCard.querySelectorAll('.toast-action').length === 2;
  pullCard.querySelector('.toast-action.danger').click();
  await frames(3);
  answer(true);
  await frames(16);
  var finalStashPull = window.probe.pullCalls()[2] || {};
  var {operationId:finalStashPullId, ...finalStashPullOptions} = finalStashPull;
  seen.pullStashCleanupRetainsOptions = window.probe.pullCalls().length === 3 &&
    JSON.stringify(finalStashPullOptions) === JSON.stringify({ ...capturedPull, stash: true }) &&
    Number.isSafeInteger(finalStashPullId);
  // Nor may accepting the stash offer after changing tabs invoke Git in either repo.
  window.probe.setPullResults([{ ok: false, stderr: 'Local changes would be overwritten by merge' }]);
  stashPullPromise = runPullRequest(capturedPull);
  await frames(4);
  var pullsBeforeStashRepoChange = window.probe.pullCalls().length;
  state.repo = 'C:/another/repository';
  answer(true);
  await stashPullPromise;
  seen.pullStashConfirmationBoundToRepo = window.probe.pullCalls().length === pullsBeforeStashRepoChange;
  state.repo = repoBeforePullProbe;
  state.overview = overviewBeforePullProbe;
  // Successful Pull refreshed the cached overview too. Restore both fixture
  // layers, or the later Stage status-only probe inherits empty canned locks.
  cacheModel(repoBeforePullProbe, { overview: overviewBeforePullProbe });
  window.probe.resetPullProbe();
  document.querySelectorAll('#toast-stack .toast').forEach(dismissToast);

  // A zero-exit Git command is not enough for a green card: the freshly read status has
  // to show the row really moved. Then exercise a real confirmed move in both directions.
  state.overview.status = {
    staged: [], unstaged: [{ path: 'Assets/Scripts/Boot.cs', code: 'M' }], untracked: [], conflicted: [],
  };
  window.probe.setLocalOverview(null);
  picked.unstaged.add('Assets/Scripts/Boot.cs');
  window.probe.setStatusAndBranch({ status: state.overview.status, branch: {branch: 'dev'} });
  var stageNoMove = await runStageFiles(['Assets/Scripts/Boot.cs']);
  seen.stageSuccessNeedsFreshStatus = stageNoMove === false && picked.unstaged.has('Assets/Scripts/Boot.cs');
  var noMoveCard = document.querySelector('#toast-stack .toast:last-child');
  if (noMoveCard) dismissToast(noMoveCard);

  window.probe.setLocalOverview({ status: {
    staged: [{ path: 'Assets/Scripts/Boot.cs', code: 'M' }], unstaged: [], untracked: [], conflicted: [],
  } });
  window.probe.setStatusAndBranch({ status: {
    staged: [{ path: 'Assets/Scripts/Boot.cs', code: 'M' }], unstaged: [], untracked: [], conflicted: [],
  }, branch: {branch: 'dev'} });
  var stageConfirmed = await runStageFiles(['Assets/Scripts/Boot.cs']);
  seen.stageCompletionTimed = [...$('toast-stack').children].some(box => box._messageKey === 'stage.done' && Number.isFinite(box._durationMs) && box.textContent.includes(' · '));
  window.probe.setLocalOverview({ status: {
    staged: [], unstaged: [{ path: 'Assets/Scripts/Boot.cs', code: 'M' }], untracked: [], conflicted: [],
  } });
  window.probe.setStatusAndBranch({ status: {
    staged: [], unstaged: [{ path: 'Assets/Scripts/Boot.cs', code: 'M' }], untracked: [], conflicted: [],
  }, branch: {branch: 'dev'} });
  var unstageConfirmed = await runUnstageFiles(['Assets/Scripts/Boot.cs']);
  seen.stageMovesConfirmedByStatus = stageConfirmed === true && unstageConfirmed === true;
  seen.unstageCompletionTimed = [...$('toast-stack').children].some(box => box._messageKey === 'unstage.done' && Number.isFinite(box._durationMs) && box.textContent.includes(' · '));
  window.probe.setLocalOverview(null);
  window.probe.setStatusAndBranch(null);
  clearPicked();
  state.overview.status = {
    staged: [], conflicted: [], untracked: [],
    unstaged: [
      { path: 'Assets/Scenes/UI/MainMenu.unity', code: 'M' },
      { path: 'Assets/Art/Sprites/HUD-32x32.png', code: 'M' },
      { path: 'Assets/Scripts/Boot.cs', code: 'M' },
    ],
  };
  appCfg.language = savedFailureLanguage;
  applyLanguage(savedFailureLanguage);

  // ---- behind, and the stash ----
  // A file the shared branch moved on without us is not a lock question - nobody is
  // holding it - so it gets its own mark, and it has to survive alongside a lock badge.
  state.overview.stale = ['Assets/Scenes/UI/MainMenu.unity'];
  setStale(state.overview.stale);
  renderChanges();
  var staleRow = document.querySelector('#list-unstaged li[data-path="Assets/Scenes/UI/MainMenu.unity"]');
  var cleanRow = document.querySelector('#list-unstaged li[data-path="Assets/Art/Sprites/HUD-32x32.png"]');
  seen.staleBadge = staleRow ? !!staleRow.querySelector('.lockbadge.behind') : null;
  seen.staleKeptLock = staleRow ? staleRow.querySelectorAll('.lockbadge').length : 0;
  seen.cleanNoBadge = cleanRow ? !!cleanRow.querySelector('.lockbadge.behind') : null;
  state.overview.stale = [];
  setStale([]);
  renderChanges();

  // Stash sits in the file menu, on unstaged rows only - there is nothing to set aside
  // about a file whose change is already in the index.
  var uMenu = fileMenuItems('Assets/Scenes/UI/MainMenu.unity', false, null).filter(function (i) { return i !== 'sep'; });
  var sMenu = fileMenuItems('Assets/Scenes/UI/MainMenu.unity', true, null).filter(function (i) { return i !== 'sep'; });
  seen.stashInUnstaged = uMenu.filter(function (i) { return /^Stash/.test(String(i.label || '')); }).length;
  seen.stashInStaged = sMenu.filter(function (i) { return /^Stash/.test(String(i.label || '')); }).length;

  window.probe.resetUnstageCalls();
  var stashItem = uMenu.filter(function (i) { return /^Stash/.test(String(i.label || '')); })[0];
  if (stashItem) stashItem.action();
  await frames(6);
  seen.stashPushed = window.probe.stashPushCalls();
  // Stashing must ask for a lock sync at once: the file on disk goes back to the shared
  // version, so the claim has to be re-derived rather than read off a working tree that
  // now looks untouched. Without it the row sat there with no lock badge.
  seen.stashAskedForSync = window.probe.pollNowCalls() > 0;

  // The list shows what is inside each entry, not the raw git line.
  renderStashes((await window.api.invoke('git:stashList')).data);
  var rows = [].slice.call(document.querySelectorAll('#side-stashes li'));
  seen.stashRows = rows.map(function (li) {
    return { text: li.textContent.replace(/\s+/g, ' ').trim(), title: li.title };
  });
  seen.stashSectionShown = !document.getElementById('sec-stashes').classList.contains('hidden');

  // ---- the event log, the reconnect banner (self-contained, guarded) ----
  try {
    // Wipe any dismissal/owner keys a previous run persisted, or the banner starts hidden.
    Object.keys(window.localStorage).filter(function (k) { return /^gc-(move-dismiss|owner-seen)/.test(k); })
      .forEach(function (k) { window.localStorage.removeItem(k); });
    window.localStorage.removeItem('gc-event-log');
    eventLog.length = 0;
    var realToastSetTimeout = window.setTimeout;
    var toastDelays = [];
    var durableErrorCard, simpleProblemCard;
    try {
      // Record the scheduled durations without making this smoke test wait five minutes.
      window.setTimeout = function (_fn, ms) { toastDelays.push(ms); return 0; };
      durableErrorCard = toast('a merge failed badly', 'err', null, { critical: true });
      toast('Pulled', 'ok');
      toast('Fetched', 'ok');
      simpleProblemCard = toast('a stash could not reapply', 'warn');
    } finally {
      window.setTimeout = realToastSetTimeout;
    }
    seen.toastErrorDuration = toastDelays[0];
    seen.toastProblemDuration = toastDelays[toastDelays.length - 1];
    seen.toastErrorSurvivesSuccess = durableErrorCard.isConnected;
    seen.toastCardsStack = document.querySelectorAll('#toast-stack .toast').length >= 4;
    seen.toastErrorIsAssertive = durableErrorCard.getAttribute('role') === 'alert' &&
      durableErrorCard.getAttribute('aria-live') === 'assertive';
    seen.toastProblemIsPolite = simpleProblemCard.getAttribute('role') === 'status' &&
      simpleProblemCard.getAttribute('aria-live') === 'polite';
    var toastClose = durableErrorCard.querySelector('.toast-close');
    seen.toastCloseAccessible = !!toastClose && !!toastClose.getAttribute('aria-label');
    if (toastClose) toastClose.click();
    seen.toastCloseRemovesOne = !durableErrorCard.isConnected && simpleProblemCard.isConnected;
    seen.logKeepsErrors = eventLog.some(function (e) { return /merge failed/.test(e.message); });
    seen.logKeepsWarns = eventLog.some(function (e) { return /stash could not/.test(e.message); });
    seen.logDropsRoutine = !eventLog.some(function (e) { return /Pulled|Fetched/.test(e.message); });
    for (var ti = 0; ti < MAX_TOAST_CARDS + 8; ti++) toast('routine ' + ti, 'ok');
    seen.toastStackBounded = document.querySelectorAll('#toast-stack .toast').length <= MAX_TOAST_CARDS;
    showLogTab(true);
    seen.logRendered = document.querySelectorAll('#log-out .log-row').length;

    // More simultaneous Git failures than fit must not evict the oldest before five
    // minutes. Fold overflow into one critical summary and keep exact entries in Log.
    Array.from(document.querySelectorAll('#toast-stack .toast')).forEach(dismissToast);
    var criticalBurst = [];
    var burstRealSetTimeout = window.setTimeout;
    try {
      window.setTimeout = function (_fn, _ms) { return 0; };
      for (var ci = 0; ci < MAX_CRITICAL_TOASTS + 3; ci++) {
        criticalBurst.push(toast('critical burst ' + ci, 'err'));
      }
    } finally {
      window.setTimeout = burstRealSetTimeout;
    }
    var criticalSummary = document.querySelector('#toast-stack [data-toast-overflow="1"]');
    seen.toastCriticalOverflow = criticalBurst[0].isConnected && !!criticalSummary &&
      document.querySelectorAll('#toast-stack .toast[data-toast-critical="1"]').length === MAX_CRITICAL_TOASTS + 1 &&
      /3/.test(criticalSummary.textContent || '');
    seen.toastDefaultErrorCritical = criticalBurst[0].getAttribute('role') === 'alert' &&
      criticalBurst[0].getAttribute('aria-live') === 'assertive';
    Array.from(document.querySelectorAll('#toast-stack .toast')).forEach(dismissToast);

    // Rows must not paint on top of one another. An info row once carried a bare "info"
    // class, which matched the global round (!) badge rule - inline-flex, 15px square,
    // flex:none - so the row became a badge, a long URL spilled out of it and the next
    // entry was drawn over the top. Measured, because it is a layout bug: nothing throws.
    document.querySelector('.term-wrap').classList.remove('hidden');
    eventLog.length = 0;
    logEvent('info', 'Announce origin move to https://gitlab.com/ashen-depths/ashen-swarm.git');
    logEvent('err', 'could not reach origin to tell the team; nothing changed.');
    showLogTab(true);
    var lrows = Array.from(document.querySelectorAll('#log-out .log-row')).map(function (r) {
      var b = r.getBoundingClientRect();
      var m = r.querySelector('.log-msg').getBoundingClientRect();
      return { top: b.top, h: b.height, w: b.width, mh: m.height, mw: m.width };
    });
    seen.logRowCount = lrows.length;
    seen.logRowsFullWidth = lrows.length === 2 && lrows.every(function (r) { return r.w > 200 && r.mw > 100; });
    seen.logRowsNoOverlap = lrows.length === 2 && lrows[1].top >= lrows[0].top + lrows[0].mh;
    // Both panels must be selectable: the body forbids selection, and a git error you
    // cannot copy is a git error you retype into a chat by hand.
    seen.logSelectable = getComputedStyle(document.getElementById('log-out')).userSelect;
    seen.consoleSelectable = getComputedStyle(document.getElementById('term-out')).userSelect;
    // ...and a right-click offers to take one line, or all of them.
    var lrow = document.querySelector('#log-out .log-row');
    if (lrow) lrow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 60 }));
    seen.logMenu = Array.from(document.querySelectorAll('#ctx-menu .ctx-label')).map(function (n) { return n.textContent; });
    closeContextMenu();
    // Clear empties the git console; on the log tab it has nothing to act on.
    seen.clearHiddenOnLog = document.getElementById('term-clear').classList.contains('hidden');
    // The tabs must not read as two more actions next to Clear and Hide.
    seen.tabsAreSegmented = !!document.querySelector('.term-tabs .term-tab') &&
      !document.getElementById('term-tab-log').classList.contains('link');
    document.querySelector('.term-wrap').classList.add('hidden');
    showLogTab(false);
    seen.clearBackOnConsole = !document.getElementById('term-clear').classList.contains('hidden');

    var mk = function (over) {
      return Object.assign({
        initialized: true, owner: 'bob#1', remote: 'origin',
        isOwner: false, remoteMoveOwnerId: 'alice#9', remoteMoveOwnerName: 'alice',
        remoteMove: { oldUrl: 'https://old.example.com/x.git', newUrl: 'https://new.example.com/x.git',
          announcedBy: 'alice#9', announcedByName: 'alice', updatedAt: '2026-07-23T20:00:00Z' },
        remoteMoveTrusted: true, originUrl: 'https://old.example.com/x.git',
      }, over || {});
    };
    try { window.localStorage.setItem('gc-owner-seen:' + state.repo, 'alice#9'); } catch (e) {}
    var rb = document.getElementById('reconnect-banner');
    var link = function () { return document.querySelector('#reconnect-banner .rb-actions .link'); };

    renderReconnect(mk());
    seen.bannerOnMove = !rb.classList.contains('hidden');
    renderReconnect(mk({ originUrl: 'https://new.example.com/x.git' }));
    seen.bannerHiddenWhenApplied = rb.classList.contains('hidden');
    renderReconnect(mk({ remoteMoveTrusted: false }));
    seen.bannerHiddenUntrusted = rb.classList.contains('hidden');
    renderReconnect(mk());
    if (link()) link().click();
    renderReconnect(mk());
    seen.dismissSticks = rb.classList.contains('hidden');
    var m2 = { oldUrl: 'https://old.example.com/x.git', newUrl: 'https://new.example.com/x.git',
      announcedBy: 'alice#9', announcedByName: 'alice', updatedAt: '2026-07-24T09:00:00Z' };
    renderReconnect(mk({ remoteMove: m2 }));
    seen.newerReShows = !rb.classList.contains('hidden');
    renderReconnect(mk({ remoteMoveOwnerId: 'mallory#7' }));
    seen.ownerChangeIsRed = !rb.classList.contains('hidden') && rb.classList.contains('danger');
    rb.classList.add('hidden');

    // URL equality (mirrors engine sameUrl): scp and ssh-with-user spellings of one repo are
    // equal (else the banner nags a teammate already on the new host); a trailing .GIT is
    // case-insensitive and the host is case-insensitive (DNS); but the PATH is case-sensitive
    // (self-hosted backends serve TeamA/x and teama/x as different repos - folding would hide
    // a real move); and a different scheme stays a different endpoint.
    seen.sameUrlScpVsSsh = sameUrlClient('git@h.com:o/r.git', 'ssh://git@h.com/o/r') === true;
    seen.sameUrlDotGitCase = sameUrlClient('https://h.com/o/repo.GIT', 'https://h.com/o/repo') === true;
    seen.sameUrlHostCase = sameUrlClient('https://H.COM/o/repo', 'https://h.com/o/repo') === true;
    seen.sameUrlPathCase = sameUrlClient('https://h.com/o/Repo', 'https://h.com/o/repo') === false;
    seen.sameUrlKeepsScheme = sameUrlClient('https://h.com/o/r', 'ssh://h.com/o/r') === false;
  } catch (e) { seen.migrationError = String(e && e.message || e); }

  // ---- reconnect applies the URL on screen, not a previous open's frozen one ----
  // The confirm button is a static modal control. If openReconnect wired its onclick only
  // after the awaited pre-flight, a click during a re-announced move's pre-flight would fire
  // the handler left by the earlier open and repoint origin to the WRONG url. The handler
  // is now wired synchronously, so the button always applies the url currently shown.
  try {
    window.probe.resetSetRemoteUrlCalls();
    var mvA = { oldUrl: 'https://old.example.com/x.git', newUrl: 'https://a.example.com/x.git',
      announcedBy: 'alice#9', updatedAt: '2026-07-24T09:00:00Z' };
    var mvB = { oldUrl: 'https://old.example.com/x.git', newUrl: 'https://b.example.com/x.git',
      announcedBy: 'alice#9', updatedAt: '2026-07-24T10:00:00Z' };
    await openReconnect(mvA);                       // completes: button now wired to A
    document.getElementById('reconnect-modal').classList.add('hidden'); // user cancels
    var p = openReconnect(mvB);                      // re-announced move, pre-flight in flight
    seen.reconnectShowsLatest = document.getElementById('reconnect-new').textContent === mvB.newUrl;
    var go = document.getElementById('reconnect-go');
    if (go && go.onclick) go.onclick();              // click DURING mvB's pre-flight window
    await p;
    var setUrlCalls = window.probe.setRemoteUrlCalls();
    seen.reconnectAppliedShown = setUrlCalls.length > 0 && setUrlCalls[setUrlCalls.length - 1] === mvB.newUrl;
    seen.reconnectNeverAppliedStale = setUrlCalls.indexOf(mvA.newUrl) === -1;
    document.getElementById('reconnect-modal').classList.add('hidden');
  } catch (e) { seen.reconnectApplyError = String(e && e.message || e); }

  // ---- a preview is not re-read when nothing about the file moved ----
  // Staging does not change one byte of a file, but the refresh after it asked for the whole
  // thing again - 286ms and 60 MB of base64 for a large sound, twice per click.
  try {
    window.probe.resetReadFileCalls();
    await previewBinary('Assets/Snd.png');
    await previewBinary('Assets/Snd.png');
    seen.previewReads = window.probe.readFileCalls().join(',');
    // A different file is a real read, not a stat.
    await previewBinary('Assets/Other.png');
    seen.previewReadsAfterSwitch = window.probe.readFileCalls().join(',');

    // A previewed file that leaves every change list - committed, discarded - must not keep
    // its preview on screen. Its working copy is unchanged and still on disk, so the preview
    // would gladly redraw it beside "No local changes".
    var savedOv = state.overview;
    state.overview = { status: { staged: [], unstaged: [{ path: 'Assets/Snd.png' }], untracked: [], conflicted: [] }, refsSig: 'x' };
    await selectFile('Assets/Snd.png', false, false);
    seen.previewShownWhileListed = !!document.querySelector('#diff .preview') && state.selected !== null;
    // Now it is committed away: gone from every list.
    state.overview = { status: { staged: [], unstaged: [], untracked: [], conflicted: [] }, refsSig: 'x' };
    renderChanges();
    seen.previewClearedAfterCommit = state.selected === null &&
      !document.querySelector('#diff .preview') && document.getElementById('diff-head').textContent === '';
    state.overview = savedOv;
    if (savedOv) renderChanges();
  } catch (e) { seen.previewError = String(e && e.message || e); }

  // ---- avatars: initial first, real picture in place afterwards ----
  try {
    // The stub answers every request with the whole canned map, so the commit list above
    // has already cached this one. Start from nothing, or "initial first" cannot be seen.
    avatarCache.clear();
    avatarAsked.clear();
    var avHost = document.createElement('div');
    avHost.innerHTML = avatarHTML('GrandMax', 'GrandMax@Example.com');
    document.body.appendChild(avHost);
    seen.avatarInitialFirst = !!avHost.querySelector('.avatar') && !avHost.querySelector('.avatar img');
    await loadAvatars(['GrandMax@Example.com']);
    seen.avatarSwappedIn = !!avHost.querySelector('.avatar.has-pic img');
    // An address nobody has a picture for keeps its initial rather than going blank.
    var avHost2 = document.createElement('div');
    avHost2.innerHTML = avatarHTML('NeTBoyBot', 'nobody@example.com');
    document.body.appendChild(avHost2);
    await loadAvatars(['nobody@example.com']);
    seen.avatarKeepsInitial = !avHost2.querySelector('img') &&
      (avHost2.querySelector('.avatar').textContent || '').trim() === 'N';
    avHost.remove(); avHost2.remove();
  } catch (e) { seen.avatarError = String(e && e.message || e); }

  // ---- Del is an unstage key ----
  // It used to open a dialog whose other button threw the work away for good, one key
  // over from Backspace. Last in this driver: unstaging refreshes from the canned
  // (empty) overview, so the file rows are gone afterwards.
  var pressDel = function () {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
  };
  window.probe.resetUnstageCalls();
  clearPicked();
  picked.unstaged.add('Assets/Scenes/UI/MainMenu.unity');
  pressDel();
  await frames(4);
  seen.delFromUnstaged = window.probe.unstageCalls();

  window.probe.resetUnstageCalls();
  clearPicked();
  picked.staged.add('Assets/Scripts/Player.cs');
  pressDel();
  await frames(4);
  seen.delFromStaged = window.probe.unstageCalls();

  window.probe.resetUnstageCalls();
  clearPicked();
  pressDel();
  await frames(4);
  seen.delFromNothing = window.probe.unstageCalls();

  // Discard belongs in the UNSTAGED pane only: in Staged the answer is Unstage, and a
  // second, irreversible option beside it would be a trap.
  var labels = function (items) { return items.filter(function (i) { return i !== 'sep'; })
    .map(function (i) { return String(i.label || ''); }).join(' | '); };
  seen.menuUnstagedFile = labels(fileMenuItems('Assets/Scenes/UI/MainMenu.unity', false, null));
  seen.menuStagedFile = labels(fileMenuItems('Assets/Scenes/UI/MainMenu.unity', true, null));
  seen.menuUnstagedDir = labels(folderMenuItems('Assets/Scenes', false));
  seen.menuStagedDir = labels(folderMenuItems('Assets/Scenes', true));
  // ...and it has to look destructive wherever it is offered.
  seen.discardIsDanger = fileMenuItems('Assets/Scenes/UI/MainMenu.unity', false, null)
    .filter(function (i) { return i !== 'sep' && /discard/i.test(String(i.label || '')); })
    .every(function (i) { return i.danger === true; });

  return seen;
})()`;

/** Drives the UI the way a person doing the smoke test is supposed to. */
const DRIVE = `(() => {
  const out = {};
  document.getElementById('empty').classList.add('hidden');
  document.getElementById('setup-gate').classList.add('hidden');
  document.getElementById('sidebar').classList.remove('hidden');

  state.repo = 'C:/fake/repo';
  state.overview = {
    status: {
      staged: [{ path: 'Assets/Scripts/Player.cs', code: 'M' }],
      unstaged: [
        { path: 'Assets/Scenes/UI/MainMenu.unity', code: 'M' },
        { path: 'Assets/Art/Sprites/HUD-32x32.png', code: 'M' },
        { path: 'Assets/Scripts/Boot.cs', code: 'M' },
      ],
      conflicted: [],
      untracked: ['Assets/New Folder/notes \\u00fc.txt'],
    },
    locks: {
      // A scene: git cannot merge it, so any claim is a wall - mergeable false.
      'Assets/Scenes/UI/MainMenu.unity': { state: 'self', owner: 'dev#1', branch: 'dev', mode: 'file', mergeable: false },
      // Code someone escalated on purpose: mergeable, but shut to everyone.
      'Assets/Scripts/Boot.cs': { state: 'self', owner: 'dev#1', branch: 'dev', mode: 'file', mergeable: true, escalated: true, regions: [{ s: 12, e: 14 }] },
      // The same file kind left as a Lite Lock: only these lines are claimed.
      'Assets/Art/Sprites/HUD-32x32.png': { state: 'self', owner: 'dev#1', branch: 'dev', mode: 'lite', mergeable: true, escalated: false, regions: [{ s: 4, e: 9 }] },
    },
    branch: { branch: 'dev', ahead: 2, behind: 1, upstream: 'origin/dev' },
    coordination: { initialized: true, owner: 'dev#1', integrationBranch: 'dev',
      policy: 'defer', mine: [], others: [], queue: [] },
  };

  // ---- Local Changes ----
  setView('changes');
  renderChanges();
  // The list is a tree: folder rows are <li> too, so a FILE row is one carrying a path.
  var rows = Array.from(document.querySelectorAll('#list-unstaged li[data-path]'));
  out.unstagedRows = rows.length;
  // The row shows the NAME; the full path lives on the row and in its tooltip.
  out.unstagedTexts = rows.map(function (li) { var e = li.querySelector('.fname'); return e ? e.textContent : ''; });
  out.unstagedPaths = rows.map(function (li) { return li.dataset.path || ''; });
  // The status letter each row shows. A new file must read as an addition, not as git's
  // plumbing "?" - which also rendered uncoloured, since only M/A/D/R/U are styled.
  out.unstagedCodes = rows.map(function (li) { var e = li.querySelector('.code'); return e ? e.textContent : ''; });
  out.unstagedDirs = document.querySelectorAll('#list-unstaged li.dirrow').length;
  var chips = document.createElement("div");
  chips.innerHTML = reflabelHTML(['HEAD -> UI_Update_#6', 'origin/dev', 'dev', 'tag: v1.4.0']);
  out.refChips = [].map.call(chips.querySelectorAll(".reflabel"), function (el) {
    return { cls: el.className, text: el.textContent.trim(), title: el.getAttribute("title") || "" };
  });
  var badgeOf = function (path) {
    var li = document.querySelector('#list-unstaged li[data-path="' + path + '"]');
    var b = li && li.querySelector('.lockbadge');
    return b ? { text: b.textContent, lite: b.classList.contains('lite') } : null;
  };
  out.fullBadge = badgeOf('Assets/Scenes/UI/MainMenu.unity');
  out.liteBadge = badgeOf('Assets/Art/Sprites/HUD-32x32.png');
  out.escBadge = badgeOf('Assets/Scripts/Boot.cs');
  // Nesting has to be visible: a file must sit further right than the folder holding it,
  // and the deepest folder row is the one directly above the first file row.
  var allRows = Array.from(document.querySelectorAll('#list-unstaged li'));
  out.nesting = allRows.map(function (li) {
    return { dir: li.classList.contains('dirrow'), pad: parseInt(li.style.paddingLeft, 10) || 0 };
  });
  // A folder must be actionable by double-click, not only through the context menu.
  var firstDir = document.querySelector('#list-unstaged li.dirrow');
  out.dirHasDblClick = !!(firstDir && typeof firstDir.ondblclick === 'function');
  out.stagedRows = document.querySelectorAll('#list-staged li[data-path]').length;

  // ---- All Commits ----
  state.commits = Array.from({ length: 120 }, function (_, i) {
    return {
      sha: String(i).padStart(40, 'a'), short: 'sha' + i,
      parents: i < 119 ? [String(i + 1).padStart(40, 'a')] : [],
      author: 'dev', email: 'd@x', ts: Date.now() - i * 3600000,
      subject: 'commit subject number ' + i,
      refs: i === 0 ? ['HEAD -> dev', 'origin/dev', 'test'] : [],
    };
  });
  state.graph = computeGraph(state.commits);
  setView('history');
  renderCommitRows(true);
  const trs = Array.from(document.getElementById('commit-rows').children);
  const real = trs.filter(function (t) { return !t.classList.contains('vspace'); });
  out.commitRowsDrawn = real.length;
  out.commitScrollHeight = document.getElementById('history-top').scrollHeight;
  out.firstRowRefLabels = real.length ? real[0].querySelectorAll('.reflabel').length : 0;
  const subj = real.length ? real[0].querySelector('.c-subj') : null;
  out.firstRowSubject = subj ? subj.textContent : '';

  // ---- Ctrl+F over the history ----
  (function () {
    var set = function (v) { document.getElementById('csearch-input').value = v; applyCommitSearch(); };
    var pressCtrlF = function (key) {
      document.dispatchEvent(new KeyboardEvent('keydown',
        { key: key, code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }));
      return !document.getElementById('commit-search').classList.contains('hidden');
    };
    // The actual shortcut, both layouts. On a Russian layout the physical F key TYPES "а",
    // so a check against e.key opened nothing at all for those users - and calling
    // openCommitSearch() directly, as the rest of this block does, never notices.
    closeCommitSearch();
    out.searchCtrlFRussian = pressCtrlF('а');
    closeCommitSearch();
    out.searchCtrlFLatin = pressCtrlF('f');
    closeCommitSearch();

    openCommitSearch();
    out.searchOpens = !document.getElementById('commit-search').classList.contains('hidden');
    // A subject that matches exactly one commit.
    set('number 42');
    out.searchExactCount = document.getElementById('csearch-count').textContent;
    var cur = document.querySelector('#commit-rows tr.csearch-current');
    out.searchCurrentSubj = cur ? (cur.querySelector('.c-subj') || {}).textContent : '';
    out.searchKeywordMarks = cur ? cur.querySelectorAll('.c-subj mark').length : 0;
    out.searchDimsOthers = !!document.querySelector('#commit-rows tr.csearch-dim');
    out.searchWholeRowHit = !!(cur && cur.classList.contains('csearch-hit'));
    // A one-word query hits many; stepping moves the current one.
    set('number');
    var n1 = document.getElementById('csearch-count').textContent;
    stepCommitSearch(1);
    var n2 = document.getElementById('csearch-count').textContent;
    out.searchManyThenStep = n1 + '|' + n2;
    // Fuzzy: a typo is a near match, and the toggle turns it off.
    set('numbir 42');
    out.searchSimilarFound = !!document.querySelector('#commit-rows tr.csearch-similar');
    document.getElementById('csearch-fuzzy').checked = false;
    document.getElementById('csearch-fuzzy').dispatchEvent(new Event('change'));
    out.searchSimilarGoneWhenOff = document.getElementById('csearch-count').classList.contains('none');
    document.getElementById('csearch-fuzzy').checked = true;
    document.getElementById('csearch-fuzzy').dispatchEvent(new Event('change'));
    closeCommitSearch();
    out.searchClosed = document.getElementById('commit-search').classList.contains('hidden') &&
      !document.querySelector('#commit-rows tr.csearch-dim');
  })();

  // Scrolling must not move the columns. With table-layout:fixed the browser sizes
  // columns from the FIRST ROW, and once the list is scrolled the first row is a colspan
  // spacer - which reflowed the whole table into five equal columns halfway down.
  const colLefts = () => {
    const row = Array.from(document.getElementById('commit-rows').children)
      .find(function (t) { return !t.classList.contains('vspace'); });
    return row ? Array.from(row.children).map(function (td) {
      return Math.round(td.getBoundingClientRect().left);
    }) : [];
  };
  out.colsAtTop = colLefts();
  const histBox = document.getElementById('history-top');
  histBox.scrollTop = 60 * 30;
  renderCommitRows();
  out.colsScrolled = colLefts();
  histBox.scrollTop = 0;
  renderCommitRows();

  // The graph must fit the column it is given: the cell's own padding comes out of that
  // same width, so sizing the column to the drawing alone clipped the leftmost lane.
  const gcell = document.querySelector('#commit-rows .c-graph');
  const gsvg = gcell ? gcell.querySelector('svg') : null;
  out.graphFits = !!(gcell && gsvg) &&
    gsvg.getBoundingClientRect().right <= gcell.getBoundingClientRect().right + 0.5;

  // Only the tab you are looking at is built. Building all three meant a commit touching
  // two thousand files rendered two thousand rows twice over.
  state.commitTab = 'commit';
  state.tabDrawn = { commit: false, changes: false, tree: false };
  state.tabFiles = [{ path: 'a/b.cs', code: 'M' }, { path: 'a/c.cs', code: 'M' }];
  document.getElementById('commit-files').innerHTML = '';
  drawTab('commit', state.commits[0]);
  out.changesEmptyWhileOnCommitTab = document.getElementById('commit-files').children.length === 0;
  drawTab('changes', state.commits[0]);
  out.changesBuiltAfterSwitch = document.getElementById('commit-files').children.length > 0;

  // ---- the three detail tabs ----
  out.tabs = [];
  ['commit', 'changes', 'tree'].forEach(function (t) {
    setCommitTab(t);
    out.tabs.push({ tab: t, visible: !document.getElementById('cpane-' + t).classList.contains('hidden') });
  });
  setCommitTab('commit');

  // ---- Coordination ----
  setView('coord');
  out.coordVisible = !document.getElementById('view-coord').classList.contains('hidden');
  // "away" on its own tells nobody anything, and a held file you cannot look inside makes
  // "wait for it" a guess. Both are checked on a real row.
  (function () {
    paintCoordBoard({ initialized: true, owner: 'dev#1', others: [{ path: 'Assets/Fonts/A.asset', owner: 'Peer#1', mode: 'file' }],
      members: [{ owner: 'Peer#1', ownerName: 'Peer', away: true, lastSeen: Date.now() - 7200000 }] });
    var row = document.querySelector('#coord-main .cb-row');
    if (row) row.click();
    var box = document.getElementById('coord-inspect');
    out.awayHasTip = !box.classList.contains('hidden') && box.textContent.includes(t('inspect.away', { who: 'Peer', when: relTime(Date.now() - 7200000) }));
    // A glyph for the file's kind, so a wall of Unity paths can be told apart at a glance.
    var kindIcon = row && row.querySelector('.lock-name .fkind');
    out.lockKindIcon = !!kindIcon;
    out.lockKindIsAsset = !!(kindIcon && kindIcon.classList.contains('k-asset'));
    var compare = [...box.querySelectorAll('button')].find(function (b) { return b.textContent === t('decide.compare'); });
    out.lockedRowReadable = !!compare;
    var openedLocked = false, originalOpen = openLockedFile;
    openLockedFile = function (lock) { openedLocked = lock.path === 'Assets/Fonts/A.asset'; };
    if (compare) compare.click();
    openLockedFile = originalOpen; paintCoordBoard({});
    out.lockedRowOpens = openedLocked;
    // Their change is drawn side by side: before on the left, after on the right, aligned
    // line for line. A unified diff makes the reader rebuild the before-state in their head.
    var host = document.createElement('div');
    renderSplitDiff(host, ['@@ -1,3 +1,3 @@', ' ctx', '-was here', '+is here now', ' ctx2'].join('\\n'));
    out.splitRows = host.querySelectorAll('table.split-diff tr').length;
    out.splitHasBothSides = !!(host.querySelector('.sd-del') && host.querySelector('.sd-add'));
    out.splitKeepsGap = !!host.querySelector('.sd-gap');
  })();
  // ---- "has this commit name been used?" ----
  // Two "Arena Update #3" a week apart is not a conflict git ever mentions; it just leaves a
  // history nobody can navigate. The check has to see through the punctuation people are
  // inconsistent about, and offer the next number rather than only complaining.
  (function () {
    var hist = ['Arena Update #1', 'Arena Update #2', 'arena-update 3', 'Map update #4', 'Hotfix'];
    var c = function (s) { return commitNameCheck(s, hist); };

    out.nameFree = c('Arena Update #4').state;
    out.nameTaken = c('Arena Update #2').state;
    // Same name, different punctuation and case - still the same name.
    out.namePunct = c('arena update 2').state;
    out.nameCase = c('ARENA UPDATE #1').state;
    out.namePlainDupe = c('Hotfix').state;
    out.namePlainFree = c('Hotfix 2').state;

    // The family is found across mixed separators: #1, #2 and "arena-update 3" are one series.
    out.nameNear = c('Arena Update #2').near.join(',');
    // Taken -> offer the next number that is not, keeping the user's own spelling.
    out.nameSuggest = c('Arena Update #2').suggestion;
    // A different family must not borrow another's numbers.
    out.nameOtherFamily = c('Map update #4').near.join(',');
    out.nameEmpty = c('   ').state;
    // Nothing typed yet, and a name with no number at all, must not invent a suggestion.
    out.nameNoNumSuggest = c('Hotfix').suggestion;
    // A warning that cannot be checked is one people stop believing, so the matched commit is
    // named in its ORIGINAL spelling even when the typed form differs in case or punctuation.
    // Suggestions: recall, not memory. History is newest-first, so recency needs no sorting.
    // Newest first, as git log gives them. Case duplicates and members of one numbered series
    // collapse to the same actionable next name; a different, merely containing title stays.
    var recent = ['Build 1.360 fix #4','Build 1.360 Fix #4','Threadweaver sprite update','build 1.360 fix #3','Old build 1.2 thing'];
    var offerSource = function (row) { return typeof row === 'string' ? row : row.subject; };
    var offerUse = function (row) { return typeof row === 'string' ? row : row.use; };
    var offerSources = function (rows) { return rows.map(offerSource); };
    var offerUses = function (rows) { return rows.map(offerUse); };
    var sg = offerSources(subjectSuggestions('Build 1.', recent));
    out.sgFirst = sg[0];                 // newest match leads
    out.sgLast = sg[sg.length - 1];      // a mere fragment ranks last
    out.sgPrefix = sg.join(' | ');
    out.sgCaseBlind = offerSources(subjectSuggestions('build 1.', recent)).join(' | ');
    out.sgUpper = offerSources(subjectSuggestions('BUILD 1.', recent)).join(' | ');
    // A fragment buried in a name still matches, but never ahead of a name that starts with it.
    out.sgOrder = offerSources(subjectSuggestions('build 1.2', recent)).join(' | ');
    out.sgTooShort = subjectSuggestions('B', recent).length;
    out.sgNone = subjectSuggestions('zzzz', recent).length;
    // Case/punctuation duplicates and older numbered members become one actionable result.
    out.sgDedup = offerUses(subjectSuggestions('build 1.360 f', recent)).join(' | ');
    // A whole series maps onto ONE free number, so it must be offered once - on the real
    // history 'Build 1.' produced the same suggestion three times, from #1, #2 and #3.
    var series = ['Build 1.360 fix #3','Build 1.360 fix #2','Build 1.360 fix #1','Hotfix'];
    paintSetupAgents([]); // (unrelated host, keeps the probe's DOM tidy)
    renderSubjectSuggestions('Build 1.', series);
    var srows = document.querySelectorAll('#subject-sugg .ss-row');
    out.sgRows = srows.length;
    out.sgRowText = srows[0] && srows[0].querySelector('.ss-use').textContent;
    out.sgRowFrom = srows[0] && srows[0].querySelector('.ss-from').textContent;
    // The row replaces the whole field when accepted, so a new composite suffix must survive
    // both rendering and the actual click/keyboard action.
    document.getElementById('commit-subject').value = 'Tempter fix & Test clouds';
    renderSubjectSuggestions('Tempter fix & Test clouds', ['Tempter fix #6']);
    var compositeRow = document.querySelector('#subject-sugg .ss-use');
    out.sgCompositeRow = compositeRow && compositeRow.textContent;
    acceptSuggestion(0);
    out.sgCompositeAccepted = document.getElementById('commit-subject').value;
    // A name with no number to advance is offered for recall, marked as already existing.
    renderSubjectSuggestions('Hotfi', series);
    var hrow = document.querySelector('#subject-sugg .ss-row .ss-from');
    out.sgTakenLabel = !!(hrow && hrow.classList.contains('taken'));
    out.takenNames = c('arena update 2').like;
    out.takenNamesExact = c('Arena Update #1').like;
    // One glyph per kind of file, and different kinds must not share one.
    var kinds = ['A.unity','B.prefab','C.cs','D.shader','E.png','F.meta'].map(function (f) {
      var m = /class="fkind ([a-z-]+)"/.exec(fileIcon(f)); return m ? m[1] : '?';
    });
    out.kindClasses = kinds.join(',');
    out.kindsDistinct = new Set(kinds).size === kinds.length;
    out.kindUnknown = /k-any/.test(fileIcon('weird.zzz'));

    // TYPOS. A slip of one or two letters makes a name that hides from every search for the
    // real one - worse than an exact repeat, which is at least findable.
    var typo1 = c('Arena updatea #3');       // one extra letter
    out.typoState = typo1.state;
    out.typoLike = typo1.like;
    out.typoNear = typo1.near.join(',');     // still finds the series it belongs to
    out.typoSuggest = typo1.suggestion;      // and the next free number in it
    out.typo2State = c('Arena updatae #5').state;   // two slips
    out.typoNoNumber = c('Hotfixx').state;          // a typo in a name with no number

    // FALSE POSITIVES are the real risk here, so each of these must stay free:
    // - a genuinely different series with a similar name
    out.fpOtherSeries = c('Map update #7').state;
    // - short names one edit apart are not typos of each other
    out.fpShort = commitNameCheck('six', ['fix']).state;
    // - a version series differing only in its number must not read as a typo of itself
    out.fpVersions = commitNameCheck('release 0.20.5',
      ['release 0.20.4', 'release 0.20.3', 'release 0.19.9']).state;
    // - a longer, clearly different name
    out.fpDifferent = c('Rewrite the atlas importer').state;
    // - digits must match exactly: a typo is a slip of a LETTER, while a different digit is a
    //   different version. Every false positive measured on a real 270-commit history was
    //   this shape ("release 0.21.0" read as a typo of "release 0.20.4").
    out.fpDigits = commitNameCheck('update 0.45.0', ['update 0.41.0', 'update 0.11.0']).state;
    //   ...and the letters around identical digits are still checked.
    out.typoWithDigits = commitNameCheck('updat 0.45.1', ['update 0.45.1']).state;
  })();

  // ---- the setup gate offers every agent, not just Claude ----
  // Coordination is enforced by the hooks, so an agent left unconnected edits files without
  // claiming them. The picker has to show each one and let them be connected independently.
  (function () {
    paintSetupAgents([
      { id: 'claude', label: 'Claude Code', installed: true, detected: true },
      { id: 'codex', label: 'Codex (ChatGPT)', installed: false, detected: true },
      { id: 'ghost', label: 'Not Installed AI', installed: false, detected: false },
    ]);
    var rows = document.querySelectorAll('#setup-agents .setup-agent');
    out.setupRows = rows.length;
    out.setupNamesCodex = /Codex/.test(document.getElementById('setup-agents').textContent || '');
    // The connected one is marked and offers to disconnect; the found-but-not-connected one
    // offers to connect. Both must be actionable at the same time.
    out.setupClaudeOn = rows[0] && rows[0].classList.contains('on');
    out.setupClaudeBtn = rows[0] && rows[0].querySelector('button').textContent;
    out.setupCodexOn = rows[1] && rows[1].classList.contains('on');
    out.setupCodexBtn = rows[1] && rows[1].querySelector('button').textContent;
    out.setupCodexEnabled = rows[1] && !rows[1].querySelector('button').disabled;
    // An agent that is not on the machine is shown greyed rather than hidden, so "where is
    // ChatGPT?" has an answer on screen instead of none.
    out.setupGhostShown = !!rows[2] && rows[2].classList.contains('absent');
    out.setupGhostDisabled = !!(rows[2] && rows[2].querySelector('button').disabled);

    // The same rows appear in Settings, so a connector can be added long after first run.
    out.setupAlsoInSettings = document.querySelectorAll('#settings-agents .setup-agent').length === 3;
    // The old Coordination controls are gone from that tab entirely: connector setup is a
    // machine-level install, and the commit guard installs itself with no switch at all.
    out.coordHasNoClaudeRow = !document.getElementById('btn-claude-toggle');
    out.coordHasNoHookRow = !document.getElementById('btn-hook-toggle') && !document.getElementById('hook-status');

    // With no connector the Coordination tab is visibly off and refuses to open - rather than
    // vanishing, which would leave no way back to it.
    applyCoordAvailability(false);
    var coordNav2 = document.querySelector('.nav-item[data-view="coord"]');
    out.coordDisabledOff = coordNav2.classList.contains('disabled');
    out.coordTipExplains = (coordNav2.getAttribute('title') || '').length > 20;
    setView('coord');
    out.coordRefusesToOpen = state.view !== 'coord';
    applyCoordAvailability(true);
    out.coordEnabledBack = !coordNav2.classList.contains('disabled');
    setView('changes');
  })();

  // ---- the AI budget chip + panel in the title bar ----
  // Real token spend on the open repository, shown automatically. No percentage of a plan
  // limit (that limit is not readable), and nothing to calibrate or set by hand.
  (function () {
    var HOUR = 3600000;
    // This repository only - week and five are its OWN spend, no account total anywhere.
    var U = [{ id: 'claude', label: 'Claude Code', ok: true, files: 1,
      week: { fresh: 40000000, cached: 1050000000, out: 2000000, write: 30000000, weighted: 160500000 },
      five: { fresh: 3000000, cached: 90000000, out: 200000, write: 2500000, weighted: 12425000 },
      resetAt: 0, now: 0, nextResetAt: 6 * 24 * HOUR + 17 * HOUR }];

    // Two connectors at once: each must carry its OWN mark, since on a title bar the icon is
    // the only thing anyone actually reads to tell them apart.
    paintUsageChips([U[0], { id: 'codex', label: 'Codex (ChatGPT)', ok: true, files: 1,
      week: { fresh: 5000000, cached: 0 }, five: { fresh: 0, cached: 0 },
      resetAt: 0, now: 0, nextResetAt: HOUR }]);
    var cc = document.querySelector('#usage-chips [data-id="claude"] .uc-ico');
    var xx = document.querySelector('#usage-chips [data-id="codex"] .uc-ico');
    out.bothChipsIcons = !!cc && !!xx;
    out.iconsDiffer = !!cc && !!xx && cc.innerHTML !== xx.innerHTML &&
      cc.getAttribute('stroke') !== xx.getAttribute('stroke');

    paintUsageChips(U);
    var chip = document.querySelector('#usage-chips [data-id="claude"]');
    out.usageShown = !!chip;
    out.usageHasIcon = !!(chip && chip.querySelector('.uc-ico'));
    out.onlyConnectedShown = document.querySelectorAll('#usage-chips .usage-chip').length === 1;
    out.usageChipRepoTokens = chip && chip.querySelector('.uc-sub').textContent;
    // No ring anywhere - a ring implies a fraction of a limit that cannot be read.
    out.usageNoRing = !(chip && chip.querySelector('.uc-ring'));

    // Zero is the right answer at the start of every week; hiding the chip there is how it
    // went missing for a teammate entirely.
    paintUsageChips([{ id: 'claude', label: 'Claude Code', ok: true, files: 1,
      week: { fresh: 0, cached: 0 }, five: { fresh: 0, cached: 0 },
      resetAt: 0, now: 0, nextResetAt: HOUR }]);
    out.usageShownAtZero = !!document.querySelector('#usage-chips [data-id="claude"]');

    // Claude Code present, but no chats for THIS repository: the chip must stay (greyed) and
    // explain itself, naming the folder it looked in. Vanishing reads as "it is broken".
    paintUsageChips([{ id: 'claude', label: 'Claude Code', ok: true, files: 0,
      week: { fresh: 0, cached: 0 }, five: { fresh: 0, cached: 0 },
      searched: 'C:/Users/DemoUser/.claude/projects/D--Projects-DemoGame',
      resetAt: 0, now: 0, nextResetAt: HOUR }]);
    var emptyChip = document.querySelector('#usage-chips [data-id="claude"]');
    out.usageEmptyChipShown = !!emptyChip;
    out.usageEmptyChipGreyed = !!(emptyChip && emptyChip.classList.contains('empty'));
    out.usageEmptyChipTip = !!(emptyChip && (emptyChip.getAttribute('title') || '').length > 20);
    toggleUsagePop('claude');
    var ep = document.getElementById('usage-pop');
    out.usageEmptyExplains = !!ep.querySelector('.up-empty');
    out.usageEmptyNamesPath = /D--Projects-DemoGame/.test(ep.textContent || '');
    toggleUsagePop('claude'); // close

    paintUsageChips(U);

    toggleUsagePop('claude');
    var pop = document.getElementById('usage-pop');
    out.usagePopOpen = !!(pop && !pop.classList.contains('hidden'));
    // Week and five-hour token figures, both this repo's own.
    var bigs = Array.prototype.map.call(pop.querySelectorAll('.up-v'), function (e) { return e.textContent; });
    out.usageWeekBig = bigs.indexOf('1.09B') >= 0;   // same number as the chip
    out.usageFiveBig = bigs.indexOf('93.0M') >= 0;
    out.usageNamesRepo = /this repository|репозитори/.test(pop.textContent || '');
    // The optional weighted estimate is separate from the raw token totals.
    out.usageCacheNamed = /105\\.0M/.test(pop.textContent || '');
    out.usageResetShown = Array.prototype.some.call(pop.querySelectorAll('.up-x2'),
      function (e) { return /\\dd|\\dh|reset|сброс/.test(e.textContent || ''); });

    // Last prompts, with what each cost. Ranked against each other, since "big" only means
    // something next to the others: the largest gets a full bar, and a prompt that ate a real
    // share of the week is coloured for it.
    paintUsageChips([Object.assign({}, U[0], { prompts: [
      { at: 0, text: 'a huge one that took a real bite', fresh: 8000000 },
      { at: 0, text: 'a middling one', fresh: 1600000 },
      { at: 0, text: 'a small one', fresh: 40000 },
    ] })]);
    toggleUsagePop('claude'); toggleUsagePop('claude');
    pop = document.getElementById('usage-pop');
    var prows = pop.querySelectorAll('.up-p');
    out.promptRows = prows.length;
    out.promptShowsText = /a huge one/.test(pop.textContent || '');
    out.promptShowsCost = /8\\.0M/.test(pop.textContent || '');
    // 8M of a 40M week = 20% -> hot; 1.6M = 4% -> warn; 40K = 0.1% -> ok.
    out.promptColours = prows.length === 3 &&
      prows[0].querySelector('.up-pv').classList.contains('lvl-hot') &&
      prows[1].querySelector('.up-pv').classList.contains('lvl-warn') &&
      prows[2].querySelector('.up-pv').classList.contains('lvl-ok');
    out.promptBiggestFullBar = prows.length === 3 &&
      prows[0].querySelector('.up-pw s').style.width === '100%';
    // Long prompts must not stretch the panel.
    out.promptTruncates = !/x{100}/.test(pop.textContent || '');
    toggleUsagePop('claude');
    paintUsageChips(U);
    toggleUsagePop('claude');
    pop = document.getElementById('usage-pop');

    // The whole point of this change: no percentage VALUE anywhere (the note may say the word
    // "%", but never a figure like "10%"), and no calibration control to get wrong.
    out.usageNoPercentAnywhere = !/\\d\\s*%/.test(pop.textContent || '');
    out.usageNoCalInput = !pop.querySelector('#up-cal') && !pop.querySelector('.up-step')
      && !pop.querySelector('.up-ok') && !pop.querySelector('.up-cal-hint');
    out.usageResetControl = !!pop.querySelector('#up-dow') && !!pop.querySelector('#up-time');

    var evt = new MouseEvent('click', { bubbles: true });
    document.body.dispatchEvent(evt);
    out.usagePopClosesOnAway = !!(pop && pop.classList.contains('hidden'));
    try { localStorage.removeItem('gc-usage-reset-claude'); } catch (e) {}
  })();

  var coordNav = document.querySelector('.nav-item[data-view="coord"] .ic');
  out.coordIconIsSvg = !!(coordNav && coordNav.querySelector('svg')) && !/🔒/.test(coordNav ? coordNav.textContent : '');

  // ---- every dialog opens, and fits inside the window ----
  out.dialogs = [];
  // ---- update channel ----
  // Two channels, and the stored one is reflected when Settings opens. Beta must never
  // be the default: a fresh install following prereleases would be a surprise.
  openSettings();
  out.hasBuildsButton = !!document.getElementById('set-show-builds');
  out.autostartPresent = !!document.getElementById('set-autostart');
  out.autostartChecked = document.getElementById('set-autostart').checked;
  out.stageMoveHighlightPresent = !!document.getElementById('set-stage-move-highlight');
  out.stageMoveHighlightChecked = document.getElementById('set-stage-move-highlight').checked;
  out.settingsSectionCount = document.querySelectorAll('.settings-nav-item').length;
  out.settingsGeneralActive = !!document.querySelector('.settings-nav-item[data-settings-page="general"].active');
  showSettingsPage('profile');
  out.settingsProfileVisible = !document.querySelector('[data-settings-panel="profile"]').classList.contains('hidden');
  out.settingsProfileHasAccountExplanation = /account verification|Проверка аккаунта/.test(
    document.querySelector('[data-i18n="settings.identityDesc"]').textContent || '');
  var profileName = document.getElementById('set-username');
  profileName.value = 'Demo Developer';
  profileName.dispatchEvent(new Event('input', { bubbles: true }));
  out.settingsProfileInitials = document.getElementById('set-profile-avatar').textContent;
  out.settingsNoProjectNamed = (document.getElementById('settings-project-name').textContent || '').trim();
  out.settingsProjectRepo = state.repo || '';
  out.settingsProjectTitle = document.getElementById('settings-project-name').title || '';
  var switchTrack = document.querySelector('#set-stage-move-highlight + span');
  out.settingsToggleDrawn = switchTrack ? getComputedStyle(switchTrack).borderRadius : '';
  profileName.value = appCfg.username || '';
  profileName.dispatchEvent(new Event('input', { bubbles: true }));
  showSettingsPage('general');
  closeSettings();
  // ---- interface language ----
  var label = function () {
    var el = document.querySelector('[data-i18n="ui.coordination"]');
    return el ? el.textContent : '';
  };
  var ph = function () {
    var el = document.getElementById('commit-subject');
    return el ? el.placeholder : '';
  };
  applyLanguage('ru');
  out.lang = { ruLabel: label(), ruPlaceholder: ph(), ruMenu: '' };
  // A menu label comes from t() rather than from the markup, so it proves the code path.
  out.lang.ruMenu = (localBranchMenu({ name: 'dev', current: false })[1] || {}).label || '';
  applyLanguage('en');
  out.lang.enLabel = label();
  out.lang.enPlaceholder = ph();

  // ---- right-click on a local branch ----
  renderSidebarBranchesFrom({
    local: [
      { name: 'UI_Update_#5', current: true, ahead: 1, behind: 0, upstream: 'origin/dev' },
      { name: 'dev', current: false, ahead: 0, behind: 2, upstream: 'origin/dev' },
    ],
    remote: [{ name: 'origin/dev' }, { name: 'origin/main' }, { name: 'personal/main' }],
    remoteUrls: {
      origin: 'https://gitlab.com/XGrandMaxX/ashenswarm.git',
      personal: 'https://gitlab.com/someone/fork.git',
    },
  });
  out.branchRows = document.querySelectorAll('#side-branches li').length;
  // Hovering a remote branch reveals which repository its remote points at.
  var remoteRow = document.querySelector('#side-remotes li');
  out.remoteRowTitle = remoteRow ? (remoteRow.title || '') : '';
  var devRow = Array.from(document.querySelectorAll('#side-branches li'))
    .filter(function (li) { return (li.textContent || '').indexOf('dev') >= 0; })[0];
  if (devRow) {
    devRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 120 }));
  }
  out.branchMenuVisible = !document.getElementById('ctx-menu').classList.contains('hidden');
  out.branchMenu = Array.from(document.querySelectorAll('#ctx-menu .ctx-item'))
    .map(function (r) {
      var l = r.querySelector('.ctx-label');
      return { label: l ? l.textContent : '', disabled: r.classList.contains('disabled') };
    });
  closeContextMenu();
  // ...and on the branch you are already on: Checkout and Delete must be refused, and the
  // rest must still work - a menu that vanishes on the current branch is a menu you cannot
  // use to rename or copy the thing you are looking at.
  var curRow = document.querySelector('#side-branches li.current');
  if (curRow) curRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 90 }));
  out.currentMenuVisible = !document.getElementById('ctx-menu').classList.contains('hidden');
  out.currentBranchMenu = Array.from(document.querySelectorAll('#ctx-menu .ctx-item'))
    .map(function (r) {
      var l = r.querySelector('.ctx-label');
      return { label: l ? l.textContent : '', disabled: r.classList.contains('disabled') };
    });
  closeContextMenu();

  // New branch from the menu must start from THAT branch, not from HEAD.
  openBranchDialog('dev');
  out.branchFromField = (document.getElementById('branch-from').textContent || '').trim();
  // ...and it says which repository that starting point belongs to. "dev" on its own does
  // not tell you whether the new branch lands in the work repo or in somebody's fork.
  out.branchFromRepo = (document.getElementById('branch-from-repo').textContent || '').trim();
  closeBranchDialog();
  // A remote branch names its own remote, not the one the current branch tracks.
  openBranchDialog('personal/main');
  out.branchFromRepoRemote = (document.getElementById('branch-from-repo').textContent || '').trim();
  closeBranchDialog();

  // ...and from the "+ New" button it must start from HEAD. Driven by a real click,
  // because the bug was the click event arriving where a branch name was expected -
  // calling openBranchDialog() directly would never have caught it.
  document.getElementById('btn-new-branch').click();
  out.branchFromButton = (document.getElementById('branch-from').textContent || '').trim();
  out.branchFromDataset = document.getElementById('branch-modal').dataset.from || '';
  closeBranchDialog();

  // Explicit remote denial must replace cached branches and coordination, not leave a
  // plausible-looking stale team assembled from refs/records still on this disk.
  (function () {
    var saved = state.overview;
    state.overview = Object.assign({}, saved, {
      repositoryAccess: { state: 'denied', detail: 'repository not found' },
    });
    renderSidebarBranchesFrom(state.branches);
    renderStatus(state.overview);
    renderCoord(); // the denied path completes synchronously (no IPC fallback)
    out.noAccessBranches = (document.getElementById('side-branches').textContent || '').trim();
    out.noAccessRemotes = (document.getElementById('side-remotes').textContent || '').trim();
    out.noAccessCoord = (document.getElementById('coord-warn-text').textContent || '').trim();
    out.noAccessStatus = (document.getElementById('sb-branch').textContent || '').trim();
    var body = document.querySelector('#view-coord .lock-sections');
    out.noAccessCoordBodyHidden = !!(body && body.classList.contains('hidden'));
    state.overview = saved;
    renderSidebarBranchesFrom(state.branches);
    renderStatus(state.overview);
    renderCoord();
  })();

  ['settings-modal', 'push-modal', 'pull-modal', 'branch-modal', 'rename-modal', 'handoff-modal', 'hidden-modal'].forEach(function (id) {
    const el = document.getElementById(id);
    if (!el) { out.dialogs.push({ id: id, ok: false, why: 'missing' }); return; }
    el.classList.remove('hidden');
    const box = el.querySelector('.modal');
    const r = box ? box.getBoundingClientRect() : null;
    out.dialogs.push({
      id: id,
      ok: !!r && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight + 1,
      top: r ? Math.round(r.top) : null, h: r ? Math.round(r.height) : null,
    });
    el.classList.add('hidden');
  });

  // Every settings page must fit its scrolling content area. Measured in Russian, because
  // it has the longest labels and catches both a wide segmented control and a long nav item.
  (function () {
    var prevLang = document.documentElement.lang || 'en';
    applyLanguage('ru');
    var m = document.getElementById('settings-modal');
    m.classList.remove('hidden');
    var modal = m.querySelector('.modal');
    var mr = modal.getBoundingClientRect();
    var spill = 0;
    var pageBox = m.querySelector('.settings-pages');
    ['general', 'appearance', 'profile', 'project', 'integrations', 'updates'].forEach(function (page) {
      showSettingsPage(page);
      var panel = m.querySelector('[data-settings-panel="' + page + '"]');
      var pr = pageBox.getBoundingClientRect();
      panel.querySelectorAll('*').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.width && r.right > pr.right + 1) spill++;
      });
    });
    out.settingsSpill = spill;
    out.settingsWindowFits = mr.top >= 0 && mr.left >= 0 &&
      mr.right <= window.innerWidth + 1 && mr.bottom <= window.innerHeight + 1;
    // A segmented control must stay inside its own row as well as inside the modal.
    var cellSpill = 0;
    showSettingsPage('appearance');
    m.querySelectorAll('[data-settings-panel="appearance"] .seg').forEach(function (el) {
      var p = el.parentElement; if (!p) return;
      var r = el.getBoundingClientRect(), pr = p.getBoundingClientRect();
      if (r.width && pr.width && r.right > pr.right + 1) cellSpill++;
    });
    out.settingsCellSpill = cellSpill;
    showSettingsPage('general');
    m.classList.add('hidden');
    applyLanguage(prevLang);
  })();

  setView('changes');

  // ---- a .meta rides along when its asset is staged, and only then ----
  (function () {
    var saved = state.overview;
    state.overview = { status: {
      unstaged: [{ path: 'Assets/Snd.wav' }, { path: 'Assets/Snd.wav.meta' }, { path: 'Assets/Lone.cs' }],
      untracked: ['Assets/New.png', 'Assets/New.png.meta'], staged: [], conflicted: [],
    } };
    out.metaPairsOnStage = withMetaSiblings(['Assets/Snd.wav']).sort().join('|');
    out.metaPairsUntracked = withMetaSiblings(['Assets/New.png']).sort().join('|');
    out.metaNoneToAdd = withMetaSiblings(['Assets/Lone.cs']).join('|');
    // A .meta on its own must not drag its asset in - that is the other direction.
    out.metaAloneStaysAlone = withMetaSiblings(['Assets/Snd.wav.meta']).join('|');
    state.overview = saved;
  })();

  // ---- Stage / Unstage paints the exact destination rows, unless disabled ----
  (function () {
    var savedOverview = state.overview, savedRepo = state.repo, savedSelected = state.selected;
    var savedHighlight = appCfg.stageMoveHighlight;
    state.repo = 'D:/move-feedback';
    state.selected = null;
    appCfg.stageMoveHighlight = true;

    queueStageMoveHighlight(true, ['Assets/Moved.cs']);
    state.overview = { status: {
      staged: [{ path: 'Assets/Moved.cs', code: 'M' }], unstaged: [], untracked: [], conflicted: [],
    } };
    renderChanges();
    var stagedRow = document.querySelector('#list-staged li[data-path="Assets/Moved.cs"]');
    out.stageMovePainted = !!(stagedRow && stagedRow.classList.contains('stage-move-feedback') &&
      stagedRow.classList.contains('to-staged'));

    queueStageMoveHighlight(false, ['Assets/Moved.cs']);
    state.overview = { status: {
      staged: [], unstaged: [{ path: 'Assets/Moved.cs', code: 'M' }], untracked: [], conflicted: [],
    } };
    renderChanges();
    var unstagedRow = document.querySelector('#list-unstaged li[data-path="Assets/Moved.cs"]');
    out.unstageMovePainted = !!(unstagedRow && unstagedRow.classList.contains('stage-move-feedback') &&
      unstagedRow.classList.contains('to-unstaged'));

    clearStageMoveHighlights();
    appCfg.stageMoveHighlight = false;
    queueStageMoveHighlight(true, ['Assets/Moved.cs']);
    state.overview = { status: {
      staged: [{ path: 'Assets/Moved.cs', code: 'M' }], unstaged: [], untracked: [], conflicted: [],
    } };
    renderChanges();
    stagedRow = document.querySelector('#list-staged li[data-path="Assets/Moved.cs"]');
    out.stageMoveDisabled = !!stagedRow && !stagedRow.classList.contains('stage-move-feedback');
    out.stageMoveBlockedFilter = stageMovedFiles(['Assets/Moved.cs', 'Assets/Held.cs'], {
      staged: 1, blocked: [{ path: 'Assets/Held.cs' }],
    }).join('|');

    clearStageMoveHighlights();
    appCfg.stageMoveHighlight = savedHighlight;
    state.overview = savedOverview; state.repo = savedRepo; state.selected = savedSelected;
    renderChanges();
  })();

  // ---- restore last repo on launch ----
  (function () {
    var savedRepos = state.repos, savedRepo = state.repo;
    state.repos = [{ path: 'D:/Projects/DemoGame', name: 'DemoGame', exists: true }];
    state.repo = null;
    out.lastRepoPicked = (pickLastRepo({ lastRepo: 'D:/Projects/DemoGame' }) || {}).path;
    out.lastRepoMissingIsNull = pickLastRepo({ lastRepo: 'D:/gone' }) === null;
    state.repo = 'D:/already-open';
    out.lastRepoSkipsWhenOpen = pickLastRepo({ lastRepo: 'D:/Projects/DemoGame' }) === null;
    state.repos = savedRepos; state.repo = savedRepo;
  })();

  out.errors = (window.__errors || []).slice(0, 5);
  return out;
})()`;

app.whenReady().then(async () => {
  console.log('\n[smoke: ' + (RENDERER.includes('stage') ? 'BUILT (obfuscated)' : 'source') + ' renderer]');

  const preloadFile = path.join(SMOKE_ROOT, 'preload.js');
  // RENDERER is <root>/src/renderer; the baked changelog sits beside it in src/main.
  let whatsNew = path.join(RENDERER, '..', 'main', 'whatsnew.json');
  if (path.resolve(RENDERER) === path.resolve(SRC)) {
    whatsNew = path.join(SMOKE_ROOT, 'whatsnew.json');
    const notes = fs.readFileSync(path.join(DESKTOP,'../RELEASE_NOTES.md'),'utf8');
    fs.writeFileSync(whatsNew,JSON.stringify(require('../build/release-notes').parseVersions(notes)));
  }
  fs.writeFileSync(preloadFile, PRELOAD.replace('__WHATSNEW__', JSON.stringify(whatsNew)));

  const w = new BrowserWindow({
    width: 1280, height: 800, show: false,
    webPreferences: { preload: preloadFile, contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
  });

  const consoleErrors = [];
  const rendererCalls = new Map();
  let rendererCallId = 0;
  w.webContents.on('console-message', (_e, level, msg) => {
    if (level >= 2) consoleErrors.push(msg);
    const prefix = '__GC_SMOKE_RPC__';
    if (String(msg).startsWith(prefix)) {
      let payload = null;
      try { payload = JSON.parse(String(msg).slice(prefix.length)); } catch { payload = null; }
      const pending = payload && rendererCalls.get(payload.id);
      if (pending) {
        rendererCalls.delete(payload.id);
        clearTimeout(pending.timer);
        if (payload.ok) pending.resolve(payload.value);
        else pending.reject(new Error(payload.error || 'renderer script failed'));
      }
    }
  });
  w.webContents.on('render-process-gone', (_e, d) => {
    console.log('  ✗ the renderer process crashed: ' + JSON.stringify(d));
    FAIL++;
  });

  /**
   * Electron 31 can leave executeJavaScript's result Promise pending on restricted Windows
   * hosts even after the script has finished. Console IPC remains ordered and reliable, so
   * the renderer returns only a bounded JSON result through that channel. The original
   * Promise is still observed for an immediate script/load failure.
   */
  const executeRenderer = (code, timeoutMs = 60_000) => {
    const id = ++rendererCallId;
    // `code` is a test-owned IIFE, never external input. Embed it directly so the real
    // renderer's strict `script-src 'self'` policy stays enforced (no unsafe-eval bypass).
    const wrapped = `Promise.resolve().then(() => (${code}))\n` +
      `.then((value) => console.log('__GC_SMOKE_RPC__' + JSON.stringify({id:${id},ok:true,value})),\n` +
      `(error) => console.log('__GC_SMOKE_RPC__' + JSON.stringify({id:${id},ok:false,error:String(error && error.stack || error)})))`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        rendererCalls.delete(id);
        reject(new Error('renderer smoke script timed out'));
      }, timeoutMs);
      rendererCalls.set(id, { resolve, reject, timer });
      w.webContents.executeJavaScript(wrapped).catch((error) => {
        const pending = rendererCalls.get(id);
        if (!pending) return;
        rendererCalls.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error);
      });
    });
  };

  await w.loadFile(path.join(RENDERER, 'index.html'));
  await new Promise((r) => setTimeout(r, 900));
  await executeRenderer(ERR_HOOK).catch(() => {});

  // Design work: GC_RENDERER_SHOTS=<folder> saves the main screen in every theme and exits.
  if (process.env.GC_RENDERER_SHOTS) {
    const dir = path.resolve(process.env.GC_RENDERER_SHOTS);
    fs.mkdirSync(dir, { recursive: true });
    w.showInactive();
    for (const theme of (process.env.GC_RENDERER_SHOTS_THEMES || 'dark,light,pink,terminal').split(',')) {
      await executeRenderer(`(async()=>{applyTheme(${JSON.stringify(theme)});${process.env.GC_RENDERER_SHOTS_JS || ''};return true;})()`);
      await new Promise((r) => setTimeout(r, 400));
      fs.writeFileSync(path.join(dir, theme + '.png'), (await w.webContents.capturePage()).toPNG());
      if (process.env.GC_RENDERER_SHOTS_PROBE) console.log(theme + ': ' + JSON.stringify(await executeRenderer(process.env.GC_RENDERER_SHOTS_PROBE)));
    }
    w.destroy(); app.exit(0); return;
  }

  if (process.env.GC_RENDERER_CLONE_ONLY === '1') {
    cloneFixture.verify(check, await executeRenderer(cloneFixture.drive));
    console.log('CLONE UI: '+PASS+' passed, '+FAIL+' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if (process.env.GC_RENDERER_MARKERS_ONLY === '1') {
    markerFixture.verify(check, await executeRenderer(markerFixture.drive));
    discardSafetyFixture.verify(check, await executeRenderer(discardSafetyFixture.drive));
    console.log('CONFLICT MARKER UX: '+PASS+' passed, '+FAIL+' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if(process.env.GC_RENDERER_APPEARANCE_ONLY==='1'){
    await appearanceFixture.run(check,w,executeRenderer);
    console.log('APPEARANCE: '+PASS+' passed, '+FAIL+' failed');
    w.destroy();app.exit(FAIL?1:0);return;
  }
  if (process.env.GC_RENDERER_PROFILE_ONLY === '1') {
    profileFixture.verifyImage(check, require('electron').nativeImage);
    profileFixture.verify(check, await executeRenderer(profileFixture.drive));
    if (process.env.GC_RENDERER_PROFILE_CAPTURE === '1') {
      w.showInactive();
      await new Promise(resolve => setTimeout(resolve,250));
      const shot = await w.webContents.capturePage();
      fs.writeFileSync(path.join(DESKTOP,'../.cache/profile-preview.png'),shot.toPNG());
    }
    console.log('PROFILE UX: '+PASS+' passed, '+FAIL+' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if (process.env.GC_RENDERER_DELIVERY_ONLY === '1') {
    deliveryFixture.verify(check, await executeRenderer(deliveryFixture.drive));
    if (process.env.GC_RENDERER_DELIVERY_CAPTURE === '1') {
      w.setSize(1100,850);
      const shown = await executeRenderer('(async()=>{document.documentElement.setAttribute("data-theme","dark");document.documentElement.style.setProperty("--fs","1");await openWhatsNew();const card=document.querySelector("#whatsnew-body .wn-ver.major");card?.scrollIntoView({block:"start"});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return !!card;})()');
      if (!shown) throw Error('Major update card was not available for capture');
      const shot = await w.webContents.capturePage();
      const target = path.join(DESKTOP,'../.cache/delivery-card-preview.png');
      fs.writeFileSync(target,shot.toPNG());
    }
    console.log('DELIVERY UX: '+PASS+' passed, '+FAIL+' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if (process.env.GC_RENDERER_SCROLL_ONLY === '1') {
    const scroll = await executeRenderer(scrollFixture.drive);
    scrollFixture.verify(check, scroll);
    console.log('SCROLL_REGRESSION ' + JSON.stringify(scroll));
    w.destroy(); app.exit(FAIL ? 1 : 0);
    return;
  }

  if (process.env.GC_RENDERER_STATUS_UX_ONLY === '1') {
    statusUxFixture.verify(check, await executeRenderer(statusUxFixture.drive));
    if (process.env.GC_RENDERER_STATUS_UX_CAPTURE === '1') {
      w.setSize(1180,800);w.webContents.setBackgroundThrottling(false);
      const previewDir=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(DESKTOP,'..','.cache'));fs.mkdirSync(previewDir,{recursive:true});
      for (const theme of ['dark','light']) {
        await executeRenderer(`(async()=>{
          appCfg={...appCfg,theme:'${theme}',language:'ru',offlineMode:true};document.documentElement.setAttribute('data-theme','${theme}');
          applyLanguage('ru');applyCoordinationMode();showSettingsPage('integrations');await openSettings();await renderSetupAgents();
          integrationChecks.clear();paintSetupAgents([
            {id:'codex',label:'Codex (ChatGPT)',detected:true,configured:true,installed:true},
            {id:'claude',label:'Claude Code',detected:true,configured:false,installed:false}]);return true;
        })()`);
        await executeRenderer(`(()=>{for(const animation of document.getAnimations())if(animation.effect.getTiming().iterations!==Infinity)animation.finish();return true;})()`);
        await w.webContents.capturePage();await new Promise(resolve=>setTimeout(resolve,180));
        fs.writeFileSync(path.join(previewDir,'status-integrations-'+theme+'.png'),(await w.webContents.capturePage()).toPNG());
        await executeRenderer(`(()=>{closeSettings();setOfflinePopoverOpen(true);return true;})()`);
        await w.webContents.capturePage();await new Promise(resolve=>setTimeout(resolve,180));
        fs.writeFileSync(path.join(previewDir,'status-offline-'+theme+'.png'),(await w.webContents.capturePage()).toPNG());
      }
      console.log('Status UX previews saved under ignored .cache.');
    }
    console.log('STATUS_UX: ' + PASS + ' passed, ' + FAIL + ' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }
  if (process.env.GC_RENDERER_PROGRESS_ONLY === '1') {
    indexProgressFixture.verify(check, await executeRenderer(indexProgressFixture.drive));
    if (process.env.GC_RENDERER_PROGRESS_CAPTURE === '1') {
      w.setSize(1180, 800); w.webContents.setBackgroundThrottling(false);
      await executeRenderer(indexProgressFixture.capture);
      const previewDir = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(DESKTOP, '..', '.cache')); fs.mkdirSync(previewDir, {recursive:true});
      for (const theme of ['dark', 'light']) {
        await executeRenderer(`(() => {appCfg.theme = '${theme}'; document.documentElement.setAttribute('data-theme','${theme}'); return true;})()`);
        await executeRenderer(`(() => {$('progress').querySelector('.bar').getAnimations().forEach(animation => {animation.pause(); animation.currentTime = 550;}); return true;})()`);
        // A hidden BrowserWindow may retain its last composited frame. Prime capture
        // once before waiting for the new theme/transform to be painted.
        await w.webContents.capturePage();
        await new Promise(resolve => setTimeout(resolve, 400));
        console.log('PROGRESS_CAPTURE ' + JSON.stringify(await executeRenderer(`(() => {const bar=$('progress');return {theme:document.documentElement.getAttribute('data-theme'),background:getComputedStyle(document.body).backgroundColor,busy:bar.getAttribute('aria-busy'),animation:getComputedStyle(bar.querySelector('.bar')).animationName};})()`)));
        fs.writeFileSync(path.join(previewDir, 'index-progress-' + theme + '-preview.png'), (await w.webContents.capturePage()).toPNG());
      }
      await executeRenderer('(async () => {await window.progressCapture; return true;})()');
    }
    console.log('INDEX_PROGRESS_LAYOUT: ' + PASS + ' passed, ' + FAIL + ' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if (process.env.GC_RENDERER_SETTINGS_ONLY === '1') {
    if (process.env.GC_RENDERER_COMMIT_DOCK === 'right') {
      check('saved commit panel opens below the diff, ignoring the retired field-swap preference', await executeRenderer(`$('commit-box').parentElement.classList.contains('pane-right') && $('split-commit').parentElement === $('commit-box').parentElement && $('commit-fields').firstElementChild.dataset.commitField === 'subject'`));
    }
    settingsLayoutFixture.verify(check, await executeRenderer(settingsLayoutFixture.drive));
    w.setSize(720, 720); await new Promise(resolve => setTimeout(resolve, 120));
    settingsLayoutFixture.verify(check, await executeRenderer(settingsLayoutFixture.drive));
    if (process.env.GC_RENDERER_SETTINGS_CAPTURE === '1') {
      w.webContents.setBackgroundThrottling(false);
      await executeRenderer(`(async () => {
        const captureStyle = document.createElement('style'); captureStyle.textContent = '.settings-page{animation:none !important}'; document.head.appendChild(captureStyle);
        applyLanguage('ru'); document.documentElement.style.setProperty('--fs', '.85');
        state.repo = 'D:/Projects/DemoGame';
        openSettings(); await new Promise(resolve => setTimeout(resolve, 50));
        paintSetupAgents([{id:'claude',label:'Claude Code',detected:true,configured:true,installed:true},
          {id:'codex',label:'Codex (ChatGPT)',detected:false,configured:false,installed:false}]);
        integrationChecks.set('codex',{ok:false,code:'programMissing'}); paintIntegrationDetails();
        const original = invoke; invoke = async (channel,payload) => channel === 'update:builds'
          ? {ok:true,current:'0.37.2',builds:[{version:'0.37.2',channel:'stable',date:'2026-10-02'},
            {version:'0.37.1',channel:'stable',date:'2026-09-30'}, {version:'0.38.0-beta.1',channel:'beta',date:'2026-10-01'}]}
          : original(channel,payload);
        await showBuilds(); invoke = original;
      })()`);
      const previewDir = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(DESKTOP, '..', '.cache')); fs.mkdirSync(previewDir, {recursive:true});
      for (const page of ['profile','project','integrations','updates']) {
        await executeRenderer(`showSettingsPage('${page}')`); await new Promise(resolve => setTimeout(resolve, 150));
        fs.writeFileSync(path.join(previewDir, 'settings-' + page + '-preview.png'), (await w.webContents.capturePage()).toPNG());
      }
      await executeRenderer(`(() => { paintSetupAgents([{id:'claude',label:'Claude Code',detected:true,configured:true,installed:true},{id:'codex',label:'Codex (ChatGPT)',detected:true,configured:true,installed:true}]); integrationChecks.set('codex',{ok:true,code:'ready',localOnly:true,trustReview:true}); paintIntegrationDetails(); showSettingsPage('integrations'); })()`);
      await new Promise(resolve => setTimeout(resolve, 150));
      fs.writeFileSync(path.join(previewDir, 'settings-integrations-passed-preview.png'), (await w.webContents.capturePage()).toPNG());
      w.setSize(1180, 800);
      await executeRenderer(`(() => { closeSettings(); setView('changes'); $('empty').classList.add('hidden'); applyLanguage('ru'); $('commit-subject').value = 'Обновление панели коммита'; $('commit-msg').value = 'Заголовок, описание и кнопка Commit перемещаются вместе.'; $('commit-dock-grip').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})); })()`);
      await new Promise(resolve => setTimeout(resolve, 150));
      fs.writeFileSync(path.join(previewDir, 'commit-dock-right-preview.png'), (await w.webContents.capturePage()).toPNG());
    }
    console.log('SETTINGS_LAYOUT: ' + PASS + ' passed, ' + FAIL + ' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0); return;
  }

  if (process.env.GC_RENDERER_TOAST_ONLY === '1') {
    await toastFixture.run(check, w, executeRenderer);
    if (process.env.GC_RENDERER_TOAST_CAPTURE === '1') {
      await executeRenderer(`(() => {
        setView('changes');
        toast('Перемещено в Stage: 1', 'ok');
        toast('Индекс Git занят другим процессом. Закройте Git-операции и повторите.', 'err', {
          label: 'Повторить', run: () => KEEP_TOAST_OPEN,
          actions: [{ label: 'Удалить зависший index.lock и повторить…', danger: true, run: () => KEEP_TOAST_OPEN }]
        });
      })()`);
      await new Promise(resolve => setTimeout(resolve, 100));
      const previewDir = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(DESKTOP, '..', '.cache'));
      fs.mkdirSync(previewDir, { recursive: true });
      fs.writeFileSync(path.join(previewDir, 'toast-layout-preview.png'), (await w.webContents.capturePage()).toPNG());
    }
    console.log('TOAST_LAYOUT: ' + PASS + ' passed, ' + FAIL + ' failed');
    w.destroy(); app.exit(FAIL ? 1 : 0);
    return;
  }

  if (process.env.GC_RENDERER_AUDIT_ONLY === '1') {
    try {
      bulkFixture.verify(check, await executeRenderer(bulkFixture.drive));
      const audit = await executeRenderer(DRIVE_AUDIT);
      checkRendererAudit(audit);
      console.log('RENDERER_AUDIT ' + JSON.stringify(audit));
      w.destroy(); app.exit(FAIL ? 1 : 0);
    } catch (error) {
      console.log('RENDERER_AUDIT_FAILED ' + String(error && error.message || error));
      w.destroy(); app.exit(1);
    }
    return;
  }

  let out;
  try {
    out = await executeRenderer(DRIVE);
  } catch (e) {
    console.log('  ✗ the built renderer could not be driven at all: ' + e.message);
    for (const msg of consoleErrors.slice(-10)) console.log('    renderer: ' + msg);
    console.log('\nSMOKE FAILED: 0 passed, 1 failed');
    w.destroy();
    app.exit(1);
    return;
  }

  const focusSeen = await executeRenderer(DRIVE_FOCUS).catch((e) => ({ error: e.message }));
  // The sidebar becomes a horizontal section strip in a narrow window. Exercise the real
  // media query rather than merely checking that one exists in the stylesheet.
  w.setSize(720, 700);
  await new Promise((r) => setTimeout(r, 120));
  const compactSettings = await executeRenderer(`(() => {
    applyLanguage('ru');
    openSettings();
    showSettingsPage('appearance');
    const modal = document.querySelector('#settings-modal .settings-window');
    const nav = document.querySelector('.settings-sidebar');
    const pages = document.querySelector('.settings-pages');
    const segs = Array.from(document.querySelectorAll('[data-settings-panel="appearance"] .seg'));
    const mr = modal.getBoundingClientRect(), nr = nav.getBoundingClientRect(), pr = pages.getBoundingClientRect();
    const result = {
      fits: mr.left >= 0 && mr.top >= 0 && mr.right <= innerWidth + 1 && mr.bottom <= innerHeight + 1,
      navAbove: nr.bottom <= pr.top + 1,
      controlsFit: segs.every((el) => el.getBoundingClientRect().right <= pr.right + 1),
    };
    closeSettings();
    return result;
  })()`).catch((e) => ({ error: e.message }));
  w.setSize(1280, 800);
  await new Promise((r) => setTimeout(r, 80));
  {
    const L = out.lang || {};
    const cyr = (s) => /[А-Яа-яЁё]/.test(s || '');
    check('switching to Russian translates the markup', cyr(L.ruLabel), JSON.stringify(L.ruLabel));
    check('...placeholders too', cyr(L.ruPlaceholder), JSON.stringify(L.ruPlaceholder));
    check('...and strings built in code', cyr(L.ruMenu), JSON.stringify(L.ruMenu));
    check('switching back restores English',
      L.enLabel === 'Coordination' && L.enPlaceholder === 'Commit subject',
      JSON.stringify([L.enLabel, L.enPlaceholder]));

    check('What\'s new uses English items in an English window',
      /Something got faster/.test(focusSeen.wnEnSynthetic || '') &&
      !/Что-то стало быстрее/.test(focusSeen.wnEnSynthetic || ''),
      JSON.stringify(focusSeen.wnEnSynthetic));
    check('What\'s new uses itemsRu in a Russian window',
      /Что-то стало быстрее/.test(focusSeen.wnRuSynthetic || '') &&
      !/Something got faster/.test(focusSeen.wnRuSynthetic || ''),
      JSON.stringify(focusSeen.wnRuSynthetic));
    check('the Russian What\'s new heading, button and speed band are localized',
      focusSeen.wnRuTitle === 'Что нового' && focusSeen.wnRuClose === 'Закрыть' &&
      focusSeen.wnRuBand === 'Скорость и оптимизация' &&
      focusSeen.wnEnBand === 'Speed and optimisation',
      JSON.stringify({ title: focusSeen.wnRuTitle, close: focusSeen.wnRuClose,
        ruBand: focusSeen.wnRuBand, enBand: focusSeen.wnEnBand }));

    const updateRu = focusSeen.updateRu || {};
    check('a Russian update dialog selects releaseNotesRu',
      updateRu.visible === true && /Русский маркер обновления/.test(updateRu.notes || '') &&
      !/English update marker/.test(updateRu.notes || ''), JSON.stringify(updateRu));
    check('the Russian update heading, copy and buttons are localized',
      updateRu.title === 'Доступно обновление' && updateRu.version === 'Версия 9.8.7' &&
      cyr(updateRu.text) && updateRu.go === 'Скачать и установить' && updateRu.later === 'Позже',
      JSON.stringify(updateRu));

    const updateEn = focusSeen.updateEn || {};
    check('an English update dialog keeps using standard releaseNotes',
      updateEn.visible === true && /English update marker/.test(updateEn.notes || '') &&
      !/Русский маркер обновления/.test(updateEn.notes || '') &&
      updateEn.title === 'Update available' && updateEn.version === 'Version 9.8.7' &&
      updateEn.go === 'Download and install' && updateEn.later === 'Later',
      JSON.stringify(updateEn));

    const fallback = focusSeen.updateRuFallback || {};
    check('a Russian client falls back to English notes from an older feed',
      fallback.visible === true && fallback.title === 'Доступно обновление' &&
      /English fallback marker/.test(fallback.notes || ''), JSON.stringify(fallback));
  }
  {
    const m = (out.branchMenu || []).map((i) => i.label);
    const want = ['Checkout', 'New branch…', 'Rename…', 'Copy branch name', 'Delete'];
    check('right-clicking a local branch actually opens the menu',
      out.branchMenuVisible === true && out.currentMenuVisible === true,
      JSON.stringify({ onOther: out.branchMenuVisible, onCurrent: out.currentMenuVisible }));
    check('right-clicking a local branch offers all five actions',
      want.every((w) => m.includes(w)), JSON.stringify(m));
    check('a remote branch row names the repository its remote points at, on hover',
      /origin/.test(out.remoteRowTitle) && out.remoteRowTitle.includes('https://gitlab.com/XGrandMaxX/ashenswarm.git'),
      JSON.stringify(out.remoteRowTitle));
    const cur = out.currentBranchMenu || [];
    const off = (label) => (cur.find((i) => i.label === label) || {}).disabled;
    check('...and on the branch you are on, Checkout and Delete are refused',
      cur.length > 0 && off('Checkout') === true && off('Delete') === true,
      JSON.stringify(cur));
    check('...while Rename and Copy stay available there',
      off('Rename…') === false && off('Copy branch name') === false, JSON.stringify(cur));
  }
  check('repository denial replaces both cached branch lists with no-access text',
    /no access/i.test(out.noAccessBranches || '') && /no access/i.test(out.noAccessRemotes || ''),
    JSON.stringify([out.noAccessBranches, out.noAccessRemotes]));
  check('repository denial replaces Coordination instead of showing a stale team',
    /denied repository access/i.test(out.noAccessCoord || '') && out.noAccessCoordBodyHidden === true,
    JSON.stringify({ text: out.noAccessCoord, hidden: out.noAccessCoordBodyHidden }));
  check('repository denial replaces the local branch status too',
    /no access/i.test(out.noAccessStatus || ''), JSON.stringify(out.noAccessStatus));
  check('New branch from the menu starts from that branch',
    out.branchFromField === 'dev', JSON.stringify(out.branchFromField));
  check('New branch from the + button starts from the current branch',
    out.branchFromButton === 'dev' && out.branchFromDataset === '',
    JSON.stringify({ shown: out.branchFromButton, sentToGit: out.branchFromDataset }));
  check('...and says which repository the starting point is from',
    /origin/.test(out.branchFromRepo) && out.branchFromRepo.includes('https://gitlab.com/XGrandMaxX/ashenswarm.git'),
    JSON.stringify(out.branchFromRepo));
  check('...a remote branch names ITS remote, not the tracked one',
    /personal/.test(out.branchFromRepoRemote) && out.branchFromRepoRemote.includes('https://gitlab.com/someone/fork.git'),
    JSON.stringify(out.branchFromRepoRemote));
  check('a branch with no upstream still shows what is waiting on the shared branch',
    focusSeen.behindBadge === '3' && focusSeen.behindGlow === true,
    JSON.stringify({ badge: focusSeen.behindBadge, glow: focusSeen.behindGlow }));
  check('...and the Pull button names the branch it is behind',
    /origin\/dev/.test(focusSeen.behindTip) && /3/.test(focusSeen.behindTip),
    JSON.stringify(focusSeen.behindTip));
  check('...and both go once the branch is level again',
    focusSeen.levelBadge === '' && focusSeen.levelGlow === false,
    JSON.stringify({ badge: focusSeen.levelBadge, glow: focusSeen.levelGlow }));
  check('the push dialog says the target is ahead before the push is attempted',
    /origin\/dev/.test(focusSeen.pushWarn) && /3/.test(focusSeen.pushWarn),
    JSON.stringify(focusSeen.pushWarn));

  {
    var dr = focusSeen.diffRows || [];
    var find = function (t) { return dr.filter(function (r) { return r.code.indexOf(t) >= 0; })[0]; };
    check('the two line-number columns never touch',
      focusSeen.gutterInk && focusSeen.gutterInk.gap >= 4,
      JSON.stringify(focusSeen.gutterInk));
    check('a diff line is not clipped at its first character',
      dr.length > 0 && dr[0].code.indexOf('diff --git') === 0,
      JSON.stringify(dr[0] && dr[0].code));
    check('a context line is numbered on both sides',
      find('keep one') && find('keep one').o === '232' && find('keep one').n === '232',
      JSON.stringify(find('keep one')));
    check('a removed line is numbered on the old side only',
      find('-gone') && find('-gone').o === '233' && find('-gone').n === '',
      JSON.stringify(find('-gone')));
    check('an added line is numbered on the new side only',
      find('+added one') && find('+added one').n === '233' && find('+added one').o === '',
      JSON.stringify(find('+added one')));
    check('numbering carries on past the change',
      find('keep two') && find('keep two').o === '234' && find('keep two').n === '235',
      JSON.stringify(find('keep two')));

    // Syntax colours. Not a parser - a tokeniser that reads one line at a time - so what is
    // checked is that the obvious things land in the obvious colours, and that a file with no
    // language of its own is left alone rather than guessed at.
    check('code colours: keywords are marked', (focusSeen.tkKeywords || []).indexOf('public') >= 0 && (focusSeen.tkKeywords || []).indexOf('class') >= 0, JSON.stringify(focusSeen.tkKeywords));
    check('code colours: a string keeps its quotes and nothing more', (focusSeen.tkStrings || []).join('|').indexOf('"combat"') >= 0, JSON.stringify(focusSeen.tkStrings));
    check('code colours: numbers on both sides of the change', (focusSeen.tkNumbers || []).indexOf('3') >= 0 && (focusSeen.tkNumbers || []).indexOf('42') >= 0, JSON.stringify(focusSeen.tkNumbers));
    check('code colours: a trailing comment runs to the end of the line', (focusSeen.tkComments || []).join('') === '// spawns them', JSON.stringify(focusSeen.tkComments));
    check('code colours: a capitalised name reads as a type', (focusSeen.tkTypes || []).indexOf('Wave') >= 0, JSON.stringify(focusSeen.tkTypes));
    check('code colours: the buttons switch the scheme', focusSeen.themeBefore === 'jb' && focusSeen.themeAfter === 'vs' && focusSeen.themeBack === 'jb', JSON.stringify([focusSeen.themeBefore, focusSeen.themeAfter, focusSeen.themeBack]));
    check('code colours: a plain text file is not painted as code', focusSeen.plainHasColour === false, String(focusSeen.plainHasColour));
    check('the file header carries no line numbers',
      dr[0].o === '' && dr[0].n === '', JSON.stringify(dr[0]));
  }

  {
    var mr = focusSeen.metaRows || [];
    var at = function (p) { return mr.filter(function (r) { return r.path === p; })[0] || { nested: null, pad: null }; };
    var order = mr.map(function (r) { return r.path.split('/').pop(); }).join(' ');
    check('a .meta is drawn directly under the asset it describes',
      order === 'Boot.cs Boot.cs.meta Orphan.png.meta Player.cs Player.cs.meta', order);
    check('...marked as nested, and indented past its asset',
      at('Assets/Scripts/Boot.cs.meta').nested === true &&
      at('Assets/Scripts/Boot.cs.meta').pad > at('Assets/Scripts/Boot.cs').pad,
      JSON.stringify(mr));
    check('...while a .meta whose asset is not listed stands on its own',
      at('Assets/Scripts/Orphan.png.meta').nested === false &&
      at('Assets/Scripts/Orphan.png.meta').pad === at('Assets/Scripts/Boot.cs').pad,
      JSON.stringify(at('Assets/Scripts/Orphan.png.meta')));
    check('...and it is still a full row: clickable, stageable, with its own menu',
      focusSeen.metaStillARow === true && focusSeen.metaMenu >= 4,
      JSON.stringify({ row: focusSeen.metaStillARow, menuItems: focusSeen.metaMenu }));
  }

  check('a file the shared branch moved on is marked as behind',
    focusSeen.staleBadge === true && focusSeen.cleanNoBadge === false,
    JSON.stringify({ stale: focusSeen.staleBadge, clean: focusSeen.cleanNoBadge }));
  check('...alongside its lock badge, not instead of it',
    focusSeen.staleKeptLock === 2, JSON.stringify(focusSeen.staleKeptLock));
  check('Stash is offered on an unstaged row and not on a staged one',
    focusSeen.stashInUnstaged === 1 && focusSeen.stashInStaged === 0,
    JSON.stringify({ unstaged: focusSeen.stashInUnstaged, staged: focusSeen.stashInStaged }));
  check('...and stashing asks for a lock sync at once, so no row sits there unlocked',
    focusSeen.stashAskedForSync === true);
  check('...and choosing it asks git to stash that file',
    focusSeen.stashPushed === 1, JSON.stringify(focusSeen.stashPushed));
  check('the stash list names the file rather than the raw git line',
    (focusSeen.stashRows || []).length === 2 &&
    /MainMenu\.unity/.test(focusSeen.stashRows[0].text) &&
    /2 /.test(focusSeen.stashRows[1].text),
    JSON.stringify(focusSeen.stashRows));
  check('...and an entry made outside the app says so',
    (focusSeen.stashRows || []).length === 2 && /GitConnector|outside/i.test(focusSeen.stashRows[1].title),
    JSON.stringify(focusSeen.stashRows && focusSeen.stashRows[1]));

  check('the migration/log block ran without error', !focusSeen.migrationError, focusSeen.migrationError || '');
  check('the log keeps errors and warnings', focusSeen.logKeepsErrors === true && focusSeen.logKeepsWarns === true,
    JSON.stringify({ err: focusSeen.logKeepsErrors, warn: focusSeen.logKeepsWarns }));
  check('error cards survive later successes and ordinary problems stack beside them',
    focusSeen.toastErrorSurvivesSuccess === true && focusSeen.toastCardsStack === true,
    JSON.stringify({ survives: focusSeen.toastErrorSurvivesSuccess, stack: focusSeen.toastCardsStack }));
  check('errors schedule five minutes and simple problems at least ten seconds',
    focusSeen.toastErrorDuration >= 300000 && focusSeen.toastProblemDuration >= 10000,
    JSON.stringify({ error: focusSeen.toastErrorDuration, problem: focusSeen.toastProblemDuration }));
  check('notification close is accessible and removes only its own card',
    focusSeen.toastErrorIsAssertive === true && focusSeen.toastProblemIsPolite === true &&
      focusSeen.toastCloseAccessible === true && focusSeen.toastCloseRemovesOne === true,
    JSON.stringify({ assertive: focusSeen.toastErrorIsAssertive, polite: focusSeen.toastProblemIsPolite,
      close: focusSeen.toastCloseAccessible, one: focusSeen.toastCloseRemovesOne }));
  check('notification stack stays bounded during a burst', focusSeen.toastStackBounded === true);
  check('a burst folds overflow without evicting a live critical error',
    focusSeen.toastCriticalOverflow === true && focusSeen.toastDefaultErrorCritical === true,
    JSON.stringify({ overflow: focusSeen.toastCriticalOverflow, critical: focusSeen.toastDefaultErrorCritical }));
  check('...and drops routine successes like Pulled/Fetched', focusSeen.logDropsRoutine === true);
  check('...and renders them in the log tab', focusSeen.logRendered >= 2, String(focusSeen.logRendered));
  check('...a log row spans the panel instead of collapsing to a badge',
    focusSeen.logRowsFullWidth === true, JSON.stringify({ rows: focusSeen.logRowCount }));
  check('...and a long URL never makes one row paint over the next',
    focusSeen.logRowsNoOverlap === true, JSON.stringify({ rows: focusSeen.logRowCount }));
  check('log and console text can be selected and copied',
    focusSeen.logSelectable === 'text' && focusSeen.consoleSelectable === 'text',
    JSON.stringify({ log: focusSeen.logSelectable, console: focusSeen.consoleSelectable }));
  check('...and right-clicking a line offers to copy it, or all of it',
    (focusSeen.logMenu || []).length === 2, JSON.stringify(focusSeen.logMenu));
  check('the console tabs read as tabs, not as two more actions',
    focusSeen.tabsAreSegmented === true);
  check('...Clear is gone on the log tab and back on the console',
    focusSeen.clearHiddenOnLog === true && focusSeen.clearBackOnConsole === true,
    JSON.stringify({ onLog: focusSeen.clearHiddenOnLog, onConsole: focusSeen.clearBackOnConsole }));
  check('a trusted move shows the reconnect banner', focusSeen.bannerOnMove === true);
  check('...hidden once origin is already at the new URL', focusSeen.bannerHiddenWhenApplied === true);
  check('...hidden when the move is not from the owner', focusSeen.bannerHiddenUntrusted === true);
  check('...Dismiss keeps it hidden for that announcement', focusSeen.dismissSticks === true);
  check('...but a newer announcement re-shows it', focusSeen.newerReShows === true);
  check('an owner change is a red blocking notice', focusSeen.ownerChangeIsRed === true);
  check('scp and ssh-with-user spellings of one repo compare equal', focusSeen.sameUrlScpVsSsh === true);
  check('...a trailing .GIT is stripped case-insensitively', focusSeen.sameUrlDotGitCase === true);
  check('...the host is case-insensitive', focusSeen.sameUrlHostCase === true);
  check('...but the path is case-sensitive (self-hosted repos differ by case)', focusSeen.sameUrlPathCase === true);
  check('...and a different scheme stays a different remote', focusSeen.sameUrlKeepsScheme === true);
  check('the preview block ran without error', !focusSeen.previewError, focusSeen.previewError || '');
  check('showing the same unchanged file again costs a stat, not a re-read',
    focusSeen.previewReads === 'full,stat', JSON.stringify(focusSeen.previewReads));
  check('...but another file is really read', focusSeen.previewReadsAfterSwitch === 'full,stat,full',
    JSON.stringify(focusSeen.previewReadsAfterSwitch));
  check('a previewed file shows while it is a change', focusSeen.previewShownWhileListed === true);
  check('...and its preview is dropped once it leaves every list (committed/discarded)',
    focusSeen.previewClearedAfterCommit === true);
  check('the avatar block ran without error', !focusSeen.avatarError, focusSeen.avatarError || '');
  check('an author is drawn as an initial before any picture arrives', focusSeen.avatarInitialFirst === true);
  check('...and a real avatar replaces it in place', focusSeen.avatarSwappedIn === true);
  check('...while an author with no picture keeps the initial', focusSeen.avatarKeepsInitial === true);
  check('the reconnect-apply block ran without error', !focusSeen.reconnectApplyError, focusSeen.reconnectApplyError || '');
  check('reconnect shows the latest announced URL', focusSeen.reconnectShowsLatest === true);
  check('...and confirming applies exactly that URL', focusSeen.reconnectAppliedShown === true);
  check('...never a previous open\'s frozen URL', focusSeen.reconnectNeverAppliedStale === true);

  check('Del unstages a staged selection', focusSeen.delFromStaged === 1, JSON.stringify(focusSeen.delFromStaged));
  check('Del on an unstaged selection does nothing - there is nothing to take back',
    focusSeen.delFromUnstaged === 0, JSON.stringify(focusSeen.delFromUnstaged));
  check('Del with nothing selected does nothing', focusSeen.delFromNothing === 0, JSON.stringify(focusSeen.delFromNothing));
  check('an unstaged file can be discarded',
    /discard/i.test(focusSeen.menuUnstagedFile), focusSeen.menuUnstagedFile);
  check('...and so can an unstaged folder',
    /discard/i.test(focusSeen.menuUnstagedDir), focusSeen.menuUnstagedDir);
  check('a staged file offers Unstage and NOT Discard',
    /unstage/i.test(focusSeen.menuStagedFile) && !/discard/i.test(focusSeen.menuStagedFile),
    focusSeen.menuStagedFile);
  check('...and neither does a staged folder',
    !/discard/i.test(focusSeen.menuStagedDir), focusSeen.menuStagedDir);
  check('Discard is the last item in the menu, with nothing after it',
    /discard[^|]*$/i.test(focusSeen.menuUnstagedFile.trim()), focusSeen.menuUnstagedFile);
  check('Discard is marked destructive',
    focusSeen.discardIsDanger === true, JSON.stringify(focusSeen.discardIsDanger));

  check('Settings has a launch-on-startup toggle, on by default',
    out.autostartPresent === true && out.autostartChecked === true,
    JSON.stringify({ present: out.autostartPresent, checked: out.autostartChecked }));
  check('Settings has Stage / Unstage highlighting enabled by default',
    out.stageMoveHighlightPresent === true && out.stageMoveHighlightChecked === true,
    JSON.stringify({ present: out.stageMoveHighlightPresent, checked: out.stageMoveHighlightChecked }));
  check('Settings is organised into six navigable sections',
    out.settingsSectionCount === 6 && out.settingsGeneralActive === true && out.settingsProfileVisible === true,
    JSON.stringify({ sections: out.settingsSectionCount, general: out.settingsGeneralActive, profile: out.settingsProfileVisible }));
  check('the profile separates GitLab account verification and previews the entered initials',
    out.settingsProfileHasAccountExplanation === true && out.settingsProfileInitials === 'DD',
    JSON.stringify({ accountExplanation: out.settingsProfileHasAccountExplanation, initials: out.settingsProfileInitials }));
  check('project settings name the repository their rules will modify',
    out.settingsProjectRepo
      ? !!out.settingsNoProjectNamed && out.settingsProjectTitle === out.settingsProjectRepo
      : /no project|проект не открыт/i.test(out.settingsNoProjectNamed || ''),
    JSON.stringify({ shown: out.settingsNoProjectNamed, repo: out.settingsProjectRepo }));
  check('boolean settings are rendered as switches',
    out.settingsToggleDrawn === '999px', JSON.stringify(out.settingsToggleDrawn));
  check('staging highlights the exact destination row', out.stageMovePainted === true,
    JSON.stringify(out.stageMovePainted));
  check('unstaging uses its own destination highlight', out.unstageMovePainted === true,
    JSON.stringify(out.unstageMovePainted));
  check('the Stage / Unstage highlight can be disabled', out.stageMoveDisabled === true,
    JSON.stringify(out.stageMoveDisabled));
  check('blocked files are not included in staging feedback',
    out.stageMoveBlockedFilter === 'Assets/Moved.cs', JSON.stringify(out.stageMoveBlockedFilter));
  check('failed Stage and Unstage keep their selections and paint no success move',
    focusSeen.failedStageTruthful === true && focusSeen.failedUnstageTruthful === true,
    JSON.stringify({ stage: focusSeen.failedStageTruthful, unstage: focusSeen.failedUnstageTruthful }));
  check('a verified stale index.lock gets Russian safe Retry and explicit danger recovery actions',
    focusSeen.indexLockHumanizedRu === true && focusSeen.indexLockHasRetry === true &&
      focusSeen.indexLockHasCleanup === true && focusSeen.indexLockActionsWrap === true,
    JSON.stringify({ text: focusSeen.indexLockHumanizedRu, retry: focusSeen.indexLockHasRetry,
      cleanup: focusSeen.indexLockHasCleanup, wrap: focusSeen.indexLockActionsWrap }));
  check('an open index.lock card and both actions follow the selected language',
    focusSeen.indexLockRepaintsLanguage === true, JSON.stringify(focusSeen.indexLockRepaintsLanguage));
  check('stale-lock confirmation defaults to Cancel and cancelling keeps the card actionable',
    focusSeen.indexLockCleanupConfirmSafe === true && focusSeen.indexLockCleanupCancelKeepsCard === true,
    JSON.stringify({ safe: focusSeen.indexLockCleanupConfirmSafe,
      kept: focusSeen.indexLockCleanupCancelKeepsCard }));
  check('an active-lock refusal neither retries nor consumes the original recovery card',
    focusSeen.indexLockCleanupRefusalKeepsCard === true,
    JSON.stringify(focusSeen.indexLockCleanupRefusalKeepsCard));
  check('verified lock recovery sends only repo/token and retries the captured Stage once',
    focusSeen.indexLockCleanupRetriesOnce === true,
    JSON.stringify(focusSeen.indexLockCleanupRetriesOnce));
  check('an unverified lock never gets the destructive recovery action',
    focusSeen.indexLockIneligibleHasNoCleanup === true,
    JSON.stringify(focusSeen.indexLockIneligibleHasNoCleanup));
  check('a five-minute Retry can never act on a newly opened repository',
    focusSeen.indexLockRetryBoundToRepo === true, JSON.stringify(focusSeen.indexLockRetryBoundToRepo));
  check('Pull with Fetch progress shows translated checked lock recovery actions', focusSeen.pullIndexLockHumanized === true);
  check('Pull lock errors retain the five-minute closeable card and full diagnostic log', focusSeen.pullIndexLockDurable === true);
  check('Pull lock cleanup retries exactly the captured repo, remote, branch and options', focusSeen.pullCleanupRetriesCapturedRequest === true);
  check('Pull Retry refuses a different active repository', focusSeen.pullRetryRefusesAnotherRepo === true);
  check('Pull cleanup rechecks the repository after confirmation', focusSeen.pullCleanupRefusesChangedRepo === true);
  check('a fresh Pull lock offers Retry without deletion', focusSeen.pullFreshLockRetryOnly === true);
  check('Pull permission errors never offer index.lock removal', focusSeen.pullPermissionErrorNotLockCleanup === true);
  check('the automatic stash retry preserves lock recovery controls', focusSeen.pullStashFailureHasRecovery === true);
  check('cleanup after automatic stash retries with the original stash options', focusSeen.pullStashCleanupRetainsOptions === true);
  check('the stash offer cannot follow a tab switch into another repository', focusSeen.pullStashConfirmationBoundToRepo === true);
  check('green Stage/Unstage feedback requires the fresh status to confirm the move',
    focusSeen.stageSuccessNeedsFreshStatus === true && focusSeen.stageMovesConfirmedByStatus === true && focusSeen.stageCompletionTimed && focusSeen.unstageCompletionTimed,
    JSON.stringify({ rejectsStale: focusSeen.stageSuccessNeedsFreshStatus, confirmsMove: focusSeen.stageMovesConfirmedByStatus }));
  check('a beta build is drawn in red', /rgb\(229/.test(focusSeen.betaIsRed || ''), focusSeen.betaIsRed);
  check('installing a beta warns first, and cancelling it installs nothing',
    /beta/i.test(focusSeen.betaWarnShown || '') && focusSeen.betaCancelledInstalls === 0,
    JSON.stringify({ warned: !!focusSeen.betaWarnShown, installs: focusSeen.betaCancelledInstalls }));
  check('...and accepting the warning installs it', focusSeen.betaAcceptedInstalls === 1,
    JSON.stringify(focusSeen.betaAcceptedInstalls));
  check('a stable build installs with no warning', focusSeen.stableInstalls === 1 && focusSeen.stableAskedFirst === false,
    JSON.stringify({ installs: focusSeen.stableInstalls, asked: focusSeen.stableAskedFirst }));
  check('...and the question is the app\'s own dialog, with a red confirm',
    focusSeen.betaWarnIsDanger === true);
  check('...drawn on top of the window that asked it, not behind it',
    focusSeen.confirmAboveSettings === true && focusSeen.confirmAboveUpdate === true,
    JSON.stringify({ overSettings: focusSeen.confirmAboveSettings, overUpdate: focusSeen.confirmAboveUpdate }));

  check('Settings offers a way to see other builds',
    out.hasBuildsButton === true);
  check('the reading-mode toggle appears once a file is selected',
    focusSeen && focusSeen.modeBtnVisible === true);
  check('turning it on requests the whole file and marks the button',
    focusSeen && focusSeen.fullRequested === true && focusSeen.modeBtnActive === true,
    JSON.stringify({ requested: focusSeen && focusSeen.fullRequested, active: focusSeen && focusSeen.modeBtnActive }));
  check('...and the full text is drawn', focusSeen && focusSeen.fullDrawn === true);
  check('a file past the limit is refused with its length and a way to open it',
    focusSeen && focusSeen.refusalShown === true && focusSeen.refusalOffersExplorer === true,
    JSON.stringify({ shown: focusSeen && focusSeen.refusalShown, offer: focusSeen && focusSeen.refusalOffersExplorer }));
  check('the diff toolbar stays inside a splitter-narrow pane',
    focusSeen && focusSeen.diffToolbarFits === true && focusSeen.diffPathContained === true,
    JSON.stringify({ toolbar: focusSeen && focusSeen.diffToolbarFits, path: focusSeen && focusSeen.diffPathContained }));
  check('a shortened file path keeps its full value in a tooltip',
    focusSeen && focusSeen.diffPathHasTooltip === true);
  check('the narrow toolbar uses compact theme labels',
    focusSeen && focusSeen.diffToolbarUsesShortThemeLabels === true);
  check('the working file opens in the built-in editor without the diff underneath',
    focusSeen && focusSeen.editorOpened === true);
  check('the editor keeps IDE syntax colours while the textarea remains editable',
    focusSeen && focusSeen.editorSyntaxOn === true &&
    focusSeen.editorSyntaxTokens && focusSeen.editorSyntaxTokens.keywords > 0 &&
    focusSeen.editorSyntaxTokens.methods > 0 && focusSeen.editorSyntaxTokens.numbers > 0 &&
    focusSeen.editorSyntaxTokens.rendered > 0 && focusSeen.editorSyntaxTokens.rendered < 100,
    JSON.stringify(focusSeen && focusSeen.editorSyntaxTokens));
  check('dense generated code cannot create an unbounded syntax-token DOM',
    focusSeen && focusSeen.editorDenseHighlightBounded === true);
  check('switching JetBrains / Visual Studio recolours the live dirty buffer without rereading it',
    focusSeen && focusSeen.editorThemeLive === true);
  check('editor highlighting escapes source text instead of creating HTML elements',
    focusSeen && focusSeen.editorMirrorEscapesHtml === true);
  check('plain click does not navigate, while Ctrl+click selects the declaration',
    focusSeen && focusSeen.editorPlainClickDoesNotNavigate === true &&
    focusSeen.editorCtrlClickNavigates === true,
    JSON.stringify({ plain: focusSeen && focusSeen.editorPlainClickDoesNotNavigate,
      ctrl: focusSeen && focusSeen.editorCtrlClickNavigates }));
  check('method search is scoped to changed C# files and carries the live editor buffer',
    focusSeen && Array.isArray(focusSeen.editorSymbolScope) &&
    focusSeen.editorSymbolScope.length === 2 &&
    focusSeen.editorSymbolScope.every((file) => /\.cs$/i.test(file)),
    JSON.stringify(focusSeen && focusSeen.editorSymbolScope));
  check('dirty navigation sends live text, while a clean editor reuses its exact snapshot index',
    focusSeen && typeof focusSeen.editorDirtySymbolPayload.currentText === 'string' &&
    !focusSeen.editorDirtySymbolPayload.expectedSnapshot &&
    !Object.prototype.hasOwnProperty.call(focusSeen.editorCleanSymbolPayload, 'currentText') &&
    focusSeen.editorCleanSymbolPayload.expectedSnapshot === 'sha256:after',
    JSON.stringify({ dirty: focusSeen && focusSeen.editorDirtySymbolPayload,
      clean: focusSeen && focusSeen.editorCleanSymbolPayload }));
  check('Ctrl+click can open a declaration in another changed script',
    focusSeen && focusSeen.editorCrossFileNavigation === true);
  check('typing marks the editor dirty and enables Save',
    focusSeen && focusSeen.editorDirtyShown === true);
  {
    const reads = (focusSeen && focusSeen.editorReadCalls) || [];
    const writes = (focusSeen && focusSeen.editorWriteCalls) || [];
    check('Ctrl+S saves the exact repository path and stale-write snapshot',
      reads.length === 1 && writes.length === 1 &&
      writes[0].repo === reads[0].repo && writes[0].file === reads[0].file &&
      writes[0].expectedSnapshot === 'sha256:before' && /speed = 25/.test(writes[0].text || ''),
      JSON.stringify({ reads, writes }));
    check('a successful editor save clears the dirty buffer',
      focusSeen && focusSeen.editorSavedClean === true);
    check('an open editor follows Stage and Unstage without losing its textarea',
      focusSeen && focusSeen.editorFollowedStage === true && focusSeen.editorFollowedUnstage === true,
      JSON.stringify({ staged: focusSeen && focusSeen.editorFollowedStage,
        unstaged: focusSeen && focusSeen.editorFollowedUnstage }));
  }
  check('a push is followed by a lock sync',
    focusSeen && focusSeen.syncAfterPush >= 1, JSON.stringify(focusSeen && focusSeen.syncAfterPush));
  {
    const mrCalls = (focusSeen && focusSeen.mrPushCalls) || [];
    const payload = mrCalls[0] || {};
    check('MR dev → origin/main pushes dev under its own remote branch and targets main',
      mrCalls.length === 1 && payload.branch === 'dev' && payload.remote === 'origin' &&
      payload.remoteBranch === 'dev' && payload.mergeRequest === true && payload.mrTarget === 'main',
      JSON.stringify(mrCalls));
    check('a GitLab new-MR URL is opened exactly once',
      (focusSeen.mrOpenCalls || []).length === 1 &&
      /\/-\/merge_requests\/new\?/.test(focusSeen.mrOpenCalls[0] || ''),
      JSON.stringify(focusSeen.mrOpenCalls));

    check('a narrow clone still offers its integration branch as an editable MR target',
      focusSeen.narrowMrTarget && focusSeen.narrowMrTarget.tag === 'INPUT' &&
      focusSeen.narrowMrTarget.value === 'main', JSON.stringify(focusSeen.narrowMrTarget));
    check('reopening Push resets a stale MR target to the integration branch',
      focusSeen.reopenedMrTarget === 'main', JSON.stringify(focusSeen.reopenedMrTarget));

    const plainCalls = (focusSeen && focusSeen.plainPushCalls) || [];
    check('an ordinary push never opens GitLab even when push output contains an MR hint',
      plainCalls.length === 1 && plainCalls[0].mergeRequest === false &&
      (focusSeen.plainOpenCalls || []).length === 0,
      JSON.stringify({ push: plainCalls, opens: focusSeen.plainOpenCalls }));

    const pushDiag = focusSeen?.pushDiagnostic || {};
    check('large Push warns about the real size, rewritten IDs and local backup before confirmation',
      /100/.test(focusSeen?.largePushWarning||'') && /backup|резервн/.test(focusSeen?.largePushWarning||'') && focusSeen?.largePushDanger);
    check('declining large-file preparation never starts Push',focusSeen?.largePushCancelled);
    check('confirming LFS preparation starts exactly one Push',focusSeen?.largePushConfirmed);
    check('Push refreshes the unpushed count despite a delayed pre-Push overview',focusSeen?.pushFreshCounter);
    check('a pre-LFS history response cannot restore backup duplicates after Push',focusSeen?.pushStaleHistoryRejected);
    check('LFS has readable real file/byte percentages and releases its status card',focusSeen?.lfsProgressCard&&focusSeen?.lfsProgressCardReleased);
    check('generic Push refusal keeps its real console/journal reply and a console action',
      pushDiag.journal && pushDiag.action && pushDiag.console?.includes('Demo server push rule') &&
      !/is protected|защищённую ветку/.test(pushDiag.text));
    const failedOpen = (focusSeen && focusSeen.mrBrowserFailure) || {};
    const failedMrUrl = (failedOpen.opens || [])[0] || '';
    check('a rejected browser launch offers Copy MR link without crashing',
      (failedOpen.opens || []).length === 1 && failedOpen.actionVisible === true &&
      /copy|копир/i.test(failedOpen.actionText || '') &&
      !!failedMrUrl && (failedOpen.eventLog || []).some((message) => String(message).includes(failedMrUrl)) &&
      Array.isArray(failedOpen.errors) && failedOpen.errors.length === 0,
      JSON.stringify(failedOpen));
  }

  check('opening Coordination syncs immediately',
    focusSeen && focusSeen.syncOnOpen >= 1, JSON.stringify(focusSeen && focusSeen.syncOnOpen));
  check('...and keeps a timer while the tab is open',
    focusSeen && focusSeen.coordTimerWhileOpen === true);
  check('...which stops when you leave the tab',
    focusSeen && focusSeen.coordTimerAfterLeaving === false);
  check('one setting scales the text of the whole interface',
    focusSeen && focusSeen.fsNormal > 0 &&
    Math.abs(focusSeen.fsCompact / focusSeen.fsNormal - 0.85) < 0.02 &&
    Math.abs(focusSeen.fsSmall / focusSeen.fsNormal - 0.75) < 0.02,
    JSON.stringify({ normal: focusSeen && focusSeen.fsNormal, compact: focusSeen && focusSeen.fsCompact, small: focusSeen && focusSeen.fsSmall }));
  // The panel carries the last five real versions; the fixture prepends two synthetic ones
  // (a stable and a beta), so seven is the ceiling - more would mean it stopped trimming.
  check('clicking the brand lists recent versions',
    focusSeen && focusSeen.wnVersions >= 1 && focusSeen.wnVersions <= 7 && focusSeen.wnItems > 0,
    JSON.stringify({ versions: focusSeen && focusSeen.wnVersions, items: focusSeen && focusSeen.wnItems, text: focusSeen && focusSeen.wnEmptyText }));
  check('speed and optimisation items are set apart',
    focusSeen && focusSeen.wnBigRendered === focusSeen.wnExpectedBig &&
    focusSeen.wnBigOutsideBand === 0 &&
    (focusSeen.wnExpectedBig > 0 ? focusSeen.wnBands > 0 : focusSeen.wnBands === 0),
    JSON.stringify({ expected: focusSeen && focusSeen.wnExpectedBig, rendered: focusSeen && focusSeen.wnBigRendered, bands: focusSeen && focusSeen.wnBands, stray: focusSeen && focusSeen.wnBigOutsideBand }));
  check('a beta version in What\'s new is marked as one', focusSeen.wnBetaBadged === true);
  check('...and a stable one is not', focusSeen.wnStableUnbadged === true);
  check('a dialog opened while the window had no focus takes the caret when it returns',
    focusSeen.branchWhileUnfocused !== 'branch-name' && focusSeen.branchAfterWindowFocus === 'branch-name',
    JSON.stringify({ during: focusSeen.branchWhileUnfocused, after: focusSeen.branchAfterWindowFocus }));
  check('...and a dialog closed meanwhile is not re-focused behind you',
    focusSeen.branchAfterClose !== 'branch-name', focusSeen.branchAfterClose);
  check('the New branch dialog opens with the caret in its field',
    focusSeen && focusSeen.branch === 'branch-name', JSON.stringify(focusSeen));
  check('...and so does the Add remote dialog',
    focusSeen && focusSeen.remote === 'rm-name', JSON.stringify(focusSeen));

  const texts = out.unstagedTexts || [];
  check('Local Changes lists every changed file', out.unstagedRows === 4, out.unstagedRows + ' rows');
  // The 0.4.8 regression in one assertion: rows must show paths, not some stray value.
  check('rows show a real file name, not a stray value',
    texts.length > 0 && texts.every((t) => t && t.length > 0) &&
    !texts.some((t) => t === 'false' || t === 'true' || t === 'undefined' || t === '[object Object]'),
    JSON.stringify(texts));
  check('rows carry the path that actions use',
    (out.unstagedPaths || []).every((p) => p && p.includes('/')), JSON.stringify(out.unstagedPaths));
  {
    // Walk the rendered rows: every file must be indented past the nearest folder above it.
    const rowsN = out.nesting || [];
    let lastDirPad = null;
    let flat = null;
    for (const r of rowsN) {
      if (r.dir) lastDirPad = r.pad;
      else if (lastDirPad !== null && r.pad <= lastDirPad) { flat = `file at ${r.pad} <= folder at ${lastDirPad}`; break; }
    }
    check('files sit inside the folder that holds them', rowsN.length > 0 && !flat, flat || `${rowsN.length} rows`);
  }
  check('a folder can be staged by double-click', out.dirHasDblClick === true);
  check('each commit chip says which kind of ref it is',
    out.refChips && out.refChips.length === 4 &&
    out.refChips.every(function (c) { return c.title.length > 10; }),
    JSON.stringify(out.refChips));
  check('the current branch is marked apart from a plain local one',
    out.refChips && out.refChips[0].cls.indexOf("head") >= 0 &&
    out.refChips[0].text.indexOf("\u2713") === 0 &&
    out.refChips[2].cls.indexOf("local") >= 0 &&
    out.refChips[2].text.indexOf("\u2713") !== 0,
    JSON.stringify(out.refChips));
  check('a remote chip names its remote and reads as one word',
    out.refChips && out.refChips[1].cls.indexOf("remote") >= 0 &&
    out.refChips[1].text.indexOf("origin/dev") >= 0 &&
    out.refChips[1].title.indexOf("origin") >= 0,
    JSON.stringify(out.refChips));

  check('a Full Lock wears the padlock',
    out.fullBadge && out.fullBadge.text.includes('\u{1F512}') && !out.fullBadge.lite,
    JSON.stringify(out.fullBadge));
  check('code escalated on purpose reads as a Full Lock, not as its line ranges',
    out.escBadge && !out.escBadge.lite && out.escBadge.text.indexOf("\u{1F512}") >= 0,
    JSON.stringify(out.escBadge));

  check('a Lite Lock wears the pencil and its lines, not the padlock',
    out.liteBadge && out.liteBadge.lite && out.liteBadge.text.includes('\u270E') &&
    !out.liteBadge.text.includes('\u{1F512}') && /4/.test(out.liteBadge.text),
    JSON.stringify(out.liteBadge));

  check('every row shows a status letter, never "?"',
    (out.unstagedCodes || []).length === 4 &&
    (out.unstagedCodes || []).every((c) => /^[MADRU]$/.test(c)),
    JSON.stringify(out.unstagedCodes));
  check('a path with a space and a non-ASCII name survives',
    texts.some((t) => t.includes('notes')), JSON.stringify(texts));
  check('folders are drawn, so the tree really is a tree', (out.unstagedDirs || 0) > 0, String(out.unstagedDirs));
  check('the staged list renders too', out.stagedRows === 1, out.stagedRows + ' rows');

  check('All Commits draws rows', out.commitRowsDrawn > 0, out.commitRowsDrawn + ' drawn');
  check('only the visible slice is in the DOM', out.commitRowsDrawn > 0 && out.commitRowsDrawn < 60,
    out.commitRowsDrawn + ' of 120');
  check('the scrollbar still spans the whole history',
    Math.abs(out.commitScrollHeight - 120 * 30) < 80, out.commitScrollHeight + 'px vs ~3600px');
  check('every ref label on the HEAD row is drawn', out.firstRowRefLabels === 3,
    out.firstRowRefLabels + ' of 3');
  check('the commit subject is drawn', /commit subject number 0/.test(out.firstRowSubject || ''),
    JSON.stringify(out.firstRowSubject));

  check('Ctrl+F opens the search on a Latin layout', out.searchCtrlFLatin === true);
  check('...and on a Russian one, where the F key types "а"', out.searchCtrlFRussian === true);
  check('Ctrl+F opens a search over the history', out.searchOpens === true);
  check('...an exact query lands on one commit', out.searchExactCount === '1/1',
    JSON.stringify(out.searchExactCount));
  check('...on the right commit, with its keywords marked',
    /number 42$/.test(out.searchCurrentSubj || '') && out.searchKeywordMarks >= 2,
    JSON.stringify({ subj: out.searchCurrentSubj, marks: out.searchKeywordMarks }));
  check('...the whole matched row is lifted and the rest dimmed',
    out.searchWholeRowHit === true && out.searchDimsOthers === true);
  check('...a broad query matches many and stepping advances the current one',
    /^1\/120\|2\/120/.test(out.searchManyThenStep || ''), JSON.stringify(out.searchManyThenStep));
  check('...a typo still finds it as a near match', out.searchSimilarFound === true);
  check('...and turning off "similar" drops it', out.searchSimilarGoneWhenOff === true);
  check('...closing clears every highlight', out.searchClosed === true);

  check('the columns do not move when the list is scrolled',
    JSON.stringify(out.colsAtTop) === JSON.stringify(out.colsScrolled),
    JSON.stringify(out.colsAtTop) + ' vs ' + JSON.stringify(out.colsScrolled));
  // The WIDTH of the graph column, not its position on screen.
  const graphW = Array.isArray(out.colsAtTop) && out.colsAtTop.length === 5
    ? out.colsAtTop[1] - out.colsAtTop[0] : -1;
  check('the graph column stays narrow', graphW > 0 && graphW < 80, graphW + 'px');

  check('the commit graph fits inside its column', out.graphFits === true);
  check('a detail tab is not built until it is opened', out.changesEmptyWhileOnCommitTab === true);
  check('...and is built when it is', out.changesBuiltAfterSwitch === true);

  for (const t of out.tabs || []) check('detail tab "' + t.tab + '" opens', t.visible);
  check('Coordination opens', out.coordVisible === true);
  check('...its nav icon is a drawn glyph, not an emoji', out.coordIconIsSvg === true);
  check('each kind of file gets its own glyph', out.kindsDistinct === true, out.kindClasses);
  check('...scene, prefab and script are told apart',
    /k-scene,k-prefab,k-cs/.test(out.kindClasses || ''), out.kindClasses);
  check('...and an unknown extension still gets one', out.kindUnknown === true);
  check('locked rows carry that glyph', out.lockKindIcon === true && out.lockKindIsAsset === true,
    JSON.stringify({ icon: out.lockKindIcon, asset: out.lockKindIsAsset }));
  check('a commit name that has not been used reads as free', out.nameFree === 'free', out.nameFree);
  check('...and one that has reads as taken', out.nameTaken === 'taken', out.nameTaken);
  check('...through the punctuation people are inconsistent about',
    out.namePunct === 'taken' && out.nameCase === 'taken',
    JSON.stringify({ punct: out.namePunct, caseless: out.nameCase }));
  check('...for names with no number too',
    out.namePlainDupe === 'taken' && out.namePlainFree === 'free',
    JSON.stringify({ dupe: out.namePlainDupe, free: out.namePlainFree }));
  check('...the rest of the series is listed, across mixed separators',
    out.nameNear === '1,2,3', out.nameNear);
  check('...and the next free number is offered in the user\'s own spelling',
    out.nameSuggest === 'Arena Update #4', JSON.stringify(out.nameSuggest));
  check('...a different series does not borrow those numbers', out.nameOtherFamily === '4', out.nameOtherFamily);
  check('...an empty field says nothing at all', out.nameEmpty === 'empty', out.nameEmpty);
  check('typing the start of a name leads with the most recent match',
    out.sgFirst === 'Build 1.360 fix #4', out.sgPrefix);
  check('...whatever the capitals', out.sgCaseBlind === out.sgPrefix && out.sgUpper === out.sgPrefix,
    JSON.stringify({ lower: out.sgCaseBlind, upper: out.sgUpper }));
  check('...a fragment inside a name matches, but ranks last',
    out.sgOrder === 'Old build 1.2 thing' && out.sgLast === 'Old build 1.2 thing',
    JSON.stringify({ frag: out.sgOrder, last: out.sgLast }));
  check('...one or two letters are not enough to offer anything', out.sgTooShort === 0);
  check('...and nothing matching offers nothing', out.sgNone === 0);
  check('...case variants and numbered members collapse to one actionable next name',
    out.sgDedup === 'Build 1.360 fix #5', out.sgDedup);
  check('a whole series is offered as ONE next number, not once per member',
    out.sgRows === 1 && out.sgRowText === 'Build 1.360 fix #4',
    JSON.stringify({ rows: out.sgRows, text: out.sgRowText }));
  check('...naming which commit it follows', /Build 1.360 fix #3/.test(out.sgRowFrom || ''), out.sgRowFrom);
  check('a composite smart suggestion preserves the new suffix when accepted',
    out.sgCompositeRow === 'Tempter fix #7 & Test clouds' &&
    out.sgCompositeAccepted === 'Tempter fix #7 & Test clouds',
    JSON.stringify({ row: out.sgCompositeRow, accepted: out.sgCompositeAccepted }));
  check('...and a name with no number is marked as already existing', out.sgTakenLabel === true);
  check('a taken name is reported WITH the commit it matched',
    out.takenNames === 'Arena Update #2' && out.takenNamesExact === 'Arena Update #1',
    JSON.stringify({ punct: out.takenNames, exact: out.takenNamesExact }));
  check('...and a name with no number gets no invented suggestion',
    out.nameNoNumSuggest === null, JSON.stringify(out.nameNoNumSuggest));
  check('a one-letter slip is caught and named',
    out.typoState === 'similar' && /Arena Update/.test(out.typoLike || ''),
    JSON.stringify({ state: out.typoState, like: out.typoLike }));
  check('...it still finds the series it belongs to, and its next number',
    out.typoNear === '1,2,3' && out.typoSuggest === 'Arena Update #4',
    JSON.stringify({ near: out.typoNear, suggest: out.typoSuggest }));
  check('...two slips are caught as well', out.typo2State === 'similar', out.typo2State);
  check('...and a typo in a name with no number', out.typoNoNumber === 'similar', out.typoNoNumber);
  check('a genuinely different series is not called a typo', out.fpOtherSeries === 'free', out.fpOtherSeries);
  check('...nor are short names one edit apart', out.fpShort === 'free', out.fpShort);
  check('...nor is the next version in a series', out.fpVersions === 'free', out.fpVersions);
  check('...nor a plainly different name', out.fpDifferent === 'free', out.fpDifferent);
  check('...and a differing DIGIT is never a typo - it is a different version',
    out.fpDigits === 'free', out.fpDigits);
  check('...while a letter slip around the same digits still is',
    out.typoWithDigits === 'similar', out.typoWithDigits);
  check('the setup gate lists every AI agent, not just Claude',
    out.setupRows === 3 && out.setupNamesCodex === true,
    JSON.stringify({ rows: out.setupRows, codex: out.setupNamesCodex }));
  check('...the connected one is marked and can be disconnected',
    out.setupClaudeOn === true && /Disconnect|Отключить/.test(out.setupClaudeBtn || ''),
    JSON.stringify({ on: out.setupClaudeOn, btn: out.setupClaudeBtn }));
  check('...a second agent can be connected alongside it, not instead of it',
    out.setupCodexOn === false && out.setupCodexEnabled === true &&
    /Connect|Подключить/.test(out.setupCodexBtn || ''),
    JSON.stringify({ on: out.setupCodexOn, enabled: out.setupCodexEnabled, btn: out.setupCodexBtn }));
  check('...and one that is not installed is shown greyed, not hidden',
    out.setupGhostShown === true && out.setupGhostDisabled === true,
    JSON.stringify({ shown: out.setupGhostShown, disabled: out.setupGhostDisabled }));
  check('the same connector rows are in Settings, so one can be added later',
    out.setupAlsoInSettings === true);
  check('connector setup is gone from the Coordination tab', out.coordHasNoClaudeRow === true);
  check('...and so is the commit-guard switch (it installs itself)', out.coordHasNoHookRow === true);
  check('with no connector the Coordination tab is visibly off, not hidden',
    out.coordDisabledOff === true && out.coordTipExplains === true,
    JSON.stringify({ off: out.coordDisabledOff, tip: out.coordTipExplains }));
  check('...and refuses to open rather than showing dead controls', out.coordRefusesToOpen === true);
  check('...and comes back the moment a connector is added', out.coordEnabledBack === true);
  check('the AI budget is on screen without opening anything', out.usageShown === true);
  check('...carrying the connector\'s own mark', out.usageHasIcon === true);
  check('each connector has a mark of its own, in its own colour',
    out.bothChipsIcons === true && out.iconsDiffer === true,
    JSON.stringify({ both: out.bothChipsIcons, differ: out.iconsDiffer }));
  check('...and a disconnected one leaves no chip behind', out.onlyConnectedShown === true);
  // The chip must quote the SAME figure as the panel. 8.9M on the chip beside a panel saying
  // 39.6M is two answers to one question, and the contradiction is what gets noticed first.
  check('the chip quotes the token total the panel shows',
    out.usageChipRepoTokens === '1.09B', JSON.stringify(out.usageChipRepoTokens));
  check('...and no ring implying a fraction of an unknowable limit', out.usageNoRing === true);
  check('...still shown at 0 spend, the state right after every weekly reset', out.usageShownAtZero === true);
  check('with no chats for this repo the chip stays instead of vanishing',
    out.usageEmptyChipShown === true && out.usageEmptyChipGreyed === true,
    JSON.stringify({ shown: out.usageEmptyChipShown, greyed: out.usageEmptyChipGreyed }));
  check('...and says why on hover', out.usageEmptyChipTip === true);
  check('...and the panel explains it, naming the folder it looked in',
    out.usageEmptyExplains === true && out.usageEmptyNamesPath === true,
    JSON.stringify({ explains: out.usageEmptyExplains, path: out.usageEmptyNamesPath }));
  check('the detail opens on a click', out.usagePopOpen === true);
  check('...showing this week\'s tokens', out.usageWeekBig === true);
  check('...and the last five hours', out.usageFiveBig === true);
  check('...scoped to this repository, not an account-wide total', out.usageNamesRepo === true);
  check('...cache re-reads named separately', out.usageCacheNamed === true);
  check('the last prompts are listed with what each one cost',
    out.promptRows === 3 && out.promptShowsText === true && out.promptShowsCost === true,
    JSON.stringify({ rows: out.promptRows, text: out.promptShowsText, cost: out.promptShowsCost }));
  check('...colour-graded by the share of the week they took', out.promptColours === true);
  check('...and ranked against each other by bar length', out.promptBiggestFullBar === true);
  check('...a long prompt is truncated, not left to stretch the panel', out.promptTruncates === true);
  check('...and how long is left of the period', out.usageResetShown === true);
  check('NO percentage of a plan limit is shown anywhere', out.usageNoPercentAnywhere === true);
  check('...and there is nothing to calibrate or set by hand', out.usageNoCalInput === true);
  check('...only the weekly reset stays adjustable', out.usageResetControl === true);
  check('...clicking away closes it', out.usagePopClosesOnAway === true);
  check('the "away" marker explains itself on hover', out.awayHasTip === true);
  check('...their change is drawn as a split, before beside after',
    out.splitHasBothSides === true && out.splitRows >= 4 && out.splitKeepsGap === true,
    JSON.stringify({ rows: out.splitRows, sides: out.splitHasBothSides, gap: out.splitKeepsGap }));
  check('...and a file held by somebody else can be opened to read', 
    out.lockedRowReadable === true && out.lockedRowOpens === true,
    JSON.stringify({ readable: out.lockedRowReadable, opens: out.lockedRowOpens }));
  check('staging an asset takes its .meta with it',
    out.metaPairsOnStage === 'Assets/Snd.wav|Assets/Snd.wav.meta', JSON.stringify(out.metaPairsOnStage));
  check('...for an untracked one too', out.metaPairsUntracked === 'Assets/New.png|Assets/New.png.meta',
    JSON.stringify(out.metaPairsUntracked));
  check('...a file with no .meta is left as it is', out.metaNoneToAdd === 'Assets/Lone.cs');
  check('...and a .meta on its own does not drag its asset in',
    out.metaAloneStaysAlone === 'Assets/Snd.wav.meta', JSON.stringify(out.metaAloneStaysAlone));
  check('launch re-opens the last repository, so it syncs at once',
    out.lastRepoPicked === 'D:/Projects/DemoGame', JSON.stringify(out.lastRepoPicked));
  check('...but not one that is gone, or when a repo is already open',
    out.lastRepoMissingIsNull === true && out.lastRepoSkipsWhenOpen === true);
  for (const d of out.dialogs || []) {
    check('dialog ' + d.id + ' opens and fits the window', d.ok, 'top=' + d.top + ' h=' + d.h);
  }
  check('Settings does not run off its right edge (Russian)', out.settingsSpill === 0,
    (out.settingsSpill || 0) + ' element(s) past the modal');
  check('the sectioned Settings window fits inside the viewport', out.settingsWindowFits === true,
    JSON.stringify(out.settingsWindowFits));
  check('Settings rearranges cleanly in a narrow window',
    compactSettings.fits === true && compactSettings.navAbove === true && compactSettings.controlsFit === true,
    JSON.stringify(compactSettings));
  check('...and no control is drawn over the column beside it', out.settingsCellSpill === 0,
    (out.settingsCellSpill || 0) + ' control(s) past their own cell');

  check('no uncaught errors in the renderer', (out.errors || []).length === 0, JSON.stringify(out.errors));
  bulkFixture.verify(check, await executeRenderer(bulkFixture.drive));
  changeToolsFixture.verify(check, await executeRenderer(changeToolsFixture.drive));
  indexProgressFixture.verify(check, await executeRenderer(indexProgressFixture.drive));
  settingsLayoutFixture.verify(check, await executeRenderer(settingsLayoutFixture.drive));
  statusUxFixture.verify(check, await executeRenderer(statusUxFixture.drive));
  await appearanceFixture.run(check,w,executeRenderer);
  teamFixture.verify(check, await executeRenderer(teamFixture.drive));
  deliveryFixture.verify(check, await executeRenderer(deliveryFixture.drive));
  const audit = await executeRenderer(DRIVE_AUDIT);
  checkRendererAudit(audit);
  console.log('RENDERER_AUDIT ' + JSON.stringify(audit));
  const scroll = await executeRenderer(scrollFixture.drive);
  scrollFixture.verify(check, scroll);
  await toastFixture.run(check, w, executeRenderer);
  profileFixture.verifyImage(check, require('electron').nativeImage);
  profileFixture.verify(check, await executeRenderer(profileFixture.drive));
  markerFixture.verify(check, await executeRenderer(markerFixture.drive));
  discardSafetyFixture.verify(check, await executeRenderer(discardSafetyFixture.drive));
  cloneFixture.verify(check, await executeRenderer(cloneFixture.drive));
  livePreviewFixture.verify(check, await executeRenderer(livePreviewFixture.drive));
  // [stall] is the app correctly reporting a long task - and in here the long task is this
  // test: the whole driver arrives as one synchronous burst of work through
  // executeJavaScript, which is not something anybody does by hand. Real stalls are what the
  // warning is for; this one says only that the driver has grown.
  const realErrors = consoleErrors.filter((m) =>
    !/Autofill|DevTools|Electron Security|Request Autofill/i.test(m) && !/\[stall\]/.test(m));
  check('no console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  console.log('\n' + (FAIL ? 'FAILURES:\n  ' + fails.join('\n  ') + '\n' : '') +
    (FAIL ? 'SMOKE FAILED' : 'SMOKE OK') + ': ' + PASS + ' passed, ' + FAIL + ' failed');
  w.destroy();
  app.exit(FAIL ? 1 : 0);
}).catch((e) => {
  console.error('smoke harness error:', e && e.stack ? e.stack : e);
  app.exit(1);
});
