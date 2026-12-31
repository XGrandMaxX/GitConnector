'use strict';

/**
 * One-click setup of the coordination hooks for every AI agent on this machine.
 *
 * Two local agents are supported today. Both expose SessionStart, PreToolUse, PostToolUse and
 * Stop, but their tool payloads differ: Claude edit tools carry file_path while Codex reports
 * apply_patch with the patch text in tool_input.command. The shared scripts normalize both.
 *
 *   Claude Code  ~/.claude/settings.json   (hooks live beside other settings)
 *   Codex        ~/.codex/hooks.json       (a hooks-only file)
 *
 * BOTH CAN BE ACTIVE AT ONCE, and that is the point. These are machine-local user hooks: they
 * cover the local agent installation only, not a Codex/ChatGPT session running in a browser or
 * cloud environment. Shell commands and external editors also remain outside the edit matcher.
 *
 * Complete engine snapshots live under ~/.claude/gitconnector-engine and are shared by both. That path is
 * historical - it is where existing installs already point, including Codex's - so it stays
 * put rather than being "tidied" into a move that breaks every machine already set up.
 *
 * Fully reversible: only entries carrying our marker are ever touched, the original file is
 * backed up once, and the shared engine is removed only when no agent still uses it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFile } = require('child_process');

const MARKER = 'gitconnector-engine'; // identifies our hook entries in an agent's config

/** Resolve the bundled engine scripts dir (dev or packaged), path-only (no requires). */
function engineSourceDir() {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'scripts'), // dev: GitConnector/scripts
    process.resourcesPath ? path.join(process.resourcesPath, 'scripts') : null, // packaged
    path.join(__dirname, '..', '..', 'scripts'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'connector.js'))) return c;
  }
  return null;
}

function engineDir() {
  return path.join(os.homedir(), '.claude', 'gitconnector-engine');
}

/**
 * The agents this app knows how to wire up.
 *
 * `home` is what proves the agent is installed at all; `config` is the file its hooks go in.
 */
const TARGETS = [
  {
    id: 'claude',
    label: 'Claude Code',
    home: () => path.join(os.homedir(), '.claude'),
    config: () => path.join(os.homedir(), '.claude', 'settings.json'),
  },
  {
    id: 'codex',
    label: 'Codex (ChatGPT)',
    home: () => path.join(os.homedir(), '.codex'),
    config: () => path.join(os.homedir(), '.codex', 'hooks.json'),
  },
];

function targetOf(id) {
  return TARGETS.find((t) => t.id === id) || null;
}

function activeEngine() {
  try {
    const active = JSON.parse(fs.readFileSync(path.join(engineDir(), 'ACTIVE.json'), 'utf8'));
    if (!/^engine-[a-f0-9]{64}(?:-[a-f0-9]{16})?$/.test(active.directory) ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(active.version)) return null;
    const directory = path.join(engineDir(), active.directory);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return { ...active, directory };
  } catch { return null; }
}

function hookConfig(directory = activeEngine()?.directory || engineDir()) {
  const hookCmd = script => `node "${path.join(directory, script)}"`;
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: hookCmd('hook-sessionstart.js'), timeout: 20 }] }],
    PreToolUse: [
      { matcher: 'apply_patch|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-pretooluse.js'), timeout: 30 }] },
    ],
    PostToolUse: [
      { matcher: 'apply_patch|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-posttooluse.js'), timeout: 30 }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: hookCmd('hook-stop.js'), timeout: 20 }] }],
  };
}

/** Does a hook group contain one of OUR entries? */
function isOurs(entry) {
  return JSON.stringify(entry).includes(MARKER);
}

function healthyEvent(hooks, event) {
  const script = {
    SessionStart: 'hook-sessionstart.js',
    PreToolUse: 'hook-pretooluse.js',
    PostToolUse: 'hook-posttooluse.js',
    Stop: 'hook-stop.js',
  }[event];
  return !!script && Array.isArray(hooks[event]) && hooks[event].some((group) => {
    const text = JSON.stringify(group);
    if (!isOurs(group) || !text.includes(script)) return false;
    if (event === 'PreToolUse' || event === 'PostToolUse') {
      return typeof group.matcher === 'string' && /(?:^|\|)apply_patch(?:\||$)/.test(group.matcher);
    }
    return true;
  });
}

function readConfig(t) {
  const p = t.config();
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    // An unreadable file that exists is a problem to report, not to overwrite: it is the
    // user's own configuration and clobbering it would be unforgivable.
    if (fs.existsSync(p)) throw new Error(`${p} is not valid JSON; fix it first.`);
    return {};
  }
}

/** Configuration checks never need to execute Node (startup refresh/cache signatures). */
function configuredStatusOf(id) {
  const t = targetOf(id);
  if (!t) return { id, installed: false, detected: false };
  const cfg = (() => { try { return readConfig(t); } catch { return {}; } })();
  const hooks = cfg.hooks || {};
  let configured = false;
  for (const ev of Object.keys(hooks)) {
    if (Array.isArray(hooks[ev]) && hooks[ev].some(isOurs)) configured = true;
  }
  const required = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'];
  const complete = required.every((ev) => healthyEvent(hooks, ev));
  return {
    id: t.id,
    label: t.label,
    configured,
    complete,
    detected: fs.existsSync(t.home()),
    configPath: t.config(),
    engineDir: activeEngine()?.directory || engineDir(),
  };
}

const NODE_HEALTH_TTL_MS = 60 * 1000;
const NODE_FAILURE_TTL_MS = 10 * 1000;
const NODE_PROBE_OPTIONS = { encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 4096 };
const NODE_ENV_KEYS = new Set(['path', 'pathext', 'node_options', 'node_path', 'systemroot', 'windir',
  'comspec', 'electron_run_as_node', 'home', 'userprofile']);
let nodeHealth = null; // one bounded entry, invalidated by runtime lookup/environment changes
let nodeProbe = null;
let nodeProbeGeneration = 0;

function nodeProbeOptions() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  }
  return { ...NODE_PROBE_OPTIONS, env };
}

function nodeEnvironmentKey() {
  return JSON.stringify([process.cwd(), Object.entries(process.env)
    .filter(([key]) => NODE_ENV_KEYS.has(key.toLowerCase()))
    .map(([key, value]) => [key.toLowerCase(), value]).sort((a, b) => a[0].localeCompare(b[0]))]);
}

function cachedNodeRuntimeStatus() {
  if (!nodeHealth || nodeHealth.key !== nodeEnvironmentKey()) return null;
  const age = Date.now() - nodeHealth.at;
  const ttl = nodeHealth.value.ok ? NODE_HEALTH_TTL_MS : NODE_FAILURE_TTL_MS;
  return age >= 0 && age < ttl ? { ...nodeHealth.value } : null;
}

function parsedNodeStatus(result) {
  const version = String(result.stdout || '').trim();
  const major = Number((/^v(\d+)/.exec(version) || [])[1]);
  return { ok: result.status === 0 && major >= 18, version, major: major || null };
}

function nodeRuntimeStatus({ force = false } = {}) {
  const cached = !force && cachedNodeRuntimeStatus();
  if (cached) return cached;
  const key = nodeEnvironmentKey();
  nodeProbeGeneration++;
  let result;
  try { result = spawnSync('node', ['--version'], nodeProbeOptions()); }
  catch { result = { status: 1 }; }
  const value = parsedNodeStatus(result);
  nodeHealth = { key, at: Date.now(), value };
  return { ...value };
}

/** UI status shares one bounded asynchronous probe, never a main-thread spawnSync. */
function nodeRuntimeStatusAsync() {
  const cached = cachedNodeRuntimeStatus();
  if (cached) return Promise.resolve(cached);
  const key = nodeEnvironmentKey();
  if (nodeProbe) {
    return nodeProbe.key === key ? nodeProbe.promise : nodeProbe.promise.then(() => nodeRuntimeStatusAsync());
  }
  const generation = ++nodeProbeGeneration;
  const pending = { key, promise: null };
  pending.promise = new Promise((resolve) => {
    const done = (error, stdout) => {
      const value = parsedNodeStatus({ status: error ? 1 : 0, stdout });
      // A forced install check may have completed since this background probe started.
      if (generation === nodeProbeGeneration) nodeHealth = { key, at: Date.now(), value };
      resolve(cachedNodeRuntimeStatus() || value);
    };
    try { execFile('node', ['--version'], nodeProbeOptions(), done); }
    catch (error) { done(error, ''); }
  }).finally(() => { if (nodeProbe === pending) nodeProbe = null; });
  nodeProbe = pending;
  return pending.promise;
}

function withRuntime(status, node) {
  return { ...status, installed: status.complete === true && node.ok === true, node: { ...node } };
}

function statusOf(id) {
  const status = configuredStatusOf(id);
  return targetOf(id) ? withRuntime(status, nodeRuntimeStatus()) : status;
}

// Only the usage worker needs this yes/no answer. Read each hook file once,
// and never start a runtime probe for an incomplete integration.
function connectedForUsage(id) {
  return configuredStatusOf(id).complete === true && nodeRuntimeStatus().ok === true;
}

function configuredStatusAll() {
  return TARGETS.map((target) => configuredStatusOf(target.id));
}

/** Every known agent, whether or not it is present - the picker needs both answers. */
function statusAll() {
  const node = nodeRuntimeStatus();
  return configuredStatusAll().map((status) => withRuntime(status, node));
}

async function statusOfAsync(id) {
  if (!targetOf(id)) return configuredStatusOf(id);
  const node = await nodeRuntimeStatusAsync();
  return withRuntime(configuredStatusOf(id), node);
}

async function statusAllAsync() {
  const node = await nodeRuntimeStatusAsync();
  return configuredStatusAll().map((status) => withRuntime(status, node));
}

function appVersion() {
  try { return require('../../package.json').version || '0'; } catch { return '0'; }
}

function atomicJson(file, value) {
  const temporary = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}

function newerVersion(a, b) {
  const left = a.split(/[.-]/).slice(0, 3).map(Number), right = b.split(/[.-]/).slice(0, 3).map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return !a.includes('-') && b.includes('-');
}

function copyEngine() {
  const src = engineSourceDir();
  if (!src) throw new Error('bundled engine not found');
  const active = activeEngine();
  if (active && newerVersion(active.version, appVersion())) return active.directory;
  // Publish a complete, immutable snapshot before switching any hook command.
  // An old app only overwrites legacy flat files, so it cannot downgrade these hooks.
  const files = fs.readdirSync(src).filter(f => f.endsWith('.js')).sort().map(name =>
    [name, fs.readFileSync(path.join(src, name))]);
  const intact = directory => {
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      return files.every(([name, bytes]) => {
        const file = path.join(directory, name), stat = fs.lstatSync(file);
        return stat.isFile() && !stat.isSymbolicLink() && bytes.equals(fs.readFileSync(file));
      });
    } catch { return false; }
  };
  if (active?.version === appVersion() && intact(active.directory)) return active.directory;
  const digest = crypto.createHash('sha256');
  digest.update(appVersion() + '\0');
  for (const [name, bytes] of files) digest.update(name + '\0' + bytes.length + '\0').update(bytes);
  fs.mkdirSync(engineDir(), { recursive: true });
  const base = 'engine-' + digest.digest('hex');
  let directory = path.join(engineDir(), base);
  if (!intact(directory)) {
    // Keep a damaged/in-use snapshot in place. Repair switches to a fresh directory.
    if (fs.existsSync(directory)) directory += '-' + crypto.randomBytes(8).toString('hex');
    const staging = fs.mkdtempSync(path.join(engineDir(), '.staging-'));
    try {
      for (const [name, bytes] of files) fs.writeFileSync(path.join(staging, name), bytes, { flag: 'wx' });
      fs.writeFileSync(path.join(staging, 'VERSION'), appVersion() + '\n', { flag: 'wx' });
      try { fs.renameSync(staging, directory); }
      catch (error) { if (!intact(directory)) throw error; }
    } finally {
      // A failed copy (or an identical concurrent publisher) must not accumulate
      // abandoned caches. Only unlink the exact files minted in our staging dir.
      if (path.dirname(staging) === engineDir() && fs.existsSync(staging) &&
          fs.lstatSync(staging).isDirectory() && !fs.lstatSync(staging).isSymbolicLink()) {
        for (const name of [...files.map(([name]) => name), 'VERSION']) {
          try { fs.unlinkSync(path.join(staging, name)); } catch { /* preserve unexpected/unremovable entries */ }
        }
        try { fs.rmdirSync(staging); } catch { /* preserve unexpected/unremovable entries */ }
      }
    }
  }
  atomicJson(path.join(engineDir(), 'ACTIVE.json'), { version: appVersion(), directory: path.basename(directory) });
  return directory;
}

/**
 * Bring the installed engine up to date with this build.
 *
 * The agents do not run the engine from the app - they run the copy under
 * ~/.claude/gitconnector-engine, and that copy used to be written exactly once, by install().
 * Every update after that shipped a new engine to a place nothing read: the hooks kept running
 * whatever code existed when the user first clicked Enable. Fixes were real, released, and
 * dead on arrival.
 *
 * Called on startup, and only when at least one agent actually has the hooks installed.
 */
function refreshEngine() {
  try {
    if (!configuredStatusAll().some((s) => s.configured)) return { refreshed: false, reason: 'not installed' };
    let have = activeEngine()?.version || '';
    if (!have) try { have = fs.readFileSync(path.join(engineDir(), 'VERSION'), 'utf8').trim(); } catch { /* never stamped */ }
    const directory = copyEngine();
    let changed = false;
    for (const target of TARGETS) {
      if (!configuredStatusOf(target.id).configured) continue;
      changed = updateHookConfig(target, directory) || changed;
    }
    if (!changed && have === activeEngine()?.version) return { refreshed: false, reason: 'current' };
    return { refreshed: true, from: have || 'unstamped', to: activeEngine()?.version || appVersion() };
  } catch (e) {
    return { refreshed: false, error: String(e.message || e) };
  }
}

function stripOurs(hooks) {
  const out = {};
  for (const ev of Object.keys(hooks || {})) {
    const kept = (hooks[ev] || []).filter((e) => !isOurs(e));
    if (kept.length) out[ev] = kept;
  }
  return out;
}

function updateHookConfig(target, directory) {
  const cfg = readConfig(target);
  const hooks = stripOurs(cfg.hooks || {}), ours = hookConfig(directory);
  for (const event of Object.keys(ours)) hooks[event] = [...(hooks[event] || []), ...ours[event]];
  if (JSON.stringify(cfg.hooks) === JSON.stringify(hooks)) return false;
  const file = target.config();
  if (fs.existsSync(file) && !fs.existsSync(file + '.gitconnector-bak')) fs.copyFileSync(file, file + '.gitconnector-bak');
  atomicJson(file, { ...cfg, hooks });
  return true;
}

function installFor(id) {
  const t = targetOf(id);
  if (!t) return { ok: false, error: `unknown agent: ${id}` };
  try {
    const node = nodeRuntimeStatus({ force: true });
    if (!node.ok) {
      return { ok: false, error: 'Node.js 18 or newer must be available as "node" on PATH before agent hooks can be enabled.' };
    }
    fs.mkdirSync(t.home(), { recursive: true });
    const directory = copyEngine();
    updateHookConfig(t, directory);
    for (const other of TARGETS) {
      if (other.id !== id && configuredStatusOf(other.id).configured) updateHookConfig(other, directory);
    }
    return { ok: true, ...statusOf(id) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

function uninstallFor(id) {
  const t = targetOf(id);
  if (!t) return { ok: false, error: `unknown agent: ${id}` };
  try {
    const cfg = (() => { try { return readConfig(t); } catch { return null; } })();
    if (cfg) {
      cfg.hooks = stripOurs(cfg.hooks || {});
      if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
      fs.writeFileSync(t.config(), JSON.stringify(cfg, null, 2) + '\n');
    }
    // The engine is shared, so it goes only when the last agent has let go of it. Removing it
    // while another agent still points at it would break that agent's hooks on the next run.
    if (!configuredStatusAll().some((s) => s.configured)) {
      try { fs.rmSync(engineDir(), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { ok: true, ...withRuntime(configuredStatusOf(id),
      cachedNodeRuntimeStatus() || { ok: false, version: '', major: null, pending: true }) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { statusOf, statusAll, statusOfAsync, statusAllAsync, configuredStatusOf, connectedForUsage, expectedHooks: hookConfig,
  configuredStatusAll, cachedNodeRuntimeStatus, installFor, uninstallFor, refreshEngine, TARGETS };
