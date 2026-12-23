'use strict';

const disk = require('./disk-pressure');
const CHANNELS = new Set(['git:stage','git:unstage','git:commit','git:push','git:pull','git:fetch',
  'git:run','git:inspectLargePush','git:prepareLargePush','git:checkout','git:checkoutRemote','git:checkoutCommit','git:returnFromCommit','git:continueOperation','git:abortOperation','git:restoreParked','git:createBranch','git:deleteBranch','git:renameBranch',
  'git:stashPush','git:stashRestore','git:stashDrop','git:apply','git:applyLines','git:resolveConflict',
  'git:discard','git:undoDiscard','git:deleteRemoteBranch','git:addRemote','git:setRemoteUrl',
  'git:recoverIndexLock','git:writeWorkingFile','git:testRemote',
  'lock:init','lock:claim','lock:release','lock:enqueue','lock:dequeue','lock:handoff','lock:handoffSend',
  'lock:receive','lock:undoReceive','lock:sync','lock:forceRelease','lock:forceReleaseOwner','lock:renameOwner',
  'lock:rulesSet','lock:setConfig','lock:setIntegrationBranch','lock:announceRemoteMove','lock:clearRemoteMove',
  'hidden:hide','hidden:unhide','hidden:remove','hidden:ignore','hooks:install','hooks:uninstall','hooks:optOut']);
const STEPS = new Set(['add','reset','restore','commit','fetch','push','pull','checkout','switch','merge',
  'rebase','stash','apply','update-index','read-tree','write-tree','pack-objects','index-pack','check-attr',
  'status','config','rev-parse','cat-file','branch','remote','log','rev-list','diff','diff-tree','lfs','ls-remote','update-ref','clone']);
function stepOf(args) {return Array.isArray(args) ? args.find(arg => STEPS.has(arg)) || 'git' : 'git';}
function createObserver({sampler = disk.createSampler(), now = Date.now, platform = process.platform} = {}) {
  const active = new Set();
  let timer = null;
  const send = (record, data) => {
    if (!active.has(record) || record.sender?.isDestroyed?.()) return;
    try {record.sender?.send?.('git:operationState', {operationId: record.id, ...data});} catch {}
  };
  async function tick() {
    if (!active.size) return;
    await sampler.sample();
    for (const record of active) {
      if (now() - record.started < 20000 || record.warned) continue;
      const pressure = sampler.pressure(disk.driveOf(record.repo, platform));
      if (pressure) {record.warned = true; send(record, {state:'disk-busy', ...pressure});}
    }
  }
  return {
    start(channel, payload, sender) {
      if (!CHANNELS.has(channel) || !Number.isSafeInteger(payload.operationId) || payload.operationId < 1 || !sender) return null;
      if (active.size >= 128 || [...active].filter(r => r.sender === sender).length >= 32 ||
          [...active].some(r => r.sender === sender && r.id === payload.operationId)) throw new Error('Operation tracking limit reached');
      const record = {id:payload.operationId, repo:payload.repo, sender, channel, started:now(), steps:[], running:new Map(), control:null};
      active.add(record);
      // Short operations do not launch a performance-counter helper at all.
      if (!timer && disk.driveOf(record.repo, platform)) {timer = setInterval(tick, disk.POLL_MS); timer.unref?.();}
      return record;
    },
    control(record, control) {if (record) record.control = control;},
    step(record, {command, state, token, phase, percent, unit, current, completed, total, bytes, totalBytes, outputWaitMs}) {
      if (!record || !active.has(record)) return;
      command = STEPS.has(command) ? command : 'git';
      if (state === 'start') {record.running.set(token, {command, at:now()}); send(record, {state:'step', step:command});}
      else if (state === 'exited' && record.running.has(token)) send(record, {state:'output-wait', step:command});
      else if (state === 'progress' && ['compress','send','receive','resolve','count','lfsPrepare','lfsPrepareFile','lfsUpload','lfsImport'].includes(phase) &&
          Number.isInteger(percent) && percent >= 0 && percent <= 100) {
        const detail = {};
        if (unit==='file' || unit==='objects' || unit==='bytes') detail.unit=unit;
        for (const [key,value] of Object.entries({current,completed,total,bytes,totalBytes}))
          if(Number.isSafeInteger(value)&&value>=0)detail[key]=value;
        send(record, {state:'progress', phase, percent, ...detail});
      } else if (state === 'end' && record.running.get(token)?.command === command) {
        record.steps.push({command, durationMs:Math.max(0,now()-record.running.get(token).at),
          ...(Number.isFinite(outputWaitMs) && outputWaitMs >= 1000 ? {outputWaitMs:Math.round(outputWaitMs)} : {})});
        if (record.steps.length > 32) record.steps.shift();
        record.running.delete(token);
      }
    },
    requestStop(sender, payload) {
      const record = [...active].find(r => r.sender === sender && r.id === payload.operationId && r.repo === payload.repo);
      if (!record?.control) return {ok:false, finished:true};
      record.control.requestStop();
      send(record, {state:'stopping'});
      return {ok:true, state:'stopping', mode:'safe-boundary'};
    },
    finish(record) {
      if (!record) return [];
      active.delete(record);
      if (![...active].some(r => disk.driveOf(r.repo, platform))) {clearInterval(timer); timer = null; sampler.clear();}
      return record.steps;
    },
    tick,
    activeCount: () => active.size,
  };
}
module.exports = {createObserver, stepOf, CHANNELS};
