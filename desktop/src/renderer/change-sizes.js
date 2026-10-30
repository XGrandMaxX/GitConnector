'use strict';
(function(root) {
  function create({load, changed = () => {}, now = Date.now, delayMs = 180, ttlMs = 30000}) {
    let desired = null, result = null, expires = 0, timer = null, running = false, disposed = false;
    const schedule = () => {
      if (disposed || running || timer !== null || !desired || desired.paused || now() < expires) return;
      timer = setTimeout(run, delayMs);
    };
    async function run() {
      timer = null;
      if (disposed || running || !desired || desired.paused) return;
      const target = desired;
      running = true;
      try {
        const value = await load(target.repo, target.staged, target.unstaged);
        if (!disposed && desired === target && !target.paused) {
          result = value; expires = now() +
            (Number.isSafeInteger(value?.staged?.bytes) && Number.isSafeInteger(value?.unstaged?.bytes) ? ttlMs : 5000);
          changed();
        }
      } catch {
        if (!disposed && desired === target && !target.paused) {
          result = {staged:{bytes:null},unstaged:{bytes:null}};
          expires = now() + 5000; changed();
        }
      } finally {
        running = false;
        if (desired !== target) schedule();
      }
    }
    return {
      request(repo, staged, unstaged, paused = false) {
        if (disposed || !repo) return null;
        const key = repo + '\0' + staged.join('\0') + '\u0001' + unstaged.join('\0');
        if (desired?.key !== key) {
          desired = {key,repo,staged,unstaged,paused}; result = null; expires = 0;
        } else desired.paused = paused;
        if (!staged.length && !unstaged.length) {
          result = {staged:{bytes:0},unstaged:{bytes:0}}; expires = now() + ttlMs;
        } else if (now() >= expires) schedule();
        return result;
      },
      invalidate(repo) { if (desired?.repo === repo) { expires = 0; desired = {...desired}; } },
      value() { return result; },
      dispose() { disposed = true; if(timer !== null)clearTimeout(timer);timer=null;desired=null;result=null; },
    };
  }
  if(typeof module==='object'&&module.exports)module.exports={create};
  else root.changeSizes={create};
})(typeof window==='object'?window:globalThis);
