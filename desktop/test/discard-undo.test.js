#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const safe = require('../src/main/discard-undo');
const git = require('../src/main/git-service');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-discard-undo-'));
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
    const first = await safe.discard(tmp, ['src/tracked.txt', 'src/new.bin'], git.discard);
    check('discard returns a persistent Undo token', first.ok && first.undoToken, JSON.stringify(first));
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

    console.log(`\nALL PASS: ${pass} passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
