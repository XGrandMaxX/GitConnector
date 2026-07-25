'use strict';

/**
 * Delivery: publish a folder of the repository to a plain destination directory.
 *
 * The destination is whatever path the client's Google Drive folder is on this machine -
 * a Drive for Desktop letter, a synced folder, a network share. Deliberately a folder and
 * not the Drive API: an API means an OAuth client secret shipped inside the app and a token
 * on disk, to do something Windows already does. A folder works today, works offline, and
 * the person can see exactly what was written.
 *
 * WHAT IS DELIVERED, AND WHY IT IS NOT "WHATEVER IS ON DISK"
 * ---------------------------------------------------------
 * A delivery names a commit. The whole point of the manifest is that the auditor can say
 * "the mirror holds exactly commit X" - which is only true if the export came from a
 * checkout that IS commit X. So a delivery refuses to run while the delivered folder has
 * uncommitted changes: otherwise somebody's half-finished experiment ships as an official
 * hand-over, and there is no way afterwards to prove what was in it.
 *
 * WHY THE PLAN COMES FROM GIT AND NOT FROM COMPARING FILES
 * -------------------------------------------------------
 * The folder is 377 MB across ~3000 files. Hashing that on both sides every day to find the
 * handful that moved is minutes of disk for an answer git already has: git knows the blob id
 * of every tracked file. The previous delivery leaves its own file list behind, so the diff
 * is two maps compared in memory - instant, and exact.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MANIFEST_JSON = '_sync.json';
const MANIFEST_TXT = '_SYNC.txt';

function git(repo, args, opts = {}) {
  return execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts,
  });
}

/** ISO-8601 WITH the offset. A hand-over is judged by date; a naked local time is an argument. */
function isoWithOffset(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) +
    sign + p(off / 60) + ':' + p(off % 60);
}

/** Every tracked file under `prefix` at `commit`, as path -> blob id. */
function treeAt(repo, commit, prefix) {
  const out = new Map();
  let raw = '';
  try {
    // The plain form, not --format=: that flag needs git 2.36 and this has to work on
    // whatever the teammate with the oldest install happens to have.
    //   <mode> SP <type> SP <sha> TAB <path> NUL
    raw = git(repo, ['ls-tree', '-r', '-z', commit, '--', prefix]);
  } catch {
    return out;
  }
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const bits = rec.slice(0, tab).split(' ');
    const sha = bits[2];
    const p = rec.slice(tab + 1);
    if (sha && p && bits[1] === 'blob') out.set(p, sha);
  }
  return out;
}

/** What the last delivery left behind, or an empty record. */
function readManifest(dest) {
  try {
    const raw = fs.readFileSync(path.join(dest, MANIFEST_JSON), 'utf8');
    const j = JSON.parse(raw);
    return { commit: j.commit || '', files: j.files && typeof j.files === 'object' ? j.files : {} };
  } catch {
    return { commit: '', files: {} };
  }
}

/** Uncommitted work under the delivered folder - the one thing that makes a delivery a lie. */
function dirty(repo, prefix) {
  let raw = '';
  try {
    raw = git(repo, ['status', '--porcelain', '--untracked-files=all', '--', prefix]);
  } catch {
    return [];
  }
  return raw.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.replace(/^\S+\s+/, ''));
}

/**
 * What this delivery would do, without doing any of it.
 *
 * `remove` is deliberately real: a mirror that only ever adds keeps showing assets that were
 * deleted months ago, and the client goes on "integrating" work that no longer exists. It is
 * still reported before anything happens, because deleting from someone else's Drive is not
 * something to do quietly.
 */
function plan(repo, { commit = 'HEAD', prefix = 'Assets/_Project', dest } = {}) {
  if (!dest) return { ok: false, error: 'no destination folder is set' };
  const head = git(repo, ['rev-parse', commit]).trim();
  const now = treeAt(repo, head, prefix);
  if (!now.size) return { ok: false, error: `nothing is tracked under ${prefix} at ${commit}` };

  const prev = readManifest(dest);
  const add = []; const change = []; let unchanged = 0;
  for (const [p, sha] of now) {
    const was = prev.files[p];
    if (!was) add.push(p);
    else if (was !== sha) change.push(p);
    else unchanged++;
  }
  const remove = Object.keys(prev.files).filter((p) => !now.has(p));

  // A file the previous delivery listed but that is missing from the destination has to be
  // written again - somebody deleted it there, or a sync half-finished.
  for (const p of [...now.keys()]) {
    if (add.includes(p) || change.includes(p)) continue;
    if (!fs.existsSync(path.join(dest, relTo(prefix, p)))) { change.push(p); unchanged--; }
  }

  return {
    ok: true,
    commit: head,
    commitShort: head.slice(0, 8),
    commitDate: git(repo, ['show', '-s', '--format=%cI', head]).trim(),
    subject: git(repo, ['show', '-s', '--format=%s', head]).trim(),
    branch: (() => { try { return git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); } catch { return ''; } })(),
    previousCommit: prev.commit,
    add, change, remove, unchanged,
    total: now.size,
    dirty: dirty(repo, prefix),
  };
}

/** Path inside the destination: the delivered folder becomes the destination root. */
function relTo(prefix, p) {
  const pre = prefix.replace(/\/+$/, '') + '/';
  return p.startsWith(pre) ? p.slice(pre.length) : p;
}

/**
 * Do it. Copies from the working tree rather than extracting blobs: the tree is verified
 * clean first, so the file on disk IS the blob, and a file copy is far cheaper than piping
 * 377 MB through git.
 */
function run(repo, { commit = 'HEAD', prefix = 'Assets/_Project', dest, allowDelete = true } = {}) {
  const p = plan(repo, { commit, prefix, dest });
  if (!p.ok) return p;
  if (p.dirty.length) {
    return { ok: false, error: 'uncommitted', dirty: p.dirty,
      message: `${p.dirty.length} file(s) under ${prefix} are not committed. A delivery names a ` +
        'commit, so it has to be made from one - commit or stash them first.' };
  }

  const now = treeAt(repo, p.commit, prefix);
  const written = [];
  const failed = [];
  for (const rel of [...p.add, ...p.change]) {
    const from = path.join(repo, rel);
    const to = path.join(dest, relTo(prefix, rel));
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true }); // folders appear as the tree needs them
      fs.copyFileSync(from, to);
      written.push(rel);
    } catch (e) {
      failed.push({ path: rel, error: String((e && e.message) || e) });
    }
  }

  const deleted = [];
  if (allowDelete) {
    for (const rel of p.remove) {
      const to = path.join(dest, relTo(prefix, rel));
      try { fs.rmSync(to, { force: true }); deleted.push(rel); } catch { /* already gone */ }
    }
    pruneEmpty(dest);
  }

  const files = {};
  for (const [k, v] of now) files[k] = v;
  const exportedAt = isoWithOffset(new Date());
  const manifest = {
    commit: p.commit, commitShort: p.commitShort, commitDate: p.commitDate,
    branch: p.branch, subject: p.subject, exportedAt, prefix, fileCount: now.size, files,
  };
  try {
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, MANIFEST_JSON), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(dest, MANIFEST_TXT), humanManifest(repo, manifest));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), written: written.length };
  }

  return { ok: true, commit: p.commit, commitShort: p.commitShort, commitDate: p.commitDate,
    exportedAt, written: written.length, deleted: deleted.length, unchanged: p.unchanged,
    total: now.size, failed };
}

/** The file the auditor actually reads. */
function humanManifest(repo, m) {
  let log = '';
  try {
    log = git(repo, ['log', '-10', '--format=  %ad  %s', '--date=short', m.commit]);
  } catch { /* a shallow clone has no history to quote */ }
  return [
    'СОСТОЯНИЕ ПАПКИ _Project',
    '',
    `Здесь лежит ровно то, что вошло в коммит  ${m.commitShort}`,
    `Дата этого коммита:                       ${m.commitDate}`,
    `Ветка:                                    ${m.branch}`,
    `Выгружено на диск:                        ${m.exportedAt}`,
    `Файлов:                                   ${m.fileCount}`,
    '',
    'Всё, что сдано ПОСЛЕ даты коммита выше, в эту папку ещё не доехало -',
    'это не значит, что оно не сделано или не внедрено.',
    '',
    'Последние коммиты, вошедшие сюда:',
    log.trimEnd(),
    '',
    'Файл создаётся автоматически при выгрузке. Править его руками бессмысленно.',
    '',
  ].join('\r\n'); // CRLF: this is opened in Notepad on Windows more often than anywhere else
}

/** Folders left empty by a deletion. A mirror with hollow folders reads as a broken export. */
function pruneEmpty(dir, depth = 0) {
  if (depth > 40) return false;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (e.isDirectory()) pruneEmpty(path.join(dir, e.name), depth + 1);
  }
  try {
    if (depth > 0 && fs.readdirSync(dir).length === 0) { fs.rmdirSync(dir); return true; }
  } catch { /* in use, or gone already */ }
  return false;
}

module.exports = { plan, run, treeAt, readManifest, isoWithOffset, MANIFEST_JSON, MANIFEST_TXT };
