'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const {EventEmitter} = require('events');
const main = process.env.GC_TEST_MAIN_DIR || path.resolve(__dirname, '../src/main');
const parentSource = fs.readFileSync(path.join(main,'lock-service.js'),'utf8');
const workerSource = fs.readFileSync(path.join(main,'lock-worker.js'),'utf8');
let checks = 0;
const check = (ok,label) => {assert(ok,label); checks++;};
function fixture(lane, outerDeadline = null) {
  let clock = 0;
  const timers = [], workers = [], budgets = [], calls = [];
  class Clock extends Date {static now() {return clock;}}
  class FakeWorker extends EventEmitter {
    constructor() {super(); this.messages = []; this.terminated = false; workers.push(this);}
    unref() {}
    postMessage(message) {this.messages.push(message);}
    terminate() {this.terminated = true; this.emit('exit',0); return Promise.resolve(0);}
  }
  const mod = {exports:{}};
  const dependencies = {
    path, worker_threads:{Worker:FakeWorker}, './repo-access':{note() {}},
    './operation-deadline':{check() {if (outerDeadline !== null && clock >= outerDeadline) throw Object.assign(new Error('Synthetic outer deadline'),{code:'OPERATION_TIMEOUT'});},
      deadlineAt:() => outerDeadline ?? clock + 300000},
    './coordination-read-error':{CODE:'COORDINATION_LOCAL_TIMEOUT',localReadFailure:() => null},
    './engine':{coordinationMode:{isOffline:() => false}},
  };
  vm.runInNewContext(parentSource, {module:mod,exports:mod.exports,__dirname:main,
    require:name => {if (!(name in dependencies)) throw Error('Unexpected controlled dependency'); return dependencies[name];},
    setTimeout:(fn,ms) => {const timer = {fn,ms,at:clock+ms,unref(){}}; timers.push(timer); return timer;},
    clearTimeout:timer => {if (timer) timer.done = true;}, Date:Clock, process:{platform:process.platform}}, {filename:'actual-lock-service.js'});
  const operation = lane === 'net' ? 'pushNow' : lane === 'proof' ? 'verifyRegistry' : 'summary';
  function request() {
    return mod.exports.LockService[operation]('D:/Projects/DemoGame').then(value => ({ok:true,value}),error => ({ok:false,error}));
  }
  function dispatch(message) {
    const port = new EventEmitter();
    port.postMessage = reply => workers[0].emit('message',reply);
    const workerDependencies = {
      './coordination-git-runtime': { initialize() {} },
      worker_threads:{parentPort:port,workerData:{lane}},
      './engine':{coordinationMode:{isOffline:() => false},util:{configureGitExecution() {},withGitDeadline:(ms,fn) => {budgets.push(ms); return fn();}}},
      './coordination-read-error':{localReadFailure:() => null},
      './lock-core':{core:{[operation]:(...args) => {calls.push(args); return {ok:true,proof:'unchanged'};}}},
    };
    vm.runInNewContext(workerSource, {require:name => workerDependencies[name],Date:Clock}, {filename:'actual-lock-worker.js'});
    port.emit('message',message);
  }
  return {request,dispatch,timers,workers,budgets,calls,operation,
    now:value => {clock=value;},dispose:() => mod.exports.dispose()};
}
(async () => {
  for (const lane of ['net','read','proof']) {
    const workLimit = lane === 'net' ? 110000 : lane === 'proof' ? 8000 : 20000;
    const watchdog = lane === 'net' ? 120000 : lane === 'proof' ? 10000 : 30000;
    let f = fixture(lane);
    const first = f.request(), second = f.request(), worker = f.workers[0];
    check(worker.messages.every(message => message.deadlineAt === workLimit), lane + ' requests receive an enqueue-based worker deadline');
    check(f.timers.every(timer => timer.ms === watchdog), lane + ' parent watchdog remains unchanged');
    f.now(workLimit - 5000);
    worker.emit('message',{id:worker.messages[0].id,ok:true,data:{ok:true}});
    f.dispatch(worker.messages[1]);
    const replies = await Promise.all([first,second]);
    check(f.budgets.length === 1 && f.budgets[0] === 5000, lane + ' queue time consumes the original worker budget');
    check(replies.every(reply => reply.ok) && replies[1].value.proof === 'unchanged' && f.calls.length === 1, lane + ' a queued request with time remaining preserves the successful result');
    check(!worker.terminated && f.timers.every(timer => timer.done), lane + ' successful queued requests do not kill their worker or retain timers');
    f.dispose();

    f = fixture(lane);
    const active = f.request(), expired = f.request(), queuedWorker = f.workers[0];
    f.now(workLimit - 1);
    queuedWorker.emit('message',{id:queuedWorker.messages[0].id,ok:true,data:{ok:true}});
    f.now(workLimit + 1); f.dispatch(queuedWorker.messages[1]);
    const expiredReplies = await Promise.all([active,expired]);
    check(expiredReplies[0].ok && !expiredReplies[1].ok && /deadline expired before dispatch/.test(expiredReplies[1].error.message), lane + ' an expired queued request reports failure before dispatch');
    check(f.calls.length === 0 && f.budgets.length === 0, lane + ' an expired queued request starts no engine or Git work');
    check(!queuedWorker.terminated && f.timers.every(timer => timer.done), lane + ' expiry is reported inside the existing watchdog margin');
    f.dispose();

    f = fixture(lane,3000);
    const outer = f.request(), outerWorker = f.workers[0];
    check(outerWorker.messages[0].deadlineAt === 3000 && f.timers[0].ms === watchdog, lane + ' a shorter IPC deadline remains authoritative');
    f.now(2000); f.dispatch(outerWorker.messages[0]);
    check((await outer).ok && f.budgets[0] === 1000, lane + ' dispatch uses only the remaining outer deadline');
    f.dispose();

    f = fixture(lane,1000); f.now(1001);
    check(!(await f.request()).ok && f.workers.length === 0, lane + ' an already expired IPC request never creates or queues a worker');
    f.dispose();
  }
  console.log('ALL PASS: coordination worker deadlines ' + checks + ' checks; 8s independent proof budget, original read/net limits');
})().catch(error => {console.error(error.message); process.exitCode = 1;});
