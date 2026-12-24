'use strict';
const assert = require('assert');
const { createAuthentication, createRecoveryNotices, gitLabUrl, needsSignIn } = require(process.env.GC_TEST_GIT_AUTH_MODULE || '../src/main/git-auth');
const prompt = require('../src/renderer/auth-prompt');
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
let checks = 0;
const check = (value, message) => { assert(value, message); checks++; };
const url = 'https://gitlab.com/Demo/Repository.git';
const secret = 'fixture-password-value';
function fixture(options = {}) {
  const calls = []; let offline = false, remoteUrl = url, verified = 0;
  const runGit = async (repo, args, opts) => {
    calls.push({ repo, args, opts });
    if (args[0] === 'remote') return { ok: true, stdout: remoteUrl };
    if (args[0] === 'config') return { ok: !options.noHelper, stdout: options.noHelper ? '' : 'manager' };
    if (args.includes('fill')) {
      if (options.fill) return options.fill({ calls, opts, setOffline: v => offline = v, setRemote: v => remoteUrl = v });
      return { ok: true, stdout: 'protocol=https\nhost=other.invalid\nusername=demo\npassword=' + secret + '\n' };
    }
    return { ok: true, stdout: '' };
  };
  const manager = createAuthentication({ runGit, config: async () => ({ remote: 'origin' }),
    sync: async () => { calls.push({ sync: true }); return options.sync ? options.sync({ setRemote: v => remoteUrl = v }) : { synchronized: true }; },
    isOffline: () => offline, onVerified: () => verified++ });
  return { manager, calls, setOffline: v => offline = v, setRemote: v => remoteUrl = v, verified: () => verified };
}
async function backend() {
  for (const text of ['Authentication failed', 'fatal: could not read Username', 'HTTP Basic: Access denied', 'HTTP status 401', 'Cannot prompt because terminal prompts have been disabled']) check(needsSignIn(text), 'explicit credential failure detected');
  for (const text of ['offline / push rejected', '403 Forbidden', 'protected branch pre-receive hook declined', 'Connection timed out', 'Could not resolve host', 'repository not found', 'git ls-tree timed out']) check(!needsSignIn(text), 'unrelated failure must not demand login');
  check(!!gitLabUrl(url), 'canonical GitLab accepted');
  for (const value of ['https://gitlab.com.evil.invalid/Demo/Repo', 'http://gitlab.com/Demo/Repo', 'ssh://git@gitlab.com/Demo/Repo', 'https://gitlab.com:8443/Demo/Repo', url + '?token=fixture', 'file:///tmp/repo', 'https://other.invalid/Demo/Repo']) check(!gitLabUrl(value), 'untrusted targets refused');
  const userInfo = new URL(url); userInfo.username = 'demo'; userInfo.password = 'fixture';
  check(!gitLabUrl(userInfo.href), 'credential-bearing URLs are refused, even with fictional fixture data');
  let f = fixture(); check((await f.manager.describe('repo')).supported, 'target description contains no URL');
  const result = await f.manager.start('repo');
  check(result.ok && result.synchronized && f.verified() === 1, 'success needs real coordination verification');
  check(!JSON.stringify(result).includes(secret) && Object.keys(result).length === 2, 'only whitelisted result fields cross IPC');
  const fill = f.calls.find(c => c.args?.includes('fill'));
  check(fill.opts.env.GCM_INTERACTIVE === 'true' && fill.opts.env.GIT_TERMINAL_PROMPT === '0' && fill.opts.env.GCM_GITLAB_AUTHMODES === 'browser', 'only explicit action enables browser helper, never a terminal prompt');
  check(fill.opts.env.GCM_TRACE_SECRETS === '0' && fill.opts.maxBuffer <= 65536 && fill.opts.timeoutMs === 180000, 'bounded secret-free diagnostics');
  const approval = f.calls.find(c => c.args?.includes('approve'));
  check(approval.opts.input.includes('host=gitlab.com\n') && !approval.opts.input.includes('other.invalid'), 'helper cannot retarget credential approval');
  check(!fill.args.join(' ').includes(secret) && !approval.args.join(' ').includes(secret), 'credentials never enter argv');
  f = fixture({ noHelper: true }); check((await f.manager.start('repo')).errorCode === 'AUTH_HELPER_UNAVAILABLE' && !f.calls.some(c => c.args?.includes('fill')), 'missing helper is honest, no fake browser flow');
  f = fixture({ fill: () => ({ ok: false, stderr: 'credential-manager is not a git command' }) }); check((await f.manager.start('repo')).errorCode === 'AUTH_HELPER_UNAVAILABLE', 'configured but missing helper has an actionable result');
  f = fixture(); f.setOffline(true); check((await f.manager.start('repo')).errorCode === 'AUTH_OFFLINE' && !f.calls.length, 'offline never starts Git or browser');
  f = fixture({ sync: () => ({ synchronized: false }) }); check((await f.manager.start('repo')).errorCode === 'AUTH_SYNC_UNVERIFIED' && !f.verified(), 'credential lookup alone cannot imply working sync');
  f = fixture({ sync: () => ({ synchronized: false, access: { detail: 'Authentication failed' } }) }); check((await f.manager.start('repo')).errorCode === 'AUTH_NOT_COMPLETED', 'sync still missing credentials remains failed');
  f = fixture({ fill: () => ({ ok: false, timedOut: true, stderr: secret }) }); check((await f.manager.start('repo')).errorCode === 'AUTH_TIMEOUT', 'timeout has safe typed response');
  f = fixture({ fill: ({ setOffline }) => { setOffline(true); return { ok: true, stdout: 'username=demo\npassword=' + secret }; } }); check((await f.manager.start('repo')).errorCode === 'AUTH_OFFLINE' && !f.calls.some(c => c.sync || c.args?.includes('approve')), 'offline during sign-in prevents late approval and sync');
  f = fixture({ fill: ({ setRemote }) => { setRemote('https://gitlab.com/Demo/Other.git'); return { ok: true, stdout: 'username=demo\npassword=' + secret }; } }); check((await f.manager.start('repo')).errorCode === 'AUTH_CHANGED' && !f.calls.some(c => c.sync || c.args?.includes('approve')), 'changed remote cannot reuse previous approval');
  f = fixture({ sync: ({ setRemote }) => { setRemote('https://gitlab.com/Demo/Other.git'); return { synchronized: true }; } }); check((await f.manager.start('repo')).errorCode === 'AUTH_CHANGED' && !f.verified(), 'late remote change cannot report success');
  for (const stdout of ['username=demo', 'username=demo\npassword=a\npassword=b', 'username=de\0mo\npassword=fixture']) {
    f = fixture({ fill: () => ({ ok: true, stdout }) }); check((await f.manager.start('repo')).ok === false && !f.calls.some(c => c.sync), 'malformed credential output fails closed');
  }
  let release;
  f = fixture({ fill: () => new Promise(resolve => release = resolve) });
  const first = f.manager.start('repo'), second = f.manager.start('repo');
  check(first === second && (await f.manager.start('other')).errorCode === 'AUTH_BUSY', 'one browser flow, concurrent requests deduplicate');
  while (!release) await new Promise(resolve => setImmediate(resolve));
  f.manager.cancel('repo'); release({ ok: true, stdout: 'username=demo\npassword=' + secret });
  check((await first).errorCode === 'AUTH_CANCELLED' && !f.calls.some(c => c.sync || c.args?.includes('approve')), 'cancel stops late follow-up work');
  f = fixture(); check((await f.manager.recover('repo')).ok && f.verified() === 1, 'quiet recovery requires successful live coordination');
  const quiet = f.calls.find(c => c.args?.includes('fill'));
  check(quiet.opts.timeoutMs === 30000 && quiet.opts.env.GCM_INTERACTIVE === 'never' && quiet.opts.env.GCM_GUI_PROMPT === 'false' &&
    quiet.args.includes('credential.interactive=false'), 'refresh has its own bounded budget and cannot display a login dialog');
  f = fixture({ fill: () => ({ ok: false, stderr: 'Cannot prompt because terminal prompts have been disabled' }) });
  check(!(await f.manager.recover('repo')).ok && !(await f.manager.recover('repo')).ok && f.calls.filter(c => c.args?.includes('fill')).length === 1,
    'repeated failed polls share a bounded recovery cooldown');
  f = fixture({ fill: () => ({ ok: false, timedOut: true }) });
  check((await f.manager.recover('repo')).errorCode === 'AUTH_TIMEOUT', 'slow silent renewal does not become a completed login');
  f = fixture({ fill: () => ({ ok: false, stderr: 'OAuth token refresh failed: Connection reset. Cannot prompt because terminal prompts have been disabled.' }) });
  check((await f.manager.recover('repo')).errorCode === 'AUTH_TIMEOUT', 'temporary GCM refresh failure is not an expired-login verdict');
  f = fixture({ fill: () => ({ ok: true, stdout: 'username=demo\npassword=' + secret + '\noauth_refresh_token=synthetic-refresh\npassword_expiry_utc=2000000000\nhost=evil.invalid\n' }) });
  check((await f.manager.start('repo')).ok, 'OAuth metadata can be saved');
  const metadata = f.calls.find(c => c.args?.includes('approve')).opts.input;
  check(metadata.includes('oauth_refresh_token=synthetic-refresh\n') && metadata.includes('password_expiry_utc=2000000000\n') &&
    !metadata.includes('evil.invalid'), 'approval preserves refresh/expiry but never helper-supplied destination');
  let show = 0, retries = 0, restores = 0, finish;
  const authFailure = { access: { detail: 'Authentication failed' } };
  const notice = createRecoveryNotices({ isOffline: () => false, show: () => show++, retry: () => retries++,
    recover: () => { restores++; return new Promise(resolve => { finish = resolve; }); } });
  const job = notice('repo', authFailure); notice('repo', authFailure); await Promise.resolve();
  check(restores === 1 && show === 0 && notice.pending(), 'a burst of auth errors waits for one recovery before showing any modal');
  check(notice.pending('repo') && !notice.pending('other-repo'),
    'renewing one project does not pause polling and automatic claims in a different project');
  finish({ ok: true }); await job; check(show === 0 && retries === 0 && !notice.pending(), 'successful silent renewal suppresses the browser-login notice and releases the poll gate');
  check(!notice.pending('repo'), 'verified recovery releases its project-specific poll gate');
  for (const code of ['AUTH_BUSY', 'AUTH_TIMEOUT', 'AUTH_SYNC_UNVERIFIED', 'AUTH_CANCELLED', 'AUTH_CHANGED']) {
    const gate = createRecoveryNotices({ isOffline: () => false, recover: async () => ({ ok: false, errorCode: code }),
      show: () => show++, retry: () => retries++ });
    await gate('repo', authFailure);
  }
  check(show === 0 && retries === 5, 'busy/offline-transition/network-verification failures retry without demanding browser login');
  const failed = createRecoveryNotices({ isOffline: () => false, recover: async () => ({ ok: false, errorCode: 'AUTH_NOT_COMPLETED' }),
    show: () => show++, retry: () => retries++ });
  await failed('repo', authFailure); check(show === 1, 'unrecoverable saved credentials still produce an honest sign-in notice');
  failed('repo', { pushed: { detail: '403 Forbidden' } }); check(show === 2, 'permissions refusal keeps its own notice and is never treated as credential renewal');
  const announcements = []; let completeOld;
  const racing = createRecoveryNotices({ isOffline: () => false, recover: () => new Promise(resolve => {completeOld=resolve;}),
    show: (repo,result) => announcements.push(result), retry: () => announcements.push('retry') });
  const old = racing('repo',authFailure); await Promise.resolve();
  const recovered = {synchronized:true,pushed:{ok:true}};
  racing('repo',recovered);
  check(!racing.pending('repo') && announcements[0] === recovered, 'verified Sync releases the old authentication warning gate immediately');
  completeOld({ok:false,errorCode:'AUTH_NOT_COMPLETED'}); await old;
  check(announcements.length === 1, 'late failed credential renewal cannot resurrect a sign-in warning after verified recovery');
}
function dom() {
  const elements = new Map(); let active = null; const listeners = new Set();
  for (const id of ['auth-modal', 'auth-go', 'auth-cancel', 'auth-status', 'auth-title', 'auth-required', 'auth-description', 'auth-repo', 'auth-close']) {
    const classes = new Set(id === 'auth-modal' ? ['hidden'] : []);
    const element = { disabled: false, isConnected: true, textContent: '', classList: { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x) }, setAttribute() {}, focus() { active = element; } };
    elements.set(id, element);
  }
  return { el: id => elements.get(id), document: { getElementById: id => elements.get(id), get activeElement() { return active; }, addEventListener: (name, f) => listeners.add(f), removeEventListener: (name, f) => listeners.delete(f) }, listeners };
}
async function renderer() {
  const d = dom(); let context = { repo: 'repo', offline: false, name: '<Demo>' }, verified = 0, release;
  const calls = [];
  const ui = prompt.create({ document: d.document, context: () => context, t: x => x, verified: () => verified++, request: async (channel, payload) => {
    calls.push({ channel, payload });
    if (channel === 'git:authenticationTarget') return { supported: true };
    if (channel === 'git:authenticate') return new Promise(resolve => release = resolve);
    return { ok: true };
  } });
  check(!await ui.notice({ repo: 'other', authRequired: true }) && !calls.length, 'other project cannot open a sign-in dialog');
  check(!await ui.notice({ repo: 'repo', syncUnverified: true }), 'generic sync failure cannot demand sign-in');
  check(await ui.notice({ repo: 'repo', authRequired: true }) && !d.el('auth-modal').classList.contains('hidden'), 'explicit GitLab credential failure opens one dialog');
  check(d.el('auth-repo').textContent === '<Demo>' && d.document.activeElement === d.el('auth-cancel'), 'safe text and non-destructive default focus');
  check(!await ui.notice({ repo: 'repo', authRequired: true }), 'repeated polls do not reopen dialog');
  const pending = d.el('auth-go').onclick();
  check(d.el('auth-go').disabled, 'sign-in cannot be double-clicked');
  ui.close(); release({ ok: true, synchronized: true }); await pending;
  check(!verified && d.el('auth-modal').classList.contains('hidden') && calls.some(c => c.channel === 'git:cancelAuthentication'), 'dismissed request cancels and cannot report late success');
  await ui.open('repo'); context.offline = true; ui.reconcile();
  check(d.el('auth-modal').classList.contains('hidden'), 'offline closes sign-in');
  context.offline = false; await ui.open('repo'); context.repo = 'other'; ui.reconcile();
  check(d.el('auth-modal').classList.contains('hidden'), 'project switch closes and cancels old sign-in');
  ui.dispose(); check(!d.listeners.size, 'dialog listeners are removed on teardown');
}
async function credentialProtocol() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'git-auth-protocol-'));
  const env = { ...require('../../tools/repository-privacy.cjs').cleanEnv(), HOME: temporary, USERPROFILE: temporary,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temporary, 'unused-global-config'), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const git = args => cp.execFileSync('git', args, { cwd: temporary, env, encoding: 'utf8', timeout: 10000, stdio: ['ignore','pipe','pipe'] });
  try {
    git(['init','--quiet']); git(['remote','add','origin',url]);
    const helper = path.join(temporary, 'fixture-helper.cjs');
    fs.writeFileSync(helper, `const fs=require('fs'),path=require('path');const stored=path.join(__dirname,'approval.json');let input='';
process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{
 const command=process.argv.at(-1);
 if(command==='get'&&fs.existsSync(path.join(__dirname,'wait.flag'))){fs.writeFileSync(path.join(__dirname,'waiting.json'),JSON.stringify({pid:process.pid}));setTimeout(()=>{},15000);return;}
 if(command==='get'&&(process.env.GCM_INTERACTIVE==='true'||fs.existsSync(stored))){const emit=()=>process.stdout.write('username=demo\\npassword=fixture-password-value\\noauth_refresh_token=synthetic-refresh\\npassword_expiry_utc=2000000000\\n');if(fs.existsSync(path.join(__dirname,'renew.flag')))setTimeout(emit,4500);else emit();}
 if(command==='store'){const lines=input.split('\\n');fs.writeFileSync(stored,JSON.stringify({canonicalHost:lines.includes('host=gitlab.com'),hasCredential:lines.includes('password=fixture-password-value'),noPublisher:!process.env.GITLAB_DIST_TOKEN,terminalOff:process.env.GIT_TERMINAL_PROMPT==='0'}));}
});`);
    git(['config','credential.helper','!node "'+helper.replace(/\\/g,'/')+'"']);
    const gitService = require('../src/main/git-service');
    const runner = (repo, args, options) => gitService.runGit(repo, args, { ...options, env: { ...env, ...options?.env } });
    let headlessVerified = false;
    const manager = createAuthentication({ runGit: runner, config: async () => ({ remote: 'origin' }), isOffline: () => false,
      sync: async () => {
        // The synthetic refresh deliberately waits 4.5s. Include native Windows
        // process startup instead of racing a 5s fixture cap against that delay.
        const r = await runner(temporary, ['credential','fill'], { readOnly: true, interactive: false, timeoutMs: 10000, maxBuffer: 8192, input: 'url='+url+'\n\n' });
        headlessVerified = r.ok && r.stdout.includes('password='+secret);
        return { synchronized: headlessVerified };
      } });
    const result = await manager.start(temporary);
    check(result.ok === true && headlessVerified, 'real Git credential fill/approve works in the subsequent headless context');
    const stored = JSON.parse(fs.readFileSync(path.join(temporary, 'approval.json'), 'utf8'));
    check(stored.canonicalHost && stored.hasCredential && stored.noPublisher && stored.terminalOff, 'real helper uses canonical host, stdin and clean environment');
    fs.writeFileSync(path.join(temporary, 'renew.flag'), 'fixture');
    const renewed = await manager.recover(temporary);
    check(renewed.ok === true && headlessVerified, 'real helper renews quietly beyond the old 4s network cutoff and verifies headless access');
    fs.unlinkSync(path.join(temporary, 'renew.flag'));
    fs.writeFileSync(path.join(temporary, 'wait.flag'), 'fixture');
    const waiting = manager.start(temporary), waitingFile = path.join(temporary, 'waiting.json'), deadline = Date.now() + 5000;
    while (!fs.existsSync(waitingFile) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    manager.cancel(temporary);
    check((await waiting).errorCode === 'AUTH_CANCELLED', 'real Git browser-helper wait is cancellable');
    check(fs.existsSync(waitingFile), 'real helper started before cancellation');
    const helperPid = JSON.parse(fs.readFileSync(waitingFile, 'utf8')).pid;
    let alive = true; try { process.kill(helperPid, 0); } catch { alive = false; }
    check(!alive, 'cancellation reaps the real credential helper, not just the Git parent');
  } finally {
    if (path.dirname(temporary) !== path.resolve(os.tmpdir()) || fs.lstatSync(temporary).isSymbolicLink()) throw new Error('Unsafe fixture cleanup');
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}
(async () => { await backend(); await renderer(); await credentialProtocol(); console.log('ALL PASS: GitLab authentication ' + checks + ' checks'); })().catch(error => { console.error('GitLab authentication test failed; credential details withheld: ' + (error?.code === 'ERR_ASSERTION' ? error.message : error?.name)); process.exitCode = 1; });
