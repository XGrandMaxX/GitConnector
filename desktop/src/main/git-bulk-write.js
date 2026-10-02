'use strict';

const fs = require('fs');
const path = require('path');
const {execFile} = require('child_process');

function probeWindowsVolume(drive) {
  if (!/^[A-Z]:$/.test(drive)) return Promise.resolve('');
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${drive}' AND DriveType=3").FileSystem`],
    {windowsHide: true, timeout: 2500, maxBuffer: 1024}, (error, stdout) => {
      resolve(error ? '' : String(stdout || '').trim().toUpperCase());
    });
  });
}

// Git documents batch as retaining fsync safety on Windows NTFS/ReFS. It flushes
// https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsyncMethod
// loose objects together instead of forcing a disk flush for every Unity asset.
// Never change repository configuration, user-chosen policies or unknown volumes.
function createBulkWritePolicy({platform = process.platform, resolveRepo = value => fs.promises.realpath(value),
  probeVolume = probeWindowsVolume, readMethod, now = Date.now} = {}) {
  const volumes = new Map();
  async function filesystem(repo) {
    const canonical = await resolveRepo(repo);
    const root = path.win32.parse(canonical).root;
    if (!/^[a-z]:\\$/i.test(root)) return '';
    const drive = root.slice(0, 2).toUpperCase();
    let entry = volumes.get(drive);
    if (!entry || entry.expires <= now()) {
      entry = {expires: now() + 5 * 60 * 1000, value: Promise.resolve().then(() => probeVolume(drive)).catch(() => '')};
      volumes.set(drive, entry);
      while (volumes.size > 16) volumes.delete(volumes.keys().next().value);
    }
    return entry.value;
  }
  return {
    async argsForStage(repo, count) {
      if (platform !== 'win32' || count < 64 || typeof readMethod !== 'function') return [];
      try {
        const [volume, configured] = await Promise.all([filesystem(repo), readMethod(repo)]);
        if (!['NTFS', 'REFS'].includes(volume) || !configured || configured.code !== 1 ||
            configured.aborted || configured.timedOut || String(configured.stderr || '').trim()) return [];
        return ['-c', 'core.fsyncMethod=batch'];
      } catch { return []; }
    },
    get size() {return volumes.size;},
  };
}

module.exports = {createBulkWritePolicy};
