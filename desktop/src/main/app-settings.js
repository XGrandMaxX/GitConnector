'use strict';

/**
 * Machine-global settings for the GitConnector Desktop app itself (theme, display
 * name, notifications). Stored in the app's userData dir - this is app-only and never
 * touches git config, Fork, or the shared lock registry.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const appearance = require('../renderer/appearance');

let file = null;
let cache = null;

function init(userDataDir) {
  file = path.join(userDataDir, 'app-settings.json');
}

function defaults() {
  return {
    theme: 'dark',
    terminalSounds: false,
    terminalAnimations: true,
    username: '',
    profileStyle: require('../renderer/profile-style').defaults(),
    notifications: true,
    // Default online; pausing coordination never disables manual repository Git.
    offlineMode: false,
    // Looking up a commit avatar discloses its author email to the repository's GitLab
    // host. Keep initials unless the user explicitly enables that network lookup.
    avatarsEnabled: false,
    // Briefly mark the destination row after Stage / Unstage. This is visual feedback only
    // and stays optional for people who prefer a completely still changes list.
    stageMoveHighlight: true,
    recentFileIndicators: false,
    changeSort: 'path',
    recentFilter: 'all',
    // Whole-interface zoom; the settings dialog stays at a readable recovery size.
    textScale: 100,
    // Which colour scheme the code in a diff wears: 'jb' (JetBrains) or 'vs' (Visual Studio).
    // Remembered because it is a preference about reading, not about the file being read.
    codeTheme: 'jb',
    // Interface language: English on a fresh install. A saved choice is preserved.
    // Anything the chosen bundle does not carry falls
    // back to English rather than to the key, so a partial translation reads as mixed
    // rather than as damage.
    language: 'en',
    // Which update feed to follow: 'stable' or 'beta'. A stable release is published
    // to both feeds, so beta means "sooner", never "older".
    updateChannel: 'stable',
    // Launch with Windows. On by default: this is a coordination tool, and a lock nobody
    // is publishing helps nobody - the app should be running whenever the machine is. It
    // starts into the tray (see the --autostart arg), so a default-on autostart does not
    // put a window in the person's face on every boot.
    autoStart: true,
    // How often (seconds) the app fetches the shared lock registry - i.e. the max delay
    // before you see a teammate's lock. Git-native has no push, so this is the floor;
    // sub-second "instant red" would need the optional SaaS backend.
    pollSeconds: 3,
    // Pane sizes in px; 0 means "let the stylesheet decide". Remembered so a layout the
    // user set up survives a restart.
    layout: { sidebar: 224, leftPane: 0, commitBox: 0, term: 0 },
    // Whether the git console panel was left open.
    termOpen: false,
    // The repository that was open last. Re-opened at startup so its shared state is fetched
    // and shown at once - a teammate's lock made while the app was closed is visible on
    // launch, instead of only after the repo is clicked (which is what left people thinking
    // nothing had synced). Empty until a repo has been opened.
    lastRepo: '',
    // Repositories where the coordination hook was removed by hand. It installs itself
    // everywhere else, but removing it has to STAY removed - an app that reinstates a
    // thing you deliberately deleted is not helping, and the second time it happens you
    // stop trusting anything it says it did.
    hookOptOut: [],
    installId: crypto.randomBytes(4).toString('hex'),
  };
}

function save() {
  let temporary, fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    temporary = file + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(cache, null, 2)); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined; fs.renameSync(temporary, file); return true;
  } catch {
    /* best effort */
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
  }
}

function get() {
  if (cache) return cache;
  try {
    cache = { ...defaults(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    cache = defaults();
    save();
  }
  // A GitLab key from when the Team tab existed. Nothing reads it any more, so an account
  // credential must not stay on disk in plain text.
  if ('gitlabTokens' in cache) { delete cache.gitlabTokens; save(); }
  if (!cache.installId) {
    cache.installId = crypto.randomBytes(4).toString('hex');
    save();
  }
  normalize();
  return cache;
}

function normalize() {
  cache.notifications = cache.notifications !== false;
  cache.notificationOptions = require('./branch-notifications').normalize(cache.notificationOptions);
  cache.textScale=appearance.scale(cache.textScale);
  cache.theme=appearance.theme(cache.theme);
  cache.terminalSounds = cache.terminalSounds === true;
  cache.terminalAnimations = cache.terminalAnimations !== false;
  cache.language=appearance.language(cache.language);
  cache.recentFileIndicators=cache.recentFileIndicators===true;
  cache.changeSort=cache.recentFileIndicators&&cache.changeSort==='recent'?'recent':'path';
  cache.recentFilter=appearance.recentFilter(cache.recentFilter);
}

function set(patch, { strict = false } = {}) {
  const previous = get();
  cache = { ...previous, ...(patch || {}) };
  cache.offlineMode = cache.offlineMode === true;
  // Clamped here as well as in the renderer, because this value is persisted and read
  // back at startup: a bad one written by an older build, a hand edit, or a future caller
  // would otherwise leave a window whose text is too small to reach this setting again.
  normalize();
  if (!save() && strict) { cache = previous; throw new Error('PROFILE_SAVE'); }
  return cache;
}

/**
 * Settings for the renderer, with secrets removed.
 *
 * There are none left: `get` removes the key an older version stored here.
 */
function getPublic() {
  return { ...get() };
}

module.exports = { init, get, set, getPublic };
