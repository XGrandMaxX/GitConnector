'use strict';

/**
 * One-click setup of the coordination hooks for every AI agent on this machine.
 *
 * Two agents are supported today and both take the SAME hook shape - SessionStart, PreToolUse,
 * PostToolUse, Stop, each running a script from the bundled engine - so the only thing that
 * differs is which file the hooks are written into:
 *
 *   Claude Code  ~/.claude/settings.json   (hooks live beside other settings)
 *   Codex        ~/.codex/hooks.json       (a hooks-only file)
 *
 * BOTH CAN BE ACTIVE AT ONCE, and that is the point. Coordination is enforced by the hooks: an
 * agent without them edits files without claiming them, and a teammate gets no warning. Wiring
 * only the agent you happen to prefer leaves the other one silently trampling locks.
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
      { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-pretooluse.js'), timeout: 15 }] },
    ],
    PostToolUse: [
      { matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: hookCmd('hook-posttooluse.js'), timeout: 15 }] },
    ],
    Stop: [{ hooks: [{ type: 'command', command: hookCmd('hook-stop.js'), timeout: 20 }] }],
  };
}

/** Does a hook group contain one of OUR entries? */
function isOurs(entry) {
  return JSON.stringify(entry).includes(MARKER);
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

function statusOf(id) {
  const t = targetOf(id);
  if (!t) return { id, installed: false, detected: false };
  const cfg = (() => { try { return readConfig(t); } catch { return {}; } })();
  const hooks = cfg.hooks || {};
  let installed = false;
  for (const ev of Object.keys(hooks)) {
    if (Array.isArray(hooks[ev]) && hooks[ev].some(isOurs)) installed = true;
  }
  return {
    id: t.id,
    label: t.label,
    installed,
    detected: fs.existsSync(t.home()),
    configPath: t.config(),
    engineDir: engineDir(),
  };
}

/** Every known agent, whether or not it is present - the picker needs both answers. */
function statusAll() {
  return TARGETS.map((t) => statusOf(t.id));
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
    if (!statusAll().some((s) => s.installed)) return { refreshed: false, reason: 'not installed' };
    let have = '';
    try { have = fs.readFileSync(path.join(engineDir(), 'VERSION'), 'utf8').trim(); } catch { /* never stamped */ }
    if (have === appVersion()) return { refreshed: false, reason: 'current' };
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
    if (!statusAll().some((s) => s.installed)) {
      try { fs.rmSync(engineDir(), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { ok: true, ...statusOf(id) };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

module.exports = { statusOf, statusAll, installFor, uninstallFor, refreshEngine, TARGETS };
