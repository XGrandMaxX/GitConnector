'use strict';

// Untrusted HTTP bodies must have both a byte ceiling and a wall-clock deadline.
// Installers stream to disk; small metadata is the only data buffered in memory.
const https = require('https');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

function secureUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Only credential-free HTTPS downloads are allowed');
  }
  return url;
}

function publicAddress(address) {
  const ip = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIP(tail) === 4) return publicAddress(tail);
    const words = tail.split(':');
    if (words.length !== 2 || !words.every((x) => /^[0-9a-f]{1,4}$/.test(x))) return false;
    const n = words.map((x) => parseInt(x, 16));
    return publicAddress(`${n[0] >> 8}.${n[0] & 255}.${n[1] >> 8}.${n[1] & 255}`);
  }
  if (net.isIP(ip) === 6) {
    // Global unicast only. Loopback, link-local, ULA, multicast and IPv4
    // transition ranges must not turn an avatar redirect into a LAN probe.
    return /^[23]/.test(ip) && !/^2002:/.test(ip) && !/^2001:(?:0{1,4}:|:|db8:)/.test(ip);
  }
  if (net.isIP(ip) !== 4) return false;
  const [a, b] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)));
}

function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some((entry) => !publicAddress(entry.address))) {
      return callback(new Error('Download address is not publicly routable'));
    }
    if (options && options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

async function transfer(urlValue, options = {}) {
  const initial = secureUrl(urlValue);
  const maxBytes = options.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Download needs a byte limit');
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('Download exceeded its time limit')),
    options.totalTimeoutMs || 60000);
  let output;
  let outputCreated = false;
  try {
    if (options.destination) {
      // The caller supplies a new file in its own private temporary directory.
      const fd = await fs.promises.open(options.destination, 'wx', 0o600);
      outputCreated = true;
      output = fd.createWriteStream();
      // pipeline() attaches its listener once headers arrive; handle early disk errors too.
      output.on('error', (error) => controller.abort(error));
    }
    async function visit(url, depth) {
      if (depth > 5) throw new Error('Too many download redirects');
      if (controller.signal.aborted) throw controller.signal.reason;
      const privateAllowed = options.allowPrivateOrigin === url.origin;
      const literal = url.hostname.replace(/^\[|\]$/g, '');
      if (!privateAllowed && net.isIP(literal) && !publicAddress(literal)) {
        throw new Error('Download address is not publicly routable');
      }
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          if (error) reject(error); else resolve(value);
        };
        const request = https.get(url, {
          // Never forward an application credential to a redirect target, even if
          // a later redirect returns to the original host.
          headers: depth === 0 ? { ...options.headers } : {},
          signal: controller.signal,
          ...(privateAllowed ? {} : { lookup: publicLookup }),
        }, async (response) => {
          response.on('error', (error) => finish(error));
          try {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
              const next = secureUrl(new URL(response.headers.location, url));
              // Do not drain an arbitrarily long redirect body or hold its socket open.
              response.destroy();
              finish(null, await visit(next, depth + 1));
              return;
            }
            if (response.statusCode !== 200) {
              const code = response.statusCode;
              const preview = [];
              let bytes = 0;
              for await (const chunk of response) {
                const kept = chunk.subarray(0, 4096 - bytes);
                preview.push(kept);
                bytes += kept.length;
                if (bytes >= 4096) break;
              }
              const blocked = /blocked IP address or country/i.test(Buffer.concat(preview, bytes).toString('utf8'));
              throw new Error(`HTTP ${code}${blocked ? ' - blocked IP address or country' : ''}`);
            }
            const declared = Number(response.headers['content-length']);
            if (Number.isFinite(declared) && declared > maxBytes) {
              response.destroy();
              throw new Error(`Download exceeded ${maxBytes} bytes`);
            }
            let size = 0;
            const chunks = [];
            if (output) {
              const limit = new Transform({ transform(chunk, _encoding, callback) {
                size += chunk.length;
                callback(size > maxBytes ? new Error(`Download exceeded ${maxBytes} bytes`) : null, chunk);
              } });
              await pipeline(response, limit, output, { signal: controller.signal });
            } else {
              for await (const chunk of response) {
                size += chunk.length;
                if (size > maxBytes) throw new Error(`Download exceeded ${maxBytes} bytes`);
                chunks.push(chunk);
              }
            }
            if (options.expectedSize && size !== options.expectedSize) throw new Error('Download size mismatch');
            finish(null, { size, type: String(response.headers['content-type'] || '').split(';')[0],
              ...(output ? {} : { buffer: Buffer.concat(chunks, size) }) });
          } catch (error) {
            response.destroy();
            finish(error);
          }
        });
        request.on('error', (error) => finish(error));
        request.setTimeout(options.timeoutMs || 15000, () => request.destroy(new Error('Download timed out while idle')));
      });
    }
    return await visit(initial, 0);
  } catch (error) {
    controller.abort(error);
    if (output) {
      const closed = output.closed ? Promise.resolve() : new Promise((resolve) => output.once('close', resolve));
      output.destroy();
      await closed;
    }
    if (outputCreated) await fs.promises.unlink(options.destination).catch(() => {});
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}

module.exports = { transfer, secureUrl, publicAddress };
