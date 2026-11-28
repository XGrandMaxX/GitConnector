'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const {createBulkStage, WORKERS, CHUNK_SIZE} = require('../src/main/git-bulk-stage');
const gitService = require('../src/main/git-service');
const deadline = require('../src/main/operation-deadline');
let passed = 0;
const check = (name, value) => {assert(value, name); passed++;};
function git(repo, args, extra = {}) {
  const r = cp.spawnSync('git', args, {cwd: repo, encoding: 'utf8', windowsHide: true,
    timeout: 120000, maxBuffer: 4 * 1024 * 1024, ...extra});
  if (r.error?.code === 'ETIMEDOUT' && r.pid && process.platform === 'win32') {
    cp.spawnSync('taskkill.exe', ['/PID', String(r.pid), '/T', '/F'], {windowsHide: true, timeout: 10000});
  }
  assert.strictEqual(r.status, 0, String(r.stderr || r.error));
  return r.stdout;
}
const ok = stdout => ({ok: true, code: 0, stdout: stdout || '', stderr: ''});
(async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bulk-stage-'));
  try {
    const objects = path.join(scratch, 'objects'); fs.mkdirSync(objects);
    const index = path.join(scratch, 'index'); fs.writeFileSync(index, 'original');
    const files = Array.from({length: 2500}, (_, i) => 'file-' + i);
    const attrs = files.map(f => f + '\0filter\0unspecified\0').join('');
    async function simulate(failAt, opts = {}) {
      let active = 0, peak = 0, prepared = 0, final = 0, packed = false, gates = 0;
      const bulk = createBulkStage({platform: 'win32', writeBarrier: async (_, fn) => {
        gates++; try {return await fn();} finally {gates--;}
      }, runGit: async (_, args, options = {}) => {
        if (args[0] === 'check-attr') return ok(failAt === 'filter' ? attrs.replace('unspecified', 'custom') : failAt === 'lfs' ? attrs.replace('unspecified', 'lfs') : attrs);
        if (args[0] === 'config') return {code: 1, stdout: '', stderr: ''};
        if (args[0] === 'rev-parse') return ok(index + '\n' + objects);
        if (args.includes('add')) {
          if (failAt === 'lfs') check('LFS content is never processed by preparation workers', !options.input.split('\0').includes(files[0]));
          check('preparation has its own index', options.env.GIT_INDEX_FILE !== index);
          check('only throwaway objects omit fsync', args.includes('core.fsync=none') && options.env.GIT_OBJECT_DIRECTORY !== objects);
          check('preparation chunks are bounded', options.input.split('\0').length - 1 <= CHUNK_SIZE);
          active++; peak = Math.max(peak, active);
          try {
            await new Promise(resolve => setTimeout(resolve, 4)); prepared++;
            return failAt === 'prepare' || options.signal.aborted ? {ok: false, code: 1, stderr: 'preparation failed'} : ok();
          } finally {active--;}
        }
        if (args[0] === 'cat-file') return ok('a'.repeat(40));
        if (args.includes('pack-objects')) {
          // "pack-index" is not a Git fsync component (Git warns and ignores it).
          check('pack and pack index are hardened', args.includes('core.fsync=pack,pack-metadata') && args.includes('core.fsyncMethod=fsync'));
          check('packing never enumerates the original repository', options.env.GIT_ALTERNATE_OBJECT_DIRECTORIES === '');
          if (failAt === 'pack') return {ok: false, code: 1, stderr: 'pack failed'};
          packed = true; return ok();
        }
        throw Error('Unexpected Git command');
      }});
      const result = await bulk(scratch, files, opts, async () => {
        check('live add waits for durable objects', packed);
        check('live add waits for every preparation process', active === 0);
        final++; return ok();
      });
      check('workers do not leak after completion or failure', active === 0 && gates === 0);
      check('temporary data is cleaned after completion or failure', fs.readdirSync(objects).every(f => f === 'pack'));
      check('preparation never installs a private index', fs.readFileSync(index, 'utf8') === 'original');
      check('worker concurrency is bounded', peak <= WORKERS);
      return {result, final, prepared, peak};
    }
    check('large operation succeeds', (await simulate()).result.ok);
    for (const phase of ['prepare', 'pack']) {
      const result = await simulate(phase);
      check(phase + ' failure cannot update the live index', !result.result.ok && result.final === 0);
    }
    check('custom clean filters retain the ordinary path', (await simulate('filter')).result === null);
    const mixed = await simulate('lfs');
    check('one LFS file does not disable bulk preparation of ordinary files', mixed.result.ok && mixed.final === 1 && mixed.prepared > 0);
    const controller = new AbortController(); controller.abort();
    check('pre-cancelled requests do no preparation', (await simulate('', {signal: controller.signal})).prepared === 0);
    const during = new AbortController();
    const abortTimer = setTimeout(() => during.abort(), 6);
    try {
      const interrupted = await simulate('', {signal: during.signal});
      check('mid-preparation cancellation stops every worker before index update', interrupted.final === 0 && !interrupted.result.ok);
    } finally {clearTimeout(abortTimer);}

    // A real, cold object store: compare the entire resulting tree to native add.
    const repo = path.join(scratch, 'repo');
    git(scratch, ['init', '-q', '-b', 'main', repo]);
    git(repo, ['config', 'user.name', 'Bulk Stage']); git(repo, ['config', 'user.email', 'test@example.invalid']);
    git(repo, ['config', 'core.autocrlf', 'true']); git(repo, ['config', 'gc.auto', '0']);
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'pre-staged.txt'), 'base\n');
    fs.writeFileSync(path.join(repo, 'deleted.txt'), 'delete\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'tracked\n');
    git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'base']);
    fs.writeFileSync(path.join(repo, 'pre-staged.txt'), 'already staged\n'); git(repo, ['add', 'pre-staged.txt']);
    fs.writeFileSync(path.join(repo, 'pre-staged.txt'), 'later edit must stay unstaged\n');
    fs.writeFileSync(path.join(repo, 'unselected.txt'), 'must stay unstaged\n');
    fs.writeFileSync(path.join(repo, 'tracked.txt'), 'selected edit\r\n'); fs.unlinkSync(path.join(repo, 'deleted.txt'));
    const selected = ['tracked.txt', 'deleted.txt'];
    for (let i = 0; i < 2050; i++) {
      const name = 'new [' + i + '] spaced.cs'; selected.push(name);
      fs.writeFileSync(path.join(repo, name), 'class Entity' + i + ' {}\r\n');
    }
    const expectedIndex = path.join(scratch, 'expected-index'), expectedObjects = path.join(scratch, 'expected-objects');
    fs.mkdirSync(expectedObjects); fs.copyFileSync(path.join(repo, '.git/index'), expectedIndex);
    const expectedEnv = {...process.env, GIT_INDEX_FILE: expectedIndex, GIT_OBJECT_DIRECTORY: expectedObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repo, '.git/objects'), GIT_LITERAL_PATHSPECS: '1'};
    git(repo, ['-c', 'core.fsync=none', '-c', 'core.fsyncObjectFiles=false', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
      env: expectedEnv, input: selected.join('\0') + '\0'});
    const expected = git(repo, ['write-tree'], {env: expectedEnv}).trim();
    const started = performance.now();
    const result = await gitService.stage(repo, selected);
    check('real bulk Stage succeeds', result.ok);
    check('exact native tree including CRLF, deletions and existing staging', git(repo, ['write-tree']).trim() === expected);
    check('unselected working files are not changed', fs.readFileSync(path.join(repo, 'unselected.txt'), 'utf8') === 'must stay unstaged\n');
    check('durable pack is created on Windows', process.platform !== 'win32' || fs.readdirSync(path.join(repo, '.git/objects/pack')).some(f => f.endsWith('.pack')));
    git(repo, ['fsck', '--no-reflogs', '--no-dangling']); passed++;
    check('real scratch objects are cleaned', !fs.readdirSync(path.join(repo, '.git/objects')).some(f => f.startsWith('gitconnector-stage-')));
    const before = fs.readFileSync(path.join(repo, '.git/index'));
    await assert.rejects(deadline.run('Stage', () => gitService.stage(repo, selected), 1), /deadline/); passed++;
    check('expired operation preserves the complete index', fs.readFileSync(path.join(repo, '.git/index')).equals(before));
    console.log('BULK STAGE: ' + passed + ' checks passed; real ' + selected.length + '-path Stage ' + Math.round(performance.now() - started) + ' ms');
  } finally {
    assert(path.resolve(scratch).startsWith(path.resolve(os.tmpdir()) + path.sep));
    try {fs.rmSync(scratch, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});}
    catch (error) {console.error('Fixture cleanup failed: ' + error.code);}
  }
})().catch(error => {console.error(error.stack || error); process.exitCode = 1;});
