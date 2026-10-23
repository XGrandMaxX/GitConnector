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
 * The engine is copied once to ~/.claude/gitconnector-engine and shared by both. That path is
 * historical - it is where existing installs already point, including Codex's - so it stays
 * put rather than being "tidied" into a move that breaks every machine already set up.
 *
 * Fully reversible: only entries carrying our marker are ever touched, the original file is
 * backed up once, and the shared engine is removed only when no agent still uses it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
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

function hookCmd(script) {
  return `node "${path.join(engineDir(), script)}"`;
}

function hookConfig() {
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: hookCmd('hook-sessionstart.js'), timeout: 20 }] }],
    PreToolUse: [
      { matcher: 'apply_patch|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-pretooluse.js'), timeout: 15 }] },
    ],
    PostToolUse: [
      { matcher: 'apply_patch|Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-posttooluse.js'), timeout: 15 }] },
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
    engineDir: engineDir(),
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

function copyEngine() {
  const src = engineSourceDir();
  if (!src) throw new Error('bundled engine not found');
  fs.mkdirSync(engineDir(), { recursive: true });
  for (const f of fs.readdirSync(src)) {
    if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(engineDir(), f));
  }
  try { fs.writeFileSync(path.join(engineDir(), 'VERSION'), appVersion() + '\n'); } catch { /* best effort */ }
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
    let have = '';
    try { have = fs.readFileSync(path.join(engineDir(), 'VERSION'), 'utf8').trim(); } catch { /* never stamped */ }
    const source = engineSourceDir();
    const intact = source && fs.readdirSync(source).filter(f => f.endsWith('.js')).every(f => {
      try { return fs.readFileSync(path.join(source, f)).equals(fs.readFileSync(path.join(engineDir(), f))); }
      catch { return false; }
    });
    if (have === appVersion() && intact) return { refreshed: false, reason: 'current' };
    copyEngine();
    return { refreshed: true, from: have || 'unstamped', to: appVersion() };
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

function installFor(id) {
  const t = targetOf(id);
  if (!t) return { ok: false, error: `unknown agent: ${id}` };
  try {
    const node = nodeRuntimeStatus({ force: true });
    if (!node.ok) {
      return { ok: false, error: 'Node.js 18 or newer must be available as "node" on PATH before agent hooks can be enabled.' };
    }
    fs.mkdirSync(t.home(), { recursive: true });
    copyEngine();
    const cfg = readConfig(t);
    // Back the file up once, before the first time we ever touch it.
    const p = t.config();
    try {
      if (fs.existsSync(p) && !fs.existsSync(p + '.gitconnector-bak')) fs.copyFileSync(p, p + '.gitconnector-bak');
    } catch { /* ignore */ }
    const hooks = stripOurs(cfg.hooks || {});
    const ours = hookConfig();
    for (const ev of Object.keys(ours)) hooks[ev] = [...(hooks[ev] || []), ...ours[ev]];
    cfg.hooks = hooks;
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + '\n');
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

module.exports = { statusOf, statusAll, statusOfAsync, statusAllAsync, configuredStatusOf, expectedHooks: hookConfig,
  configuredStatusAll, cachedNodeRuntimeStatus, installFor, uninstallFor, refreshEngine, TARGETS };
