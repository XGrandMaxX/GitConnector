'use strict';
const assert = require('assert/strict'), fs = require('fs'), path = require('path');
const main = process.env.GC_TEST_MAIN_DIR || path.resolve(__dirname, '../src/main');
const {withLfsProgress, progressCacheBases} = require(path.join(main, 'git-progress'));
const deadline = require(path.join(main, 'operation-deadline'));
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, {recursive:true});
const root = fs.mkdtempSync(path.join(cache, 'lfs-progress-'));
const io = fs.promises;
let checks = 0;
const check = (condition, message) => {assert(condition, message); checks++;};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const empty = directory => !fs.existsSync(directory) || fs.readdirSync(directory).length === 0;
const base = name => path.join(root, name);
const project = base('project'); fs.mkdirSync(project);
async function mainTest() {
  const windows = progressCacheBases({platform:'win32', env:{LOCALAPPDATA:'C:\\Users\\DemoUser\\AppData\\Local'}, tempDirectory:'D:\\Temp'});
  check(windows[0] === 'C:\\Users\\DemoUser\\AppData\\Local\\GitConnector\\Cache\\LfsProgress', 'Windows prefers private profile cache over a project-volume TEMP');
  check(windows[1] === 'D:\\Temp\\GitConnector\\LfsProgress', 'one absolute OS-temp fallback is available');
  check(progressCacheBases({platform:'win32', env:{LOCALAPPDATA:'relative'}, tempDirectory:'C:\\Temp'}).length === 1, 'relative profile paths are rejected');
  check(progressCacheBases({platform:'win32', env:{LOCALAPPDATA:'\\rooted'}, tempDirectory:'relative'}).length === 0, 'drive-relative and relative roots are rejected');
  check(JSON.stringify(progressCacheBases({platform:'linux', env:{LOCALAPPDATA:'/ignored'}, tempDirectory:'/tmp'})) === JSON.stringify(['/tmp/GitConnector/LfsProgress']), 'non-Windows counters use OS-temp');

  const events = []; let owned, file, workCalls = 0;
  const returned = await deadline.run('progress-test', () => withLfsProgress(project, 'lfsUpload', async env => {
    workCalls++; file = env.GIT_LFS_PROGRESS; owned = path.dirname(file);
    check(path.dirname(owned) === base('success') && !file.startsWith(project + path.sep), 'counter files never use the supplied project directory');
    const stat = fs.statSync(file);
    check(stat.isFile() && !fs.lstatSync(owned).isSymbolicLink(), 'each callback receives its own regular file and directory');
    if (process.platform !== 'win32') check((stat.mode & 0o777) === 0o600 && (fs.statSync(owned).mode & 0o777) === 0o700, 'counter files and directories are private');
    fs.appendFileSync(file, 'upload 1/1 50/100 counter-fixture.bin\nupload 1/1 999/100 invalid.bin\nnot a progress counter\n');
    await sleep(250);
    fs.appendFileSync(file, 'upload 1/1 100/100 counter-fixture.bin\n');
    return {ok:true};
  }, {cacheBases:[base('success')]}), 5000, {onStep:event => {if (event.state === 'progress') events.push(event);}});
  check(returned.ok && workCalls === 1, 'a healthy upload callback runs exactly once');
  check(events.some(event => event.percent === 50 && event.unit === 'file') && events.some(event => event.percent === 100), 'native numerical partial and complete counters are retained');
  check(!JSON.stringify(events).includes('counter-fixture') && !events.some(event => event.percent > 100), 'filenames and invalid counters never enter progress events');
  check(!fs.existsSync(owned) && empty(base('success')) && empty(project), 'successful telemetry removes its owned cache and leaves the project untouched');

  for (const code of ['TRANSFER_FAILED', 'ABORT_ERR']) {
    const failure = Object.assign(new Error('synthetic work failure'), {code}); let count = 0, directory;
    await assert.rejects(withLfsProgress(project, 'lfsUpload', async env => {
      count++; directory = path.dirname(env.GIT_LFS_PROGRESS); throw failure;
    }, {cacheBases:[base(code)]}), error => error === failure);
    check(count === 1 && !fs.existsSync(directory), 'upload failure or cancellation propagates once after cleanup: ' + code);
  }

  let openFailures = 0, fallbackCalls = 0;
  const failingOpen = Object.create(io);
  failingOpen.open = async (name, ...rest) => {
    if (name.startsWith(base('first') + path.sep)) {openFailures++; throw Object.assign(new Error('synthetic denied'), {code:'EACCES'});}
    return io.open(name, ...rest);
  };
  await withLfsProgress(project, 'lfsUpload', async env => {
    fallbackCalls++; check(env.GIT_LFS_PROGRESS.startsWith(base('second') + path.sep), 'an unavailable primary cache uses only the OS fallback');
  }, {cacheBases:[base('first'), base('second')], fileSystem:failingOpen});
  check(openFailures === 1 && fallbackCalls === 1 && empty(base('first')) && empty(base('second')), 'a partial cache-open failure is cleaned before one fallback upload');

  let mkdirCalls = 0, noStorageCalls = 0, noStorageEnv;
  const unavailable = Object.create(io);
  unavailable.mkdir = async () => {mkdirCalls++; throw Object.assign(new Error('synthetic unavailable'), {code:'EACCES'});};
  const noStorage = await withLfsProgress(project, 'lfsUpload', async env => {noStorageCalls++; noStorageEnv = env; return 'uploaded';},
    {cacheBases:[base('denied-a'), base('denied-b'), base('must-not-try')], fileSystem:unavailable});
  check(noStorage === 'uploaded' && noStorageCalls === 1 && mkdirCalls === 2, 'unavailable telemetry has bounded attempts and never blocks or repeats upload');
  check(noStorageEnv.GIT_LFS_PROGRESS === '' && noStorageEnv.GIT_LFS_FORCE_PROGRESS === '1', 'fallback clears inherited journals and preserves native stderr progress');
  const actualFailure = new Error('synthetic server refusal'); let failedWorkCalls = 0;
  await assert.rejects(withLfsProgress(project, 'lfsUpload', async () => {failedWorkCalls++; throw actualFailure;},
    {cacheBases:[base('denied')], fileSystem:unavailable}), error => error === actualFailure);
  check(failedWorkCalls === 1, 'a failing actual upload is never retried by the telemetry fallback');

  let reads = 0, closes = 0;
  const unreadable = Object.create(io);
  unreadable.open = async (...args) => {
    const handle = await io.open(...args);
    return {read:async () => {reads++; throw Object.assign(new Error('synthetic unknown read'), {code:'EIO'});},
      close:async () => {closes++; return handle.close();}};
  };
  const unknown = await withLfsProgress(project, 'lfsUpload', async env => {
    fs.appendFileSync(env.GIT_LFS_PROGRESS, 'upload 1/1 50/100 counter-fixture.bin\n'); await sleep(250); return {ok:true};
  }, {cacheBases:[base('unknown-read')], fileSystem:unreadable});
  check(unknown.ok && reads > 0 && closes === 1, 'unknown counter reads never change the actual upload result and still close the handle');
  check(empty(base('unknown-read')), 'unknown counter reads leave no owned cache');

  let activeReads = 0, closeDuringRead = false;
  const delayed = Object.create(io);
  delayed.open = async (...args) => {
    const handle = await io.open(...args);
    return {read:async (...readArgs) => {activeReads++; try {await sleep(80); return await handle.read(...readArgs);} finally {activeReads--; }},
      close:async () => {closeDuringRead ||= activeReads > 0; return handle.close();}};
  };
  await withLfsProgress(project, 'lfsUpload', async () => {await sleep(220);}, {cacheBases:[base('delayed')], fileSystem:delayed});
  check(!closeDuringRead && activeReads === 0 && empty(base('delayed')), 'cleanup drains an in-flight poll before closing and removing its directory');

  const closeFailure = Object.create(io);
  closeFailure.open = async (...args) => {
    const handle = await io.open(...args);
    return {read:handle.read.bind(handle), close:async () => {await handle.close(); throw new Error('synthetic close diagnostic');}};
  };
  check(await withLfsProgress(project, 'lfsUpload', async () => true, {cacheBases:[base('close-failure')], fileSystem:closeFailure}), 'optional telemetry close diagnostics cannot turn a successful upload into failure');
  check(empty(base('close-failure')) && empty(project), 'cleanup still removes the owned cache after a close diagnostic');
  console.log('LFS PROGRESS: ' + checks + ' checks passed');
}
mainTest().catch(error => {console.error(error.message); process.exitCode = 1;}).finally(() => {
  if (path.dirname(root) !== cache || fs.lstatSync(root).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
  fs.rmSync(root, {recursive:true, force:true, maxRetries:8, retryDelay:100});
});
