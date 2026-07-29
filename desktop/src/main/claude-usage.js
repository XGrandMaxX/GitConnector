'use strict';

/**
 * What Claude Code has spent, read from its own transcripts.
 *
 * Claude Code writes one JSONL file per session under ~/.claude/projects/<slug>/, and every
 * assistant message in it carries a `usage` object. That is the only usage data on this
 * machine: the account's own limits are fetched live and written nowhere, so this module
 * measures spend and cannot read a ceiling. See the renderer for how the ceiling is arrived
 * at instead - the user calibrates it against the percentage Claude Code shows.
 *
 * THREE THINGS THIS GETS RIGHT, HAVING GOT THEM WRONG FIRST:
 *
 * 1. THE WINDOW IS NOT ROLLING. Anthropic's weekly allowance resets on a fixed weekday and
 *    time - "Resets Wed 5:59 PM" - and everything before that boundary has been forgiven. A
 *    rolling seven days keeps counting it, which is how this reported tens of millions while
 *    Claude Code reported 1%. Measured here: 68 M rolling, 6.5 M since the actual reset.
 *
 * 2. THE ALLOWANCE IS ACCOUNT-WIDE, NOT PER-PROJECT. Every project on this machine draws on
 *    the same pool, so the metered figure sums all of them and the open repository's share is
 *    reported beside it. Measured over one week: 68 M for this project against 116 M across
 *    all of them - metering only the open one understates by nearly half.
 *
 * 3. FRESH AND CACHED ARE SEPARATE. Fresh is input, output and cache writes. Cache reads are
 *    the same context handed back on every turn - 2.9 B against 116 M here - so folding them
 *    in would drown the figure.
 *
 * It is only ever THIS machine. A teammate's transcripts are on their disk.
 *
 * COST. These files are large - 121 MB for one project here - so they are never re-read
 * whole. They are append-only, so each is remembered by size and read from where the last
 * pass stopped; a refresh costs the bytes written since, normally a few kilobytes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;
/** Five minutes. Fine enough that a reset boundary at :59 lands on the right side of it. */
const BUCKET = 5 * 60 * 1000;
/** How much of a transcript to read at a time when walking back from the end. */
const CHUNK = 2 * 1024 * 1024;

/** Claude Code's folder name for a project path: every non-alphanumeric run becomes a dash. */
function slugFor(repoPath) {
  return String(repoPath || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function projectsRoot() {
  return path.join(os.homedir(), '.claude', 'projects');
}

function projectDir(repoPath) {
  return path.join(projectsRoot(), slugFor(repoPath));
}

// file -> { size, slug, buckets: Map<bucketStart, {fresh, cached}> }
const seen = new Map();

/**
 * One usage object, split the way it has to be reported. Cache reads are kept apart: they are
 * context re-sent every turn, not new spend, and they are ~25x larger.
 */
function tokensOf(u) {
  if (!u || typeof u !== 'object') return { fresh: 0, cached: 0 };
  return {
    fresh: (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0),
    cached: u.cache_read_input_tokens || 0,
  };
}

/**
 * Read whatever has been appended to one transcript since last time.
 *
 * Truncation or replacement (size smaller than remembered) restarts that file rather than
 * trusting an offset into content that is no longer there.
 */
function addLines(rec, text) {
  let oldest = Infinity;
  for (const line of text.split('\n')) {
    if (!line || line.indexOf('"usage"') < 0) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    const u = j && j.message && j.message.usage ? j.message.usage : (j && j.usage);
    const n = tokensOf(u);
    if (!n.fresh && !n.cached) continue;
    const at = Date.parse(j.timestamp || '') || 0;
    if (!at) continue;
    if (at < oldest) oldest = at;
    const slot = Math.floor(at / BUCKET) * BUCKET;
    const b = rec.buckets.get(slot) || { fresh: 0, cached: 0 };
    b.fresh += n.fresh; b.cached += n.cached;
    rec.buckets.set(slot, b);
  }
  return oldest;
}

/**
 * First sight of a file: read BACKWARDS from the end until the entries predate the window.
 *
 * Reading it forwards was 2.5 seconds of synchronous work on the main process - one project
 * here is 121 MB and only the last day or two of it is ever in the window. Transcripts are
 * append-only and in time order, so walking back from the end reads the window and stops.
 */
function primeBackwards(fd, rec, size, cutoff) {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - CHUNK);
    const buf = Buffer.allocUnsafe(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    // Away from the file start, the chunk opens mid-line. That line is not dropped: the next
    // read is made to end exactly at the newline before it, so it arrives whole.
    let cut = 0;
    if (start > 0) {
      const nl = buf.indexOf(0x0A);
      if (nl < 0) { end = start; continue; }
      cut = nl + 1;
    }
    const oldest = addLines(rec, buf.toString('utf8', cut));
    end = start + cut;
    if (oldest < cutoff) break;
  }
}

/**
 * Read whatever has been appended to one transcript since last time.
 *
 * Truncation or replacement (size smaller than remembered) restarts that file rather than
 * trusting an offset into content that is no longer there.
 */
function readTail(file, slug, cutoff) {
  let st;
  try { st = fs.statSync(file); } catch { return; }
  let rec = seen.get(file);
  const fresh = !rec || st.size < rec.size;
  if (fresh) rec = { size: 0, slug, buckets: new Map() };
  if (!fresh && st.size === rec.size) { seen.set(file, rec); return; }

  try {
    const fd = fs.openSync(file, 'r');
    try {
      if (fresh) {
        primeBackwards(fd, rec, st.size, cutoff);
        rec.size = st.size;
      } else {
        const len = st.size - rec.size;
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, rec.size);
        const text = buf.toString('utf8');
        // A tail can begin mid-line when the previous read stopped at a partial write; that
        // line is skipped rather than guessed at, and the offset set to the last newline.
        const lastNl = text.lastIndexOf('\n');
        if (lastNl >= 0) {
          addLines(rec, text.slice(0, lastNl));
          rec.size += Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
        }
      }
    } finally { fs.closeSync(fd); }
  } catch { return; }
  seen.set(file, rec);
}

/** Every project on this machine - the allowance is one pool, not one per repository. */
function scanAll(now, cutoff) {
  let projects = [];
  try { projects = fs.readdirSync(projectsRoot()); } catch { return false; }
  let any = false;
  for (const slug of projects) {
    const dir = path.join(projectsRoot(), slug);
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      // A file untouched since before the window cannot hold anything inside it - and on a
      // first pass that is most of them.
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (now - st.mtimeMs > WEEK && !seen.has(full)) continue;
      readTail(full, slug, cutoff);
      any = true;
    }
  }
  return any;
}

/**
 * The start of the allowance period in force right now.
 *
 * Anthropic resets weekly at a fixed weekday and time, shown in Claude Code as "Resets Wed
 * 5:59 PM". That wall-clock boundary is what has to be matched - not "seven days ago".
 *
 * @param dow 0=Sunday..6=Saturday  @param min minutes past local midnight
 */
function lastReset(now, dow, min) {
  const d = new Date(now);
  d.setHours(0, Math.max(0, Math.min(1439, min)), 0, 0);
  // Walk back to the most recent occurrence of that weekday-and-time at or before now.
  let guard = 0;
  while ((d.getDay() !== dow || d.getTime() > now) && guard++ < 14) d.setDate(d.getDate() - 1);
  return d.getTime();
}

/**
 * @param repoPath  the repository on screen, so its own share can be reported
 * @param resetDow  weekday the weekly allowance resets on (0=Sun), default Wednesday
 * @param resetMin  minutes past midnight of that reset, default 17:59
 */
function forRepo(repoPath, { resetDow = 3, resetMin = 17 * 60 + 59 } = {}) {
  const now = Date.now();
  const slug = slugFor(repoPath);
  const from = lastReset(now, Number.isFinite(resetDow) ? resetDow : 3,
    Number.isFinite(resetMin) ? resetMin : 17 * 60 + 59);
  const fiveFrom = now - 5 * HOUR;
  if (!scanAll(now, from)) return { ok: false, reason: 'no-transcripts' };

  const week = { fresh: 0, cached: 0 };    // every project, since the reset
  const repo = { fresh: 0, cached: 0 };    // the open repository's share of that
  const five = { fresh: 0, cached: 0 };    // every project, last five hours
  for (const rec of seen.values()) {
    const mine = rec.slug === slug;
    for (const [slot, b] of rec.buckets) {
      if (slot >= from) {
        week.fresh += b.fresh; week.cached += b.cached;
        if (mine) { repo.fresh += b.fresh; repo.cached += b.cached; }
      }
      if (slot >= fiveFrom) { five.fresh += b.fresh; five.cached += b.cached; }
    }
  }
  return { ok: true, week, repo, five, resetAt: from, nextResetAt: from + WEEK, now };
}

module.exports = { forRepo, slugFor, projectDir, tokensOf, lastReset };
