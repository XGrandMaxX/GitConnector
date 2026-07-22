'use strict';

/**
 * Builds the tree that actually gets packaged, at build/stage/.
 *
 * Two reasons this exists instead of the old protect.js:
 *
 *  1. protect.js ran AFTER electron-packager and rewrote files inside the output
 *     folder. Under electron-builder the app code lives inside app.asar, which
 *     protect.js cannot reach - so the "protected" release shipped readable source.
 *     Obfuscating BEFORE packaging is the only thing that works for both.
 *
 *  2. It swallowed per-file failures ("! skipped") and still exited 0. That was
 *     survivable when builds were hand-delivered. With auto-update, a half-obfuscated
 *     build is pushed to every install at once, so any failure here is FATAL.
 *
 * Also injects the update feed's read token (from the environment) so it is never
 * committed to the repository.
 *
 * Run: node build/stage.js [--obfuscate]
 */

const fs = require('fs');
const path = require('path');

const DESKTOP = path.join(__dirname, '..');
const STAGE = path.join(DESKTOP, 'build', 'stage');
const OBFUSCATE = process.argv.includes('--obfuscate');

// Conservative options: obfuscate names/strings but DON'T rename globals or use
// eval/self-defending (those break under the renderer CSP and dynamic requires).
// seed: THE most important option here, and it is not about secrecy.
// Without a fixed seed the obfuscator renames every identifier and reshuffles every
// string array on every run, so two builds of IDENTICAL source produce a completely
// different app.asar. Updates are delivered as block-level diffs against the previous
// installer, so a random rebuild means "nothing matches" and every user downloads the
// whole 75 MB instead of a few hundred KB. A constant seed makes builds reproducible
// and keeps the diff small.
const OPTIONS = {
  seed: 20260718,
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

let obfuscated = 0;
let copied = 0;

function copyTree(from, to, { obfuscate }) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) {
      copyTree(src, dst, { obfuscate });
      continue;
    }
    if (obfuscate && e.name.endsWith('.js') && !e.name.endsWith('.min.js')) {
      const code = fs.readFileSync(src, 'utf8');
      let out;
      try {
        const JO = require('javascript-obfuscator');
        out = JO.obfuscate(code, OPTIONS).getObfuscatedCode();
      } catch (err) {
        // Fatal on purpose - see the header comment.
        console.error(`stage: FAILED to obfuscate ${path.relative(DESKTOP, src)}: ${err.message}`);
        process.exit(1);
      }
      fs.writeFileSync(dst, out);
      obfuscated++;
    } else {
      fs.copyFileSync(src, dst);
      copied++;
    }
  }
}

/**
 * The token the app uses to READ its update feed. Scoped to downloading packages
 * only - it cannot reach source code. Written at build time from the environment so
 * it never lands in git. Absent in a dev build: the updater then stays disabled
 * rather than failing at runtime.
 */
function writeUpdateConfig() {
  const token = process.env.GITLAB_DIST_READ_TOKEN || '';
  const file = path.join(STAGE, 'src', 'main', 'update-config.json');
  fs.writeFileSync(file, JSON.stringify({ readToken: token }, null, 2) + '\n');
  console.log(token ? '  update token: injected' : '  update token: ABSENT (updater will stay disabled)');
}

/**
 * Bake the changelog into the app so "What's new" works offline and after an update.
 *
 * RELEASE_NOTES.md itself is not shipped: it is a build input, in Markdown, and parsing
 * it inside the app would put the parser (and the file) into every installation. The
 * panel only ever needs the last few versions, already structured.
 */
function writeWhatsNew() {
  const { parseVersions } = require('./release-notes');
  const md = fs.readFileSync(path.join(DESKTOP, '..', 'RELEASE_NOTES.md'), 'utf8');
  const versions = parseVersions(md, 5);
  const file = path.join(STAGE, 'src', 'main', 'whatsnew.json');
  fs.writeFileSync(file, JSON.stringify(versions, null, 2) + '\n');
  const highlights = versions.reduce((n, v) => n + v.items.filter((i) => i.highlight).length, 0);
  console.log(`  what's new: ${versions.length} version(s), ${highlights} highlighted`);
  if (!versions.length) {
    console.error("stage: RELEASE_NOTES.md produced no versions - What's new would ship empty.");
    process.exit(1);
  }
  // The interface is English; these notes are part of it. Enforced here rather than left
  // to whoever writes the next entry, because the mistake is invisible until a build has
  // already been published - the file is full of older Russian sections that still parse
  // perfectly well, and only the newest five are ever shown.
  // Judged by proportion, not by presence: an entry about the Russian interface has to be
  // able to quote it. Prose written in Russian is overwhelmingly Cyrillic; an English
  // sentence quoting a word or two is not.
  const written = (s) => {
    const cyr = (s.match(/[Ѐ-ӿ]/g) || []).length;
    const lat = (s.match(/[A-Za-z]/g) || []).length;
    return cyr + lat >= 40 && cyr > (cyr + lat) * 0.3;
  };
  const cyrillic = versions.filter((v) => v.items.some((i) => written(i.title + ' ' + i.body)));
  if (cyrillic.length) {
    console.error(
      'stage: these versions read as written in Russian, and What\'s new would show them: ' +
      cyrillic.map((v) => v.version).join(', ') +
      '\n  Release notes are English-only until the interface itself is translated.' +
      '\n  Quoting a Russian word or two inside an English sentence is fine.'
    );
    process.exit(1);
  }
}

/**
 * Regenerated on every build. A notice file that lists yesterday's dependencies is
 * worse than none: it makes a false statement about what is inside the installer.
 */
function writeThirdPartyNotices() {
  const { build } = require('./third-party-notices');
  const { text, entries, missing } = build();
  fs.writeFileSync(path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt'), text);
  console.log(`  third-party notices: ${entries.length} package(s)` +
    (missing.length ? `, no licence text for ${missing.map((m) => m.name).join(', ')}` : ''));
}

function main() {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });

  copyTree(path.join(DESKTOP, 'src'), path.join(STAGE, 'src'), { obfuscate: OBFUSCATE });
  // The coordination engine ships as extraResources and must be obfuscated too.
  copyTree(path.join(DESKTOP, '..', 'scripts'), path.join(STAGE, 'scripts'), { obfuscate: OBFUSCATE });
  writeUpdateConfig();
  writeWhatsNew();
  writeThirdPartyNotices();

  console.log(
    `stage: ${OBFUSCATE ? 'obfuscated ' + obfuscated + ' file(s), ' : ''}copied ${copied} file(s) -> build/stage`
  );
  if (OBFUSCATE && obfuscated === 0) {
    console.error('stage: --obfuscate was requested but nothing was obfuscated. Refusing to continue.');
    process.exit(1);
  }
}

main();
