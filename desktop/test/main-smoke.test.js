#!/usr/bin/env node
'use strict';

// Integration smoke: real Electron main, sandboxed preload, renderer, IPC and Git.
// Only operating-system account integrations and external network are isolated.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const assert = require('assert');
const scratch = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));

if (!process.versions.electron) {
  fs.mkdirSync(scratch, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(scratch, 'main-smoke-'));
  const projectFixture = require('./standalone-project-fixture').standaloneProjectFixture();
  const env = { ...process.env, GC_MAIN_SMOKE_ROOT: temporary, GC_MAIN_SMOKE_NODE: process.execPath,
    GC_MAIN_SMOKE_PROJECT_ROOT: projectFixture.root,
    USERPROFILE: path.join(temporary, 'home'), HOME: path.join(temporary, 'home'), APPDATA: path.join(temporary, 'app-data'),
    LOCALAPPDATA: path.join(temporary, 'app-data'), TEMP: temporary, TMP: temporary,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temporary, 'empty-gitconfig'),
    GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GIT_CEILING_DIRECTORIES: temporary };
  const packageAt = process.argv.indexOf('--packaged-dir');
  if (packageAt >= 0) {
    assert(process.argv[packageAt + 1], '--packaged-dir needs an unpacked build directory');
    env.GC_MAIN_SMOKE_PACKAGE = path.resolve(process.argv[packageAt + 1]);
    assert(fs.statSync(path.join(env.GC_MAIN_SMOKE_PACKAGE, 'resources', 'app.asar')).isFile());
  } else delete env.GC_MAIN_SMOKE_PACKAGE;
  env.GC_MAIN_SMOKE_PROFILE = process.argv.includes('--profile') ? '1' : '';
  env.GC_MAIN_SMOKE_PROJECT_ONLY = process.argv.includes('--project-only') ? '1' : '';
  delete env.ELECTRON_RUN_AS_NODE;
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  for (const dir of [env.USERPROFILE, env.APPDATA]) fs.mkdirSync(dir, { recursive: true });
  let status = 1;
  try {
    const result = cp.spawnSync(require('electron'), ['--disable-gpu', __filename, '--autostart'], {
      cwd: path.resolve(__dirname, '..'), env, windowsHide: true,
      encoding: 'utf8', maxBuffer: 512 * 1024, timeout: 600000,
    });
    // Chromium diagnostics can be noisy on CI. Retain the meaningful smoke report and
    // only a short diagnostic tail on failure, never an unbounded renderer console.
    const lines = String(result.stdout || '').split(/\r?\n/).filter((line) => line.startsWith('main smoke:'));
    for (const line of lines) console.log(line);
    status = result.status == null ? 1 : result.status;
    if (status) console.error(String(result.stdout || '').slice(-2500) + '\n' + String(result.stderr || result.error || '').slice(-5000));
  } finally {
    const resolved = path.resolve(temporary);
    assert(resolved.startsWith(scratch + path.sep));
    try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }); }
    catch (error) { console.error(`main smoke: fixture retained after cleanup failure (${error.code})`); status = 1; }
    try { projectFixture.cleanup(); }
    catch (error) { console.error(`main smoke: project fixture retained after cleanup failure (${error.code})`); status = 1; }
  }
  process.exit(status);
}

const { app, BrowserWindow, session } = require('electron');
const os = require('os');
const temporary = process.env.GC_MAIN_SMOKE_ROOT;
assert(temporary && path.resolve(temporary).startsWith(scratch + path.sep));
const userData = path.join(temporary, 'user-data');
const repo = path.join(temporary, 'repo');
for (const dir of [userData, repo, path.join(temporary, 'session-data'), path.join(temporary, 'logs')]) {
  fs.mkdirSync(dir, { recursive: true });
}
os.homedir = () => path.join(temporary, 'home');
app.setPath('userData', userData);
app.setPath('sessionData', path.join(temporary, 'session-data'));
app.setPath('logs', path.join(temporary, 'logs'));
app.setPath('temp', temporary);
app.setName('GitConnector isolated main smoke');
app.setLoginItemSettings = () => { throw new Error('OS startup settings are isolated in main smoke'); };
app.disableHardwareAcceleration();
fs.writeFileSync(path.join(userData, 'app-settings.json'), JSON.stringify({
  autoStart: false, avatarsEnabled: false, notifications: false, hookOptOut: [repo], pollSeconds: 120,
}));
fs.writeFileSync(path.join(userData, 'repos.json'), JSON.stringify({ repos: [] }));
function git(args) {
  if (process.env.GC_MAIN_SMOKE_PROFILE) console.log(`main smoke: fixture git ${args[0]}`);
  // Bootstrap includes a cold >100 MiB LFS checkout on a busy Windows filesystem.
  const result = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const operation = args[0] === '-C' ? args[2] : args[0];
  assert.strictEqual(result.status, 0, `fixture git ${operation} failed (${result.error?.code || result.signal || result.status}): ${result.stderr}`);
  return result.stdout.trim();
}
git(['init', '-q', '-b', 'main']);
git(['config', 'user.name', 'Main Smoke']);
git(['config', 'user.email', 'main-smoke@example.invalid']);
// Match the Git for Windows installer's filesystem cache while keeping system
// credentials and hooks isolated. Disabling the whole system config otherwise
// accidentally measures a deliberately uncached Git, not the installed app.
if (process.platform === 'win32') git(['config', 'core.fscache', 'true']);
fs.writeFileSync(path.join(repo, 'script.cs'), 'class Fixture {}\n');
git(['add', '--', 'script.cs']);
git(['commit', '-qm', 'fixture base']);
fs.writeFileSync(path.join(repo, 'script.cs'), 'class Fixture { int value = 1; }\n');
for (const transport of ['http', 'https']) {
  const module = require(transport);
  module.get = module.request = () => { throw new Error('External HTTP is disabled in main smoke'); };
}
global.fetch = () => Promise.reject(new Error('External fetch is disabled in main smoke'));
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
});
let passed = 0;
const check = (condition, message) => { assert(condition, message); passed++; };
const started = performance.now();
const moduleTimings = new Map();
const Module = require('module');
const originalLoad = Module._load;
if (process.env.GC_MAIN_SMOKE_PROFILE) {
  Module._load = function (request, parent, isMain) {
    const start = performance.now();
    try { return originalLoad.apply(this, arguments); }
    finally { moduleTimings.set(request, (moduleTimings.get(request) || 0) + performance.now() - start); }
  };
}
let windowCreatedMs = 0;
const windowReady = new Promise((resolve, reject) => {
  let consentSeen = false;
  app.on('browser-window-created', (_event, window) => {
    windowCreatedMs = Math.round(performance.now() - started);
    if (process.env.GC_MAIN_SMOKE_PROFILE) console.log(`main smoke: window-created ${windowCreatedMs} ms`);
    window.webContents.once('did-fail-load', (_event, code, reason) => reject(new Error(`Renderer load failed ${code}: ${reason}`)));
    window.webContents.once('render-process-gone', (_event, details) => reject(new Error(`Renderer stopped: ${details.reason}`)));
    window.webContents.once('did-finish-load', async () => {
      try {
        if (window.webContents.getURL().endsWith('/terms.html')) {
          check(!consentSeen, 'agreement shown twice');
          consentSeen = true;
          const expected = fs.readFileSync(process.env.GC_MAIN_SMOKE_PACKAGE
            ? path.join(process.env.GC_MAIN_SMOKE_PACKAGE, 'LICENSE.txt')
            : path.resolve(__dirname, '../../LICENSE'), 'utf8').replace(/\r\n/g, '\n');
          const shown = await window.webContents.executeJavaScript(`(async () => {
            const box = document.getElementById('agree');
            while (box.disabled) await new Promise(r => setTimeout(r, 20));
            const button = document.getElementById('accept');
            if (window.api || box.checked || !button.disabled) throw Error('agreement not isolated');
            return document.getElementById('license').textContent;
          })()`);
          check(shown === expected && BrowserWindow.getAllWindows().length === 1, 'incorrect agreement or premature desktop');
          await window.webContents.executeJavaScript("document.getElementById('agree').click(); document.getElementById('accept').click(); true");
          return;
        }
        check(consentSeen && fs.existsSync(path.join(userData, 'terms-acceptance.json')), 'desktop opened without consent');
        resolve(window);
      } catch (error) { reject(error); }
    });
  });
});
// Load the actual obfuscated ASAR with real preload/IPC when requested. Only
// machine integrations remain isolated; no test entry point is shipped in the app.
let mainFile = path.resolve(__dirname, '../src/main/main.js');
if (process.env.GC_MAIN_SMOKE_PACKAGE) {
  const resources = path.join(process.env.GC_MAIN_SMOKE_PACKAGE, 'resources');
  const archive = path.join(resources, 'app.asar');
  Object.defineProperty(process, 'resourcesPath', { value: resources });
  Object.defineProperty(app, 'isPackaged', { value: true });
  app.getAppPath = () => archive;
  mainFile = path.join(archive, 'src', 'main', 'main.js');
}
if (process.env.GC_MAIN_SMOKE_PROFILE) console.log('main smoke: requiring main');
require(mainFile);
const mainLoadedMs = Math.round(performance.now() - started);
if (process.env.GC_MAIN_SMOKE_PROFILE) console.log(`main smoke: main-required ${mainLoadedMs} ms`);
Module._load = originalLoad;

(async () => {
  const window = await windowReady;
  if (process.env.GC_MAIN_SMOKE_PACKAGE && process.platform === 'win32') {
    const pin = JSON.parse(fs.readFileSync(path.join(process.env.GC_MAIN_SMOKE_PACKAGE,
      'resources', 'app.asar', 'src', 'main', 'git-runtime-release.json'), 'utf8'));
    check(git(['--version']) === 'git version ' + pin.version, 'packaged IPC still inherits the system Git');
    const lfsPin=JSON.parse(fs.readFileSync(path.join(process.env.GC_MAIN_SMOKE_PACKAGE,
      'resources','app.asar','src','main','git-lfs-release.json'),'utf8'));
    check(git(['lfs','version']).startsWith('git-lfs/'+lfsPin.version+' ('),'packaged Git LFS is not the verified bundled version');
    const expectedExec = path.join(process.env.GC_MAIN_SMOKE_PACKAGE, 'resources', 'git', 'ucrt64', 'libexec', 'git-core');
    check(path.resolve(git(['--exec-path'])).toLowerCase() === expectedExec.toLowerCase(), 'packaged Git helpers are not isolated to the verified runtime');
  }
  const firstPaintMs = Math.round(performance.now() - started);
  if (process.env.GC_MAIN_SMOKE_PROFILE) {
    console.log(`main smoke: profile main modules ${mainLoadedMs} ms; window created ${windowCreatedMs} ms; loaded ${firstPaintMs} ms`);
    for (const [name, ms] of [...moduleTimings].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      console.log(`main smoke: module ${name} inclusive ${ms.toFixed(1)} ms`);
    }
    if (process.env.GC_MAIN_SMOKE_PACKAGE) {
      const updateStart = performance.now();
      const bundled = path.join(path.dirname(mainFile), 'updater-runtime.cjs');
      const runtime = require(fs.existsSync(bundled) ? bundled : require.resolve('electron-updater', { paths: [path.dirname(mainFile)] }));
      assert(runtime.autoUpdater && typeof runtime.autoUpdater.checkForUpdates === 'function');
      console.log(`main smoke: first deferred updater import+instance ${Math.round(performance.now() - updateStart)} ms (not included in first paint)`);
    }
  }
  const evaluate = (code) => window.webContents.executeJavaScript(code, true);
  const invoke = (channel, payload) => evaluate(`window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`);
  check(await evaluate('typeof window.api.invoke === "function" && typeof require === "undefined" && typeof process === "undefined"'),
    'sandboxed real preload must expose the API without Node access');
  const added = await invoke('repos:add', { path: repo, name: 'Main smoke fixture' });
  check(added.ok && added.data.ok, 'real repo registration failed');
  if(process.env.GC_MAIN_SMOKE_PACKAGE&&process.platform==='win32'){
    const keys=Object.keys(process.env).filter(key=>/^path$/i.test(key)),saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
    try {
      for(const key of keys)delete process.env[key];process.env.PATH=path.join(temporary,'missing-programs');
      const read=await invoke('git:branches',{repo});
      check(read.ok&&read.data.local.some(branch=>branch.name==='main'),'packaged model reads must use validated Git even if PATH changes');
    } finally {delete process.env.PATH;Object.assign(process.env,saved);}
  }
  // Drive the real sandboxed clone capability and native destination boundary.
  // Only the picker and SSH transport are fixtures; packaged Git does the transfer.
  {
    const { dialog } = require('electron'), picker = dialog.showOpenDialog;
    const parent = path.join(temporary,'clone-destination'), remote = path.join(temporary,'clone-remote.git');
    fs.mkdirSync(parent);
    git(['clone','--bare',repo,remote]);
    const shim = path.join(temporary,'clone-ssh.cjs');
    fs.writeFileSync(shim,"const {spawn}=require('child_process');if(process.env.GC_SMOKE_CLONE_DELAY)setTimeout(()=>{},30000);else{const p=spawn('git',['upload-pack',process.env.GC_SMOKE_CLONE_REMOTE],{stdio:'inherit',windowsHide:true});p.on('exit',c=>process.exit(c||0));}");
    const keys=['GIT_SSH_COMMAND','GIT_SSH_VARIANT','GC_SMOKE_CLONE_REMOTE','GC_SMOKE_CLONE_DELAY'];
    const old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
    let dialogs=0;
    dialog.showOpenDialog=async (_win,options)=>{dialogs++;check(options.properties.includes('openDirectory'),'clone must use native directory picker');return {canceled:false,filePaths:[parent]};};
    try {
      process.env.GIT_SSH_COMMAND=`"${process.env.GC_MAIN_SMOKE_NODE.replace(/\\/g,'/')}" "${shim.replace(/\\/g,'/')}"`;
      process.env.GIT_SSH_VARIANT='ssh';process.env.GC_SMOKE_CLONE_REMOTE=remote;
      await evaluate("window.__cloneSmoke=[];window.__cloneUnsubscribe=window.api.on('repos:cloneProgress',item=>window.__cloneSmoke.push(item));true");
      const result=await invoke('repos:clone',{id:'clone-main',url:'ssh://git@example.invalid/team/downloaded.git',path:repo,parent:repo});
      const target=path.join(parent,'downloaded');
      check(result.ok&&result.data.ok&&result.data.path===target,'real clone IPC did not finish in the native-picked folder');
      check(fs.readFileSync(path.join(target,'script.cs'),'utf8')==='class Fixture {}\n','clone did not check out committed file bytes');
      check((await invoke('repos:list')).data.some(item=>item.path===target),'completed clone was not registered');
      check(await evaluate("window.__cloneSmoke.some(item=>item.id==='clone-main'&&item.phase==='receive'&&item.percent===100)"),'real clone progress did not cross the sandboxed preload');
      check((await invoke('repos:clone',{id:'clone-exists',url:'ssh://git@example.invalid/team/downloaded.git'})).data.errorCode==='EXISTS','clone must refuse an existing destination');
      await invoke('repos:remove',{path:target});
      process.env.GC_SMOKE_CLONE_DELAY='1';
      const pending=invoke('repos:clone',{id:'clone-cancel',url:'ssh://git@example.invalid/team/cancelled.git'});
      const ipc=require(path.join(path.dirname(mainFile),'ipc.js'));
      const until=Date.now()+10000;
      while(!fs.existsSync(path.join(parent,'cancelled'))&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));
      check(ipc.mutationsInFlight()>0&&ipc.reserveMutationShutdown()===null,'update shutdown must wait for a running clone');
      const stopped=await invoke('repos:cancelClone',{id:'clone-cancel'}), cancelled=await pending;
      check(stopped.ok&&stopped.data.ok&&cancelled.data.errorCode==='CANCELLED','real clone cancellation failed');
      check(!(await invoke('repos:list')).data.some(item=>item.path===path.join(parent,'cancelled')),'partial download must not be registered');
      check(dialogs===3,'renderer destination must never bypass the native picker');
      await evaluate('window.__cloneUnsubscribe();true');
      console.log('main smoke: real clone IPC, native folder, content, progress, existing-folder refusal and cancellation passed');
    } finally {
      dialog.showOpenDialog=picker;
      for(const key of keys)if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
    }
  }
  {
    const { dialog } = require('electron');
    const picker = dialog.showOpenDialog;
    // The parent removes this checkout after Electron and its watchers have exited.
    const fixture = { root: process.env.GC_MAIN_SMOKE_PROJECT_ROOT };
    assert(fixture.root && path.isAbsolute(fixture.root) && path.basename(fixture.root).startsWith('connect-project-'));
    const project = path.join(fixture.root, 'Existing project');
    const reviewed = path.join(fixture.root, 'Reviewed project');
    const localChoice = path.join(fixture.root, 'Local choice project');
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, 'existing.txt'), 'existing project bytes\n');
    const remote = path.join(temporary, 'connect-empty.git');
    git(['init', '--bare', '-q', '-b', 'main', remote]);
    const keys = ['GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GC_SMOKE_CLONE_REMOTE'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      process.env.GIT_SSH_COMMAND = `"${process.env.GC_MAIN_SMOKE_NODE.replace(/\\/g, '/')}" "${path.join(temporary, 'clone-ssh.cjs').replace(/\\/g, '/')}"`;
      process.env.GIT_SSH_VARIANT = 'ssh'; process.env.GC_SMOKE_CLONE_REMOTE = remote;
      dialog.showOpenDialog = async (_window, options) => {
        check(options.properties.includes('openDirectory') && !options.properties.includes('createDirectory'),
          'Connect project must choose an existing folder through the native picker');
        return { canceled: false, filePaths: [project] };
      };
      const connected = await invoke('repos:connect', { id: 'connect-existing', url: 'ssh://git@example.invalid/team/existing.git', path: repo });
      check(connected.ok && connected.data.ok && connected.data.path === project,
        'Sandboxed project connection must use the native-picked folder');
      check(fs.readFileSync(path.join(project, 'existing.txt'), 'utf8') === 'existing project bytes\n' &&
        fs.existsSync(path.join(project, '.git', 'HEAD')), 'Real project setup must preserve existing content and create Git metadata');
      check((await invoke('repos:list')).data.some(entry => entry.path === project), 'Connected project must be registered through real IPC');
      const repeated = await invoke('repos:connect', { id: 'connect-repeated', url: 'ssh://git@example.invalid/team/existing.git' });
      check(repeated.ok && repeated.data.errorCode === 'EXISTS', 'Existing Git metadata must be refused through real IPC');
      console.log('main smoke: real existing-project setup, native picker, content preservation and registration passed');
      fs.mkdirSync(reviewed); fs.writeFileSync(path.join(reviewed, 'script.cs'), 'class LocalVersion {}\n');
      fs.writeFileSync(path.join(reviewed, 'local-only.txt'), 'preserve local content\n');
      process.env.GC_SMOKE_CLONE_REMOTE = path.join(temporary, 'clone-remote.git');
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [reviewed] });
      const proposed = await invoke('repos:connect', { id: 'review-project', url: 'ssh://git@example.invalid/team/existing.git' });
      check(proposed.ok && proposed.data.review.conflicts === 1 && !fs.existsSync(path.join(reviewed, '.git')),
        'Nonempty server must return a comparison through the real preload before initialization');
      const plan = proposed.data.review, row = plan.files.find(item => item.name === 'script.cs');
      const preview = await invoke('repos:connectFile', { id: 'review-project', token: plan.token, index: row.index });
      check(preview.ok && preview.data.data.local === 'class LocalVersion {}\n' && preview.data.data.remote === 'class Fixture {}\n',
        'Real preview capability must show both exact versions');
      check((await invoke('repos:connectApply', { id: 'review-project', token: 'wrong', choices: [] })).data.errorCode === 'PLAN_EXPIRED',
        'Real approval IPC must refuse a forged comparison capability');
      const approval = await invoke('repos:connectApply', { id: 'review-project', token: plan.token, choices: [{ index: row.index, keep: 'remote' }] });
      check(approval.ok && approval.data.ok && fs.readFileSync(path.join(reviewed, 'script.cs'), 'utf8') === 'class Fixture {}\n',
        'Packaged server choice must replace the selected file');
      const backup = fs.readdirSync(approval.data.backupPath).find(name => name.endsWith('.local-backup'));
      check(fs.readFileSync(path.join(approval.data.backupPath, backup), 'utf8') === 'class LocalVersion {}\n',
        'Packaged native replacement must preserve the displaced local version');
      check(fs.readFileSync(path.join(reviewed, 'local-only.txt'), 'utf8') === 'preserve local content\n',
        'Packaged connection must preserve unrelated local files');
      check((await invoke('repos:list')).data.some(entry => entry.path === reviewed), 'Reviewed connection must be registered');
      fs.mkdirSync(localChoice); fs.writeFileSync(path.join(localChoice, 'script.cs'), 'class KeptLocalVersion {}\n');
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [localChoice] });
      const localPlan = (await invoke('repos:connect', { id: 'review-local', url: 'ssh://git@example.invalid/team/existing.git' })).data.review;
      const localResult = await invoke('repos:connectApply', { id: 'review-local', token: localPlan.token,
        choices: localPlan.files.filter(item => item.kind === 'conflict').map(item => ({ index: item.index, keep: 'local' })) });
      check(localResult.data.ok && fs.readFileSync(path.join(localChoice, 'script.cs'), 'utf8') === 'class KeptLocalVersion {}\n',
        'Packaged local choice must leave the selected local file unchanged');
      console.log('main smoke: nonempty history, two-sided preview, scoped approval, local/server choices and native backup passed');
    } finally {
      dialog.showOpenDialog = picker;
      for (const key of keys) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      await invoke('repos:remove', { path: project });
      for (const folder of [reviewed, localChoice]) await invoke('repos:remove', { path: folder });
    }
  }
  const localStarted = performance.now();
  const [status, branches] = await Promise.all([
    invoke('git:statusAndBranch', { repo }), invoke('git:branches', { repo }),
  ]);
  const localLoadMs = Math.round(performance.now() - localStarted);
  check(status.ok && status.data.branch.branch === 'main' && status.data.status.unstaged[0].path === 'script.cs',
    'real Git status must survive sender validation, preload serialization and sandbox');
  check(branches.ok && branches.data.local.some((entry) => entry.name === 'main' && entry.current),
    'real branches must be visible through IPC');
  if (process.env.GC_MAIN_SMOKE_PROJECT_ONLY === '1') {
    console.log(`main smoke: project-only ${passed} checks passed; ${process.env.GC_MAIN_SMOKE_PACKAGE ? 'packaged ASAR' : 'source'}; real main/preload startup ${firstPaintMs} ms`);
    window.destroy(); app.exit(0); return;
  }
  const initialSettings = (await invoke('app:getSettings', {})).data;
  check(initialSettings.offlineMode === false, 'Team synchronization must be enabled by default');
  check(initialSettings.recentFileIndicators===false&&initialSettings.language==='en'&&initialSettings.textScale===100,
    'New appearance features must default to no metadata work, English and 100%');
  window.showInactive();await new Promise(resolve=>setTimeout(resolve,100));
  check(await window.webContents.executeJavaScript('recentWindowVisible===true'),
    'Real visible window must resume viewport animation tracking');
  window.hide();await new Promise(resolve=>setTimeout(resolve,100));
  check(await window.webContents.executeJavaScript('recentWindowVisible===false&&recentVisibility.size===0'),
    'Real hidden window must stop animation observers independently of browser throttling');
  const disabledTimes=await invoke('repo:fileTimes',{repo,paths:['script.cs']});
  check(disabledTimes.ok&&disabledTimes.data.enabled===false&&disabledTimes.data.files.length===0,
    'Disabled recency must not query file times through real IPC');
  await invoke('app:setSettings',{recentFileIndicators:true});
  const fileTimes=await invoke('repo:fileTimes',{repo,paths:['script.cs']});
  check(fileTimes.ok&&fileTimes.data.files[0].modifiedMs===fs.statSync(path.join(repo,'script.cs')).mtimeMs,
    'Optional recency must return real file metadata through the sandboxed preload');
  check(!(await invoke('repo:fileTimes',{repo:temporary,paths:['outside.txt']})).ok&&
    !(await invoke('repo:fileTimes',{repo,paths:['../outside.txt']})).ok,
    'Metadata reads must stay inside a registered repository');
  await invoke('app:setSettings',{recentFileIndicators:false});
  for(const percent of [60,100,120]){
    const result=await invoke('app:textScale',{percent});
    check(result.ok&&result.data.percent===percent&&Math.abs(window.webContents.getZoomFactor()-Math.max(25,percent)/100)<.001,
      'Actual window zoom must follow validated scale '+percent);
  }
  await invoke('app:textScale',{percent:100});
  check(await window.webContents.executeJavaScript(`window.api.setTextScale(115.5)`)===true&&
    Math.abs(window.webContents.getZoomFactor()-1.155)<.001,
    'Real sandboxed preload must synchronously apply fractional animation scale');
  check(await window.webContents.executeJavaScript(`window.api.setTextScale(400)`)===true&&
    Math.abs(window.webContents.getZoomFactor()-1.2)<.001,
    'Real preload must clamp former 400% values to 120%');
  await window.webContents.executeJavaScript(`window.api.setTextScale(100)`);
  if (process.platform === 'win32' || process.platform === 'linux') {
    const caption = await invoke('app:windowState');
    check(caption.ok && caption.data.customControls && caption.data.available,
      'Custom caption state must cross only the trusted preload/IPC');
    for (const percent of [60,75,100,120]) {
      await window.webContents.executeJavaScript(`window.api.setTextScale(${percent})`);
      const geometry = await window.webContents.executeJavaScript(`(()=>{const r=document.getElementById('window-controls').getBoundingClientRect(),h=document.getElementById('tabbar').getBoundingClientRect(),s=Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'));return{height:r.height*s,width:r.width*s,fits:r.bottom<=h.bottom+1&&Math.abs(r.right-innerWidth)<1,nativeOverlayHeight:navigator.windowControlsOverlay?.getTitlebarAreaRect().height||0};})()`);
      check(Math.abs(geometry.height-38*percent/100)<.8 && Math.abs(geometry.width-138*percent/100)<.8 && geometry.fits && geometry.nativeOverlayHeight === 0,
        'Actual caption controls and native overlay must fit at '+percent+'%: '+JSON.stringify(geometry));
    }
    await window.webContents.executeJavaScript(`window.api.setTextScale(100)`);
    check(!(await invoke('app:windowAction',{action:'destroy'})).ok &&
      !(await invoke('app:windowAction',{action:'close',windowId:window.id})).ok,
      'Caption IPC must reject arbitrary methods and renderer-selected windows');
    const wasVisible = window.isVisible();
    const waitForCaption = async predicate => {
      for (let attempt=0;attempt<80;attempt++) {
        if (await predicate()) return true;
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      return false;
    };
    try {
      window.showInactive();
      await evaluate(`document.getElementById('window-maximize').click()`);
      check(await waitForCaption(()=>window.isMaximized()), 'Caption click must maximize the actual OS window');
      check(await waitForCaption(()=>evaluate(`document.getElementById('window-controls').classList.contains('maximized')`)),
        'Actual OS maximize events must reach the Restore icon through the sandbox');
      await evaluate(`document.getElementById('window-maximize').click()`);
      check(await waitForCaption(()=>!window.isMaximized()),'Caption Restore click must restore the actual OS window');
      await evaluate(`document.getElementById('window-minimize').click()`);
      check(await waitForCaption(()=>window.isMinimized()),'Caption Minimize click must minimize the actual OS window');
    } finally {
      window.restore();
      await waitForCaption(()=>!window.isMinimized());
      if (!wasVisible) window.hide();
    }
    let vetoed = false;
    const veto = event => { vetoed = true; event.preventDefault(); };
    window.on('close',veto);
    try {
      const closed = await invoke('app:windowAction',{action:'close'});
      check(closed.ok && vetoed && !window.isDestroyed(),'Caption Close must honor native close veto/unsaved-edit lifecycle');
    } finally { window.removeListener('close',veto); }
  }
  const savedDock = await invoke('app:setSettings', { layout: { ...initialSettings.layout, commitDock: 'right' } });
  check(savedDock.ok && savedDock.data.layout.commitDock === 'right' &&
    JSON.parse(fs.readFileSync(path.join(userData, 'app-settings.json'), 'utf8')).layout.commitDock === 'right',
    'Commit panel placement must persist to disk through real preload and settings IPC');
  await invoke('app:setSettings', { layout: initialSettings.layout });
  const offlineSettings = await invoke('app:setSettings', { offlineMode: true });
  check(offlineSettings.ok && offlineSettings.data.offlineMode === true, 'Offline preference did not save through real IPC');
  const modeFile = path.join(os.homedir(), '.gitconnector-desktop', 'coordination-mode.json');
  check(JSON.parse(fs.readFileSync(modeFile, 'utf8')).offline === true, 'Offline preference was not shared with installed AI hooks');
  const configDir = path.join(repo, '.claude-connector');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ owner: 'fixture', autoClaimLocalChanges: true, publishWorkingCopy: true }));
  await invoke('app:setSettings', { username: 'Demo profile' });
  const profileSave = await invoke('lock:profile', { repo, displayName: 'Untrusted renderer label', installId: 'ffffffff' });
  const profileConfig = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
  check(profileSave.ok && profileSave.data.ok && profileConfig.owner === 'fixture' && profileConfig.identityOwner === 'fixture' && profileConfig.displayName === 'Demo profile', 'real sandboxed profile IPC keeps ownership and uses trusted app settings while offline');
  const profileService = require(path.join(path.dirname(mainFile), 'lock-service')).LockService;
  const previousSetProfile = profileService.setProfile; let identityWrites = 0;
  profileService.setProfile = async () => { identityWrites++; return { ok: true }; };
  try {
    const unchanged = await invoke('app:setSettings', { username: 'Demo profile' });
    check(unchanged.ok && identityWrites === 0, 'Unchanged names must not update profiles in every repository');
    const renamed = await invoke('app:setSettings', { username: 'Demo updated profile' });
    check(renamed.ok && identityWrites > 0, 'Changed names must still update coordination profiles');
  } finally { profileService.setProfile = previousSetProfile; }
  await invoke('app:setSettings', { username: 'Demo profile' });
  const offlineUi = await evaluate(`(async () => {
    await loadAppSettings(); state.repo = ${JSON.stringify(repo)};
    await openSettings();
    const result = { visible: !$('sb-offline').classList.contains('hidden'), checked: $('set-offline-mode').checked,
      privacy: $('set-share-wip').checked && $('set-share-wip').disabled,
      localBranches: !repositoryAccessDenied({repositoryAccess:{state:'denied'}}),
      timerStopped: coordTimer === null, syncDisabled: [...document.querySelectorAll('[data-act="sync"]')].every(button => button.disabled),
      manualGit: ['fetch','pull','push'].every(action => !document.querySelector('[data-act="'+action+'"]')?.disabled) };
    closeSettings(); await renderCoord(); result.warning = $('coord-warn-text').textContent.includes('not checked');
    return result;
  })()`);
  check(Object.values(offlineUi).every(Boolean), 'Offline renderer state is misleading: ' + JSON.stringify(offlineUi));
  const syncOffline = await invoke('lock:sync', { repo });
  check(syncOffline.ok && syncOffline.data.ok === false && syncOffline.data.errorCode === 'COORDINATION_OFFLINE', 'Offline sync reported false success');
  git(['config', 'core.autocrlf', 'true']);
  fs.writeFileSync(path.join(repo, 'converted-material.mat'), 'original\nmaterial\n');
  git(['add', '--', 'converted-material.mat']);
  git(['commit', '-qm', 'Converted Discard fixture']);
  const discardIndex = git(['ls-files', '--stage', '-z']);
  fs.writeFileSync(path.join(repo, 'converted-material.mat'), 'draft\nmaterial\n');
  const convertedDiscard = await invoke('git:discard', { repo, files: ['converted-material.mat'] });
  check(convertedDiscard.ok && convertedDiscard.data.ok && convertedDiscard.data.undoToken,
    'Real IPC Discard must restore a CRLF-converted material with durable Undo');
  const discardedStatus = await invoke('git:status', { repo });
  check(discardedStatus.ok && !discardedStatus.data.unstaged.some(entry => entry.path === 'converted-material.mat'),
    'Discarded converted material must immediately leave the real status model');
  check(git(['ls-files', '--stage', '-z']) === discardIndex, 'Discard metadata refresh changed staged objects');
  const convertedUndo = await invoke('git:undoDiscard', { repo, undoToken: convertedDiscard.data.undoToken });
  check(convertedUndo.ok && convertedUndo.data.ok &&
    fs.readFileSync(path.join(repo, 'converted-material.mat'), 'utf8') === 'draft\nmaterial\n',
    'Real IPC Undo must restore the exact pre-Discard material');
  git(['config', 'core.autocrlf', 'false']);
  const cleanupDiscard = await invoke('git:discard', { repo, files: ['converted-material.mat'] });
  check(cleanupDiscard.ok && cleanupDiscard.data.ok, 'Discard must also refresh metadata after returning to LF conversion');
  console.log('main smoke: converted Discard, clean status, staged objects and exact Undo passed');
  fs.writeFileSync(path.join(repo, 'offline-proof.txt'), 'offline commit proof\n');
  const proofStage = await invoke('git:stage', { repo, files: ['offline-proof.txt'] });
  check(proofStage.ok && proofStage.data.staged === 1, 'Stage was blocked in Offline mode');
  const proofCommit = await invoke('git:commit', { repo, message: 'Offline mode commit proof' });
  check(proofCommit.ok && proofCommit.data.ok && git(['log','-1','--format=%s']) === 'Offline mode commit proof', 'Commit was blocked in Offline mode');
  fs.unlinkSync(path.join(repo, 'offline-proof.txt'));
  await invoke('git:stage', { repo, files: ['offline-proof.txt'] });
  const repeatedDeletion = await invoke('git:stage', { repo, files: ['offline-proof.txt'] });
  check(repeatedDeletion.ok && repeatedDeletion.data.ok && repeatedDeletion.data.staged === 0 && repeatedDeletion.data.unchanged.length === 1, 'Repeated staged deletion broke real IPC Stage');
  await invoke('git:unstage', { repo, files: ['offline-proof.txt'] });
  fs.writeFileSync(path.join(repo, 'offline-proof.txt'), 'offline commit proof\n');
  fs.unlinkSync(path.join(configDir, 'config.json'));
  const resumed = await invoke('app:setSettings', { offlineMode: false });
  check(resumed.ok && !resumed.data.offlineMode && !JSON.parse(fs.readFileSync(modeFile, 'utf8')).offline, 'Returning online did not resume persisted mode');
  check(await evaluate('(async () => { await loadAppSettings(); return $("sb-offline").classList.contains("hidden") && !document.querySelector("[data-act=sync]").disabled; })()'), 'Online renderer did not reenable synchronization');
  // The real filesystem observer must claim new files even with a hidden window;
  // no renderer status refresh or removed project switch is involved.
  await evaluate(`window.api.setActiveRepo(${JSON.stringify(repo)})`);
  window.hide();
  fs.writeFileSync(path.join(repo, 'automatic-proof.asset'), 'new local asset\n');
  const waitForClaim = async file => {
    // Real cold-process claims measured 22-25 seconds before this assertion on Windows.
    const end = Date.now() + 60000;
    while (Date.now() < end) {
      const answer = await invoke('lock:map', { repo });
      if (answer.ok && answer.data[file]?.state === 'self') return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  check(await waitForClaim('automatic-proof.asset'), 'Hidden real main must automatically claim a newly created file');
  const automaticConfig = JSON.parse(fs.readFileSync(path.join(configDir, 'config.json'), 'utf8'));
  check(!Object.hasOwn(automaticConfig, 'autoClaimNewFiles') && !Object.hasOwn(automaticConfig, 'autoClaimLocalChanges'),
    'Automatic coordination must not persist disabling project switches');
  const repeatedInit = await invoke('lock:init', { repo, opts: { owner: 'DemoReplacement#87654321' } });
  check(repeatedInit.ok && repeatedInit.data.owner === automaticConfig.owner,
    'Concurrent or repeated automatic initialisation must preserve the existing ownership key');
  await invoke('app:setSettings', { offlineMode: true });
  // Allow an already completed publication to settle before measuring Offline.
  await new Promise(resolve => setTimeout(resolve, 200));
  const registryBeforeOffline = git(['rev-parse', 'refs/claude-connector/registry']);
  fs.writeFileSync(path.join(repo, 'offline-automatic-proof.asset'), 'offline asset\n');
  await new Promise(resolve => setTimeout(resolve, 700));
  check(git(['rev-parse', 'refs/claude-connector/registry']) === registryBeforeOffline,
    'Offline filesystem event must not write or publish an automatic claim');
  await invoke('app:setSettings', { offlineMode: false });
  check(await waitForClaim('offline-automatic-proof.asset'), 'Returning online must claim changes created while offline');
  await evaluate('window.api.setActiveRepo(null)');
  fs.unlinkSync(path.join(repo, 'automatic-proof.asset'));
  fs.unlinkSync(path.join(repo, 'offline-automatic-proof.asset'));
  const staged = await invoke('git:stage', { repo, files: ['script.cs'] });
  check(staged.ok && staged.data.ok && staged.data.staged === 1, 'real IPC Stage failed');
  check(git(['diff', '--cached', '--name-only']) === 'script.cs', 'Stage did not modify the real fixture index');
  const measured = await invoke('repo:changeSizes', {repo,staged:['script.cs'],unstaged:['script.cs']});
  check(measured.ok && measured.data.staged.bytes === Number(git(['cat-file','-s',':script.cs'])) &&
    measured.data.unstaged.bytes === fs.statSync(path.join(repo,'script.cs')).size, 'size IPC must measure actual index and working bytes');
  const unstaged = await invoke('git:unstage', { repo, files: ['script.cs'] });
  check(unstaged.ok && unstaged.data.ok, 'real IPC Unstage failed');
  check(git(['diff', '--cached', '--name-only']) === '', 'Unstage did not empty the real fixture index');
  check(fs.readFileSync(path.join(repo, 'script.cs'), 'utf8').includes('value = 1'), 'Unstage changed the working file');
  // A real renderer/preload IPC request must carry a selection far beyond Windows'
  // command-line limit all the way into the packaged backend, not a stubbed Git service.
  const bulkFolder = 'Assets/LongFolderForBulkIndexSelection';
  fs.mkdirSync(path.join(repo, bulkFolder), { recursive: true });
  const bulkFiles = Array.from({ length: 1200 }, (_, i) => bulkFolder +
    '/Asset_With_A_Long_Descriptive_Name_' + String(Math.floor(i / 2)).padStart(4, '0') + '.asset' + (i % 2 ? '.meta' : ''));
  for (const file of bulkFiles) fs.writeFileSync(path.join(repo, file), 'bulk fixture\n');
  const bulkStage = await invoke('git:stage', { repo, files: bulkFiles });
  check(bulkStage.ok && bulkStage.data.ok && bulkStage.data.staged === bulkFiles.length, 'large real IPC Stage failed');
  check(git(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean).length === bulkFiles.length,
    'large Stage missed files or staged outside the selection');
  const bulkUnstage = await invoke('git:unstage', { repo, files: bulkFiles, renameSources: [] });
  check(bulkUnstage.ok && bulkUnstage.data.ok, 'large real IPC Unstage failed');
  check(git(['diff', '--cached', '--name-only']) === '', 'large Unstage left files in the index');
  check(fs.readFileSync(path.join(repo, bulkFiles[1]), 'utf8') === 'bulk fixture\n', 'large Unstage changed a working .meta file');
  // Match the field report: 525 Unity files / ~147,000 YAML lines, real Stage and
  // Commit through the actual renderer, preload, IPC and installed pre-commit hook.
  const unityFolder = 'Assets/Project/Materials';
  fs.mkdirSync(path.join(repo, unityFolder), { recursive: true });
  const extensions = ['mat', 'asset', 'prefab', 'unity', 'meta'];
  const unityFiles = Array.from({ length: 525 }, (_, i) => `${unityFolder}/Stone_${i}.${extensions[i % extensions.length]}`);
  for (const [i, file] of unityFiles.entries()) {
    fs.writeFileSync(path.join(repo, file), '%YAML 1.1\n' +
      Array.from({ length: 280 }, (_, n) => `  m_Value_${n}: {x: ${i}, y: ${n}, z: 1}`).join('\n') + '\n');
  }
  const hook = fs.readFileSync(path.resolve(__dirname, '../../scripts/hooks/pre-commit'), 'utf8');
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\nread -r input || true\n' + hook.replace(/^#![^\n]*\n/, ''), { mode: 0o755 });
  const unitySnapshot = await invoke('git:statusAndBranch', { repo });
  const backendTimings = [];
  const backendWrappers = [
    [require(path.join(path.dirname(mainFile), 'git-service')), 'stage'],
    [require(path.join(path.dirname(mainFile), 'lock-service')).LockService, 'lockMap'],
    [require(path.join(path.dirname(mainFile), 'hidden')), 'list'],
  ].map(([object, key]) => {
    const original = object[key];
    object[key] = async (...args) => {
      const started = performance.now();
      try {
        if (key === 'stage' && process.env.GC_MAIN_SMOKE_PROFILE) {
          const result = await original(args[0], args[1], {env: {GIT_TRACE_PERFORMANCE: '1'}});
          console.log('main smoke: stage Git profile ' + String(result.stderr || '').split(/\r?\n/).filter(line => /performance:/.test(line)).slice(-10).join(' | '));
          return result;
        }
        return await original(...args);
      }
      finally { backendTimings.push({key, ms: Math.round(performance.now() - started)}); }
    };
    return () => { object[key] = original; };
  });
  const unityResult = await evaluate(`(async () => {
    state.repo = ${JSON.stringify(repo)};
    state.view = 'changes'; state.selected = null;
    state.overview = { ...${JSON.stringify(unitySnapshot.data)}, locks: {}, coordination: { initialized: false } };
    cacheModel(state.repo, {overview: state.overview});
    renderChanges();
    const originalInvoke = invoke, timings = [];
    invoke = async (channel, payload) => {
      const started = performance.now();
      try { return await originalInvoke(channel, payload); }
      finally { timings.push({channel, ms: Math.round(performance.now() - started)}); }
    };
    try {
    const start = performance.now();
    const staged = await runStageFiles(${JSON.stringify(unityFiles)});
    const stageMs = Math.round(performance.now() - start);
    const stagedCount = state.overview.status.staged.length;
    const sizeDeadline = performance.now() + 5000;
    while(!Number.isSafeInteger(changeSizeMeter.value()?.staged?.bytes) && performance.now() < sizeDeadline)await new Promise(r=>setTimeout(r,20));
    const sizeVisible = Number.isSafeInteger(changeSizeMeter.value()?.staged?.bytes) && !$('h-staged').textContent.includes('…');
    $('commit-subject').value = 'Unity bulk fixture'; $('commit-msg').value = '';
    const commitStarted = performance.now();
    await doCommit();
    return { staged, stageMs, stagedCount, sizeVisible, commitMs: Math.round(performance.now()-commitStarted), remaining: state.overview.status.staged.length, timings };
    } finally { invoke = originalInvoke; }
  })()`);
  check(unityResult.staged && unityResult.stagedCount === 525, '525-file Unity Stage was not confirmed in the real renderer');
  check(unityResult.sizeVisible, 'asynchronous file sizes must appear in the real renderer without blocking Stage');
  console.log('main smoke: asynchronous staged/working sizes, real IPC and header feedback passed');
  check(unityResult.remaining === 0 && git(['log', '-1', '--format=%s']) === 'Unity bulk fixture', '525-file Unity Commit did not finish/update the renderer');
  check(git(['show', '--format=', '--name-only', '-z', 'HEAD']).split('\0').filter(Boolean).length === 525, 'Unity commit changed files outside the explicit selection');
  console.log(`main smoke: 525 Unity files / 147000 lines; Stage+UI ${unityResult.stageMs} ms; Commit+UI ${unityResult.commitMs} ms; hook stdin EOF verified`);
  console.log(`main smoke: bulk operation timings ${JSON.stringify(unityResult.timings.filter(entry => entry.ms > 50).slice(0, 12))}`);
  backendWrappers.forEach(restore => restore());
  console.log(`main smoke: bulk backend timings ${JSON.stringify(backendTimings.slice(0, 12))}`);
  if(process.env.GC_MAIN_SMOKE_PACKAGE) {
    // The real ASAR, preload and IPC must prepare/upload large files, not just
    // readable source fixtures. All refs/data remain in this disposable test root.
    const remote=path.join(temporary,'lfs-server.git'),clone=path.join(temporary,'lfs-clone');
    git(['add','--all']);git(['commit','--allow-empty','-m','LFS fixture base']);
    git(['init','--bare',remote]);git(['remote','add','origin',remote]);git(['push','-u','origin','main']);
    const asset=path.join(repo,'large.bin'),bytes=100*1024*1024+1,chunk=Buffer.alloc(1024*1024,13);
    const file=fs.openSync(asset,'wx');try{let written=0;while(written<bytes){const n=Math.min(chunk.length,bytes-written);fs.writeSync(file,chunk,0,n);written+=n;}}finally{fs.closeSync(file);}
    const hashFile=async target=>{const h=require('crypto').createHash('sha256');for await(const b of fs.createReadStream(target))h.update(b);return h.digest('hex');};
    const originalHash=await hashFile(asset);
    git(['add','--','large.bin']);git(['commit','-m','LFS IPC fixture']);
    await evaluate('window.__lfsEvents=[];window.api.on("git:operationState",e=>{if(e.state==="progress")window.__lfsEvents.push({phase:e.phase,percent:e.percent,unit:e.unit});});true;');
    const inspected=await invoke('git:inspectLargePush',{repo,remote:'origin',branch:'main',remoteBranch:'main',operationId:8101});
    check(inspected.ok&&inspected.data.ok&&inspected.data.count===1,'packaged LFS inspection failed');
    const preparing=invoke('git:prepareLargePush',{repo,token:inspected.data.token,operationId:8102});
    const historyDuring=await invoke('git:log',{repo});
    check(historyDuring.ok&&Array.isArray(historyDuring.data),'packaged History blocked during preparation');
    const prepared=await preparing;
    check(prepared.ok&&prepared.data.ok,'packaged LFS preparation failed: '+String(prepared.data?.code||prepared.code||'UNKNOWN'));
    check(await hashFile(asset)===originalHash,'packaged preparation changed worktree data');
    const historyAfter=await invoke('git:log',{repo});
    check(historyAfter.ok&&historyAfter.data.filter(x=>x.subject==='LFS IPC fixture').length===1,'packaged History contains LFS backup duplicates');
    const pushed=await invoke('git:push',{repo,remote:'origin',branch:'main',remoteBranch:'main',operationId:8103});
    check(pushed.ok&&pushed.data.ok&&pushed.data.verified,'packaged Push result was not confirmed');
    const tracking=await invoke('git:statusAndBranch',{repo});
    check(tracking.ok&&tracking.data.branch.ahead===0,'packaged Push counter remains stale');
    // The smoke disables all machine/global Git configuration. Install the LFS
    // download filters into its disposable global config before cloning, just as
    // a fresh LFS client does. Never borrow the user's installed configuration.
    git(['lfs','install','--skip-repo']);
    // The full clone IPC/content flow was checked above. This independent client
    // checks the uploaded LFS object; avoid re-checking out 1,700 unrelated fixture
    // files inside one synchronous bootstrap deadline on a busy Windows disk.
    git(['clone','--no-checkout','--branch','main',remote,clone]);
    git(['-C',clone,'checkout','main','--','.gitattributes']);
    git(['-C',clone,'checkout','main','--','large.bin']);
    check(await hashFile(path.join(clone,'large.bin'))===originalHash,'packaged LFS content was not available to a fresh clone');
    check(await evaluate('window.__lfsEvents.some(x=>x.phase==="lfsPrepareFile"&&x.unit==="bytes"&&x.percent===100)'), 'packaged LFS preparation has no real byte progress');
    console.log('main smoke: packaged LFS IPC >100 MiB prepare/upload/clone, byte progress and history/counters passed');
  }
  check(!(await invoke('git:statusAndBranch', {})).ok, 'omitted repository gained workspace access');
  check(!(await invoke('git:statusAndBranch', { repo: temporary })).ok, 'unregistered repository gained access');
  const unsafe = await invoke('git:run', { repo, argv: ['-c', 'alias.bad=!echo unsafe', 'bad'] });
  check(unsafe.ok && unsafe.data.ok === false && unsafe.data.code === 'UNSAFE_GIT_COMMAND',
    'console configuration injection was not rejected');
  const traversed = await invoke('git:readWorkingFile', { repo, file: '../outside.txt' });
  check(!traversed.ok || (traversed.data && traversed.data.ok === false && traversed.data.editable === false),
    'editor path traversal was not rejected');
  check(await evaluate('window.api.invoke("not:allowed", {}).then(() => false, () => true)'),
    'preload forwarded a channel outside the capability list');
  check(await evaluate('navigator.permissions.query({name:"geolocation"}).then(result => result.state === "denied")'),
    'session permission check handler did not deny geolocation');
  // After native bulk/LFS work, Chromium's permission IPC can outlive a one-second
  // observation window. Keep the verdict strict and retain its code on failure.
  const locationPermission = await evaluate('new Promise(resolve => navigator.geolocation.getCurrentPosition(() => resolve({granted:true}), error => resolve({granted:false,code:error.code}), {timeout:10000}))');
  check(locationPermission?.granted === false && locationPermission.code === 1,
    'session permission request handler did not deny geolocation: ' + JSON.stringify(locationPermission));
  const preferences = window.webContents.getLastWebPreferences();
  check(preferences.sandbox === true && preferences.contextIsolation === true && preferences.nodeIntegration === false,
    'main window security settings are not active at runtime');
  check(BrowserWindow.getAllWindows().length === 1, 'unexpected popup was created');
  const [agents, claude] = await Promise.all([invoke('agents:status', {}), invoke('claude:status', {})]);
  check(agents.ok && Array.isArray(agents.data) && agents.data.every((entry) => entry.node && entry.node.ok),
    'async agent health did not pass through real IPC');
  check(claude.ok && claude.data.id === 'claude' && claude.data.node.ok && !claude.data.installed,
    'legacy Claude status IPC did not preserve the disconnected fixture state');
  const invalidAgent = await invoke('agents:check', { id: '../../untrusted-program' });
  check(invalidAgent.ok && invalidAgent.data.ok === false && invalidAgent.data.code === 'unknownAgent',
    'integration check must cross the real preload/IPC but reject arbitrary program IDs');
  console.log(`main smoke: ${passed} checks passed; ${process.env.GC_MAIN_SMOKE_PACKAGE ? 'packaged ASAR' : 'source'}; Electron ${process.versions.electron}; real main/preload startup ${firstPaintMs} ms; local status+branches ${localLoadMs} ms`);
  app.quit();
})().catch((error) => {
  console.error(error.stack || error);
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  app.exit(1);
});
