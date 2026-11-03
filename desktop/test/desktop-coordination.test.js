'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path'), http = require('http');
const { Worker } = require('worker_threads');
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const api = require(path.join(engine, 'desktop-coordination'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const temporary = fs.mkdtempSync(path.join(cache, 'desktop-bridge-'));
const repo = path.join(temporary, 'demo-project'), directory = path.join(temporary, 'bridge');
const tip = 'a'.repeat(40), cfg = { remote: 'origin', syncBranch: 'claude-connector' };
const expected = () => ({ ok: true, registryVerified: true, registryTip: tip, ...cfg });
let checks = 0, failed = false;
const check = (ok, label) => { assert(ok, label); checks++; };
const instances = [], workers = [];
const create = async (options = {}) => {
  const bridge = api.createBridge({ verify: async () => expected(), publish: async () => ({ ...expected(), published: true }),
    registered: value => value === repo, offline: () => false, directory, ...options });
  instances.push(bridge); await bridge.start(); return bridge;
};
const state = where => JSON.parse(fs.readFileSync(path.join(where || directory, 'coordination-bridge.json'), 'utf8'));
function raw(body, options = {}) {
  const target = state();
  const text = typeof body === 'string' ? body : JSON.stringify({ capability: target.capability, timeout: 1000, repo, command: 'verify', ...body });
  return new Promise(resolve => {
    const req = http.request({ hostname: '127.0.0.1', port: target.port, path: '/coordination', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...(options.headers || {}) } }, res => {
      let output = ''; res.on('data', chunk => { if (output.length < 4096) output += chunk; });
      res.on('end', () => { let value; try { value = JSON.parse(output); } catch {} resolve({ status: res.statusCode, value, output }); });
    });
    req.on('error', () => resolve({ status: 0 })); req.setTimeout(3000, () => req.destroy()); req.end(text);
  });
}
async function isolatedServer(options = {}) {
  const modulePath = require.resolve(path.join(engine, 'desktop-coordination'));
  const worker = new Worker(`const{parentPort,workerData:d}=require('worker_threads');const api=require(d.modulePath);
    const bridge=api.createBridge({directory:d.directory,offline:()=>false,registered:r=>r===d.repo,
      verify:async()=>({ok:true,registryVerified:true,registryTip:d.tip,remote:'origin',syncBranch:'claude-connector',secret:'never-return-this'}),
      publish:async()=>({ok:true,registryVerified:true,registryTip:d.tip,remote:'origin',syncBranch:'claude-connector',...(d.published===null?{}:{published:d.published!==false})})});
    bridge.start().then(()=>parentPort.postMessage('ready'));parentPort.on('message',async()=>{await bridge.close();parentPort.postMessage('closed');parentPort.close();});`,
    { eval: true, workerData: { modulePath, directory: options.directory || path.join(temporary, 'child-state'), repo, tip, ...options } });
  workers.push(worker);
  await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  return { worker, directory: options.directory || path.join(temporary, 'child-state') };
}
async function fragmentedClient(remote, padding = '') {
  const shim = path.join(temporary, 'posix-stdin.cjs');
  fs.writeFileSync(shim, "const fs=require('fs'),read=fs.readSync;fs.readSync=function(fd,buffer,offset,length,position){if(fd===0&&position!==null&&position!==undefined){const error=new Error('non-seekable stdin');error.code='ESPIPE';throw error;}return read.call(this,fd,buffer,offset,length,position);};\n");
  const input = JSON.stringify({ repo, command: 'verify', timeout: 1500, directory: remote.directory, padding });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  return new Promise(resolve => {
    const began = Date.now(); let output = '', stderrBytes = 0, errorCode = null;
    const child = require('child_process').spawn(process.execPath, ['--require', shim, require.resolve(path.join(engine, 'desktop-coordination')), '--client'], {
      env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => child.kill(), 2000);
    child.stdout.on('data', chunk => { if (output.length + chunk.length <= 2048) output += chunk; else child.kill(); });
    child.stderr.on('data', chunk => { stderrBytes += chunk.length; });
    child.on('error', error => { errorCode = error.code || 'PROCESS_ERROR'; });
    child.stdin.on('error', () => {});
    child.once('close', (status, signal) => {
      clearTimeout(timer); let value;
      try { value = JSON.parse(output); } catch {}
      resolve({ value, diagnostic: { status, signal, errorCode, reason: value?.reason || null, stderrBytes, elapsedMs: Date.now() - began } });
    });
    const middle = Math.floor(input.length / 2);
    child.stdin.write(input.slice(0, middle));
    setTimeout(() => { if (!child.stdin.destroyed) child.stdin.end(input.slice(middle)); }, 100);
  });
}
(async () => {
  const mode = require(path.join(engine, 'coordination-mode')), priorOffline = mode.isOffline;
  try {
    mode.isOffline = () => false;
    const bridge = await create();
    const first = await api.request({ repo, command: 'verify', timeout: 1000, directory });
    check(first.ok && first.registryTip === tip, 'real loopback verify returns a bounded fresh-server proof ' + JSON.stringify({ ok: first.ok, reason: first.reason }));
    const published = await api.request({ repo, command: 'publish', timeout: 1000, directory });
    check(published.ok && published.published === true, 'real loopback publish returns only a publication receipt');
    check((await raw({ repo: path.join(temporary, 'unknown') })).status === 403, 'unknown repository is rejected before running an operation');
    check((await raw({ capability: 'b'.repeat(64) })).status === 403, 'wrong capability cannot verify or publish');
    check((await raw({ command: 'git' })).status === 400, 'arbitrary Git/file commands are unsupported');
    check((await raw({}, { headers: { Origin: 'https://example.invalid' } })).status === 403, 'browser-origin requests are refused');
    check((await raw('x'.repeat(9000))).status === 413, 'oversized requests are rejected without parsing');
    check((await raw({})).output.length < 2048 && !(await raw({})).output.includes(state().capability), 'response contains neither capability nor unrestricted data');
    await bridge.close(); check(!fs.existsSync(path.join(directory, 'coordination-bridge.json')), 'shutdown removes its own endpoint state');
    check(!(await api.request({ repo, command: 'verify', timeout: 1000, directory })).ok, 'closed desktop is a graceful unavailable fallback');

    let offline = true, operations = 0;
    const off = await create({ offline: () => offline, verify: async () => { operations++; return expected(); } });
    check((await raw({})).value.reason === 'offline' && operations === 0, 'Offline refuses operations before server verification');
    offline = false; check((await raw({})).value.ok === true, 'online recovery resumes without another credential'); await off.close();
    const rate = await create({ maxRequests: 2 }); await raw({}); await raw({});
    check((await raw({})).status === 429, 'authorised bursts have a bounded rate limit'); await rate.close();

    let release; const held = new Promise(resolve => { release = resolve; });
    const bounded = await create({ maxConcurrent: 1, verify: async () => { await held; return expected(); } });
    const pending = raw({ timeout: 1000 }); await new Promise(resolve => setTimeout(resolve, 30));
    check((await raw({})).status === 429, 'only a bounded number of authenticated operations run concurrently');
    check((await pending).status === 408 && (await raw({})).status === 429, 'timeout does not free a slot while the underlying operation is still running');
    release(); await new Promise(resolve => setTimeout(resolve, 10)); await bounded.close();

    let releaseRegistration, lateOperations = 0;
    const registration = new Promise(resolve => { releaseRegistration = resolve; });
    const delayed = await create({ registered: async () => { await registration; return true; },
      publish: async () => { lateOperations++; return { ...expected(), published: true }; } });
    check((await raw({ command: 'publish', timeout: 1000 })).status === 408, 'slow registration lookup shares the request deadline');
    releaseRegistration(); await new Promise(resolve => setTimeout(resolve, 10));
    check(lateOperations === 0, 'expired request cannot begin publication after registration finally completes'); await delayed.close();

    const old = await create(), oldCapability = state().capability, replacement = await create();
    await old.close();
    check(state().capability !== oldCapability && (await raw({})).value.ok, 'closing an old instance preserves a replacement endpoint'); await replacement.close();
    const linkTarget = path.join(temporary, 'state-target'); fs.writeFileSync(linkTarget, '{}'); fs.mkdirSync(directory, { recursive: true });
    fs.linkSync(linkTarget, path.join(directory, 'coordination-bridge.json'));
    let denied = false; try { await create(); } catch { denied = true; }
    check(denied && !(await api.request({ repo, command: 'verify', timeout: 1000, directory })).ok, 'hard-linked endpoint state is refused by server and client');
    fs.unlinkSync(path.join(directory, 'coordination-bridge.json'));
    const linkedDirectory = path.join(temporary, 'linked-directory'); fs.symlinkSync(directory, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');
    denied = false; try { await create({ directory: linkedDirectory }); } catch { denied = true; }
    check(denied, 'symlinked endpoint directory cannot publish a capability'); fs.unlinkSync(linkedDirectory);

    const remote = await isolatedServer();
    const store = { root: repo, remoteTip: () => tip, localTip: () => tip, reconcile() {},
      _lsTree: () => new Map([['locks/demo.json', { sha: 'c'.repeat(40) }]]),
      _readBlobJsonBatch: () => new Map([['c'.repeat(40), { owner: 'Demo#11111111', status: 'active' }]]) };
    const ctx = { root: repo, cfg, store };
    const fragmented = await fragmentedClient(remote);
    check(fragmented.value?.ok === true && fragmented.value.registryTip === tip,
      'actual CLI consumes fragmented non-seekable stdin through EOF ' + JSON.stringify(fragmented.diagnostic));
    const oversizedInput = await fragmentedClient(remote, 'x'.repeat(9000));
    check(oversizedInput.value?.ok === false,
      'CLI refuses a valid JSON document exceeding its input byte limit ' + JSON.stringify(oversizedInput.diagnostic));
    check(api.verify(ctx, 2000, { directory: remote.directory }), 'synchronous hook child receives a real IPC proof while desktop server remains responsive');
    check(!Object.prototype.hasOwnProperty.call(store.lastFetchResult, 'secret'), 'desktop callback extras never cross the proof boundary');
    check(store.lastFetchResult.registryFetched === false && store.lastFetchResult.integrationFetched === false && store.lastFetchResult.registryVerified,
      'verification proof cannot authorise destructive fetch-based maintenance');
    check(api.publish(ctx, 2000, [{ path: 'locks/demo.json', owner: 'Demo#11111111' }], { directory: remote.directory }).ok, 'publication verifies guarded ownership in the immutable confirmed server tree');
    const oldVerify = api.verify, oldPublish = api.publish;
    try {
      api.verify = (context, timeout) => oldVerify(context, timeout, { directory: remote.directory });
      api.publish = (context, timeout, guards) => oldPublish(context, timeout, guards, { directory: remote.directory });
      const hookStore = { ...store, hasRemote: () => true, read: () => JSON.stringify({ owner: 'Demo#11111111', status: 'active' }),
        fetch() { this.lastFetchResult = { registryFetched: false, authenticationRequired: true, detail: 'fatal: Authentication failed' }; return false; },
        push: () => ({ ok: false, reason: 'rejected', detail: 'fatal: Authentication failed' }),
      };
      const hookContext = { root: repo, cfg: { ...cfg, owner: 'Demo#11111111' }, store: hookStore, _preflightDeadline: Date.now() + 16000 };
      require(path.join(engine, 'hook-pretooluse')).refreshBeforeRefusing(hookContext);
      check(hookContext._registryFresh === true && hookStore.lastFetchResult.registryFetched === false,
        'real preflight recovers expired direct Git auth through fresh desktop IPC without granting fetch-based maintenance');
      check(require(path.join(engine, 'hook-posttooluse')).publishClaims(hookContext, ['locks/demo.json']).ok,
        'real PostToolUse publisher recovers auth through server-confirmed guarded publication');
      hookStore.remoteTip = () => 'd'.repeat(40);
      const unverified = { ...hookContext, _refreshed: false, _registryFresh: false };
      require(path.join(engine, 'hook-pretooluse')).refreshBeforeRefusing(unverified);
      check(!unverified._registryFresh, 'preflight remains blocked if local snapshot disagrees with desktop server proof');
    } finally { api.verify = oldVerify; api.publish = oldPublish; }
    store._readBlobJsonBatch = () => new Map([['c'.repeat(40), { owner: 'Other#22222222', status: 'active' }]]);
    check(api.publish(ctx, 2000, [{ path: 'locks/demo.json', owner: 'Demo#11111111' }], { directory: remote.directory }).reason === 'claim-conflict',
      'a local unpublished own claim cannot substitute for server ownership');
    store.remoteTip = () => 'd'.repeat(40);
    check(!api.verify(ctx, 2000, { directory: remote.directory }), 'changed local remote tip invalidates a mismatched server proof');
    store.remoteTip = () => tip; store.localTip = () => 'd'.repeat(40);
    check(!api.publish(ctx, 2000, [], { directory: remote.directory }).ok, 'unpublished local changes prevent an all-pending publication success');
    check(!api.clientRequest(repo, { ...cfg, remote: 'other' }, 'verify', 2000, { directory: remote.directory }).ok, 'proof must match the hook configured remote and registry branch');
    const absent = await isolatedServer({ directory: path.join(temporary, 'absent-publication'), published: null });
    check(!api.publish({ ...ctx, store: { ...store, localTip: () => tip } }, 2000, [], { directory: absent.directory }).ok, 'missing publication flag never proves successful upload');
    check(!api.clientRequest(repo, cfg, 'verify', 100, { directory: remote.directory }).ok, 'spent hook budget cannot start a child process');
    mode.isOffline = () => true;
    check(!api.clientRequest(repo, cfg, 'verify', 2000, { directory: remote.directory }).ok, 'Offline hook does not invoke the desktop transport');
    console.log('ALL PASS: desktop coordination bridge ' + checks + ' checks');
  } catch (error) { failed = true; console.error('Bridge fixture failed: ' + String(error.message).split('\n')[0]); process.exitCode = 1; }
  finally {
    mode.isOffline = priorOffline;
    for (const bridge of instances) await bridge.close();
    for (const worker of workers) await worker.terminate();
    if (path.dirname(path.resolve(temporary)) !== cache || !path.basename(temporary).startsWith('desktop-bridge-')) throw Error('Unsafe bridge fixture cleanup');
    if (!failed) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    else console.error('Synthetic bridge fixture retained for local diagnostics.');
  }
})();
