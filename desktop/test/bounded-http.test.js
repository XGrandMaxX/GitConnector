'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { transfer, publicAddress } = require('../src/main/bounded-http');
const { verifyFile, sha512 } = require('../src/main/update-integrity');

async function fixture(routes, task) {
  const original = https.get;
  const calls = [];
  https.get = (url, options, respond) => {
    calls.push({ url: String(url), headers: { ...options.headers }, lookup: options.lookup });
    const spec = routes[url.pathname] || {};
    const request = new EventEmitter();
    let response;
    request.setTimeout = () => request;
    request.destroy = (error) => {
      if (response) response.destroy(error);
      process.nextTick(() => request.emit('error', error || new Error('request destroyed')));
    };
    const abort = () => request.destroy(options.signal.reason);
    options.signal.addEventListener('abort', abort, { once: true });
    process.nextTick(() => {
      if (options.signal.aborted) return abort();
      if (spec.stall) return;
      response = Readable.from(spec.chunks || [Buffer.from('content')]);
      response.statusCode = spec.status || 200;
      response.headers = spec.headers || {};
      response.on('close', () => options.signal.removeEventListener('abort', abort));
      respond(response);
    });
    return request;
  };
  try { await task(calls); } finally { https.get = original; }
}

(async () => {
  const scratch = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
  fs.mkdirSync(scratch, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(scratch, 'http-test-'));
  let passed = 0;
  const check = (condition) => { assert.ok(condition); passed++; };
  try {
    for (const address of ['127.0.0.1', '169.254.169.254', '192.168.1.1', '10.2.3.4',
      '172.16.0.1', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      check(!publicAddress(address));
    }
    check(publicAddress('8.8.8.8') && publicAddress('2001:4860:4860::8888'));
    await fixture({ '/start': { status: 302, headers: { location: 'https://storage.example/file' } },
      '/file': { chunks: [Buffer.from('safe')] } }, async (calls) => {
      const result = await transfer('https://registry.example/start', {
        headers: { 'DEPLOY-TOKEN': 'test-only' }, maxBytes: 8,
      });
      check(result.buffer.toString() === 'safe');
      check(calls[0].headers['DEPLOY-TOKEN'] === 'test-only' && Object.keys(calls[1].headers).length === 0);
      check(typeof calls[1].lookup === 'function');
    });
    for (const target of ['http://unsafe.example/file', 'file:///secret', 'https://user:pass@example.com/',
      'https://127.0.0.1/file', 'https://[::ffff:7f00:1]/file', 'https://169.254.169.254/file']) {
      await fixture({ '/start': { status: 302, headers: { location: target } } }, async (calls) => {
        await assert.rejects(transfer('https://registry.example/start', { maxBytes: 100 }));
        check(calls.length === 1);
      });
    }
    await fixture({ '/private': {} }, async (calls) => {
      const result = await transfer('https://127.0.0.1/private', {
        maxBytes: 100, allowPrivateOrigin: 'https://127.0.0.1',
      });
      check(result.size === 7 && !calls[0].lookup);
    });
    const file = path.join(temporary, 'installer.exe');
    const bytes = Buffer.from('verified payload');
    await fixture({ '/file': { chunks: [bytes.subarray(0, 4), bytes.subarray(4)] } }, async () => {
      const result = await transfer('https://storage.example/file', {
        maxBytes: bytes.length, expectedSize: bytes.length, destination: file,
      });
      check(result.size === bytes.length && !result.buffer);
      check(await verifyFile(file, sha512(bytes), bytes.length));
      check(!await verifyFile(file, sha512(Buffer.from('wrong')), bytes.length));
      check(!await verifyFile(file, sha512(bytes), bytes.length - 1));
      await assert.rejects(transfer('https://storage.example/file', { maxBytes: 50, destination: file }), /EEXIST/);
      check(fs.readFileSync(file).equals(bytes));
    });
    fs.unlinkSync(file);
    check(!await verifyFile(temporary, sha512(bytes)), 'directories are not installers');

    // Replace the checked path before open with an identical-byte different file.
    // A checksum alone cannot establish that the opened object was the checked one.
    fs.writeFileSync(file, bytes);
    const originalOpen = fs.promises.open;
    const backup = path.join(temporary, 'verified-original.exe');
    let swapped = false;
    fs.promises.open = async (target, ...args) => {
      if (target === file && !swapped) {
        swapped = true;
        fs.renameSync(file, backup);
        fs.writeFileSync(file, bytes);
      }
      return originalOpen(target, ...args);
    };
    try { check(!await verifyFile(file, sha512(bytes), bytes.length)); }
    finally {
      fs.promises.open = originalOpen;
      fs.unlinkSync(file);
      fs.renameSync(backup, file);
    }

    const link = path.join(temporary, 'linked-installer.exe');
    try {
      fs.symlinkSync(file, link, 'file');
      check(!await verifyFile(link, sha512(bytes), bytes.length));
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    } finally { try { fs.unlinkSync(link); } catch { /* OS may refuse creating links */ } }

    // A stalled descriptor must release the caller's install gate on a deadline and
    // still close the opened handle. The mock models a blocked network filesystem.
    let closed = 0;
    fs.promises.open = async (...args) => {
      const handle = await originalOpen(...args);
      const close = handle.close.bind(handle);
      handle.close = async () => { closed++; return close(); };
      handle.createReadStream = ({ signal }) => {
        const stream = new Readable({ read() {} });
        signal.addEventListener('abort', () => stream.destroy(signal.reason), { once: true });
        return stream;
      };
      return handle;
    };
    try {
      await assert.rejects(verifyFile(file, sha512(bytes), bytes.length, { timeoutMs: 25 }), /time limit/);
      await new Promise((resolve) => setImmediate(resolve));
      check(closed === 1);
    } finally { fs.promises.open = originalOpen; }
    fs.unlinkSync(file);
    await fixture({ '/large': { chunks: [Buffer.alloc(80), Buffer.alloc(80)] } }, async () => {
      await assert.rejects(transfer('https://storage.example/large', { maxBytes: 100, destination: file }), /exceeded/);
      check(!fs.existsSync(file));
    });
    await fixture({ '/small': { chunks: [Buffer.alloc(5)] } }, async () => {
      await assert.rejects(transfer('https://storage.example/small', {
        maxBytes: 10, expectedSize: 10, destination: file,
      }), /size mismatch/);
      check(!fs.existsSync(file));
    });
    await fixture({ '/stall': { stall: true } }, async () => {
      const started = performance.now();
      await assert.rejects(transfer('https://storage.example/stall', {
        maxBytes: 10, destination: file, totalTimeoutMs: 40,
      }), /time limit/);
      check(performance.now() - started < 1500 && !fs.existsSync(file));
    });
    await fixture({ '/broken': { status: 302, headers: { location: 'https://[' } } }, async () => {
      await assert.rejects(transfer('https://registry.example/broken', { maxBytes: 100 }));
      passed++;
    });
    await fixture({ '/denied': { status: 403, chunks: [Buffer.from('blocked IP address or country'), Buffer.alloc(8000)] } }, async () => {
      await assert.rejects(transfer('https://registry.example/denied', { maxBytes: 100 }), /HTTP 403 - blocked/);
      passed++;
    });
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const size = 32 * 1024 * 1024;
    let peak = process.memoryUsage().external;
    const before = peak;
    async function* chunks() {
      for (let n = 0; n < size / chunk.length; n++) {
        peak = Math.max(peak, process.memoryUsage().external);
        yield chunk;
      }
    }
    await fixture({ '/stream': { chunks: chunks() } }, async () => {
      await transfer('https://storage.example/stream', { maxBytes: size, destination: file, expectedSize: size });
      check(fs.statSync(file).size === size);
      check(peak - before < 8 * 1024 * 1024);
    });
    console.log(`bounded HTTP: ${passed} passed; 32 MiB streamed, external-memory growth ${Math.round((peak - before) / 1024)} KiB`);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
})().catch((error) => { console.error(error.stack); process.exitCode = 1; });
