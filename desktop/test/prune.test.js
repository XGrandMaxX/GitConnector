#!/usr/bin/env node
'use strict';

/**
 * Which installers the registry cleanup would delete.
 *
 * Kept away from the network on purpose: the consequence of a wrong answer here is
 * deleted release artifacts, so the decision is made by a pure function and checked
 * against a fabricated listing rather than against whatever the server happens to hold.
 */

const { parseVersion, compareVersions, plan, releasePackage } = require('../build/prune-packages');

let PASS = 0;
let FAIL = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}

const file = (name, id, when = '2026-07-20T10:00:00Z', size = 79000000) =>
  ({ id, file_name: name, created_at: when, size });
const exe = (v, id, when) => file(`GitConnector-Setup-${v}.exe`, id, when);
const map = (v, id) => file(`GitConnector-Setup-${v}.exe.blockmap`, id, undefined, 100000);
const names = (list) => list.map((f) => f.file_name).sort();

console.log('\n[version parsing]');
check('a stable version parses', JSON.stringify(parseVersion('GitConnector-Setup-0.14.4.exe')) ===
  JSON.stringify({ major: 0, minor: 14, patch: 4, pre: '' }));
check('a beta version keeps its tag', parseVersion('GitConnector-Setup-0.15.0-beta.2.exe').pre === 'beta.2');
check('latest.yml is not a version', parseVersion('latest.yml') === null);
check('a blockmap is not an installer', parseVersion('GitConnector-Setup-0.14.4.exe.blockmap') === null);

console.log('\n[ordering]');
const V = (s) => parseVersion(`GitConnector-Setup-${s}.exe`);
check('0.9.9 is older than 0.10.0', compareVersions(V('0.9.9'), V('0.10.0')) < 0);
check('0.14.4 is older than 0.14.10', compareVersions(V('0.14.4'), V('0.14.10')) < 0);
check('a beta comes before its release', compareVersions(V('1.0.0-beta.1'), V('1.0.0')) < 0);
check('beta.2 comes after beta.1', compareVersions(V('1.0.0-beta.1'), V('1.0.0-beta.2')) < 0);
check('beta.10 comes after beta.9 (numeric, not text)',
  compareVersions(V('1.0.0-beta.9'), V('1.0.0-beta.10')) < 0);

console.log('\n[what gets deleted]');

{
  const packages = [
    { id: 1, package_type: 'generic', name: 'unrelated', version: 'latest' },
    { id: 2, package_type: 'npm', name: 'gitconnector', version: 'latest' },
    { id: 3, package_type: 'generic', name: 'gitconnector', version: 'latest' },
  ];
  check('cleanup selects only the exact configured generic package',
    releasePackage(packages, 'gitconnector', 'latest').id === 3);
  let ambiguous = false;
  try { releasePackage([...packages, { ...packages[2], id: 4 }], 'gitconnector', 'latest'); }
  catch { ambiguous = true; }
  check('ambiguous release packages fail closed', ambiguous);
}

{
  // 12 stable releases, keep 10.
  const files = [];
  for (let i = 1; i <= 12; i++) files.push(exe(`0.1.${i}`, i));
  const p = plan(files, 10);
  check('the oldest two go', p.remove.length === 2, JSON.stringify(names(p.remove)));
  check('...and they are the oldest two',
    JSON.stringify(names(p.remove)) === JSON.stringify(names([exe('0.1.1'), exe('0.1.2')])),
    JSON.stringify(names(p.remove)));
  check('the newest is never touched',
    !names(p.remove).includes('GitConnector-Setup-0.1.12.exe'));
}

{
  // Channels are counted apart: 12 stable + 12 beta, keep 10 of each.
  const files = [];
  for (let i = 1; i <= 12; i++) files.push(exe(`0.2.${i}`, i));
  for (let i = 1; i <= 12; i++) files.push(exe(`0.3.0-beta.${i}`, 100 + i));
  const p = plan(files, 10);
  check('each channel keeps ten', p.byChannel.stable.keeping === 10 && p.byChannel.beta.keeping === 10,
    JSON.stringify(p.byChannel));
  check('betas do not push stable versions out',
    names(p.remove).filter((n) => !n.includes('beta')).length === 2, JSON.stringify(names(p.remove)));
  check('...and stable does not push betas out',
    names(p.remove).filter((n) => n.includes('beta')).length === 2, JSON.stringify(names(p.remove)));
}

{
  const files = [];
  for (let i = 1; i <= 10; i++) files.push(exe(`0.25.${i}`, i));
  const orphan = exe('0.25.99', 99);
  files.push(orphan);
  const advertised = files.filter((item) => item !== orphan).map((item) => item.file_name);
  const p = plan(files, 10, advertised);
  check('manifest-authoritative cleanup removes an unverified orphan, not an advertised rollback',
    p.remove.length === 1 && p.remove[0].file_name === orphan.file_name &&
    advertised.every((name) => p.keep.some((item) => item.file_name === name)),
    JSON.stringify(names(p.remove)));
}

{
  // The feed files are the channel itself - deleting one takes it offline.
  const files = [file('latest.yml', 900), file('beta.yml', 901)];
  for (let i = 1; i <= 15; i++) files.push(exe(`0.4.${i}`, i));
  const p = plan(files, 10);
  check('latest.yml is never removed', !names(p.remove).includes('latest.yml'));
  check('beta.yml is never removed', !names(p.remove).includes('beta.yml'));
}

{
  // A blockmap without its installer is unusable, so they travel together.
  const files = [];
  for (let i = 1; i <= 12; i++) { files.push(exe(`0.5.${i}`, i)); files.push(map(`0.5.${i}`, 200 + i)); }
  const p = plan(files, 10);
  const removed = names(p.remove);
  check('a dropped installer takes its blockmap',
    removed.includes('GitConnector-Setup-0.5.1.exe') &&
    removed.includes('GitConnector-Setup-0.5.1.exe.blockmap'), JSON.stringify(removed));
  check('a kept installer keeps its blockmap',
    !removed.includes('GitConnector-Setup-0.5.12.exe.blockmap'), JSON.stringify(removed));
}

{
  // Uploading the same name twice leaves two stored copies; only the newer is reachable.
  const files = [
    exe('0.6.0', 1, '2026-07-18T10:00:00Z'),
    exe('0.6.0', 2, '2026-07-19T10:00:00Z'),
    exe('0.6.1', 3),
  ];
  const p = plan(files, 10);
  check('a superseded upload is removed even when the version is kept',
    p.remove.length === 1 && p.remove[0].id === 1, JSON.stringify(p.remove.map((f) => f.id)));
}

{
  // Fewer than the limit: nothing to do.
  const files = [exe('0.7.0', 1), exe('0.7.1', 2), file('latest.yml', 3)];
  const p = plan(files, 10);
  check('a small registry loses nothing', p.remove.length === 0, JSON.stringify(names(p.remove)));
}

{
  // An interrupted run leaves blockmaps whose installer is already gone.
  const files = [exe('0.8.0', 1), map('0.8.0', 2), map('0.7.9', 3)];
  const p = plan(files, 10);
  check('a blockmap with no installer is cleaned up',
    p.remove.length === 1 && p.remove[0].file_name === 'GitConnector-Setup-0.7.9.exe.blockmap',
    JSON.stringify(names(p.remove)));
}

{
  // Every release re-uploads the feed, and every upload is stored.
  const files = [
    exe('0.9.0', 1),
    file('latest.yml', 10, '2026-07-18T10:00:00Z', 1200),
    file('latest.yml', 11, '2026-07-19T10:00:00Z', 1200),
    file('latest.yml', 12, '2026-07-20T10:00:00Z', 1200),
    file('beta.yml', 20, '2026-07-19T10:00:00Z', 1200),
    file('beta.yml', 21, '2026-07-20T10:00:00Z', 1200),
  ];
  const p = plan(files, 10);
  const ids = p.remove.map((f) => f.id).sort((a, b) => a - b);
  check('old copies of the feed are removed', JSON.stringify(ids) === JSON.stringify([10, 11, 20]),
    JSON.stringify(ids));
  check('...but the newest copy of each channel stays',
    !p.remove.some((f) => f.id === 12 || f.id === 21), JSON.stringify(ids));
}

console.log(`\n${FAIL === 0 ? 'ALL PASS' : 'FAILURES'}: ${PASS} passed, ${FAIL} failed`);
if (FAIL) { for (const f of fails) console.log('  - ' + f); process.exitCode = 1; }
