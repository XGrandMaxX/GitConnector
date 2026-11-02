'use strict';

const assert = require('assert/strict'), fs = require('fs'), path = require('path'), cp = require('child_process');
const engine = process.env.GC_TEST_COORDINATION_ENGINE || path.resolve(__dirname, '../../scripts');
const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.join(__dirname, '../../.cache'));
fs.mkdirSync(cache, { recursive: true });
const fixture = fs.mkdtempSync(path.join(cache, 'marker-enforcement-'));
const { GitStore } = require(path.join(engine, 'gitstore'));
const locks = require(path.join(engine, 'locks')), config = require(path.join(engine, 'config'));
let passed = false, checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const git = (cwd, args) => {
  const result = cp.spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal(result.status, 0, 'Synthetic Git operation failed: ' + args[0]); return result.stdout.trim();
};
function hook(name, root, payload) {
  const result = cp.spawnSync(process.execPath, [path.join(engine, 'hook-' + name + '.js')], {
    cwd: root, input: JSON.stringify(payload), encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 65536,
  });
  let output = {};
  try { output = JSON.parse(result.stdout).hookSpecificOutput || {}; } catch {}
  check(result.status === 0 && !result.error, name + ' returns before its host timeout');
  return output;
}
try {
  const server = path.join(fixture, 'server.git'), writer = path.join(fixture, 'writer'), reader = path.join(fixture, 'reader');
  git(fixture, ['init', '--bare', '-q', '-b', 'main', server]);
  git(fixture, ['clone', '-q', server, writer]);
  git(writer, ['config', 'user.name', 'DemoUser']); git(writer, ['config', 'user.email', 'demo@example.invalid']);
  const rel = 'marker-lines.js';
  const baseline = ['line 1', '*** Update File: literal.js', ...Array.from({length:48}, (_, i) => 'line ' + (i + 3))].join('\n') + '\n';
  fs.writeFileSync(path.join(writer, rel), baseline);
  git(writer, ['add', rel]); git(writer, ['commit', '-qm', 'Synthetic line baseline']); git(writer, ['push', '-q', 'origin', 'main']);
  git(fixture, ['clone', '-q', server, reader]);
  git(reader, ['config', 'user.name', 'DemoReader']); git(reader, ['config', 'user.email', 'reader@example.invalid']);
  const connector = require(path.join(engine, 'connector'));
  connector.initRepo(writer, {owner:'DemoUser#1'}); connector.initRepo(reader, {owner:'DemoReader#2'});
  const original = fs.readFileSync(path.join(writer, rel), 'utf8');
  fs.writeFileSync(path.join(writer, rel), original.replace(/^line 40(?=\r?\n)/m, 'line 40 by writer'));
  const post = hook('posttooluse', writer, {cwd:writer,tool_name:'Edit',
    tool_input:{file_path:path.join(writer,rel),old_string:'line 40',new_string:'line 40 by writer'},tool_response:{success:true}});
  const cfg = config.loadGuardConfig(writer), own = new GitStore(writer, cfg);
  const local = locks.ownRegionRecord(own, rel, cfg.owner);
  check(local?.status === 'active' && local.regions.some(r => r.s <= 40 && r.e >= 40), 'Post records the real modified line locally');
  const peer = new GitStore(reader, config.loadGuardConfig(reader));
  peer.fetch(10000, {registryOnly:true}); peer.reconcile();
  const received = locks.ownRegionRecord(peer, rel, cfg.owner);
  check(received?.status === 'active' && received.regions.some(r => r.s <= 40 && r.e >= 40),
    'the independent peer actually receives the line claim before enforcement');
  check(!post.additionalContext, 'successful publication emits no pending-recovery warning');
  const before = fs.readFileSync(path.join(reader, rel));
  const pre = hook('pretooluse', reader, {cwd:reader,tool_name:'apply_patch',tool_input:{command:
    '*** Begin Patch\n*** Update File: marker-lines.js\n@@\n line 1\n' +
    ' *** Update File: literal.js\n line 3\n@@\n-line 40\n+line 40 by reader\n*** End Patch'}});
  check(pre.permissionDecision === 'deny' && pre.permissionDecisionReason?.includes(cfg.owner),
    'the confirmed overlapping owner blocks marker-looking context, rather than a timeout or authentication error');
  check(fs.readFileSync(path.join(reader, rel)).equals(before), 'denial leaves the reader working file unchanged');
  passed = true; console.log('ALL PASS: marker line enforcement ' + checks + ' checks');
} finally {
  if (path.dirname(fixture) !== cache || fs.lstatSync(fixture).isSymbolicLink()) throw Error('Unsafe marker fixture cleanup');
  if (passed) fs.rmSync(fixture, {recursive:true,force:true,maxRetries:5,retryDelay:100});
}
