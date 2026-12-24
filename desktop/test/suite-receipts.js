'use strict';

// A suite that passed is not run again until something it depends on changes: the suite
// itself, the project files it read, what those can load, the dependencies, or the
// Node/Git/Windows it ran on. GC_TEST_FRESH=1 ignores every receipt. A failure never leaves one.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const FORMAT = 2;
const MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const SOURCE_DIRS = ['scripts', 'tools', 'desktop/src', 'desktop/test', 'desktop/build'];
const SKIP_DIRS = /^(?:node_modules|stage|smoke-electron-.*)$/;
// Every suite can reach these through the runner, the bundled Git or the package manager.
const COMMON = ['desktop/package-lock.json', 'desktop/build/git-runtime.js', 'desktop/build/git-lfs-runtime.js'];
const RUNNER = /^desktop\/test\/(?:run-suite|suite-receipts|suite-trace)\.c?js$/;
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

function createReceipts(root, options = {}) {
  const directory = path.join(root, '.cache', 'suite-receipts');
  const env = options.env || process.env;
  const now = options.now || Date.now;
  let index = null;
  function files() {
    if (index) return index;
    const all = new Set(), folders = new Map();
    const walk = relative => {
      let entries; try { entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true }); } catch { return; }
      const listed = [];
      for (const entry of entries) {
        if (entry.isDirectory()) { if (!SKIP_DIRS.test(entry.name)) { listed.push(entry.name + '/'); walk(`${relative}/${entry.name}`); } }
        else if (entry.isFile()) { listed.push(entry.name); all.add(`${relative}/${entry.name}`); }
      }
      folders.set(relative, listed.sort().join('\n'));
    };
    SOURCE_DIRS.forEach(walk);
    for (const dir of ['', 'desktop/']) {
      try { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) if (e.isFile()) all.add(dir + e.name); } catch { /* absent */ }
    }
    const names = new Map(), exact = new Map();
    const add = (key, file) => names.set(key, [...(names.get(key) || []), file]);
    for (const file of all) {
      const base = path.posix.basename(file);
      add(base, file);
      if (/\.c?js$/.test(base)) add(base.replace(/\.c?js$/, ''), file);
      exact.set(file.toLowerCase(), file);
    }
    for (const folder of folders.keys()) exact.set(folder.toLowerCase(), folder);
    return (index = { all, names, exact, folders });
  }
  const stamp = file => {
    try { const s = fs.statSync(path.join(root, file)); return `${s.size}:${s.mtimeMs}:${s.ctimeMs}`; } catch { return ''; }
  };
  // Kept only while the file on disk is the same one: a long run must notice an edit.
  const kept = new Map();
  function read(file) {
    const at = stamp(file), known = kept.get(file);
    if (known && known.at === at) return known;
    const fresh = { at, bytes: fs.readFileSync(path.join(root, file)) };
    kept.set(file, fresh);
    return fresh;
  }
  /** What one file can load besides what the trace saw: a branch this run did not take. */
  function references(file) {
    if (!/\.c?js$/.test(file)) return [];
    const { all, names } = files(), known = read(file);
    if (known.references && known.index === index) return known.references;
    const found = new Set(), isTest = file.startsWith('desktop/test/');
    for (const match of known.bytes.toString('utf8').matchAll(/(['"`])([^'"`\n]{1,200})\1/g)) {
      const value = match[2].replace(/\\\\/g, '/'), target = path.posix.join(path.posix.dirname(file), value);
      if (/^\.\.?\//.test(value)) {
        for (const name of [target, `${target}.js`, `${target}.cjs`, `${target}/index.js`]) if (all.has(name)) found.add(name);
      } else if (!isTest) {
        // path.join(__dirname, 'worker.js') and the like: a file beside this one.
        if (/\.c?js$/.test(value) && all.has(target)) found.add(target);
      } else {
        // Suites build module paths from bare names. "main" and "index" are far more often
        // branch names and Git terms than modules.
        const base = path.posix.basename(value);
        if (base !== 'main' && base !== 'index') for (const name of names.get(base) || []) found.add(name);
      }
    }
    known.index = index;
    return (known.references = [...found]);
  }
  /** Files and folders a passed run read, in project terms. Packaged copies count as their source. */
  function observed(traceFile) {
    let lines; try { lines = fs.readFileSync(traceFile, 'utf8').split('\n'); } catch { return null; }
    const { names, exact, folders, all } = files(), seen = new Set(), listed = new Set();
    const prefix = path.resolve(root).toLowerCase() + path.sep;
    for (const line of lines) {
      const absolute = line.slice(2).trim(), slashed = absolute.replace(/\\/g, '/');
      if (!absolute) continue;
      const own = absolute.toLowerCase().startsWith(prefix) ? slashed.slice(prefix.length) : null;
      const direct = own && exact.get(own.toLowerCase());
      if (line[0] === 'D') { if (direct && folders.has(direct)) listed.add(direct); continue; }
      if (direct && all.has(direct)) { seen.add(direct); continue; }
      if (own && !/^(?:desktop\/(?:build\/stage|release)|\.cache)\//i.test(own)) continue;
      for (const name of names.get(path.posix.basename(slashed)) || []) if (/^(?:scripts|desktop\/src)\//.test(name)) seen.add(name);
    }
    return { files: [...seen].filter(file => !RUNNER.test(file)).sort(), folders: [...listed].sort() };
  }
  function dependencies(name, reads = { files: [], folders: [] }) {
    const suite = `desktop/test/${name}.test.js`, { all } = files();
    const seen = new Set([suite, ...COMMON, ...reads.files].filter(file => all.has(file) || file === suite)), queue = [...seen];
    while (queue.length) {
      for (const next of references(queue.pop())) {
        // Another suite named here is not executed, and release notes change with every release:
        // both count only when they were really read.
        if (seen.has(next) || next.endsWith('.test.js') || next.endsWith('.md') || RUNNER.test(next)) continue;
        seen.add(next); queue.push(next);
      }
    }
    return [...seen].sort();
  }
  const versionText = () => {
    try { return JSON.parse(read('desktop/package.json').bytes).version || ''; } catch { return ''; }
  };
  // The version number alone changes on every release and is not a behaviour change. Nor are
  // the line endings of the files that carry it: Git and npm write them differently.
  function content(file) {
    const { bytes } = read(file);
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
  function key(name, reads) {
    const overrides = variant(), inputs = dependencies(name, reads);
    if (overrides.length) for (const file of ['desktop/build/stage.js', 'desktop/test/packaged-coordination.test.js']) if (files().all.has(file)) inputs.push(file);
    return sha(JSON.stringify([FORMAT, machine, overrides, inputs.map(file => [file, content(file)]),
      reads.folders.map(folder => [folder, files().folders.get(folder) ?? null])]));
  }
  const receiptFile = name => path.join(directory, `${name}${variant().length ? '.packaged' : ''}.json`);
  return {
    dependencies,
    /** The earlier pass of exactly these inputs, or null. Anything unreadable means "run it". */
    find(name) {
      if (env.GC_TEST_FRESH === '1') return null;
      try {
        index = null;
        const saved = JSON.parse(fs.readFileSync(receiptFile(name), 'utf8'));
        const age = now() - saved.at;
        return saved.format === FORMAT && age >= 0 && age < MAX_AGE_MS && saved.key === key(name, saved.reads) ? saved : null;
      } catch { return null; }
    },
    /** The state of every project file as a suite starts. */
    begin() {
      index = null;
      return { files: new Map([...files().all].map(file => [file, stamp(file)])), folders: files().folders };
    },
    /** Records a pass, unless an input changed while the suite was running. */
    save(name, started, traceFile, summary) {
      try {
        index = null;
        const reads = observed(traceFile);
        // Every suite reads at least itself; without that the trace did not work.
        if (!reads || !reads.files.includes(`desktop/test/${name}.test.js`)) return false;
        if (dependencies(name, reads).some(file => started.files.get(file) !== stamp(file)) ||
            reads.folders.some(folder => started.folders.get(folder) !== files().folders.get(folder))) return false;
        const value = { format: FORMAT, key: key(name, reads), at: now(), reads, summary };
        fs.mkdirSync(directory, { recursive: true });
        const temporary = `${receiptFile(name)}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(value));
        fs.renameSync(temporary, receiptFile(name));
        return true;
      } catch { return false; }
    },
  };
}
module.exports = { createReceipts };
