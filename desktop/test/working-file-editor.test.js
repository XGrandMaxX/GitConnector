#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const svc = require('../src/main/git-service');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-working-editor-'));
let passed = 0;
function check(name, condition, detail = '') {
  assert(condition, `${name}${detail ? `: ${detail}` : ''}`);
  passed++;
  console.log('  ✓ ' + name);
}

(async () => {
  try {
    const assets = path.join(tmp, 'Assets');
    fs.mkdirSync(assets, { recursive: true });
    const prefab = path.join(assets, 'Player.prefab');
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    fs.writeFileSync(prefab, Buffer.concat([bom, Buffer.from('name: Player\r\nhp: 10\r\n', 'utf8')]));

    const opened = await svc.readWorkingFile(tmp, 'Assets/Player.prefab');
    check('UTF-8 BOM Unity YAML opens as editable text', opened.editable === true, JSON.stringify(opened));
    check('read normalizes textarea newlines but reports CRLF',
      opened.text === 'name: Player\nhp: 10\n' && opened.eol === '\r\n' && opened.finalNewline === true);
    check('read returns an opaque SHA-256 snapshot', /^sha256:[a-f0-9]{64}$/.test(opened.snapshot));

    const blocked = await svc.writeWorkingFile(tmp, 'Assets/Player.prefab', {
      text: 'name: Player\nhp: 25\n',
      expectedSnapshot: opened.snapshot,
      editGuard: async (_file, range) => ({ conflict: range.s === 2, owner: 'Alice', at: [{ s: 2, e: 2 }] }),
    });
    check('an overlapping coordination claim blocks the exact edited lines',
      blocked.ok === false && blocked.code === 'LOCKED' && blocked.blocked[0].owner === 'Alice',
      JSON.stringify(blocked));
    check('a coordination refusal leaves the original bytes untouched',
      fs.readFileSync(prefab).subarray(3).toString('utf8') === 'name: Player\r\nhp: 10\r\n');

    const guardFailed = await svc.writeWorkingFile(tmp, 'Assets/Player.prefab', {
      text: 'name: Player\nhp: 26\n',
      expectedSnapshot: opened.snapshot,
      editGuard: async () => { throw new Error('worker stopped'); },
    });
    check('a failed coordination check fails closed and keeps the editor buffer retryable',
      guardFailed.ok === false && guardFailed.code === 'LOCK_CHECK_FAILED',
      JSON.stringify(guardFailed));
    check('a failed coordination check leaves no temp file or changed bytes',
      fs.readFileSync(prefab).subarray(3).toString('utf8') === 'name: Player\r\nhp: 10\r\n' &&
      fs.readdirSync(assets).every((name) => !name.includes('.gitconnector-')));

    const saved = await svc.writeWorkingFile(tmp, 'Assets/Player.prefab', {
      text: 'name: Player\nhp: 25\n',
      expectedSnapshot: opened.snapshot,
    });
    check('save atomically writes a new snapshot', saved.ok === true && saved.written === true,
      JSON.stringify(saved));
    const raw = fs.readFileSync(prefab);
    check('save preserves UTF-8 BOM and dominant CRLF',
      raw.subarray(0, 3).equals(bom) && raw.subarray(3).toString('utf8') === 'name: Player\r\nhp: 25\r\n');
    check('atomic temp file is cleaned up',
      fs.readdirSync(assets).every((name) => !name.includes('.gitconnector-')));

    const unchanged = await svc.writeWorkingFile(tmp, 'Assets/Player.prefab', {
      text: saved.text,
      expectedSnapshot: saved.snapshot,
    });
    check('saving identical bytes is a no-op', unchanged.ok === true && unchanged.written === false);
    check('a no-op snapshot still belongs to the exact textarea bytes',
      unchanged.snapshot === saved.snapshot && unchanged.text === saved.text,
      JSON.stringify(unchanged));

    const guardRaceFile = path.join(assets, 'GuardRace.cs');
    fs.writeFileSync(guardRaceFile, 'original\n');
    const guardRaceOpen = await svc.readWorkingFile(tmp, 'Assets/GuardRace.cs');
    const guardRaceSave = await svc.writeWorkingFile(tmp, 'Assets/GuardRace.cs', {
      text: 'my save\n', expectedSnapshot: guardRaceOpen.snapshot,
      editGuard: async () => {
        fs.writeFileSync(guardRaceFile, 'saved by Unity during lock verification\n');
        return { conflict: false };
      },
    });
    check('an external save during asynchronous lock verification is a stale conflict',
      guardRaceSave.ok === false && guardRaceSave.stale === true, JSON.stringify(guardRaceSave));
    check('the final save check preserves the external bytes after lock verification',
      fs.readFileSync(guardRaceFile, 'utf8') === 'saved by Unity during lock verification\n');

    const caller = path.join(assets, 'Caller.cs');
    const player = path.join(assets, 'Player.cs');
    const hiddenDefinition = path.join(assets, 'Hidden.cs');
    fs.writeFileSync(caller, [
      'public sealed class Caller',
      '{',
      '    void Tick()',
      '    {',
      '        DeathRoutine();',
      '        var example = "private void DeathRoutine()";',
      '        // private void DeathRoutine()',
      '    }',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(player, [
      'public sealed class Player',
      '{',
      '    public Player() {}',
      '    private async UniTaskVoid DeathRoutine()',
      '    {',
      '    }',
      '    protected override void DeathRoutine(int reason) {}',
      '    private T Resolve<T>() => default;',
      '    [ContextMenu("Run now")] private void ContextRun() {}',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(hiddenDefinition, 'public class Hidden { private void HiddenOnly() {} }\n');

    const definitions = await svc.findWorkingSymbol(tmp, 'DeathRoutine', [
      'Assets/Caller.cs', 'Assets/Player.cs', 'Assets/Player.cs', '../Outside.cs',
    ]);
    check('changed-script navigation ignores calls, comments and strings',
      definitions.ok === true && definitions.matches.length === 2 &&
      definitions.matches.every((match) => match.file === 'Assets/Player.cs'),
      JSON.stringify(definitions));
    check('method overloads keep exact one-based lines and columns for a chooser',
      definitions.matches[0].line === 4 && definitions.matches[0].column === 31 &&
      definitions.matches[1].line === 7,
      JSON.stringify(definitions.matches));
    const constructor = await svc.findWorkingSymbol(tmp, 'Player', ['Assets/Player.cs']);
    check('constructors and generic methods are indexed',
      constructor.matches.length === 1 && constructor.matches[0].line === 3 &&
      (await svc.findWorkingSymbol(tmp, 'Resolve', ['Assets/Player.cs'])).matches.length === 1,
      JSON.stringify(constructor));
    check('string-valued C# attributes do not hide the declaration after them',
      (await svc.findWorkingSymbol(tmp, 'ContextRun', ['Assets/Player.cs'])).matches.length === 1);

    const multiline = path.join(assets, 'Multiline.cs');
    fs.writeFileSync(multiline, [
      'class Multiline',
      '{',
      '    string sample = @"first',
      '    private void GhostMethod() {}',
      '    last";',
      '    private UniTaskVoid',
      '    RealMethod()',
      '    {',
      '    }',
      '}',
      '',
    ].join('\n'));
    const ghost = await svc.findWorkingSymbol(tmp, 'GhostMethod', ['Assets/Multiline.cs']);
    const realMultiline = await svc.findWorkingSymbol(tmp, 'RealMethod', ['Assets/Multiline.cs']);
    check('multiline strings never create ghost method declarations',
      ghost.matches.length === 0, JSON.stringify(ghost));
    check('a method whose return type is on the previous line remains navigable',
      realMultiline.matches.length === 1 && realMultiline.matches[0].line === 7,
      JSON.stringify(realMultiline));
    const hiddenOnly = await svc.findWorkingSymbol(tmp, 'HiddenOnly', ['Assets/Caller.cs', 'Assets/Player.cs']);
    check('navigation never searches scripts outside the supplied changed-file list',
      hiddenOnly.ok === true && hiddenOnly.matches.length === 0, JSON.stringify(hiddenOnly));
    const invalidSymbol = await svc.findWorkingSymbol(tmp, 'DeathRoutine();', ['Assets/Player.cs']);
    check('invalid symbol input is rejected without reading arbitrary paths',
      invalidSymbol.ok === false && invalidSymbol.code === 'INVALID_SYMBOL', JSON.stringify(invalidSymbol));

    const cachedScript = path.join(assets, 'Cached.cs');
    fs.writeFileSync(cachedScript, 'class Cached { void AlphaMethod() {} }\n');
    const beforeRename = await svc.findWorkingSymbol(tmp, 'AlphaMethod', ['Assets/Cached.cs']);
    fs.writeFileSync(cachedScript, 'class Cached { void BravoMethod() {} }\n');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(cachedScript, future, future);
    const afterRename = await svc.findWorkingSymbol(tmp, 'BravoMethod', ['Assets/Cached.cs']);
    check('the bounded definition cache invalidates when a script changes',
      beforeRename.matches.length === 1 && afterRename.matches.length === 1,
      JSON.stringify({ beforeRename, afterRename }));

    const dirtyScript = path.join(assets, 'Dirty.cs');
    fs.writeFileSync(dirtyScript, 'class Dirty { void DiskMethod() {} }\n');
    const dirtyOverride = await svc.findWorkingSymbol(tmp, 'BufferMethod', ['Assets/Dirty.cs'], {
      currentFile: 'Assets/Dirty.cs',
      currentText: 'class Dirty { void BufferMethod() {} }\n',
    });
    const staleDisk = await svc.findWorkingSymbol(tmp, 'DiskMethod', ['Assets/Dirty.cs'], {
      currentFile: 'Assets/Dirty.cs',
      currentText: 'class Dirty { void BufferMethod() {} }\n',
    });
    check('Ctrl-click resolves the unsaved editor buffer instead of stale disk bytes',
      dirtyOverride.matches.length === 1 && staleDisk.matches.length === 0,
      JSON.stringify({ dirtyOverride, staleDisk }));
    const oversizedDirty = await svc.findWorkingSymbol(tmp, 'DiskMethod', ['Assets/Dirty.cs'], {
      currentFile: 'Assets/Dirty.cs',
      currentText: 'x'.repeat(800000),
      expectedSnapshot: (await svc.readWorkingFile(tmp, 'Assets/Dirty.cs')).snapshot,
    });
    check('an oversized live buffer never falls back to stale disk coordinates',
      oversizedDirty.matches.length === 0 && oversizedDirty.limited === true,
      JSON.stringify(oversizedDirty));

    const cleanScript = path.join(assets, 'Clean.cs');
    fs.writeFileSync(cleanScript, 'class Clean { void CleanMethod() {} }\n');
    const cleanOpened = await svc.readWorkingFile(tmp, 'Assets/Clean.cs');
    const cleanIndexed = await svc.findWorkingSymbol(tmp, 'CleanMethod', ['Assets/Clean.cs'], {
      currentFile: 'Assets/Clean.cs', expectedSnapshot: cleanOpened.snapshot,
    });
    check('a clean editor snapshot uses the fast disk index without losing its declaration',
      cleanIndexed.matches.length === 1 && cleanIndexed.limited === false,
      JSON.stringify(cleanIndexed));
    fs.writeFileSync(cleanScript, '\n\nclass Clean { void CleanMethod() {} }\n');
    const changedTime = new Date(Date.now() + 3000);
    fs.utimesSync(cleanScript, changedTime, changedTime);
    const staleClean = await svc.findWorkingSymbol(tmp, 'CleanMethod', ['Assets/Clean.cs'], {
      currentFile: 'Assets/Clean.cs', expectedSnapshot: cleanOpened.snapshot,
    });
    check('external edits never apply new disk coordinates to an older clean textarea snapshot',
      staleClean.matches.length === 0 && staleClean.limited === true,
      JSON.stringify(staleClean));

    const edgeCases = path.join(assets, 'EdgeCases.cs');
    fs.writeFileSync(edgeCases, [
      'class EdgeCases : IFoo',
      '{',
      '    void IFoo.Run() {}',
      '    (bool ok, int count) Pair() => (true, 1);',
      '    void Build() { new EdgeCases(); }',
      '    class Nested { Nested() {} }',
      '}',
      '',
    ].join('\n'));
    const explicitMethod = await svc.findWorkingSymbol(tmp, 'Run', ['Assets/EdgeCases.cs']);
    const tupleMethod = await svc.findWorkingSymbol(tmp, 'Pair', ['Assets/EdgeCases.cs']);
    const falseConstructor = await svc.findWorkingSymbol(tmp, 'EdgeCases', ['Assets/EdgeCases.cs']);
    const nestedConstructor = await svc.findWorkingSymbol(tmp, 'Nested', ['Assets/EdgeCases.cs']);
    check('explicit-interface and tuple-return methods stay navigable',
      explicitMethod.matches.length === 1 && tupleMethod.matches.length === 1,
      JSON.stringify({ explicitMethod, tupleMethod }));
    check('constructor indexing supports nested types without mistaking new expressions for declarations',
      falseConstructor.matches.length === 0 && nestedConstructor.matches.length === 1,
      JSON.stringify({ falseConstructor, nestedConstructor }));

    const burstFiles = [];
    for (let i = 0; i < 12; i++) {
      const relative = `Assets/Burst${i}.cs`;
      burstFiles.push(relative);
      fs.writeFileSync(path.join(tmp, relative), `class Burst${i} { void Only${i}() {} }\n`);
    }
    const realOpen = fs.promises.open;
    let burstReads = 0;
    fs.promises.open = async (...args) => {
      if (/[/\\]Burst\d+\.cs$/i.test(String(args[0]))) burstReads++;
      return realOpen(...args);
    };
    let burstResults;
    try {
      burstResults = await Promise.all(Array.from({ length: 24 }, (_, index) =>
        svc.findWorkingSymbol(tmp, `MissingBurst${index}`, burstFiles)));
    } finally {
      fs.promises.open = realOpen;
    }
    check('a rapid Ctrl-click burst runs only the latest pending repository scan',
      burstResults.filter((result) => result.cancelled).length === 23 &&
      burstResults[23].cancelled !== true && burstResults[23].scanned === burstFiles.length,
      JSON.stringify(burstResults.map((result) => ({ cancelled: result.cancelled, scanned: result.scanned }))));
    check('superseded method searches are cancelled before they read their first disk batch',
      burstReads === burstFiles.length, `file opens=${burstReads}`);

    const cancelRelative = 'Assets/CancelRunning.cs';
    const cancelPath = path.join(tmp, cancelRelative);
    fs.writeFileSync(cancelPath, 'class CancelRunning { void ResumeAfterCancel() {} }\n');
    let markCancelReadStarted;
    const cancelReadStarted = new Promise((resolve) => { markCancelReadStarted = resolve; });
    fs.promises.open = async (...args) => {
      const handle = await realOpen(...args);
      if (path.resolve(String(args[0])) !== path.resolve(cancelPath)) return handle;
      markCancelReadStarted();
      // Cancel while an open is completing; the resulting handle must still be closed.
      await new Promise((resolve) => setImmediate(resolve));
      return handle;
    };
    let cancelledRunning;
    let cancelAnswer;
    try {
      const running = svc.findWorkingSymbol(tmp, 'ResumeAfterCancel', [cancelRelative]);
      await cancelReadStarted;
      cancelAnswer = svc.cancelWorkingSymbolSearch(tmp);
      cancelledRunning = await running;
    } finally {
      fs.promises.open = realOpen;
    }
    const resumedAfterCancel = await svc.findWorkingSymbol(tmp, 'ResumeAfterCancel', [cancelRelative]);
    check('explicit navigation cancellation aborts an active file read and releases its slot',
      cancelAnswer.cancelled === true && cancelledRunning.cancelled === true,
      JSON.stringify({ cancelAnswer, cancelledRunning }));
    check('a cancelled scan leaves the repository scheduler reusable',
      resumedAfterCancel.matches.length === 1, JSON.stringify(resumedAfterCancel));

    const scanFiles = [];
    for (let i = 0; i < 100; i++) {
      const relative = `Assets/CacheScan${i}.cs`;
      scanFiles.push(relative);
      fs.writeFileSync(path.join(tmp, relative), `class CacheScan${i} { void ScanMethod${i}() {} }\n`);
    }
    let scanReads = 0;
    let rootResolves = 0;
    const realRealpath = fs.promises.realpath;
    fs.promises.open = async (...args) => {
      if (/[/\\]CacheScan\d+\.cs$/i.test(String(args[0]))) scanReads++;
      return realOpen(...args);
    };
    fs.promises.realpath = async (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(tmp)) rootResolves++;
      return realRealpath(...args);
    };
    try {
      await svc.findWorkingSymbol(tmp, 'NeverInCacheScan', scanFiles);
      scanReads = 0;
      rootResolves = 0;
      await svc.findWorkingSymbol(tmp, 'NeverInCacheScan', scanFiles);
    } finally {
      fs.promises.open = realOpen;
      fs.promises.realpath = realRealpath;
    }
    check('a scan just beyond cache capacity keeps its hot entries instead of thrashing all files',
      scanReads <= 4, `warm file opens=${scanReads}`);
    check('one symbol search resolves the repository root once, not once per candidate file',
      rootResolves === 1, `root realpath calls=${rootResolves}`);

    // Deterministically place an external save immediately after our atomic rename. The
    // service must never adopt that foreign hash while the renderer still contains ours.
    const raceFile = path.join(assets, 'Race.cs');
    fs.writeFileSync(raceFile, 'original\n');
    const raceOpened = await svc.readWorkingFile(tmp, 'Assets/Race.cs');
    const realRename = fs.promises.rename;
    fs.promises.rename = async (from, to) => {
      await realRename(from, to);
      if (path.resolve(to) === path.resolve(raceFile)) fs.writeFileSync(raceFile, 'external\n');
    };
    let postRace;
    try {
      postRace = await svc.writeWorkingFile(tmp, 'Assets/Race.cs', {
        text: 'ours\n', expectedSnapshot: raceOpened.snapshot,
      });
    } finally {
      fs.promises.rename = realRename;
    }
    check('an immediate post-rename external save stays a structured stale conflict',
      postRace.ok === false && postRace.code === 'STALE_FILE' &&
      postRace.postSaveConflict === true && postRace.written === true,
      JSON.stringify(postRace));
    check('post-rename conflict preserves external bytes and never returns a success token',
      fs.readFileSync(raceFile, 'utf8') === 'external\n' && !postRace.snapshot,
      JSON.stringify(postRace));

    // Force the Windows transient-rename path. A claim arriving during its wait must be
    // checked again before retrying the replacement.
    const retryFile = path.join(assets, 'Retry.cs');
    fs.writeFileSync(retryFile, 'original\n');
    const retryOpened = await svc.readWorkingFile(tmp, 'Assets/Retry.cs');
    let renameAttempts = 0;
    let guardCalls = 0;
    fs.promises.rename = async (from, to) => {
      if (path.resolve(to) === path.resolve(retryFile) && renameAttempts++ === 0) {
        const err = new Error('temporarily busy');
        err.code = 'EPERM';
        throw err;
      }
      return realRename(from, to);
    };
    let retryBlocked;
    try {
      retryBlocked = await svc.writeWorkingFile(tmp, 'Assets/Retry.cs', {
        text: 'ours\n', expectedSnapshot: retryOpened.snapshot,
        editGuard: async () => ({ conflict: ++guardCalls > 1, owner: 'Late teammate' }),
      });
    } finally {
      fs.promises.rename = realRename;
    }
    check('Windows rename retry re-checks a newly arrived coordination lock',
      retryBlocked.ok === false && retryBlocked.code === 'LOCKED' && guardCalls >= 2,
      JSON.stringify({ retryBlocked, guardCalls, renameAttempts }));
    check('late retry lock leaves original bytes and no temp artifact',
      fs.readFileSync(retryFile, 'utf8') === 'original\n' &&
      fs.readdirSync(assets).every((name) => !name.includes('.gitconnector-')));

    const beforeExternal = await svc.readWorkingFile(tmp, 'Assets/Player.prefab');
    fs.writeFileSync(prefab, Buffer.concat([bom, Buffer.from('name: Unity\r\nhp: 99\r\n')]));
    const stale = await svc.writeWorkingFile(tmp, 'Assets/Player.prefab', {
      text: 'name: Player\nhp: 1\n',
      expectedSnapshot: beforeExternal.snapshot,
    });
    check('stale save is a structured conflict',
      stale.ok === false && stale.conflict === true && stale.stale === true && stale.code === 'STALE_FILE',
      JSON.stringify(stale));
    check('stale save never overwrites newer external bytes',
      fs.readFileSync(prefab).subarray(3).toString('utf8') === 'name: Unity\r\nhp: 99\r\n');

    fs.writeFileSync(path.join(assets, 'binary.asset'), Buffer.from([1, 2, 0, 4]));
    const binary = await svc.readWorkingFile(tmp, 'Assets/binary.asset');
    check('NUL-containing binary files are refused',
      binary.editable === false && binary.code === 'BINARY_FILE', JSON.stringify(binary));

    fs.writeFileSync(path.join(assets, 'invalid.meta'), Buffer.from([0xc3, 0x28]));
    const invalid = await svc.readWorkingFile(tmp, 'Assets/invalid.meta');
    check('invalid UTF-8 is refused instead of being corrupted',
      invalid.editable === false && invalid.code === 'UNSUPPORTED_ENCODING', JSON.stringify(invalid));

    fs.writeFileSync(path.join(assets, 'mixed.cs'), 'one\r\ntwo\n');
    const mixed = await svc.readWorkingFile(tmp, 'Assets/mixed.cs');
    check('mixed line endings are refused instead of silently normalized',
      mixed.editable === false && mixed.code === 'MIXED_NEWLINES', JSON.stringify(mixed));

    fs.writeFileSync(path.join(assets, 'huge.txt'), Buffer.alloc(svc.WORKING_FILE_MAX_BYTES + 1, 0x61));
    const huge = await svc.readWorkingFile(tmp, 'Assets/huge.txt');
    check('oversized files stay out of the IPC editor',
      huge.editable === false && huge.code === 'FILE_TOO_LARGE', JSON.stringify(huge));

    fs.writeFileSync(path.join(assets, 'too-many-lines.txt'),
      'x\n'.repeat(svc.WORKING_FILE_MAX_LINES));
    const many = await svc.readWorkingFile(tmp, 'Assets/too-many-lines.txt');
    check('line cap protects renderer responsiveness',
      many.editable === false && many.code === 'TOO_MANY_LINES', JSON.stringify(many));

    const outside = path.join(path.dirname(tmp), `${path.basename(tmp)}-outside.txt`);
    fs.writeFileSync(outside, 'do not touch\n');
    try {
      const traversal = await svc.readWorkingFile(tmp, '../' + path.basename(outside));
      check('parent traversal is rejected',
        traversal.editable === false && traversal.code === 'INVALID_PATH', JSON.stringify(traversal));
      const normalizedTraversal = await svc.readWorkingFile(tmp, 'Assets/../Assets/Player.prefab');
      check('even traversal that resolves back inside stays unambiguous',
        normalizedTraversal.editable === false && normalizedTraversal.code === 'INVALID_PATH',
        JSON.stringify(normalizedTraversal));
      const absolute = await svc.readWorkingFile(tmp, outside);
      check('absolute file paths are rejected',
        absolute.editable === false && absolute.code === 'INVALID_PATH', JSON.stringify(absolute));
    } finally {
      fs.unlinkSync(outside);
    }

    const directory = await svc.readWorkingFile(tmp, 'Assets');
    check('directories cannot be edited',
      directory.editable === false && directory.code === 'NOT_FILE', JSON.stringify(directory));

    fs.mkdirSync(path.join(tmp, '.git'));
    fs.writeFileSync(path.join(tmp, '.git', 'config'), '[core]\n');
    const internal = await svc.readWorkingFile(tmp, '.git/config');
    check('Git administrative files cannot be edited',
      internal.editable === false && internal.code === 'REPOSITORY_INTERNAL', JSON.stringify(internal));
    for (const rel of ['.git./config', '.git /config', 'git~1/config', 'Assets/.GIT/config', 'Assets/Player.prefab:secret']) {
      const result = await svc.readWorkingFile(tmp, rel);
      check(`editor rejects alternate administrative/stream paths (${rel})`, result.ok === false);
    }

    const growthPath = path.join(assets, 'Growing.txt');
    fs.writeFileSync(growthPath, 'small');
    let growthReads = 0;
    let growthCloses = 0;
    fs.promises.open = async (...args) => {
      if (path.resolve(String(args[0])) === growthPath) fs.writeFileSync(growthPath, Buffer.alloc(svc.WORKING_FILE_MAX_BYTES + 1, 0x61));
      const handle = await realOpen(...args);
      const originalRead = handle.read.bind(handle);
      const originalClose = handle.close.bind(handle);
      handle.read = (...values) => { growthReads++; return originalRead(...values); };
      handle.close = (...values) => { growthCloses++; return originalClose(...values); };
      return handle;
    };
    let grew;
    try { grew = await svc.readWorkingFile(tmp, 'Assets/Growing.txt'); }
    finally { fs.promises.open = realOpen; }
    check('a file grown after validation is refused before allocating or reading its bytes', grew.ok === false && growthReads === 0);
    check('the refused editor read always closes its file descriptor', growthCloses === 1);

    // The generic preload bridge must not turn the scoped editor into an arbitrary writer:
    // IPC accepts only a repository already present in RepoManager.
    const handlers = new Map();
    const fakeIpcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
    require('../src/main/ipc').registerIpc(fakeIpcMain, {
      repoManager: { repos: [{ path: tmp, name: 'fixture' }] },
      isTrustedSender: () => true,
    });
    const unknownRead = await handlers.get('git:readWorkingFile')({}, {
      repo: path.dirname(tmp), file: path.basename(tmp) + '/Assets/Player.prefab',
    });
    check('editor IPC refuses repositories not saved in the app',
      unknownRead.ok === false && /not saved/.test(unknownRead.error), JSON.stringify(unknownRead));
    const unknownFind = await handlers.get('git:findWorkingSymbol')({}, {
      repo: path.dirname(tmp), symbol: 'DeathRoutine', files: ['Assets/Player.cs'],
    });
    check('symbol navigation IPC refuses repositories not saved in the app',
      unknownFind.ok === false && /not saved/.test(unknownFind.error), JSON.stringify(unknownFind));
    const knownCancel = await handlers.get('git:cancelWorkingSymbol')({}, { repo: tmp });
    check('symbol navigation IPC exposes scoped cancellation for the active repository',
      knownCancel.ok === true && knownCancel.data.ok === true, JSON.stringify(knownCancel));

    // Creating symlinks needs Developer Mode/admin rights on some Windows machines. Test the
    // safety rule wherever the OS permits creating one, without making that privilege a CI
    // requirement.
    const link = path.join(assets, 'linked.meta');
    try {
      fs.symlinkSync(prefab, link, 'file');
      const symlink = await svc.readWorkingFile(tmp, 'Assets/linked.meta');
      check('selected symbolic links are refused',
        symlink.editable === false && symlink.code === 'SYMLINK', JSON.stringify(symlink));
    } catch (err) {
      if (!['EPERM', 'EACCES', 'UNKNOWN'].includes(err && err.code)) throw err;
      console.log('  - symlink check skipped (OS privilege unavailable)');
    }

    console.log(`\nALL PASS: ${passed} passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
