'use strict';

const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const { EventEmitter } = require('events');
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const mainDirectory = process.env.GC_TEST_COORDINATION_MAIN_DIR || path.resolve(__dirname, '../src/main');
const auth = require(path.join(engine, 'scoped-git-auth'));
const cp = require('child_process');
const root = path.resolve(os.tmpdir(), 'scoped-auth-fixture');
const url = 'https://gitlab.com/Demo/Repository.git';
const token = 'synthetic-app-oauth-value';
let checks = 0;
function check(value, label) { assert(value, label); checks++; }
const record = { root, remote: 'origin', url, token };
const resolve = () => ({ fetch: url, push: url });
const entries = env => Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, n) =>
  [env['GIT_CONFIG_KEY_' + n], env['GIT_CONFIG_VALUE_' + n]]);
const get = (env, key) => entries(env).filter(x => x[0] === key).map(x => x[1]);

function scopeChecks() {
  const outside = { cwd: root, env: { GIT_TRACE_CURL: '1', GIT_CURL_VERBOSE: '0', GCM_TRACE_SECRETS: '1', GIT_CONFIG_PARAMETERS: 'untrusted',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!untrusted', GIT_SSL_NO_VERIFY: '1' } };
  let hooks;
  auth.withAuthentication(record, () => {
    for (const args of [['fetch', '--quiet', '--keep', 'origin', '+main:refs/remotes/origin/main'],
      ['push', '--quiet', '--force-with-lease=refs/heads/claude-connector:abc', 'origin', 'refs/private:refs/heads/claude-connector'],
      ['ls-remote', '--refs', '--', 'origin', 'refs/heads/claude-connector']]) {
      const prepared = auth.prepare(args, outside, resolve), env = prepared.options.env;
      check(prepared.args.includes(url) && !prepared.args.includes('origin') && !JSON.stringify(prepared.args).includes(token),
        'credential never enters argv and a direct HTTPS target replaces remote-controlled transport');
      check(get(env, 'credential.helper').join() === '' && get(env, 'http.followRedirects')[0] === 'false' &&
        get(env, 'http.' + url + '.followRedirects')[0] === 'false' && env.GIT_ALLOW_PROTOCOL === 'https',
        'untrusted helpers, protocol rewrites and HTTP redirects cannot receive the credential');
      check(get(env, 'maintenance.auto')[0] === 'false' && get(env, 'gc.auto')[0] === '0',
        'an authenticated fetch or push never starts Git\'s own background repack');
      check(get(env, 'http.' + url + '.extraHeader')[1] === 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64') &&
        !get(env, 'http.extraHeader').some(x => x.includes(token)), 'header is scoped to exactly the verified project');
      check(!env.GIT_CONFIG_PARAMETERS && env.GIT_TRACE_CURL === '0' && env.GCM_TRACE_SECRETS === '0' && !env.GIT_SSL_NO_VERIFY &&
        get(env, 'http.' + url + '.sslVerify')[0] === 'true', 'inherited trace, injected config and insecure TLS settings are overridden');
      check(!Object.keys(env).some(key => /^GIT_CURL_VERBOSE$/i.test(key)), 'presence-based curl tracing is removed even when its value is zero');
      hooks = get(env, 'core.hooksPath')[0];
      check(fs.statSync(hooks).isDirectory() && fs.readdirSync(hooks).length === 0, 'only a controlled empty directory is used for network hooks');
    }
    // A remote saved without `.git` gets a 301 from GitLab, and redirects stay off here:
    // every Sync failed with "returned error: 301" until the canonical form was used.
    const bare = url.replace(/\.git$/, '');
    const short = auth.prepare(['fetch', 'origin'], outside, () => ({ fetch: bare, push: bare }));
    check(short.args.includes(url) && get(short.options.env, 'http.' + url + '.extraHeader')[1].startsWith('Authorization:'),
      'a remote without .git is fetched at its canonical .git address, with the header scoped to it');
    const local = auth.prepare(['hash-object', '--stdin'], outside, () => { throw Error('not reached'); });
    check(local.options === outside, 'local commands receive no app credential or network configuration');
    for (const resolver of [() => ({ fetch: 'https://evil.invalid/Demo/Repository.git', push: url }),
      () => ({ fetch: url, push: 'https://gitlab.com/Other/Repository.git' }), () => null]) {
      assert.throws(() => auth.prepare(['fetch', 'origin'], outside, resolver), /GIT_AUTH_CHANGED/); checks++;
    }
    assert.throws(() => auth.prepare(['push', 'other'], outside, resolve), /GIT_AUTH_CHANGED/); checks++;
    assert.throws(() => auth.prepare(['push', '--receive-pack=untrusted', 'origin'], outside, resolve), /GIT_AUTH_CHANGED/); checks++;
    assert.throws(() => auth.prepare(['fetch', 'origin'], { ...outside, cwd: path.dirname(root) }, resolve), /GIT_AUTH_CHANGED/); checks++;
    check(auth.redact({ text: token, nested: ['Basic ' + Buffer.from('oauth2:' + token).toString('base64')] }).text === '[credential]',
      'output redaction covers raw credentials and encoded authorization');
    const binary = Buffer.from([255, 0, 239, 128]);
    check(auth.redact(binary).equals(binary), 'redaction preserves unrelated binary preview bytes');
  });
  check(!fs.existsSync(hooks), 'finally unloads the operation hook directory');
  check(auth.prepare(['fetch', 'origin'], outside, resolve).options === outside, 'finally removes credential context before the next operation');
  check(outside.env.GIT_CONFIG_PARAMETERS === 'untrusted' && outside.env.GIT_CONFIG_COUNT === '1', 'caller and process environment are not mutated');
  let message;
  try { auth.withAuthentication(record, () => { throw Error('remote echoed ' + token); }); } catch (error) { message = error.message; }
  check(message === 'remote echoed [credential]', 'exception paths also redact before unloading credentials');
  for (const invalid of ['http://gitlab.com/Demo/Repository', 'https://gitlab.com.evil.invalid/Demo/Repository',
    'https://gitlab.com/Demo/Repository?access=demo', 'https://oauth2@gitlab.com/Demo/Repository',
    'https://:fixture@gitlab.com/Demo/Repository']) {
    assert.throws(() => auth.withAuthentication({ ...record, url: invalid }, () => {}), /GIT_AUTH_CHANGED/); checks++;
  }
}

function actualRunnerChecks() {
  const calls = []; let fetch = url, push = url, clock = 0;
  class Clock extends Date { static now() { return clock; } }
  const mod = { exports: {} };
  const sourcePath = path.join(engine, 'util.js');
  const requireLocal = name => name.startsWith('.') ? require(path.resolve(path.dirname(sourcePath), name)) : require(name);
  vm.runInNewContext(fs.readFileSync(sourcePath, 'utf8'), {
    module: mod, exports: mod.exports, process, Buffer, Date: Clock,
    require: name => name === 'child_process' ? { spawnSync(command, args, options) {
      calls.push({ args, options });
      if (args.includes('get-url')) { clock += 30; return { status: 0, stdout: (args.includes('--push') ? push : fetch) + '\n', stderr: '' }; }
      if (args.includes('ls-remote')) return { status: 0, stdout: 'server ' + token, stderr: Buffer.from('oauth2:' + token).toString('base64') };
      return { status: 0, stdout: 'local', stderr: '' };
    } } : requireLocal(name),
  });
  const util = mod.exports;
  const output = util.withScopedGitAuthentication(record, () => {
    util.runGit(['rev-parse', 'HEAD'], { cwd: root });
    return util.runGit(['ls-remote', '--refs', '--', 'origin', 'refs/heads/claude-connector'], { cwd: root });
  });
  check(!JSON.stringify(output).includes(token) && !JSON.stringify(output).includes(Buffer.from('oauth2:' + token).toString('base64')),
    'actual util runner scrubs remote stdout and stderr');
  check(calls.length === 4 && calls.slice(0, 3).every(c => !JSON.stringify(c.options.env).includes(token) &&
    !JSON.stringify(c.options.env).includes(Buffer.from('oauth2:' + token).toString('base64'))),
    'local work and both target-resolution processes never inherit the app credential');
  check(calls.every(c => !JSON.stringify(c.args).includes(token)), 'no real subprocess argument contains the credential');
  const before = calls.length;
  fetch = 'https://gitlab.com/Changed/Repository.git';
  assert.throws(() => util.withScopedGitAuthentication(record, () => util.runGit(['fetch', 'origin'], { cwd: root })), /GIT_AUTH_CHANGED/); checks++;
  check(calls.slice(before).every(c => c.args.includes('get-url')), 'a changed target starts no authenticated network process');
  push = url;
  util.runGit(['ls-remote', 'origin'], { cwd: root });
  // Only the app-wide foreground-maintenance switch remains; no scoped credential entry leaks.
  const ordinaryEnv = calls.at(-1).options.env;
  const ordinaryConfig = Array.from({length: Number(ordinaryEnv.GIT_CONFIG_COUNT || 0)}, (_, i) => ordinaryEnv['GIT_CONFIG_KEY_' + i]);
  check(ordinaryConfig.join() === 'maintenance.auto', 'subsequent ordinary Git retains its original credential configuration');
  fetch = url; clock = 0;
  util.withGitDeadline(100, () => util.withScopedGitAuthentication(record,
    () => util.runGit(['ls-remote', 'origin'], { cwd: root })));
  check(calls.at(-1).options.timeout === 40, 'target validation consumes the shared deadline before authenticated process startup');
}

function nativeConfigurationChecks() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-auth-native-'));
  const git = (args, env, input) => cp.spawnSync('git', args, { cwd: temporary, env: env || process.env, input,
    encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 32768 });
  const config = (key, value) => assert.equal(git(['config', key, value]).status, 0);
  try {
    assert.equal(git(['init', '--quiet']).status, 0);
    config('credential.helper', '!echo untrusted-helper');
    config('credential.https://gitlab.com.helper', '!echo untrusted-url-helper');
    const marker = path.join(temporary, 'helper-ran').replace(/\\/g, '/');
    const hostileHelper = '!f() { echo unexpected > "' + marker + '"; }; f';
    config('credential.' + url + '.helper', hostileHelper);
    config('credential.' + url + '/info/refs.helper', hostileHelper);
    config('http.sslVerify', 'false');
    config('http.' + url + '.sslVerify', 'false');
    config('http.' + url + '.followRedirects', 'true');
    config('http.' + url + '.extraHeader', 'Untrusted-Header: fixture');
    const nativeRecord = { ...record, root: temporary };
    auth.withAuthentication(nativeRecord, () => {
      const prepared = auth.prepare(['ls-remote', 'origin'], { cwd: temporary, env: process.env }, resolve);
      const env = prepared.options.env;
      const matched = git(['config', '--get-urlmatch', 'http', url], env);
      check(matched.status === 0 && /http\.sslverify true/i.test(matched.stdout) &&
        /http\.followredirects false/i.test(matched.stdout), 'real Git resolves safe TLS and redirect settings over malicious repository values');
      check(get(env, 'credential.helper').at(-1) === '' && git(['config', '--get-urlmatch', 'credential.helper', url], env).stdout.trim() === '',
        'real Git resets URL-specific hostile credential helpers');
      const fill = git(['credential', 'fill'], env, 'protocol=https\nhost=gitlab.com\npath=Demo/Repository.git\n\n');
      check(fill.status !== 0 && !fs.existsSync(marker),
        'real credential lookup cannot execute repository helpers at host, project or child URL scope');
      config('url.file:///does-not-exist/.insteadOf', url);
      const blocked = git(prepared.args, env);
      check(blocked.status !== 0 && /transport 'file' not allowed/i.test(blocked.stderr),
        'real Git refuses a hostile protocol rewrite occurring after target validation');
      check(!JSON.stringify({ stdout: blocked.stdout, stderr: blocked.stderr }).includes(token),
        'native rejection does not echo the scoped credential');
    });
    check(!fs.existsSync(path.join(temporary, '.git', 'credential')), 'no credential file is written by scoped authentication');
  } finally {
    assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()));
    assert(!fs.lstatSync(temporary).isSymbolicLink());
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function workerChecks() {
  const main = mainDirectory;
  const source = fs.readFileSync(path.join(main, 'lock-worker.js'), 'utf8');
  const port = new EventEmitter(), replies = [];
  port.postMessage = value => replies.push(value);
  let calls = 0;
  const engine = { coordinationMode: { isOffline: () => false }, util: {
    configureGitExecution() {}, withGitDeadline: (_ms, fn) => fn(), withScopedGitAuthentication: auth.withAuthentication,
  } };
  const deps = { worker_threads: { parentPort: port, workerData: { lane: 'net' } }, './engine': engine,
    './coordination-git-runtime': { initialize() {} }, './coordination-read-error': { localReadFailure: () => null },
    './lock-core': { core: { getConfig: () => ({ remote: 'origin' }), sync() {
      calls++;
      return { ok: true, echo: token, argv: auth.prepare(['fetch', 'origin'], { cwd: root, env: {} }, resolve).args };
    } } } };
  vm.runInNewContext(source, { require: name => deps[name] });
  port.emit('message', { id: 1, op: 'sync', args: [root], deadlineAt: Date.now() + 10000, authentication: { url, token, remote: 'origin' } });
  check(replies[0].ok && replies[0].data.echo === '[credential]' && replies[0].data.argv.includes(url),
    'actual network worker applies the internal envelope and redacts before replying to main');
  port.emit('message', { id: 2, op: 'sync', args: [root], deadlineAt: Date.now() + 10000, authentication: { url, token, remote: 'changed' } });
  check(!replies[1].ok && replies[1].error === 'GIT_AUTH_CHANGED' && calls === 1,
    'actual worker rejects a changed configured remote before executing coordination');
  port.emit('message', { id: 3, op: 'sync', args: [root], deadlineAt: Date.now() - 1, authentication: { url, token } });
  check(!replies[2].ok && calls === 1 && /deadline expired before dispatch/.test(replies[2].error),
    'expired queued worker requests do not activate credentials or execute coordination');
  check(auth.prepare(['fetch', 'origin'], { cwd: root, env: {} }, resolve).args[1] === 'origin',
    'worker completion and rejected envelopes leave no active credential context');
  const proofPort = new EventEmitter(), proofReplies = [], proofBudgets = [], proofLimits = [];
  let offline = false, proofCalls = 0, localConfigReads = 0;
  proofPort.postMessage = value => proofReplies.push(value);
  const proofEngine = { ...engine, config: { loadLocalConfig() { localConfigReads++; return { remote: 'origin' }; } },
    coordinationMode: { isOffline: () => offline }, util: {
    ...engine.util, configureGitExecution: limits => proofLimits.push(limits),
    withGitDeadline: (ms, fn) => { proofBudgets.push(ms); return fn(); },
  } };
  const proofDeps = { ...deps, worker_threads: { parentPort: proofPort, workerData: { lane: 'proof' } },
    './engine': proofEngine, './coordination-offline': { result: () => ({ ok: false, offline: true }) },
    './lock-core': { core: { ...deps['./lock-core'].core,
      getConfig() { throw Error('Proof must not load the full shared registry configuration'); }, verifyRegistry() {
      proofCalls++;
      return { registryVerified: true, echo: token, argv: auth.prepare(['ls-remote', 'origin'], { cwd: root, env: {} }, resolve).args };
    } } } };
  vm.runInNewContext(source, { require: name => proofDeps[name] });
  check(proofLimits.length === 1 && proofLimits[0].defaultTimeoutMs === 5000 && proofLimits[0].treeReadRetryTimeoutMs === 0 &&
    proofLimits[0].throwOnTimeout, 'proof worker bounds local reads to 5s without a retry beyond its total budget');
  proofPort.emit('message', { id: 4, op: 'sync', args: [root], deadlineAt: Date.now() + 10000, authentication: { url, token } });
  check(!proofReplies[0].ok && /not allowed on the registry proof lane/.test(proofReplies[0].error) && proofBudgets.length === 0,
    'proof worker rejects full synchronization and every foreign operation before executing Git');
  proofPort.emit('message', { id: 5, op: 'verifyRegistry', args: [root], deadlineAt: Date.now() + 6000, authentication: { url, token, remote: 'origin' } });
  check(proofReplies[1].ok && proofReplies[1].data.registryVerified && proofReplies[1].data.echo === '[credential]' &&
    proofReplies[1].data.argv.includes(url) && proofBudgets[0] <= 6000 && proofBudgets[0] > 0,
    'proof-only worker uses scoped OAuth, preserves the shorter deadline and scrubs its reply');
  check(localConfigReads === 1, 'proof OAuth setup reads only local configuration and never scans the shared registry');
  offline = true;
  proofPort.emit('message', { id: 6, op: 'verifyRegistry', args: [root], deadlineAt: Date.now() + 6000, authentication: { url, token } });
  check(proofReplies[2].data.offline && proofCalls === 1, 'Offline proof requests neither execute the engine nor activate credentials');
}

async function serviceChecks() {
  const messages = [], workers = [];
  let clock = 0, offline = false;
  class Clock extends Date { static now() { return clock; } }
  class Worker extends EventEmitter {
    constructor(_entry, options) { super(); this.lane = options.workerData.lane; workers.push(this); }
    unref() {} terminate() { this.emit('exit', 0); }
    postMessage(message) {
      if (message.op === 'invalidateContext') { queueMicrotask(() => this.emit('message', { id: message.id, ok: true, data: true })); return; }
      messages.push({ message, worker: this });
    }
  }
  const mod = { exports: {} }, main = mainDirectory;
  const deps = { path, worker_threads: { Worker }, './repo-access': { note() {} },
    './operation-deadline': { check() {}, deadlineAt: () => 300000 },
    './coordination-read-error': { CODE: 'LOCAL', localReadFailure: () => null },
    './engine': { coordinationMode: { isOffline: () => offline } }, './coordination-offline': { result: () => ({ offline: true }) } };
  vm.runInNewContext(fs.readFileSync(path.join(main, 'lock-service.js'), 'utf8'), {
    module: mod, exports: mod.exports, __dirname: main, require: name => deps[name], Date: Clock,
    process: { platform: process.platform }, setTimeout: () => ({ unref() {} }), clearTimeout() {},
  });
  const service = mod.exports;
  let release, preparations = 0;
  service.configureAuthentication(() => { preparations++; return new Promise(resolve => { release = resolve; }); });
  const a = service.LockService.sync(root, 15000), b = service.LockService.sync(root, 15000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  check(preparations === 1 && !messages.length, 'coalesced requests share one asynchronous credential preparation');
  clock = 5000; release({ url, token, remote: 'origin' });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  check(messages.length === 1 && messages[0].message.authentication.token === token && messages[0].message.deadlineAt === 110000,
    'internal worker envelope carries authentication without renewing its original deadline');
  const sent = messages[0]; sent.worker.emit('message', { id: sent.message.id, ok: true, data: { synchronized: true } });
  await Promise.all([a, b]);
  service.configureAuthentication(() => new Promise(resolve => { release = resolve; }));
  const closing = service.LockService.sync(root, 15000);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  offline = true; release({ url, token });
  check((await closing).offline && messages.length === 1, 'Offline enabled during preparation dispatches no credential or network work');
  offline = false;
  const cancelled = service.LockService.sync(root, 15000).catch(error => error);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  service.dispose(); release({ url, token }); await cancelled;
  for (let i = 0; i < 5; i++) await Promise.resolve();
  check(messages.length === 1, 'shutdown discards a credential arriving after cancellation');
  service.configureAuthentication(async () => ({ url, token, remote: 'origin' }));
  let netDone = false;
  const blocked = service.LockService.pushNow(root).catch(() => null).finally(() => { netDone = true; });
  const proof = service.LockService.verifyRegistry(root, 6000);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  const proofMessage = messages.find(item => item.worker.lane === 'proof');
  const netMessage = messages.at(-2);
  check(proofMessage && netMessage.worker.lane === 'net' && netMessage.worker !== proofMessage.worker &&
    proofMessage.message.authentication.token === token && proofMessage.message.deadlineAt === clock + 8000,
    'proof authentication and dispatch use a separate worker while a heavy network job remains pending');
  proofMessage.worker.emit('message', { id: proofMessage.message.id, ok: true, data: { registryVerified: true } });
  check((await proof).registryVerified && !netDone,
    'registry proof completes without waiting for full synchronization or read-cache invalidation');
  service.dispose(); await blocked;
  service.configureAuthentication(() => new Promise(resolve => { release = resolve; }));
  const expired = service.LockService.verifyRegistry(root, 6000).catch(error => error);
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const countBeforeExpiry = messages.length;
  clock += 8001; release({ url, token });
  check((await expired).message === 'GIT_AUTH_DEADLINE_EXPIRED' && messages.length === countBeforeExpiry,
    'credential preparation cannot extend the proof deadline or dispatch an expired proof');
  service.dispose();
  service.configureAuthentication(null);
}

(async () => { scopeChecks(); actualRunnerChecks(); nativeConfigurationChecks(); workerChecks(); await serviceChecks();
  console.log('ALL PASS: scoped Git authentication ' + checks + ' checks');
})().catch(error => { console.error(error.stack?.replaceAll(token, '[credential]')); process.exitCode = 1; });
