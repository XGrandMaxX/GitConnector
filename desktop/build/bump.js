#!/usr/bin/env node
'use strict';

/**
 * Raise the version so the next release has something to publish.
 *
 * Exists because the alternative is typing a version number by hand, and a hand-typed
 * number can only ever agree with the last release or be wrong. Every manifest is kept
 * in step by sync-version, which this delegates to.
 *
 *   node build/bump.js            0.5.0 -> 0.5.1   (a fix)
 *   node build/bump.js minor      0.5.0 -> 0.6.0   (new behaviour)
 *   node build/bump.js major      0.5.0 -> 1.0.0
 */

const path = require('path');
const { spawnSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const current = require(path.join(DESKTOP, 'package.json')).version;

const parts = String(current).split('.').map((n) => parseInt(n, 10));
if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
  console.error(`bump: package.json has an unusable version: "${current}"`);
  process.exit(1);
}

const kind = (process.argv[2] || 'patch').toLowerCase();
let [maj, min, pat] = parts;
if (kind === 'major') { maj += 1; min = 0; pat = 0; }
else if (kind === 'minor') { min += 1; pat = 0; }
else if (kind === 'patch') { pat += 1; }
else {
  console.error(`bump: don't know how to bump "${kind}" - use patch, minor or major.`);
  process.exit(1);
}

const next = `${maj}.${min}.${pat}`;
console.log(`bump: ${current} -> ${next}`);
const r = spawnSync('node', [path.join(DESKTOP, 'build', 'sync-version.js'), next],
  { cwd: DESKTOP, stdio: 'inherit' });
if (r.status !== 0) process.exit(r.status || 1);

console.log('\nNow add a "## ' + next + '" section at the top of RELEASE_NOTES.md,');
console.log('then run ship.bat (or ask Claude to release it).');
