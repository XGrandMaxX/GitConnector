'use strict';

// A failed process can have no stderr (a crash, failed spawn, or buffer limit).
// Preserve its actual cause instead of reporting only "model read failed".
function processFailure(error, stderr, reason, timeoutMs) {
  const exitCode = Number.isSafeInteger(error?.code) ? error.code : null;
  const processErrorCode = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : null;
  const signal = /^SIG[A-Z0-9]{1,16}$/.test(error?.signal || '') ? error.signal : null;
  let detail = String(stderr || '').trim();
  if (!detail && (error || reason)) {
    if (reason === 'timeout') detail = `git command timed out after ${timeoutMs} ms`;
    else if (reason === 'abort') detail = 'git command cancelled';
    else if (reason === 'maxBuffer' || processErrorCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') detail = 'Git output exceeded the configured buffer limit.';
    else if (processErrorCode) detail = `Git could not run (${processErrorCode}).`;
    else if (signal) detail = `Git was terminated by ${signal}.`;
    else if (exitCode !== null) {
      const hex = exitCode < -65535 || exitCode >= 0x80000000 ? ` (0x${(exitCode >>> 0).toString(16).toUpperCase()})` : '';
      detail = `Git exited with code ${exitCode}${hex} without diagnostic output.`;
    } else detail = 'Git failed without diagnostic output.';
  }
  // Retry only READS after a temporary launch/resource error or abnormal termination.
  // A normal Git rejection, user cancellation, deadline, or output cap is not retried.
  const retryable = !!error && !reason && (['EAGAIN', 'ENOMEM', 'EBUSY'].includes(processErrorCode) ||
    ['SIGKILL', 'SIGSEGV', 'SIGABRT'].includes(signal) || exitCode < -65535 || exitCode >= 0x80000000);
  return {stderr: detail, exitCode, processErrorCode, signal, retryable};
}

function modelReadError(args, result) {
  const transient = !!(result?.aborted || result?.timedOut || result?.retryable);
  const reason = result?.aborted ? 'cancelled' : result?.timedOut ? 'timed out' : 'failed';
  const detail = String(result?.stderr || 'Git did not provide diagnostic output.').trim();
  const err = new Error(`Git repository model read ${reason}: git ${(args || []).join(' ')} (${detail})`);
  Object.assign(err, {name:'GitModelReadError', code:transient ? 'GIT_MODEL_READ_TRANSIENT' : 'GIT_MODEL_READ_FAILED',
    transient, aborted:!!result?.aborted, timedOut:!!result?.timedOut,
    command:String(args?.[0] || 'Git').slice(0,64), detail});
  return err;
}

function createModelReader({run, wait, writeActive, signal}) {
  return async function modelOut(repo, args, {allowFailure = false, ...opts} = {}) {
    const readOptions = {...opts, readOnly:true};
    let result = await run(repo, args, readOptions);
    if (!result.ok && result.retryable && !writeActive(repo)) {
      const abort = signal(opts.signal);
      if (await wait(120, abort)) result = await run(repo, args, readOptions);
      else result = {ok:false, aborted:true, stderr:'git command cancelled'};
    }
    if (result.ok) return result.stdout;
    // An unborn branch or absent upstream is a normal non-zero probe, not a crash.
    if (allowFailure && !result.aborted && !result.timedOut && !result.retryable &&
        !result.processErrorCode && !result.signal && !result.tooLarge) return null;
    throw modelReadError(args, result);
  };
}
module.exports = {processFailure, modelReadError, createModelReader};
