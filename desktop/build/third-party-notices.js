'use strict';

/**
 * Collect the licence of every package that actually ships inside the application.
 *
 * The product itself is proprietary, which changes nothing about the obligations that
 * come with the packages bundled into it: MIT and BSD both require their notice to travel
 * with any distribution, and "we did not write it" is not an exemption. Electron and
 * Chromium already place their own files next to the executable; everything reached
 * through `dependencies` ends up inside app.asar with no notice at all unless one is put
 * there deliberately.
 *
 * Generated rather than maintained by hand, because the list changes whenever a dependency
 * is added or updated and a stale notice file is worse than none: it states something
 * untrue about what is being shipped.
 */

const fs = require('fs');
const path = require('path');

const DESKTOP = path.join(__dirname, '..');
const LICENSE_NAMES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'LICENCE.md', 'license', 'license.md'];

/** Resolve exactly as Node would, but never escape the desktop dependency tree. */
function resolveDependency(dir, name, root = DESKTOP) {
  const boundary = path.resolve(root);
  let current = path.resolve(dir);
  for (;;) {
    // Node skips appending a second node_modules component while walking upwards.
    if (path.basename(current) !== 'node_modules') {
      const candidate = path.join(current, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
    }
    if (current === boundary) break;
    const parent = path.dirname(current);
    const rel = path.relative(boundary, parent);
    if (parent === current || rel === '..' || rel.startsWith('..' + path.sep)) break;
    current = parent;
  }
  return null;
}

/** Production dependencies, transitively - the set that electron-builder packs. */
function productionTree(root = DESKTOP) {
  const seen = new Map();
  const visit = (dir) => {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return; }
    for (const name of Object.keys(pkg.dependencies || {})) {
      const found = resolveDependency(dir, name, root);
      if (!found) continue;
      // Key by physical package, not package name: two runtime versions carry two notices.
      if (seen.has(found)) continue;
      seen.set(found, { name, dir: found });
      visit(found);
    }
  };
  visit(root);
  return [...seen.values()];
}

function noticeFor(name, dir) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { /* keep going */ }
  const licenseName = typeof pkg.license === 'string'
    ? pkg.license
    : (pkg.license && pkg.license.type) || (Array.isArray(pkg.licenses) && pkg.licenses[0] && pkg.licenses[0].type) || 'see below';
  let text = '';
  for (const f of LICENSE_NAMES) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) { text = fs.readFileSync(p, 'utf8').trim(); break; }
  }
  // This exact published package declares MIT but omits a licence file, including
  // at its upstream gitHead. The reviewed notice explains its SPDX provenance;
  // it is NOT represented as a copied upstream licence. Do not generalise this
  // to arbitrary packages or future versions with a missing licence.
  if (!text && name === 'lazy-val' && pkg.name === name && pkg.version === '1.0.5' &&
      pkg.license === 'MIT' && pkg.author === 'Vladimir Krivosheev' &&
      pkg.repository === 'develar/lazy-val') {
    text = fs.readFileSync(path.join(__dirname, 'licenses', 'lazy-val-1.0.5.txt'), 'utf8').trim();
  }
  return { name, version: pkg.version || '', licenseName, text:text.replace(/\r\n/g,'\n'), homepage: pkg.homepage || '' };
}

function build(root = DESKTOP) {
  const entries = productionTree(root)
    .map(({ name, dir }) => noticeFor(name, dir))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

  const missing = entries.filter((e) => !e.text);
  const out = [
    'THIRD-PARTY NOTICES',
    '',
    'GitConnector is proprietary. The components listed here are not: each ships under its',
    'own licence, reproduced in full below, and remains the property of its owners.',
    '',
    'Electron and Chromium carry their own notices next to the executable',
    '(LICENSE.electron.txt and LICENSES.chromium.html).',
    '',
    'Windows builds also include the unmodified official Git for Windows MinGit runtime.',
    'Its GPL licence and component licences are preserved under resources/git/',
    '(LICENSE.txt and the bundled licence directories).',
    'Git source: https://github.com/git-for-windows/git/tree/v' + require('../src/main/git-runtime-release.json').version,
    'Build and component sources: https://github.com/git-for-windows/build-extra',
    '',
    'Windows builds include the unmodified official Git LFS runtime. Its MIT/BSD and',
    'dependency licences are reproduced under resources/git-lfs/LICENSE.txt.',
    'Git LFS source: https://github.com/git-lfs/git-lfs/tree/v' + require('../src/main/git-lfs-release.json').version,
    '',
    '='.repeat(78),
    '',
  ];
  for (const e of entries) {
    out.push(`${e.name}@${e.version} - ${e.licenseName}`);
    if (e.homepage) out.push(e.homepage);
    out.push('');
    out.push(e.text || '(no licence file shipped in the package; see the licence named above)');
    out.push('');
    out.push('-'.repeat(78));
    out.push('');
  }
  return { text: out.join('\n'), entries, missing };
}

module.exports = { build, productionTree, resolveDependency };

if (require.main === module) {
  const { text, entries, missing } = build();
  const dest = path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt');
  fs.writeFileSync(dest, text);
  console.log(`third-party notices: ${entries.length} package(s) -> ${path.relative(DESKTOP, dest)}`);
  if (missing.length) {
    console.error('  no licence text found for: ' + missing.map((m) => `${m.name}@${m.version}`).join(', '));
    process.exitCode = 1;
  }
}
