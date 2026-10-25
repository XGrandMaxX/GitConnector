'use strict';

/**
 * Files kept out of the way without being thrown away.
 *
 * THE CASE THIS IS FOR, in the words it was asked in: CLAUDE.md and AGENTS.md sit in the
 * project, both machines already have them - they were sent over Telegram - and there is no
 * reason to put them in the repository. But they are not disposable either: Discard would
 * delete them from disk, which is the one outcome that must never happen. They should simply
 * stop appearing, stop being staged, and stay retrievable.
 *
 * WHERE THE LIST LIVES. `.git/gitconnector-hidden.json`. Inside the repository, because that
 * is what the list is about, and inside `.git`, because nothing there is ever committed or
 * seen by anybody else. It survives the app's settings being reset and does not travel to a
 * teammate who does not want it.
 *
 * TWO STRENGTHS, AND THE DIFFERENCE MATTERS.
 *
 * An UNTRACKED file is hidden by git itself, through `.git/info/exclude` - the local twin of
 * .gitignore, private to this machine and committed nowhere. From then on git does not list
 * it, and `git add .` in a terminal cannot pick it up either. That is the real thing, not a
 * filter in one window.
 *
 * A TRACKED file cannot be hidden that way: an exclude rule has no effect on a file already
 * in the repository, which is exactly the "ban that does not ban" this was asked to avoid. It
 * is hidden in the app - filtered out of the list, refused by staging and by discard - and
 * the honest answer is said out loud: it is already in the repository, and only untracking it
 * (the .gitignore route below) takes it out. `--skip-worktree` would make git play along, and
 * is deliberately not used: it makes the next pull that touches the file fail with a message
 * about local changes that are nowhere to be seen.
 *
 * WHY NOT A STASH. A stash takes the work off disk. The whole point here is that the file
 * keeps sitting where it is, being used, and only stops being offered to the repository.
 */

const fs = require('fs');
const path = require('path');
const { normalizeRepoRelative, resolveRepoRelative, readRepoFile, writeRepoFileAtomic } = require('./ipc-security');

const MARK = '# gitconnector: hidden files (local only, not committed)';

// Hidden filtering is on the hottest status path. The Git directory of an open checkout is
// stable, while resolving it through `git rev-parse` for every Stage and again for its status
// refresh starts two needless git.exe processes on Windows. Keep a small, validated cache;
// the existence check handles a removed checkout and the bound prevents a long session from
// retaining every repository ever opened.
const gitDirCache = new Map();
const MAX_GIT_DIR_CACHE = 64;
async function gitDirOf(repo, out) {
  const key = path.resolve(repo);
  const cached = gitDirCache.get(key);
  if (cached && fs.existsSync(cached)) return cached;
  if (cached) gitDirCache.delete(key);
  const gitDir = await out(repo, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return gitDir;
  gitDirCache.set(key, gitDir);
  while (gitDirCache.size > MAX_GIT_DIR_CACHE) {
    gitDirCache.delete(gitDirCache.keys().next().value);
  }
  return gitDir;
}

function listFile(gitDir) {
  return path.join(gitDir, 'gitconnector-hidden.json');
}

function readList(gitDir) {
  try {
    const read = readRepoFile(gitDir, 'gitconnector-hidden.json', { max: 1024 * 1024 });
    if (read.tooBig) throw metadataFailure();
    const j = JSON.parse(read.buffer.toString('utf8'));
    if (!j || !Array.isArray(j.paths) || !j.paths.every(p => typeof p === 'string' && p)) throw metadataFailure();
    return j.paths.map(normalizeRepoRelative);
  } catch (error) {
    if (['NOT_FOUND', 'ENOENT'].includes(error.code)) return []; // No local policy has been created yet.
    throw metadataFailure();
  }
}

function metadataFailure() {
  const error = new Error('Hidden-file metadata could not be verified. Stage and Discard are paused; restore the local hidden-file list before retrying.');
  error.code = 'HIDDEN_METADATA_UNAVAILABLE';
  return error;
}

function safePaths(repo, values, { checkFilesystem = true } = {}) {
  return (values || []).filter(Boolean).map((value) => {
    const relative = normalizeRepoRelative(value);
    if (checkFilesystem) resolveRepoRelative(repo, relative, { mustExist: false });
    return relative;
  });
}

function safeStoredPaths(repo, values) {
  // Keep a remembered path protected even when its current leaf becomes missing
  // or unsafe. Never erase policy entries as a side effect of hiding another file.
  return (values || []).map(normalizeRepoRelative);
}

function literalPathspec(value) {
  return `:(literal)${value}`;
}

function writeList(gitDir, paths) {
  const uniq = [...new Set(paths)].sort();
  writeRepoFileAtomic(gitDir, 'gitconnector-hidden.json', JSON.stringify({ paths: uniq }, null, 2) + '\n');
  return uniq;
}

/**
 * One line per path in `.git/info/exclude`, under a mark so it is obvious who wrote them and
 * a person can undo the lot by hand. Rewritten wholesale from our own list, so removing a
 * path here removes its line, and a rule somebody added themselves is left alone.
 */
function syncExclude(gitDir, excludePaths) {
  let raw = '';
  try {
    const read = readRepoFile(gitDir, 'info/exclude', { max: 1024 * 1024 });
    if (read.tooBig) return;
    raw = read.buffer.toString('utf8');
  } catch (error) {
    if (!['NOT_FOUND', 'ENOENT'].includes(error.code)) return;
  }
  const lines = raw.split(/\r?\n/);
  const start = lines.indexOf(MARK);
  let before = lines;
  let after = [];
  if (start >= 0) {
    // Our block runs to the next blank line or the end - everything we wrote, nothing else.
    let end = start + 1;
    while (end < lines.length && lines[end].trim() !== '') end++;
    before = lines.slice(0, start);
    after = lines.slice(end);
  }
  const block = excludePaths.length ? [MARK, ...excludePaths.map(ignorePatternFor)] : [];
  const outLines = [...before, ...block, ...after];
  // Collapse the runs of blank lines that repeated editing would otherwise leave behind.
  const text = outLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  try {
    fs.mkdirSync(resolveRepoRelative(gitDir, 'info'), { recursive: true });
    writeRepoFileAtomic(gitDir, 'info/exclude', text.endsWith('\n') || text === '' ? text : text + '\n');
  } catch { /* the app-level filter still holds */ }
}

function ignorePatternFor(p) {
  return '/' + p.split('/').map((seg) => seg.replace(/([[\]*?!\\#])/g, '\\$1')).join('/');
}

/** Which of these paths does git already have? Those cannot be hidden by an exclude rule. */
async function trackedAmong(repo, paths, out) {
  if (!paths.length) return new Set();
  const raw = await out(repo, ['ls-files', '-z', '--', ...paths.map(literalPathspec)]);
  return new Set((raw || '').split('\0').filter(Boolean));
}

/** The current list, and nothing else - callers use it to filter. */
async function list(repo, out) {
  const gitDir = await gitDirOf(repo, out);
  if (!gitDir) throw metadataFailure();
  // A hand-edited/corrupt metadata file must not turn later read/remove calls into a path
  // capability. Keep unsafe rows out of every caller rather than trusting the JSON store.
  return readList(gitDir);
}

async function hide(repo, paths, out) {
  const gitDir = await gitDirOf(repo, out);
  if (!gitDir) return { ok: false, error: 'not a git repository' };
  const want = safePaths(repo, paths);
  const next = writeList(gitDir, [...safeStoredPaths(repo, readList(gitDir)), ...want]);
  const tracked = await trackedAmong(repo, next, out);
  syncExclude(gitDir, next.filter((p) => !tracked.has(p)));
  return {
    ok: true,
    hidden: next,
    // Named so the window can say the true thing rather than a comfortable one.
    alreadyTracked: want.filter((p) => tracked.has(p)),
  };
}

async function unhide(repo, paths, out) {
  const gitDir = await gitDirOf(repo, out);
  if (!gitDir) return { ok: false, error: 'not a git repository' };
  const drop = new Set(safePaths(repo, paths, { checkFilesystem: false }));
  const next = writeList(gitDir, safeStoredPaths(repo, readList(gitDir)).filter((p) => !drop.has(p)));
  const tracked = await trackedAmong(repo, next, out);
  syncExclude(gitDir, next.filter((p) => !tracked.has(p)));
  return { ok: true, hidden: next };
}

/**
 * The other route: tell the whole team to ignore it, and make that true.
 *
 * A .gitignore line on its own is the "ban that does not ban" - it governs untracked files
 * only, so a file already in the repository goes on being tracked, staged and committed while
 * the rule sits there looking like it did something. So this untracks it too, and then ASKS
 * GIT whether the result is really ignored rather than assuming it.
 *
 * Untracking is a real change with a real consequence, and it is reported rather than done
 * quietly: it lands as a staged deletion, and once committed the file disappears from
 * everyone else's checkout on their next pull. Their local copy of it goes with it.
 */
async function ignore(repo, paths, out, runGit) {
  const want = safePaths(repo, paths);
  if (!want.length) return { ok: true, added: [], untracked: [], notIgnored: [] };
  let raw = '';
  try {
    const read = readRepoFile(repo, '.gitignore', { max: 1024 * 1024 });
    if (read.tooBig) return { ok: false, error: '.gitignore is too large to edit safely' };
    raw = read.buffer.toString('utf8');
  } catch (error) {
    if (!['NOT_FOUND', 'ENOENT'].includes(error.code)) return { ok: false, error: error.message, code: error.code };
  }
  const have = new Set(raw.split(/\r?\n/).map((l) => l.trim()));
  // Anchored at the repository root and escaped, so "a[1].txt" means that file and not a
  // character class, and "docs/README.md" cannot match a README.md somewhere else.
  const added = [];
  for (const p of want) {
    const pat = ignorePatternFor(p);
    if (have.has(pat) || have.has(p)) continue;
    added.push(pat);
    have.add(pat);
  }
  if (added.length) {
    const head = raw && !raw.endsWith('\n') ? '\n' : '';
    try { writeRepoFileAtomic(repo, '.gitignore', raw + head + added.join('\n') + '\n'); }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  // Anything already in the repository has to leave the index, or the rule changes nothing.
  const tracked = [...await trackedAmong(repo, want, out)];
  if (tracked.length) await runGit(repo, ['rm', '--cached', '--quiet', '--', ...tracked.map(literalPathspec)]);
  // Ask git, do not assume. check-ignore exits 0 only for paths it really would ignore.
  const notIgnored = [];
  for (const p of want) {
    const r = await runGit(repo, ['check-ignore', '-q', '--no-index', '--', p]);
    if (!r.ok) notIgnored.push(p);
  }
  return { ok: true, added, untracked: tracked, notIgnored };
}

/**
 * What there is to know about each hidden file, for the panel that lists them.
 *
 * Read off the disk, not out of git. That is the whole nature of these files: an untracked
 * one is excluded, so `git show` and `git diff` have nothing to say about it, and the only
 * place its contents exist is where the person left them. A path whose file has since been
 * deleted or moved by hand is reported as missing rather than quietly dropped - the list is
 * also how somebody finds out that happened.
 */
async function info(repo, out) {
  const paths = await list(repo, out);
  if (!paths.length) return [];
  const tracked = await trackedAmong(repo, paths, out);
  return paths.map((p) => {
    let st = null;
    let unsafe = false;
    try { st = fs.lstatSync(resolveRepoRelative(repo, p, { mustExist: true })); }
    catch (error) {
      st = null;
      unsafe = !!(error && ['INVALID_PATH', 'SYMLINK', 'REPOSITORY_INTERNAL'].includes(error.code));
    }
    return {
      path: p,
      missing: !st,
      unsafe,
      size: st ? st.size : 0,
      mtime: st ? st.mtimeMs : 0,
      tracked: tracked.has(p),
    };
  });
}

/** Enough of a file to read it, with a ceiling so a huge one cannot lock the window. */
const READ_MAX = 512 * 1024;
function read(repo, rel) {
  try {
    const result = readRepoFile(repo, rel, { max: READ_MAX, truncate: true });
    const st = result.stat;
    const buf = result.buffer;
    // A NUL in the first stretch is how git itself decides a file is binary.
    const binary = buf.includes(0);
    return {
      size: st.size,
      mtime: st.mtimeMs,
      truncated: result.truncated,
      binary,
      text: binary ? '' : buf.toString('utf8'),
    };
  } catch (error) {
    if (error && ['NOT_FOUND', 'ENOENT'].includes(error.code)) return { missing: true };
    return { error: String(error && error.message || error), code: error && error.code };
  }
}

/**
 * Delete hidden files from disk, on purpose.
 *
 * The opposite of everything else here, and the only way these files can be lost - which is
 * why it exists in one place, behind its own confirmation, rather than as a side effect of
 * Discard. They leave the list at the same time: a record pointing at nothing helps nobody.
 */
async function remove(repo, paths, out) {
  await list(repo, out); // Never delete first and discover a corrupt policy afterwards.
  const want = (paths || []).filter(Boolean);
  const deleted = [];
  const failed = [];
  for (const p of want) {
    try {
      const relative = normalizeRepoRelative(p);
      const full = resolveRepoRelative(repo, relative, { mustExist: false });
      fs.rmSync(full, { force: true });
      deleted.push(relative);
    } catch { failed.push(p); }
  }
  await unhide(repo, deleted, out);
  return { ok: true, deleted, failed };
}

module.exports = { list, info, read, hide, unhide, remove, ignore, MARK };
