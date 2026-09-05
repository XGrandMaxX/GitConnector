'use strict';

// Used only by the opt-in backend benchmark. Enforce the read-only promise even if
// opening a malformed/legacy coordination registry would normally try to repair it.
const { parentPort, workerData } = require('worker_threads');
const cp = require('child_process');
const fs = require('fs');
const originalSpawnSync = cp.spawnSync;
const readCommands = new Set(['rev-parse', 'rev-list', 'for-each-ref', 'cat-file', 'ls-tree', 'log', 'show']);
cp.spawnSync = (command, args, options = {}) => {
  const argv = args[0] === '-c' && args[1] === 'protocol.ext.allow=never' ? args.slice(2) : args;
  const readConfig = argv[0] === 'config' && (argv.length === 2 ||
    argv[1] === '--get' || argv[1] === '--get-all' || argv[1] === '--get-regexp' || argv[1] === '--list');
  const readRemote = argv[0] === 'remote' && argv[1] === 'get-url';
  const readSymbolic = argv[0] === 'symbolic-ref' && argv.length <= 3;
  if (command !== 'git' || (!readCommands.has(argv[0]) && !readConfig && !readRemote && !readSymbolic)) {
    throw new Error(`Read-only benchmark refused Git ${argv[0]}`);
  }
  return originalSpawnSync(command, args, {
    ...options, env: { ...options.env, GIT_OPTIONAL_LOCKS: '0' },
  });
};
const deny = () => { throw new Error('Read-only benchmark refused a filesystem write'); };
for (const name of ['writeFileSync', 'writeSync', 'appendFileSync', 'mkdirSync', 'rmSync',
  'unlinkSync', 'renameSync', 'copyFileSync', 'truncateSync', 'ftruncateSync']) fs[name] = deny;
const originalOpen = fs.openSync;
fs.openSync = (file, flags, ...rest) => {
  if (flags !== 'r' && flags !== 'rs' && flags !== fs.constants.O_RDONLY) return deny();
  return originalOpen(file, flags, ...rest);
};
const { core } = require(workerData.core);
parentPort.on('message', ({ id, op, repo }) => {
  try {
    if (!['summary', 'lockMap'].includes(op)) throw new Error('Unexpected benchmark operation');
    parentPort.postMessage({ id, data: core[op](repo) });
  } catch (error) { parentPort.postMessage({ id, error: error.message }); }
});
