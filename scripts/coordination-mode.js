'use strict';

// One machine-local switch shared by the desktop, workers and installed AI hooks.
// Never stored in a repository or published to teammates.
const fs = require('fs');
const os = require('os');
const path = require('path');

function createMode(directory = path.join(os.homedir(), '.gitconnector-desktop')) {
  const file = path.join(directory, 'coordination-mode.json');
  let signature = null, cached = false;
  function isOffline() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 1024) return false;
      const next = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (signature !== next) {
        const dir = fs.lstatSync(directory);
        if (!dir.isDirectory() || dir.isSymbolicLink()) return false;
        const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const opened = fs.fstatSync(fd);
          if (!opened.isFile() || opened.nlink !== 1 || opened.size > 1024) return false;
          const bytes = Buffer.alloc(1025);
          const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
          if (count > 1024) return false;
          cached = JSON.parse(bytes.subarray(0, count).toString('utf8')).offline === true;
        } finally { fs.closeSync(fd); }
        signature = next;
      }
      return cached;
    } catch { signature = null; cached = false; return false; }
  }
  function setOffline(offline) {
    if (typeof offline !== 'boolean') throw new Error('offlineMode must be a boolean');
    if (!offline && !fs.existsSync(directory)) return;
    fs.mkdirSync(directory, { recursive: true });
    const dir = fs.lstatSync(directory);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('Unsafe coordination settings directory');
    if (fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unsafe coordination settings file');
    }
    const temporary = path.join(directory, `coordination-mode.${process.pid}.${require('crypto').randomBytes(6).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(temporary, JSON.stringify({ offline }) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, file);
      signature = null;
    } finally { try { fs.unlinkSync(temporary); } catch { /* already renamed */ } }
  }
  return { isOffline, setOffline, file };
}

module.exports = { ...createMode(), createMode };
