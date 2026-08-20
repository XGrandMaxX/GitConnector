#!/usr/bin/env node
'use strict';

/**
 * Runtime smoke for the STAGED usage worker.
 *
 * The ordinary unit test loads readable source. Releases ship the obfuscated copy under
 * build/stage, where a renamed path or broken worker_threads boundary would otherwise appear
 * only after installation. Run this after stage.js and before upload.
 */

const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');

const desktop = path.join(__dirname, '..');
const mainDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(desktop, 'build', 'stage', 'src', 'main');
const serviceFile = path.join(mainDir, 'usage-service.js');

(async () => {
  assert.ok(fs.existsSync(serviceFile), `staged usage service is missing: ${serviceFile}`);
  assert.ok(fs.existsSync(path.join(mainDir, 'usage-worker.js')), 'staged usage worker is missing');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-staged-usage-'));
  const previousUserProfile = process.env.USERPROFILE;
  const previousHome = process.env.HOME;
  process.env.USERPROFILE = temp;
  process.env.HOME = temp;
  let service = null;
  let smokeTimer = null;
  try {
    service = require(serviceFile);
    const timeout = new Promise((_, reject) => {
      // Production deliberately unrefs its worker and watchdog so they never delay app
      // shutdown. This smoke must keep its independent timeout referenced; otherwise
      // Node may exit 0 with the Promise pending and publish a broken staged worker.
      smokeTimer = setTimeout(() => reject(new Error('staged usage worker did not answer')), 15000);
    });
    const answer = await Promise.race([
      service.get(path.join(temp, 'repo'), { resets: {} }),
      timeout,
    ]);
    assert.ok(answer && Array.isArray(answer.connectors), 'worker response is not structured-cloneable usage data');
    console.log('staged usage worker smoke: ok');
  } finally {
    if (smokeTimer) clearTimeout(smokeTimer);
    if (service && typeof service.dispose === 'function') await service.dispose();
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
