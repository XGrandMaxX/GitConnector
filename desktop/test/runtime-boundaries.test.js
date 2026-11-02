'use strict';

const assert = require('assert');
const fs = require('fs');
const { EventEmitter } = require('events');
const { readBytes, appendLines } = require('../src/main/usage-file-read');
const { secureWindow } = require('../src/main/window-security');

let passed = 0;
function check(condition) { assert.ok(condition); passed++; }
const read = fs.readSync;
try {
  fs.readSync = (_fd, buffer) => { buffer.fill(0x78); buffer.write('ok'); return 2; };
  check(readBytes(0, 100, 0).toString() === 'ok');
  let content = Buffer.from('{"prompt":"привет"}');
  let maxRead = 0;
  fs.readSync = (_fd, buffer, offset, length, position) => {
    maxRead = Math.max(maxRead, length);
    return content.copy(buffer, offset, position, Math.min(position + length, content.length));
  };
  const record = { size: 0 };
  const lines = [];
  appendLines(0, record, content.length, (line) => lines.push(JSON.parse(line)));
  check(!lines.length);
  content = Buffer.concat([content, Buffer.from('\n{"count":2}\n')]);
  appendLines(0, record, content.length, (line) => lines.push(JSON.parse(line)));
  check(lines.length === 2 && lines[0].prompt === 'привет' && lines[1].count === 2);
  appendLines(0, record, content.length, (line) => lines.push(JSON.parse(line)));
  check(lines.length === 2);
  // A large appended JSONL blob is scanned in chunks without one allocation
  // proportional to the entire append. Oversized garbage cannot stall the offset.
  content = Buffer.concat([Buffer.alloc(9 * 1024 * 1024, 'x'), Buffer.from('\n{"count":3}\n')]);
  const large = { size: 0 };
  const remaining = [];
  appendLines(0, large, content.length, (line) => remaining.push(line));
  check(large.size === 8 * 1024 * 1024 && !remaining.length);
  appendLines(0, large, content.length, (line) => remaining.push(JSON.parse(line)));
  check(remaining.length === 1 && remaining[0].count === 3 && !large.appendCarry);
  check(maxRead <= 1024 * 1024);
} finally { fs.readSync = read; }

const webContents = new EventEmitter();
const url = 'file:///test/renderer/index.html';
webContents.getURL = () => url;
let permissionCheck;
let permissionRequest;
webContents.session = {
  setPermissionCheckHandler: (handler) => { permissionCheck = handler; },
  setPermissionRequestHandler: (handler) => { permissionRequest = handler; },
};
secureWindow(webContents, url);
for (const permission of ['media', 'geolocation', 'notifications', 'midiSysex', 'clipboard-read', 'display-capture']) {
  check(!permissionCheck(webContents, permission, url));
  permissionRequest(webContents, permission, (accepted) => check(!accepted), { requestingUrl: url });
}
check(permissionCheck(webContents, 'clipboard-sanitized-write', url));
check(!permissionCheck({}, 'clipboard-sanitized-write', url));
check(!permissionCheck(webContents, 'clipboard-sanitized-write', 'https://attacker.invalid'));
let prevented = 0;
webContents.emit('will-frame-navigate', { isMainFrame: false, url, preventDefault: () => prevented++ });
webContents.emit('will-frame-navigate', { isMainFrame: true, url: 'file:///secret', preventDefault: () => prevented++ });
webContents.emit('will-frame-navigate', { isMainFrame: true, url, preventDefault: () => prevented++ });
check(prevented === 2);

// Native read errors may coexist with exit status 0 (for example ENOBUFS after
// a short-lived child has already exited). Complete-looking stdout is still invalid.
const cp = require('child_process');
const nativeSpawn = cp.spawnSync;
const utilId = require.resolve('../../scripts/util');
const previousUtil = require.cache[utilId];
let result = { status: 0, error: Object.assign(new Error('bounded fixture'), { code: 'ENOBUFS' }),
  stdout: '{"complete":true}', stderr: '' };
try {
  cp.spawnSync = () => result;
  delete require.cache[utilId];
  const util = require(utilId);
  check(!util.runGit(['cat-file', '-p', 'fixture']).ok);
  check(util.runGit(['cat-file', '-p', 'fixture']).code === -1);
  check(util.gitOut(['cat-file', '-p', 'fixture']) === null);
  result = { ...result, stdout: Buffer.from('{"complete":true}'), stderr: Buffer.alloc(0) };
  check(!util.runGitBuffer(['cat-file', '-p', 'fixture']).ok);
  result = { status: 0, stdout: 'complete', stderr: '' };
  check(util.runGit(['cat-file', '-p', 'fixture']).ok);
} finally {
  cp.spawnSync = nativeSpawn;
  delete require.cache[utilId];
  if (previousUtil) require.cache[utilId] = previousUtil;
}
console.log(`runtime boundaries: ${passed} passed`);
