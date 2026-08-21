'use strict';

/**
 * What Claude Code has spent on ONE repository, read from its own transcripts.
 *
 * Claude Code writes one JSONL file per session under ~/.claude/projects/<slug>/, one folder
 * per project path, and every assistant message carries a `usage` object. That is the only
 * usage data on this machine: the account's limits are fetched live and written nowhere, so
 * this module measures spend and cannot read a ceiling. See the renderer for how the ceiling
 * is arrived at - the user calibrates it once against the percentage Claude Code shows.
 *
 * SCOPED TO THE ONE REPOSITORY. Only this repo's project folder is read. The weekly allowance
 * is really one account-wide pool, but the team asked to see what THIS project costs and
 * nothing else - so other projects on the machine are never opened, never summed, never shown.
 *
 * THREE THINGS THIS GETS RIGHT, HAVING GOT THEM WRONG FIRST:
 *
 * 1. THE WINDOW IS NOT ROLLING. Anthropic's weekly allowance resets on a fixed weekday and
 *    time - "Resets Wed 5:59 PM" - and everything before that boundary has been forgiven. A
 *    rolling seven days keeps counting it, which is how this reported tens of millions while
 *    Claude Code reported 1%. Measured here: 120 M rolling, 6.6 M since the actual reset.
 *
 * 2. SCOPED TO THIS REPO ONLY (see above).
 *
 * 3. FRESH AND CACHED ARE SEPARATE. Fresh is input, output and cache writes. Cache reads are
 *    the same context handed back on every turn - far larger - so folding them in would drown
 *    the figure. They are reported separately and kept out of the bars.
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
  return String(repoPath || '').replace(/[\\/]+$/, '').replace(/[^a-zA-Z0-9]/g, '-');
}

function projectsRoot() {
  return path.join(os.homedir(), '.claude', 'projects');
}

function projectDir(repoPath) {
  return path.join(projectsRoot(), slugFor(repoPath));
}

// Shared with the Codex reader: both decide project ownership from a recorded cwd, and both
// have to compare Windows paths the same way.
const { normPath, insideRepo } = require('./usage-scope');

/**
 * Every project folder that could hold this repository's chats.
 *
 * Not just the exact slug. Claude Code names a folder after the directory it was STARTED in,
 * so running it from a subfolder of the project - routine in Unity - creates a separate
 * folder like `D--UnityWork-VampireLike-Assets--Project-...-UIEffects`. Matching only the
 * exact slug misses those completely, which is how a teammate saw no panel at all.
 *
 * The slug is also lossy (every separator becomes the same dash) and Windows paths differ in
 * case between machines, so this is only a cheap way to narrow the candidates - the caller
 * confirms each file against the `cwd` recorded in the transcript itself.
 */
function dirsFor(repoPath) {
  let names = [];
  try { names = fs.readdirSync(projectsRoot()); } catch { return []; }
  const want = slugFor(repoPath).toLowerCase();
  if (!want) return [];
  const out = [];
  for (const n of names) {
    const low = n.toLowerCase();
    // The trailing dash matters: it keeps sibling "App-Other" out of "App".
    if (low === want || low.startsWith(want + '-')) out.push(path.join(projectsRoot(), n));
  }
  return out;
}

// file -> { size, dir, buckets: Map<bucketStart, {fresh, cached}> }
const seen = new Map();
const MAX_SEEN_FILES = 2048;
const MAX_IDS_PER_FILE = 8192;

function rememberSeen(file, rec) {
  seen.delete(file);
  seen.set(file, rec);
  while (seen.size > MAX_SEEN_FILES) seen.delete(seen.keys().next().value);
}

function firstMessageId(rec, id) {
  if (!id) return true;
  if (rec.ids.has(id)) return false;
  rec.ids.add(id);
  if (!Array.isArray(rec.idOrder)) rec.idOrder = [];
  rec.idOrder.push(id);
  // Duplicate content blocks for one message are adjacent. Retaining the whole week's
  // identifiers consumed tens of MB in the persistent usage worker on long sessions;
  // a generous rolling window preserves dedupe across chunk boundaries without a leak.
  let cursor = rec.idCursor || 0;
  while (rec.idOrder.length - cursor > MAX_IDS_PER_FILE) {
    rec.ids.delete(rec.idOrder[cursor++]);
  }
  if (cursor > 4096) {
    rec.idOrder.splice(0, cursor);
    cursor = 0;
  }
  rec.idCursor = cursor;
  return true;
}

/**
 * One usage object, split the way it has to be reported. Cache reads are kept apart: they are
 * context re-sent every turn, not new spend, and they are ~25x larger.
 */
function tokensOf(u) {
  if (!u || typeof u !== 'object') return { fresh: 0, cached: 0 };
  return {
    fresh: (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0),
    cached: u.cache_read_input_tokens || 0,
    // Kept apart so the panel can show WHERE the figure comes from. Claude Code's own footer
    // reports roughly the reply itself, while most of the real cost is context written to the
    // cache - without the split a correct total looks impossible to reconcile.
    out: u.output_tokens || 0,
    write: u.cache_creation_input_tokens || 0,
  };
}

/**
 * What the four kinds of token actually cost, relative to one input token.
 *
 * These are the published price ratios, and they are the SAME for every Claude model - Sonnet
 * is $3/$15 per Mtok, Opus $15/$75, Haiku $0.80/$4, all 1:5 - so one set of weights covers a
 * mixed week without knowing which model ran when. Cache writes are 1.25x an input token and
 * cache reads 0.1x.
 *
 * WHY THIS REPLACED "FRESH TOKENS". Counting input+output+cache-writes and leaving cache reads
 * out entirely understated the real figure by 4.4x on a measured week here: 8.9 M reported
 * against 38.9 M weighted, and the single largest component - 261 M of re-reads, 26.1 M once
 * weighted - was the one being discarded. Re-reads are cheap per token, not free, and there
 * are hundreds of millions of them; dropping them answered "how much did this cost" with the
 * smallest part of the answer.
 *
 * It is a cost-weighted ESTIMATE, not Anthropic's own accounting - that is not published. It
 * tracks real spend far better than a raw token count, and two people's figures become
 * comparable, which raw tokens never were.
 */
const WEIGHTS = { input: 1, write: 1.25, read: 0.1, out: 5 };

/**
 * Add the weighted total to a bucket of counts.
 *
 * fresh = input + out + write, so the plain input part is fresh - out - write and the whole sum
 * collapses to: fresh + 0.25*write + 0.1*read + 4*out.
 */
function weigh(b) {
  if (!b) return b;
  b.weighted = Math.round(
    b.fresh + (WEIGHTS.write - 1) * b.write + WEIGHTS.read * b.cached + (WEIGHTS.out - 1) * b.out
  );
  return b;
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
    // Every record carries the directory the session was started in. That is the authority on
    // which project a transcript belongs to - the folder name is a lossy slug of it.
    if (!rec.cwd && j.cwd) rec.cwd = j.cwd;
    const u = j && j.message && j.message.usage ? j.message.usage : (j && j.usage);
    const n = tokensOf(u);
    if (!n.fresh && !n.cached) continue;
    // ONE RECORD PER CONTENT BLOCK, ONE USAGE PER MESSAGE. A reply made of a thought, some
    // text and three tool calls is written as several records that each repeat the SAME usage
    // object - it describes the whole message, not the block. Adding them up counted the same
    // spend again and again: measured across two real projects, 3836 records for 1202 messages
    // (x3.99) and 10694 for 6500 (x2.70). The message id settles it; requestId agrees with it
    // exactly, and the per-record uuid does not (it is per block).
    const id = (j.message && j.message.id) || j.requestId || j.uuid;
    if (!firstMessageId(rec, id)) continue;
    const at = Date.parse(j.timestamp || '') || 0;
    if (!at) continue;
    if (at < oldest) oldest = at;
    const slot = Math.floor(at / BUCKET) * BUCKET;
    const b = rec.buckets.get(slot) || { fresh: 0, cached: 0, out: 0, write: 0 };
    b.fresh += n.fresh; b.cached += n.cached; b.out += n.out; b.write += n.write;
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
  let carry = Buffer.alloc(0);
  while (end > 0) {
    const start = Math.max(0, end - CHUNK);
    const buf = Buffer.allocUnsafe(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    // Away from the file start, the chunk opens mid-line. Carry that fragment backwards and
    // prepend the preceding chunk until the complete line arrives. Merely moving `end` to
    // the first newline can make no progress when one JSONL record is larger than CHUNK.
    const joined = carry.length ? Buffer.concat([buf, carry]) : buf;
    let textBuf = joined;
    if (start > 0) {
      const nl = buf.indexOf(0x0A);
      if (nl < 0) { carry = joined; end = start; continue; }
      textBuf = joined.subarray(nl + 1);
      carry = buf.subarray(0, nl + 1);
    }
    const oldest = addLines(rec, textBuf.toString('utf8'));
    end = start;
    if (oldest < cutoff) break;
  }
}

/**
 * Read whatever has been appended to one transcript since last time.
 *
 * Truncation or replacement (size smaller than remembered) restarts that file rather than
 * trusting an offset into content that is no longer there.
 */
function readTail(file, dir, cutoff) {
  let st;
  try { st = fs.statSync(file); } catch { return; }
  let rec = seen.get(file);
  // A reset setting can move the boundary farther back. The persistent worker keeps this
  // module state alive, so an unchanged file previously scanned only to a newer cutoff must
  // be rebuilt; otherwise the newly included part remains invisible until app restart.
  const expanded = rec && Number.isFinite(rec.cutoff) && cutoff < rec.cutoff;
  const fresh = !rec || st.size < rec.size || expanded;
  if (fresh) rec = { size: 0, dir, cutoff, buckets: new Map(), ids: new Set(), idOrder: [], idCursor: 0 };
  if (!fresh && st.size === rec.size) { rememberSeen(file, rec); return; }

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
  for (const slot of [...rec.buckets.keys()]) {
    if (slot + BUCKET < cutoff) rec.buckets.delete(slot);
  }
  rememberSeen(file, rec);
}

/**
 * ONE project's transcripts - the repository on screen, nothing else.
 *
 * Claude Code files each session under a folder named for the project's path, so this repo's
 * chats and no others live in projectDir(repoPath). Scoping to that folder is the whole point:
 * the team wants to see what THIS project costs, not a machine-wide total that folds in every
 * other thing Claude Code has been used for.
 */
function scanRepo(dirs, now, cutoff) {
  const read = [];
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      // A file untouched since before the window cannot hold anything inside it - and on a
      // first pass that is most of them.
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (now - st.mtimeMs > WEEK) {
        // Once a transcript is wholly outside every possible weekly window, retaining its
        // buckets and message IDs only grows the worker across months of app uptime.
        seen.delete(full);
        promptCache.delete(full);
        continue;
      }
      readTail(full, dir, cutoff);
      read.push(full);
    }
  }
  return read;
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
 * Spend on ONE repository since the weekly reset, and in the last five hours.
 *
 * Everything here is scoped to this repository's own chats. The weekly allowance is really
 * one account-wide pool, but the team asked to see only what this project costs - so the
 * figures, and the percentage the renderer derives from them, are this repo alone. A wide
 * account total would answer a question nobody asked and hide the one they did.
 *
 * @param repoPath  the repository on screen
 * @param resetDow  weekday the weekly allowance resets on (0=Sun), default Wednesday
 * @param resetMin  minutes past midnight of that reset, default 17:59
 */
function forRepo(repoPath, { resetDow = 3, resetMin = 17 * 60 + 59 } = {}) {
  const now = Date.now();
  // Claude Code not installed, or never run at all: there is nothing to report and nothing to
  // explain, so the connector is absent rather than empty.
  let installed = true;
  try { fs.readdirSync(projectsRoot()); } catch { installed = false; }
  if (!installed) return { ok: false, reason: 'not-installed' };

  const exact = projectDir(repoPath);
  const from = lastReset(now, Number.isFinite(resetDow) ? resetDow : 3,
    Number.isFinite(resetMin) ? resetMin : 17 * 60 + 59);
  const fiveFrom = now - 5 * HOUR;
  const read = scanRepo(dirsFor(repoPath), now, from);

  const mine = [];
  const week = { fresh: 0, cached: 0, out: 0, write: 0 };
  const five = { fresh: 0, cached: 0, out: 0, write: 0 };
  let files = 0;
  for (const full of read) {
    const rec = seen.get(full);
    if (!rec) continue;
    // The transcript's own cwd decides. Where it is unknown (a file with no parsed record
    // yet), only the exactly-named folder is trusted - a prefix match without proof could be
    // a different project whose path merely slugs the same way.
    // normPath on the fallback too: Windows paths differ only in case between machines, and a
    // case-sensitive compare here silently reported "no chats" for the same repository.
    const isMine = rec.cwd ? insideRepo(rec.cwd, repoPath) : normPath(rec.dir) === normPath(exact);
    if (!isMine) continue;
    mine.push(full);
    files++;
    for (const [slot, b] of rec.buckets) {
      if (slot >= from) { week.fresh += b.fresh; week.cached += b.cached; week.out += b.out; week.write += b.write; }
      if (slot >= fiveFrom) { five.fresh += b.fresh; five.cached += b.cached; five.out += b.out; five.write += b.write; }
    }
  }
  // `files` is reported so the interface can say "Claude Code is here, but has never been used
  // on this repository" instead of vanishing and looking broken.
  weigh(week); weigh(five);
  return { ok: true, week, five, files, prompts: recentPrompts(mine, 3),
    searched: exact, resetAt: from, nextResetAt: from + WEEK, now };
}

/** How much of the tail to read when looking for the most recent prompts. */
const PROMPT_TAIL = 1024 * 1024;

/** A real user prompt, as opposed to a tool result or a command echo the agent wrote back. */
function promptTextOf(j) {
  if (!j || j.type !== 'user' || !j.message) return '';
  const c = j.message.content;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) {
    // A tool result is also filed as a "user" record; only a genuine typed turn has text.
    if (c.some((b) => b && b.type === 'tool_result')) return '';
    text = c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join(' ');
  }
  text = String(text || '').trim();
  // Slash commands and the harness's own injected blocks are not things the user typed.
  if (!text || text.startsWith('<')) return '';
  return text.replace(/\s+/g, ' ');
}

// Prompt attribution used to re-read and re-parse up to 1 MB per matching transcript on every
// refresh, even though session logs are append-only and most files have not changed. Keep the
// parsed tail by file identity and timestamps; the outer usage service adds a short result TTL,
// while this cache still avoids repeated I/O when that TTL expires.
const promptCache = new Map();
const MAX_PROMPT_CACHE = 512;

function samePromptFile(cached, st) {
  return cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs && cached.ino === st.ino;
}

function rememberPromptTurns(file, st, turns) {
  promptCache.delete(file);
  promptCache.set(file, {
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    ino: st.ino,
    turns,
  });
  while (promptCache.size > MAX_PROMPT_CACHE) promptCache.delete(promptCache.keys().next().value);
  return turns;
}

function promptTurnsForFile(file, st) {
  const cached = promptCache.get(file);
  if (samePromptFile(cached, st)) {
    // Touch the entry so the bounded map behaves as a tiny LRU across many repositories.
    promptCache.delete(file);
    promptCache.set(file, cached);
    return cached.turns;
  }

  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const start = Math.max(0, st.size - PROMPT_TAIL);
      const buf = Buffer.allocUnsafe(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
      if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    } finally { fs.closeSync(fd); }
  } catch {
    promptCache.delete(file);
    return [];
  }

  const turns = [];
  let cur = null;
  const ids = new Set();
  for (const line of text.split('\n')) {
    if (!line) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    const p = promptTextOf(j);
    if (p) {
      cur = { at: Date.parse(j.timestamp || '') || 0, text: p, fresh: 0, cached: 0 };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    const u = j.message && j.message.usage ? j.message.usage : j.usage;
    const n = tokensOf(u);
    if (!n.fresh && !n.cached) continue;
    // Same per-message dedupe as the totals: one usage object repeated across blocks.
    const id = (j.message && j.message.id) || j.requestId || j.uuid;
    if (id) { if (ids.has(id)) continue; ids.add(id); }
    cur.fresh += n.fresh; cur.cached += n.cached;
  }
  return rememberPromptTurns(file, st, turns);
}

/**
 * The last few prompts on this repository, with what each one cost.
 *
 * Read straight from the tail of each transcript, forwards, rather than from the bucket
 * machinery: attributing spend to a prompt needs the records in order, and the prompts worth
 * showing are by definition at the end of the file. Every prompt found in the tail gets a
 * complete figure, because a prompt's cost is bounded by the next prompt after it.
 */
function recentPrompts(files, limit) {
  const turns = [];
  for (const file of files) {
    let st;
    try { st = fs.statSync(file); } catch { continue; }
    turns.push(...promptTurnsForFile(file, st));
  }
  turns.sort((a, b) => a.at - b.at);
  return turns.slice(-Math.max(1, limit || 3)).reverse();
}

module.exports = { weigh, forRepo, slugFor, projectDir, dirsFor, insideRepo, tokensOf, lastReset, recentPrompts };
