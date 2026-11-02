'use strict';
const assert = require('assert/strict'), { EventEmitter } = require('events');
const { prepare } = require('../src/main/startup-engine');
let worker, checks = 0;
class FakeWorker extends EventEmitter { constructor() { super(); worker = this; } }
(async () => {
  let done = false; const ready = prepare({ WorkerClass: FakeWorker }).then(value => { done = true; return value; });
  await new Promise(resolve => setImmediate(resolve)); assert(!done); checks++;
  worker.emit('message', { refreshed: true }); assert((await ready).refreshed); checks++;
  worker.emit('exit', 0); assert(done); checks++;
  const failed = prepare({ WorkerClass: FakeWorker }); worker.emit('error', Error('private path'));
  await assert.rejects(failed, error => error.message === 'Agent engine preparation failed.'); checks++;
  const stopped = prepare({ WorkerClass: FakeWorker }); worker.emit('exit', 0);
  await assert.rejects(stopped, /did not complete/); checks++;
  const bad = prepare({ WorkerClass: FakeWorker }); worker.emit('message', { error: 'private path' });
  await assert.rejects(bad, error => !error.message.includes('private')); checks++;
  console.log('STARTUP ENGINE: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
