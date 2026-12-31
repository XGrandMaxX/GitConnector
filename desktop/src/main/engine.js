'use strict';

/**
 * Resolves the shared git-connector engine (../scripts) both in development and
 * inside a packaged app. In dev the engine sits at <repo>/scripts; when packaged
 * with electron-builder it is copied to resources/scripts (see extraResources).
 * All engine access in the desktop app goes through this single module.
 */

const path = require('path');

function resolveBase() {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'scripts'), // dev: GitConnector/scripts
    process.resourcesPath ? path.join(process.resourcesPath, 'scripts') : null, // packaged
    path.join(__dirname, '..', '..', 'scripts'), // fallback (scripts bundled next to src)
  ].filter(Boolean);
  for (const base of candidates) {
    try {
      require.resolve(path.join(base, 'connector.js'));
      return base;
    } catch {
      /* try next */
    }
  }
  throw new Error('git-connector engine not found in: ' + candidates.join(', '));
}

const base = resolveBase();

module.exports = {
  base,
  hints: require(path.join(base, 'ai-hints')),
  coordinationMode: require(path.join(base, 'coordination-mode')),
  connector: require(path.join(base, 'connector')),
  config: require(path.join(base, 'config')),
  gitstore: require(path.join(base, 'gitstore')),
  locks: require(path.join(base, 'locks')),
  queue: require(path.join(base, 'queue')),
  presence: require(path.join(base, 'presence')),
  deferred: require(path.join(base, 'deferred')),
  util: require(path.join(base, 'util')),
  auth: require(path.join(base, 'auth-status')),
  delivery: require(path.join(base, 'delivery')),
  transfer: require(path.join(base, 'transfer')),
};
