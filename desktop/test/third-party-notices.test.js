#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { build, productionTree, resolveDependency } = require('../build/third-party-notices');

let pass = 0; let fail = 0;
function check(name, condition, detail = '') {
  if (condition) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? ': ' + detail : '')); }
}

function pkg(dir, data, licence = 'fixture licence') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ license: 'MIT', ...data }));
  if (licence !== null) fs.writeFileSync(path.join(dir, 'LICENSE'), licence);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'notices-tree-'));
pkg(root, { name: 'fixture', version: '1.0.0', dependencies: { one: '1', two: '1' } });
pkg(path.join(root, 'node_modules', 'one'), {
  name: 'one', version: '1.0.0', dependencies: { shared: '1' },
});
pkg(path.join(root, 'node_modules', 'two'), {
  name: 'two', version: '1.0.0', dependencies: { shared: '2', missing: '1' },
});
pkg(path.join(root, 'node_modules', 'one', 'node_modules', 'shared'), {
  name: 'shared', version: '1.0.0',
});
pkg(path.join(root, 'node_modules', 'two', 'node_modules', 'shared'), {
  name: 'shared', version: '2.0.0',
});
pkg(path.join(root, 'node_modules', 'two', 'node_modules', 'missing'), {
  name: 'missing', version: '1.0.0',
}, null);
// A dev-only hoist with the same name must not replace either runtime instance.
pkg(path.join(root, 'node_modules', 'shared'), { name: 'shared', version: '0.1.0' });

const tree = productionTree(root);
const versions = tree.map(({ dir }) => require(path.join(dir, 'package.json')))
  .filter((entry) => entry.name === 'shared').map((entry) => entry.version).sort();
check('nested runtime dependency wins over an unrelated top-level hoist',
  resolveDependency(path.join(root, 'node_modules', 'one'), 'shared', root) ===
  fs.realpathSync(path.join(root, 'node_modules', 'one', 'node_modules', 'shared')));
check('two shipped versions of one package are both retained',
  JSON.stringify(versions) === JSON.stringify(['1.0.0', '2.0.0']), JSON.stringify(versions));
check('the unrelated hoisted version is not reported', !versions.includes('0.1.0'));

const result = build(root);
check('generated notices contain both runtime versions',
  result.text.includes('shared@1.0.0') && result.text.includes('shared@2.0.0'));
check('missing licence text is reported as a release blocker',
  result.missing.length === 1 && result.missing[0].name === 'missing');

const reviewedRoot = path.join(root, 'reviewed');
pkg(reviewedRoot, { name: 'reviewed-fixture', version: '1.0.0', dependencies: { 'lazy-val': '1.0.5' } });
const reviewedDir = path.join(reviewedRoot, 'node_modules', 'lazy-val');
const reviewedPackage = {
  name: 'lazy-val', version: '1.0.5', license: 'MIT',
  author: 'Vladimir Krivosheev', repository: 'develar/lazy-val',
};
pkg(reviewedDir, reviewedPackage, null);
const reviewed = build(reviewedRoot);
check('the reviewed exact-version MIT declaration has complete attributed terms',
  reviewed.missing.length === 0 && reviewed.text.includes('Author: Vladimir Krivosheev') &&
  reviewed.text.includes('https://spdx.org/licenses/MIT.html') &&
  reviewed.text.includes('b69ad4119f1b19bdab13c61ee2fcc88d46b89071') &&
  reviewed.text.includes('Permission is hereby granted') && reviewed.text.includes('THE SOFTWARE IS PROVIDED'));
for (const [field, value] of [
  ['version', '1.0.6'], ['license', 'GPL-3.0-only'],
  ['author', 'another author'], ['repository', 'another/repository'], ['name', 'another-package'],
]) {
  pkg(reviewedDir, { ...reviewedPackage, [field]: value }, null);
  check(`reviewed notice does not mask a changed ${field}`, build(reviewedRoot).missing.length === 1);
}
pkg(reviewedDir, reviewedPackage, 'Actual upstream licence takes priority');
const withLicence = build(reviewedRoot);
check('an upstream licence file takes precedence over the reviewed notice',
  withLicence.entries[0].text === 'Actual upstream licence takes priority');

fs.rmSync(root, { recursive: true, force: true });
console.log(`\nTHIRD-PARTY NOTICES: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

