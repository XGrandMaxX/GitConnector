'use strict';

/**
 * One-click setup of the Claude Code coordination hooks, so people don't have to
 * install the plugin manually. It copies the bundled engine (incl. hook-*.js) to a
 * stable location under ~/.claude/gitconnector-engine and merges the four hooks into
 * ~/.claude/settings.json. Fully reversible.
 *
 * NOTE: this is ONLY needed for people who want Claude Code sessions to auto-coordinate.
 * Humans using GitConnector Desktop alone do not need it — the app has its own engine.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MARKER = 'gitconnector-engine'; // identifies our hook entries in settings.json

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

function claudeDir() {
  return path.join(os.homedir(), '.claude');
}
function engineDir() {
  return path.join(claudeDir(), 'gitconnector-engine');
}
function settingsPath() {
  return path.join(claudeDir(), 'settings.json');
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

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  } catch (e) {
    if (fs.existsSync(settingsPath())) throw new Error('~/.claude/settings.json is not valid JSON; fix it first.');
    return {};
  }
}

function status() {
  const s = (() => { try { return readSettings(); } catch { return {}; } })();
  const hooks = s.hooks || {};
  let installed = false;
  for (const ev of Object.keys(hooks)) {
    if (Array.isArray(hooks[ev]) && hooks[ev].some(isOurs)) installed = true;
  }
  return { installed, settingsPath: settingsPath(), engineDir: engineDir(), claudeExists: fs.existsSync(claudeDir()) };
}

function copyEngine() {
  const src = engineSourceDir();
  if (!src) throw new Error('bundled engine not found');
  fs.mkdirSync(engineDir(), { recursive: true });
  for (const f of fs.readdirSync(src)) {
    if (f.endsWith('.js')) fs.copyFileSync(path.join(src, f), path.join(engineDir(), f));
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

function install() {
  fs.mkdirSync(claudeDir(), { recursive: true });
  copyEngine();
  const s = readSettings();
  // back up existing settings once
  try {
    if (fs.existsSync(settingsPath()) && !fs.existsSync(settingsPath() + '.gitconnector-bak')) {
      fs.copyFileSync(settingsPath(), settingsPath() + '.gitconnector-bak');
    }
  } catch { /* ignore */ }
  const hooks = stripOurs(s.hooks || {});
  const ours = hookConfig();
  for (const ev of Object.keys(ours)) {
    hooks[ev] = [...(hooks[ev] || []), ...ours[ev]];
  }
  s.hooks = hooks;
  fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2) + '\n');
  return { ok: true, ...status() };
}

function uninstall() {
  const s = (() => { try { return readSettings(); } catch { return null; } })();
  if (s) {
    s.hooks = stripOurs(s.hooks || {});
    if (!Object.keys(s.hooks).length) delete s.hooks;
    fs.writeFileSync(settingsPath(), JSON.stringify(s, null, 2) + '\n');
  }
  try { fs.rmSync(engineDir(), { recursive: true, force: true }); } catch { /* ignore */ }
  return { ok: true, ...status() };
}

module.exports = { status, install, uninstall };
