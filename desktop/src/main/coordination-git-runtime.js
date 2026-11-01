'use strict';
const path = require('path');
const runtime = require('./git-runtime');

// Worker modules and process.env are independent of the Electron main process.
// Resolve and validate the packaged executable inside each worker as well.
function initialize(util, { directory = __dirname, resourcesPath = process.resourcesPath,
  platform = process.platform, activate = runtime.activateBundledGit,
  command = runtime.gitCommand } = {}) {
  const packaged = !!resourcesPath && path.resolve(directory) ===
    path.resolve(resourcesPath, 'app.asar', 'src', 'main');
  if (!packaged) return { bundled: false };
  const result = activate({ packaged, resourcesPath, platform });
  if (result.bundled) util.configureGitExecution({ command: command() });
  return result;
}
module.exports = { initialize };
