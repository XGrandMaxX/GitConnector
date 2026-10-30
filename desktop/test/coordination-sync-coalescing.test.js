'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), vm = require('vm');
const { EventEmitter } = require('events');
const main = process.env.GC_TEST_MAIN_DIR || path.resolve(__dirname, '../src/main');
const source = fs.readFileSync(path.join(main, 'lock-service.js'), 'utf8');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
function fixture() {
  const workers = [], messages = [], mod = { exports: {} }; let clock = 0, deadline = 300000, offline = false;
  class Worker extends EventEmitter {
    constructor() { super(); workers.push(this); }
    unref() {} terminate() { this.emit('exit', 0); }
    postMessage(message) { messages.push({ worker: this, message, done: false }); }
  }
  class Clock extends Date { static now() { return clock; } }
  const deps = { path, worker_threads: { Worker }, './repo-access': { note() {} },
    './operation-deadline': { check() { if (clock >= deadline) throw new Error('Synthetic deadline'); }, deadlineAt: () => deadline },
    './coordination-read-error': { CODE: 'COORDINATION_LOCAL_TIMEOUT', localReadFailure: () => null },
    './engine': { coordinationMode: { isOffline: () => offline } },
    './coordination-offline': { result: () => ({ offline: true }) } };
  vm.runInNewContext(source, { module: mod, exports: mod.exports, __dirname: main, require: name => {
    assert(name in deps, 'controlled dependency'); return deps[name]; }, Date: Clock, process: { platform: process.platform },
  setTimeout: () => ({ unref() {} }), clearTimeout() {} });
  const service = mod.exports.LockService;
  async function flush(fail = false) {
    for (let i = 0; i < 12; i++) {
      for (const item of messages.filter(item => !item.done)) {
        item.done = true;
        item.worker.emit('message', { id: item.message.id, ok: !fail, data: { synchronized: true, proof: 'server-verified' }, error: 'Synthetic failure' });
      }
      await Promise.resolve();
    }
  }
  return { service, flush, messages, dispose: mod.exports.dispose,
    deadline: value => { deadline = value; }, clock: value => { clock = value; }, offline: value => { offline = value; },
    syncs: () => messages.filter(item => item.message.op === 'sync') };
}
const repo = 'D:/Projects/DemoGame';
(async () => {
  let f = fixture();
  const a = f.service.sync(repo, 15000), b = f.service.sync(repo, 8000);
  await Promise.resolve();
  check(f.syncs().length === 1, 'button and poll share one pending Sync');
  check(f.syncs()[0].message.deadlineAt === 110000, 'sharing preserves the original worker budget');
  await f.flush(); const replies = await Promise.all([a, b]);
  check(replies.every(r => r.synchronized && r.proof === 'server-verified'), 'both callers receive the actual server result');
  const c = f.service.sync(repo, 8000); await Promise.resolve();
  check(f.syncs().length === 2, 'a completed Sync does not become a freshness cache');
  await f.flush(); await c; f.dispose();

  f = fixture(); const before = f.service.sync(repo, 15000), read = f.service.summary(repo), after = f.service.sync(repo, 8000);
  await Promise.resolve();
  check(f.syncs().length === 1, 'ordinary local reads do not enqueue a duplicate Sync');
  await f.flush(); await Promise.all([before, read, after]); f.dispose();

  for (const operation of ['release', 'setConfig', 'autoClaimChanges']) {
    f = fixture(); const first = f.service.sync(repo, 15000);
    const mutation = f.service[operation](repo, [], {}), second = f.service.sync(repo, 8000);
    await Promise.resolve();
    check(f.syncs().length === 2, 'a later ' + operation + ' requires a fresh publication pass');
    await f.flush(); await Promise.all([first, mutation, second]); f.dispose();
  }
  f = fixture(); const x = f.service.sync(repo, 15000), y = f.service.sync('D:/Projects/OtherGame', 15000);
  await Promise.resolve();
  check(f.syncs().length === 2, 'different repositories never share freshness');
  await f.flush(); await Promise.all([x, y]); f.dispose();

  f = fixture(); const long = f.service.sync(repo, 15000); f.deadline(3000);
  const short = f.service.sync(repo, 8000);
  await Promise.resolve();
  check(f.syncs().length === 2 && f.syncs()[1].message.deadlineAt === 3000, 'a shorter caller deadline remains independent');
  await f.flush(); await Promise.all([long, short]); f.dispose();

  f = fixture(); const failures = [f.service.sync(repo, 15000), f.service.sync(repo, 8000)].map(p => p.catch(() => null));
  await f.flush(true); await Promise.all(failures);
  const retry = f.service.sync(repo, 8000); await Promise.resolve();
  check(f.syncs().length === 2, 'failed shared work is evicted and can recover');
  await f.flush(); check((await retry).synchronized, 'a later healthy pass succeeds'); f.dispose();

  f = fixture(); const running = f.service.sync(repo, 15000); f.offline(true);
  check((await f.service.sync(repo, 8000)).offline, 'offline mode never joins an online operation');
  await f.flush(); await running; f.dispose();

  f = fixture(); const active = f.service.sync(repo, 15000); await Promise.resolve();
  const fresh = f.service.sync(repo, 8000); await Promise.resolve();
  check(f.syncs().length === 2, 'Sync after dispatch must include any new external-hook claims and remote updates');
  await f.flush(); await Promise.all([active, fresh]); f.dispose();
  console.log('ALL PASS: coordination Sync coalescing ' + checks + ' checks');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
