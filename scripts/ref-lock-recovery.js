'use strict';

// Recover only an orphaned registry ref lock: a remote-tracking ref, or the one local
// registry ref the connector owns (a repository without a remote never fetches, so
// its local ref needs the same repair). Never touch an index lock, a branch, a
// working file, or a teammate's coordination claim.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const MIN_AGE_MS = 60000;
const LOCAL_REGISTRY_REF = 'refs/claude-connector/registry';
function safeRef(ref) {
  return typeof ref === 'string' && ref.length <= 512 &&
    (ref === LOCAL_REGISTRY_REF || /^refs\/remotes\/[\w.-]+\/(?:[\w.-]+\/)*[\w.-]+$/.test(ref)) &&
    !ref.includes('..') && ref.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
}
function snapshot(file) {
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 128n) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.ino !== before.ino || opened.dev !== before.dev) return null;
    const bytes = Buffer.alloc(129), count = fs.readSync(fd, bytes, 0, bytes.length, 0), data = bytes.subarray(0, count);
    const after = fs.fstatSync(fd, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs ||
        BigInt(count) !== before.size || (count && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/.test(data.toString('ascii')))) return null;
    return { id: before.dev + ':' + before.ino, size: count, mtime: Number(before.mtimeMs),
      stamp: before.mtimeNs + ':' + before.ctimeNs, hash: crypto.createHash('sha256').update(data).digest('hex') };
  } finally { fs.closeSync(fd); }
}
const same = (a, b) => a && b && a.id === b.id && a.size === b.size && a.stamp === b.stamp && a.hash === b.hash;
function powerShell(script, input, timeout) {
  if (process.platform !== 'win32') return null;
  const root = process.env.SystemRoot || 'C:\\Windows'; if (!path.isAbsolute(root)) return null;
  const executable = path.join(root, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/TOKEN|PASSWORD|SECRET|^GIT_CONFIG_|^GIT_TRACE|^GIT_CURL_VERBOSE/i.test(key)) delete env[key];
  const result = cp.spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { input: JSON.stringify(input), encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 2048, env });
  if (result.status !== 0 || result.error) return { ok: false, reason: result.error?.code === 'ETIMEDOUT' ? 'inspection-timeout' : 'inspection-unavailable' };
  try { return JSON.parse(result.stdout.trim()); } catch { return null; }
}
const QUARANTINE = String.raw`
$ErrorActionPreference='Stop'; $stream=$null
try {
  $r=ConvertFrom-Json ([Console]::In.ReadToEnd()); $active=$false; $unknown=$false
  Get-Process -Name git -ErrorAction SilentlyContinue | ForEach-Object {
    $p=$_
    try { if (-not $p.HasExited -and ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds() -le ([double]$r.mtime+2000)) { $active=$true } }
    catch { try { if (-not $p.HasExited) { $unknown=$true } } catch { $unknown=$true } }
  }
  if ($active -or $unknown) { throw 'in-use' }
  $root=[IO.Path]::GetFullPath([string]$r.root).TrimEnd('\')+'\'
  $source=[IO.Path]::GetFullPath([string]$r.source); $backup=[IO.Path]::GetFullPath([string]$r.backup)
  if (-not $source.StartsWith($root,[StringComparison]::OrdinalIgnoreCase) -or
      -not $backup.StartsWith($root+'gitconnector-ref-lock-recovery\',[StringComparison]::OrdinalIgnoreCase) -or
      -not $source.EndsWith('.lock') -or [IO.File]::Exists($backup)) { throw 'unsafe' }
  $info=Get-Item -LiteralPath $source -Force
  if (($info.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $info.Length -gt 128 -or
      ([DateTimeOffset]$info.LastWriteTimeUtc).ToUnixTimeMilliseconds() -ne [long]$r.mtime -or
      (([DateTimeOffset]::UtcNow).ToUnixTimeMilliseconds()-[long]$r.mtime) -lt 60000) { throw 'changed' }
  # Deny every other reader/writer while retaining the right to rename the file.
  $stream=[IO.File]::Open($source,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Delete)
  $sha=[Security.Cryptography.SHA256]::Create()
  try { $hash=([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
  if ($hash -ne [string]$r.hash) { throw 'changed' }
  [IO.File]::Move($source,$backup)
  @{ok=$true} | ConvertTo-Json -Compress
} catch { @{ok=$false;reason='busy-or-changed'} | ConvertTo-Json -Compress }
finally { if ($null -ne $stream) { $stream.Dispose() } }
`;
function recoverRegistryRefLock(repo, ref, options = {}) {
  const no = reason => ({ ok: false, reason });
  if (!safeRef(ref)) return no('unsafe-ref');
  if (process.platform !== 'win32' && !options.processProbe) return no('unsupported');
  try {
    const util = require('./util'), run = options.runGit || util.runGit;
    // Leave time for the fresh server retry. A repair alone never verifies locks.
    const budget = Math.min(6500, util.remainingGitTimeMs() - 1000);
    if (budget < 1500) return no('time-budget');
    const deadline = Date.now() + budget;
    const nativeTimeout = () => Math.min(4000, Math.floor(deadline - Date.now()));
    const located = run(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo, timeoutMs: 1500, maxBuffer: 8192 });
    if (!located.ok || !path.isAbsolute(located.stdout)) return no('unavailable');
    const root = fs.realpathSync(located.stdout), parts = (ref + '.lock').split('/'); let file = root;
    for (let i = 0; i < parts.length; i++) {
      file = path.join(file, parts[i]); const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory())) return no('unsafe-path');
    }
    const first = snapshot(file), now = options.now || Date.now;
    if (!first) return no('unsafe-file');
    if (now() - first.mtime < MIN_AGE_MS) return no('fresh');
    // The production process probe runs inside QUARANTINE immediately before
    // exclusive access. One native helper avoids two slow PowerShell startups.
    if (options.processProbe) {
      const processes = options.processProbe(first);
      if (!processes?.ok) return no(processes?.reason || 'inspection-unavailable');
      if (processes.active) return no('in-use');
    }
    (options.wait || (() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)))();
    if (!same(first, snapshot(file))) return no('changed');
    const directory = path.join(root, 'gitconnector-ref-lock-recovery');
    try { fs.mkdirSync(directory, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    if (!fs.lstatSync(directory).isDirectory() || fs.lstatSync(directory).isSymbolicLink() || fs.realpathSync(directory) !== directory) return no('unsafe-path');
    const backup = path.join(directory, crypto.createHash('sha256').update(ref).digest('hex').slice(0, 24) + '-' + crypto.randomBytes(8).toString('hex') + '.backup');
    const move = options.quarantine || (value => nativeTimeout() >= 500 ? powerShell(QUARANTINE, value, nativeTimeout()) : null);
    const moved = move({ root, source: file, backup, hash: first.hash, mtime: first.mtime });
    if (moved?.ok !== true) return no(moved?.reason || 'in-use');
    const after = snapshot(backup);
    if (!after || after.id !== first.id || after.size !== first.size || after.hash !== first.hash) {
      // Create-only restoration cannot replace a newer Git lock.
      try { fs.linkSync(backup, file); fs.unlinkSync(backup); } catch {}
      return no('changed');
    }
    return { ok: true, reason: 'orphan-quarantined', backup };
  } catch { return no('unavailable'); }
}
module.exports = { recoverRegistryRefLock, safeRef, MIN_AGE_MS, LOCAL_REGISTRY_REF };
