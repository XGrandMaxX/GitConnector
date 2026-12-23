'use strict';

// A suite that passed is not run again until something it depends on changes: the suite
// itself, the project files it reaches, the dependencies, or the Node/Git/Windows it ran on.
// GC_TEST_FRESH=1 ignores every receipt. A failure never leaves one.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const FORMAT = 1;
const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const SOURCE_DIRS = ['scripts', 'tools', 'desktop/src', 'desktop/test', 'desktop/build'];
const SKIP_DIRS = /^(?:node_modules|stage|smoke-electron-.*)$/;
// Every suite can reach these through the runner, the bundled Git or the package manager.
const COMMON = ['desktop/package-lock.json', 'desktop/build/git-runtime.js', 'desktop/build/git-lfs-runtime.js'];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function createReceipts(root, options = {}) {
  const directory = path.join(root, '.cache', 'suite-receipts');
  const env = options.env || process.env;
  const now = options.now || Date.now;
  let index = null;
  function files() {
    if (index) return index;
    const all = new Set();
    const walk = relative => {
      let entries; try { entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.isDirectory()) { if (!SKIP_DIRS.test(entry.name)) walk(`${relative}/${entry.name}`); }
        else if (entry.isFile()) all.add(`${relative}/${entry.name}`);
      }
    };
    SOURCE_DIRS.forEach(walk);
    for (const dir of ['', 'desktop/']) {
      try { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) if (e.isFile()) all.add(dir + e.name); } catch { /* absent */ }
    }
    const names = new Map();
    const add = (key, file) => names.set(key, [...(names.get(key) || []), file]);
    for (const file of all) {
      const base = path.posix.basename(file);
      add(base, file);
      if (/\.c?js$/.test(base)) add(base.replace(/\.c?js$/, ''), file);
    }
    return (index = { all, names });
  }
  const text = new Map();
  const read = file => {
    if (!text.has(file)) text.set(file, fs.readFileSync(path.join(root, file)));
    return text.get(file);
  };
  /** Project files named by one file: relative requires, and file names in any string. */
  const direct = new Map();
  function references(file) {
    if (direct.has(file)) return direct.get(file);
    const found = new Set(); direct.set(file, found);
    if (!/\.c?js$/.test(file)) return found;
    const { all, names } = files(), isTest = file.startsWith('desktop/test/');
    for (const match of read(file).toString('utf8').matchAll(/(['"`])([^'"`\n]{1,200})\1/g)) {
      const value = match[2].replace(/\\\\/g, '/');
      if (/^\.\.?\//.test(value)) {
        const target = path.posix.join(path.posix.dirname(file), value);
        const hit = [target, `${target}.js`, `${target}.cjs`, `${target}/index.js`].filter(name => all.has(name));
        if (hit.length) { hit.forEach(name => found.add(name)); continue; }
      }
      const base = path.posix.basename(value);
      // "main" and "index" are branch names and Git terms far more often than modules.
      if (base === 'main' || base === 'index') continue;
      // Suites build module paths from bare names; application code names files in full.
      if (isTest || /\.[a-z]+$/i.test(base)) for (const name of names.get(base) || []) found.add(name);
    }
    return found;
  }
  function dependencies(name) {
    const suite = `desktop/test/${name}.test.js`, seen = new Set([suite, ...COMMON.filter(file => files().all.has(file))]);
    const queue = [suite];
    const visit = file => { if (!seen.has(file)) { seen.add(file); queue.push(file); } };
    let engine = false;
    while (queue.length) {
      const file = queue.pop();
      for (const next of references(file)) {
        // Another suite named by this one is read as text, never executed: its bytes count,
        // but what it depends on does not.
        if (next.endsWith('.test.js') && next !== suite) { if (file === suite) seen.add(next); continue; }
        // Release notes change with every release. Application code only shows or names a
        // document, so it counts for the suites that name it themselves.
        if (next.endsWith('.md') && file !== suite) continue;
        visit(next);
      }
      // The coordination engine loads its own modules by computed path: one unit.
      if (!engine && file.startsWith('scripts/')) {
        engine = true;
        for (const next of files().all) if (next.startsWith('scripts/')) visit(next);
      }
    }
    return [...seen].sort();
  }
  // The version number alone changes on every release and is not a behaviour change. Nor are
  // the line endings of the files that carry it: Git and npm write them differently.
  let version = null;
  const versionText = () => version ??= (() => {
    try { return JSON.parse(read('desktop/package.json')).version || ''; } catch { return ''; }
  })();
  function content(file) {
    const bytes = read(file);
    if (!/\.(?:json|md|txt)$/.test(file) || !versionText()) return sha(bytes);
    const plain = bytes.toString('utf8').split(versionText()).join('<version>');
    return sha(/(?:^|\/)(?:package|package-lock|plugin)\.json$/.test(file) ? plain.replace(/\r\n/g, '\n') : plain);
  }
  const machine = options.machine || (() => {
    const git = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
    return [process.version, process.platform, process.arch, os.release(), String(git.stdout || '').trim()].join('|');
  })();
  /** A packaged run (GC_TEST_*_ENGINE and friends) proves different bytes than a source run. */
  const variant = () => Object.keys(env).filter(key => /^GC_TEST_.*(?:ENGINE|MODULE|ROOT|DIR)$/.test(key) && key !== 'GC_TEST_CACHE_ROOT').sort();
  function key(name) {
    const overrides = variant(), inputs = dependencies(name);
    if (overrides.length) for (const file of ['desktop/build/stage.js', 'desktop/test/packaged-coordination.test.js']) if (files().all.has(file)) inputs.push(file);
    return sha(JSON.stringify([FORMAT, machine, overrides, inputs.map(file => [file, content(file)])]));
  }
  const receiptFile = name => path.join(directory, `${name}${variant().length ? '.packaged' : ''}.json`);
  return {
    dependencies, key,
    /** The earlier pass of exactly these inputs, or null. Anything unreadable means "run it". */
    find(name) {
      if (env.GC_TEST_FRESH === '1') return null;
      try {
        const saved = JSON.parse(fs.readFileSync(receiptFile(name), 'utf8'));
        const age = now() - saved.at;
        return saved.format === FORMAT && age >= 0 && age < MAX_AGE_MS && saved.key === key(name) ? saved : null;
      } catch { return null; }
    },
    /** Records a pass, unless the inputs changed while the suite was running. */
    save(name, startedKey, summary) {
      index = null; text.clear(); direct.clear(); version = null;
      try {
        if (key(name) !== startedKey) return false;
        fs.mkdirSync(directory, { recursive: true });
        const temporary = `${receiptFile(name)}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify({ format: FORMAT, key: startedKey, at: now(), summary }));
        fs.renameSync(temporary, receiptFile(name));
        return true;
      } catch { return false; }
    },
  };
}
module.exports = { createReceipts };
