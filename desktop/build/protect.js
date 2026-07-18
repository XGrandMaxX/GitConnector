'use strict';

/**
 * Obfuscates the JavaScript inside a packaged build (run AFTER electron-packager),
 * so the shipped app is not casually readable/copyable. Structure is preserved
 * (file names, module layout) so the worker thread and engine still load normally.
 *
 * NOTE: JS obfuscation raises the bar a lot but is not unbreakable DRM - a determined
 * attacker can still reverse-engineer a client-side app. Keep truly sensitive logic
 * server-side if you need hard protection.
 *
 * Run: node build/protect.js   (or `npm run protect` after `npm run portable`)
 */

const fs = require('fs');
const path = require('path');
const JO = require('javascript-obfuscator');

const OUT = path.join(__dirname, '..', 'release', 'GitConnector Desktop-win32-x64', 'resources');
const TARGETS = [path.join(OUT, 'app'), path.join(OUT, 'scripts')];

// Conservative options: obfuscate names/strings but DON'T rename globals or use
// eval/self-defending (those break under the renderer CSP or dynamic requires).
const OPTIONS = {
  compact: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  renameGlobals: false,
  selfDefending: false,
  debugProtection: false,
  identifierNamesGenerator: 'hexadecimal',
  stringArray: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  splitStrings: false,
  numbersToExpressions: false,
  simplify: true,
  unicodeEscapeSequence: false,
};

let count = 0;
function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js') && !e.name.endsWith('.min.js')) {
      const src = fs.readFileSync(p, 'utf8');
      try {
        const out = JO.obfuscate(src, OPTIONS).getObfuscatedCode();
        fs.writeFileSync(p, out);
        count++;
      } catch (err) {
        console.error('  ! skipped (obfuscation error):', p, '-', err.message);
      }
    }
  }
}

if (!fs.existsSync(OUT)) {
  console.error('Build output not found. Run `npm run portable` first:', OUT);
  process.exit(1);
}
for (const t of TARGETS) walk(t);
console.log(`protected: obfuscated ${count} JS file(s) in the build.`);
