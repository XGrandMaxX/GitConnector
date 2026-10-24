'use strict';

const http = require('http');
const crypto = require('crypto');

// OAuth callbacks stay on an ephemeral IPv4 loopback socket. Neither HTTP bodies
// nor browser-visible pages contain authorization codes, tokens or user data.
async function createLoopback({ state, signal, lifetimeMs = 300000 }) {
  if (!/^[a-f0-9]{64}$/.test(state) || signal?.aborted) throw new Error('ACCOUNT_CANCELLED');
  let result = null, stopped = false, timer;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff', Connection: 'close' }); res.end(text);
    };
    if (stopped || req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + server.address()?.port ||
        req.url.length > 4096 || !req.url.startsWith('/?')) return reply(404, 'Not found.');
    let url; try { url = new URL(req.url, 'http://' + req.headers.host); } catch { return reply(400, 'Invalid request.'); }
    const supplied = url.searchParams.getAll('state');
    if (url.pathname !== '/' || supplied.length !== 1 || !/^[a-f0-9]{64}$/.test(supplied[0]) ||
        !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(supplied[0]))) return reply(403, 'Invalid confirmation.');
    const codes = url.searchParams.getAll('code'), errors = url.searchParams.getAll('error');
    if (result || codes.length > 1 || errors.length > 1 || codes.length && errors.length ||
        !errors.length && (codes.length !== 1 || !/^[\x21-\x7e]{8,2048}$/.test(codes[0]))) return reply(400, 'Invalid confirmation.');
    result = errors.length ? { error: 'DENIED' } : { code: codes[0] };
    res.once('finish', stop);
    reply(200, errors.length ? 'GitConnector sign-in was declined. You can return to the application.'
      : 'GitConnector: browser confirmation received. Return to the application to finish verification.');
  });
  function stop() {
    if (stopped) return; stopped = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
    server.close(); server.closeIdleConnections(); for (const socket of sockets) socket.destroy();
  }
  function abort() { result = { error: 'CANCELLED' }; stop(); }
  server.maxConnections = 8; server.maxHeadersCount = 32; server.headersTimeout = 5000; server.requestTimeout = 5000;
  server.on('connection', socket => { sockets.add(socket); socket.setTimeout(5000, () => socket.destroy()); socket.once('close', () => sockets.delete(socket)); });
  server.on('clientError', (_, socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    const error = () => { stop(); reject(new Error('ACCOUNT_CALLBACK')); };
    server.once('error', error);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', error); resolve(); });
  });
  server.on('error', () => { result = { error: 'CALLBACK' }; stop(); });
  const address = server.address();
  if (signal?.aborted) { abort(); throw new Error('ACCOUNT_CANCELLED'); }
  signal?.addEventListener('abort', abort, { once: true });
  timer = setTimeout(() => { result = { error: 'EXPIRED' }; stop(); }, lifetimeMs); timer.unref();
  return { redirectUri: 'http://127.0.0.1:' + address.port + '/', take() { const value = result; if (value?.code) result = { error: 'EXPIRED' }; return value; },
    close() { result = null; stop(); } };
}
module.exports = { createLoopback };
