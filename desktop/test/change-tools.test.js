'use strict';
const assert = require('assert');
const tools = require('../src/renderer/change-tools');
for (const name of ['x.cs', 'x.cs.meta', 'X.BSL', 'x.os', 'x.1c', 'x.cpp', 'x.hpp', 'x.java', 'x.tsx', 'x.py', 'x.sql', 'Makefile', 'Dockerfile']) {
  assert(tools.matches(`Assets/${name}`, 'code'), name);
  assert(!tools.matches(name, 'images'), name);
}
assert(tools.matches('Assets/a.PNG.meta', 'images'));
assert(tools.matches('Assets/a.prefab.meta', 'assets'));
assert(!tools.matches('Assets/Script.cs/Texture.png', 'code'));
assert(!tools.matches('Assets/image.png.cs', 'images'));
assert(!tools.matches('README.md', 'code'));
assert(tools.matches('unknown.extension', 'all'));
for (const [ms, expected] of [[0, '0с'], [59999, '59с'], [62000, '1м 2с'], [3600000, '1ч 0м 0с'], [6110000, '1ч 41м 50с']]) {
  assert.strictEqual(tools.duration(ms, ['с', 'м', 'ч']), expected);
}
for (const channel of ['git:stage', 'git:unstage', 'git:fetch', 'git:push', 'git:run', 'lock:sync', 'hidden:hide']) assert(tools.action(channel));
for (const channel of ['git:status', 'repo:overview', 'lock:map', 'lock:autoClaim', 'app:setSettings']) assert(!tools.action(channel));
assert(tools.actionFailed('lock:sync', {ok:true,data:{ok:true,synchronized:false,pushed:{ok:false}}}), 'a completed read with failed publication must not be logged as successful Sync');
assert(tools.actionFailed('lock:sync', {ok:true,data:{ok:true,synchronized:false,registryVerified:false}}));
assert(!tools.actionFailed('lock:sync', {ok:true,data:{ok:true,synchronized:true,pushed:{ok:true,skipped:true}}}));
assert(!tools.actionFailed('git:stage', {ok:true,data:{ok:true,synchronized:false}}), 'coordination status is not the result of an unrelated Stage');
assert(tools.actionFailed('lock:sync', {ok:false,error:'fixture'}));
const diagnostics = require('../src/renderer/push-diagnostics');
assert.match(diagnostics.detail({ok:true,synchronized:false,pushed:{ok:false,detail:'remote: synthetic policy refusal'}}), /synthetic policy refusal/);
assert(!diagnostics.summary('00:00:00 http.c:1033 == Info: Authorization: Bearer fixture-secret\nfatal: Could not resolve host: example.invalid').includes('fixture-secret'));
const before = performance.now();
let count = 0;
for (let i = 0; i < 100000; i++) if (tools.matches(`Assets/${i}.cs.meta`, 'code')) count++;
assert.strictEqual(count, 100000);
console.log(`CHANGE TOOLS: all pass; 100000 classifications ${(performance.now() - before).toFixed(0)} ms; constant tables, no timers/cache`);
