'use strict';

const {execFile} = require('child_process');
const path = require('path');
const POLL_MS = 5000;
const STALE_MS = 12000;
// Raw cumulative 100 ns counters avoid the integer-rounded latency fields in WMI's
// formatted classes. Two fresh samples are essential; bytes/sec alone is not saturation.
function measure(previous, current) {
  try {
    const elapsed = BigInt(current.timestamp) - BigInt(previous.timestamp);
    const idle = BigInt(current.idle) - BigInt(previous.idle);
    if (elapsed <= 0n || idle < 0n || idle > elapsed * 105n / 100n) return null;
    return {busy: Math.max(0, Math.min(100, 100 - Number(idle * 10000n / elapsed) / 100)),
      queue: Math.max(0, Number(current.queue) || 0)};
  } catch { return null; }
}
function driveOf(repo, platform = process.platform) {
  if (platform !== 'win32' || typeof repo !== 'string') return null;
  const match = /^([a-z]):[\\/]/i.exec(repo);
  return match ? match[1].toUpperCase() + ':' : null;
}
const script = String.raw`
$ErrorActionPreference='Stop'
$rows=Get-CimInstance Win32_PerfRawData_PerfDisk_PhysicalDisk -OperationTimeoutSec 2
$out=@()
foreach($row in $rows){
  foreach($match in [regex]::Matches($row.Name,'(?i)(?<![a-z])[a-z]:')){
    $out+=@{drive=$match.Value.ToUpperInvariant(); idle=[string]$row.PercentIdleTime; timestamp=[string]$row.Timestamp_Sys100NS; queue=[double]$row.CurrentDiskQueueLength}
  }
}
ConvertTo-Json -InputObject @($out) -Compress
`;
function probe() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = {...process.env};
  for (const key of Object.keys(env)) if (/^GITLAB_DIST_(?:READ_)?TOKEN$/i.test(key)) delete env[key];
  return new Promise(resolve => {
    execFile(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      {env, windowsHide: true, timeout: 6500, maxBuffer: 32 * 1024}, (error, stdout) => {
        if (error) return resolve([]); // unavailable counters are not proof of a busy disk
        try {
          const rows = JSON.parse(stdout);
          resolve(Array.isArray(rows) ? rows.filter(row => /^[A-Z]:$/.test(row.drive) &&
            /^\d{1,25}$/.test(row.idle) && /^\d{1,25}$/.test(row.timestamp)).slice(0,26) : []);
        } catch { resolve([]); }
      });
  });
}
function createSampler({read = probe, now = Date.now} = {}) {
  const last = new Map(), states = new Map();
  let pending = null, generation = 0;
  return {
    sample() {
      if (pending) return pending;
      const epoch = generation;
      pending = Promise.resolve().then(read).catch(() => []).then(rows => {
        if (epoch !== generation) return;
        const at = now(), present = new Set();
        for (const row of rows) {
          if (!/^[A-Z]:$/.test(row.drive)) continue;
          present.add(row.drive);
          const prior = last.get(row.drive), value = prior && at - prior.at <= STALE_MS ? measure(prior.row, row) : null;
          const priorState = states.get(row.drive);
          states.set(row.drive, {at, busy: value?.busy ?? null, queue: value?.queue ?? 0,
            streak: value && value.busy >= 85 && value.queue >= 1 ? (priorState?.streak || 0) + 1 : 0});
          last.set(row.drive, {at, row});
        }
        for (const drive of last.keys()) if (!present.has(drive)) {last.delete(drive); states.delete(drive);}
      }).finally(() => {pending = null;});
      return pending;
    },
    pressure(drive) {
      const value = states.get(drive);
      return value && now() - value.at <= STALE_MS && value.streak >= 2 ?
        {drive, busyPercent: Math.round(value.busy), queue: value.queue} : null;
    },
    clear() {generation++; last.clear(); states.clear();},
  };
}
module.exports = {createSampler, measure, driveOf, POLL_MS, STALE_MS};
