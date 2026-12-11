'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { bundleUpdater, isProductionInput } = require('../build/bundle-updater');

(async () => {
  const cache = path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname, '../../.cache'));
  fs.mkdirSync(cache, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(cache, 'updater-bundle-test-'));
  const production = path.join(temporary, 'production-package');
  const nested = path.join(production, 'node_modules', 'nested-package');
  assert(isProductionInput(path.join(production, 'lib', 'main.js'), [production]));
  assert(!isProductionInput(path.join(nested, 'main.js'), [production]),
    'a production parent must not bless an undeclared nested dependency');
  assert(isProductionInput(path.join(nested, 'main.js'), [production, nested]),
    'an explicitly declared nested production dependency must remain valid');
  assert(!isProductionInput(path.join(production + '-other', 'main.js'), [production]),
    'a package-name prefix must not bypass the production boundary');
  const entry = path.join(temporary, 'updater-runtime-entry.cjs');
  const entryBytes = fs.readFileSync(path.resolve(__dirname, '../src/main/updater-runtime-entry.cjs'));
  fs.writeFileSync(entry, entryBytes);
  const originalLoad = Module._load;
  const originalRead = fs.readFileSync;
  const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  const credentials = Object.entries(process.env).filter(([key]) => /^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key));
  let facade;
  let outfile;
  let compileCalls = 0;
  let packageLoads = 0;
  let bundled;
  try {
    for (const [key] of credentials) delete process.env[key];
    process.env.GITLAB_DIST_TOKEN = 'write-fixture';
    process.env.GITLAB_DIST_READ_TOKEN = 'read-fixture';
    const app = new EventEmitter();
    Object.assign(app, {
      isPackaged: true, getVersion: () => '1.0.0', getName: () => 'bundle-test',
      getPath: () => temporary, getAppPath: () => temporary,
      whenReady: () => Promise.resolve(), quit() {}, relaunch() {},
    });
    Module._load = function (request, parent, isMain) {
      if (request === 'esbuild') {
        const real = originalLoad.call(this, request, parent, isMain);
        return { buildSync(options) {
          compileCalls++;
          assert(!Object.keys(process.env).some((key) => /^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)),
            'native bundler boundary must not inherit distribution credentials');
          return real.buildSync(options);
        } };
      }
      if (request === 'electron') return { app, dialog: { showMessageBox: async () => ({ response: 0 }) }, shell: {} };
      if (request === 'electron-updater' || request === 'builder-util-runtime' ||
          String(request).includes('builder-util-runtime/out/httpExecutor')) {
        packageLoads++;
        throw new Error('Bundled runtime must not load unpacked updater packages');
      }
      if (request === './updater-runtime.cjs' && bundled) return bundled;
      return originalLoad.call(this, request, parent, isMain);
    };
    const output = bundleUpdater(temporary);
    outfile = output.outfile;
    assert(output.modules > 100 && output.bytes < 1024 * 1024);
    assert.equal(process.env.GITLAB_DIST_TOKEN, 'write-fixture');
    assert.equal(process.env.GITLAB_DIST_READ_TOKEN, 'read-fixture');
    assert.equal(compileCalls, 1);
    Object.defineProperty(process, 'resourcesPath', { value: temporary, configurable: true });
    const started = performance.now();
    bundled = require(outfile);
    const runtime = bundled.autoUpdater;
    // Exercise the actual bundled transport on Linux CI as well as Windows without
    // requiring this fixture to be launched from an installed AppImage.
    runtime.forceDevUpdateConfig = true;
    const loadMs = Math.round(performance.now() - started);
    assert.equal(packageLoads, 0);
    assert.equal(runtime.currentVersion.version, '1.0.0');
    assert.equal(runtime.app.appUpdateConfigPath, path.join(temporary, 'app-update.yml'),
      'bundling must preserve the resources-relative update config');
    for (const name of ['NsisUpdater', 'MacUpdater', 'AppImageUpdater', 'DebUpdater', 'RpmUpdater', 'PacmanUpdater']) {
      assert.equal(typeof bundled[name], 'function', `platform export ${name} was lost`);
    }
    const options = { protocol: 'https:', hostname: 'gitlab.com', path: '/package', headers: {
      'DEPLOY-TOKEN': 'read-fixture', Authorization: 'read-fixture', 'user-agent': 'GitConnector',
    } };
    const redirected = runtime.httpExecutor.constructor.prepareRedirectUrlOptions('https://storage.example/artifact', options);
    assert(!redirected.headers['DEPLOY-TOKEN'] && !redirected.headers.Authorization,
      'credential registration must protect the actual bundled updater executor');
    assert.equal(redirected.headers['user-agent'], 'GitConnector');
    const sameOrigin = runtime.httpExecutor.constructor.prepareRedirectUrlOptions('https://gitlab.com/next', options);
    assert.equal(sameOrigin.headers['DEPLOY-TOKEN'], 'read-fixture');

    // Run our real facade with the real bundled runtime and a transport fixture. No
    // network, installer, account data or app quit is involved in this integration check.
    let configuration = { readToken: 'gldt-test-only' };
    fs.readFileSync = function (file, ...args) {
      if (String(file).endsWith(`${path.sep}update-config.json`)) return JSON.stringify(configuration);
      return originalRead.call(this, file, ...args);
    };
    const facadePath = require.resolve('../src/main/updater');
    delete require.cache[facadePath];
    facade = require(facadePath);
    const deliveries = [];
    facade.init({ window: { isDestroyed: () => false, webContents: {
      isLoading: () => false, send: (...args) => deliveries.push(args),
    } } });
    runtime.setFeedURL({ provider: 'generic', url: 'https://gitlab.com/test/' });
    let requests = 0;
    runtime.httpExecutor.request = async (request) => {
      requests++;
      assert.equal(request.headers['DEPLOY-TOKEN'], 'gldt-test-only');
      return `version: 1.2.3\nfiles:\n  - url: GitConnector-Setup-1.2.3.exe\n    sha512: ${Buffer.alloc(64, 1).toString('base64')}\n    size: 42\n`;
    };
    const state = await facade.check();
    assert.equal(requests, 1);
    assert.equal(state.available.version, '1.2.3');
    assert.equal(runtime.autoDownload, false);
    assert.equal(runtime.autoInstallOnAppQuit, false);
    assert.equal(runtime.allowDowngrade, false);
    assert(deliveries.some(([channel]) => channel === 'update:available'));

    configuration = { publicUpdates: true, readToken: 'gldt-test-only' };
    facade.init({ window: { isDestroyed: () => false, webContents: {
      isLoading: () => false, send: (...args) => deliveries.push(args),
    } } });
    runtime.setFeedURL({ provider: 'generic', url: 'https://gitlab.com/api/v4/projects/84578514/packages/generic/gitconnector/latest/' });
    runtime.httpExecutor.request = async (request) => {
      requests++;
      assert(!request.headers['DEPLOY-TOKEN'] && !request.headers.Authorization,
        'the real public updater must discard any legacy credential');
      return `version: 1.2.4\nfiles:\n  - url: GitConnector-Setup-1.2.4.exe\n    sha512: ${Buffer.alloc(64, 2).toString('base64')}\n    size: 43\n`;
    };
    const publicState = await facade.check();
    assert.equal(requests, 2);
    assert.equal(publicState.available.version, '1.2.4');

    const previousOutput = fs.readFileSync(outfile);
    fs.writeFileSync(entry, Buffer.concat([entryBytes, Buffer.from('\nrequire("./not-production.js");\n')]));
    fs.writeFileSync(path.join(temporary, 'not-production.js'), 'module.exports = 123;');
    assert.throws(() => bundleUpdater(temporary), /undeclared build input/);
    assert(fs.readFileSync(outfile).equals(previousOutput), 'failed provenance validation must preserve the earlier bundle');
    assert.equal(process.env.GITLAB_DIST_READ_TOKEN, 'read-fixture');
    console.log(`ALL PASS: updater bundle ${output.modules} modules/${output.bytes} bytes, import+instance ${loadMs}ms, protected redirects, real facade check, source provenance and credential boundary`);
  } finally {
    facade?.stop();
    Module._load = originalLoad;
    fs.readFileSync = originalRead;
    if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
    else delete process.resourcesPath;
    for (const key of Object.keys(process.env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete process.env[key];
    for (const [key, value] of credentials) process.env[key] = value;
    if (outfile) delete require.cache[outfile];
    fs.rmSync(temporary, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
