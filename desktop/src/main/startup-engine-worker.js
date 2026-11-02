'use strict';
const { parentPort } = require('worker_threads');
try { parentPort.postMessage(require('./claude-setup').refreshEngine()); }
catch { parentPort.postMessage({ error: 'Agent engine preparation failed.' }); }
