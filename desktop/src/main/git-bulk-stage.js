'use strict';

const fs = require('fs').promises;
const path = require('path');
const {createStagePlan} = require('./git-stage-plan');

const MIN_PATHS = 256;
const CHUNK_SIZE = 512;
const WORKERS = 4;
const literal = {GIT_LITERAL_PATHSPECS: '1', GIT_GLOB_PATHSPECS: '0',
  GIT_NOGLOB_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0'};
const nulInput = files => files.join('\0') + '\0';

// Prepare large selections in a disposable object database, not in the live index.
// Small loose-file flushes serialize on Windows. Four bounded Git workers overlap
// that I/O; only their throwaway data may omit fsync. Before the ordinary final add,
// Git publishes a self-contained pack AND its index with full durability enabled.
// No private index is ever installed: the final add re-reads the CURRENT live index
// and files, preserving concurrent external edits, modes, ignores and conversions.
// https://git-scm.com/docs/git-pack-objects
function createBulkStage({runGit, writeBarrier, platform = process.platform} = {}) {
  return async function bulkStage(repo, files, opts, finalAdd) {
    if (platform !== 'win32' || files.length < MIN_PATHS || opts.signal?.aborted) return null;
    // Arbitrary clean/process filters may have side effects or be non-deterministic.
    // Run them exactly once through the ordinary path, never in parallel preparation.
    const attributes = await runGit(repo, ['check-attr', '-z', '--stdin', 'filter'], {
      ...opts, input: nulInput(files), maxBuffer: 12 * 1024 * 1024,
    });
    if (!attributes.ok) return attributes.aborted || attributes.timedOut ? attributes : null;
    const values = attributes.stdout.split('\0');
    if (values.length !== files.length * 3 + 1 || values[values.length - 1] !== '') return null;
    const preparedFiles = [];
    for (let i = 2; i < values.length; i += 3) {
      if (values[i - 1] !== 'filter' || values[i - 2] !== files[(i - 2) / 3]) return null;
      // A few LFS assets must not disable parallel preparation for thousands of
      // ordinary files. LFS runs once, in the final native add of the FULL selection.
      if (values[i] === 'lfs') continue;
      if (!['unspecified', 'unset'].includes(values[i])) return null;
      preparedFiles.push(files[(i - 2) / 3]);
    }
    if (preparedFiles.length < MIN_PATHS) return null;
    const sparse = await runGit(repo, ['config', '--bool', '--get', 'core.sparseCheckout'], opts);
    if (sparse.aborted || sparse.timedOut) return sparse;
    if (sparse.stdout === 'true' || ![0, 1].includes(sparse.code)) return null;
    const locations = await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'index', '--git-path', 'objects'], opts);
    if (!locations.ok) return locations.aborted || locations.timedOut ? locations : null;
    const paths = locations.stdout.split(/\r?\n/);
    if (paths.length !== 2 || paths.some(value => !path.isAbsolute(value))) return null;
    let objects;
    try {objects = await fs.realpath(paths[1]);} catch {return null;}

    return writeBarrier(repo, async () => {
      let scratch;
      const started = performance.now();
      const report = (phase, completed = 0) => {
        try {opts.onBulkProgress?.({phase, completed, total: files.length, elapsedMs: Math.round(performance.now() - started)});} catch {}
      };
      const controller = new AbortController();
      const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
      const workerOpts = {...opts, signal};
      let failure = null;
      try {
        // Alphabetic groups often put almost all texture bytes in one worker.
        const plan = createStagePlan({maxPaths:Math.min(CHUNK_SIZE, Math.ceil(preparedFiles.length / WORKERS))});
        const {groups} = await plan(repo, preparedFiles, {signal});
        scratch = await fs.mkdtemp(path.join(objects, 'gitconnector-stage-'));
        const temporaryObjects = path.join(scratch, 'objects'), hooks = path.join(scratch, 'hooks');
        await fs.mkdir(temporaryObjects);
        await fs.mkdir(hooks);
        // Git accepts C-style quoted alternate paths, including spaces and delimiters.
        const preparationEnv = {...opts.env, ...literal, GIT_OBJECT_DIRECTORY: temporaryObjects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects.replace(/\\/g, '/')),
          GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0'};
        const preparationArgs = ['-c', 'core.fsync=none', '-c', 'core.fsyncObjectFiles=false', '-c', 'core.looseCompression=1',
          '-c', 'core.hooksPath=' + hooks, '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false',
          'add', '--pathspec-from-file=-', '--pathspec-file-nul'];
        let cursor = 0, completed = 0;
        // allSettled is essential: cancellation must kill and reap ALL workers before
        // deleting scratch or releasing the repository's mutation/updater gate.
        const workers = await Promise.allSettled(Array.from({length: WORKERS}, async (_, worker) => {
          try {
            const index = path.join(scratch, 'index-' + worker);
            try {await fs.copyFile(paths[0], index);} catch (error) {if (error.code !== 'ENOENT') throw error;}
            while (!failure && !signal.aborted && cursor < groups.length) {
              const group = groups[cursor++];
              const result = await runGit(repo, preparationArgs, {...workerOpts,
                input: nulInput(group), env: {...preparationEnv, GIT_INDEX_FILE: index}});
              if (!result.ok) {if (!failure) failure = result; controller.abort();}
              else {completed += group.length; report('prepare', completed);}
            }
          } catch (error) {controller.abort(); throw error;}
        }));
        for (const result of workers) if (result.status === 'rejected') throw result.reason;
        if (failure) return failure;
        if (signal.aborted) return {ok: false, aborted: true, stderr: 'Stage cancelled before index update'};
        report('pack', completed);
        // Do NOT enumerate alternates: packing the entire existing repository would
        // defeat the optimisation. This lists only objects created by these workers.
        const packingEnv = {...opts.env, GIT_OBJECT_DIRECTORY: temporaryObjects,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: '', GIT_NO_LAZY_FETCH: '1'};
        const inventory = await runGit(repo, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)'], {
          ...workerOpts, env: packingEnv, maxBuffer: 12 * 1024 * 1024,
        });
        if (!inventory.ok) return inventory;
        const ids = inventory.stdout ? inventory.stdout.split(/\r?\n/) : [];
        if (ids.some(id => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))) {
          return {ok: false, stderr: 'Invalid object inventory; live index was not changed'};
        }
        if (ids.length) {
          await fs.mkdir(path.join(objects, 'pack'), {recursive: true});
          const packed = await runGit(repo, ['-c', 'core.fsync=pack,pack-metadata', '-c', 'core.fsyncMethod=fsync',
            'pack-objects', '--quiet', '--window=0', '--depth=0', '--compression=1', '--threads=2',
            '--max-pack-size=256m', path.join(objects, 'pack', 'pack')], {
            ...workerOpts, env: packingEnv, input: ids.join('\n') + '\n',
          });
          if (!packed.ok) return packed;
        }
        // All private objects are durable and discoverable in the live ODB now.
        // Do not pass the private env or relaxed fsync config to the final add.
        report('index', completed);
        return await finalAdd();
      } catch (error) {
        controller.abort();
        if (error?.code === 'ABORT_ERR') return {ok: false, aborted: true, stderr: 'Stage cancelled before index update'};
        throw error;
      } finally {
        if (scratch) {
          const resolved = path.resolve(scratch);
          if (path.dirname(resolved) !== objects || !path.basename(resolved).startsWith('gitconnector-stage-')) {
            throw new Error('Unsafe bulk Stage cleanup path');
          }
          await fs.rm(resolved, {recursive: true, force: true, maxRetries: 4, retryDelay: 100});
        }
      }
    });
  };
}

module.exports = {createBulkStage, MIN_PATHS, CHUNK_SIZE, WORKERS};
