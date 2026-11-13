'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Initialization tests must not inherit the source checkout's Git repository.
function standaloneProjectFixture() {
  let base = path.resolve(process.env.GC_TEST_PROJECT_ROOT || os.tmpdir());
  for (let directory = base; ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, '.git'))) base = path.dirname(directory);
    if (path.dirname(directory) === directory) break;
  }
  base = path.join(base, 'gitconnector-test-cache');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'connect-project-'));
  return { root, cleanup() {
    if (path.dirname(root) !== base || fs.realpathSync(root) !== root || !path.basename(root).startsWith('connect-project-')) {
      throw new Error('Unexpected standalone fixture boundary');
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } };
}

module.exports = { standaloneProjectFixture };
