'use strict';

/**
 * Per-repo, machine-local configuration for git-connector.
 * Stored (and .gitignored) at <repo>/.claude-connector/config.json.
 * This is intentionally NOT synced - owner identity and local policy differ per machine.
 */

const path = require('path');
const fs = require('fs');
const { readJson, writeJson, gitOut, machineId } = require('./util');

const DATA_DIR = '.claude-connector';
// Where the team's shared coordination settings live inside the registry branch.
const SETTINGS_STORE_PATH = 'settings/coordination.json';
const CONFIG_FILE = 'config.json';

function dataDir(root) {
  return path.join(root, DATA_DIR);
}
function configPath(root) {
  return path.join(dataDir(root), CONFIG_FILE);
}

/**
 * Best guess at the branch this team integrates into.
 *
 * Order matters: the branch the CURRENT branch tracks is the strongest signal (you push
 * there, so that is where work lands), but only when it is not a personal branch. Then
 * the remote's own default. Then the conventional names.
 */
function detectIntegrationBranch(root) {
  const remote = 'origin';
  const shortOf = (ref) => (ref || '').replace(new RegExp('^' + remote + '/'), '');

  // What the remote itself calls its default branch.
  const head = gitOut(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], { cwd: root });
  const headBranch = head ? shortOf(head) : '';

  // Which shared branches actually exist.
  const listed = gitOut(['for-each-ref', '--format=%(refname:short)', `refs/remotes/${remote}`], { cwd: root }) || '';
  const branches = listed.split('\n').map((s) => shortOf(s.trim())).filter(Boolean);
  const has = (b) => branches.includes(b);

  // A branch with a slash is somebody's own work (Dani/feature-3), never the shared one.
  const upstream = gitOut(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { cwd: root });
  const up = upstream ? shortOf(upstream) : '';
  if (up && !up.includes('/') && up !== 'HEAD') return up;

  if (headBranch && !headBranch.includes('/')) return headBranch;
  for (const b of ['main', 'master', 'develop', 'dev']) if (has(b)) return b;
  return 'main';
}

function defaultOwner(root) {
  const email = gitOut(['config', 'user.email'], { cwd: root });
  const base = email || gitOut(['config', 'user.name'], { cwd: root }) || 'user';
  // Use the local part of an email so we don't produce "name@host@machine".
  const short = base.includes('@') ? base.split('@')[0] : base;
  return `${short}@${machineId()}`;
}

function defaults(root) {
  return {
    // Identity shown to other machines as the lock owner. `init` appends a stable
    // per-install random id (#xxxxxxxx) so two clones on the same host with the same
    // git identity can never share an owner id (which would let them GC each other's locks).
    owner: defaultOwner(root),
    // Random id minted once at init; part of `owner`. See config comment above.
    installId: null,
    // What to do when a file we want to edit is locked by someone else:
    //   "defer"     -> block the edit and queue it until the file is free / merged
    //   "overwrite" -> allow the edit anyway (ignore the lock), record an override
    //   "ask"       -> surface the conflict and let the user decide
    policy: 'defer',
    // Branch everyone integrates into. This is what decides when a lock frees: a claim
    // is resolved once the file stops differing from <remote>/<integrationBranch>.
    //
    // Getting it wrong is not subtle - if the team merges into "dev" and this says
    // "main", then nothing ever stops differing from main and locks are held forever,
    // including on files nobody has touched in weeks. Detected from the repository
    // rather than assumed, and changeable in the app.
    integrationBranch: detectIntegrationBranch(root),
    // Git remote used to share the lock registry.
    remote: 'origin',
    // Dedicated branch that stores the shared lock registry + project rules.
    syncBranch: 'claude-connector',
    // Master switch. When false, hooks become no-ops.
    enabled: true,
    // Whether SessionStart auto-initialises new repos (also gated by a shared remote
    // and the GIT_CONNECTOR_AUTOINIT env override). Kept for visibility via `config get`.
    autoInit: true,
    // Automatically create a soft claim the first time Claude edits a free file.
    autoClaimOnEdit: true,
    // Desktop app: auto-claim every file that appears in Local Changes (so human
    // edits made outside Claude are locked too), except files matching lockIgnore.
    autoClaimLocalChanges: true,
    // Glob patterns (a * matches within a path segment, ** across segments; a pattern
    // with no "/" matches the file's basename) that are never auto-claimed.
    lockIgnore: ['*.tmp', '*.TMP', 'TMPText*', '**/Temp/**', '**/obj/**', '*.csproj', '*.sln'],
    // File extensions that get LINE-LEVEL "lite" locking: git merges non-overlapping
    // line edits automatically, so two people can edit different lines of these files
    // at once; we only flag when they touch the SAME lines. Everything else is locked
    // whole-file (scenes/prefabs/binaries/metadata-sensitive text that git can't merge).
    liteLockTypes: ['.cs', '.shader', '.cginc', '.hlsl', '.js', '.ts', '.py', '.java', '.cpp', '.cc', '.h', '.hpp', '.c', '.go', '.rs', '.css', '.json'],
    // Desktop app: show Windows notifications when teammates lock files (batched).
    notifications: true,
    // Locks older than this (and not refreshed) are treated as stale.
    ttlHours: 72,
    // Heartbeat: while the app is open it re-stamps our active locks this often (minutes),
    // so teammates can tell we're still around.
    heartbeatMinutes: 3,
    // After this many minutes without a heartbeat, the owner is shown as "away". A lock
    // that still holds real unpushed work is NEVER auto-given-away (that would cause merge
    // conflicts) - it's only flagged, so a human decides to wait / force-unlock / hand off.
    awayMinutes: 12,
    // ---- waiting queue + hand-off ----
    // When a file is busy you join a shared queue instead of just being blocked, and
    // the file is claimed FOR you (by your own machine) once you reach the front.
    autoPromote: true,
    // An abandoned queue entry expires on its own after this many hours.
    queueTtlHours: 24,
    // The queue opens as a staircase: whoever is first has this many minutes of
    // exclusive right to a freed file, then the second in line becomes eligible too,
    // and so on. This is what stops one offline person from stalling the whole line.
    queueGraceMinutes: 10,
    // A hand-off reserves the file for the named teammate for this long; after that
    // it lapses back to plain FIFO so an absent recipient cannot park a file.
    handoffGraceMinutes: 60,
    // Throttle for network fetch inside the fast PreToolUse hook (seconds).
    fetchThrottleSec: 20,
    // Hard timeout for any network git call triggered from a hook (ms).
    hookNetTimeoutMs: 4000,
  };
}

/**
 * The team's shared coordination settings, read straight out of the registry branch.
 *
 * Read here rather than through GitStore because loadConfig is what builds a GitStore -
 * going the other way would be circular. Cached against the registry tip so the common
 * case is one rev-parse; the file itself is only re-read when the registry moves.
 */
const sharedCache = new Map();
function sharedSettings(root) {
  const refs = ['refs/claude-connector/registry', 'refs/remotes/origin/claude-connector'];
  const ref = refs.find((r) => gitOut(['rev-parse', '--verify', '--quiet', r], { cwd: root }));
  if (!ref) return null;
  const sha = gitOut(['rev-parse', '--verify', '--quiet', ref], { cwd: root });
  const hit = sharedCache.get(root);
  if (hit && hit.sha === sha) return hit.value;
  const raw = gitOut(['cat-file', '-p', `${sha}:${SETTINGS_STORE_PATH}`], { cwd: root });
  let value = null;
  try { value = raw ? JSON.parse(raw) : null; } catch { value = null; }
  sharedCache.set(root, { sha, value });
  return value;
}

/**
 * Local config, with the team's shared settings laid over the top.
 *
 * The integration branch is a fact about the team, not a preference: it decides when a
 * claim is resolved, so two machines that disagree about it disagree about whether work
 * is finished. One of them then holds locks forever - the file it is holding never stops
 * differing from a branch the work was never going to. So whatever the team published
 * wins over whatever this machine detected or was set to by hand.
 */
function loadConfig(root) {
  const stored = readJson(configPath(root), {}) || {};
  const cfg = { ...defaults(root), ...stored };
  const shared = sharedSettings(root);
  if (shared && shared.integrationBranch) {
    cfg.integrationBranchLocal = cfg.integrationBranch;
    cfg.integrationBranch = shared.integrationBranch;
    cfg.integrationBranchSetBy = shared.setBy || '';
    cfg.integrationBranchShared = true;
  }
  return cfg;
}

function saveConfig(root, cfg) {
  writeJson(configPath(root), cfg);
  return cfg;
}

function isInitialized(root) {
  return fs.existsSync(configPath(root));
}

module.exports = {
  DATA_DIR,
  SETTINGS_STORE_PATH,
  sharedSettings,
  dataDir,
  configPath,
  defaults,
  defaultOwner,
  loadConfig,
  saveConfig,
  isInitialized,
};
