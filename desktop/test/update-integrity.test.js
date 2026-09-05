#!/usr/bin/env node
'use strict';

const {
  normalizeBuildEntry,
  verifiedBuilds,
  sha512,
  verifyBuffer,
} = require('../src/main/update-integrity');

let pass = 0;
let fail = 0;
function check(name, condition) {
  if (condition) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

const artifact = Buffer.from('known installer bytes');
const digest = sha512(artifact);
const valid = {
  version: '1.2.3-beta.4',
  channel: 'beta',
  file: 'GitConnector-Setup-1.2.3-beta.4.exe',
  sha512: digest,
  size: artifact.length,
  sourceCommit: 'a'.repeat(40),
  sourceTag: 'v1.2.3-beta.4',
};

console.log('\n[historical update integrity]');
check('a release-produced manifest entry is accepted', !!normalizeBuildEntry(valid));
check('the exact artifact matches its SHA-512', verifyBuffer(artifact, digest));
check('changed bytes fail closed', !verifyBuffer(Buffer.from('changed installer bytes'), digest));
check('a missing digest is rejected', !normalizeBuildEntry({ ...valid, sha512: '' }));
check('a malformed digest is rejected', !normalizeBuildEntry({ ...valid, sha512: 'abc' }));
check('manifest sizes cannot bypass the installer disk bound',
  !normalizeBuildEntry({ ...valid, size: 1024 * 1024 * 1024 + 1 }) &&
  !normalizeBuildEntry({ ...valid, size: 0 }) && !normalizeBuildEntry({ ...valid, size: undefined }));
check('a filename not derived from the version is rejected',
  !normalizeBuildEntry({ ...valid, file: '../payload.exe' }));
check('channel and prerelease status must agree',
  !normalizeBuildEntry({ ...valid, channel: 'stable' }));
check('invalid source provenance is rejected',
  !normalizeBuildEntry({ ...valid, sourceCommit: 'not-a-commit' }));
check('missing source commit is rejected',
  !normalizeBuildEntry({ ...valid, sourceCommit: undefined }));
check('missing or mismatched source tag is rejected',
  !normalizeBuildEntry({ ...valid, sourceTag: undefined }) &&
  !normalizeBuildEntry({ ...valid, sourceTag: 'v9.9.9' }));
check('duplicates and unverified entries are removed',
  verifiedBuilds([valid, valid, { ...valid, file: 'other.exe' }]).length === 1);

// A historical installer download can take minutes. The operation gate must be checked
// again after staging, immediately before spawning a process that will quit the app.
const fs = require('fs');
const path = require('path');
const updaterSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'updater.js'), 'utf8')
  .replace(/\r\n/g, '\n');
const installBody = updaterSource.slice(
  updaterSource.indexOf('async function installBuild'),
  updaterSource.indexOf('\nfunction send', updaterSource.indexOf('async function installBuild'))
);
const firstBusy = installBody.indexOf('isBusy()');
const download = installBody.indexOf('await transfer');
const stagedVerify = installBody.indexOf('verifyFile', download);
const reservation = installBody.indexOf("acquireInstallReservation('historical')");
const finalManifest = installBody.indexOf('await fetchBuildList', reservation);
const finalVerify = installBody.indexOf('verifyFile', finalManifest);
const beginCloseFirst = installBody.indexOf('beginHistoricalInstall(dest, dir, reservation)');
check('historical install reserves shutdown and revalidates metadata after staging',
  firstBusy >= 0 && firstBusy < download && download < stagedVerify &&
  stagedVerify < reservation && reservation < finalManifest && finalManifest < finalVerify &&
  finalVerify < beginCloseFirst && !installBody.includes('spawn(dest'));
const closeFirstBody = updaterSource.slice(
  updaterSource.indexOf('function beginHistoricalInstall'),
  updaterSource.indexOf('/**\n * Where the update feed lives', updaterSource.indexOf('function beginHistoricalInstall'))
);
check('historical installer can launch only from the renderer closed callback',
  /targetWindow\.once\('closed', launchAndQuit\)/.test(closeFirstBody) &&
  /targetWindow\.close\(\)/.test(closeFirstBody) &&
  /const launchAndQuit = \(\) => \{[\s\S]*launchHistoricalInstall\(pending\)/.test(closeFirstBody));
check('build listing requires schemaVersion 2',
  updaterSource.includes('document.schemaVersion !== 2'));
check('runtime accepts only a read-scoped deploy token',
  updaterSource.includes("return token.startsWith('gldt-') ? token : ''"));

console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'}: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
