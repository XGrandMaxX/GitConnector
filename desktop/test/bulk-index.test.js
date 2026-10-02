'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

// Observe real process launches without replacing Git or simulating index results.
const launches = [];
const execFile = cp.execFile;
cp.execFile = function (file, args, ...rest) {
  if (file === 'git') {
    const privateIndex = rest[0]?.env?.GIT_INDEX_FILE;
    launches.push(privateIndex && /gitconnector-stage-/.test(privateIndex) ? 'prepare' :
      args.find(arg => ['add', 'reset'].includes(arg)) || 'read');
  }
  return execFile.call(this, file, args, ...rest);
};
let gitService;
if (process.argv.includes('--baseline')) {
  const Module = require('module');
  const filename = require.resolve('../src/main/git-service');
  const baseline = cp.execFileSync('git', ['show', 'HEAD:desktop/src/main/git-service.js'], {
    cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', windowsHide: true, maxBuffer: 512 * 1024,
  });
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(baseline, filename);
  gitService = compiled.exports;
} else gitService = require('../src/main/git-service');
cp.execFile = execFile;

let passed = 0;
function check(label, condition) {
  assert(condition, label);
  passed++;
}
function git(repo, args) {
  const result = cp.spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.strictEqual(result.status, 0, String(result.stderr || result.error));
  return result.stdout;
}
const names = (repo, staged) => git(repo, ['diff', ...(staged ? ['--cached'] : []), '--no-renames', '--name-only', '-z']).split('\0').filter(Boolean).sort();

async function main() {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-bulk-index-'));
  const repo = path.join(temporary, 'repo');
  try {
    git(temporary, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'user.name', 'Bulk Index Test']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    git(repo, ['config', 'gc.auto', '0']);
    const folder = 'Assets/Раздел с пробелами/Development/LongFolderForWindowsCommandLine/';
    fs.mkdirSync(path.join(repo, folder), { recursive: true });
    const originals = Array.from({ length: 3000 }, (_, i) => folder +
      'Entity_With_A_Long_Descriptive_Name_' + String(Math.floor(i / 2)).padStart(4, '0') + '.asset' + (i % 2 ? '.meta' : ''));
    for (const [i, file] of originals.entries()) fs.writeFileSync(path.join(repo, file), 'base ' + (i >= 2940 ? i : 'shared') + '\n');
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'keep baseline\n');
    fs.writeFileSync(path.join(repo, 'literal[1].asset'), 'selected baseline\n');
    fs.writeFileSync(path.join(repo, 'literal1.asset'), 'unselected lookalike\n');
    fs.writeFileSync(path.join(repo, '-leading-dash.txt'), 'dash baseline\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'bulk base']);
    const head = git(repo, ['rev-parse', 'HEAD']).trim();
    const selected = [], renameSources = [];
    for (const [i, file] of originals.entries()) {
      if (i >= 2940) {
        const to = file.replace('Entity_With', 'Renamed_Entity_With');
        fs.renameSync(path.join(repo, file), path.join(repo, to));
        selected.push(to);
        renameSources.push(file);
      } else {
        if (i >= 2880) fs.unlinkSync(path.join(repo, file));
        else fs.writeFileSync(path.join(repo, file), 'edited shared\n');
        selected.push(file);
      }
    }
    fs.writeFileSync(path.join(repo, 'new file.asset'), 'new asset\n');
    fs.writeFileSync(path.join(repo, 'new file.asset.meta'), 'new guid\n');
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'must stay outside the index\n');
    fs.writeFileSync(path.join(repo, 'literal[1].asset'), 'selected edited\n');
    fs.writeFileSync(path.join(repo, 'literal1.asset'), 'lookalike must stay outside the index\n');
    fs.writeFileSync(path.join(repo, '-leading-dash.txt'), 'dash edited\n');
    selected.push('new file.asset', 'new file.asset.meta', 'literal[1].asset', '-leading-dash.txt');
    const stagePaths = [...selected, ...renameSources];
    check('fixture exceeds the Windows command line limit', stagePaths.join(' ').length > 32767 * 4);
    const started = performance.now();
    const staged = await gitService.stage(repo, [...stagePaths, ...stagePaths.slice(0, 10)]);
    check('large Stage succeeds', staged.ok);
    assert.deepStrictEqual(names(repo, true), [...new Set(stagePaths)].sort(), 'Stage changed a file outside the selection or missed a selected path');
    passed++;
    check('large Stage uses one index write', launches.filter(command => command === 'add').length === 1);
    const afterStage = performance.now();
    const unstaged = await gitService.unstage(repo, selected, { renameSources });
    check('large Unstage succeeds', unstaged.ok);
    check('large Unstage clears both halves of every rename', names(repo, true).length === 0);
    check('large Unstage uses one index write', launches.filter(command => command === 'reset').length === 1);
    check('Unstage preserves working files and HEAD',
      fs.readFileSync(path.join(repo, originals[0]), 'utf8') === 'edited shared\n' &&
      fs.readFileSync(path.join(repo, 'new file.asset.meta'), 'utf8') === 'new guid\n' &&
      git(repo, ['rev-parse', 'HEAD']).trim() === head);

    // Empty selections must never mean "reset the entire index".
    await gitService.stage(repo, ['literal[1].asset']);
    const before = names(repo, true);
    const count = launches.length;
    check('empty Stage is a no-op', (await gitService.stage(repo, [])).ok);
    check('empty Unstage is a no-op', (await gitService.unstage(repo, [])).ok);
    assert.deepStrictEqual(names(repo, true), before);
    check('empty operations spawn no Git processes', launches.length === count);

    // Retry must replay the same input without affecting unselected paths.
    const missing = 'Assets/removed __pycache__/inspect.cpython-313.pyc';
    const survived = 'new file.asset';
    const withMissing = await gitService.stage(repo, [missing, survived, originals[2880]]);
    check('a vanished untracked file does not abort surviving selections', withMissing.ok && withMissing.skipped.includes(missing));
    check('tracked deletions are still staged during stale-selection recovery', names(repo, true).includes(originals[2880]));
    check('stale-selection recovery never stages an unselected file', !names(repo, true).includes('unselected.txt'));
    const repeatedDeletion = await gitService.stage(repo, [originals[2880], '-leading-dash.txt']);
    check('an already-staged deletion does not abort another selected file', repeatedDeletion.ok && repeatedDeletion.unchanged.includes(originals[2880]) && names(repo, true).includes('-leading-dash.txt'));
    const repeatedDeletionOnly = await gitService.stage(repo, [originals[2880]]);
    check('staging an already-staged deletion is an accurate no-op', repeatedDeletionOnly.ok && repeatedDeletionOnly.unchanged.length === 1 && !repeatedDeletionOnly.skipped.length);
    check('the staged deletion is preserved without staging other files', names(repo, true).includes(originals[2880]) && !names(repo, true).includes('unselected.txt'));
    await gitService.unstage(repo, ['-leading-dash.txt'], { renameSources: [] });
    const beforeMissingOnly = names(repo, true);
    const vanishedOnly = await gitService.stage(repo, [missing]);
    check('an entirely vanished selection is a truthful no-op', vanishedOnly.ok && vanishedOnly.skipped.length === 1);
    assert.deepStrictEqual(names(repo, true), beforeMissingOnly); passed++;
    await gitService.unstage(repo, [survived, originals[2880]], { renameSources: [] });
    const lock = path.join(repo, '.git', 'index.lock');
    fs.writeFileSync(lock, 'fixture lock');
    let retry;
    try {
      const pending = gitService.stage(repo, stagePaths, { indexLockRetryDelays: [100, 150, 250] });
      setTimeout(() => fs.rmSync(lock, { force: true }), 75);
      retry = await pending;
    } finally { fs.rmSync(lock, { force: true }); }
    check('index-lock retry replays the entire large selection', retry.ok);
    assert.deepStrictEqual(names(repo, true), [...new Set(stagePaths)].sort());
    passed++;
    const pendingRenameStatus = await gitService.status(repo);
    const fallback = await gitService.unstage(repo, pendingRenameStatus.staged.map(entry => entry.path));
    check('older callers can discover renames and unstage a large selection', fallback.ok && names(repo, true).length === 0);
    const controller = new AbortController(); controller.abort();
    const cancelled = await gitService.stage(repo, stagePaths, { signal: controller.signal });
    check('cancelled bulk Stage does not change the index', !cancelled.ok && cancelled.aborted && names(repo, true).length === 0);
    await assert.rejects(gitService.stage(repo, ['literal[1].asset', '../outside.txt']));
    check('invalid paths cannot partially stage valid ones', names(repo, true).length === 0);
    console.log('BULK INDEX: ' + passed + ' passed; ' + stagePaths.length + ' paths; Stage ' +
      Math.round(afterStage - started) + ' ms (including verification)');
  } finally {
    const resolved = path.resolve(temporary);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('Unsafe test fixture cleanup');
    try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 }); }
    catch (error) { console.error('Test fixture cleanup failed: ' + resolved + '; ' + error.code); }
  }
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
