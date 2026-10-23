'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-agent-runtime-'));
const originalLoad = Module._load;
const originalHomedir = os.homedir;
const originalNow = Date.now;
const envKeys = ['PATH', 'NODE_OPTIONS', 'GITLAB_DIST_TOKEN', 'GITLAB_DIST_READ_TOKEN'];
const beforeEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const callbacks = [];
let syncCalls = 0, asyncCalls = 0, version = 'v24.15.0\n', passed = 0;
function check(value, message) { assert(value, message); passed++; }
function probeOptions(command, argv, options) {
  assert.equal(command, 'node'); assert.deepEqual(argv, ['--version']);
  assert.equal(options.timeout, 3000); assert.equal(options.maxBuffer, 4096);
  assert.equal(options.windowsHide, true);
  assert(!Object.keys(options.env).some((key) => /^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)));
}
Module._load = function (request, parent, isMain) {
  if (request === 'child_process' && parent?.filename.endsWith(path.sep + 'agent-setup.js')) {
    return {
      spawnSync: (command, argv, options) => {
        probeOptions(command, argv, options); syncCalls++;
        return { status: version ? 0 : 1, stdout: version };
      },
      execFile: (command, argv, options, callback) => {
        probeOptions(command, argv, options); asyncCalls++; callbacks.push(callback);
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
os.homedir = () => temporary;
process.env.GITLAB_DIST_TOKEN = 'fixture-private-release';
process.env.GITLAB_DIST_READ_TOKEN = 'fixture-read-release';
const fresh = () => {
  delete require.cache[require.resolve('../src/main/agent-setup')];
  return require('../src/main/agent-setup');
};
const configPath = (id) => path.join(temporary, '.' + id, id === 'claude' ? 'settings.json' : 'hooks.json');
function writeHooks(id, complete = true) {
  const names = { SessionStart: 'sessionstart', PreToolUse: 'pretooluse', PostToolUse: 'posttooluse', Stop: 'stop' };
  const hooks = {};
  for (const [event, script] of Object.entries(names)) {
    if (!complete && event !== 'Stop') continue;
    hooks[event] = [{ matcher: 'apply_patch|Edit|Write', hooks: [{ type: 'command',
      command: `node "gitconnector-engine/hook-${script}.js"` }] }];
  }
  fs.mkdirSync(path.dirname(configPath(id)), { recursive: true });
  fs.writeFileSync(configPath(id), JSON.stringify({ theme: 'preserved', hooks }));
}

(async () => {
  fresh();
  check(require('../src/main/connectors').usageAll(temporary, {}).connectors.length === 0 &&
    syncCalls === 0 && asyncCalls === 0,
    'disconnected usage readers do not probe an external Node runtime');
  for (const id of ['claude', 'codex']) writeHooks(id);
  const engine = path.join(temporary, '.claude', 'gitconnector-engine');
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(path.join(engine, 'VERSION'), require('../package.json').version);
  let setup = fresh();
  check(setup.refreshEngine().refreshed === true && syncCalls === 0 && asyncCalls === 0,
    'startup repairs missing scripts even when the version stamp matches, without executing Node');
  check(setup.refreshEngine().reason === 'current' && syncCalls === 0 && asyncCalls === 0,
    'an intact same-version engine remains current without executing Node');

  const { createUsageCache } = require('../src/main/usage-service');
  let usageReads = 0;
  const usage = createUsageCache({ run: async () => { usageReads++; return { connectors: [] }; } });
  await usage.get(temporary, {}); await usage.get(temporary, {});
  check(usageReads === 1 && syncCalls === 0 && asyncCalls === 0,
    'repeated usage cache-key checks must not execute Node');
  writeHooks('codex', false);
  await usage.get(temporary, {});
  check(usageReads === 2 && syncCalls === 0,
    'changed hook completeness invalidates usage immediately without a process');
  writeHooks('codex');

  check(setup.statusAll().every((status) => status.installed) && syncCalls === 1,
    'both connector statuses share one actual Node probe');
  for (let i = 0; i < 10; i++) { setup.statusOf('claude'); setup.statusAll(); }
  check(syncCalls === 1, 'repeated status reads reuse bounded cached runtime health');
  process.env.PATH = (beforeEnv.PATH || '') + path.delimiter + path.join(temporary, 'new-node');
  setup.statusAll();
  check(syncCalls === 2, 'PATH changes invalidate the runtime cache');
  process.env.NODE_OPTIONS = '--trace-warnings';
  setup.statusAll();
  check(syncCalls === 3, 'Node environment changes invalidate the runtime cache');
  const clock = originalNow() + 61000;
  Date.now = () => clock;
  setup.statusAll();
  check(syncCalls === 4, 'runtime cache expires rather than retaining stale health indefinitely');

  version = 'v16.20.0\n';
  const priorConfig = fs.readFileSync(configPath('codex'));
  check(setup.installFor('codex').ok === false && syncCalls === 5 &&
    fs.readFileSync(configPath('codex')).equals(priorConfig),
  'Enable forces a current Node>=18 check even after a healthy cached status');
  check(setup.statusAll().every((status) => status.installed === false),
    'complete hooks do not claim installation when the checked Node runtime is too old');
  version = 'v24.15.0\n';
  check(setup.installFor('codex').ok && syncCalls === 6,
    'Enable also rechecks a cached failure after Node becomes available');
  check(JSON.parse(fs.readFileSync(configPath('codex'))).theme === 'preserved', 'Enable preserves unrelated agent settings');
  const signatureReads = usageReads;
  await usage.get(temporary, {});
  check(usageReads === signatureReads + 1 && syncCalls === 6,
    'runtime health changes invalidate usage without probing again in the key path');
  setup.uninstallFor('claude');
  check(syncCalls === 6 && fs.existsSync(engine),
    'disconnect and shared-engine ownership checks avoid extra Node probes');

  Date.now = originalNow;
  setup = fresh();
  let resolved = false;
  const asyncOne = setup.statusAllAsync().then((value) => { resolved = true; return value; });
  const asyncTwo = setup.statusOfAsync('codex');
  const asyncThree = setup.statusAllAsync();
  await new Promise(setImmediate);
  check(!resolved && asyncCalls === 1 && syncCalls === 6,
    'concurrent UI status requests share one async probe and leave the event loop responsive');
  callbacks.shift()(null, version);
  const statuses = await Promise.all([asyncOne, asyncTwo, asyncThree]);
  check(statuses[0].find((item) => item.id === 'codex').installed && statuses[1].installed,
    'asynchronous status preserves installed semantics');

  setup = fresh();
  const unavailable = setup.statusAllAsync();
  callbacks.shift()(Object.assign(new Error('Node timed out'), { code: 'ETIMEDOUT' }), '');
  check((await unavailable).every((status) => !status.installed && !status.node.ok),
    'a failed/timed-out asynchronous runtime never reports hooks healthy');
  check((await setup.statusAllAsync()).every((status) => !status.installed) && asyncCalls === 2,
    'failed runtime probes are cached briefly instead of spawning on every UI refresh');

  setup = fresh();
  const staleProbe = setup.statusOfAsync('codex');
  version = '';
  check(setup.installFor('codex').ok === false && syncCalls === 7,
    'Enable refuses a missing current Node even with an older asynchronous probe pending');
  callbacks.shift()(null, 'v24.15.0\n');
  check(!(await staleProbe).installed && setup.cachedNodeRuntimeStatus().ok === false,
    'an older async success cannot overwrite a newer forced installation check');

  setup = fresh();
  const beforeAsync = asyncCalls;
  const oldEnvironment = setup.statusAllAsync();
  process.env.PATH += path.delimiter + path.join(temporary, 'changed-during-check');
  const newEnvironment = setup.statusAllAsync();
  check(asyncCalls === beforeAsync + 1, 'an environment change does not create concurrent probe children');
  callbacks.shift()(null, 'v24.15.0\n');
  await oldEnvironment;
  await new Promise(setImmediate);
  check(asyncCalls === beforeAsync + 2, 'a waiting changed-environment request performs its own fresh check');
  callbacks.shift()(Object.assign(new Error('Node missing'), { code: 'ENOENT' }), '');
  check((await newEnvironment).every((status) => !status.installed),
    'the changed environment cannot reuse the older runtime success');
  console.log(`ALL PASS: agent setup ${passed} checks; startup/usage probes 0, shared status probes 1, async UI verified`);
})().catch((error) => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  Module._load = originalLoad; os.homedir = originalHomedir; Date.now = originalNow;
  for (const key of envKeys) {
    if (beforeEnv[key] === undefined) delete process.env[key]; else process.env[key] = beforeEnv[key];
  }
  delete require.cache[require.resolve('../src/main/agent-setup')];
  fs.rmSync(temporary, { recursive: true, force: true });
});
