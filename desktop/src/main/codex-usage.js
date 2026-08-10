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
const os = require('os');
const path = require('path');
const { insideRepo } = require('./usage-scope');

const HOUR = 3600 * 1000;
const WEEK = 7 * 24 * HOUR;
const BUCKET = 5 * 60 * 1000;
const CHUNK = 1024 * 1024;
/** Enough for the session_meta line, which is first and small. */
const HEAD = 16 * 1024;

function sessionsRoot() {
  return path.join(os.homedir(), '.codex', 'sessions');
}

// file -> { size, cwd, buckets: Map<bucketStart, {fresh, cached}> }
const seen = new Map();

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
  if (cwds.has(file)) return cwds.get(file);
  let cwd = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.allocUnsafe(Math.min(HEAD, size));
      fs.readSync(fd, buf, 0, buf.length, 0);
      const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.toString('utf8'));
      if (m) cwd = JSON.parse('"' + m[1] + '"');
    } finally { fs.closeSync(fd); }
  } catch { cwd = ''; }
  cwds.set(file, cwd);
  return cwd;
}

/** First sight of a file: walk back from the end until the entries predate the window. */
function primeBackwards(fd, rec, size, cutoff) {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - CHUNK);
    const buf = Buffer.allocUnsafe(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    // Away from the file start the chunk opens mid-line; the next read is made to end exactly
    // at the newline before it, so that line arrives whole rather than being dropped.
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

function readTail(file, cutoff) {
  let st;
  try { st = fs.statSync(file); } catch { return; }
  let rec = seen.get(file);
  const fresh = !rec || st.size < rec.size;
  if (fresh) rec = { size: 0, buckets: new Map() };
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
      if (now - st.mtimeMs > WEEK && !seen.has(full)) continue;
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
  try { fs.readdirSync(path.join(os.homedir(), '.codex')); } catch { installed = false; }
  if (!installed) return { ok: false, reason: 'not-installed' };

  const at = now || Date.now();
  const fiveFrom = at - 5 * HOUR;
  const week = { fresh: 0, cached: 0, out: 0, write: 0 };
  const five = { fresh: 0, cached: 0, out: 0, write: 0 };
  let files = 0;
  const mine = [];
  for (const full of rolloutFiles(at)) {
    // Decide ownership from the cheap head read FIRST. Priming every session on the machine
    // before checking cost 1.2 s of blocking work on the main process; only this repository's
    // sessions are worth reading through.
    if (!insideRepo(cwdOf(full), repoPath)) continue;
    readTail(full, from);
    const rec = seen.get(full);
    if (!rec) continue;
    mine.push(full);
    files++;
    for (const [slot, b] of rec.buckets) {
      if (slot >= from) { week.fresh += b.fresh; week.cached += b.cached; week.out += b.out; week.write += b.write; }
      if (slot >= fiveFrom) { five.fresh += b.fresh; five.cached += b.cached; five.out += b.out; five.write += b.write; }
    }
  }
  // Same cost weighting as the Claude reader, so two connectors are comparable.
  const { weigh } = require('./claude-usage');
  weigh(week); weigh(five);
  return { ok: true, week, five, files, prompts: recentPrompts(mine, 3), searched: sessionsRoot() };
}

/** How much of the tail to read when looking for the most recent prompts. */
const PROMPT_TAIL = 1024 * 1024;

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
    let text = '';
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const start = Math.max(0, st.size - PROMPT_TAIL);
        const buf = Buffer.allocUnsafe(st.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.toString('utf8');
        if (start > 0) text = text.slice(text.indexOf('\n') + 1);
      } finally { fs.closeSync(fd); }
    } catch { continue; }

    let cur = null;
    for (const line of text.split('\n')) {
      if (!line) continue;
      let j = null;
      try { j = JSON.parse(line); } catch { continue; }
      const p = j.payload || {};
      if (j.type === 'event_msg' && p.type === 'user_message') {
        const said = String(p.message || p.text || p.content || '').trim().replace(/\s+/g, ' ');
        if (!said || said.startsWith('<')) { cur = null; continue; }
        cur = { at: Date.parse(j.timestamp || '') || 0, text: said, fresh: 0, cached: 0 };
        turns.push(cur);
        continue;
      }
      if (!cur) continue;
      const n = tokensOf(turnUsage(j));
      if (!n.fresh && !n.cached) continue;
      cur.fresh += n.fresh; cur.cached += n.cached;
    }
  }
  turns.sort((a, b) => a.at - b.at);
  return turns.slice(-Math.max(1, limit || 3)).reverse();
}

module.exports = { forRepo, tokensOf, sessionsRoot, recentPrompts };
