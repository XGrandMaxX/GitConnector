'use strict';

/**
 * Machine-global settings for the GitConnector Desktop app itself (theme, display
 * name, notifications). Stored in the app's userData dir - this is app-only and never
 * touches git config, Fork, or the shared lock registry.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let file = null;
let cache = null;

function init(userDataDir) {
  file = path.join(userDataDir, 'app-settings.json');
}

function defaults() {
  return { theme: 'dark', username: '', notifications: true, installId: crypto.randomBytes(4).toString('hex') };
}

function save() {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache, null, 2));
  } catch {
    /* best effort */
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
  if (!cache.installId) {
    cache.installId = crypto.randomBytes(4).toString('hex');
    save();
  }
  return cache;
}

function set(patch) {
  cache = { ...get(), ...(patch || {}) };
  save();
  return cache;
}

module.exports = { init, get, set };
