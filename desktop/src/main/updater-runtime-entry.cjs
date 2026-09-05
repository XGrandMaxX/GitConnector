'use strict';

// This tracked entry is copied into the frozen stage before bundling. The build helper
// resolves this exact executor relative to electron-updater, so its internal requests
// and our credential policy share one module instance even with nested dependencies.
const transport = require('builder-util-runtime/out/httpExecutor');
if (typeof transport.addSensitiveRedirectHeader !== 'function') {
  throw new Error('Updater transport is missing safe credential redirects');
}
transport.addSensitiveRedirectHeader('DEPLOY-TOKEN');
module.exports = require('electron-updater');
