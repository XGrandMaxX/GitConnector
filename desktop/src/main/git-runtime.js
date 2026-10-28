'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const release = require('./git-runtime-release.json');
const commands = new WeakMap();
function gitCommand(env = process.env) { return commands.get(env) || 'git'; }

// Installed Windows builds own their Git version. Never edit the system installation,
// registry, user's Git configuration or credentials. Development keeps using PATH.
function activateBundledGit({ packaged = false, platform = process.platform,
  architecture = process.arch, resourcesPath = process.resourcesPath,
  env = process.env, expected = release } = {}) {
  if (!packaged || platform !== 'win32') return { bundled: false };
  if (architecture !== expected.architecture) throw new Error('Unsupported bundled Git architecture.');
  if (!resourcesPath || !path.isAbsolute(resourcesPath)) throw new Error('Bundled Git resources are unavailable.');
  const root = path.join(resourcesPath, 'git');
  let canonical;
  try {
    if (!expected.executables || Object.keys(expected.executables).sort().join('|') !==
        'cmd/git.exe|ucrt64/bin/git.exe') throw new Error('incomplete executable pins');
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('unsafe root');
    canonical = fs.realpathSync(root);
    for (const [relative, record] of Object.entries(expected.executables)) {
      if (!/^(?:cmd|ucrt64\/bin)\/git\.exe$/.test(relative) ||
          !Number.isSafeInteger(record.bytes) || record.bytes <= 0 || record.bytes > 16 * 1024 * 1024 ||
          !/^[a-f0-9]{64}$/.test(record.sha256)) throw new Error('invalid pinned executable');
      const file = path.join(root, relative), stat = fs.lstatSync(file);
      const actual = fs.realpathSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== record.bytes ||
          !actual.toLowerCase().startsWith((canonical + path.sep).toLowerCase()) ||
          crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== record.sha256) {
        throw new Error('executable integrity mismatch');
      }
    }
    if (!fs.statSync(path.join(root, 'ucrt64', 'libexec', 'git-core')).isDirectory() ||
        !fs.statSync(path.join(root, 'LICENSE.txt')).isFile()) throw new Error('incomplete runtime');
  } catch {
    // Do not expose installation paths or silently return to the known-failing system Git.
    throw new Error('Bundled Git is missing or damaged. Reinstall GitConnector to restore it.');
  }
  const key = Object.keys(env).find(name => /^path$/i.test(name)) || 'PATH';
  const commandDirectory = path.join(root, 'cmd');
  env[key] = commandDirectory + path.delimiter + (env[key] || '');
  env.GIT_EXEC_PATH = path.join(root, 'ucrt64', 'libexec', 'git-core');
  // Keep the path which passed integrity validation, rather than resolving PATH
  // afresh for every model read. Helpers can modify their environment independently.
  commands.set(env, path.join(commandDirectory, 'git.exe'));
  return { bundled: true, version: expected.version, commandDirectory };
}

module.exports = { activateBundledGit, gitCommand };
