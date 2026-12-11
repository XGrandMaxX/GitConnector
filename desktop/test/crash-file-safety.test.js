#!/usr/bin/env node
'use strict';

// Failpoints exercise real receive/Undo against disposable local Git remotes. They model
// process death, not a storage device that lies about successful flushes or corrupts data.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const safetyMain = process.env.GC_TEST_SAFETY_MAIN_DIR || path.resolve(__dirname, '../src/main');
const engineBase = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const transfer = require(path.join(engineBase, 'transfer'));

const REL = 'src/demo.txt';
const BEFORE = 'local work that must survive\n';
const INCOMING = 'received work\n';
let checks = 0;
function check(name, condition) {
  assert(condition, name);
  checks++;
  console.log('  ✓ ' + name);
}
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 });
  if (result.status !== 0) throw new Error('Isolated Git fixture command failed: ' + args[0]);
  return result.stdout.trim();
}

if (process.argv[2] === '--receive-failpoint') {
  const [repo, blob, phase] = process.argv.slice(3);
  const open = fs.openSync;
  const close = fs.closeSync;
  const sync = fs.fsyncSync;
  const rename = fs.renameSync;
  const opened = new Map();
  fs.openSync = function (file, ...args) {
    const fd = open.call(fs, file, ...args);
    opened.set(fd, typeof file === 'string' ? file : '');
    return fd;
  };
  fs.closeSync = function (fd) { opened.delete(fd); return close.call(fs, fd); };
  fs.fsyncSync = function (fd) {
    const file = opened.get(fd) || '';
    const fail = phase === 'backup-sync-fail' && file.endsWith('content.bin') ||
      phase === 'manifest-sync-fail' && /manifest\.json\.tmp-/.test(file) ||
      phase === 'incoming-sync-fail' && /\.gitconnector-receive-/.test(file);
    if (fail) throw Object.assign(new Error('simulated flush failure'), { code: 'EIO' });
    return sync.call(fs, fd);
  };
  fs.renameSync = function (from, to) {
    const adoption = path.basename(String(from)).startsWith('.gitconnector-receive-');
    if (adoption && phase === 'before-adopt-exit') process.exit(86);
    const result = rename.call(fs, from, to);
    if (adoption && phase === 'after-adopt-exit') process.exit(87);
    return result;
  };
  const result = transfer.receive(repo, { remote: 'origin', hookNetTimeoutMs: 15000 }, REL, blob, { force: true });
  // No paths, bytes, identities or transport diagnostics are written into the test log.
  process.stdout.write(JSON.stringify({ ok: result.ok, undoToken: result.undoToken || null }));
  process.exit(0);
}

if (process.argv[2] === '--undo-after-restart') {
  const result = transfer.undo(process.argv[3], process.argv[4]);
  process.exit(result.ok ? 0 : 2);
}

if (process.argv[2] === '--discard-failpoint' || process.argv[2] === '--discard-undo-failpoint' || process.argv[2] === '--discard-native-failpoint') {
  (async () => {
    const [repo, phase, token] = process.argv.slice(3);
    const safe = require(path.join(safetyMain, 'discard-undo'));
    const replacement = require(path.join(safetyMain, 'atomic-file-replace'));
    const createReplacement = replacement.createReplacementSession;
    replacement.createReplacementSession = async function () {
      const session = await createReplacement();
      if (!session) return null;
      const replace = session.replace.bind(session);
      session.replace = async function (...args) {
        if (phase === 'undo-before-adopt-exit') process.exit(90);
        if (phase === 'discard-before-native-exit') process.exit(92);
        const result = await replace(...args);
        if (result.ok && phase === 'undo-after-adopt-exit') process.exit(91);
        if (result.ok && phase === 'discard-after-native-exit') process.exit(93);
        return result;
      };
      return session;
    };
    const promiseOpen = fs.promises.open.bind(fs.promises);
    const rename = fs.promises.rename.bind(fs.promises);
    const link = fs.promises.link.bind(fs.promises);
    const copy = fs.promises.copyFile.bind(fs.promises);
    const openSync = fs.openSync, closeSync = fs.closeSync, fsyncSync = fs.fsyncSync;
    const synchronousFiles = new Map();
    let manifestsFlushed = 0;
    fs.openSync = function (file, ...args) {
      const fd = openSync.call(fs, file, ...args); synchronousFiles.set(fd, String(file)); return fd;
    };
    fs.closeSync = function (fd) { synchronousFiles.delete(fd); return closeSync.call(fs, fd); };
    fs.fsyncSync = function (fd) {
      if (path.basename(synchronousFiles.get(fd) || '').startsWith('.gitconnector-write-')) {
        manifestsFlushed++;
        if (phase === 'discard-manifest-sync-fail' || phase === 'discard-finalize-sync-fail' && manifestsFlushed === 2) {
          throw Object.assign(new Error('simulated manifest flush failure'), { code: 'EIO' });
        }
      }
      return fsyncSync.call(fs, fd);
    };
    fs.promises.open = async function (file, ...args) {
      const handle = await promiseOpen(file, ...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async function () {
        if (phase === 'discard-backup-sync-fail' && String(file).includes(path.sep + 'files' + path.sep) ||
            phase === 'undo-temp-sync-fail' && path.basename(String(file)).startsWith('.gitconnector-undo-')) {
          throw Object.assign(new Error('simulated flush failure'), { code: 'EIO' });
        }
        return sync();
      };
      return handle;
    };
    fs.promises.copyFile = async function (from, to, ...args) {
      if (phase === 'undo-copy-fail' && path.basename(String(to)).startsWith('.gitconnector-undo-')) {
        throw Object.assign(new Error('simulated copy failure'), { code: 'EIO' });
      }
      return copy(from, to, ...args);
    };
    fs.promises.rename = async function (from, to) {
      const adoption = path.basename(String(from)).startsWith('.gitconnector-undo-');
      if (adoption && phase === 'undo-before-adopt-exit') process.exit(90);
      const result = await rename(from, to);
      if (adoption && phase === 'undo-after-adopt-exit') process.exit(91);
      return result;
    };
    fs.promises.link = async function (from, to) {
      const adoption = path.basename(String(from)).startsWith('.gitconnector-undo-');
      if (adoption && phase === 'undo-before-adopt-exit') process.exit(90);
      const result = await link(from, to);
      if (adoption && phase === 'undo-after-adopt-exit') process.exit(91);
      return result;
    };
    let called = false;
    let result;
    try {
      if (process.argv[2] === '--discard-native-failpoint') {
        require.cache[require.resolve('../src/main/discard-undo')] = { exports: safe };
        result = await safe.discard(repo, [REL], require('../src/main/git-service').discard);
      } else result = process.argv[2] === '--discard-undo-failpoint'
        ? await safe.undo(repo, token, { force: true })
        : await safe.discard(repo, [REL], async () => {
          called = true;
          if (phase === 'before-discard-exit') process.exit(88);
          fs.writeFileSync(path.join(repo, REL), 'committed base\n');
          if (phase === 'after-discard-exit') process.exit(89);
          return { ok: true };
        });
    } catch { result = { ok: false }; }
    process.stdout.write(JSON.stringify({ ok: result.ok, called, undoToken: result.undoToken || null }));
  })().catch(() => { process.exitCode = 2; });
  return;
}

(async () => {
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const root = fs.mkdtempSync(path.join(cache, 'crash-file-safety-'));
const previousTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
try {
  const remote = path.join(root, 'remote.git');
  const sender = path.join(root, 'sender');
  git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
  git(root, ['clone', '-q', remote, sender]);
  git(sender, ['config', 'user.name', 'DemoUser']);
  git(sender, ['config', 'user.email', 'demo@example.test']);
  fs.mkdirSync(path.join(sender, 'src'));
  fs.writeFileSync(path.join(sender, REL), 'committed base\n');
  git(sender, ['add', '-A']);
  git(sender, ['commit', '-qm', 'seed']);
  git(sender, ['push', '-q', 'origin', 'main']);
  fs.writeFileSync(path.join(sender, REL), INCOMING);
  const sent = transfer.send(sender, { remote: 'origin', hookNetTimeoutMs: 15000 }, REL);
  check('isolated transfer prepares without staging the working change', sent.ok && git(sender, ['diff', '--cached', '--name-only']) === '');

  const phases = ['backup-sync-fail', 'manifest-sync-fail', 'incoming-sync-fail', 'before-adopt-exit', 'after-adopt-exit'];
  for (const phase of phases) {
    const repo = path.join(root, phase);
    git(root, ['clone', '-q', remote, repo]);
    fs.writeFileSync(path.join(repo, REL), BEFORE);
    const result = spawnSync(process.execPath, [__filename, '--receive-failpoint', repo, sent.blob, phase], {
      encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
    });
    const died = phase.endsWith('-exit');
    check(phase + ' reaches its intended interruption point', died
      ? result.status === (phase === 'before-adopt-exit' ? 86 : 87)
      : result.status === 0 && JSON.parse(result.stdout).ok === false);
    const adopted = phase === 'after-adopt-exit';
    check(phase + ' leaves a complete old or adopted working file',
      fs.readFileSync(path.join(repo, REL), 'utf8') === (adopted ? INCOMING : BEFORE));
    check(phase + ' preserves the repository and index',
      fs.existsSync(path.join(repo, '.git', 'HEAD')) && git(repo, ['diff', '--cached', '--name-only']) === '');
    if (phase === 'incoming-sync-fail' || died) {
      const base = path.join(repo, transfer.UNDO_ROOT);
      const tokens = fs.readdirSync(base).filter(name => /^[a-f0-9]{32}$/.test(name));
      check(phase + ' retains a readable recovery manifest', tokens.length === 1 &&
        JSON.parse(fs.readFileSync(path.join(base, tokens[0], 'manifest.json'), 'utf8')).originalBlob);
      check(phase + ' retains exact pre-receive bytes',
        fs.readFileSync(path.join(base, tokens[0], 'content.bin'), 'utf8') === BEFORE);
      const restored = spawnSync(process.execPath, [__filename, '--undo-after-restart', repo, tokens[0]], {
        encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
      });
      check(phase + ' can recover after a fresh process starts', restored.status === 0 &&
        fs.readFileSync(path.join(repo, REL), 'utf8') === BEFORE);
    }
  }

  const repo = path.join(root, 'flush-order');
  git(root, ['clone', '-q', remote, repo]);
  fs.writeFileSync(path.join(repo, REL), BEFORE);
  const opened = new Map();
  const events = [];
  const originals = { openSync: fs.openSync, closeSync: fs.closeSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
  let applied;
  try {
    fs.openSync = function (file, ...args) {
      const fd = originals.openSync.call(fs, file, ...args);
      opened.set(fd, String(file));
      return fd;
    };
    fs.closeSync = function (fd) { opened.delete(fd); return originals.closeSync.call(fs, fd); };
    fs.fsyncSync = function (fd) {
      const file = opened.get(fd) || '';
      if (file.endsWith('content.bin')) events.push('backup');
      if (/manifest\.json\.tmp-/.test(file)) events.push('manifest');
      if (/\.gitconnector-receive-/.test(file)) events.push('incoming');
      return originals.fsyncSync.call(fs, fd);
    };
    fs.renameSync = function (from, to) {
      if (path.basename(String(from)).startsWith('.gitconnector-receive-')) events.push('adopt');
      return originals.renameSync.call(fs, from, to);
    };
    applied = transfer.receive(repo, { remote: 'origin', hookNetTimeoutMs: 15000 }, REL, sent.blob, { force: true });
  } finally { Object.assign(fs, originals); }
  check('backup, manifest and incoming bytes flush before atomic adoption', applied.ok &&
    events.join(',') === 'backup,manifest,incoming,adopt');
  check('Undo restores the durable snapshot without changing the index', transfer.undo(repo, applied.undoToken).ok &&
    fs.readFileSync(path.join(repo, REL), 'utf8') === BEFORE && git(repo, ['diff', '--cached', '--name-only']) === '');

  const senderBefore = fs.readFileSync(path.join(sender, REL));
  const kept = transfer.clearAfterSend(sender, REL, sent.blob);
  check('successful hand-off keeps a complete sender recovery copy', kept.ok && kept.kept === 'sender-copy' &&
    kept.restored === false && fs.readFileSync(path.join(sender, REL)).equals(senderBefore));
  fs.writeFileSync(path.join(sender, REL), 'new editor save after upload\n');
  const changed = transfer.clearAfterSend(sender, REL, sent.blob);
  check('sender cleanup never restores or deletes a newer editor save', changed.changed &&
    fs.readFileSync(path.join(sender, REL), 'utf8') === 'new editor save after upload\n');

  const safeDiscard = require(path.join(safetyMain, 'discard-undo'));
  for (const phase of ['discard-before-native-exit', 'discard-after-native-exit']) {
    const target = path.join(root, phase);
    git(root, ['clone', '-q', remote, target]);
    const nativePostimage = fs.readFileSync(path.join(target, REL), 'utf8');
    fs.writeFileSync(path.join(target, REL), BEFORE);
    const indexBeforeNative = git(target, ['ls-files', '--stage']);
    const result = spawnSync(process.execPath, [__filename, '--discard-native-failpoint', target, phase], {
      encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
    });
    const after = phase === 'discard-after-native-exit';
    check(phase + ' reaches its intended real GitService interruption', result.status === (after ? 93 : 92));
    check(phase + ' leaves the complete old or new tracked working leaf, never a gap',
      fs.readFileSync(path.join(target, REL), 'utf8') === (after ? nativePostimage : BEFORE));
    const privateRoot = path.join(target, '.git', 'gitconnector', 'undo');
    const tokens = fs.readdirSync(privateRoot).filter(name => /^[a-f0-9-]{20,80}$/i.test(name));
    check(phase + ' retains exact durable original bytes and an unfinished intent', tokens.length === 1 &&
      fs.readFileSync(path.join(privateRoot, tokens[0], 'files', REL), 'utf8') === BEFORE &&
      fs.existsSync(path.join(privateRoot, tokens[0], 'operation.pending')));
    check(phase + ' preserves the user index', git(target, ['ls-files', '--stage']) === indexBeforeNative);
    check(phase + ' supports explicit recovery after process death',
      (await safeDiscard.undo(target, tokens[0], { force: true })).ok && fs.readFileSync(path.join(target, REL), 'utf8') === BEFORE);
  }
  for (const phase of ['discard-backup-sync-fail', 'discard-manifest-sync-fail', 'discard-finalize-sync-fail', 'before-discard-exit', 'after-discard-exit']) {
    const target = path.join(root, phase);
    git(root, ['clone', '-q', remote, target]);
    fs.writeFileSync(path.join(target, REL), BEFORE);
    const result = spawnSync(process.execPath, [__filename, '--discard-failpoint', target, phase], {
      encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
    });
    const beforeDiscard = phase === 'discard-backup-sync-fail' || phase === 'discard-manifest-sync-fail';
    if (beforeDiscard) {
      const parsed = JSON.parse(result.stdout);
      check('Discard never starts if the recovery copy cannot flush', result.status === 0 && !parsed.ok && !parsed.called);
    } else if (phase === 'discard-finalize-sync-fail') {
      const parsed = JSON.parse(result.stdout);
      check('Discard finalization failure returns a retained Undo token', result.status === 0 && !parsed.ok && parsed.called && parsed.undoToken);
    } else check(phase + ' reaches the intended interruption', result.status === (phase === 'before-discard-exit' ? 88 : 89));
    check(phase + ' preserves a complete working file',
      fs.readFileSync(path.join(target, REL), 'utf8') === (phase === 'after-discard-exit' || phase === 'discard-finalize-sync-fail' ? 'committed base\n' : BEFORE));
    if (!beforeDiscard) {
      const base = path.join(target, '.git', 'gitconnector', 'undo');
      const tokens = fs.readdirSync(base);
      check(phase + ' preserves a complete private recovery snapshot', tokens.length === 1 &&
        fs.readFileSync(path.join(base, tokens[0], 'files', REL), 'utf8') === BEFORE &&
        JSON.parse(fs.readFileSync(path.join(base, tokens[0], 'manifest.json'), 'utf8')).token === tokens[0]);
      const restored = await safeDiscard.undo(target, tokens[0], { force: true });
      check(phase + ' can be restored by an explicit recovery action', restored.ok &&
        fs.readFileSync(path.join(target, REL), 'utf8') === BEFORE);
    }
  }

  for (const phase of ['undo-copy-fail', 'undo-temp-sync-fail', 'undo-before-adopt-exit', 'undo-after-adopt-exit']) {
    const target = path.join(root, phase);
    git(root, ['clone', '-q', remote, target]);
    fs.writeFileSync(path.join(target, REL), BEFORE);
    const discarded = await safeDiscard.discard(target, [REL], async () => {
      fs.writeFileSync(path.join(target, REL), 'committed base\n');
      return { ok: true };
    });
    const result = spawnSync(process.execPath, [__filename, '--discard-undo-failpoint', target, phase, discarded.undoToken], {
      encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024,
    });
    const died = phase.endsWith('-exit');
    check(phase + ' reaches the intended interruption', died
      ? result.status === (phase === 'undo-before-adopt-exit' ? 90 : 91)
      : result.status === 0 && JSON.parse(result.stdout).ok === false);
    check(phase + ' never leaves the working file missing or partial',
      fs.readFileSync(path.join(target, REL), 'utf8') === (phase === 'undo-after-adopt-exit' ? BEFORE : 'committed base\n'));
    check(phase + ' retains the snapshot for explicit retry',
      fs.readFileSync(path.join(target, '.git', 'gitconnector', 'undo', discarded.undoToken, 'files', REL), 'utf8') === BEFORE);
    check(phase + ' can safely retry recovery', (await safeDiscard.undo(target, discarded.undoToken, { force: true })).ok &&
      fs.readFileSync(path.join(target, REL), 'utf8') === BEFORE);
  }

  fs.writeFileSync(path.join(repo, REL), BEFORE);
  const failedDiscard = await safeDiscard.discard(repo, [REL], async () => {
    fs.writeFileSync(path.join(repo, REL), 'editor save during a failed discard\n');
    return { ok: false };
  });
  check('failed Discard retains a recovery token instead of automatically force-restoring',
    !failedDiscard.ok && failedDiscard.rolledBack === false && failedDiscard.undoToken &&
    fs.readFileSync(path.join(repo, REL), 'utf8') === 'editor save during a failed discard\n');

  const directory = path.join(repo, 'src/tree');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'saved.txt'), BEFORE);
  const directoryDiscard = await safeDiscard.discard(repo, ['src/tree'], async () => {
    fs.rmSync(directory, { recursive: true }); return { ok: true };
  });
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, 'new.txt'), 'new directory contents\n');
  const directoryRefused = await safeDiscard.undo(repo, directoryDiscard.undoToken, { force: true });
  check('forced directory Undo refuses to delete an existing replacement tree', !directoryRefused.ok &&
    directoryRefused.undoToken && fs.readFileSync(path.join(directory, 'new.txt'), 'utf8') === 'new directory contents\n');
  fs.rmSync(directory, { recursive: true });
  check('directory Undo adopts a complete prepared tree when the destination is absent',
    (await safeDiscard.undo(repo, directoryDiscard.undoToken, { force: true })).ok &&
    fs.readFileSync(path.join(directory, 'saved.txt'), 'utf8') === BEFORE);

  // The background lifecycle retires metadata, never the changed files it describes.
  // Work created while no desktop process is running must be just as safe on the next GC.
  const engine = {};
  for (const name of ['config', 'locks', 'gitstore', 'connector']) engine[name] = require(path.join(engineBase, name));
  const gcRepo = path.join(root, 'background-gc');
  git(root, ['clone', '-q', remote, gcRepo]);
  git(gcRepo, ['config', 'user.name', 'DemoUser']);
  git(gcRepo, ['config', 'user.email', 'demo@example.test']);
  fs.writeFileSync(path.join(gcRepo, REL), BEFORE);
  fs.writeFileSync(path.join(gcRepo, 'src/new.txt'), 'created with desktop closed\n');
  const cfg = { ...engine.config.loadConfig(gcRepo), owner: 'DemoUser#safety', integrationBranch: 'main', remote: 'origin' };
  const store = engine.locks.attachIndex(new engine.gitstore.GitStore(gcRepo, cfg));
  store.ensureBranch({ allowFetch: false });
  const claimed = engine.locks.makeClaimRecord(gcRepo, cfg, REL, { origin: 'auto-local', escalated: true });
  store.write([{ path: engine.locks.lockStorePath(REL), content: JSON.stringify(claimed) + '\n' }], 'fixture claim');
  const headBefore = git(gcRepo, ['rev-parse', 'HEAD']);
  const indexBefore = git(gcRepo, ['ls-files', '--stage']);
  engine.connector.runGc(gcRepo, cfg, store);
  check('background GC preserves modified and new working bytes', fs.readFileSync(path.join(gcRepo, REL), 'utf8') === BEFORE &&
    fs.readFileSync(path.join(gcRepo, 'src/new.txt'), 'utf8') === 'created with desktop closed\n');
  check('background GC never changes the project HEAD or staged files', git(gcRepo, ['rev-parse', 'HEAD']) === headBefore &&
    git(gcRepo, ['ls-files', '--stage']) === indexBefore);
  fs.writeFileSync(path.join(gcRepo, REL), 'committed base\n');
  const retired = engine.connector.runGc(gcRepo, cfg, store);
  check('retiring a reverted lock changes metadata without deleting any working file', retired.freed.includes(REL) &&
    fs.readFileSync(path.join(gcRepo, REL), 'utf8') === 'committed base\n' && fs.existsSync(path.join(gcRepo, 'src/new.txt')));
  console.log(`crash-file-safety: ${checks} checks passed`);
} finally {
  for (const key of Object.keys(previousTemp)) {
    if (previousTemp[key] === undefined) delete process.env[key]; else process.env[key] = previousTemp[key];
  }
  // Only this invocation's verified, random fixture directory is disposable.
  if (path.dirname(root) !== cache || !path.basename(root).startsWith('crash-file-safety-')) throw new Error('Unsafe fixture cleanup');
  fs.rmSync(root, { recursive: true, force: true });
}
})().catch(error => {
  // Errors from the filesystem can embed local paths. Keep diagnostics public-safe.
  console.error('crash-file-safety failed: ' + (error.code || error.name || 'test failure'));
  process.exitCode = 1;
});
