'use strict';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path'), os = require('os');
const { createChangeSizes, pointerSize, MAX_PATHS, MAX_METADATA } = require('../src/main/change-sizes');
let checks = 0;
const check = (condition, label) => { assert(condition, label); checks++; };
const id = letter => letter.repeat(40), pointer = size => Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:' + 'f'.repeat(64) + '\nsize ' + size + '\n');
const root = path.resolve(os.tmpdir(), 'change-size-fixture');
const info = size => ({ isFile: () => true, size });
function fixture({ listing, bodies, attrs = {}, fail, metadata } = {}) {
  const calls = [];
  const runGit = async (_repo, args, options) => {
    calls.push({ args, options });
    if (fail === args[0]) return { ok: false, aborted: true };
    let output;
    if (args[0] === 'ls-files') output = Buffer.from(listing || '');
    else if (args[0] === 'cat-file' && args[1].startsWith('--batch-check')) output = Buffer.from(metadata || options.input.trim().split('\n').map(oid => oid + ' blob ' + bodies.get(oid).size).join('\n') + '\n');
    else if (args[0] === 'cat-file') {
      output = Buffer.concat(options.input.trim().split('\n').flatMap(oid => {
        const entry = bodies.get(oid); assert(entry.size <= 1024, 'large blobs must never be read');
        return [Buffer.from(oid + ' blob ' + entry.size + '\n'), entry.body, Buffer.from('\n')];
      }));
    } else if (args[0] === 'check-attr') output = Buffer.from(options.input.split('\0').filter(Boolean).map(file => file + '\0filter\0' + (attrs[file] || 'unspecified') + '\0').join(''));
    else throw Error('Unexpected metadata command');
    return { ok: true, stdout: output };
  };
  return { calls, sizes: createChangeSizes({ runGit, realpath: async value => value, stat: async () => info(5) }) };
}
(async () => {
  const p = pointer(3 * 1024 * 1024 * 1024), binary = Buffer.from([0, 255, 254, 0, 10]);
  const bodies = new Map([[id('a'), { size: 5, body: Buffer.from('demo\n') }], [id('b'), { size: p.length, body: p }], [id('c'), { size: 9 * 1024 * 1024 }], [id('d'), { size: binary.length, body: binary }]]);
  const listing = ['100644 ' + id('a') + ' 0\tdemo.txt', '100644 ' + id('b') + ' 0\tlarge.bin', '100644 ' + id('b') + ' 0\tpointer.txt', '100644 ' + id('c') + ' 0\tordinary.bin', '100644 ' + id('d') + ' 0\tbytes.bin'].join('\0') + '\0';
  const f = fixture({ listing, bodies, attrs: { 'large.bin': 'lfs' } });
  const result = await f.sizes.measure(root, { staged: ['demo.txt', 'large.bin', 'pointer.txt', 'ordinary.bin', 'bytes.bin'], unstaged: ['working.txt'] });
  check(result.staged.bytes === 5 + 3 * 1024 ** 3 + p.length + 9 * 1024 ** 2 + binary.length && result.staged.complete, 'index metadata expands real LFS pointers and preserves ordinary blob sizes');
  check(result.staged.known === 5 && result.staged.missing === 0 && result.unstaged.bytes === 5, 'both sides report measured counts and bytes');
  check(f.calls.every(call => call.options.readOnly && call.options.rawOutput && call.options.maxBuffer <= MAX_METADATA), 'every Git request is read-only and output bounded');
  check(f.calls.every(call => call.options.env.GIT_NO_LAZY_FETCH === '1' && call.options.env.GIT_OPTIONAL_LOCKS === '0'), 'partial clones never download missing assets or refresh the index for a size label');
  check(f.calls.filter(call => call.args[0] === 'ls-files').length === 1 && f.calls.filter(call => call.args[1]?.startsWith('--batch-check')).length === 1, 'index and object metadata use one batch each');
  check(f.calls.some(call => call.args[0] === 'check-attr' && call.args.includes('--cached')), 'pointer expansion uses staged attributes, not current working attributes');
  check(f.calls.filter(call => call.args[1] === '--batch').every(call => !call.options.input.includes(id('c'))), 'ordinary large blobs are never opened');
  const stale = await f.sizes.measure(root, { staged: ['demo.txt', 'missing.txt'] });
  check(stale.staged.bytes === null && stale.staged.known === 1 && stale.staged.missing === 1, 'a stale missing index path cannot become a believable zero total');
  const denied = await fixture({ listing, bodies, fail: 'ls-files' }).sizes.measure(root, { staged: ['demo.txt'] });
  check(denied.staged.bytes === null && !denied.staged.complete, 'Git failure never reports empty/zero index bytes');
  const invalid = await fixture({ listing: 'truncated', bodies }).sizes.measure(root, { staged: ['demo.txt'] });
  check(invalid.staged.bytes === null, 'truncated index metadata fails closed');
  const conflict = await fixture({ listing: '100644 ' + id('a') + ' 2\tdemo.txt\0', bodies }).sizes.measure(root, { staged: ['demo.txt'] });
  check(conflict.staged.bytes === null, 'unmerged index entries do not masquerade as one known file');
  const malformed = await fixture({ listing, bodies, metadata: id('a') + ' blob 5\n' }).sizes.measure(root, { staged: ['demo.txt', 'large.bin'] });
  check(malformed.staged.bytes === null, 'incomplete object metadata is unknown');
  check(pointerSize(pointer(0)) === 0 && pointerSize(Buffer.from(p.toString().replace('git-lfs.github.com', 'hawser.github.com'))) === 3 * 1024 ** 3, 'zero and legacy LFS sizes are supported');
  check(pointerSize(pointer('9007199254740992')) === null && pointerSize(Buffer.from('quoted\n' + p)) === undefined, 'overflow is unknown and quoted pointer text is not expanded');

  let active = 0, peak = 0, probes = 0;
  const local = createChangeSizes({ runGit: async () => { throw Error('No index request expected'); }, realpath: async value => value,
    stat: async file => {
      probes++; active++; peak = Math.max(peak, active);
      try {
        await new Promise(done => setImmediate(done));
        if (path.basename(file) === 'deleted') throw Object.assign(Error('fixture'), { code: 'ENOENT' });
        if (path.basename(file) === 'denied') throw Object.assign(Error('fixture'), { code: 'EACCES' });
        if (path.basename(file) === 'link') return { isFile: () => false, size: 100 };
        return info(7);
      } finally { active--; }
    },
  });
  const names = Array.from({ length: 1000 }, (_, i) => 'File-' + i);
  const many = await local.measure(root, { unstaged: names });
  check(many.unstaged.bytes === 7000 && peak === 16 && active === 0, 'working metadata reads are limited to sixteen and drain completely');
  const deleted = await local.measure(root, { unstaged: ['deleted', 'regular'] });
  check(deleted.unstaged.bytes === 7 && deleted.unstaged.known === 2, 'a deleted working file contributes a known zero');
  const unsafe = await local.measure(root, { unstaged: ['../outside', 'link', 'denied'] });
  check(unsafe.unstaged.bytes === null && unsafe.unstaged.missing === 3, 'escaping, symlink and denied working paths cannot inflate or fake a complete total');
  probes = 0;
  const excessive = await local.measure(root, { unstaged: Array.from({ length: MAX_PATHS + 1 }, (_, i) => 'x-' + i) });
  check(excessive.unstaged.bytes === null && probes === 0, 'oversized requests perform no filesystem work');
  const admin = await local.measure(root, { unstaged: ['.git/config', '.git/hooks/pre-push', 'file.txt:stream', 'control\nname'] });
  check(admin.unstaged.bytes === null && probes === 0, 'administrative, ADS and control-character paths never reach filesystem metadata reads');
  const attributes = await local.measure(root, { unstaged: ['.gitattributes', '.gitignore'] });
  check(attributes.unstaged.bytes === 14 && attributes.unstaged.known === 2, 'ordinary Git working-tree configuration files remain measurable');
  const abort = new AbortController(); abort.abort();
  const stopped = await local.measure(root, { unstaged: names, signal: abort.signal });
  check(stopped.aborted && stopped.unstaged.bytes === null && active === 0, 'cancelled measurements return unknown after draining work');

  const parent = path.resolve(os.tmpdir()), directory = fs.mkdtempSync(path.join(parent, 'change-sizes-real-'));
  const outside = fs.mkdtempSync(path.join(parent, 'change-sizes-outside-'));
  try {
    fs.writeFileSync(path.join(directory, 'demo.txt'), 'actual\n');
    fs.writeFileSync(path.join(outside, 'outside.txt'), 'outside\n');
    fs.symlinkSync(outside, path.join(directory, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
    const actual = createChangeSizes({ runGit: async () => { throw Error('No Git needed'); } });
    const measured = await actual.measure(directory, { unstaged: ['demo.txt', 'gone.txt'] });
    check(measured.unstaged.bytes === 7 && measured.unstaged.known === 2, 'real working metadata measures bytes and deleted zero without an index');
    const escaped = await actual.measure(directory, { unstaged: ['junction/outside.txt'] });
    check(escaped.unstaged.bytes === null && escaped.unstaged.missing === 1, 'real directory junctions outside the checkout are not followed for size');
  } finally {
    for (const item of [directory, outside]) {
      if (path.dirname(path.resolve(item)) !== parent || fs.lstatSync(item).isSymbolicLink()) throw Error('Unsafe fixture cleanup');
      fs.rmSync(item, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  console.log('CHANGE SIZES: ' + checks + ' checks passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
