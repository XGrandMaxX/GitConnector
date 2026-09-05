'use strict';

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { productionTree } = require('./third-party-notices');
const DESKTOP = path.resolve(__dirname, '..');

function contained(root, file) {
  const relative = path.relative(root, file);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function isProductionInput(file, roots) {
  return roots.some((root) => contained(root, file) &&
    !path.relative(root, file).split(path.sep).includes('node_modules'));
}

function bundleUpdater(stageMain) {
  const entry = path.resolve(stageMain, 'updater-runtime-entry.cjs');
  const outfile = path.resolve(stageMain, 'updater-runtime.cjs');
  if (!fs.statSync(entry).isFile()) throw new Error('The frozen updater bundle entry is missing');
  const updaterMain = require.resolve('electron-updater', { paths: [DESKTOP] });
  const httpExecutor = require.resolve('builder-util-runtime/out/httpExecutor', {
    paths: [path.dirname(updaterMain)],
  });
  const options = {
    absWorkingDir: DESKTOP,
    entryPoints: [entry], outfile,
    bundle: true, platform: 'node', format: 'cjs', target: 'node22',
    // `debug` catches absence of this optional terminal-color dependency. Do not sweep
    // in the copy installed only for development tools (not in production notices).
    external: ['electron', 'supports-color'],
    alias: { 'builder-util-runtime/out/httpExecutor': httpExecutor, 'electron-updater': updaterMain },
    minifyWhitespace: true, minifySyntax: true, minifyIdentifiers: false,
    legalComments: 'inline', charset: 'utf8', sourcemap: false,
    metafile: true, write: false, logLevel: 'silent',
  };
  // Staging is the one process allowed to read the embedded deploy credential, but
  // esbuild's native helper must not inherit it (nor a publisher credential). This is
  // a synchronous boundary; restore the environment before stage writes update-config.
  const credentials = Object.entries(process.env).filter(([key]) => /^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key));
  let result;
  for (const [key] of credentials) delete process.env[key];
  try { result = require('esbuild').buildSync(options); }
  finally { for (const [key, value] of credentials) process.env[key] = value; }
  if (result.warnings.length) {
    throw new Error('Updater bundle has unresolved build warnings: ' + result.warnings.map((warning) => warning.text).join('; '));
  }
  const allowedPackages = productionTree(DESKTOP).map((pkg) => fs.realpathSync(pkg.dir));
  for (const input of Object.keys(result.metafile.inputs)) {
    const resolved = fs.realpathSync(path.resolve(DESKTOP, input));
    if (resolved !== fs.realpathSync(entry) && !isProductionInput(resolved, allowedPackages)) {
      throw new Error(`Updater bundle contains an undeclared build input: ${input}`);
    }
  }
  const allowedExternal = new Set(['electron', 'supports-color', ...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports) {
      if (imported.external && !allowedExternal.has(imported.path)) {
        throw new Error(`Updater bundle leaves an unexpected runtime dependency: ${imported.path}`);
      }
    }
  }
  if (result.outputFiles.length !== 1 || result.outputFiles[0].path !== outfile) {
    throw new Error('Updater bundle must contain exactly one CommonJS output');
  }
  fs.writeFileSync(outfile, result.outputFiles[0].contents);
  return { outfile, bytes: result.outputFiles[0].contents.length, modules: Object.keys(result.metafile.inputs).length };
}

if (require.main === module) {
  const result = bundleUpdater(path.join(DESKTOP, 'build/stage/src/main'));
  console.log(`updater bundle: ${result.modules} modules, ${result.bytes} bytes`);
}

module.exports = { bundleUpdater, isProductionInput };
