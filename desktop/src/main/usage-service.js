'use strict';

/**
 * Async, cached facade around the synchronous AI transcript readers.
 *
 * The renderer asks for the same figures on every repository refresh. Without this layer each
 * request enumerates session directories and reads prompt tails on Electron's main thread.
 * Identical requests now share one worker job and reuse its answer briefly; a partial Codex
 * scan gets a much shorter TTL so its incremental reader can keep making progress.
 */

const path = require('path');
const { Worker } = require('worker_threads');

const DEFAULT_TTL_MS = 15 * 1000;
const PARTIAL_TTL_MS = 1000;
const MAX_CACHE_ENTRIES = 24;
const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;

function repoKey(repo) {
  const raw = String(repo || '');
  if (!raw) return '';
  let normalized = path.resolve(raw);
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

/** Same reset objects with a deterministic order, so property insertion order cannot miss. */
function resetsKey(opts) {
  const resets = opts && opts.resets && typeof opts.resets === 'object' ? opts.resets : {};
  return JSON.stringify(Object.keys(resets).sort().map((id) => {
    const reset = resets[id] && typeof resets[id] === 'object' ? resets[id] : {};
    return [id,
      Number.isFinite(reset.dow) ? reset.dow : null,
      Number.isFinite(reset.min) ? reset.min : null];
  }));
}

/**
 * Connection state is part of the key. Disconnecting an agent must remove its meter at once,
 * even if an answer produced while it was connected is still inside the normal TTL.
 */
function connectionSignature() {
  const { CONNECTORS } = require('./connectors');
  const setup = require('./agent-setup');
  // Health checks belong to the async setup UI (or the usage worker), never to the
  // synchronous cache-key path that runs on every repository/status refresh.
  const node = setup.cachedNodeRuntimeStatus();
  const health = node ? (node.ok ? 'ready:' : 'unavailable:') + node.version : 'unchecked';
  return CONNECTORS.map((connector) => {
    let configured = false, complete = false;
    try {
      const status = setup.configuredStatusOf(connector.id);
      configured = status.configured === true;
      complete = status.complete === true;
    } catch { /* unreadable hooks are not a connection */ }
    return connector.id + ':' + (configured ? '1' : '0') + ':' + (complete ? '1' : '0') + ':' + health;
  }).join('|');
}

function isPartial(value) {
  const connectors = value && Array.isArray(value.connectors) ? value.connectors : [];
  return connectors.some((connector) => connector && connector.partial);
}

/**
 * Small dependency-injected cache core. Keeping it independent of Worker makes its timing and
 * in-flight behaviour deterministic to test without reading a developer's real session logs.
 */
function createUsageCache(options) {
  const cfg = options || {};
  if (typeof cfg.run !== 'function') throw new TypeError('usage cache requires run(repo, opts)');
  const now = typeof cfg.now === 'function' ? cfg.now : Date.now;
  const signature = typeof cfg.connectionSignature === 'function'
    ? cfg.connectionSignature : connectionSignature;
  const ttlMs = Number.isFinite(cfg.ttlMs) ? Math.max(0, cfg.ttlMs) : DEFAULT_TTL_MS;
  const partialTtlMs = Number.isFinite(cfg.partialTtlMs)
    ? Math.max(0, cfg.partialTtlMs) : PARTIAL_TTL_MS;
  const maxEntries = Number.isFinite(cfg.maxEntries)
    ? Math.max(1, Math.floor(cfg.maxEntries)) : MAX_CACHE_ENTRIES;
  const cache = new Map();
  const inFlight = new Map();

  const keyOf = (repo, opts) => [repoKey(repo), resetsKey(opts), String(signature())].join('\u0000');

  function get(repo, opts) {
    const optionsForRun = opts || {};
    const key = keyOf(repo, optionsForRun);
    const cached = cache.get(key);
    if (cached && now() - cached.at < cached.ttl) return Promise.resolve(cached.value);
    if (cached) cache.delete(key);

    const pending = inFlight.get(key);
    if (pending) return pending;

    // Start through a microtask so a synchronous throw becomes a normal rejected Promise and
    // the in-flight entry is installed before the expensive reader can complete.
    const job = Promise.resolve()
      .then(() => cfg.run(repo, optionsForRun))
      .then((value) => {
        cache.delete(key);
        cache.set(key, {
          at: now(),
          ttl: isPartial(value) ? partialTtlMs : ttlMs,
          value,
          repo: repoKey(repo),
        });
        while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
        return value;
      })
      .finally(() => { inFlight.delete(key); });
    inFlight.set(key, job);
    return job;
  }

  function clear(repo) {
    if (repo === undefined || repo === null) {
      cache.clear();
      return;
    }
    const wanted = repoKey(repo);
    for (const [key, entry] of cache) {
      if (entry.repo === wanted) cache.delete(key);
    }
  }

  return { get, clear, _cache: cache, _inFlight: inFlight };
}

/**
 * Persistent worker transport with a watchdog. Dependency injection keeps the failure path
 * testable without hanging a real thread; production uses Node's Worker and an unref'd timer.
 */
function createWorkerTransport(options = {}) {
  const WorkerCtor = options.Worker || Worker;
  const workerFile = options.workerFile || path.join(__dirname, 'usage-worker.js');
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, options.timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  const unrefTimers = options.unrefTimers !== false;
  let worker = null;
  let nextRequestId = 0;
  const requests = new Map();

  const clearRequest = (request) => {
    if (request && request.timer) clearTimeout(request.timer);
  };

  function failWorker(instance, err) {
    if (worker !== instance) return;
    worker = null;
    const error = err instanceof Error ? err : new Error(String(err || 'usage worker stopped'));
    for (const request of requests.values()) {
      clearRequest(request);
      request.reject(error);
    }
    requests.clear();
  }

  function ensureWorker() {
    if (worker) return worker;
    const instance = new WorkerCtor(workerFile);
    worker = instance;
    if (typeof instance.unref === 'function') instance.unref();
    instance.on('message', (message) => {
      const request = requests.get(message && message.id);
      if (!request) return;
      requests.delete(message.id);
      clearRequest(request);
      if (message.ok) request.resolve(message.value);
      else request.reject(new Error(message.error || 'usage worker failed'));
    });
    instance.on('error', (err) => failWorker(instance, err));
    instance.on('exit', (code) => {
      if (code !== 0) failWorker(instance, new Error(`usage worker exited with code ${code}`));
      else failWorker(instance, new Error('usage worker stopped'));
    });
    return instance;
  }

  function request(repo, opts) {
    return new Promise((resolve, reject) => {
      const instance = ensureWorker();
      const id = ++nextRequestId;
      const pending = { resolve, reject, timer: null };
      requests.set(id, pending);
      pending.timer = setTimeout(() => {
        if (!requests.has(id) || worker !== instance) return;
        failWorker(instance, new Error(`usage worker timed out after ${timeoutMs} ms`));
        try {
          const stopped = instance.terminate();
          if (stopped && typeof stopped.catch === 'function') stopped.catch(() => {});
        } catch { /* worker is already gone */ }
      }, timeoutMs);
      if (unrefTimers && pending.timer && typeof pending.timer.unref === 'function') pending.timer.unref();
      try {
        instance.postMessage({
          id,
          repo,
          opts: { resets: opts && opts.resets ? opts.resets : {} },
        });
      } catch (err) {
        failWorker(instance, err);
        try { instance.terminate(); } catch { /* worker is already gone */ }
      }
    });
  }

  function dispose() {
    if (!worker) return Promise.resolve();
    const instance = worker;
    failWorker(instance, new Error('usage service disposed'));
    try {
      return Promise.resolve(instance.terminate()).then(() => undefined, () => undefined);
    } catch {
      return Promise.resolve();
    }
  }

  return { request, dispose, _requests: requests };
}

const transport = createWorkerTransport();
const shared = createUsageCache({ run: transport.request });

function dispose() {
  shared.clear();
  return transport.dispose();
}

module.exports = {
  get: shared.get,
  clear: shared.clear,
  dispose,
  createUsageCache,
  createWorkerTransport,
  DEFAULT_TTL_MS,
  PARTIAL_TTL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
};
