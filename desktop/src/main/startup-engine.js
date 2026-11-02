'use strict';
const path = require('path');
const { Worker } = require('worker_threads');
function prepare({ WorkerClass = Worker } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new WorkerClass(path.join(__dirname, 'startup-engine-worker.js'));
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      error ? reject(error) : resolve(result);
    };
    worker.once('message', result => finish(result?.error ? new Error('Agent engine preparation failed.') : null, result));
    worker.once('error', () => finish(new Error('Agent engine preparation failed.')));
    worker.once('exit', () => { if (!settled) finish(new Error('Agent engine preparation did not complete.')); });
  });
}
module.exports = { prepare };
