'use strict';
const assert = require('assert/strict');
const crypto = require('crypto');
const { normalizeReleaseDate, normalizeBuildEntry } = require('../src/main/update-integrity');
const { assembleManifest, verifyPublishedManifest } = require('../build/release-manifest');
const { activityOf } = require('../src/main/usage-activity');
let passed = 0;
const check = (value, message) => { assert(value, message); passed++; };
check(normalizeReleaseDate('2026-10-02T23:59:00Z') === '2026-10-02', 'date strips time, not calendar day');
check(normalizeReleaseDate('2024-02-29') === '2024-02-29', 'valid leap day survives');
for (const invalid of ['2026-02-29', '2026-13-01', '<script>', 17234, {}, '2026-10-02 trailing', '2026-10-02Tbroken', '2026-10-02T25:00:00Z']) {
  check(!normalizeReleaseDate(invalid), 'bad date is not invented or echoed');
}
const entry = (version, date) => ({ version, channel: 'stable', file: `GitConnector-Setup-${version}.exe`, size: 32,
  sha512: crypto.createHash('sha512').update('fixture').digest('base64'), sourceCommit: 'a'.repeat(40), sourceTag: 'v' + version, date });
const current = entry('0.38.0', '2026-10-02'), previous = entry('0.37.2');
const shipSource = require('fs').readFileSync(require('path').join(__dirname, '../build/ship.js'), 'utf8');
const currentBuildSource = /const current = \{([\s\S]*?)\n    \};/.exec(shipSource);
check(currentBuildSource && /date:\s*new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(currentBuildSource[1]),
  'release coordinator supplies the publication date to the current manifest entry');
const manifest = assembleManifest({ current, previous: [previous], registry: [{ file: previous.file, size: 32, date: '2026-09-30T13:14:15Z' }] });
check(manifest.builds[0].date === '2026-10-02' && manifest.builds[1].date === '2026-09-30', 'older verified release date is backfilled from registry');
const withOlderDate = assembleManifest({ current, previous: [entry('0.37.2', '2026-09-29')], registry: [{ file: previous.file, size: 32, date: '2026-09-30' }] });
check(withOlderDate.builds[1].date === '2026-09-29', 'original release date cannot be changed by a new upload date');
check(verifyPublishedManifest({ status: 200, body: JSON.stringify(manifest) }, manifest).builds[0].date === current.date,
  'published manifest readback includes dates');
assert.throws(() => verifyPublishedManifest({ status: 200, body: JSON.stringify(withOlderDate) }, manifest)); passed++;
check(!normalizeBuildEntry({ ...current, sha512: 'invalid', date: '2026-10-02' }), 'date never bypasses integrity checks');
check(!normalizeBuildEntry(entry('0.38.0', 'bad')).date, 'unknown date leaves a valid executable entry intact');
const bucket = 300000;
check(activityOf(new Set([0, bucket, bucket]), 0, bucket * 2).durationMs === bucket * 2, 'overlapping sessions count once');
check(activityOf(new Set([0, bucket * 4]), 0, bucket * 5).durationMs === bucket * 2, 'idle intervals are not counted');
const partial = activityOf(new Set([0, bucket]), 150000, 450000, true);
check(partial.durationMs === 300000 && partial.estimated && partial.partial && partial.scope === 'repository', 'reset and now clip intervals and disclose estimate/partial scope');
check(activityOf(new Set(), 0, bucket).durationMs === 0, 'no log evidence means zero activity');
console.log(`ALL PASS: settings data ${passed} checks; dates, manifest readback, bounded activity estimates`);
