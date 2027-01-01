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
 * Public builds contain no update credential. Legacy private deployments may
 * supply a scoped read token through the environment, never through Git.
 *
 * Run: node build/stage.js [--obfuscate]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const DESKTOP = path.join(__dirname, '..');
const ROOT = path.join(DESKTOP, '..');
const STAGE = path.join(DESKTOP, 'build', 'stage');
const OBFUSCATE = process.argv.includes('--obfuscate');
const TRACKED_ONLY = process.argv.includes('--tracked-only');
const SOURCE_COMMIT_ARG = process.argv.find((arg) => arg.startsWith('--source-commit='));
const SOURCE_COMMIT = SOURCE_COMMIT_ARG ? SOURCE_COMMIT_ARG.slice('--source-commit='.length) : '';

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
  // Encoding/rotating thousands of literal strings adds work to every startup/worker.
  // The translation bundle alone spent ~148 ms decoding versus ~3 ms with direct indexed
  // literals. Identifier/string-array obfuscation stays; encoded strings never formed an
  // access-control boundary (IPC validation, sandboxing and ASAR integrity checks do that).
  stringArrayEncoding: [],
  stringArrayRotate: false,
  stringArrayThreshold: 0.75,
  splitStrings: false,
  numbersToExpressions: false,
  simplify: true,
  unicodeEscapeSequence: false,
};

let obfuscated = 0;
let copied = 0;

function writeContent(label, content, dst, { obfuscate }) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (obfuscate && label.endsWith('.js') && !label.endsWith('.min.js')) {
    const code = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
    let out;
    try {
      const JO = require('javascript-obfuscator');
      out = JO.obfuscate(code, OPTIONS).getObfuscatedCode();
    } catch (err) {
      // Fatal on purpose - see the header comment.
      console.error(`stage: FAILED to obfuscate ${label}: ${err.message}`);
      process.exit(1);
    }
    fs.writeFileSync(dst, out);
    obfuscated++;
  } else {
    fs.writeFileSync(dst, content);
    copied++;
  }
}

function copyFile(src, dst, { obfuscate }) {
  writeContent(path.relative(DESKTOP, src), fs.readFileSync(src), dst, { obfuscate });
}

function copyTree(from, to, { obfuscate }) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) {
      copyTree(src, dst, { obfuscate });
      continue;
    }
    copyFile(src, dst, { obfuscate });
  }
}

function gitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'GITLAB_DIST_TOKEN' || upper === 'GITLAB_DIST_READ_TOKEN') delete env[key];
  }
  return env;
}

function trackedInputPaths(root = ROOT, sourceCommit = '') {
  if (sourceCommit && !/^[0-9a-f]{40}$/.test(sourceCommit)) {
    throw new Error('release source commit must be a full lowercase SHA-1');
  }
  const args = sourceCommit
    ? ['ls-tree', '-r', '-z', '--name-only', sourceCommit, '--', 'desktop/src', 'scripts']
    : ['ls-files', '-z', '--', 'desktop/src', 'scripts'];
  const text = execFileSync(
    'git', args, { cwd: root, encoding: 'utf8', env: gitEnv() }
  );
  const files = text.split('\0').filter(Boolean);
  if (!files.some((file) => file.startsWith('desktop/src/')) ||
      !files.some((file) => file.startsWith('scripts/'))) {
    throw new Error('tracked release inputs must include both desktop/src and scripts');
  }
  return files;
}

function copyTrackedSources({
  root = ROOT, stage = STAGE, obfuscate = OBFUSCATE, sourceCommit = '',
} = {}) {
  for (const rel of trackedInputPaths(root, sourceCommit)) {
    let content;
    if (sourceCommit) {
      const record = execFileSync('git', ['ls-tree', sourceCommit, '--', rel], {
        cwd: root, encoding: 'utf8', env: gitEnv(),
      }).trim();
      if (!/^100(?:644|755) blob [0-9a-f]{40}\t/.test(record)) {
        throw new Error(`tracked release input must be a regular Git blob: ${rel}`);
      }
      content = execFileSync('git', ['show', `${sourceCommit}:${rel}`], {
        cwd: root, env: gitEnv(), maxBuffer: 16 * 1024 * 1024,
      });
    } else {
      const source = path.join(root, rel);
      const stat = fs.lstatSync(source);
      if (!stat.isFile()) throw new Error(`tracked release input must be a regular file: ${rel}`);
      content = fs.readFileSync(source);
    }
    const targetRel = rel.startsWith('desktop/src/')
      ? path.join('src', rel.slice('desktop/src/'.length))
      : path.join('scripts', rel.slice('scripts/'.length));
    writeContent(rel, content, path.join(stage, targetRel), { obfuscate });
  }
}

/**
 * Public builds contain only the anonymous-feed marker, even if the build host has
 * release credentials. The previous private feed is retained solely for compatibility;
 * its explicitly scoped read token never authorizes source or package writes.
 */
function updateConfigForBuild(pkg, env = process.env) {
  const feed = pkg?.build?.publish?.url;
  if (feed === 'https://gitlab.com/api/v4/projects/84578514/packages/generic/gitconnector/latest/') {
    return { publicUpdates: true };
  }
  if (feed !== 'https://gitlab.com/api/v4/projects/84583184/packages/generic/gitconnector/latest/') {
    throw new Error('stage: unapproved update feed');
  }
  const token = env.GITLAB_DIST_READ_TOKEN || '';
  if (token) {
    const { readTokenProblem } = require('./upload-gitlab');
    const problem = readTokenProblem(token);
    if (problem) {
      throw new Error(`stage: refusing GITLAB_DIST_READ_TOKEN: ${problem}`);
    }
  }
  return { readToken: token };
}

function writeUpdateConfig() {
  const cfg = updateConfigForBuild(require(path.join(DESKTOP, 'package.json')));
  const file = path.join(STAGE, 'src', 'main', 'update-config.json');
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  console.log(cfg.publicUpdates ? '  public updates: no embedded credential' :
    cfg.readToken ? '  legacy private updates: scoped credential configured' : '  updates: not configured');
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
  if (missing.length) {
    throw new Error('third-party licence text is missing for: ' +
      missing.map((entry) => `${entry.name}@${entry.version}`).join(', '));
  }
  fs.writeFileSync(path.join(DESKTOP, 'THIRD-PARTY-NOTICES.txt'), text);
  console.log(`  third-party notices: ${entries.length} package(s)`);
}

function main() {
  // A reviewed binary dependency, independently checksum-verified before packaging.
  if (process.platform === 'win32') {
    execFileSync(process.execPath, [path.join(__dirname, 'git-runtime.js')], {
      env: gitEnv(), stdio: ['ignore', 'inherit', 'inherit'],
    });
    execFileSync(process.execPath, [path.join(__dirname, 'git-lfs-runtime.js')], {
      env: gitEnv(), stdio: ['ignore', 'inherit', 'inherit'],
    });
  }
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });

  if (TRACKED_ONLY) {
    // Release builds are derived from Git's tracked set. Ignored cache files, nested
    // node_modules and editor leftovers must never become untagged installer payload.
    if (!SOURCE_COMMIT) throw new Error('--tracked-only requires --source-commit=<full SHA>');
    copyTrackedSources({ sourceCommit: SOURCE_COMMIT });
  } else {
    copyTree(path.join(DESKTOP, 'src'), path.join(STAGE, 'src'), { obfuscate: OBFUSCATE });
    // The coordination engine ships as extraResources and must be obfuscated too.
    copyTree(path.join(DESKTOP, '..', 'scripts'), path.join(STAGE, 'scripts'), { obfuscate: OBFUSCATE });
  }
  // Keep the displayed agreement inside app.asar, independent of editable sidecar files.
  const terms = TRACKED_ONLY
    ? execFileSync('git', ['show', SOURCE_COMMIT + ':LICENSE'], { cwd: ROOT, env: gitEnv() })
    : fs.readFileSync(path.join(ROOT, 'LICENSE'));
  fs.writeFileSync(path.join(STAGE, 'src', 'main', 'terms.txt'), terms);
  // Bundle third-party updater modules from the frozen staged entry, not live source.
  // A single CommonJS file avoids hundreds of expensive ASAR module-resolution probes.
  const updaterBundle = require('./bundle-updater').bundleUpdater(path.join(STAGE, 'src', 'main'));
  console.log(`  updater bundle: ${updaterBundle.modules} modules, ${updaterBundle.bytes} bytes`);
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

if (require.main === module) main();

module.exports = { trackedInputPaths, copyTrackedSources, updateConfigForBuild, OBFUSCATION_OPTIONS: OPTIONS };
