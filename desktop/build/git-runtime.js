'use strict';

// Reviewed vendor binary: exact official archive + pinned launcher/native hashes.
// The archive is never a Git source file. All upstream licences remain in the package.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const release = require('../src/main/git-runtime-release.json');
const desktop = path.resolve(__dirname, '..');
const cache = path.resolve(desktop, '..', '.cache');
const target = path.join(__dirname, 'git-runtime');
const marker = 'gitconnector-vendor.json';

async function hash(file) {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
async function inventory(directory) {
  const files = [];
  let totalBytes = 0;
  async function walk(folder) {
    for (const entry of await fsp.readdir(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        const relative = path.relative(directory, file).replace(/\\/g, '/');
        const bytes = (await fsp.stat(file)).size;
        totalBytes += bytes;
        if (files.length >= 1000 || totalBytes > 160 * 1024 * 1024) throw new Error('Vendor runtime inventory exceeds its reviewed budget.');
        files.push({ path: relative, bytes, sha256: await hash(file) });
      } else throw new Error('Vendor archive contains a non-regular entry.');
    }
  }
  await walk(directory);
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
async function build() {
  if (process.platform !== 'win32') throw new Error('The Windows Git runtime must be prepared on Windows.');
  if (!/^MinGit-[0-9.]+-64-bit\.zip$/.test(release.archive) ||
      release.url !== `https://github.com/git-for-windows/git/releases/download/v${release.version}/${release.archive}` ||
      !/^[a-f0-9]{64}$/.test(release.sha256)) throw new Error('Invalid official Git runtime pin.');
  await fsp.mkdir(cache, { recursive: true });
  const archive = path.join(cache, release.archive);
  if (!fs.existsSync(archive)) {
    const temporary = archive + '.download-' + crypto.randomUUID();
    try {
      const response = await fetch(release.url, { signal: AbortSignal.timeout(120000) });
      if (!response.ok || !response.body) throw new Error('Official Git runtime download failed.');
      let bytes = 0;
      const output = await fsp.open(temporary, 'wx');
      try {
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > 64 * 1024 * 1024) throw new Error('Git runtime archive exceeds its reviewed size budget.');
          let offset = 0;
          while (offset < chunk.length) {
            const written = await output.write(chunk, offset, chunk.length - offset);
            if (!written.bytesWritten) throw new Error('Git runtime archive write failed.');
            offset += written.bytesWritten;
          }
        }
      } finally { await output.close(); }
      if (await hash(temporary) !== release.sha256) throw new Error('Official Git runtime archive checksum mismatch.');
      await fsp.rename(temporary, archive);
    } finally { await fsp.rm(temporary, { force: true }); }
  }
  const archiveStat = await fsp.lstat(archive);
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.size > 64 * 1024 * 1024 ||
      await hash(archive) !== release.sha256) {
    throw new Error('Cached Git runtime archive checksum mismatch.');
  }
  const temporary = await fsp.mkdtemp(path.join(cache, 'git-runtime-build-'));
  try {
    const extracted = path.join(temporary, 'git');
    const quote = value => "'" + value.replace(/'/g, "''") + "'";
    execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath ${quote(archive)} -DestinationPath ${quote(extracted)} -ErrorAction Stop`],
    { windowsHide: true, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
    const files = await inventory(extracted);
    if (files.length > 1000 || files.reduce((sum, file) => sum + file.bytes, 0) > 160 * 1024 * 1024 ||
        !files.some(file => file.path === 'LICENSE.txt')) throw new Error('Unexpected vendor runtime inventory.');
    for (const [relative, expected] of Object.entries(release.executables)) {
      const actual = files.find(file => file.path === relative);
      if (!actual || actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256) throw new Error('Pinned Git executable checksum mismatch.');
    }
    const version = execFileSync(path.join(extracted, 'cmd', 'git.exe'), ['--version'], {
      windowsHide: true, timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (version !== 'git version ' + release.version) throw new Error('Bundled Git version mismatch.');
    if (fs.existsSync(target)) {
      // Only an exact, previously generated vendor tree may be replaced.
      if ((await fsp.lstat(target)).isSymbolicLink() || await fsp.realpath(target) !== path.resolve(target)) throw new Error('Unsafe vendor build target.');
      const previous = JSON.parse(await fsp.readFile(path.join(target, marker), 'utf8'));
      const actual = (await inventory(target)).filter(file => file.path !== marker);
      if (previous.kind !== 'gitconnector-official-git' || JSON.stringify(actual) !== JSON.stringify(previous.files)) throw new Error('Vendor build target has unrelated or modified files.');
      if (path.dirname(path.resolve(target)) !== path.resolve(__dirname)) throw new Error('Unsafe vendor replacement.');
      await fsp.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
    }
    await fsp.writeFile(path.join(extracted, marker), JSON.stringify({ kind: 'gitconnector-official-git', version: release.version, archiveSha256: release.sha256, files }, null, 2) + '\n');
    await fsp.rename(extracted, target);
    console.log(`Bundled Git ${release.version}: official archive verified; ${files.length} vendor files; licences preserved.`);
  } finally {
    if (path.dirname(path.resolve(temporary)) !== cache || !path.basename(temporary).startsWith('git-runtime-build-')) throw new Error('Unsafe vendor fixture cleanup.');
    await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}
module.exports = { build, inventory };
if (require.main === module) build().catch(() => { console.error('Git runtime preparation failed; no installer may be published.'); process.exitCode = 1; });
