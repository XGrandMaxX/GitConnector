'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
const code = source.slice(source.indexOf('function mergeRefreshRequests('), source.indexOf('let lastRefsSig ='));
const jobs = new Map(), requests = [], state = { repo: 'A' };
const context = vm.createContext({ state, refreshJobs: jobs, refreshBusy: false,
  refreshActiveInner: request => new Promise(resolve => requests.push({ repo: state.repo, request, resolve })) });
vm.runInContext(code, context);
const tick = () => new Promise(resolve => setImmediate(resolve));
let checks = 0;
const check = condition => { assert(condition); checks++; };
(async () => {
  const a = context.refreshActive(); await tick();
  state.repo = 'B'; const b = context.refreshActive(); await tick();
  check(requests.length === 2 && requests[1].repo === 'B');
  requests[1].resolve('new B'); check(await b === 'new B');
  check(jobs.has('A') && !jobs.has('B'));
  state.repo = 'A'; const joined = context.refreshActive({ waitForResult: true });
  state.repo = 'C'; requests[0].resolve('old A'); await a; check(await joined === undefined);
  check(requests.length === 2 && jobs.size === 0);
  const c = context.refreshActive(); const waiter = context.refreshActive({ waitForResult: true, statusOnly: true });
  await tick(); requests[2].resolve('first'); await c; await tick();
  check(requests.length === 4 && requests[3].repo === 'C');
  requests[3].resolve('latest'); check(await waiter === 'latest'); check(jobs.size === 0);
  // The old tab's completion must not start sidebar IPC after the tab was closed.
  let finishRefresh, sidebarCalls=0, viewCalls=0, described=0;
  const inert=()=>{};
  const loading=[];
  const selection={state:{repo:null,repos:[{path:'A'}]},switchSeq:0,overviewFreshness:0,lastRefsSig:null,
    repoSelectionPending:false,repoLoading:null,historyStateRepo:null,commitSeq:0,
    repoModels:new Map(),repositoryAuthentication:{reconcile:inert},window:{api:{setActiveRepo:inert}},
    mayLeaveFileEditor:async()=>true,closeLockedFile:inert,cancelSymbolNavigation:inert,
    aiHints:{reset:inert},resetUsageChips:inert,
    closeHandoff:inert,closeContextMenu:inert,closeUsagePop:inert,stopCoordSync:inert,renderStatus:inert,renderReconnect:inert,setPill:inert,hideOperationBanner:inert,
    clearFilePreview:inert,clearCommitDetail:inert,clearPicked:inert,loadDraft:inert,autoInstallHook:inert,
    renderTabs:inert,showLoading:inert,setStale:inert,renderChanges:inert,
    renderSidebarBranchesFrom:inert,renderTree:inert,renderStashes:inert,renderHidden:inert,
    markRepoLoading:repo=>{selection.repoLoading=repo?.path||null;loading.push(selection.repoLoading);},
    invoke:async()=>{described++;return {};},refreshActive:()=>new Promise(resolve=>{finishRefresh=resolve;}),
    renderSidebarBranches:async()=>{sidebarCalls++;},setView:()=>{viewCalls++;},
    applyIdentity:async()=>false,logEvent:inert,toast:inert,t:value=>value,
    $:()=>({value:'',textContent:'',replaceChildren:inert,classList:{remove:inert,add:inert}})};
  const selected=vm.createContext(selection);
  const start=source.indexOf('async function selectRepo(r)');
  vm.runInContext(source.slice(start,source.indexOf('// ---- Overview',start)),selected);
  const pendingSelection=selected.selectRepo({name:'A',path:'A'});
  await selected.selectRepo({name:'B',path:'B'});await tick();
  check(typeof finishRefresh==='function' && selected.state.repo==='A' && described===1);
  await selected.selectRepo({name:'B',path:'B'});
  check(described===1 && loading.join(',')==='A');
  finishRefresh();await pendingSelection;
  check(sidebarCalls===1&&viewCalls===1&&loading.at(-1)===null);
  const closing=selected.selectRepo({name:'B',path:'B'});await tick();
  selected.switchSeq++;selected.state.repo=null;
  finishRefresh();await closing;
  check(sidebarCalls===1&&viewCalls===2);

  const history = {state:{overview:{refsSig:'unchanged',branch:{branch:'main'}}}};
  vm.runInNewContext(source.slice(source.indexOf('function historySignature('),source.indexOf('/**',source.indexOf('function historySignature('))),history);
  const attached=history.historySignature();
  history.state.overview.branch={branch:'(detached)',head:'one'};
  const detached=history.historySignature();
  history.state.overview.branch.head='two';
  check(detached!==attached && history.historySignature()!==detached);
  console.log('REPOSITORY SWITCH: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
