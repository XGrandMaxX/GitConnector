'use strict';

const CODE = 'COORDINATION_LOCAL_TIMEOUT';

// Pass a small, safe classification across worker/IPC boundaries, not Git's raw argv,
// object id, stderr, filesystem path or credentials. A network timeout is NOT a local
// read timeout: only the read worker may translate the low-level Git timeout codes.
function localReadFailure(error, fromReadWorker = false) {
  const code = error?.code || error?.errorCode;
  if (code !== CODE && !(fromReadWorker && ['GIT_PROCESS_TIMEOUT', 'GIT_DEADLINE_EXPIRED'].includes(code))) return null;
  const failure = { error: 'Local coordination read timed out.', errorCode: CODE, transient: true, timedOut: true };
  if (typeof error.command === 'string' && /^[a-z][a-z-]{0,31}$/.test(error.command)) failure.command = error.command;
  if (Number.isSafeInteger(error.timeoutMs) && error.timeoutMs > 0 && error.timeoutMs <= 120000) failure.timeoutMs = error.timeoutMs;
  return failure;
}

module.exports = { CODE, localReadFailure };
