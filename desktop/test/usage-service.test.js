'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createUsageCache, createWorkerTransport } = require('../src/main/usage-service');

async function cacheBehaviour() {
  let clock = 100;
  let connected = 'claude:1|codex:1';
  let calls = 0;
  const releases = [];
  const cache = createUsageCache({
    now: () => clock,
    connectionSignature: () => connected,
    ttlMs: 1000,
    partialTtlMs: 100,
    run: () => {
      calls++;
      return new Promise((resolve) => releases.push(resolve));
    },
  });
  const options = { resets: { codex: { min: 20, dow: 2 }, claude: { dow: 3, min: 30 } } };

  const first = cache.get('C:\\work\\repo', options);
  const duplicate = cache.get('C:\\work\\repo', options);
  assert.strictEqual(first, duplicate, 'identical in-flight reads must share one Promise');
  await Promise.resolve();
  assert.strictEqual(calls, 1, 'identical in-flight reads must launch once');
  const answer = { connectors: [{ id: 'claude', partial: false }] };
  releases.shift()(answer);
  assert.deepStrictEqual(await Promise.all([first, duplicate]), [answer, answer]);

  // Connector object insertion order is not meaningful and must not fragment the cache.
  const reordered = { resets: { claude: { min: 30, dow: 3 }, codex: { dow: 2, min: 20 } } };
  assert.strictEqual(await cache.get('C:\\work\\repo', reordered), answer);
  assert.strictEqual(calls, 1, 'a fresh cached answer must not rescan logs');

  clock += 1000;
  const expired = cache.get('C:\\work\\repo', options);
  await Promise.resolve();
  assert.strictEqual(calls, 2, 'the normal TTL must eventually refresh usage');
  releases.shift()(answer);
  await expired;

  connected = 'claude:1|codex:0';
  const disconnected = cache.get('C:\\work\\repo', options);
  await Promise.resolve();
  assert.strictEqual(calls, 3, 'connection changes must bypass an otherwise fresh answer');
  releases.shift()({ connectors: [{ id: 'claude', partial: false }] });
  await disconnected;

  const changedReset = cache.get('C:\\work\\repo', { resets: { claude: { dow: 4, min: 30 } } });
  await Promise.resolve();
  assert.strictEqual(calls, 4, 'a reset-window change must use a different cache entry');
  releases.shift()(answer);
  await changedReset;

  let partialClock = 0;
  let partialCalls = 0;
  const partial = createUsageCache({
    now: () => partialClock,
    connectionSignature: () => 'codex:1',
    ttlMs: 1000,
    partialTtlMs: 100,
    run: async () => {
      partialCalls++;
      return { connectors: [{ id: 'codex', partial: true }] };
    },
  });
  await partial.get('repo', {});
  partialClock = 99;
  await partial.get('repo', {});
  assert.strictEqual(partialCalls, 1, 'a partial answer still deduplicates rapid refreshes');
  partialClock = 100;
  await partial.get('repo', {});
  assert.strictEqual(partialCalls, 2, 'a partial scan must resume before the normal TTL');
}

async function workerTransport() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-usage-worker-'));
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = temp;
  process.env.HOME = temp;
  const service = require('../src/main/usage-service');
  try {
    const answer = await service.get(path.join(temp, 'repo'), { resets: {} });
    assert.deepStrictEqual(answer, { connectors: [] },
      'the persistent worker must return a structured-cloneable usage payload');
  } finally {
    await service.dispose();
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function workerWatchdog() {
  const instances = [];
  class SilentWorker extends EventEmitter {
    constructor() { super(); this.terminated = 0; instances.push(this); }
    unref() {}
    postMessage() { /* deliberately never replies */ }
    terminate() { this.terminated++; return Promise.resolve(0); }
  }
  const transport = createWorkerTransport({ Worker: SilentWorker, timeoutMs: 10, unrefTimers: false });
  const cache = createUsageCache({
    run: transport.request,
    connectionSignature: () => 'claude:1',
  });
  await assert.rejects(cache.get('repo', {}), /timed out/,
    'a stuck worker request must reject instead of poisoning the key forever');
  assert.strictEqual(cache._inFlight.size, 0, 'a timed-out cache job must clear in-flight state');
  assert.strictEqual(transport._requests.size, 0, 'a timed-out worker must release pending requests');
  assert.strictEqual(instances.length, 1);
  assert.strictEqual(instances[0].terminated, 1, 'the stuck worker must be terminated');
  await assert.rejects(cache.get('repo', {}), /timed out/);
  assert.strictEqual(instances.length, 2, 'the next request must get a fresh worker');
  await transport.dispose();
}

function resetWindowExpansion() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-usage-reset-'));
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = temp;
  process.env.HOME = temp;
  const now = Date.now();
  const repo = path.join(temp, 'repo');
  const at = (age) => new Date(now - age).toISOString();
  try {
    delete require.cache[require.resolve('../src/main/claude-usage')];
    const claude = require('../src/main/claude-usage');
    const cdir = path.join(temp, '.claude', 'projects', claude.slugFor(repo));
    fs.mkdirSync(cdir, { recursive: true });
    const cl = (age, tokens) => JSON.stringify({
      timestamp: at(age), cwd: repo,
      message: { id: 'c-' + age, usage: { input_tokens: tokens, output_tokens: 0 } },
    }) + '\n';
    // The old turn sits beyond Claude's 2 MB backwards chunk. The middle turn makes the
    // narrow scan stop before reaching it; widening must therefore restart the file.
    fs.writeFileSync(path.join(cdir, 'wide.jsonl'),
      cl(4 * 3600e3, 500) + 'x'.repeat(2 * 1024 * 1024 + 1024) + '\n' +
      cl(2 * 3600e3, 300) + cl(30 * 60e3, 100));
    const resetAt = (age) => {
      const d = new Date(now - age);
      return { resetDow: d.getDay(), resetMin: d.getHours() * 60 + d.getMinutes() };
    };
    assert.strictEqual(claude.forRepo(repo, resetAt(3600e3)).week.fresh, 100);
    assert.strictEqual(claude.forRepo(repo, resetAt(5 * 3600e3)).week.fresh, 900,
      'widening Claude reset must include data before the old scan frontier');

    delete require.cache[require.resolve('../src/main/codex-usage')];
    const codex = require('../src/main/codex-usage');
    const day = path.join(temp, '.codex', 'sessions', '2026', '08', '20');
    fs.mkdirSync(day, { recursive: true });
    const meta = JSON.stringify({ timestamp: at(5 * 3600e3), type: 'session_meta', payload: { cwd: repo } }) + '\n';
    const cx = (age, tokens) => JSON.stringify({
      timestamp: at(age), type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0 },
      } },
    }) + '\n';
    fs.writeFileSync(path.join(day, 'wide.jsonl'), meta + cx(4 * 3600e3, 500) +
      'x'.repeat(1024 * 1024 + 1024) + '\n' + cx(2 * 3600e3, 400) + cx(30 * 60e3, 100));
    const complete = (from) => {
      let value;
      for (let i = 0; i < 20; i++) {
        value = codex.forRepo(repo, from, now);
        if (!value.partial) return value;
      }
      return value;
    };
    assert.strictEqual(complete(now - 3600e3).week.fresh, 100);
    assert.strictEqual(complete(now - 5 * 3600e3).week.fresh, 1000,
      'widening Codex reset must include data before the old scan frontier');
  } finally {
    delete require.cache[require.resolve('../src/main/claude-usage')];
    delete require.cache[require.resolve('../src/main/codex-usage')];
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function codexDeadlineResumesBoundaryRecord() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-usage-deadline-'));
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  const realDateNow = Date.now;
  process.env.USERPROFILE = temp;
  process.env.HOME = temp;
  const now = realDateNow();
  const repo = path.join(temp, 'repo');
  try {
    delete require.cache[require.resolve('../src/main/codex-usage')];
    const codex = require('../src/main/codex-usage');
    const day = path.join(temp, '.codex', 'sessions', '2026', '08', '20');
    fs.mkdirSync(day, { recursive: true });
    const at = (minutes) => new Date(now - minutes * 60e3).toISOString();
    const event = (minutes, tokens) => JSON.stringify({
      timestamp: at(minutes), type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 0 },
      } },
    }) + '\n';
    const meta = JSON.stringify({
      timestamp: at(60), type: 'session_meta', payload: { cwd: repo },
    }) + '\n';
    // Every 700 KiB line crosses at least one 1 MiB reverse-chunk frontier.  In particular,
    // the first chunk leaves a non-empty carry, which used to disable all later deadline
    // checks and scan the entire file in one worker request.
    const padding = (label) => label + '-'.repeat(700 * 1024) + '\n';
    fs.writeFileSync(path.join(day, 'deadline.jsonl'), meta +
      event(50, 10) + padding('a') + event(40, 20) + padding('b') +
      event(30, 30) + padding('c') + event(20, 40) + padding('d'));

    const oneChunkClock = () => {
      let calls = 0;
      Date.now = () => (++calls <= 3 ? 1000 : 2000);
    };
    oneChunkClock();
    let value = codex.forRepo(repo, now - 2 * 3600e3, now);
    assert.strictEqual(value.partial, true,
      'a reverse scan must yield after its first chunk even with a boundary carry');

    let passes = 1;
    while (value.partial && passes < 20) {
      oneChunkClock();
      value = codex.forRepo(repo, now - 2 * 3600e3, now);
      passes++;
    }
    assert.ok(passes > 1 && passes < 20, 'short passes must eventually finish the same file');
    assert.strictEqual(value.partial, false);
    assert.strictEqual(value.week.fresh, 100,
      'resumed boundary records must be counted exactly once without gaps or duplicates');
  } finally {
    Date.now = realDateNow;
    delete require.cache[require.resolve('../src/main/codex-usage')];
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function countReads(fn) {
  const original = fs.readSync;
  let reads = 0;
  fs.readSync = function countedRead() {
    reads++;
    return original.apply(this, arguments);
  };
  try { fn(); } finally { fs.readSync = original; }
  return reads;
}

function promptTailMtimeCache() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-usage-cache-'));
  try {
    const claude = require('../src/main/claude-usage');
    const claudeFile = path.join(temp, 'claude.jsonl');
    const claudeTurn = (at, text, fresh) => [
      JSON.stringify({ type: 'user', timestamp: at, message: { content: text } }),
      JSON.stringify({ type: 'assistant', timestamp: at, message: {
        id: 'reply-' + text, usage: { input_tokens: fresh, output_tokens: 0 },
      } }),
    ].join('\n') + '\n';
    fs.writeFileSync(claudeFile, claudeTurn('2026-08-20T10:00:00.000Z', 'first', 10));
    assert.strictEqual(claude.recentPrompts([claudeFile], 3)[0].text, 'first');
    assert.strictEqual(countReads(() => claude.recentPrompts([claudeFile], 3)), 0,
      'an unchanged Claude transcript tail must come from the stat cache');
    fs.appendFileSync(claudeFile, claudeTurn('2026-08-20T10:01:00.000Z', 'second', 20));
    assert.ok(countReads(() => {
      assert.strictEqual(claude.recentPrompts([claudeFile], 3)[0].text, 'second');
    }) > 0, 'an appended Claude transcript must invalidate the tail cache');

    const codex = require('../src/main/codex-usage');
    const codexFile = path.join(temp, 'codex.jsonl');
    const codexTurn = (at, text, fresh) => [
      JSON.stringify({ type: 'event_msg', timestamp: at,
        payload: { type: 'user_message', message: text } }),
      JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: fresh, cached_input_tokens: 0, output_tokens: 0 },
      } } }),
    ].join('\n') + '\n';
    fs.writeFileSync(codexFile, codexTurn('2026-08-20T10:00:00.000Z', 'first codex', 10));
    assert.strictEqual(codex.recentPrompts([codexFile], 3)[0].text, 'first codex');
    assert.strictEqual(countReads(() => codex.recentPrompts([codexFile], 3)), 0,
      'an unchanged Codex rollout tail must come from the stat cache');
    fs.appendFileSync(codexFile, codexTurn('2026-08-20T10:01:00.000Z', 'second codex', 20));
    assert.ok(countReads(() => {
      assert.strictEqual(codex.recentPrompts([codexFile], 3)[0].text, 'second codex');
    }) > 0, 'an appended Codex rollout must invalidate the tail cache');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

(async () => {
  await cacheBehaviour();
  await workerTransport();
  await workerWatchdog();
  promptTailMtimeCache();
  codexDeadlineResumesBoundaryRecord();
  resetWindowExpansion();
  console.log('usage-service tests: ok');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
