'use strict';

/**
 * Verifies (and repairs) electron-builder's winCodeSign cache before a build.
 *
 * WHY THIS EXISTS: this project spent a long time believing electron-builder simply
 * did not work on Windows, because it failed with "Cannot create symbolic link".
 * That was never an incompatibility - it was a HALF-DOWNLOADED cache. The winCodeSign
 * archive contains macOS symlinks; when extraction is interrupted (or runs without
 * the privilege to create links) the cache is left in a broken state, and every later
 * build reports the same misleading symlink error instead of "your cache is corrupt".
 *
 * So: detect a broken cache, delete it, and let electron-builder fetch it cleanly.
 * Idempotent and cheap - a healthy cache exits in milliseconds.
 *
 * Run: node build/fix-wincodesign.js  (wired as the `prebuild` npm script)
 */

const fs = require('fs');
const path = require('path');

const CACHE_ROOT = path.join(
  process.env.LOCALAPPDATA || path.join(require('os').homedir(), 'AppData', 'Local'),
  'electron-builder',
  'Cache',
  'winCodeSign'
);

// Probe for real FILES with real content rather than counting entries: a broken cache
// typically still has the directory tree, with zero-byte husks where files should be.
const PROBES = [
  { rel: path.join('windows-10', 'x64', 'signtool.exe'), minBytes: 10 * 1024 },
  { rel: path.join('darwin', '10.12', 'lib', 'libcrypto.1.0.0.dylib'), minBytes: 100 * 1024 },
];

function versionDirs() {
  try {
    return fs
      .readdirSync(CACHE_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith('winCodeSign-'))
      .map((e) => path.join(CACHE_ROOT, e.name));
  } catch {
    return [];
  }
}

function inspect(dir) {
  const bad = [];
  for (const p of PROBES) {
    const full = path.join(dir, p.rel);
    let size = -1;
    try {
      size = fs.statSync(full).size;
    } catch {
      /* missing */
    }
    if (size < p.minBytes) bad.push(`${p.rel} (${size < 0 ? 'missing' : size + ' bytes'})`);
  }
  return bad;
}

function main() {
  const dirs = versionDirs();
  if (!dirs.length) {
    console.log('winCodeSign: no cache yet - electron-builder will download it on first build.');
    return;
  }
  let repaired = 0;
  for (const dir of dirs) {
    const bad = inspect(dir);
    if (!bad.length) {
      console.log(`winCodeSign: cache OK (${path.basename(dir)})`);
      continue;
    }
    console.log(`winCodeSign: cache looks broken (${path.basename(dir)}): ${bad.join(', ')}`);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log('winCodeSign: removed the broken cache - it will be re-downloaded.');
      repaired++;
    } catch (err) {
      console.error(
        'winCodeSign: could not remove the broken cache: ' + err.message + '\n' +
          'Delete this folder by hand and build again:\n  ' + dir
      );
      process.exit(1);
    }
  }
  if (repaired) {
    console.log(
      'NOTE: the next build downloads ~130 MB once. If it fails again with\n' +
        '"Cannot create symbolic link", enable Windows Developer Mode\n' +
        '(Settings > Update & Security > For developers) or run the build once as admin.'
    );
  }
}

main();
