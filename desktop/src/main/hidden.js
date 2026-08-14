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

const MARK = '# gitconnector: hidden files (local only, not committed)';

function gitDirOf(repo, out) {
  return out(repo, ['rev-parse', '--absolute-git-dir']);
}

function listFile(gitDir) {
  return path.join(gitDir, 'gitconnector-hidden.json');
}

function readList(gitDir) {
  try {
    const j = JSON.parse(fs.readFileSync(listFile(gitDir), 'utf8'));
    return Array.isArray(j.paths) ? j.paths.filter((p) => typeof p === 'string' && p) : [];
  } catch { return []; }
}

function writeList(gitDir, paths) {
  const uniq = [...new Set(paths)].sort();
  fs.writeFileSync(listFile(gitDir), JSON.stringify({ paths: uniq }, null, 2) + '\n');
  return uniq;
}

/**
 * One line per path in `.git/info/exclude`, under a mark so it is obvious who wrote them and
 * a person can undo the lot by hand. Rewritten wholesale from our own list, so removing a
 * path here removes its line, and a rule somebody added themselves is left alone.
 */
function syncExclude(gitDir, excludePaths) {
  const file = path.join(gitDir, 'info', 'exclude');
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { raw = ''; }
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
  const block = excludePaths.length ? [MARK, ...excludePaths.map((p) => '/' + p)] : [];
  const outLines = [...before, ...block, ...after];
  // Collapse the runs of blank lines that repeated editing would otherwise leave behind.
  const text = outLines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text.endsWith('\n') || text === '' ? text : text + '\n');
  } catch { /* the app-level filter still holds */ }
}

/** Which of these paths does git already have? Those cannot be hidden by an exclude rule. */
async function trackedAmong(repo, paths, out) {
  if (!paths.length) return new Set();
  const raw = await out(repo, ['ls-files', '-z', '--', ...paths]);
  return new Set((raw || '').split('\0').filter(Boolean));
}

/** The current list, and nothing else - callers use it to filter. */
async function list(repo, out) {
  const gitDir = await gitDirOf(repo, out);
  if (!gitDir) return [];
  return readList(gitDir);
}

async function hide(repo, paths, out) {
  const gitDir = await gitDirOf(repo, out);
  if (!gitDir) return { ok: false, error: 'not a git repository' };
  const want = (paths || []).filter(Boolean);
  const next = writeList(gitDir, [...readList(gitDir), ...want]);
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
  const drop = new Set(paths || []);
  const next = writeList(gitDir, readList(gitDir).filter((p) => !drop.has(p)));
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
  const want = (paths || []).filter(Boolean);
  if (!want.length) return { ok: true, added: [], untracked: [], notIgnored: [] };
  const file = path.join(repo, '.gitignore');
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch { raw = ''; }
  const have = new Set(raw.split(/\r?\n/).map((l) => l.trim()));
  // Anchored at the repository root and escaped, so "a[1].txt" means that file and not a
  // character class, and "docs/README.md" cannot match a README.md somewhere else.
  const patternFor = (p) => '/' + p.split('/').map((seg) => seg.replace(/([[\]*?!\\#])/g, '\\$1')).join('/');
  const added = [];
  for (const p of want) {
    const pat = patternFor(p);
    if (have.has(pat) || have.has(p)) continue;
    added.push(pat);
    have.add(pat);
  }
  if (added.length) {
    const head = raw && !raw.endsWith('\n') ? '\n' : '';
    try { fs.writeFileSync(file, raw + head + added.join('\n') + '\n'); }
    catch (e) { return { ok: false, error: String(e.message || e) }; }
  }
  // Anything already in the repository has to leave the index, or the rule changes nothing.
  const tracked = [...await trackedAmong(repo, want, out)];
  if (tracked.length) await runGit(repo, ['rm', '--cached', '--quiet', '--', ...tracked]);
  // Ask git, do not assume. check-ignore exits 0 only for paths it really would ignore.
  const notIgnored = [];
  for (const p of want) {
    const r = await runGit(repo, ['check-ignore', '-q', '--no-index', '--', p]);
    if (!r.ok) notIgnored.push(p);
  }
  return { ok: true, added, untracked: tracked, notIgnored };
}

module.exports = { list, hide, unhide, ignore, MARK };
