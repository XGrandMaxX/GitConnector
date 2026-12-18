#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');
const safetyMain = process.env.GC_TEST_SAFETY_MAIN_DIR || path.resolve(__dirname, '../src/main');
const safe = require(path.join(safetyMain, 'discard-undo'));
require.cache[require.resolve('../src/main/discard-undo')] = { exports: safe };
const git = require('../src/main/git-service');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-discard-undo-'));
const tmp = path.join(testRoot, 'repo');
fs.mkdirSync(tmp);
let pass = 0;
function check(name, value, detail = '') {
  if (!value) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  pass++;
  console.log('  ✓ ' + name);
}
function run(args) { return execFileSync('git', args, { cwd: tmp, encoding: 'utf8', windowsHide: true }); }

(async () => {
  try {
    run(['init', '-q']);
    run(['config', 'user.name', 'Discard Test']);
    run(['config', 'user.email', 'discard@example.test']);
    run(['config', 'core.autocrlf', 'false']);
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.writeFileSync(path.join(tmp, 'src', 'tracked.txt'), 'committed\n');
    fs.writeFileSync(path.join(tmp, 'src', 'deleted.txt'), 'delete me later\n');
    run(['add', '.']);
    run(['commit', '-qm', 'base']);

    fs.writeFileSync(path.join(tmp, 'src', 'tracked.txt'), 'working bytes\nwith tail  \n');
    fs.writeFileSync(path.join(tmp, 'src', 'new.bin'), Buffer.from([0, 1, 2, 3, 255]));
    let reservedManifestSize = 0;
    // Each flush is a full disk round trip. Flushed one by one - directories included,
    // which Windows cannot even flush - a five-file Discard took a minute on a busy disk.
    let flushes = 0;
    const realOpen = fs.promises.open;
    fs.promises.open = async (...args) => {
      const handle = await realOpen(...args), sync = handle.sync.bind(handle);
      handle.sync = () => { flushes++; return sync(); };
      return handle;
    };
    const first = await safe.discard(tmp, ['src/tracked.txt', 'src/new.bin'], async (repo, files) => {
      const undoRoot = path.join(tmp, '.git', 'gitconnector', 'undo');
      const token = fs.readdirSync(undoRoot)[0];
      const reserved = fs.readFileSync(path.join(undoRoot, token, 'manifest.json'));
      reservedManifestSize = reserved.length;
      check('Undo reserves fixed-size post fingerprints before invoking Discard',
        JSON.parse(reserved).records.every((r) => r.postHash === '0'.repeat(64)));
      return git.discard(repo, files);
    });
    fs.promises.open = realOpen;
    check('discard returns a persistent Undo token', first.ok && first.undoToken, JSON.stringify(first));
    if (process.platform === 'win32') check('a two-file Discard flushes each Undo copy once, never a directory', flushes <= 6, String(flushes));
    check('finalizing Undo cannot grow its manifest beyond the pre-discard reservation',
      fs.statSync(path.join(tmp, '.git', 'gitconnector', 'undo', first.undoToken, 'manifest.json')).size === reservedManifestSize);
    check('tracked file is restored immediately', fs.readFileSync(path.join(tmp, 'src', 'tracked.txt'), 'utf8') === 'committed\n');
    check('untracked file leaves the working tree', !fs.existsSync(path.join(tmp, 'src', 'new.bin')));

    const restored = await safe.undo(tmp, first.undoToken);
    check('Undo restores the selected paths', restored.ok && restored.restored.length === 2, JSON.stringify(restored));
    check('Undo restores tracked bytes exactly', fs.readFileSync(path.join(tmp, 'src', 'tracked.txt'), 'utf8') === 'working bytes\nwith tail  \n');
    check('Undo restores binary untracked bytes exactly',
      Buffer.compare(fs.readFileSync(path.join(tmp, 'src', 'new.bin')), Buffer.from([0, 1, 2, 3, 255])) === 0);

    fs.writeFileSync(path.join(tmp, 'src', 'tracked.txt'), 'discard this\n');
    const guarded = await safe.discard(tmp, ['src/tracked.txt'], git.discard);
    fs.writeFileSync(path.join(tmp, 'src', 'tracked.txt'), 'new work after discard\n');
    const refused = await safe.undo(tmp, guarded.undoToken);
    check('Undo refuses to overwrite work made after Discard',
      refused.ok === false && refused.conflict && refused.conflicts.includes('src/tracked.txt'), JSON.stringify(refused));
    check('newer work remains untouched', fs.readFileSync(path.join(tmp, 'src', 'tracked.txt'), 'utf8') === 'new work after discard\n');
    const forced = await safe.undo(tmp, guarded.undoToken, { force: true });
    check('an explicit forced Undo remains available after the refusal', forced.ok, JSON.stringify(forced));

    fs.unlinkSync(path.join(tmp, 'src', 'deleted.txt'));
    const deletion = await safe.discard(tmp, ['src/deleted.txt'], git.discard);
    check('Discard restores a tracked deletion', fs.existsSync(path.join(tmp, 'src', 'deleted.txt')));
    const undoDeletion = await safe.undo(tmp, deletion.undoToken);
    check('Undo restores the deleted state', undoDeletion.ok && !fs.existsSync(path.join(tmp, 'src', 'deleted.txt')),
      JSON.stringify(undoDeletion));

    let unsafe = false;
    try { safe.normalizeTargets(['../outside.txt']); } catch { unsafe = true; }
    check('paths outside the repository are rejected before any copy', unsafe);

    const outside = path.join(testRoot, 'protected.txt');
    fs.writeFileSync(outside, 'outside protected bytes');
    fs.writeFileSync(path.join(tmp, 'src', 'tracked.txt'), 'recoverable bytes');
    const forged = await safe.discard(tmp, ['src/tracked.txt'], git.discard);
    const manifestPath = path.join(tmp, '.git', 'gitconnector', 'undo', forged.undoToken, 'manifest.json');
    const goodManifest = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(goodManifest);
    manifest.targets = ['../protected.txt'];
    manifest.records = [{ path: '../protected.txt', kind: 'missing' }];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const forgedResult = await safe.undo(tmp, forged.undoToken, { force: true });
    check('tampered Undo paths are rejected even with force', forgedResult.ok === false);
    check('tampered Undo cannot delete outside the checkout', fs.readFileSync(outside, 'utf8') === 'outside protected bytes');
    fs.writeFileSync(manifestPath, goodManifest);

    const externalDir = path.join(testRoot, 'external');
    fs.mkdirSync(externalDir);
    fs.writeFileSync(path.join(externalDir, 'tracked.txt'), 'junction protected bytes');
    const movedSrc = path.join(tmp, 'src-original');
    fs.renameSync(path.join(tmp, 'src'), movedSrc);
    let linked = false;
    try {
      fs.symlinkSync(externalDir, path.join(tmp, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
      const junctionResult = await safe.undo(tmp, forged.undoToken, { force: true });
      check('Undo refuses a replaced parent junction before removal', junctionResult.ok === false);
      check('outside bytes survive a rejected junction Undo', fs.readFileSync(path.join(externalDir, 'tracked.txt'), 'utf8') === 'junction protected bytes');
      await assert.rejects(safe.discard(tmp, ['src/tracked.txt'], git.discard), /link|junction/i);
      check('Discard also refuses files reached through parent junctions', true);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
      console.log('  - junction test skipped (OS privilege unavailable)');
    } finally {
      if (linked) fs.unlinkSync(path.join(tmp, 'src'));
      fs.renameSync(movedSrc, path.join(tmp, 'src'));
    }
    const recovered = await safe.undo(tmp, forged.undoToken, { force: true });
    check('refused Undo retains the backup for a later safe retry', recovered.ok === true);

    let oversizedDiscardCalls = 0;
    const beforeOversized = fs.readFileSync(path.join(tmp, 'src', 'tracked.txt'));
    const manyPaths = ['src/tracked.txt', ...Array.from({ length: 12000 }, (_, i) =>
      'src/' + 'a'.repeat(145) + '-' + i + '.txt')];
    const oversized = await safe.discard(tmp, manyPaths, async () => { oversizedDiscardCalls++; return { ok: true }; });
    check('oversized Undo selection is refused before any destructive callback',
      oversized.ok === false && oversized.code === 'UNDO_MANIFEST_TOO_LARGE' && oversizedDiscardCalls === 0);
    check('refusing an oversized Undo selection preserves working bytes',
      fs.readFileSync(path.join(tmp, 'src', 'tracked.txt')).equals(beforeOversized));

    const legacy = await safe.discard(tmp, ['src/tracked.txt'], git.discard);
    const legacyPath = path.join(tmp, '.git', 'gitconnector', 'undo', legacy.undoToken, 'manifest.json');
    const legacyManifest = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    for (const record of legacyManifest.records) {
      delete record.postHash;
      record.post = await safe.fingerprint(path.join(tmp, record.path));
    }
    fs.writeFileSync(legacyPath, JSON.stringify(legacyManifest));
    check('existing Undo snapshots with legacy fingerprints remain restorable',
      (await safe.undo(tmp, legacy.undoToken)).ok === true);

    const convertedRepo = path.join(testRoot, 'converted');
    fs.mkdirSync(convertedRepo);
    const convertedGit = args => execFileSync('git', args, { cwd: convertedRepo, encoding: 'utf8', windowsHide: true });
    convertedGit(['init', '-q']);
    convertedGit(['config', 'user.name', 'DemoUser']);
    convertedGit(['config', 'user.email', 'demo@example.invalid']);
    convertedGit(['config', 'core.autocrlf', 'true']);
    for (const file of ['material[1].mat', 'material1.mat', 'staged.txt', 'untouched.txt']) {
      fs.writeFileSync(path.join(convertedRepo, file), 'committed\nmaterial\n');
    }
    convertedGit(['add', '.']);
    convertedGit(['commit', '-qm', 'Demo converted files']);
    fs.writeFileSync(path.join(convertedRepo, 'staged.txt'), 'staged version\n');
    convertedGit(['add', '--', 'staged.txt']);
    fs.writeFileSync(path.join(convertedRepo, 'staged.txt'), 'unstaged version\n');
    fs.writeFileSync(path.join(convertedRepo, 'untouched.txt'), 'parallel draft\n');
    fs.writeFileSync(path.join(convertedRepo, 'material[1].mat'), 'discard this edit\n');
    fs.writeFileSync(path.join(convertedRepo, 'material1.mat'), 'keep this edit\n');
    const originalIndex = convertedGit(['ls-files', '--stage', '-z']);
    const converted = await safe.discard(convertedRepo, ['material[1].mat', 'staged.txt'], git.discard);
    check('Discard restores converted files and completes its recovery record', converted.ok === true);
    check('Discard preserves every staged mode and object', convertedGit(['ls-files', '--stage', '-z']) === originalIndex);
    const convertedStatus = await git.status(convertedRepo);
    check('converted files leave Local Changes immediately after Discard',
      !convertedStatus.unstaged.some(entry => ['material[1].mat', 'staged.txt'].includes(entry.path)));
    check('Discard restores the staged version with CRLF conversion',
      fs.readFileSync(path.join(convertedRepo, 'staged.txt'), 'utf8') === 'staged version\r\n');
    check('literal path refresh preserves another modified file and unrelated work',
      convertedStatus.unstaged.some(entry => entry.path === 'material1.mat') &&
      fs.readFileSync(path.join(convertedRepo, 'untouched.txt'), 'utf8') === 'parallel draft\n');
    check('Undo restores the exact pre-Discard converted edits', (await safe.undo(convertedRepo, converted.undoToken)).ok &&
      fs.readFileSync(path.join(convertedRepo, 'staged.txt'), 'utf8') === 'unstaged version\n');

    convertedGit(['update-index', '--assume-unchanged', '--', 'untouched.txt']);
    convertedGit(['update-index', '--skip-worktree', '--', 'material1.mat']);
    convertedGit(['update-index', '--split-index']);
    const specialFlags = convertedGit(['ls-files', '-v', '-z']);
    const splitDiscard = await safe.discard(convertedRepo, ['material[1].mat'], git.discard);
    check('Discard refresh supports a split index', splitDiscard.ok &&
      convertedGit(['ls-files', '--stage', '-z']) === originalIndex);
    check('Discard refresh preserves assume-unchanged and skip-worktree flags',
      convertedGit(['ls-files', '-v', '-z']) === specialFlags);

    const originalCopy = fs.promises.copyFile;
    let raced = false;
    let externalStage;
    try {
      fs.promises.copyFile = async function (source, target, ...args) {
        await originalCopy.call(this, source, target, ...args);
        if (!raced && path.basename(target).startsWith('gitconnector-discard-index-')) {
          raced = true;
          fs.writeFileSync(path.join(convertedRepo, 'material[1].mat'), 'new concurrent save\n');
          externalStage = require('child_process').spawnSync('git', ['add', '--', 'untouched.txt'], {
            cwd: convertedRepo, windowsHide: true, encoding: 'utf8', timeout: 10000,
            env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
          });
        }
      };
      const concurrent = await safe.discard(convertedRepo, ['material[1].mat'], git.discard);
      check('a save during metadata refresh is retained and reported', raced && !concurrent.ok &&
        fs.readFileSync(path.join(convertedRepo, 'material[1].mat'), 'utf8') === 'new concurrent save\n');
      check('metadata refresh excludes concurrent external index writers', externalStage.status !== 0 &&
        /index.lock/.test(externalStage.stderr));
      check('concurrent save cannot be staged by metadata refresh', convertedGit(['ls-files', '--stage', '-z']) === originalIndex);
      check('metadata refresh leaves no temporary index or lock behind',
        !fs.readdirSync(path.join(convertedRepo, '.git')).some(name => name === 'index.lock' || name.startsWith('gitconnector-discard-index-')));
    } finally { fs.promises.copyFile = originalCopy; }

    console.log(`\nALL PASS: ${pass} passed`);
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
