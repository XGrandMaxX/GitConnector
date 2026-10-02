'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { createDiagnostics } = require('../src/main/agent-diagnostics');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-integration-check-'));
const bin = path.join(root, 'bin'), engine = path.join(root, 'engine'), configPath = path.join(root, 'hooks.json');
fs.mkdirSync(bin); fs.mkdirSync(engine);
const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'node "engine/hook-sessionstart.js"' }] }] };
let calls = 0, complete = true, configured = true, nodeOk = true, brokenProgram = false;
const setup = { expectedHooks: () => hooks, statusOfAsync: async () => ({ configured, complete,
  configPath, engineDir: engine, node: { ok: nodeOk } }) };
const env = { ...process.env, PATH: bin, OPENAI_API_KEY: 'fixture-secret', GITLAB_DIST_TOKEN: 'fixture-token' };
const exec = (file, args, options, done) => {
  calls++;
  assert.equal(options.windowsHide, true); assert.equal(options.timeout, 3000);
  assert(options.maxBuffer <= 16384);
  assert(!options.env.OPENAI_API_KEY && !options.env.GITLAB_DIST_TOKEN && !options.env.NODE_OPTIONS);
  assert(!options.shell);
  if (args.at(-1) === '--version') return setImmediate(() => done(brokenProgram ? new Error('broken') : null, 'fixture 1.0'));
  return execFile(process.execPath, args, options, done);
};
const diagnostics = createDiagnostics({ setup, exec, env, home: root, platform: 'linux' });
let passed = 0;
const check = (value, message) => { assert(value, message); passed++; };
(async () => {
  fs.mkdirSync(path.join(root, '.codex'));
  check((await diagnostics.check('codex')).code === 'programMissing' && calls === 0,
    'a leftover settings folder does not pretend Codex is installed');
  check((await diagnostics.check('../../anything')).code === 'unknownAgent' && calls === 0,
    'unknown renderer IDs cannot choose executable paths');
  fs.writeFileSync(path.join(bin, 'codex'), 'fixture');
  check((await diagnostics.check('codex')).code === 'notConnected', 'program without config is not connected');
  fs.writeFileSync(configPath, JSON.stringify({ hooks }));
  complete = false;
  check((await diagnostics.check('codex')).code === 'hooksIncomplete', 'incomplete hooks are actionable');
  complete = true; nodeOk = false;
  check((await diagnostics.check('codex')).code === 'nodeMissing', 'missing Node is reported');
  nodeOk = true;
  check((await diagnostics.check('codex')).code === 'engineInvalid', 'missing engine does not pass');
  for (const name of ['sessionstart', 'pretooluse', 'posttooluse', 'stop']) {
    fs.writeFileSync(path.join(engine, 'hook-' + name + '.js'), "'use strict';\n");
  }
  const before = fs.readFileSync(configPath, 'utf8');
  const first = diagnostics.check('codex'), duplicate = diagnostics.check('codex');
  check(first === duplicate, 'repeated checks coalesce into one bounded job');
  const ready = await first;
  check(ready.ok && ready.localOnly && ready.trustReview && ready.checks.join(',') === 'program,node,hooks,engine',
    'actual Node checks engine, reports local scope and Codex trust limitation');
  check(fs.readFileSync(configPath, 'utf8') === before, 'checking never rewrites hooks');
  fs.writeFileSync(path.join(engine, 'hook-stop.js'), 'syntax is } broken');
  check((await diagnostics.check('codex')).code === 'engineInvalid', 'actual Node catches engine syntax errors');
  fs.writeFileSync(configPath, '{broken');
  check((await diagnostics.check('codex')).code === 'configInvalid', 'invalid JSON stays untouched');
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'elsewhere' }] }] } }));
  check((await diagnostics.check('codex')).code === 'hookPathMismatch', 'stale engine paths are detected');
  brokenProgram = true;
  check((await diagnostics.check('codex')).code === 'programBroken', 'an installed but broken program does not pass');
  // A subsequent request runs again: successes/errors do not stick forever in a cache.
  brokenProgram = false; configured = false;
  check((await diagnostics.check('codex')).code === 'notConnected', 'completed jobs leave the in-flight map');
  const desktopApp = path.join(root, 'Programs', 'ChatGPT', 'ChatGPT.exe');
  fs.mkdirSync(path.dirname(desktopApp), { recursive: true }); fs.writeFileSync(desktopApp, 'fixture');
  const desktop = createDiagnostics({ setup, exec, env: { ...env, LOCALAPPDATA: root }, home: root, platform: 'win32' });
  check((await desktop.check('codex')).code === 'notConnected', 'Codex in the ChatGPT desktop app does not require a separate CLI');
  const packageRoot = path.join(root, 'store-app');
  fs.mkdirSync(path.join(packageRoot, 'app'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'app', 'Codex.exe'), 'fixture');
  const packaged = createDiagnostics({ setup, exec: (file, args, options, callback) => {
    if (file.endsWith('powershell.exe')) return setImmediate(() => callback(null, packageRoot + '\n'));
    return exec(file, args, options, callback);
  }, env: { ...env, LOCALAPPDATA: path.join(root, 'not-installed-here') }, home: root, platform: 'win32' });
  check((await packaged.check('codex')).code === 'notConnected', 'Microsoft Store package metadata is real installation evidence');
  const unavailable = createDiagnostics({ setup, exec: (_file, _args, _options, callback) =>
    setImmediate(() => callback(new Error('denied'), '')), env: { ...env, LOCALAPPDATA: '' }, home: root, platform: 'win32' });
  check((await unavailable.check('codex')).code === 'detectionFailed', 'blocked metadata discovery is not falsely reported as not installed');
  let releaseCheck;
  const waiting = createDiagnostics({setup:{...setup,statusOfAsync: () => new Promise(resolve => {releaseCheck=resolve;})},
    exec, env, home:root, platform:'linux', timeoutMs:30});
  const timeout = waiting.check('codex');
  check((await timeout).code === 'checkTimeout', 'entire check has a bounded deadline, not only individual commands');
  check(waiting.check('codex') === timeout, 'timed-out outstanding work does not accumulate on repeated clicks');
  releaseCheck({configured,complete,configPath,engineDir:engine,node:{ok:true}});
  await new Promise(resolve => setImmediate(resolve));
  console.log(`ALL PASS: integration diagnostics ${passed} checks; real Node engine probe, bounded, read-only`);
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
