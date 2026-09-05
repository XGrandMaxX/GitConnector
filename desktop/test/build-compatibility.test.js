'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const semver = require('semver');
const pkg = require('../package.json');
const rootPkg = require('../../package.json');
const { cacheRoot } = require('../build/fix-wincodesign');

const ci = fs.readFileSync(path.resolve(__dirname, '../../.gitlab-ci.yml'), 'utf8');
assert.match(ci, /^image: node:24-bookworm\r?$/m);
assert(semver.satisfies('24.0.0', pkg.engines.node));
assert(semver.satisfies('24.0.0', rootPkg.engines.node));
for (const dependency of ['electron', 'electron-builder']) {
  const engine = require(`${dependency}/package.json`).engines.node;
  assert(semver.satisfies('24.0.0', engine), `${dependency} supports the CI runtime`);
}
assert.match(pkg.scripts.portable, /node build\/stage\.js.*electron-builder --win --x64 --dir --publish never$/);
assert(!pkg.scripts.portable.includes('electron-packager'));
assert(!pkg.devDependencies['@electron/packager']);
assert(pkg.build.files.some((entry) => entry.from === 'build/stage/src' && entry.to === 'src'));
assert.deepEqual(pkg.build.electronFuses, {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
});
const override = path.resolve(__dirname, '../../.cache/builder');
const local = path.resolve(__dirname, '../../.cache/local-app-data');
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: override, LOCALAPPDATA: local }),
  path.join(override, 'winCodeSign'));
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: `  ${override}  `, LOCALAPPDATA: local }),
  path.join(override, 'winCodeSign'));
const fallback = path.join(local, 'electron-builder', 'Cache', 'winCodeSign');
assert.equal(cacheRoot({ LOCALAPPDATA: local }), fallback);
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: ' ', LOCALAPPDATA: local }), fallback);
assert.equal(cacheRoot({ ELECTRON_BUILDER_CACHE: 'relative-cache', LOCALAPPDATA: local }), fallback);
console.log('ALL PASS: build compatibility, fuses, portable staging and cache override');
