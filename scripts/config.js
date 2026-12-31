'use strict';

/**
 * Per-repo, machine-local configuration for git-connector.
 * Stored (and .gitignored) at <repo>/.claude-connector/config.json.
 * This is intentionally NOT synced - owner identity and local policy differ per machine.
 */

const path = require('path');
const fs = require('fs');
const { readJson, writeJson, gitOut, loosePointer, machineId } = require('./util');

const DATA_DIR = '.claude-connector';
// Where the team's shared coordination settings live inside the registry branch.
const SETTINGS_STORE_PATH = 'settings/coordination.json';
// The de-facto repo owner, and a pending "origin moved" announcement. Each in its OWN
// file: the registry's union merge resolves per file, and legacy settings records may lack
// updatedAt, so two machines editing two different fields of one file could let one erase
// the other by commit time. Separate files (each with its own updatedAt) never collide.
const OWNER_STORE_PATH = 'settings/owner.json';
const REMOTE_MOVE_STORE_PATH = 'settings/remote-move.json';
const CONFIG_FILE = 'config.json';
// Coordination is mandatory online. Legacy switches are read-only compatibility
// values, never an alternative to the profile's shared Offline preference.
const AUTOMATIC_COORDINATION = Object.freeze({ enabled: true, autoInit: true, autoClaimOnEdit: true,
  autoClaimLocalChanges: true, autoClaimNewFiles: true, policy: 'defer' });
const LEGACY_CLAIM_CONSENTS = ['autoClaimLocalChangesConsent', 'autoClaimNewFilesConsent'];
function automaticConfig(cfg) {
  const out = { ...cfg, ...AUTOMATIC_COORDINATION };
  for (const key of LEGACY_CLAIM_CONSENTS) delete out[key];
  return out;
}
function coordinationSettingAllowed(key, value) {
  if (LEGACY_CLAIM_CONSENTS.includes(key)) return value === true;
  return !Object.prototype.hasOwnProperty.call(AUTOMATIC_COORDINATION, key) || value === AUTOMATIC_COORDINATION[key];
}

function dataDir(root) {
  return path.join(root, DATA_DIR);
}
function configPath(root) {
  return path.join(dataDir(root), CONFIG_FILE);
}

/**
 * The stored config, or {} when there is none yet. A file that exists but cannot be read
 * (Windows refuses a read while another process swaps it in) is retried first. Readers
 * then fall back to defaults as before, but a save (strict) refuses: an empty read made
 * initRepo mint a new owner and save it over the real one, so the same machine appeared
 * to teammates as a second person.
 */
function readConfigFile(root, { strict = false } = {}) {
  const file = configPath(root);
  for (let attempt = 0; ; attempt++) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
      throw new Error('not an object');
    } catch (error) {
      if (error && error.code === 'ENOENT') return {};
      if (attempt >= 4) {
        if (!strict) return {};
        const unreadable = new Error('git-connector config is unreadable; refusing to replace it');
        unreadable.code = 'CONFIG_UNREADABLE';
        throw unreadable;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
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

  // ...but never the coordination branch. The remote's HEAD symref is stale often enough -
  // on a repository where the registry was pushed first it points straight at it - and an
  // integration branch of claude-connector would resolve every claim against an orphan
  // branch, so no lock would ever finish.
  if (headBranch && !headBranch.includes('/') && headBranch !== 'claude-connector') return headBranch;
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

/**
 * @param {object} [opts]
 * @param {boolean} [opts.lazy] leave the two git-backed fields empty for the caller to fill
 *   in only if nothing overrides them. They cost most of a loadConfig and are nearly
 *   always overridden by the stored config a moment later.
 */
function defaults(root, opts = {}) {
  return {
    // Identity shown to other machines as the lock owner. `init` appends a stable
    // per-install random id (#xxxxxxxx) so two clones on the same host with the same
    // git identity can never share an owner id (which would let them GC each other's locks).
    owner: opts.lazy ? '' : defaultOwner(root),
    // Random id minted once at init; part of `owner`. See config comment above.
    installId: null,
    // A profile label is not an ownership key. Set locally by the desktop; never
    // rebuild owner from a mutable nickname once this anchor exists.
    identityOwner: null,
    displayName: '',
    displayNameUpdatedAt: null,
    profileInstallId: null,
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
    integrationBranch: opts.lazy ? '' : detectIntegrationBranch(root),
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
    // Read-only compatibility fields. All eligible local changes, including new paths,
    // are coordinated online. Git-ignored new paths and lockIgnore remain excluded.
    autoClaimLocalChanges: true,
    autoClaimNewFiles: true,
    // Publishing working-copy bytes to refs/gitconnector/wip is a separate choice from
    // publishing a claim.  Off by default; a claim remains useful without sharing bytes.
    publishWorkingCopy: false,
    publishWorkingCopyConsent: false,
    aiHints: false,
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
    // Locks older than this (and not refreshed) are treated as stale. It is also the
    // conservative repository-access lease: only after this full window without a
    // verified remote sync may another client retire an absent owner's locks.
    ttlHours: 72,
    // After this many minutes without a sign of life (see presence.js), the owner is shown as
    // "away". It is
    // deliberately only a UI signal: lunch, sleep or a short VPN outage must not give
    // somebody else's live work away. Destructive access-lease cleanup uses ttlHours.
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
    // Transfer refs are acknowledged (deleted) after a successful receive.  Abandoned
    // transfers are no longer offered after this window and are pruned by later sends.
    handoffTransferTtlHours: 168,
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
const MAX_CONFIG_REPOS = 48;
const MAX_CONFIG_RECORD_BYTES = 256 * 1024;
function rememberBounded(cache, key, value, limit) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

function sharedRegistryTip(root) {
  // An ordinary checkout keeps the pointer in its own .git. Linked worktrees, redirected
  // repositories and everything loosePointer() declines are resolved by Git itself.
  const gitDir = path.join(root, '.git');
  let ordinary = false;
  try {
    ordinary = fs.lstatSync(gitDir).isDirectory() && fs.existsSync(path.join(gitDir, 'HEAD')) &&
      !fs.existsSync(path.join(gitDir, 'commondir')) &&
      !['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_NAMESPACE'].some(name => process.env[name]);
  } catch { /* let Git answer */ }
  for (const ref of ['refs/claude-connector/registry', 'refs/remotes/origin/claude-connector']) {
    const loose = ordinary && loosePointer(path.join(gitDir, ...ref.split('/')));
    if (loose) return loose;
    const sha = gitOut(['rev-parse', '--verify', '--quiet', ref], { cwd: root });
    if (sha) return sha;
  }
  return null;
}
/**
 * Read one JSON file out of the shared registry tree.
 *
 * A future-dated `updatedAt` is refused. It is the one field an attacker can set to make
 * a record permanently win the newest-wins merge and shrug off every retraction, so a
 * record claiming to be from tomorrow is treated as if it were not there at all - the same
 * as a corrupt one.
 */
function sharedFile(root, storePath, registryTip = undefined) {
  const sha = registryTip === undefined ? sharedRegistryTip(root) : registryTip;
  if (!sha) return null;
  const key = `${root}\0${storePath}`;
  const hit = sharedCache.get(key);
  if (hit && hit.sha === sha) return hit.value;
  const raw = gitOut(['cat-file', '-p', `${sha}:${storePath}`], {
    cwd: root, maxBuffer: MAX_CONFIG_RECORD_BYTES,
  });
  let value = null;
  try { value = raw && Buffer.byteLength(raw, 'utf8') <= MAX_CONFIG_RECORD_BYTES ? JSON.parse(raw) : null; } catch { value = null; }
  if (value && value.updatedAt) {
    const t = Date.parse(value.updatedAt);
    if (Number.isFinite(t) && t > Date.now() + 5 * 60 * 1000) value = null; // dated ahead: ignored
  }
  rememberBounded(sharedCache, key, { sha, value }, MAX_CONFIG_REPOS * 2);
  return value;
}

function sharedSettings(root, registryTip) { return sharedFile(root, SETTINGS_STORE_PATH, registryTip); }
/**
 * Who owns origin-move announcements. Kept in the SAME record as the move itself, not a
 * separate owner.json: two files resolved independently by the union merge can land on
 * different sides of a tie, leaving a move whose announcer is not the recorded owner -
 * which reads as untrusted and is silently ignored. One record cannot split that way. The
 * owner half survives after the move is cleared, so ownership persists between moves.
 */
function sharedOwner(root) {
  const rec = sharedFile(root, REMOTE_MOVE_STORE_PATH);
  return rec && rec.ownerId ? { ownerId: rec.ownerId, ownerName: rec.ownerName || '' } : null;
}
function sharedRemoteMove(root, registryTip) { return sharedFile(root, REMOTE_MOVE_STORE_PATH, registryTip); }

/** A stored move is usable only if it names both ends and the new end is a real git URL. */
function validMove(m) {
  if (!m || m.cleared) return null;
  if (!m.newUrl || !m.oldUrl) return null;
  if (urlProblem(m.newUrl) || urlProblem(m.oldUrl)) return null;
  return m;
}

/**
 * Is a string a plausible git remote URL? Deliberately permissive about the HOST - the
 * whole point of a move is a new host - but it must be a real URL shape, so a typo or a
 * stray sentence can never be announced or applied. Returns an error string, or ''.
 */
function urlProblem(url) {
  const u = String(url || '').trim();
  if (!u) return 'give the repository URL';
  if (/\s/.test(u)) return 'a URL cannot contain spaces';
  // A shared remote-move record is visible to everyone who can read the coordination
  // ref.  HTTP basic-auth/userinfo frequently contains a PAT, so never let it enter that
  // record.  SSH/scp usernames (git@host:path) are identities, not embedded credentials.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      const usernameIsCredential = ['http:', 'https:', 'ftp:', 'ftps:'].includes(parsed.protocol) && parsed.username;
      if (usernameIsCredential || parsed.password) return 'remove embedded credentials from the URL';
    } catch { return 'that does not look like a git URL'; }
  }
  // scheme://host/path (https, ssh, git, ftp), scp-style user@host:path, or a local path.
  const scheme = /^(https?|ssh|git|ftps?):\/\/[^/]+\/.+/i.test(u);
  const scp = /^[^@\s]+@[^:\s]+:.+/.test(u);
  const local = /^(file:\/\/|[A-Za-z]:[\\/]|\/).+/.test(u);
  if (!scheme && !scp && !local) return 'that does not look like a git URL';
  return '';
}

/** Remove HTTP(S) userinfo before a configured remote is shown or copied to shared data. */
function redactRemoteCredentials(url) {
  const raw = String(url || '').trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    if (['http:', 'https:', 'ftp:', 'ftps:'].includes(parsed.protocol)) parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch { return ''; }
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
/**
 * Very short-lived memo of the assembled config.
 *
 * One refresh calls loadConfig four or more times - lockMap, summary, ctx, gc - and each
 * of those shells out to git. They all want the same answer about the same instant, so the
 * repeats are pure waste. Half a second is long enough to collapse one burst and far too
 * short to hold a stale value: every writer clears it explicitly anyway.
 */
const CFG_TTL_MS = 500;
const cfgCache = new Map();
const guardCfgCache = new Map();
function invalidateConfig(root) {
  if (root) { cfgCache.delete(root); guardCfgCache.delete(root); }
  else { cfgCache.clear(); guardCfgCache.clear(); }
}

function loadConfig(root) {
  const hit = cfgCache.get(root);
  // A copy per caller: several of them mutate the object they get back.
  if (hit && Date.now() - hit.at < CFG_TTL_MS) return { ...hit.cfg };
  const cfg = buildConfig(root);
  rememberBounded(cfgCache, root, { at: Date.now(), cfg }, MAX_CONFIG_REPOS);
  return { ...cfg };
}

// Editing preflight needs identity and shared integration settings, not the owner/UI
// remote-move announcement. Avoid a cold Git process for data the guard never uses.
function loadGuardConfig(root) {
  const hit = guardCfgCache.get(root);
  if (hit && Date.now() - hit.at < CFG_TTL_MS) return { ...hit.cfg };
  const cfg = buildConfig(root, { guardOnly: true });
  rememberBounded(guardCfgCache, root, { at: Date.now(), cfg }, MAX_CONFIG_REPOS);
  return { ...cfg };
}

function buildConfig(root, { guardOnly = false } = {}) {
  const stored = readConfigFile(root);
  // All fields in one config must refer to the same registry snapshot. Resolve its
  // tip once, not twice for each field; on Windows those six process launches alone
  // consumed most of the half-second config TTL even on an idle repository.
  const registryTip = sharedRegistryTip(root);
  const shared = sharedSettings(root, registryTip);

  // Work the defaults out WITHOUT the two expensive ones, then fill those in only if
  // nothing else supplies them.
  //
  // `owner` and `integrationBranch` are the only fields here that shell out to git, and
  // between them they cost most of a loadConfig - measured at ~200 ms on a small
  // repository. Both are almost always overridden a line later: owner is written at init,
  // and the integration branch comes from the stored config or from the team's shared
  // setting. So the app was paying to detect them four or more times per refresh and
  // discarding the answer every time.
  const cfg = { ...defaults(root, { lazy: true }), ...stored };
  if (shared && shared.integrationBranch) {
    cfg.integrationBranchLocal = cfg.integrationBranch;
    cfg.integrationBranch = shared.integrationBranch;
    cfg.integrationBranchSetBy = shared.setBy || '';
    cfg.integrationBranchShared = true;
  } else if (!cfg.integrationBranch) {
    cfg.integrationBranch = detectIntegrationBranch(root);
  }
  if (!cfg.owner) cfg.owner = defaultOwner(root);
  if (guardOnly) return automaticConfig(cfg);

  // The repo owner and any pending "origin moved" announcement.
  //
  // Trust is the whole game here: a move is a redirect, and the registry is a git branch
  // anyone with push can forge, so none of this is a cryptographic guarantee (there is no
  // signing). What it IS: the announcement carries who made it, the move is only ever
  // ACTED on when its announcer is the recorded owner, and applying it is always a human
  // click on a URL shown in full. That is the real safety - this just decides what to show.
  const moveRecord = sharedRemoteMove(root, registryTip);
  const owner = moveRecord && moveRecord.ownerId
    ? { ownerId: moveRecord.ownerId, ownerName: moveRecord.ownerName || '' } : null;
  const move = validMove(moveRecord);
  cfg.remoteMoveOwnerId = owner ? owner.ownerId || '' : '';
  cfg.remoteMoveOwnerName = owner ? owner.ownerName || '' : '';
  // An unclaimed registry lets anyone make the first announce (which claims ownership in
  // the same record). Once the record carries an owner, only that machine is the owner.
  cfg.isOwner = !cfg.remoteMoveOwnerId || cfg.owner === cfg.remoteMoveOwnerId;
  cfg.remoteMove = move || null;
  // Acted on only when the announcer is the recorded owner. A move announced by anyone
  // else - a forged one, or a stale race - is carried for display reasoning but never
  // trusted, so no banner and no set-url.
  cfg.remoteMoveTrusted = !!(move && cfg.remoteMoveOwnerId && move.announcedBy === cfg.remoteMoveOwnerId);
  return automaticConfig(cfg);
}

function saveConfig(root, cfg) {
  const saved = automaticConfig(cfg);
  for (const key of Object.keys(AUTOMATIC_COORDINATION)) delete saved[key];
  // Whatever path changes this installation's owner key, the earlier key stays linked to
  // it. The next sync then redirects the old presence row and moves its locks, instead of
  // teammates seeing the same machine as two people, one holding locks against the other.
  const old = readConfigFile(root, { strict: true });
  const previous = old.owner;
  if (saved.aiHints === true) {
    saved.hintsActivation = old.aiHints === true && old.hintsActivation
      ? old.hintsActivation : require('crypto').randomUUID();
  } else delete saved.hintsActivation;
  if (typeof previous === 'string' && previous && saved.owner && previous !== saved.owner) {
    saved.formerOwners = [...new Set([...(Array.isArray(saved.formerOwners) ? saved.formerOwners : []), previous])]
      .filter((owner) => owner !== saved.owner).slice(-16);
    cfg.formerOwners = saved.formerOwners;
  }
  writeJson(configPath(root), saved);
  invalidateConfig(root); // a write must be visible to the very next read
  return cfg;
}

// Offline preferences must not resolve the registry ref, remote owner or branch.
function loadLocalConfig(root) {
  return automaticConfig({ ...defaults(root, { lazy: true }), ...readConfigFile(root) });
}

/** Profile saves remain local and work offline; publication rides the next verified sync. */
function updateProfile(root, profile = {}) {
  if (!isInitialized(root)) return { ok: false, error: 'not initialised' };
  const name = String(profile.displayName || '').trim();
  const id = String(profile.installId || '');
  if (name.length > 100 || /[\u0000-\u001f\u007f]/.test(name) || (id && !/^[a-f0-9]{8,64}$/i.test(id))) {
    return { ok: false, error: 'invalid profile' };
  }
  const cfg = loadLocalConfig(root);
  const owner = cfg.identityOwner || cfg.owner;
  if (!owner) return { ok: false, error: 'missing ownership key' };
  const changed = cfg.displayName !== name || cfg.profileInstallId !== id || cfg.identityOwner !== owner;
  if (changed) {
    cfg.identityOwner = owner;
    cfg.owner = owner;
    cfg.displayName = name;
    cfg.profileInstallId = id;
    cfg.displayNameUpdatedAt = new Date(Math.max(Date.now(), (Date.parse(cfg.displayNameUpdatedAt) || 0) + 1)).toISOString();
    saveConfig(root, cfg);
  }
  return { ok: true, changed, owner, displayName: name };
}

function isInitialized(root) {
  return fs.existsSync(configPath(root));
}

module.exports = {
  loadGuardConfig,
  coordinationSettingAllowed,
  invalidateConfig,
  DATA_DIR,
  SETTINGS_STORE_PATH,
  OWNER_STORE_PATH,
  REMOTE_MOVE_STORE_PATH,
  sharedOwner,
  sharedRemoteMove,
  urlProblem,
  validMove,
  sharedSettings,
  redactRemoteCredentials,
  dataDir,
  configPath,
  defaults,
  defaultOwner,
  loadConfig,
  loadLocalConfig,
  updateProfile,
  saveConfig,
  isInitialized,
};
