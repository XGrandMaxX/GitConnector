'use strict';

// Preloaded only by the lock-worker timeout regression.  It turns the first git.exe
// into an immediate spawnSync timeout while retaining the exact options production code
// supplied, so the test proves the worker's 5-second ceiling without actually sleeping.
const childProcess = require('child_process');
const realSpawnSync = childProcess.spawnSync;

childProcess.spawnSync = function mockGitTimeout(command, args, options = {}) {
  if (command !== 'git') return realSpawnSync(command, args, options);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
    const error = new Error('mock git was launched without a finite timeout');
    error.code = 'MOCK_GIT_WITHOUT_TIMEOUT';
    return {
      status: null,
      signal: null,
      stdout: options.encoding ? '' : Buffer.alloc(0),
      stderr: options.encoding ? '' : Buffer.alloc(0),
      error,
    };
  }
  const error = new Error('mock git timed out');
  error.code = 'ETIMEDOUT';
  return {
    status: null,
    signal: 'SIGTERM',
    stdout: options.encoding ? '' : Buffer.alloc(0),
    stderr: options.encoding ? '' : Buffer.alloc(0),
    error,
  };
};
