'use strict';

/**
 * AI connectors - the things whose spend GitConnector reports.
 *
 * There is one today, Claude Code, and the shape here exists so the second one costs an entry
 * rather than a rewrite. A connector is:
 *
 *   { id, label, read(repoPath, opts) -> { ok, week, five, repo, resetAt, nextResetAt } }
 *
 * `week` and `five` are `{ fresh, cached }` token counts; `repo` is the open repository's
 * share of `week`. Everything downstream - the IPC payload, the title-bar chips, the
 * calibration - is written against that shape and not against Claude, so adding, say, a
 * ChatGPT reader means writing one `read` and listing it below.
 *
 * Whatever the source, the same two rules hold and are the reason for the shape:
 *  - the allowance resets on a wall-clock boundary, not on a rolling window;
 *  - the allowance is per ACCOUNT, so `week` sums every project on the machine and `repo` is
 *    only ever a breakdown of it.
 */

const claude = require('./claude-usage');
const codex = require('./codex-usage');

/**
 * The reset boundary for one connector.
 *
 * Each has its own: they are different accounts with different weeks, and sending a single
 * reset for all of them meant one connector's setting was quietly discarded.
 */
function resetFor(opts, id) {
  const all = (opts && opts.resets) || {};
  const r = all[id] || {};
  return {
    dow: Number.isFinite(r.dow) ? r.dow : 3,
    min: Number.isFinite(r.min) ? r.min : 17 * 60 + 59,
  };
}

const CONNECTORS = [
  {
    id: 'claude',
    label: 'Claude Code',
    read: (repoPath, opts) => {
      const r = resetFor(opts, 'claude');
      return claude.forRepo(repoPath, { resetDow: r.dow, resetMin: r.min });
    },
  },
  {
    // Codex is the ChatGPT CLI. It keeps no weekly-reset concept of its own, so it is measured
    // over the same period as Claude - one boundary for the whole panel is what makes the two
    // figures comparable.
    id: 'codex',
    label: 'Codex (ChatGPT)',
    read: (repoPath, opts) => {
      const now = Date.now();
      const r = resetFor(opts, 'codex');
      const from = claude.lastReset(now, r.dow, r.min);
      const u = codex.forRepo(repoPath, from, now);
      return u.ok ? Object.assign(u, { resetAt: from, nextResetAt: from + 7 * 24 * 3600 * 1000, now }) : u;
    },
  },
];

/**
 * Every connector that has something to report, in listing order.
 *
 * A connector that is simply not installed on this machine returns `ok:false` and is dropped -
 * an empty meter for a tool you do not use is noise. A connector that IS installed but has
 * spent nothing since the reset is kept: zero is the answer at the start of every week, and
 * hiding it there is what makes the reading look broken.
 */
function usageAll(repoPath, opts) {
  const setup = require('./agent-setup');
  const out = [];
  for (const c of CONNECTORS) {
    // Only CONNECTED agents are reported. The logs stay on disk after an agent is
    // disconnected, so reading them alone would keep its figure on screen and make the switch
    // in Settings look like it did nothing. Nothing is deleted or forgotten either - the
    // counts are read from those same logs again the moment it is reconnected.
    let connected = false;
    try {
      // Incomplete/disconnected hooks cannot be installed, regardless of Node health.
      // Even the worker need not start an external process for unused connectors.
      if (!setup.configuredStatusOf(c.id).complete) continue;
      connected = !!setup.statusOf(c.id).installed;
    } catch { connected = false; }
    if (!connected) continue;
    let u = null;
    try { u = c.read(repoPath, opts); } catch { u = null; }
    if (u && u.ok) out.push(Object.assign({ id: c.id, label: c.label }, u));
  }
  return { connectors: out };
}

module.exports = { usageAll, CONNECTORS };
