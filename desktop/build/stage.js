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
  const {
    parseVersions, compactNotes, englishBlock, russianShortBlock, topBullets,
    readsRussianSummary, readsPredominantlyRussianSummary,
  } = require('./release-notes');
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
  // Both interface languages must carry the same authored entries. A missing translation
  // silently falls back to English in the renderer, which is useful for old history but is
  // exactly the mistake this build gate must catch for a release that is about to ship.
  // Judge prose by proportion: technical names may stay Latin in Russian, and an English
  // sentence may legitimately quote a Russian label.
  const readsRussian = (s) => {
    const cyr = (s.match(/[Ѐ-ӿ]/g) || []).length;
    const lat = (s.match(/[A-Za-z]/g) || []).length;
    return cyr + lat >= 40 && cyr > (cyr + lat) * 0.3;
  };
  const englishInRussian = versions.filter((v) => v.items.some((i) => readsRussian(i.title + ' ' + i.body)));
  if (englishInRussian.length) {
    console.error(
      'stage: the English release notes read as Russian for: ' +
      englishInRussian.map((v) => v.version).join(', ')
    );
    process.exit(1);
  }
  const missingRussian = versions.filter((v) => !v.itemsRu || !v.itemsRu.length);
  const mismatched = versions.filter((v) => v.itemsRu && v.itemsRu.length && v.itemsRu.length !== v.items.length);
  const russianInEnglish = versions.filter((v) =>
    v.itemsRu && v.itemsRu.length && v.itemsRu.some((i) => !readsRussian(i.title + ' ' + i.body)));
  const mismatchedHighlights = versions.filter((v) =>
    v.itemsRu && v.itemsRu.length === v.items.length &&
    v.items.some((item, i) => item.highlight !== v.itemsRu[i].highlight));
  const missingEnglishSummary = versions.filter((v) => !compactNotes(md, v.version, 'en'));
  const missingRussianSummary = versions.filter((v) => !compactNotes(md, v.version, 'ru'));
  const englishSummaryReadsRussian = versions.filter((v) =>
    topBullets(englishBlock(md, v.version)).some(readsPredominantlyRussianSummary));
  const russianSummaryReadsEnglish = versions.filter((v) => {
    const bullets = topBullets(russianShortBlock(md, v.version));
    return bullets.length && bullets.some((bullet) => !readsRussianSummary(bullet));
  });
  if (missingRussian.length || mismatched.length || russianInEnglish.length ||
      mismatchedHighlights.length || missingEnglishSummary.length ||
      missingRussianSummary.length || englishSummaryReadsRussian.length ||
      russianSummaryReadsEnglish.length) {
    const why = [];
    if (missingRussian.length) why.push('missing Russian: ' + missingRussian.map((v) => v.version).join(', '));
    if (mismatched.length) why.push('different EN/RU item count: ' + mismatched.map((v) => v.version).join(', '));
    if (russianInEnglish.length) why.push('Russian block reads as English: ' + russianInEnglish.map((v) => v.version).join(', '));
    if (mismatchedHighlights.length) why.push('different EN/RU highlights: ' + mismatchedHighlights.map((v) => v.version).join(', '));
    if (missingEnglishSummary.length) why.push('missing short: ' + missingEnglishSummary.map((v) => v.version).join(', '));
    if (missingRussianSummary.length) why.push('missing short-ru: ' + missingRussianSummary.map((v) => v.version).join(', '));
    if (englishSummaryReadsRussian.length) why.push('short reads as Russian: ' + englishSummaryReadsRussian.map((v) => v.version).join(', '));
    if (russianSummaryReadsEnglish.length) why.push('short-ru reads as English: ' + russianSummaryReadsEnglish.map((v) => v.version).join(', '));
    console.error('stage: bilingual release notes are incomplete.\n  ' + why.join('\n  '));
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
