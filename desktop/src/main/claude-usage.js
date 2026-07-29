'use strict';

/**
 * What Claude Code has spent on this project, read from its own transcripts.
 *
 * Claude Code writes one JSONL file per session under ~/.claude/projects/<slug>/, and every
 * assistant message in it carries a `usage` object. That is the only usage data that exists
 * on this machine - there is no local record of the account's weekly or five-hour LIMIT, so
 * this reports what was spent and never a percentage of anything. A made-up denominator
 * would turn a real number into a number people act on wrongly.
 *
 * It is also only ever THIS machine's spend. A teammate's transcripts are on their disk; a
 * claim of theirs carries a session id we have no way to look up. Said plainly in the
 * interface rather than quietly implied.
 *
 * COST
 * ----
 * These files are large - 121 MB for one project here, 32 MB in a single session - so they
 * are never re-read whole. They are append-only, so each one is remembered by size and read
 * from the offset last stopped at; a refresh costs the bytes written since, which is
 * normally a few kilobytes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;

/** Claude Code's folder name for a project path: every non-alphanumeric run becomes a dash. */
function slugFor(repoPath) {
  return String(repoPath || '').replace(/[^a-zA-Z0-9]/g, '-');
}

function projectDir(repoPath) {
  return path.join(os.homedir(), '.claude', 'projects', slugFor(repoPath));
}

// file -> { size, buckets: Map<hourStart, tokens>, sessions: Map<id, tokens> }
const seen = new Map();

/**
 * One usage object, split the way it has to be reported.
 *
 * Cache reads are kept apart on purpose. Measured on this project: 61 M new tokens against
 * 1.69 BILLION cache reads - the same context handed back on every turn. Adding them
 * together produces a headline number that is technically "tokens moved" and useless as an
 * answer to "how much did this cost", because it is dominated by re-reading what was already
 * paid for. The headline is what was fresh; the re-reads are shown beside it, named.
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
 * trusting an offset into different content.
 */
function readTail(file) {
  let st;
  try { st = fs.statSync(file); } catch { return; }
  let rec = seen.get(file);
  if (!rec || st.size < rec.size) rec = { size: 0, buckets: new Map(), sessions: new Map() };
  if (st.size === rec.size) { seen.set(file, rec); return; }

  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const len = st.size - rec.size;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, rec.size);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return; }

  // A tail can begin mid-line when the previous read stopped at a partial write; that line
  // is skipped rather than guessed at, and the offset is set to the last complete newline.
  const lastNl = text.lastIndexOf('\n');
  const usable = lastNl >= 0 ? text.slice(0, lastNl) : '';
  const consumed = lastNl >= 0 ? Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8') : 0;

  for (const line of usable.split('\n')) {
    if (!line || line.indexOf('"usage"') < 0) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    const u = j && j.message && j.message.usage ? j.message.usage : (j && j.usage);
    const n = tokensOf(u);
    if (!n.fresh && !n.cached) continue;
    const at = Date.parse(j.timestamp || '') || 0;
    if (!at) continue;
    const hour = Math.floor(at / HOUR) * HOUR;
    const b = rec.buckets.get(hour) || { fresh: 0, cached: 0 };
    b.fresh += n.fresh; b.cached += n.cached;
    rec.buckets.set(hour, b);
    const sid = j.sessionId || '';
    if (sid) rec.sessions.set(sid, (rec.sessions.get(sid) || 0) + n.fresh);
  }
  rec.size += consumed;
  seen.set(file, rec);
}

/**
 * @returns {{ok:boolean, lastFiveHours:number, lastWeek:number, sessions:Object, since:string}}
 */
function forRepo(repoPath) {
  const dir = projectDir(repoPath);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f));
  } catch {
    return { ok: false, reason: 'no-transcripts' };
  }
  const now = Date.now();
  for (const f of files) {
    // A file untouched since before the window cannot hold anything inside it - and on a
    // first pass that is most of them.
    let st;
    try { st = fs.statSync(f); } catch { continue; }
    if (now - st.mtimeMs > WEEK && !seen.has(f)) continue;
    readTail(f);
  }
  let five = 0; let week = 0; let weekCached = 0; let fiveCached = 0;
  const sessions = {};
  for (const f of files) {
    const rec = seen.get(f);
    if (!rec) continue;
    for (const [hour, b] of rec.buckets) {
      if (now - hour <= WEEK) { week += b.fresh; weekCached += b.cached; }
      // Hour buckets, so the five-hour figure is the last five whole hours plus this one.
      if (now - hour <= 5 * HOUR) { five += b.fresh; fiveCached += b.cached; }
    }
    for (const [sid, n] of rec.sessions) sessions[sid] = (sessions[sid] || 0) + n;
  }
  return { ok: true, lastFiveHours: five, lastWeek: week, fiveCached, weekCached, sessions };
}

module.exports = { forRepo, slugFor, projectDir, tokensOf };
