'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const preview = require('../src/main/live-preview');
const MIB = 1024 * 1024;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-live-preview-'));
const a = path.join(root, 'publisher'), b = path.join(root, 'viewer'), remote = path.join(root, 'remote.git');
const git = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const owner = 'PreviewPeer#12345678';
let passed = 0, failed = false;
function check(value, message) { assert.ok(value, message); passed++; }

(async () => {
  for (const size of [2 * MIB, 4 * MIB, 5 * MIB]) {
    check(preview.policy(size, 'full', 'large') === '', 'inclusive full-file boundary');
  }
  check(preview.policy(2 * MIB + 1, 'diff', '') === 'confirmation', '2 MiB requires confirmation');
  check(preview.policy(4 * MIB + 1, 'diff', 'medium') === 'confirmation', '4 MiB escalates warning');
  check(preview.policy(5 * MIB + 1, 'full', 'large') === 'too-large', 'over 5 MiB never opens whole');
  check(preview.policy(20 * MIB, 'diff', 'large') === '', 'oversized files still allow bounded changes');

  fs.mkdirSync(a); fs.mkdirSync(b); fs.mkdirSync(remote);
  git(remote, ['init', '--bare', '-q']);
  // Snapshot refs exceed MAX_PATH below this deeply nested Windows test server.
  if (process.platform === 'win32') git(remote, ['config', 'core.longpaths', 'true']);
  git(a, ['init', '-q', '-b', 'main']);
  git(a, ['config', 'user.name', 'Preview Test']);
  git(a, ['config', 'user.email', 'preview@example.test']);
  git(a, ['remote', 'add', 'origin', remote]);
  const file = 'Example.cs', absolute = path.join(a, file);
  fs.writeFileSync(absolute, 'class Example {}\n');
  fs.writeFileSync(path.join(a, '.gitignore'), 'cache/\n');
  git(a, ['add', '.']); git(a, ['commit', '-qm', 'fixture']); git(a, ['push', '-q', 'origin', 'main']);
  git(b, ['init', '-q', '-b', 'main']); git(b, ['remote', 'add', 'origin', remote]);
  git(b, ['fetch', '-q', 'origin', 'main']); git(b, ['reset', '--hard', 'FETCH_HEAD']);
  const head = git(a, ['rev-parse', 'HEAD']), index = git(a, ['write-tree']);
  fs.writeFileSync(absolute, 'class Example { void First() {} }\n');
  let published = await preview.publish(a, owner, [{ path: file }]);
  if (!published.ok) console.error('Live preview publication diagnostics: ' + JSON.stringify({
    errorClass: 'unconfirmed-publication', published: false,
    pushed: Number.isSafeInteger(published.pushed) ? published.pushed : null,
    publisherPrefixLength: a.length, remotePrefixLength: remote.length,
  }));
  check(published.ok, 'snapshot published to a real bare remote');
  let read = await preview.read(b, owner, file);
  check(read.ok && /First/.test(read.text), 'teammate sees uncommitted changes');
  const fullBlob = git(a, ['hash-object', file]);
  let fullFetched = true;
  try { git(b, ['cat-file', '-e', fullBlob]); } catch { fullFetched = false; }
  check(!fullFetched, 'opening Changes does not download the full source blob');
  check((await preview.read(b, owner, file, { known: read.revision })).unchanged, 'unchanged view returns metadata only');
  check((await preview.read(b, owner, file, { mode: 'full' })).text === fs.readFileSync(absolute, 'utf8'), 'explicit whole-file mode');
  check(git(b, ['cat-file', '-t', fullBlob]) === 'blob', 'whole-file bytes arrive only on explicit request');
  fs.writeFileSync(absolute, 'class Example { void Second() {} }\n');
  await preview.publish(a, owner, [{ path: file }]);
  read = await preview.read(b, owner, file, { known: read.revision });
  check(read.ok && /Second/.test(read.text) && !read.unchanged, 'new save replaces open preview revision');
  check(git(a, ['rev-parse', 'HEAD']) === head && git(a, ['write-tree']) === index, 'publication changes neither HEAD nor real index');

  fs.writeFileSync(absolute, 'x\n'.repeat(MIB + 8));
  await preview.publish(a, owner, [{ path: file }]);
  read = await preview.read(b, owner, file);
  check(read.reason === 'confirmation' && read.warning === 'medium', 'remote size prompts before fetching body');
  check(!git(b, ['for-each-ref', '--format=%(refname)', preview.ROOT]), 'viewer creates no permanent preview refs');
  read = await preview.read(b, owner, file, { allowed: 'medium' });
  check(read.ok && read.truncated && Buffer.byteLength(read.text) <= preview.DIFF_MAX, 'huge additions use bounded diff');
  fs.writeFileSync(absolute, 'y\n'.repeat(2 * MIB + 8));
  await preview.publish(a, owner, [{ path: file }]);
  read = await preview.read(b, owner, file, { allowed: 'medium' });
  check(read.reason === 'confirmation' && read.warning === 'large', 'growth over 4 MiB requires new acknowledgement');

  const large = 'header\n' + 'unchanged line\n'.repeat(420000);
  fs.writeFileSync(absolute, large);
  git(a, ['add', file]); git(a, ['commit', '-qm', 'large baseline']); git(a, ['push', '-q', 'origin', 'main']);
  git(b, ['fetch', '-q', 'origin', 'main']); git(b, ['reset', '--hard', 'FETCH_HEAD']);
  fs.writeFileSync(absolute, large.replace('header', 'edited header'));
  await preview.publish(a, owner, [{ path: file }]);
  read = await preview.read(b, owner, file, { mode: 'full', allowed: 'large' });
  check(read.reason === 'too-large', 'full oversized view rejected');
  read = await preview.read(b, owner, file, { allowed: 'large' });
  check(read.ok && /edited header/.test(read.text) && read.text.length < 2000, 'oversized source sends only actual changed hunks');
  const refs = git(a, ['ls-remote', '--refs', 'origin', `${preview.ROOT}/*`]).split(/\s+/);
  const tree = git(a, ['ls-tree', refs[0]]);
  check(!/\tcontent/.test(tree), 'oversized snapshot has no complete source blob');

  fs.writeFileSync(absolute, `password=${'s'.repeat(32)}\n`);
  await preview.publish(a, owner, [{ path: file }]);
  check((await preview.read(b, owner, file)).reason === 'not-published', 'a file becoming sensitive withdraws its prior snapshot');
  fs.writeFileSync(path.join(a, 'Untracked.cs'), 'class Untracked {}');
  await preview.publish(a, owner, [{ path: 'Untracked.cs' }]);
  check((await preview.read(b, owner, 'Untracked.cs')).reason === 'not-published', 'untracked contents remain private');
  fs.writeFileSync(path.join(a, '.gitignore'), 'cache/\nlocal/\n');
  await preview.publish(a, owner, [{ path: '.gitignore' }]);
  check((await preview.read(b, owner, '.gitignore')).ok, 'tracked gitignore can be previewed');
  const renamed = 'RenamedPeer#87654321';
  await preview.publish(a, renamed, [{ path: '.gitignore' }]);
  check((await preview.read(b, owner, '.gitignore')).reason === 'not-published' &&
    (await preview.read(b, renamed, '.gitignore')).ok, 'rename retires the previous owned namespace');
  delete require.cache[require.resolve('../src/main/live-preview')];
  const restarted = require('../src/main/live-preview');
  await restarted.withdraw(a, renamed);
  check((await preview.read(b, renamed, '.gitignore')).reason === 'not-published', 'restart cleanup uses the persistent ownership ledger');
  await preview.withdraw(a, owner);
  check((await preview.read(b, owner, '.gitignore')).reason === 'not-published', 'disable/release removes preview');
  const cancelled = new AbortController(); cancelled.abort();
  check((await preview.read(b, owner, file, { signal: cancelled.signal })).reason === 'cancelled', 'cancelled read does not start Git');
  check((await preview.read(b, owner, '../private.txt')).reason === 'invalid-path', 'traversal rejected');
  preview.setOffline(true);
  check((await preview.read(b, owner, file)).ok === false, 'offline stops the preview transport');
  preview.setOffline(false);
  const ledger = path.join(a, '.claude-connector', 'preview-ledger.json');
  fs.writeFileSync(ledger, '{invalid');
  check((await restarted.publish(a, renamed, [{ path: '.gitignore' }])).ok === false, 'corrupt cleanup ledger fails closed');
  console.log(`LIVE PREVIEW: ${passed} checks passed`);
})().catch(error => { failed = true; console.error(error.message); process.exitCode = 1; }).finally(() => {
  // Only the exact fixture directory created above is disposable.
  if (failed) console.error('Live preview fixture retained for local failure diagnosis');
  else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
