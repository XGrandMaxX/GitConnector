'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const JO = require('javascript-obfuscator');
const { OBFUSCATION_OPTIONS } = require('../build/stage');

function obfuscate(relative) {
  const file = path.resolve(__dirname, '../src', relative);
  return { file, source: fs.readFileSync(file, 'utf8'),
    code: JO.obfuscate(fs.readFileSync(file, 'utf8'), OBFUSCATION_OPTIONS).getObfuscatedCode() };
}

function execute(code, globals) {
  const context = vm.createContext(globals, { codeGeneration: { strings: false, wasm: false } });
  new vm.Script(code).runInContext(context, { timeout: 3000 });
  return context;
}

(async () => {
  const translations = obfuscate('renderer/i18n.js');
  const source = execute(translations.source, { window: {} }).window.i18n;
  const times = [];
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    const staged = execute(translations.code, { window: {} }).window.i18n;
    times.push(Math.round(performance.now() - started));
    assert.equal(JSON.stringify(staged.BUNDLES), JSON.stringify(source.BUNDLES),
      'obfuscated runtime must preserve every EN/RU key/value without eval');
    for (const language of ['en', 'ru']) {
      source.setLanguage(language); staged.setLanguage(language);
      assert.equal(staged.t('discard.tooLarge'), source.t('discard.tooLarge'));
    }
  }

  const security = obfuscate('main/ipc-security.js');
  const module = { exports: {} };
  execute(security.code, { module, exports: module.exports, require: createRequire(security.file),
    __dirname: path.dirname(security.file), __filename: security.file, process, Buffer, URL });
  const shipped = module.exports;
  for (const argv of [['status', '--short'], ['add', '--', 'Assets/Test.prefab'], ['push', 'origin', 'dev']]) {
    assert.equal(shipped.validateUserGitArgv(argv).ok, true, 'normal shipped Git commands remain usable');
  }
  for (const argv of [['-c', 'alias.bad=!echo bad', 'bad'], ['rebase', '--ex=echo bad'],
    ['show', '--output=../outside'], ['fetch', 'ext::dangerous']]) {
    assert.equal(shipped.validateUserGitArgv(argv).ok, false, 'shipped Git execution boundary remains enforced');
  }
  for (const relative of ['../outside', '.git/config', 'Assets/CON.txt', 'Assets/test:stream']) {
    assert.throws(() => shipped.normalizeRepoRelative(relative), 'shipped path protections remain enforced');
  }

  const preload = obfuscate('preload/preload.js');
  assert.equal(JO.obfuscate(preload.source, OBFUSCATION_OPTIONS).getObfuscatedCode(), preload.code,
    'stable seed keeps identical staged input reproducible');
  const forwarded = [];
  const listeners = new Map();
  let api;
  execute(preload.code, { process: { platform: process.platform }, require: (name) => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'api'); api = value; } },
      ipcRenderer: { invoke: async (...args) => { forwarded.push(args); return 'ok'; },
        send: () => {}, on: (key, fn) => listeners.set(key, fn),
        removeListener: (key, fn) => { if (listeners.get(key) === fn) listeners.delete(key); } } };
  } });
  assert.equal(await api.invoke('git:status', { repo: 'fixture' }), 'ok');
  await assert.rejects(api.invoke('untrusted:channel', {}));
  assert.equal(forwarded.length, 1, 'obfuscated preload refuses unknown privileged channels');
  let event;
  const off = api.on('repo:changed', (data) => { event = data; });
  listeners.get('repo:changed')({ privilegedSender: true }, 'safe payload');
  assert.equal(event, 'safe payload');
  off();
  assert.equal(listeners.size, 0, 'shipped event unsubscribe releases its listener');
  console.log(`ALL PASS: obfuscated EN/RU, IPC/path boundaries, preload and deterministic output; i18n startup ${times.join('/')} ms`);
})().catch((error) => { console.error(error.stack); process.exitCode = 1; });
