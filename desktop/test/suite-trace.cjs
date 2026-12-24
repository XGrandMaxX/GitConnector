'use strict';

// Loaded into every process of a suite (NODE_OPTIONS --require): notes which project files and
// folders it really reads, so that a receipt depends on those and not on a guess from names.
const fs = require('fs');
const path = require('path');
const output = process.env.GC_TEST_TRACE_FILE;
if (output) {
  const plain = value => path.resolve(String(value).replace(/^\\\\\?\\/, ''));
  const under = (file, folder) => file.toLowerCase().startsWith(folder.toLowerCase() + path.sep);
  const project = path.resolve(__dirname, '..', '..');
  // A packaged run reads its engine and modules from the build under test, not from here.
  const builds = Object.keys(process.env).filter(key => /^GC_TEST_.*(?:ENGINE|MODULE|ROOT|DIR)$/.test(key) && key !== 'GC_TEST_CACHE_ROOT')
    .map(key => plain(process.env[key])).map(target => /\.c?js$/.test(target) ? path.dirname(target) : target);
  const seen = new Set(), append = fs.appendFileSync;
  let busy = false;
  const note = (kind, target) => {
    if (busy || (typeof target !== 'string' && !(target instanceof URL))) return;
    busy = true;
    try {
      const file = plain(target instanceof URL ? require('url').fileURLToPath(target) : target);
      const wanted = builds.some(folder => file === folder || under(file, folder)) ||
        (under(file, project) && !/[\\/](?:node_modules|\.git|\.cache)[\\/]/i.test(file));
      const line = `${kind} ${file}\n`;
      if (wanted && !seen.has(line)) { seen.add(line); append(output, line); }
    } catch { /* tracing never changes what a suite does; a lost trace only means it runs again */ }
    busy = false;
  };
  const wrap = (owner, names, kind) => {
    for (const name of names) {
      const original = owner[name];
      if (typeof original !== 'function') continue;
      const traced = function (target) { note(kind, target); return original.apply(this, arguments); };
      Object.defineProperties(traced, Object.getOwnPropertyDescriptors(original));
      owner[name] = traced;
    }
  };
  wrap(fs, ['readFileSync', 'readFile', 'openSync', 'open', 'createReadStream', 'copyFileSync', 'copyFile', 'cpSync', 'cp'], 'R');
  wrap(fs, ['readdirSync', 'readdir', 'opendirSync', 'opendir'], 'D');
  wrap(fs.promises, ['readFile', 'open', 'copyFile', 'cp'], 'R');
  wrap(fs.promises, ['readdir', 'opendir'], 'D');
  const extensions = require('module')._extensions;
  for (const extension of ['.js', '.json', '.cjs']) {
    const original = extensions[extension] || extensions['.js'];
    extensions[extension] = function (module, file) { note('R', file); return original.apply(this, arguments); };
  }
}
