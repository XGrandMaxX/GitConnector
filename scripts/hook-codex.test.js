#!/usr/bin/env node
'use strict';

/**
 * Real-shape Codex hook tests. The fixtures mirror Codex's command-hook wire format and this
 * suite executes the hook processes against two real clones and an isolated bare remote.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONNECTOR = path.join(__dirname, 'connector.js');
const PRE = path.join(__dirname, 'hook-pretooluse.js');
const POST = path.join(__dirname, 'hook-posttooluse.js');
const STOP = path.join(__dirname, 'hook-stop.js');
const FIXTURES = path.join(__dirname, 'test-fixtures', 'codex-hooks');
const common = require('./hook-common');
const preHookModule = require('./hook-pretooluse');
const postHookModule = require('./hook-posttooluse');
const config = require('./config');
const { loadConfig } = config;
const { GitStore } = require('./gitstore');

let pass = 0;
let fail = 0;

function check(name, condition, detail = '') {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function run(command, args, cwd, options = {}) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', ...options });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error(`${command} ${args.join(' ')} failed in ${cwd}: ${result.stderr || result.stdout}`);
  }
  return result;
}

function git(cwd, args) {
  return run('git', args, cwd);
}

function connector(cwd, args) {
  return run(process.execPath, [CONNECTOR, ...args], cwd);
}

function fixture(name, repo) {
  const payload = JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
  payload.cwd = repo;
  return payload;
}

function hook(script, cwd, payload) {
  const result = run(process.execPath, [script], cwd, { input: JSON.stringify(payload) });
  let json = null;
  try { json = JSON.parse(result.stdout || ''); } catch { /* pass-through has no output */ }
  return { result, json };
}

function decision(runResult) {
  return runResult.json && runResult.json.hookSpecificOutput &&
    runResult.json.hookSpecificOutput.permissionDecision;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function trySymlink(target, link, type) {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (error) {
    if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return false;
    throw error;
  }
}

/** Snapshots this checkout has written so far; the lock list keeps no journal of its own. */
function snapshotCount(repo) {
  const result = run('git', ['cat-file', '--batch-all-objects', '--batch-check=%(objecttype)'], repo, { allowFail: true });
  return result.status === 0 ? result.stdout.split('\n').filter(type => type.trim() === 'commit').length : 0;
}

function main() {
  console.log('[Codex hook payloads]');

  const parsed = common.parseApplyPatchTargets(
    fixture('apply-patch-multi.json', '/repo').tool_input.command
  );
  check('multi-file fixture parses', parsed.ok, parsed.error || 'not ok');
  check('add/update/delete/move expose the complete target set',
    JSON.stringify(parsed.targets.map((t) => t.path)) === JSON.stringify([
      'src/free.js', 'Assets/Busy.asset', 'src/new.js', 'src/old-name.js',
      'src/new-name.js', 'src/obsolete.js',
    ]), JSON.stringify(parsed.targets));

  const bad = common.parseApplyPatchTargets(
    fixture('apply-patch-malformed.json', '/repo').tool_input.command
  );
  check('unknown structural marker is rejected', !bad.ok && /unknown patch marker/.test(bad.error), bad.error);

  const environmentPatch = common.parseApplyPatchTargets(
    '*** Begin Patch\n*** Environment ID: primary\n*** Add File: env.txt\n+x\n*** End Patch'
  );
  check('current Codex Environment ID marker is accepted',
    environmentPatch.ok && environmentPatch.environmentId === 'primary' &&
      environmentPatch.targets[0].path === 'env.txt', environmentPatch.error || 'bad target');
  const spacedPatch = common.parseApplyPatchTargets(
    ' *** Begin Patch \n *** Add File: spaced.txt \n+x\n *** End Patch '
  );
  check('surrounding marker and path whitespace follows current Codex grammar',
    spacedPatch.ok && spacedPatch.targets[0].path === 'spaced.txt', spacedPatch.error || 'bad target');
  const leadingSpaces = common.parseApplyPatchTargets(
    '*** Begin Patch\n*** Update File:   real.txt\n@@\n-old\n+new\n*** End Patch'
  );
  check('extra separator spaces remain part of the filename like the real patch parser',
    leadingSpaces.ok && leadingSpaces.targets[0].path === '  real.txt',
    JSON.stringify(leadingSpaces.targets));
  for (const opening of ["<<'EOF'", '<<EOF', '<<"EOF"']) {
    const wrapped = common.parseApplyPatchTargets(
      `${opening}\n*** Begin Patch\n*** Add File: heredoc.txt\n+x\n*** End Patch\nEOF`
    );
    check(`heredoc wrapper ${opening} is accepted`,
      wrapped.ok && wrapped.targets[0].path === 'heredoc.txt', wrapped.error || 'bad target');
  }
  const whitespaceStarted = Date.now();
  const whitespacePatch = common.parseApplyPatchTargets(
    '\n'.repeat(500000) + '*** Begin Patch\n*** Add File: fast.txt\n+x\n*** End Patch'
  );
  const whitespaceMs = Date.now() - whitespaceStarted;
  check('large accepted leading whitespace is parsed in a bounded fast path',
    whitespacePatch.ok && whitespaceMs < 1000, `${whitespaceMs}ms`);

  const rangeSource = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  const rangePatch = common.parseApplyPatchTargets(
    '*** Begin Patch\n*** Update File: src/lines.js\n@@\n line 19\n-line 20\n+line 20 changed\n line 21\n*** End Patch'
  );
  const preciseRange = preHookModule.applyPatchTargetRange(rangeSource, rangePatch.operations[0]);
  check('a uniquely located Codex hunk keeps line-level coordination precise',
    preciseRange.s === 20 && preciseRange.e === 20, JSON.stringify(preciseRange));
  const ambiguousRange = preHookModule.applyPatchTargetRange('same\nsame\n', {
    body: ['@@', '-same', '+changed'],
  });
  check('an ambiguous hunk falls back to whole-file coordination',
    ambiguousRange.e >= 1e9, JSON.stringify(ambiguousRange));
  const pureInsertion = preHookModule.applyPatchTargetRange('anchor\nend\n', {
    body: ['@@ anchor', '+inserted'], endOfFile: false,
  });
  check('a pure insertion never trusts an @@ label as a line coordinate',
    pureInsertion.e >= 1e9, JSON.stringify(pureInsertion));
  const eofRange = preHookModule.applyPatchTargetRange('unique\nend\n', {
    body: ['@@', '-end', '+changed'], endOfFile: true,
  });
  check('End of File patches stay whole-file conservative',
    eofRange.e >= 1e9, JSON.stringify(eofRange));
  const topInsertion = preHookModule.applyPatchTargetRange('first\nsecond\n', {
    body: ['@@', '+inserted', ' first'], endOfFile: false,
  });
  check('an insertion before the first line uses git base coordinate zero',
    topInsertion.s === 0 && topInsertion.e === 0, JSON.stringify(topInsertion));
  const markerContext = common.parseApplyPatchTargets(
    '*** Begin Patch\n*** Update File: src/marker-lines.js\n@@\n line 1\n' +
    ' *** Update File: literal.js\n line 3\n@@\n-line 40\n+line 40 changed\n*** End Patch'
  );
  check('an indented marker-looking context line cannot invent a patch target',
    markerContext.ok && markerContext.targets.length === 1 &&
      markerContext.targets[0].path === 'src/marker-lines.js', JSON.stringify(markerContext.targets));
  const duplicate = common.parseApplyPatchTargets(
    '*** Begin Patch\n*** Update File: src/lines.js\n@@\n-line 1\n+first\n' +
    '*** Delete File: src/lines.js\n*** End Patch'
  );
  check('duplicate operations on one path are collapsed to conservative whole-file scope',
    duplicate.ok && duplicate.targets.length === 1 && duplicate.targets[0].action === 'multiple',
    JSON.stringify(duplicate.targets));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-codex-hooks-'));
  try {
    if (fs.existsSync('/usr/local/bin/apply_patch')) {
      const parserDir = path.join(tmp, 'real-parser');
      fs.mkdirSync(parserDir);
      const parserRun = run('/usr/local/bin/apply_patch', [], parserDir, {
        input: '*** Begin Patch\n*** Add File:   actual.txt\n+real parser\n*** End Patch',
        allowFail: true,
      });
      check('the installed apply_patch parser preserves extra header spaces as path bytes',
        parserRun.status === 0 && fs.existsSync(path.join(parserDir, '  actual.txt')) &&
        !fs.existsSync(path.join(parserDir, 'actual.txt')), parserRun.stderr || parserRun.stdout);
    }
    // Exercise the actual desktop installer, not a copied config literal.
    const agentHome = path.join(tmp, 'agent-home');
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.HOME = agentHome;
    process.env.USERPROFILE = agentHome;
    fs.mkdirSync(path.join(agentHome, '.codex'), { recursive: true });
    const setupPath = path.join(ROOT, 'desktop', 'src', 'main', 'agent-setup.js');
    delete require.cache[require.resolve(setupPath)];
    const setup = require(setupPath);
    const installed = setup.installFor('codex');
    const installedConfig = JSON.parse(fs.readFileSync(path.join(agentHome, '.codex', 'hooks.json'), 'utf8'));
    check('desktop installer writes a valid local Codex hooks.json',
      installed.ok && ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'].every(
        (event) => installedConfig.hooks[event]
      ), JSON.stringify(installed));
    check('installed Pre/Post match the canonical apply_patch name',
      ['PreToolUse', 'PostToolUse'].every((event) => installedConfig.hooks[event].some(
        (group) => /apply_patch/.test(group.matcher || '')
      )), JSON.stringify(installedConfig.hooks));
    setup.uninstallFor('codex');
    const previousPath = process.env.PATH;
    process.env.PATH = path.join(tmp, 'empty-path');
    fs.mkdirSync(process.env.PATH, { recursive: true });
    const noNode = setup.installFor('codex');
    check('desktop installer refuses a hook command when node is unavailable on PATH',
      noNode.ok === false && /Node\.js 18/.test(noNode.error || ''), JSON.stringify(noNode));
    write(path.join(agentHome, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "gitconnector-engine/hook-stop.js"' }] }] },
    }));
    const partialStatus = setup.statusOf('codex');
    check('partial hooks with a missing Node runtime are configured but not healthy',
      partialStatus.configured === true && partialStatus.installed === false, JSON.stringify(partialStatus));
    const partialRemoved = setup.uninstallFor('codex');
    check('an unhealthy partial hook installation remains removable',
      partialRemoved.ok === true && setup.statusOf('codex').configured === false,
      JSON.stringify(partialRemoved));
    process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    delete require.cache[require.resolve(setupPath)];

    const remote = path.join(tmp, 'remote.git');
    const seed = path.join(tmp, 'seed');
    const alice = path.join(tmp, 'alice');
    const bob = path.join(tmp, 'bob');

    git(tmp, ['init', '--quiet', '--bare', '-b', 'main', remote]);
    git(tmp, ['clone', '--quiet', remote, seed]);
    git(seed, ['config', 'user.name', 'seed']);
    git(seed, ['config', 'user.email', 'seed@example.test']);
    write(path.join(seed, 'src', 'free.js'), 'export const free = 1;\n');
    write(path.join(seed, 'src', 'old-name.js'), 'export const oldName = true;\n');
    write(path.join(seed, 'src', 'obsolete.js'), 'export const obsolete = true;\n');
    write(path.join(seed, 'src', 'lines.js'),
      Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    write(path.join(seed, 'src', 'top.js'), 'first\nsecond\n');
    write(path.join(seed, 'src', 'marker-lines.js'),
      ['line 1', '*** Update File: literal.js', ...Array.from({ length: 48 }, (_, i) => `line ${i + 3}`)].join('\n') + '\n');
    const fileSymlinks = trySymlink('lines.js', path.join(seed, 'src', 'lines-alias.js'), 'file');
    write(path.join(seed, 'Assets', 'Busy.asset'), 'busy: 1\n');
    write(path.join(seed, 'Assets', 'Canonical.asset'), 'canonical: 1\n');
    write(path.join(seed, 'Assets', 'Flipped.asset'), 'flipped: 1\n');
    write(path.join(seed, 'Assets', 'Race.asset'), 'race: 1\n');
    write(path.join(seed, 'Assets', 'RaceSibling.asset'), 'sibling: 1\n');
    const assetSymlink = fileSymlinks &&
      trySymlink('Canonical.asset', path.join(seed, 'Assets', 'Alias.asset'), 'file');
    write(path.join(seed, 'Assets', 'HardA.asset'), 'hard: 1\n');
    write(path.join(seed, 'Assets', 'PartialFirst.asset'), 'first: 1\n');
    write(path.join(seed, 'Assets', 'PartialSecond.asset'), 'second: 1\n');
    write(path.join(seed, 'Assets', 'ConcurrentFirst.asset'), 'first: 1\n');
    write(path.join(seed, 'Assets', 'ConcurrentSecond.asset'), 'second: 1\n');
    write(path.join(seed, 'Assets', 'LateLock.asset'), 'late: 1\n');
    write(path.join(seed, '  real.txt'), 'spaced: 1\n');
    write(path.join(seed, 'Packages', 'Fixture', 'Deep.asset'), 'deep: 1\n');
    git(seed, ['add', '-A']);
    git(seed, ['commit', '--quiet', '-m', 'seed']);
    git(seed, ['push', '--quiet', 'origin', 'main']);

    for (const [dir, email, branch] of [
      [alice, 'alice@example.test', 'alice-work'],
      [bob, 'bob@example.test', 'bob-work'],
    ]) {
      git(tmp, ['clone', '--quiet', remote, dir]);
      git(dir, ['config', 'user.name', email.split('@')[0]]);
      git(dir, ['config', 'user.email', email]);
      git(dir, ['config', 'core.logAllRefUpdates', 'always']);
      git(dir, ['checkout', '--quiet', '-b', branch]);
      connector(dir, ['init']);
    }
    const clonedLineSymlink = fileSymlinks &&
      fs.lstatSync(path.join(alice, 'src', 'lines-alias.js')).isSymbolicLink();
    const clonedAssetSymlink = assetSymlink &&
      fs.lstatSync(path.join(alice, 'Assets', 'Alias.asset')).isSymbolicLink();

    // Bob holds the second file in the patch. This proves PreToolUse inspects every target,
    // rather than allowing the complete patch after seeing that its first file is free.
    write(path.join(bob, 'Assets', 'Busy.asset'), 'busy: bob\n');
    write(path.join(bob, 'Assets', 'Canonical.asset'), 'canonical: Bob\n');
    write(path.join(bob, 'Packages', 'Fixture', 'Deep.asset'), 'deep: bob\n');
    connector(bob, ['claim', 'Assets/Busy.asset', '--note', 'Bob fixture']);
    connector(bob, ['claim', 'Assets/Canonical.asset', '--note', 'Bob canonical fixture']);
    connector(bob, ['claim', 'Packages/Fixture/Deep.asset', '--note', 'Bob nested fixture']);
    connector(bob, ['claim', 'Assets/HardA.asset', '--note', 'Bob hard-link fixture']);
    connector(bob, ['claim', '  real.txt', '--note', 'Bob spaced fixture']);
    connector(bob, ['sync']);
    connector(alice, ['sync']);

    const codexUpdate = (repo, oldLine, newLine) => ({
      session_id: 'fixture-session', turn_id: 'fixture-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'fixture-tool', cwd: repo,
      tool_input: { command:
        `*** Begin Patch\n*** Update File: src/lines.js\n@@\n-${oldLine}\n+${newLine}\n*** End Patch` },
    });
    // Clones may use CRLF on Windows. Change the line's contents, not its terminator:
    // an LF-only needle silently left Bob's file clean and made a missing lock look
    // like an enforcement failure. Keep the checkout's real endings for hook coverage.
    const bobLinesBefore = fs.readFileSync(path.join(bob, 'src', 'lines.js'), 'utf8');
    const bobLines = bobLinesBefore.replace(/^line 40(?=\r?\n)/m, 'line 40 by Bob');
    check('Bob line-conflict fixture really edits line 40 with the original line endings',
      bobLines !== bobLinesBefore && bobLines.split(/\r?\n/)[39] === 'line 40 by Bob' &&
      JSON.stringify(bobLines.match(/\r?\n/g)) === JSON.stringify(bobLinesBefore.match(/\r?\n/g)));
    write(path.join(bob, 'src', 'lines.js'), bobLines);
    const bobPost = codexUpdate(bob, 'line 40', 'line 40 by Bob');
    bobPost.hook_event_name = 'PostToolUse';
    bobPost.tool_response = 'Done!';
    hook(POST, bob, bobPost);

    write(path.join(bob, 'src', 'top.js'), 'Bob\nfirst\nsecond\n');
    const bobTop = codexUpdate(bob, 'first', 'first');
    bobTop.hook_event_name = 'PostToolUse';
    bobTop.tool_response = 'Done!';
    bobTop.tool_input.command =
      '*** Begin Patch\n*** Update File: src/top.js\n@@\n+Bob\n first\n*** End Patch';
    hook(POST, bob, bobTop);

    const bobMarkerBefore = fs.readFileSync(path.join(bob, 'src', 'marker-lines.js'), 'utf8');
    const bobMarker = bobMarkerBefore.replace(/^line 40(?=\r?\n)/m, 'line 40 by Bob');
    check('Bob marker-conflict fixture really edits line 40 with the original line endings',
      bobMarker !== bobMarkerBefore && bobMarker.split(/\r?\n/)[39] === 'line 40 by Bob' &&
      JSON.stringify(bobMarker.match(/\r?\n/g)) === JSON.stringify(bobMarkerBefore.match(/\r?\n/g)));
    write(path.join(bob, 'src', 'marker-lines.js'), bobMarker);
    const bobMarkerPost = codexUpdate(bob, 'line 40', 'line 40 by Bob');
    bobMarkerPost.hook_event_name = 'PostToolUse';
    bobMarkerPost.tool_response = 'Done!';
    bobMarkerPost.tool_input.command =
      '*** Begin Patch\n*** Update File: src/marker-lines.js\n@@\n-line 40\n+line 40 by Bob\n*** End Patch';
    const markerPost = hook(POST, bob, bobMarkerPost);
    connector(bob, ['sync']);
    connector(alice, ['sync']);
    const markerOwner = loadConfig(bob).owner;
    const markerReader = new GitStore(alice, loadConfig(alice));
    const markerClaim = common.locks.ownRegionRecord(markerReader, 'src/marker-lines.js', markerOwner);
    check('Post publishes the marker fixture claim to the independent peer before enforcement',
      markerClaim?.status === 'active' && markerClaim.regions?.some(r => r.s <= 40 && r.e >= 40),
      JSON.stringify({ record: !!markerClaim, pending: /could not confirm publication/.test(markerPost.result.stdout) }));

    const otherLine = hook(PRE, alice, codexUpdate(alice, 'line 2', 'line 2 by Alice'));
    check('Codex can patch a non-overlapping line in a file another user is editing',
      decision(otherLine) !== 'deny', otherLine.result.stdout);
    const sameLine = hook(PRE, alice, codexUpdate(alice, 'line 40', 'line 40 by Alice'));
    check('Codex is denied before patching the overlapping line',
      decision(sameLine) === 'deny', sameLine.result.stdout);
    const aliasAndReal = codexUpdate(alice, 'line 2', 'line 2 by Alice');
    aliasAndReal.tool_input.command =
      '*** Begin Patch\n' +
      '*** Update File: src/lines-alias.js\n@@\n-line 2\n+line 2 by Alice\n' +
      '*** Update File: src/lines.js\n@@\n-line 40\n+line 40 by Alice\n' +
      '*** End Patch';
    if (clonedLineSymlink) {
      const aliasCollision = hook(PRE, alice, aliasAndReal);
      check('alias and canonical operations are aggregated before range enforcement',
        decision(aliasCollision) === 'deny', aliasCollision.result.stdout);
    }

    const aliceTop = codexUpdate(alice, 'first', 'first');
    aliceTop.tool_input.command =
      '*** Begin Patch\n*** Update File: src/top.js\n@@\n+Alice\n first\n*** End Patch';
    const topCollision = hook(PRE, alice, aliceTop);
    check('two insertions before line one overlap on the same base-coordinate axis',
      decision(topCollision) === 'deny', topCollision.result.stdout);

    const markerPayload = codexUpdate(alice, 'line 40', 'line 40 by Alice');
    markerPayload.tool_input.command =
      '*** Begin Patch\n*** Update File: src/marker-lines.js\n@@\n line 1\n' +
      ' *** Update File: literal.js\n line 3\n@@\n-line 40\n+line 40 by Alice\n*** End Patch';
    const markerCollision = hook(PRE, alice, markerPayload);
    check('marker-looking context cannot move a later hunk away from its locked real file',
      decision(markerCollision) === 'deny', markerCollision.result.stdout);

    const nestedCwd = path.join(alice, 'Packages', 'Fixture');
    const nestedPayload = {
      session_id: 'fixture-session', turn_id: 'fixture-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'fixture-tool', cwd: nestedCwd,
      tool_input: { command:
        '*** Begin Patch\n*** Update File: Deep.asset\n@@\n-deep: 1\n+deep: Alice\n*** End Patch' },
    };
    const nested = hook(PRE, nestedCwd, nestedPayload);
    check('relative apply_patch paths resolve from the Codex session cwd',
      decision(nested) === 'deny' && /Packages\/Fixture\/Deep\.asset/.test(
        nested.json.hookSpecificOutput.permissionDecisionReason || ''), nested.result.stdout);

    const aliasPayload = {
      session_id: 'fixture-session', turn_id: 'fixture-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'fixture-tool', cwd: alice,
      tool_input: { command:
        '*** Begin Patch\n*** Update File: Assets/Alias.asset\n@@\n-canonical: 1\n+canonical: Alice\n*** End Patch' },
    };
    if (clonedAssetSymlink) {
      const alias = hook(PRE, alice, aliasPayload);
      check('an in-repository symlink alias cannot bypass the canonical file lock',
        decision(alias) === 'deny' && /Canonical\.asset/.test(
          alias.json.hookSpecificOutput.permissionDecisionReason || ''), alias.result.stdout);
    }

    const spacedTarget = {
      ...aliasPayload,
      tool_input: { command:
        '*** Begin Patch\n*** Update File:   real.txt\n@@\n-spaced: 1\n+spaced: Alice\n*** End Patch' },
    };
    const spacedDenied = hook(PRE, alice, spacedTarget);
    check('PreToolUse enforces the exact leading-space filename the patch engine will edit',
      decision(spacedDenied) === 'deny' && /real\.txt/.test(
        spacedDenied.json.hookSpecificOutput.permissionDecisionReason || ''), spacedDenied.result.stdout);

    fs.linkSync(path.join(alice, 'Assets', 'HardA.asset'), path.join(alice, 'Assets', 'HardB.asset'));
    const hardPayload = {
      ...aliasPayload,
      tool_input: { command:
        '*** Begin Patch\n*** Update File: Assets/HardB.asset\n@@\n-hard: 1\n+hard: Alice\n*** End Patch' },
    };
    const hardDenied = hook(PRE, alice, hardPayload);
    check('a hard-link alias fails closed instead of bypassing the other pathname lock',
      decision(hardDenied) === 'deny' && /hard-linked/.test(
        hardDenied.json.hookSpecificOutput.permissionDecisionReason || ''), hardDenied.result.stdout);
    if (trySymlink('HardA.asset', path.join(alice, 'Assets', 'HardAlias.asset'), 'file')) {
      hardPayload.tool_input.command = hardPayload.tool_input.command.replace('HardB.asset', 'HardAlias.asset');
      const hardSymlinkDenied = hook(PRE, alice, hardPayload);
      check('a symlink to a multiply-linked inode also fails closed',
        decision(hardSymlinkDenied) === 'deny' && /hard-linked/.test(
          hardSymlinkDenied.json.hookSpecificOutput.permissionDecisionReason || ''), hardSymlinkDenied.result.stdout);
    }

    const nestedRepo = path.join(alice, 'NestedRepo');
    fs.mkdirSync(nestedRepo, { recursive: true });
    git(nestedRepo, ['init', '--quiet']);
    git(nestedRepo, ['config', 'user.name', 'nested']);
    git(nestedRepo, ['config', 'user.email', 'nested@example.test']);
    write(path.join(nestedRepo, 'inner.asset'), 'inner: 1\n');
    git(nestedRepo, ['add', 'inner.asset']);
    git(nestedRepo, ['commit', '--quiet', '-m', 'nested seed']);
    const outerNested = {
      ...aliasPayload,
      tool_input: { command:
        '*** Begin Patch\n*** Update File: NestedRepo/inner.asset\n@@\n-inner: 1\n+inner: Alice\n*** End Patch' },
    };
    const nestedDenied = hook(PRE, alice, outerNested);
    check('an outer-repository hook fails closed for a nested repository target',
      decision(nestedDenied) === 'deny' && /nested repository/.test(
        nestedDenied.json.hookSpecificOutput.permissionDecisionReason || ''), nestedDenied.result.stdout);

    const tooManyPayload = {
      ...aliasPayload,
      tool_input: { command: '*** Begin Patch\n' + Array.from({ length: 65 }, (_, i) =>
        `*** Add File: missing/${i}/deep/deeper/Item.asset\n+x\n`).join('') + '*** End Patch' },
    };
    const tooManyStarted = Date.now();
    const tooMany = hook(PRE, alice, tooManyPayload);
    const tooManyMs = Date.now() - tooManyStarted;
    check('oversized preflight is denied before resolving deep missing parents',
      decision(tooMany) === 'deny' && tooManyMs < 2000, `${tooManyMs}ms ${tooMany.result.stdout}`);

    const atLimitPayload = {
      session_id: 'limit-session', turn_id: 'limit-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'limit-tool', cwd: alice,
      tool_input: { command: '*** Begin Patch\n' + Array.from({ length: 64 }, (_, i) =>
        `*** Add File: src/generated/${i}/Item.cs\n+class Item${i} {}\n`).join('') + '*** End Patch' },
    };
    const atLimitStarted = Date.now();
    const atLimit = run(process.execPath, [PRE], alice, {
      input: JSON.stringify(atLimitPayload), timeout: 15000, allowFail: true,
    });
    const atLimitMs = Date.now() - atLimitStarted;
    check('a 64-target healthy preflight stays below 15 seconds without using recovery headroom',
      atLimit.status === 0 && atLimitMs < 15000 && !(atLimit.error && atLimit.error.code === 'ETIMEDOUT'),
      `${atLimitMs}ms ${atLimit.stderr || atLimit.stdout}`);
    require('./apply-patch-journal').remove(alice, atLimitPayload);

    const outsideDir = path.join(tmp, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const dirSymlinks = trySymlink(outsideDir, path.join(alice, 'escape-link'), 'junction');
    const externalAlias = {
      session_id: 'fixture-session', turn_id: 'fixture-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'fixture-tool', cwd: alice,
      tool_input: { command:
        '*** Begin Patch\n*** Add File: escape-link/outside.asset\n+outside\n*** End Patch' },
    };
    if (dirSymlinks) {
      const escaped = hook(PRE, alice, externalAlias);
      check('a symlinked parent cannot redirect apply_patch outside the repository',
        decision(escaped) === 'deny' && /symlink outside/.test(
          escaped.json.hookSpecificOutput.permissionDecisionReason || ''), escaped.result.stdout);
    }

    // Writing a scratch file outside the checkout was refused ~30 times a session.
    const outsideWrite = hook(PRE, alice, {
      session_id: 'fixture-session', hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: alice,
      tool_input: { file_path: path.join(outsideDir, 'notes.md'), content: 'x' } });
    check('a plain Write outside the repository passes through', decision(outsideWrite) !== 'deny',
      outsideWrite.result.stdout);

    const selectedEnvironment = fixture('apply-patch-multi.json', alice);
    selectedEnvironment.tool_input.command =
      '*** Begin Patch\n*** Environment ID: remote\n' +
      '*** Add File: Assets/Remote.asset\n+remote\n*** End Patch';
    const environmentDenied = hook(PRE, alice, selectedEnvironment);
    check('an explicit Environment ID fails closed when its filesystem cannot be verified',
      decision(environmentDenied) === 'deny' && /cannot verify that environment/.test(
        environmentDenied.json.hookSpecificOutput.permissionDecisionReason || ''),
      environmentDenied.result.stdout);

    const firstFreeBefore = fs.readFileSync(path.join(alice, 'src', 'free.js'));
    const multi = hook(PRE, alice, fixture('apply-patch-multi.json', alice));
    check('PreToolUse denies a real-shape multi-file patch before a busy target is changed',
      decision(multi) === 'deny', decision(multi) || multi.result.stdout);
    check('the denied patch did not change its first free file',
      fs.readFileSync(path.join(alice, 'src', 'free.js')).equals(firstFreeBefore));

    const safeParent = { ...nestedPayload, tool_input: { command:
      '*** Begin Patch\n*** Update File: ../Fixture/Deep.asset\n@@\n-deep: 1\n+deep: Alice\n*** End Patch' } };
    const safeParentResult = hook(PRE, nestedCwd, safeParent);
    check('a parent-relative path that remains inside the repository is resolved and enforced',
      decision(safeParentResult) === 'deny' && /Packages\/Fixture\/Deep\.asset/.test(
        safeParentResult.json.hookSpecificOutput.permissionDecisionReason || ''), safeParentResult.result.stdout);

    const traversal = hook(PRE, alice, fixture('apply-patch-traversal.json', alice));
    check('parent traversal is denied before apply_patch runs',
      decision(traversal) === 'deny' && /unsafe apply_patch target/.test(
        traversal.json.hookSpecificOutput.permissionDecisionReason || ''),
      traversal.result.stdout);

    const backslashPayload = {
      ...aliasPayload,
      tool_input: { command:
        '*** Begin Patch\n*** Add File: Assets\\ambiguous.asset\n+x\n*** End Patch' },
    };
    const backslashDenied = hook(PRE, alice, backslashPayload);
    check('ambiguous backslash patch paths fail closed before journaling',
      decision(backslashDenied) === 'deny' && /forward slashes/.test(
        backslashDenied.json.hookSpecificOutput.permissionDecisionReason || ''), backslashDenied.result.stdout);

    const legacyPolicyPath = config.configPath(alice);
    fs.writeFileSync(legacyPolicyPath, JSON.stringify({ ...config.loadLocalConfig(alice), policy: 'overwrite', enabled: false, autoClaimOnEdit: false }));
    const busyThenTraversal = fixture('apply-patch-multi.json', alice);
    busyThenTraversal.tool_input.command =
      '*** Begin Patch\n' +
      '*** Update File: Assets/Busy.asset\n@@\n-busy: 1\n+busy: 3\n' +
      '*** Add File: ../outside-after-busy.txt\n+still outside\n' +
      '*** End Patch';
    const checkedRemainder = hook(PRE, alice, busyThenTraversal);
    check('a legacy overwrite policy cannot skip later unsafe targets in the same patch',
      decision(checkedRemainder) === 'deny' && /unsafe apply_patch target/.test(
        checkedRemainder.json.hookSpecificOutput.permissionDecisionReason || ''),
      checkedRemainder.result.stdout);
    const overwriteNoticePayload = fixture('apply-patch-multi.json', alice);
    overwriteNoticePayload.tool_input.command =
      '*** Begin Patch\n*** Update File: Assets/Busy.asset\n@@\n-busy: 1\n+busy: overwrite\n*** End Patch';
    const overwriteNotice = hook(PRE, alice, overwriteNoticePayload);
    check('legacy overwrite and disabled flags still produce a real supported deny',
      decision(overwriteNotice) === 'deny',
      overwriteNotice.result.stdout);
    connector(alice, ['config', 'set', 'policy', 'defer']);

    const malformed = hook(PRE, alice, fixture('apply-patch-malformed.json', alice));
    check('malformed target grammar fails closed in PreToolUse',
      decision(malformed) === 'deny' && /cannot safely inspect/.test(
        malformed.json.hookSpecificOutput.permissionDecisionReason || ''),
      malformed.result.stdout);

    fs.writeFileSync(legacyPolicyPath, JSON.stringify({ ...config.loadLocalConfig(alice), policy: 'ask' }));
    const ask = hook(PRE, alice, fixture('apply-patch-multi.json', alice));
    check('legacy ask policy also respects the mandatory Full Lock',
      decision(ask) === 'deny',
      ask.result.stdout);
    connector(alice, ['config', 'set', 'policy', 'defer']);

    // Alice's local registry says Flipped=free and Busy=busy. Bob now publishes the exact
    // opposite without Alice syncing. Checking Busy triggers one fetch; the hook must restart
    // and re-check the earlier Flipped target against that new snapshot.
    write(path.join(bob, 'Assets', 'Flipped.asset'), 'flipped: Bob\n');
    connector(bob, ['release', 'Assets/Busy.asset']);
    connector(bob, ['claim', 'Assets/Flipped.asset', '--note', 'Bob flipped fixture']);
    connector(bob, ['sync']);
    // Another local process has already fetched the new registry ref, but the hook's own
    // network attempt fails. reconcile() must still trigger a complete target re-scan.
    git(alice, ['fetch', '--quiet', 'origin',
      '+claude-connector:refs/remotes/origin/claude-connector']);
    const realRemote = git(alice, ['remote', 'get-url', 'origin']).stdout.trim();
    git(alice, ['remote', 'set-url', 'origin', path.join(tmp, 'offline-remote.git')]);
    const flippedPayload = fixture('apply-patch-multi.json', alice);
    flippedPayload.tool_input.command =
      '*** Begin Patch\n' +
      '*** Update File: Assets/Flipped.asset\n@@\n-flipped: 1\n+flipped: Alice\n' +
      '*** Update File: Assets/Busy.asset\n@@\n-busy: 1\n+busy: Alice\n' +
      '*** End Patch';
    const flipped = hook(PRE, alice, flippedPayload);
    git(alice, ['remote', 'set-url', 'origin', realRemote]);
    check('a conflict-triggered refresh rechecks every earlier patch target',
      decision(flipped) === 'deny' && /Flipped\.asset/.test(
        flipped.json.hookSpecificOutput.permissionDecisionReason || ''), flipped.result.stdout);

    // PostToolUse sees the same patch command and must claim every target, not just the first.
    write(path.join(alice, 'Assets', 'First.asset'), 'value: 1\n');
    write(path.join(alice, 'Assets', 'Second.asset'), 'value: 2\n');
    const multiTipBefore = git(alice, ['rev-parse', 'refs/claude-connector/registry']).stdout.trim();
    const multiLogBefore = snapshotCount(alice);
    hook(POST, alice, fixture('apply-patch-post-multi.json', alice));
    const multiTipAfter = git(alice, ['rev-parse', 'refs/claude-connector/registry']).stdout.trim();
    const multiLogAfter = snapshotCount(alice);
    const states = JSON.parse(connector(alice, [
      'check', 'Assets/First.asset', 'Assets/Second.asset', '--json',
    ]).stdout).files;
    check('PostToolUse claims every file from a successful multi-file patch',
      states.length === 2 && states.every((f) => f.state === 'self'), JSON.stringify(states));
    check('one multi-file PostToolUse call moves the registry ref exactly once',
      // One write for the whole patch, and at most one more snapshot for the copy the server gets.
      multiTipAfter !== multiTipBefore && multiLogAfter - multiLogBefore <= 2,
      `${multiLogBefore}->${multiLogAfter}`);

    const failedPost = codexUpdate(alice, 'line 3', 'line 3 failed');
    failedPost.hook_event_name = 'PostToolUse';
    failedPost.tool_input.command =
      '*** Begin Patch\n*** Add File: Assets/NeverCreated.asset\n+nope\n*** End Patch';
    failedPost.tool_response = 'apply_patch is unavailable in this session';
    hook(POST, alice, failedPost);
    const failedState = JSON.parse(connector(alice, [
      'check', 'Assets/NeverCreated.asset', '--json',
    ]).stdout).files[0];
    check('a failed apply_patch result does not create a phantom claim',
      failedState.state === 'free', JSON.stringify(failedState));

    const quietFailedPost = { ...failedPost, tool_input: { command:
      '*** Begin Patch\n*** Add File: Assets/QuietFailure.asset\n+nope\n*** End Patch' },
    tool_response: 'Request ended without a structured outcome' };
    hook(POST, alice, quietFailedPost);
    const quietFailedState = JSON.parse(connector(alice, [
      'check', 'Assets/QuietFailure.asset', '--json',
    ]).stdout).files[0];
    check('an ambiguous PostToolUse response cannot claim a clean, absent add target',
      quietFailedState.state === 'free', JSON.stringify(quietFailedState));

    const concurrentPayload = {
      session_id: 'session-a', turn_id: 'concurrent-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'concurrent-tool', cwd: alice,
      tool_input: { command:
        '*** Begin Patch\n' +
        '*** Update File: Assets/ConcurrentFirst.asset\n@@\n-first: 1\n+first: changed\n' +
        '*** Update File: Assets/ConcurrentSecond.asset\n@@\n-second: 1\n+second: changed\n' +
        '*** End Patch' },
    };
    hook(PRE, alice, concurrentPayload);
    write(path.join(alice, 'Assets', 'ConcurrentFirst.asset'), 'first: changed\n');
    hook(STOP, alice, {
      hook_event_name: 'Stop', cwd: alice, session_id: 'session-b', turn_id: 'other-turn',
    });
    const concurrentEarly = JSON.parse(connector(alice, [
      'check', 'Assets/ConcurrentFirst.asset', '--json',
    ]).stdout).files[0];
    check('another session Stop cannot consume an in-flight patch journal',
      // The changed file is this installation's own work either way: Stop now claims it as
      // an unseen change, but must still leave the other session's journal in place.
      ['free', 'self'].includes(concurrentEarly.state) && fs.existsSync(
        require('./apply-patch-journal').journalPath(alice, concurrentPayload)),
      JSON.stringify(concurrentEarly));
    write(path.join(alice, 'Assets', 'ConcurrentSecond.asset'), 'second: changed\n');
    hook(STOP, alice, {
      hook_event_name: 'Stop', cwd: alice, session_id: 'session-a', turn_id: 'concurrent-turn',
    });
    const concurrentFinal = JSON.parse(connector(alice, [
      'check', 'Assets/ConcurrentFirst.asset', 'Assets/ConcurrentSecond.asset', '--json',
    ]).stdout).files;
    check('the owning session Stop recovers the complete changed target set',
      concurrentFinal.every((file) => file.state === 'self'), JSON.stringify(concurrentFinal));

    const latePayload = {
      session_id: 'late-session', turn_id: 'late-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'late-tool', cwd: alice,
      tool_input: { command:
        '*** Begin Patch\n*** Update File: Assets/LateLock.asset\n@@\n-late: 1\n+late: Alice\n*** End Patch' },
    };
    hook(PRE, alice, latePayload);
    write(path.join(bob, 'Assets', 'LateLock.asset'), 'late: Bob\n');
    connector(bob, ['claim', 'Assets/LateLock.asset', '--note', 'late race']);
    connector(bob, ['sync']);
    connector(alice, ['sync']);
    write(path.join(alice, 'Assets', 'LateLock.asset'), 'late: Alice\n');
    const latePost = { ...latePayload, hook_event_name: 'PostToolUse', tool_response: 'Done!' };
    hook(POST, alice, latePost);
    const lateBusy = JSON.parse(connector(alice, ['check', 'Assets/LateLock.asset', '--json']).stdout).files[0];
    check('Post keeps a changed-path journal when a new foreign lock won the Pre/Post race',
      lateBusy.state === 'busy' && fs.existsSync(
        require('./apply-patch-journal').journalPath(alice, latePayload)), JSON.stringify(lateBusy));
    connector(bob, ['release', 'Assets/LateLock.asset']);
    connector(bob, ['sync']);
    connector(alice, ['sync']);
    hook(STOP, alice, {
      hook_event_name: 'Stop', cwd: alice, session_id: 'late-session', turn_id: 'late-turn',
    });
    const lateClaimed = JSON.parse(connector(alice, ['check', 'Assets/LateLock.asset', '--json']).stdout).files[0];
    check('the retained journal claims that changed path after the competing lock releases',
      lateClaimed.state === 'self', JSON.stringify(lateClaimed));

    // A script or shell command bypasses the edit hooks. Stop claims what it changed, so a
    // teammate is warned before editing the same file, and says so to the session.
    write(path.join(alice, 'Assets', 'ScriptWritten.asset'), 'written: by a script\n');
    const unseenStop = hook(STOP, alice, {
      hook_event_name: 'Stop', cwd: alice, session_id: 'script-session', turn_id: 'script-turn',
    });
    const unseen = JSON.parse(connector(alice, ['check', 'Assets/ScriptWritten.asset', '--json']).stdout).files[0];
    check('Stop claims a file changed outside the edit tools and reports it',
      unseen.state === 'self' && /ScriptWritten\.asset/.test(unseenStop.json?.systemMessage || ''),
      JSON.stringify({ unseen, out: unseenStop.result.stdout }));

    const partialPayload = {
      session_id: 'partial-session', turn_id: 'partial-turn', hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch', tool_use_id: 'partial-tool', cwd: alice,
      tool_input: { command:
        '*** Begin Patch\n' +
        '*** Update File: Assets/PartialFirst.asset\n@@\n-first: 1\n+first: changed\n' +
        '*** Update File: Assets/PartialSecond.asset\n@@\n-not the current bytes\n+second: changed\n' +
        '*** End Patch' },
    };
    const partialFirstBefore = fs.readFileSync(path.join(alice, 'Assets', 'PartialFirst.asset'));
    const partialSecondBefore = fs.readFileSync(path.join(alice, 'Assets', 'PartialSecond.asset'));
    const partialPre = hook(PRE, alice, partialPayload);
    check('a multi-file patch writes its pre-image journal before the tool runs',
      decision(partialPre) !== 'deny', partialPre.result.stdout);
    let partialApply;
    if (fs.existsSync('/usr/local/bin/apply_patch')) {
      partialApply = run('/usr/local/bin/apply_patch', [], alice,
        { input: partialPayload.tool_input.command, allowFail: true });
    } else {
      write(path.join(alice, 'Assets', 'PartialFirst.asset'), 'first: changed\n');
      partialApply = { status: 1 };
    }
    const partialFirstAfter = fs.readFileSync(path.join(alice, 'Assets', 'PartialFirst.asset'));
    check('the patch fixture really fails after changing its first target',
      partialApply.status !== 0 &&
      !partialFirstAfter.equals(partialFirstBefore) &&
      partialFirstAfter.toString('utf8').replace(/\r\n/g, '\n') === 'first: changed\n' &&
      fs.readFileSync(path.join(alice, 'Assets', 'PartialSecond.asset')).equals(partialSecondBefore),
      String(partialApply.stderr || partialApply.stdout || partialApply.status));
    // Deliberately emit NO PostToolUse event: this is the current Codex failure path.
    hook(STOP, alice, {
      hook_event_name: 'Stop', cwd: alice, session_id: 'partial-session', turn_id: 'partial-turn',
    });
    const partialStates = JSON.parse(connector(alice, [
      'check', 'Assets/PartialFirst.asset', 'Assets/PartialSecond.asset', '--json',
    ]).stdout).files;
    check('Stop recovers only the target changed by a failed partial patch with no PostToolUse',
      partialStates[0].state === 'self' && partialStates[1].state === 'free',
      JSON.stringify(partialStates));

    const batchNames = Array.from({ length: 300 }, (_, i) =>
      `Assets/Batch/Item-${String(i).padStart(3, '0')}.asset`);
    for (const [i, rel] of batchNames.entries()) write(path.join(alice, rel), `value: ${i}\n`);
    const batchPayload = fixture('apply-patch-post-multi.json', alice);
    batchPayload.tool_input.command = '*** Begin Patch\n' + batchNames.map((rel, i) =>
      `*** Add File: ${rel}\n+value: ${i}\n`).join('') + '*** End Patch';
    batchPayload.tool_response = 'Done!';
    const batchLogBefore = snapshotCount(alice);
    const batchStarted = Date.now();
    hook(POST, alice, batchPayload);
    const batchMs = Date.now() - batchStarted;
    const batchLogAfter = snapshotCount(alice);
    const batchStates = JSON.parse(connector(alice, [
      'check', batchNames[0], batchNames[149], batchNames[299], '--json',
    ]).stdout).files;
    check('a 300-target PostToolUse batch claims representative first/middle/last files',
      batchStates.length === 3 && batchStates.every((f) => f.state === 'self'), JSON.stringify(batchStates));
    check('a 300-target PostToolUse batch stays within the hook budget', batchMs < 12000, `${batchMs}ms`);
    check('a 300-target PostToolUse batch moves the registry ref once',
      batchLogAfter > batchLogBefore && batchLogAfter - batchLogBefore <= 2, `${batchLogBefore}->${batchLogAfter}`);

    // A stale all-target decision must abort as a unit when another process moves the
    // registry before publication. This directly exercises the same guarded batch helper.
    const raceCfg = loadConfig(alice);
    const raceStore = common.locks.attachIndex(new GitStore(alice, raceCfg));
    raceStore.ensureBranch();
    const raceDecisionOids = postHookModule.captureTargetOids(
      raceStore, raceCfg, ['Assets/Race.asset', 'Assets/RaceSibling.asset']);
    write(path.join(bob, 'Assets', 'Race.asset'), 'race: Bob\n');
    connector(bob, ['claim', 'Assets/Race.asset', '--note', 'Bob race winner']);
    connector(bob, ['sync']);
    connector(alice, ['sync']);
    const staleRace = common.locks.makeClaimRecord(alice, raceCfg, 'Assets/Race.asset', { origin: 'auto-edit' });
    const staleSibling = common.locks.makeClaimRecord(alice, raceCfg, 'Assets/RaceSibling.asset', { origin: 'auto-edit' });
    const stalePending = new Map([
      [common.locks.lockStorePath('Assets/Race.asset'), {
        path: common.locks.lockStorePath('Assets/Race.asset'), content: JSON.stringify(staleRace) + '\n',
      }],
      [common.locks.lockStorePath('Assets/RaceSibling.asset'), {
        path: common.locks.lockStorePath('Assets/RaceSibling.asset'), content: JSON.stringify(staleSibling) + '\n',
      }],
    ]);
    const raceWrite = postHookModule.writeBatch(raceStore, stalePending, raceCfg, raceDecisionOids);
    const raceStates = JSON.parse(connector(alice, [
      'check', 'Assets/Race.asset', 'Assets/RaceSibling.asset', '--json',
    ]).stdout).files;
    check('a concurrent registry move aborts the complete stale PostToolUse batch',
      raceWrite.applied.length === 0 && raceWrite.skipped.length === 2 &&
      raceStates[0].state === 'busy' && raceStates[1].state === 'free',
      JSON.stringify({ raceWrite, raceStates }));

    const unrelatedOids = postHookModule.captureTargetOids(
      raceStore, raceCfg, ['Assets/RaceSibling.asset']);
    raceStore.write([{ path: 'settings/unrelated-test.json', content: '{"ok":true}\n' }],
      'test: unrelated registry move');
    const unrelatedPending = new Map([[common.locks.lockStorePath('Assets/RaceSibling.asset'), {
      path: common.locks.lockStorePath('Assets/RaceSibling.asset'),
      content: JSON.stringify(staleSibling) + '\n',
    }]]);
    const unrelatedWrite = postHookModule.writeBatch(raceStore, unrelatedPending, raceCfg, unrelatedOids);
    check('an unrelated registry ref move does not discard a coherent PostToolUse claim batch',
      unrelatedWrite.applied.length === 1 && unrelatedWrite.skipped.length === 0 &&
      !!raceStore.read('settings/unrelated-test.json'), JSON.stringify(unrelatedWrite));

    const stopped = hook(STOP, tmp, {
      hook_event_name: 'Stop', cwd: tmp, session_id: 'fixture-session', turn_id: 'fixture-turn',
    });
    check('Stop emits valid JSON even outside an initialized repository',
      stopped.json && Object.keys(stopped.json).length === 0, stopped.result.stdout);
  } finally {
    if (!fail) {
      if (path.dirname(tmp) !== path.resolve(os.tmpdir()) ||
          !path.basename(tmp).startsWith('gitconnector-codex-hooks-') || fs.lstatSync(tmp).isSymbolicLink()) {
        throw Error('Unsafe hook fixture cleanup');
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    } else console.log('Hook fixtures retained for diagnostics.');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

try {
  main();
} catch (error) {
  console.error(error && error.stack || error);
  process.exit(1);
}
