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

/** Production dependencies, transitively - the set that electron-builder packs. */
function productionTree() {
  const seen = new Map();
  const visit = (dir) => {
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return; }
    for (const name of Object.keys(pkg.dependencies || {})) {
      if (seen.has(name)) continue;
      // npm hoists, so a package may sit at the top level rather than beside its parent.
      const candidates = [
        path.join(dir, 'node_modules', name),
        path.join(DESKTOP, 'node_modules', name),
      ];
      const found = candidates.find((p) => fs.existsSync(path.join(p, 'package.json')));
      if (!found) continue;
      seen.set(name, found);
      visit(found);
    }
  };
  visit(DESKTOP);
  return seen;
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
  return { name, version: pkg.version || '', licenseName, text, homepage: pkg.homepage || '' };
}

function build() {
  const tree = productionTree();
  const entries = [...tree.entries()]
    .map(([name, dir]) => noticeFor(name, dir))
    .sort((a, b) => a.name.localeCompare(b.name));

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

module.exports = { build, productionTree };

if (require.main === module) {
  const { text, entries, missing } = build();
  const dest = path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt');
  fs.writeFileSync(dest, text);
  console.log(`third-party notices: ${entries.length} package(s) -> ${path.relative(DESKTOP, dest)}`);
  if (missing.length) {
    console.log('  no licence text found for: ' + missing.map((m) => m.name).join(', '));
  }
}
