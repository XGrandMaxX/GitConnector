'use strict';

// Called ONLY after the account-reuse confirmation. Never opens a terminal or
// returns helper output to IPC/logs. An SSH repository may have no HTTP credential;
// that is a normal fallback to scoped API authentication, not a connected account.
function createReader(runGit) {
  return async (repo, project) => {
    if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(project) || project.split('/').some(x => x === '..' || x === '.')) throw new Error('GITLAB_REMOTE');
    const result = await runGit(repo, ['-c', 'credential.interactive=false', 'credential', 'fill'], {
      readOnly: true, interactive: true, timeoutMs: 10000, maxBuffer: 65536,
      input: 'url=https://gitlab.com/' + project + '\n\n',
      env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GCM_GUI_PROMPT: 'false',
        GCM_TRACE: '0', GCM_TRACE_SECRETS: '0', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GIT_CURL_VERBOSE: '0' },
    });
    const output = result.stdout; result.stdout = ''; result.stderr = '';
    if (!result.ok) throw new Error('GITLAB_CREDENTIAL');
    let token = '';
    for (const line of String(output || '').split(/\r?\n/)) if (line.startsWith('password=')) {
      if (token) throw new Error('GITLAB_CREDENTIAL');
      token = line.slice(9);
    }
    if (!token || token.length > 2048 || /\s|[^\x21-\x7e]/.test(token)) throw new Error('GITLAB_CREDENTIAL');
    return token;
  };
}
module.exports = { createReader };
