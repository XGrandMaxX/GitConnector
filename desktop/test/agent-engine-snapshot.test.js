'use strict';

const assert = require('assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), Module = require('module');
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const home = fs.mkdtempSync(path.join(cache, 'engine-snapshot-'));
const originalHome = os.homedir, originalLoad = Module._load;
const originalRead = fs.readFileSync, originalWrite = fs.writeFileSync;
let sourceChanged = false, interrupt = false, staged = 0, future = false, checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const setupPath = require.resolve('../src/main/agent-setup');
const source = path.resolve(__dirname, '../../scripts');
os.homedir = () => home;
Module._load = function(request, parent, isMain) {
  if (request === '../../package.json' && parent?.filename === setupPath && future) return { version: '99.0.0' };
  return originalLoad.apply(this, arguments);
};
fs.readFileSync = function(file, options) {
  const bytes = originalRead.apply(this, arguments);
  if (sourceChanged && file === path.join(source, 'connector.js')) {
    return Buffer.concat([Buffer.from(bytes), Buffer.from('\n// Synthetic next engine\n')]);
  }
  return bytes;
};
fs.writeFileSync = function(file, ...args) {
  if (interrupt && String(file).includes(path.sep + '.staging-') && ++staged === 3) {
    throw Object.assign(new Error('Synthetic interrupted engine update'), { code: 'EIO' });
  }
  return originalWrite.call(this, file, ...args);
};
const files = ['claude', 'codex'].map(id => path.join(home, '.' + id, id === 'claude' ? 'settings.json' : 'hooks.json'));
const command = config => JSON.parse(fs.readFileSync(config, 'utf8')).hooks.PreToolUse[0].hooks[0].command;
const entry = config => command(config).match(/^node "([^"]+)"$/)[1];
try {
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ theme: 'preserved', hooks: {
      PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'node "gitconnector-engine/hook-pretooluse.js"' }] }],
      Stop: [{ hooks: [{ type: 'command', command: 'echo user-hook' }] }],
    } }));
  }
  const setup = require(setupPath);
  check(setup.refreshEngine().refreshed, 'legacy hooks migrate automatically');
  const first = entry(files[0]), firstBytes = fs.readFileSync(first);
  check(path.dirname(first) === setup.statusOf('claude').engineDir && entry(files[1]) === first,
    'both agents and diagnostics point at the same complete snapshot');
  check(fs.existsSync(path.join(path.dirname(first), 'connector.js')) && first.includes(path.sep + 'engine-'),
    'activation references a complete immutable engine directory');
  check(files.every(file => {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cfg.theme === 'preserved' && cfg.hooks.Stop.some(group => JSON.stringify(group).includes('echo user-hook'));
  }), 'migration preserves user settings and unrelated hooks');
  const before = files.map(file => fs.readFileSync(file));
  sourceChanged = true; interrupt = true;
  check(!!setup.refreshEngine().error && staged === 3, 'an interrupted partial copy reports failure');
  check(files.every((file, i) => fs.readFileSync(file).equals(before[i])) && fs.readFileSync(first).equals(firstBytes),
    'interrupted preparation leaves all existing hooks and running engine bytes unchanged');
  check(!fs.readdirSync(path.join(home, '.claude', 'gitconnector-engine')).some(name => name.startsWith('.staging-')),
    'failed preparation cleans only its own unpublished staging files');
  interrupt = false;
  check(setup.refreshEngine().refreshed && entry(files[0]) !== first, 'the next automatic refresh recovers without an app restart');
  check(fs.readFileSync(first).equals(firstBytes), 'activation never modifies the old engine used by an in-flight hook');
  const current = entry(files[0]);
  const legacy = path.join(home, '.claude', 'gitconnector-engine', 'hook-pretooluse.js');
  fs.writeFileSync(legacy, '// Synthetic older app overwrite\n');
  check(entry(files[0]) === current && fs.readFileSync(current).equals(firstBytes),
    'a legacy app overwriting flat files cannot change the active snapshot');
  check(setup.refreshEngine().reason === 'current', 'unchanged snapshots need no writes');
  fs.appendFileSync(current, '\n// Synthetic damaged snapshot\n');
  check(setup.installFor('codex').ok && files.every(file => entry(file) === entry(files[0])) &&
    entry(files[0]) !== current && fs.readFileSync(entry(files[0])).equals(firstBytes),
    'repairing one agent switches every connected agent to the complete repaired snapshot');
  future = true;
  check(setup.refreshEngine().refreshed, 'a newer app can publish its complete engine');
  const newer = entry(files[0]); future = false;
  setup.refreshEngine();
  check(entry(files[0]) === newer && JSON.parse(fs.readFileSync(path.join(home, '.claude', 'gitconnector-engine', 'ACTIVE.json'))).version === '99.0.0',
    'an older app cannot downgrade an activated newer engine');
  console.log('ALL PASS: agent engine snapshots ' + checks + ' checks');
} finally {
  os.homedir = originalHome; Module._load = originalLoad; fs.readFileSync = originalRead; fs.writeFileSync = originalWrite;
  delete require.cache[setupPath];
  if (path.dirname(home) !== cache || fs.lstatSync(home).isSymbolicLink()) throw Error('Unsafe engine fixture cleanup');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
