'use strict';

// Hooks share the desktop's authenticated coordination operations, never its
// credentials. Only two fixed operations on saved repositories cross loopback.
const fs = require('fs'), path = require('path'), os = require('os');
const http = require('http'), crypto = require('crypto');
const MAX_BYTES = 8192, MAX_RESPONSE = 2048;
const FILE = 'coordination-bridge.json';
const defaultDirectory = () => path.join(os.homedir(), '.gitconnector-desktop');
const failure = reason => ({ ok: false, reason });
const validRepo = value => typeof value === 'string' && path.isAbsolute(value) && value.length <= 2048 && !/[\x00-\x1f]/.test(value);
function regular(stat) { return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= MAX_BYTES; }
function checkDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe bridge directory');
  if (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o022))) throw Error('Unsafe bridge owner');
}
function readState(directory) {
  checkDirectory(directory);
  const file = path.join(directory, FILE), stat = fs.lstatSync(file);
  if (!regular(stat)) throw Error('Unsafe bridge state');
  if (process.platform !== 'win32' && (stat.uid !== process.getuid() || (stat.mode & 0o077))) throw Error('Unsafe bridge state permissions');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let value;
  try {
    const opened = fs.fstatSync(fd);
    if (!regular(opened) || opened.ino !== stat.ino || opened.dev !== stat.dev) throw Error('Bridge state changed');
    const buffer = Buffer.alloc(MAX_BYTES + 1), count = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (count > MAX_BYTES) throw Error('Oversized bridge state');
    value = JSON.parse(buffer.subarray(0, count).toString('utf8'));
  } finally { fs.closeSync(fd); }
  if (value.version !== 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      !/^[a-f0-9]{64}$/.test(value.capability || '') || !Number.isSafeInteger(value.pid) || value.pid < 1) throw Error('Invalid bridge state');
  return value;
}
function writeState(directory, value) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 }); checkDirectory(directory);
  const file = path.join(directory, FILE);
  try { if (!regular(fs.lstatSync(file))) throw Error('Unsafe bridge state'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = path.join(directory, 'coordination-bridge.' + crypto.randomBytes(12).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(value)); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, file);
  } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temporary); } catch {} }
}
function proof(value) {
  if (!value || value.ok !== true || value.registryVerified !== true ||
      typeof value.remote !== 'string' || !/^[\p{L}\p{N}_.-]{1,128}$/u.test(value.remote) ||
      typeof value.syncBranch !== 'string' || !value.syncBranch || value.syncBranch.length > 256 || /[\x00-\x20]/.test(value.syncBranch)) return failure('unverified');
  const missing = value.registryMissing === true;
  if (missing ? value.registryTip != null : !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.registryTip || '')) return failure('unverified');
  return { ok: true, registryVerified: true, registryMissing: missing, registryTip: value.registryTip || null,
    remote: value.remote, syncBranch: value.syncBranch,
    ...(Object.prototype.hasOwnProperty.call(value, 'published') ? { published: value.published === true } : {}) };
}
function createBridge({ verify, publish, registered, offline, directory = defaultDirectory(),
  maxConcurrent = 2, maxRequests = 32, windowMs = 10000 }) {
  let server = null, state = null, closed = false, inFlight = 0;
  let windowAt = Date.now(), requests = 0;
  const sockets = new Set();
  const capability = crypto.randomBytes(32).toString('hex');
  const limit = Math.max(1, Math.min(8, Math.floor(maxConcurrent) || 2));
  const burst = Math.max(1, Math.min(64, Math.floor(maxRequests) || 32));
  function authorised(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && crypto.timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(capability, 'hex'));
  }
  async function handle(req, res) {
    let responded = false;
    const send = (status, value) => {
      if (responded || res.destroyed) return; responded = true;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Connection': 'close' });
      res.end(JSON.stringify(value));
    };
    if (closed || req.socket.remoteAddress !== '127.0.0.1' || req.method !== 'POST' || req.url !== '/coordination' ||
        req.headers.origin || req.headers.host !== '127.0.0.1:' + state?.port || req.headers['content-type'] !== 'application/json') return send(403, failure('refused'));
    if (Number(req.headers['content-length'] || 0) > MAX_BYTES) return send(413, failure('oversized'));
    const chunks = []; let bytes = 0, oversized = false;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) { oversized = true; chunks.length = 0; send(413, failure('oversized')); } else if (!oversized) chunks.push(chunk);
    });
    req.on('error', () => send(400, failure('invalid')));
    req.on('end', async () => {
      if (oversized || responded) return;
      let input; try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, failure('invalid')); }
      if (!input || !authorised(input.capability)) return send(403, failure('refused'));
      if (!['verify', 'publish'].includes(input.command) || !validRepo(input.repo) || !Number.isFinite(input.timeout)) return send(400, failure('invalid'));
      if (offline()) return send(409, failure('offline'));
      const at = Date.now(); if (at - windowAt > Math.max(1000, windowMs)) { windowAt = at; requests = 0; }
      if (++requests > burst || inFlight >= limit) return send(429, failure('busy'));
      inFlight++;
      const timeout = Math.max(1000, Math.min(input.command === 'verify' ? 8000 : 20000, Math.floor(input.timeout)));
      const timer = setTimeout(() => send(408, failure('timeout')), timeout); timer.unref?.();
      try {
        if (!await registered(input.repo) || closed || offline() || responded) return send(403, failure('refused'));
        const result = await (input.command === 'verify' ? verify : publish)(input.repo, timeout);
        if (closed || offline() || !await registered(input.repo)) return send(409, failure('unavailable'));
        send(200, proof(result));
      } catch { send(503, failure('unavailable')); }
      finally { clearTimeout(timer); inFlight--; }
    });
  }
  return {
    async start() {
      if (closed || server) throw Error('Bridge already started or closed');
      server = http.createServer(handle);
      server.requestTimeout = 22000; server.headersTimeout = 3000; server.keepAliveTimeout = 1000;
      server.maxConnections = 16;
      server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.setTimeout(22000, () => socket.destroy()); });
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      state = { version: 1, port: server.address().port, capability, pid: process.pid };
      try { writeState(directory, state); }
      catch (error) { await new Promise(resolve => server.close(resolve)); server = null; throw error; }
      server.unref();
    },
    async close() {
      closed = true;
      try { if (state && readState(directory).capability === capability) fs.unlinkSync(path.join(directory, FILE)); } catch {}
      for (const socket of sockets) socket.destroy(); sockets.clear();
      if (server) { const current = server; server = null; await new Promise(resolve => current.close(resolve)); }
    },
  };
}
async function request({ repo, command, timeout, directory = defaultDirectory() }) {
  if (!validRepo(repo) || !['verify', 'publish'].includes(command) || !Number.isFinite(timeout) || timeout < 100) return failure('invalid');
  let state; try { state = readState(directory); } catch { return failure('unavailable'); }
  const budget = Math.min(20000, Math.floor(timeout));
  const body = JSON.stringify({ repo, command, timeout: budget, capability: state.capability });
  return new Promise(resolve => {
    let settled = false;
    const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
    const req = http.request({ hostname: '127.0.0.1', port: state.port, path: '/coordination', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => {
      const chunks = []; let size = 0;
      res.on('data', chunk => { size += chunk.length; if (size > MAX_RESPONSE) { req.destroy(); finish(failure('invalid')); } else chunks.push(chunk); });
      res.on('error', () => finish(failure('unavailable')));
      res.on('end', () => { try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); finish(res.statusCode === 200 ? proof(value) : failure(['offline', 'busy', 'timeout'].includes(value.reason) ? value.reason : 'unavailable')); } catch { finish(failure('invalid')); } });
    });
    const timer = setTimeout(() => { req.destroy(); finish(failure('timeout')); }, budget);
    req.on('error', () => finish(failure('unavailable'))); req.end(body);
  });
}
function clientRequest(repo, cfg, command, timeout, { directory = defaultDirectory() } = {}) {
  const budget = Math.min(20000, Math.floor(timeout));
  if (!validRepo(repo) || !cfg || typeof cfg.remote !== 'string' || typeof cfg.syncBranch !== 'string' ||
      !Number.isFinite(budget) || budget < 750 || require('./coordination-mode').isOffline()) return failure('unavailable');
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  const result = require('child_process').spawnSync(process.execPath, [__filename, '--client'], {
    env, input: JSON.stringify({ repo, command, timeout: Math.max(100, budget - 200), directory }),
    encoding: 'utf8', timeout: budget, maxBuffer: MAX_RESPONSE, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.status !== 0 || result.error) return failure('unavailable');
  try {
    const value = proof(JSON.parse(result.stdout));
    return value.ok && value.remote === cfg.remote && value.syncBranch === cfg.syncBranch ? value : failure('unverified');
  } catch { return failure('unavailable'); }
}
function verify(ctx, timeout, options) {
  const value = clientRequest(ctx.root || ctx.store.root, ctx.cfg, 'verify', timeout, options);
  if (!value.ok) return false;
  const tip = ctx.store.remoteTip();
  if (value.registryMissing ? tip != null : tip !== value.registryTip) return false;
  ctx.store.lastFetchResult = { ok: true, accessProven: true, registryFetched: false,
    registryVerified: true, registryMissing: value.registryMissing, registryTip: value.registryTip,
    integrationFetched: false, accessDenied: false, reason: 'desktop-verified', detail: '' };
  return true;
}
function publish(ctx, timeout, guards = [], options) {
  const value = clientRequest(ctx.root || ctx.store.root, ctx.cfg, 'publish', timeout, options);
  if (!value.ok || value.published !== true) return failure('unverified');
  const tip = ctx.store.remoteTip();
  if (value.registryMissing || tip !== value.registryTip) return failure('unverified');
  ctx.store.reconcile();
  if (ctx.store.localTip() !== value.registryTip) return failure('unverified');
  const entries = guards.length ? ctx.store._lsTree(value.registryTip) : new Map();
  const records = guards.length ? ctx.store._readBlobJsonBatch(guards.map(guard => entries.get(guard.path)?.sha).filter(Boolean)) : new Map();
  for (const guard of guards) {
    const record = records.get(entries.get(guard.path)?.sha);
    if (!record || record.owner !== guard.owner || record.status !== 'active') return failure('claim-conflict');
  }
  return { ok: true, reason: 'desktop-published' };
}
module.exports = { createBridge, request, clientRequest, verify, publish };
if (require.main === module && process.argv[2] === '--client') {
  (async () => {
    try {
      const chunks = []; let count = 0;
      // Stdin is a non-seekable pipe, and a JSON document may span several
      // writes. Node's stream handles short reads/EAGAIN; parse only after EOF.
      for await (const part of process.stdin) {
        const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
        count += chunk.length;
        if (count > MAX_BYTES) throw Error('Oversized input');
        chunks.push(chunk);
      }
      const result = await request(JSON.parse(Buffer.concat(chunks, count).toString('utf8')));
      process.stdout.write(JSON.stringify(result));
    } catch { process.stdout.write(JSON.stringify(failure('unavailable'))); }
  })();
}
