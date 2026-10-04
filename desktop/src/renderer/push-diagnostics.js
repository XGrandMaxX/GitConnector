'use strict';
(function(root) {
  function redact(value) {
    return String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
      .replace(/\b(?:glpat-|glrt-|github_pat_|gh[pousr]_)[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/([?&](?:access_token|private_token|token|password|auth)=)[^\s&#]+/gi, '$1[redacted]')
      .replace(/(Authorization\s*:\s*(?:Basic|Bearer)\s+)\S+/gi, '$1[redacted]');
  }
  function detail(result) {
    const text = redact([result?.stdout, result?.stderr, result?.error].filter(Boolean).join('\n'));
    // Keep server explanations even when thousands of progress lines precede them.
    if (text.length <= 24000) return text;
    const server = text.split(/[\r\n]+/).filter(x => /^(?:remote:|error:|fatal:)|(?:rejected|exceeds|denied|quota)/i.test(x)).join('\n');
    return (server.slice(0, 12000) + '\n[…]\n' + text.slice(-11000)).slice(0, 24000);
  }
  function category(text) {
    const s = String(text || '');
    if (/exceeds?.*(?:limit|size)|(?:large|oversized) (?:file|blob)|file.*larger than|100[ .]?(?:MiB|MB)|file size limit/i.test(s)) return 'large';
    if (/lfs.*(?:quota|limit|storage)|(?:quota|storage).*lfs/i.test(s)) return 'lfsQuota';
    if (/non-fast-forward|fetch first|behind its remote/i.test(s)) return 'behind';
    if (/could not read Username|Authentication failed|terminal prompts disabled|401 Unauthorized|access denied|permission denied \(publickey\)/i.test(s)) return 'auth';
    if (/protected branch|not allowed to (?:push|force push).*protected|branch.*is protected/i.test(s)) return 'protected';
    if (/pre-receive hook declined|remote rejected/i.test(s)) return 'rejected';
    return 'failed';
  }
  const api = {redact, detail, category};
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.pushDiagnostics = api;
})(typeof window === 'undefined' ? globalThis : window);
