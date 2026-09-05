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

function boundedLiveJsonlRecords() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-usage-records-'));
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = temp;
  process.env.HOME = temp;
  const now = Date.now();
  const repo = path.join(temp, 'repo');
  const from = now - 36 * 3600e3;
  const reset = { resetDow: new Date(from).getDay(), resetMin: 0 };
  const modules = ['../src/main/claude-usage', '../src/main/codex-usage'];
  try {
    for (const [index, name] of modules.entries()) {
      delete require.cache[require.resolve(name)];
      const usage = require(name);
      const dir = index ? path.join(temp, '.codex', 'sessions', '2026', '09', '05') :
        path.join(temp, '.claude', 'projects', usage.slugFor(repo));
      fs.mkdirSync(dir, { recursive: true });
      const meta = index ? JSON.stringify({ type: 'session_meta', payload: { cwd: repo } }) + '\n' : '';
      const event = (id, tokens, bytes = 0) => {
        const data = index ? { timestamp: new Date(now).toISOString(), type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: tokens } } }, padding: '' } :
          { timestamp: new Date(now).toISOString(), cwd: repo,
            message: { id, usage: { input_tokens: tokens } }, padding: '' };
        if (bytes) data.padding = 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(data)));
        return JSON.stringify(data);
      };
      const scan = () => index ? usage.forRepo(repo, from, now) : usage.forRepo(repo, reset);
      const finish = () => {
        let result;
        for (let pass = 0; pass < 20; pass++) {
          result = scan();
          if (!result.partial) return result;
        }
        assert.fail(name + ' did not finish its bounded scan');
      };
      const file = path.join(dir, 'live.jsonl');
      const pending = event('pending', 20);
      fs.writeFileSync(file, meta + event('first', 10) + '\n' + pending.slice(0, 73));
      assert.strictEqual(finish().week.fresh, 10, name + ' must ignore an initially partial EOF');
      fs.appendFileSync(file, pending.slice(73) + '\n');
      assert.strictEqual(finish().week.fresh, 30, name + ' must recover the completed initial EOF');
      fs.writeFileSync(path.join(dir, 'no-newline.jsonl'), meta + event('complete', 40));
      assert.strictEqual(finish().week.fresh, 70, name + ' must retain complete JSON without a final newline');
      fs.appendFileSync(path.join(dir, 'no-newline.jsonl'), '\n');
      assert.strictEqual(finish().week.fresh, 70, name + ' must not recount that final record');

      const hugeFile = path.join(dir, 'huge.jsonl');
      fs.writeFileSync(hugeFile, meta + event('before', 100) + '\n' +
        event('oversized', 999, 12 * 1024 * 1024) + '\n' +
        event('at-limit', 50, 8 * 1024 * 1024) + '\n' + event('after', 200) + '\n');
      assert.strictEqual(scan().partial, true, name + ' must mark a byte-budget-limited answer partial');
      assert.strictEqual(finish().week.fresh, 420,
        name + ' must skip only the oversized record and count adjacent/exactly-8MiB records once');
      assert.strictEqual(finish().week.fresh, 420, name + ' completed repeated scan must remain stable');

      // Inspect the shared scanner's retained frontier directly: an arbitrarily long line
      // must make progress with <=8 MiB carry, including across several budget resumptions.
      if (!index) {
        const { primeLines } = require('../src/main/usage-file-read');
        const record = { backAtEof: true };
        const fd = fs.openSync(hugeFile, 'r');
        let end = fs.fstatSync(fd).size, calls = 0;
        const accepted = [];
        try {
          while (end) {
            const previousEnd = end;
            end = primeLines(fd, record, end, { cutoff: 0, accept: (text) => {
              accepted.push(JSON.parse(text).message.id); return Infinity;
            } });
            assert.ok(end < previousEnd && ++calls < 10, 'oversized backward line must make bounded progress');
            assert.ok((record.backCarry?.length || 0) <= 8 * 1024 * 1024, 'reverse carry must stay bounded');
          }
        } finally { fs.closeSync(fd); }
        assert.deepStrictEqual(accepted.sort(), ['after', 'at-limit', 'before']);
      }
      fs.appendFileSync(hugeFile, event('append-oversized', 999, 12 * 1024 * 1024) + '\n' + event('appended', 300) + '\n');
      assert.strictEqual(scan().partial, true, name + ' must mark budget-limited forward appends partial too');
      assert.strictEqual(finish().week.fresh, 720,
        name + ' must resume after an oversized appended line and keep the following valid turn');
    }
  } finally {
    for (const name of modules) delete require.cache[require.resolve(name)];
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(temp, { recursive: true, force: true });
  }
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
  boundedLiveJsonlRecords();
  console.log('usage-service tests: ok');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
