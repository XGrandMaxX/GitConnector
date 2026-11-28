'use strict';
// Stage writes new blobs as one verified pack; the native add still owns the index.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const {createPackStage, withoutCrlf, MIN_FILES} = require('../src/main/git-pack-stage');
const gitService = require('../src/main/git-service');
const util = require('../../scripts/util');
let passed = 0;
const check = (name, value) => {assert(value, name); passed++;};
function git(repo, args, extra = {}) {
  const r = cp.spawnSync('git', args, {cwd: repo, encoding: 'utf8', windowsHide: true,
    timeout: 120000, maxBuffer: 8 * 1024 * 1024, ...extra});
  assert.strictEqual(r.status, 0, String(r.stderr || r.error).slice(0, 600));
  return r.stdout;
}
function looseObjects(repo) {
  const objects = path.join(repo, '.git', 'objects');
  return fs.readdirSync(objects).filter(name => /^[0-9a-f]{2}$/.test(name))
    .reduce((sum, name) => sum + fs.readdirSync(path.join(objects, name)).length, 0);
}
const packs = repo => fs.readdirSync(path.join(repo, '.git', 'objects', 'pack')).filter(name => name.endsWith('.pack')).sort();
function expectedTree(repo, scratch, selected, label) {
  const index = path.join(scratch, label + '-index'), objects = path.join(scratch, label + '-objects');
  fs.mkdirSync(objects); fs.copyFileSync(path.join(repo, '.git', 'index'), index);
  const env = {...process.env, GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repo, '.git', 'objects'), GIT_LITERAL_PATHSPECS: '1'};
  git(repo, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], {env, input: selected.join('\0') + '\0'});
  return git(repo, ['write-tree'], {env}).trim();
}

(async () => {
  // Conversion helper mirrors Git's CRLF clean rule: pairs only, never lone CRs.
  check('CRLF pairs become LF and lone CR bytes stay', withoutCrlf(Buffer.from('a\r\nb\rc\r\n\r\n')).toString() === 'a\nb\rc\n\n');
  check('content without CRLF needs no converted candidate', withoutCrlf(Buffer.from('a\nb\r')) === null);

  // Foreground auto-maintenance is disabled for every app-launched Git process.
  const base = gitService.gitEnvironment({});
  const n = Number(base.GIT_CONFIG_COUNT);
  check('desktop Git environment disables foreground auto-maintenance', base['GIT_CONFIG_KEY_' + (n - 1)] === 'maintenance.auto' && base['GIT_CONFIG_VALUE_' + (n - 1)] === 'false');
  const appended = gitService.gitEnvironment({GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: '1', GIT_CONFIG_KEY_1: 'c.d', GIT_CONFIG_VALUE_1: '2'});
  check('existing environment configuration is preserved and extended', appended.GIT_CONFIG_COUNT === '3' && appended.GIT_CONFIG_KEY_0 === 'a.b' && appended.GIT_CONFIG_KEY_2 === 'maintenance.auto');
  check('repeated environment preparation does not duplicate the entry', gitService.gitEnvironment(appended).GIT_CONFIG_COUNT === '3');
  check('a malformed count is left for Git to reject, never reinterpreted', gitService.gitEnvironment({GIT_CONFIG_COUNT: 'x'}).GIT_CONFIG_COUNT === 'x');
  check('the background maintenance process itself keeps native auto-maintenance', !Object.entries(gitService.gitEnvironment({GIT_CONFIG_COUNT: ''}, {autoMaintenance: true})).some(([key, value]) => /^GIT_CONFIG_VALUE_/.test(key) && value === 'false'));
  const scriptEnv = util.gitEnvironment({});
  check('coordination Git also never runs maintenance in the foreground', scriptEnv['GIT_CONFIG_KEY_' + (Number(scriptEnv.GIT_CONFIG_COUNT) - 1)] === 'maintenance.auto');

  // Mocked failures: a broken import never blocks the ordinary add; cancellation propagates.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-stage-'));
  try {
    const mockRepo = path.join(scratch, 'mock'); fs.mkdirSync(mockRepo);
    const names = Array.from({length: MIN_FILES + 2}, (_, i) => 'f' + i + '.txt');
    for (const name of names) fs.writeFileSync(path.join(mockRepo, name), name + '\n');
    const blobId = text => require('crypto').createHash('sha1').update('blob ' + Buffer.byteLength(text) + '\0' + text).digest('hex');
    const mock = (fail) => async (_repo, args, opts) => {
      if (args[0] === 'check-attr') return {ok: true, code: 0, stdout: names.map(f => f + '\0filter\0unspecified\0').join('')};
      if (args[0] === 'hash-object') return {ok: true, code: 0, stdout: names.map(f => blobId(f + '\n')).join('\n')};
      if (args[0] === 'cat-file') return {ok: true, code: 0, stdout: names.map(f => blobId(f + '\n') + ' missing').join('\n')};
      if (args.includes('fast-import')) {
        let streamed = '';
        for await (const chunk of opts.inputStream) streamed += chunk;
        check('import stream is byte-counted blob data terminated by done', streamed.endsWith('done\n') && streamed.includes('data ' + (names[0].length + 1) + '\n'));
        return fail === 'abort' ? {ok: false, code: 1, aborted: true, stderr: ''} : fail ? {ok: false, code: 128, stderr: 'disk full'} : {ok: true, code: 0, stdout: ''};
      }
      throw new Error('unexpected command ' + args[0]);
    };
    const covered = await createPackStage({runGit: mock(false)})(mockRepo, names, {});
    check('verified blobs are all covered by one import', covered.covered === names.length && covered.packed === names.length);
    check('an import failure steps aside for the ordinary add', await createPackStage({runGit: mock(true)})(mockRepo, names, {}) === null);
    const aborted = await createPackStage({runGit: mock('abort')})(mockRepo, names, {});
    check('cancellation is reported instead of silently falling back', aborted && aborted.failure && aborted.failure.aborted);
    check('small selections keep the ordinary path', await createPackStage({runGit: mock(false)})(mockRepo, names.slice(0, MIN_FILES - 1), {}) === null);

    // A real repository: compare the whole resulting tree with native add.
    const repo = path.join(scratch, 'repo');
    git(scratch, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.name', 'Pack Stage']); git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'core.autocrlf', 'true']); git(repo, ['config', 'gc.auto', '0']);
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.big filter=lfs\n*.id ident\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'tracked\n');
    fs.writeFileSync(path.join(repo, 'deleted.txt'), 'delete me\n');
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'base\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'base']);
    // An index entry that already contains CRLF keeps CRLF under autocrlf (safer rule).
    fs.writeFileSync(path.join(repo, 'kept-crlf.txt'), 'one\r\ntwo\r\n');
    git(repo, ['-c', 'core.autocrlf=false', 'add', 'kept-crlf.txt']); git(repo, ['commit', '-qm', 'crlf entry']);
    fs.writeFileSync(path.join(repo, 'kept-crlf.txt'), 'one\r\ntwo\r\nthree\r\n');
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'must stay unstaged\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'selected edit\r\nwith lone \r cr\r\n');
    fs.unlinkSync(path.join(repo, 'deleted.txt'));
    const selected = ['tracked.txt', 'deleted.txt', 'kept-crlf.txt'];
    const add = (name, content) => {fs.mkdirSync(path.dirname(path.join(repo, name)), {recursive: true}); fs.writeFileSync(path.join(repo, name), content); selected.push(name);};
    for (let i = 0; i < 60; i++) add('Assets/Scene [' + i + '] spaced.unity', '%YAML 1.1\r\n--- !u!1 &' + i + '\r\nGameObject:\r\n  m_Name: Item' + i + '\r\n');
    for (let i = 0; i < 10; i++) add('Scripts/Plain' + i + '.cs', 'class Plain' + i + ' {}\n');
    for (let i = 0; i < 4; i++) add('Binary/blob' + i + '.bytes', Buffer.from([0, 1, 13, 10, 2, 13, 10, i]));
    add('Dup/a.txt', 'same content\r\n'); add('Dup/b.txt', 'same content\r\n');
    add('Ünïcödé/файл.txt', 'unicode\r\n'); add('empty.txt', '');
    add('Large/model.big', 'filtered by attribute\r\n');
    add('Ident/version.id', '$Id: stale $\r\nident keeps the ordinary path\r\n');
    const expected = expectedTree(repo, scratch, selected, 'expected');
    const looseBefore = looseObjects(repo), packsBefore = packs(repo);
    const progress = [];
    const result = await gitService.stage(repo, selected, {onBulkProgress: event => progress.push(event)});
    // Measure before write-tree below adds tree objects of its own.
    const looseAdded = looseObjects(repo) - looseBefore;
    check('real Stage succeeds', result.ok);
    check('exact native tree including CRLF rules, binary, ident, attributes and deletions', git(repo, ['write-tree']).trim() === expected);
    check('unselected working files stay unstaged', git(repo, ['diff', '--name-only']).includes('unselected.txt'));
    const created = packs(repo).filter(name => !packsBefore.includes(name));
    check('exactly one durable pack holds the prepared blobs', created.length === 1);
    // Only unverifiable entries may still become loose objects (ident, filtered, CRLF-in-index).
    check('ordinary new files no longer create one loose file each', looseAdded <= 3);
    check('progress stays inside the existing Stage phases', progress.length > 0 && progress.every(p => ['prepare', 'pack', 'index'].includes(p.phase) && p.completed <= p.total && p.total === selected.length));
    git(repo, ['fsck', '--no-reflogs', '--no-dangling', '--strict']); passed++;
    check('no fast-import crash report or temporary pack is left', !fs.readdirSync(path.join(repo, '.git')).some(name => name.startsWith('fast_import_crash_')) &&
      !fs.readdirSync(path.join(repo, '.git', 'objects', 'pack')).some(name => name.startsWith('tmp_')));

    // Unstage then Stage again: every object already exists, so nothing new is written.
    const unstaged = await gitService.unstage(repo, selected.filter(name => name !== 'deleted.txt'));
    check('Unstage succeeds', unstaged.ok);
    const packsAfterFirst = packs(repo), looseAfterFirst = looseObjects(repo);
    const again = await gitService.stage(repo, selected);
    check('re-Stage succeeds with the identical tree', again.ok && git(repo, ['write-tree']).trim() === expected);
    check('re-Stage writes no duplicate pack or loose blob', packs(repo).join() === packsAfterFirst.join() && looseObjects(repo) === looseAfterFirst);

    // Files changed after hashing are never written with stale bytes.
    const racing = createPackStage({runGit: async (target, args, opts) => {
      const r = await gitService.runGit(target, args, opts);
      if (args[0] === 'hash-object') for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(repo, 'Race/r' + i + '.txt'), 'changed after hashing\r\n');
      return r;
    }});
    const raceFiles = [];
    for (let i = 0; i < 12; i++) {const name = 'Race/r' + i + '.txt'; raceFiles.push(name); fs.mkdirSync(path.join(repo, 'Race'), {recursive: true}); fs.writeFileSync(path.join(repo, name), 'original ' + i + '\r\n');}
    const raced = await racing(repo, raceFiles, {});
    check('changed files are skipped instead of packed with mismatching content', raced && raced.covered === 8 && raced.packed === 8);
    git(repo, ['fsck', '--no-reflogs', '--no-dangling', '--strict']); passed++;
    console.log('PACK STAGE: ' + passed + ' checks passed');
  } finally {
    assert(path.resolve(scratch).startsWith(path.resolve(os.tmpdir()) + path.sep));
    try {fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});}
    catch (error) {console.error('Fixture cleanup failed: ' + error.code);}
  }
})().catch(error => {console.error(error.stack || error); process.exitCode = 1;});
