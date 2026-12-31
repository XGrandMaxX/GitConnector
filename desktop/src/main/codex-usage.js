'use strict';

/**
 * What Codex (the ChatGPT CLI) has spent on ONE repository, read from its own session logs.
 *
 * Codex writes one "rollout" JSONL per session under ~/.codex/sessions/YYYY/MM/DD/, and:
 *   - the first line is a `session_meta` whose payload carries the `cwd` it was started in;
 *   - each turn appends an `event_msg` of payload type `token_count`, carrying both a running
 *     `total_token_usage` and that turn's `last_token_usage`.
 *
 * TOKEN MATH. The per-turn figures are summed, never the running total - adding the running
 * total on every turn would multiply the spend. Verified against a real session: the summed
 * per-turn inputs equal the final running total exactly (107,070).
 *
 * `input_tokens` INCLUDES the cached portion here (unlike Claude's, which lists them apart),
 * so fresh input is input minus cached. Reasoning tokens are already part of `output_tokens`
 * - the file's own `total_tokens` equals input + output - so counting them again would
 * double-charge thinking.
 *
 * SCOPED TO THE REPOSITORY, by the recorded cwd: sessions started anywhere inside the project
 * count, and nothing else does. Same rule as the Claude reader.
 *
 * COST. Sessions are read from the end backwards only as far as the period boundary, and each
 * file is remembered by size so a refresh costs the bytes appended since. The cwd is the FIRST
 * line, which a backwards read may never reach, so it is taken from a short head read once.
 */

const fs = require('fs');
const { readBytes, appendLines, primeLines } = require('./usage-file-read');
const os = require('os');
const path = require('path');
const { insideRepo } = require('./usage-scope');

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;
const BUCKET = 5 * 60 * 1000;
const CHUNK = 1024 * 1024;
/** Enough for the session_meta line, which is first and small. */
const HEAD = 16 * 1024;
// How long one scan may spend on sessions it has not read before, so the window keeps painting.
const SCAN_BUDGET_MS = 400;

function sessionsRoot() {
  return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
}

// file -> { size, cwd, buckets: Map<bucketStart, {fresh, cached}> }
const seen = new Map();
const MAX_SEEN_FILES = 2048;

function rememberSeen(file, rec) {
  seen.delete(file);
  seen.set(file, rec);
  while (seen.size > MAX_SEEN_FILES) seen.delete(seen.keys().next().value);
}

/**
 * One `last_token_usage` object, split the way it has to be reported.
 *
 * @returns {{fresh:number, cached:number}}
 */
function tokensOf(u) {
  if (!u || typeof u !== 'object') return { fresh: 0, cached: 0 };
  const input = u.input_tokens || 0;
  const cached = u.cached_input_tokens || 0;
  // Cached input is re-sent context, not new spend; output already includes reasoning.
  return {
    fresh: Math.max(0, input - cached) + (u.output_tokens || 0),
    cached,
    out: u.output_tokens || 0,
    write: u.cache_write_input_tokens || 0,
  };
}

/** The per-turn usage on a `token_count` event, wherever the shape puts it. */
function turnUsage(j) {
  const p = j && j.payload;
  if (!p) return null;
  const info = p.info || p;
  return info && info.last_token_usage ? info.last_token_usage : null;
}

function addLines(rec, text) {
  let oldest = Infinity;
  for (const line of text.split('\n')) {
    if (!line || line.indexOf('token_usage') < 0) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    const n = tokensOf(turnUsage(j));
    if (!n.fresh && !n.cached) continue;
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

// file -> cwd, so the head of each session is read at most once per run.
const cwds = new Map();
const MAX_CWD_CACHE = 4096;

function rememberCwd(file, cwd) {
  cwds.delete(file);
  cwds.set(file, cwd);
  while (cwds.size > MAX_CWD_CACHE) cwds.delete(cwds.keys().next().value);
  return cwd;
}

/**
 * The session's working directory, from the `session_meta` line at the top of the file.
 *
 * Matched with a regex rather than parsed: that first line runs past 16 KB in real sessions
 * (it carries the whole starting context), so reading a bounded head and calling JSON.parse
 * failed on every file - which read as "Codex has never been used here". The cwd itself sits
 * in the first few hundred bytes. The capture is JSON-unescaped so Windows backslashes come
 * back intact.
 */
function cwdOf(file) {
  if (cwds.has(file)) return rememberCwd(file, cwds.get(file));
  let cwd = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = readBytes(fd, Math.min(HEAD, size), 0);
      const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.toString('utf8'));
      if (m) cwd = JSON.parse('"' + m[1] + '"');
    } finally { fs.closeSync(fd); }
  } catch { cwd = ''; }
  return rememberCwd(file, cwd);
}

/**
 * First sight of a file: walk back from the end until the entries predate the window.
 *
 * WHERE TO STOP IS NOT THE SPEND RECORDS. Asking "how old was the oldest spend in this chunk"
 * is the obvious signal and it is the wrong one here: Codex writes a token count only at the
 * end of a turn, and between two of them lie megabytes of other events. A chunk holding none
 * answers "no age at all", the loop reads on, and a session log walks back to its first byte.
 * Measured on a real machine: 29 ms for the Claude side of the same repository, and over two
 * minutes here - on the main process, which owns the window, so the app simply stopped.
 *
 * Every record carries a timestamp, spend or not, and the file is in time order, so the first
 * one in the chunk dates the whole chunk. One regex over text already in memory, no parsing.
 *
 * The byte bound behind it is not tuning. It answers the case the timestamp cannot: a file
 * with no timestamps at all, or none this code recognises, must still finish. The deadline
 * below makes that scan incremental: returning its byte frontier keeps the answer `partial`
 * and the worker resumes on the next short-TTL pass without ever declaring old data complete.
 */
function primeBackwards(fd, rec, size, cutoff, deadline, floorAt) {
  void floorAt; // retained in the call shape for compatibility with older cached records
  return primeLines(fd, rec, size, { chunkBytes: CHUNK, cutoff, deadline, accept(text) {
    const oldest = addLines(rec, text);
    const stamp = /"timestamp"\s*:\s*"([^"]+)"/.exec(text);
    return Math.min(oldest, stamp ? Date.parse(stamp[1]) || Infinity : Infinity);
  } });
}

function readTail(file, cutoff, deadline) {
  let st;
  try { st = fs.statSync(file); } catch { return; }
  let rec = seen.get(file);
  // Widening the configured reset window invalidates a completed narrower scan. Module state
  // survives between worker requests, so without this reset an unchanged rollout can never
  // reveal the newly included older turns.
  const expanded = rec && Number.isFinite(rec.cutoff) && cutoff < rec.cutoff;
  const fresh = !rec || st.size < rec.size || expanded;
  if (fresh) rec = { size: st.size, back: st.size, backAtEof: st.size > 0,
    from: st.size, cutoff, buckets: new Map() };
  if (!fresh && st.size === rec.size && !rec.back) { rememberSeen(file, rec); return; }

  try {
    const fd = fs.openSync(file, 'r');
    try {
      // Still working backwards through this session from an earlier pass that ran out of time.
      if (rec.back) rec.back = primeBackwards(fd, rec, rec.back, cutoff, deadline, rec.from);
      if (!rec.backAtEof && st.size > rec.size) {
        appendLines(fd, rec, st.size, (line) => addLines(rec, line));
      }
      rec.pendingAppend = rec.size < st.size;
    } finally { fs.closeSync(fd); }
  } catch { return; }
  for (const slot of [...rec.buckets.keys()]) {
    if (slot + BUCKET < cutoff) rec.buckets.delete(slot);
  }
  rememberSeen(file, rec);
}

/** Every rollout file under sessions/YYYY/MM/DD that could still be inside the window. */
function rolloutFiles(now) {
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of names) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 3) walk(full, depth + 1); continue; }
      if (!e.name.endsWith('.jsonl')) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      // Untouched since before the window, and never read: it cannot hold anything inside it.
      if (now - st.mtimeMs > WEEK) {
        seen.delete(full);
        cwds.delete(full);
        promptCache.delete(full);
        continue;
      }
      out.push(full);
    }
  };
  walk(sessionsRoot(), 0);
  return out;
}

/**
 * @param repoPath  the repository on screen
 * @param from      start of the period, in ms (the caller owns the reset rule)
 */
function forRepo(repoPath, from, now) {
  let installed = true;
  try { fs.readdirSync(path.dirname(sessionsRoot())); } catch { installed = false; }
  if (!installed) return { ok: false, reason: 'not-installed' };

  const at = now || Date.now();
  const fiveFrom = at - 5 * HOUR;
  const week = { fresh: 0, cached: 0, out: 0, write: 0 };
  const five = { fresh: 0, cached: 0, out: 0, write: 0 };
  let files = 0;
  const mine = [];
  const activitySlots = new Set();
  // A DEADLINE, because this runs on the process that owns the window.
  //
  // Reading a week of sessions is honest work and there is no clever way to skip it: every
  // record inside the window counts. What there is no excuse for is doing all of it before the
  // interface may repaint. Measured on a real machine with about a gigabyte of session logs,
  // one first scan took over two minutes - the app was simply dead from the moment a
  // repository finished loading, which is exactly how it was reported.
  //
  // So each pass spends a fixed slice and stops. Sessions already read are remembered, so the
  // next poll starts where this one gave up and the figures fill in over a few seconds instead
  // of arriving all at once. Newest first, so what fills in first is what is being looked at.
  // Wall clock, not `at`: callers pass `at` to pin the window, including dates in the past.
  const deadline = Date.now() + SCAN_BUDGET_MS;
  let ranOut = false;
  const queue = rolloutFiles(at)
    .map((f) => { let m = 0; try { m = fs.statSync(f).mtimeMs; } catch {} return { f, m }; })
    .sort((a, b) => b.m - a.m);
  for (const { f: full } of queue) {
    // Decide ownership from the cheap head read FIRST. Priming every session on the machine
    // before checking cost 1.2 s of blocking work on the main process; only this repository's
    // sessions are worth reading through.
    if (!insideRepo(cwdOf(full), repoPath)) continue;
    // Already-read sessions cost nothing to revisit, so the budget only guards new work.
    if (Date.now() > deadline && !seen.has(full)) { ranOut = true; continue; }
    readTail(full, Math.min(from, fiveFrom), deadline);
    const rec = seen.get(full);
    if (!rec) continue;
    mine.push(full);
    files++;
    for (const [slot, b] of rec.buckets) {
      if (slot + BUCKET > from && slot <= at && (b.fresh || b.cached)) activitySlots.add(slot);
      if (slot >= from) { week.fresh += b.fresh; week.cached += b.cached; week.out += b.out; week.write += b.write; }
      if (slot >= fiveFrom) { five.fresh += b.fresh; five.cached += b.cached; five.out += b.out; five.write += b.write; }
    }
  }
  // Same cost weighting as the Claude reader, so two connectors are comparable.
  const { weigh } = require('./claude-usage');
  weigh(week); weigh(five);
  // The usage service normally caches a complete answer for several refreshes. A partial
  // first scan needs a much shorter TTL so the next slice continues promptly.
  const partial = ranOut || mine.some((file) => {
    const rec = seen.get(file);
    return !!(rec && (rec.back || rec.pendingAppend));
  });
  return { ok: true, week, five, files, prompts: recentPrompts(mine, 3), searched: sessionsRoot(), partial,
    activity: require('./usage-activity').activityOf(activitySlots, from, at, partial) };
}

/** How much of the tail to read when looking for the most recent prompts. */
const PROMPT_TAIL = 1024 * 1024;

// Parsed prompt tails are immutable until the JSONL file changes. Retaining them by stat
// identity prevents another 1 MB read and JSON parse for every matched session after the
// top-level usage TTL expires.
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
    promptCache.delete(file);
    promptCache.set(file, cached);
    return cached.turns;
  }

  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const start = Math.max(0, st.size - PROMPT_TAIL);
      const buf = readBytes(fd, st.size - start, start);
      text = buf.toString('utf8');
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    } finally { fs.closeSync(fd); }
  } catch {
    promptCache.delete(file);
    return [];
  }

  const turns = [];
  let cur = null;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let j = null;
    try { j = JSON.parse(line); } catch { continue; }
    const p = j.payload || {};
    if (j.type === 'event_msg' && p.type === 'user_message') {
      const said = String(p.message || p.text || p.content || '').trim().replace(/\s+/g, ' ');
      if (!said || said.startsWith('<')) { cur = null; continue; }
      cur = { at: Date.parse(j.timestamp || '') || 0, text: said.slice(0,512), fresh: 0, cached: 0 };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    const n = tokensOf(turnUsage(j));
    if (!n.fresh && !n.cached) continue;
    cur.fresh += n.fresh; cur.cached += n.cached;
  }
  return rememberPromptTurns(file, st, turns);
}

/**
 * The last few prompts in these sessions, with what each one cost.
 *
 * Codex files a typed turn as an `event_msg` of payload type `user_message`, which is the one
 * to key on: the `response_item` messages with role "user" also carry harness-injected context
 * that nobody typed. Read forwards from the tail, since attributing spend needs order.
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

module.exports = { forRepo, tokensOf, sessionsRoot, recentPrompts };
