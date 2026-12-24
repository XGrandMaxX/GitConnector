'use strict';

/**
 * Lock domain model on top of GitStore.
 *
 * A "lock" (a.k.a. soft claim) records that some machine has local, not-yet-shared
 * changes to a file. Other machines see the lock and avoid touching that file.
 *
 * A file becomes FREE again only when the owner's working copy stops diverging from
 * the shared baseline - i.e. the change was either reverted (back to the original)
 * or merged (the shared branch now contains it and the owner is in sync). Both cases
 * reduce to: working blob == blob of that path on the integration branch.
 */

const {
  pathKey,
  nowIso,
  workingBlobHash,
  workingBlobHashBatch,
  blobAtRev,
  currentBranch,
  refExists,
  isAncestor,
  runGit,
} = require('./util');

/** git diff --quiet: true when the working tree copy of `relPath` equals `rev`. */
function unchangedVsRev(root, rev, relPath) {
  const r = runGit(['diff', '--quiet', rev, '--', `:(literal)${relPath}`], { cwd: root });
  return r.code === 0; // 0 = no difference, 1 = differs, other = error
}

/**
 * Everything a gc pass asks git about, asked ONCE for the whole set of paths.
 *
 * Evaluating one claim costs five or six git processes. That is invisible at five
 * claims and it is the whole story at 130: a commit moves HEAD, HEAD is part of every
 * claim's cache key, so one commit re-evaluates every claim - which measured 36 seconds
 * of process spawning on a real Unity checkout. Every question those processes answer
 * is per-path data from a handful of shared sources, so the pass now reads each source
 * once and the per-claim evaluation becomes map lookups.
 *
 * The evaluation functions take this as an optional trailing argument and fall back to
 * the live one-path lookups without it, so single-file callers (classify, the hook) are
 * unchanged.
 */
function gcPrecomp(root, cfg, paths, opts = {}) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const intExists = opts.intTip != null ? !!opts.intTip : refExists(root, intRef);
  const baselineRev = intExists ? intRef : 'HEAD';
  const working = opts.working || workingBlobHashBatch(root, paths);

  // Names only - the fingerprint the caller already read for its cache key carries them.
  const remoteRefs =
    opts.remoteFingerprint != null
      ? String(opts.remoteFingerprint).split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split(' ')[0])
      : (runGit(['for-each-ref', '--format=%(refname:short)', `refs/remotes/${cfg.remote}`], { cwd: root }).stdout || '')
          .split('\n').map((s) => s.trim()).filter(Boolean);
  // Lazy: a pass where every claim hits its verdict cache never asks these questions,
  // so the processes only run when some claim actually needs re-evaluating.
  // The stash, listed once per pass rather than per claim. Same lazy shape as the
  // branch list: a pass where every claim is plainly still diverging never asks.
  let _stashRefs = null;
  const stashRefsFn = () => {
    if (!_stashRefs) {
      const r = runGit(['rev-list', '-g', 'refs/stash'], { cwd: root });
      _stashRefs = r.ok ? r.stdout.split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean) : [];
    }
    return _stashRefs;
  };
  let _localRefs = null;
  const localRefsFn = () => {
    if (!_localRefs) {
      _localRefs = (runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: root }).stdout || '')
        .split('\n').map((s) => s.trim()).filter(Boolean);
    }
    return _localRefs;
  };

  // Every path that differs from the baseline, in one diff; membership is checked in
  // JS. Not a pathspec per claimed file - `git diff` never learned --pathspec-from-file,
  // and 130 paths on the command line flirt with the Windows argument limit. The same
  // comparison as unchangedVsRev (working tree vs rev). --no-renames because a claimed
  // path renamed away IS a divergence and rename detection would list only the new name.
  //
  // `ok` is carried because the direction of failure is not a detail here. The per-path
  // predicate this replaced returned r.code === 0, so a git error read as "differs" and
  // the claim stayed HELD. An empty set on error would read as "nothing differs" and
  // release every claim in the pass - and one file is enough to cause it: a required
  // clean filter that fails (a broken git-lfs on a Unity checkout) aborts the whole
  // diff. Callers must fall back per path rather than trust an errored set.
  let _diff = null;
  const diffFn = () => {
    if (!_diff) {
      if (!paths.length) return (_diff = { ok: true, set: new Set() });
      const r = runGit(['diff', '--name-only', '--no-renames', '-z', baselineRev], { cwd: root });
      const set = new Set();
      if (r.ok) for (const p of r.stdout.split('\0')) if (p) set.add(p);
      _diff = { ok: r.ok, set };
    }
    return _diff;
  };

  // Blob ids for every path at a given ref, one process per REF instead of one per
  // (ref, path) pair. cat-file answers one line per input line in order, so lines map
  // back to paths by index; anything that is not an object id (missing file, missing
  // ref) reads as null, same as blobAtRev.
  const blobCache = new Map(), blobFailures = new Set();
  const blobAt = (ref, relPath) => {
    let m = blobCache.get(ref);
    if (!m) {
      m = new Map();
      if (paths.length) {
        const r = runGit(['cat-file', '--batch-check=%(objectname)'], {
          cwd: root,
          input: paths.map((p) => `${ref}:${p}`).join('\n') + '\n',
        });
        const lines = r.ok ? r.stdout.split('\n') : [];
        if (lines[lines.length - 1] === '') lines.pop();
        let complete = r.ok && lines.length === paths.length;
        for (let i = 0; i < paths.length; i++) {
          const ln = (lines[i] || '').trim();
          if (!/^[0-9a-f]{40,64}$/.test(ln) && ln !== `${ref}:${paths[i]} missing`) complete = false;
          m.set(paths[i], /^[0-9a-f]{40,64}$/.test(ln) ? ln : null);
        }
        if (!complete) blobFailures.add(ref);
      }
      blobCache.set(ref, m);
    }
    if (m.has(relPath)) return m.get(relPath);
    const v = blobAtRev(root, ref, relPath); // a path outside the precomputed set
    m.set(relPath, v);
    return v;
  };

  let _branch = null;
  let _intTip = opts.intTip;
  let _baselineSha = intExists ? opts.intTip : opts.headTip;
  let _hunks = null;
  const baselineSha = () => {
    if (_baselineSha === undefined) _baselineSha = gitOutTip(root, baselineRev);
    return _baselineSha;
  };
  const hunksFor = relPath => {
    const sha = baselineSha();
    if (!sha) return working.get(relPath) != null
      ? taggedRegions([{ ...WHOLE_RANGE }], { ref: baselineRev, sha: null, blob: null }) : null;
    const baseline = { ref: baselineRev, sha, blob: blobAt(sha, relPath) };
    if (blobFailures.has(sha)) return null;
    if (baseline.blob === null) {
      if (working.get(relPath) != null) return taggedRegions([{ ...WHOLE_RANGE }], baseline);
      // A failed clean filter/hash is not proof that a new file disappeared.
      const path = require('path'), absolute = path.resolve(root, relPath), relative = path.relative(path.resolve(root), absolute);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
      try { require('fs').lstatSync(absolute); return null; }
      catch (error) { return error.code === 'ENOENT' ? taggedRegions([], baseline) : null; }
    }
    if (!_hunks) {
      _hunks = new Map();
      const selected = [...new Set(opts.regionPaths || paths)];
      for (let start = 0; start < selected.length;) {
        const chunk = []; let size = 0;
        while (start < selected.length && chunk.length < 64) {
          const next = selected[start];
          if (chunk.length && size + next.length > 6000) break;
          chunk.push(next); size += next.length + 4; start++;
        }
        // Pin the same immutable base for every chunk. A failed or incomplete
        // diff is unknown for that whole chunk, never permission to release it.
        const result = runGit(['diff', '--raw', '-z', '--patch', '--no-abbrev',
          '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--unified=0',
          sha, '--', ...chunk], { cwd: root, env: { GIT_LITERAL_PATHSPECS: '1' }, maxBuffer: 16 * 1024 * 1024 });
        const parsed = result.ok ? parseHunkBatch(result.stdout, new Set(chunk)) : null;
        for (const file of chunk) _hunks.set(file, parsed ? parsed.get(file) || [] : null);
      }
    }
    const ranges = _hunks.get(relPath);
    return ranges ? taggedRegions(ranges.map(range => ({ ...range })), baseline) : null;
  };
  return {
    intRef,
    intExists,
    get intTip() {
      if (_intTip === undefined) _intTip = gitOutTip(root, intRef);
      return _intTip;
    },
    baselineRev,
    working,
    remoteRefs,
    blobAt,
    hunksFor,
    get localRefs() { return localRefsFn(); },
    get stashRefs() { return stashRefsFn(); },
    get diff() { return diffFn(); },
    get branch() {
      if (_branch === null) _branch = currentBranch(root);
      return _branch;
    },
  };
}

// --raw -z supplies exact paths (including quotes/spaces) in the same diffcore
// order as the patch sections. Never derive a path from a quoted patch heading.
function parseHunkBatch(text, allowed) {
  if (!text) return new Map();
  const split = text.indexOf('\0\0');
  if (split < 0) return null;
  const raw = text.slice(0, split).split('\0');
  const patches = text.slice(split + 2).split(/^diff --git /m);
  if (raw.length % 2 || patches[0] !== '' || patches.length - 1 !== raw.length / 2) return null;
  const result = new Map();
  for (let i = 0; i < raw.length; i += 2) {
    const header = /^:\d{6} \d{6} [a-f0-9]{40,64} [a-f0-9]{40,64} ([MADT])$/.exec(raw[i]);
    const file = raw[i + 1];
    if (!header || !allowed.has(file) || result.has(file)) return null;
    const ranges = [];
    for (const line of patches[i / 2 + 1].split('\n')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]), count = match[2] == null ? 1 : Number(match[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || ranges.length >= 10000) return null;
      ranges.push({ s: start, e: count ? start + count - 1 : start });
    }
    // Binary/type/mode-only changes have no text hunks but remain real work.
    result.set(file, ranges.length ? ranges : [{ ...WHOLE_RANGE }]);
  }
  return result;
}

function gitOutTip(root, ref) {
  const result = runGit(['rev-parse', '--verify', '--quiet', ref], { cwd: root });
  return result.ok ? result.stdout.trim() : null;
}

/** Git-ignored untracked paths are local data, not automatic shared claims. */
function eligibleAutomaticPaths(root, paths, cfg) {
  if (!paths.length) return { ok: true, paths: new Set() };
  const eligible = new Set();
  let batch = [], chars = 0;
  const flush = () => {
    if (!batch.length) return true;
    const result = runGit(['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--',
      ...batch.map(p => ':(literal)' + p)], { cwd: root });
    if (result.ok) for (const p of result.stdout.split('\0')) if (p) eligible.add(p);
    batch = []; chars = 0; return result.ok;
  };
  for (const p of paths) {
    if (chars + p.length + 20 > 16000 && !flush()) return { ok: false, paths: new Set() };
    batch.push(p); chars += p.length + 20;
  }
  if (!flush()) return { ok: false, paths: new Set() };
  const fs = require('fs'), path = require('path');
  const deleted = paths.filter(p => !eligible.has(p) && !fs.existsSync(path.resolve(root, p)) && !/[\r\n\0]/.test(p));
  if (deleted.length) {
    cfg = cfg || require('./config').loadLocalConfig(root);
    const result = runGit(['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
      cwd: root, input: deleted.map(p => `${cfg.remote}/${cfg.integrationBranch}:${p}`).join('\n') + '\n',
    });
    if (!result.ok) return { ok: false, paths: new Set() };
    result.stdout.split('\n').slice(0,deleted.length).forEach((line,i) => { if (/^[a-f0-9]{40,64} blob$/.test(line.trim())) eligible.add(deleted[i]); });
  }
  return { ok: true, paths: eligible };
}

const WHOLE_RANGE = { s: 1, e: 1e9 };

/**
 * Unity treats an asset under Assets/ and its adjacent .meta file as one logical
 * object. Keep the helper in the shared engine so the CLI, hooks and desktop do
 * not each invent a slightly different definition of the pair.
 */
function coordinationUnitPaths(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/');
  const lower = rel.toLowerCase();
  if (!(lower === 'assets' || lower.startsWith('assets/'))) return [rel];
  if (lower.endsWith('.meta')) return [rel.slice(0, -5), rel];
  return [rel, `${rel}.meta`];
}

function relatedCoordinationPaths(relPath) {
  return coordinationUnitPaths(relPath).filter((p) => p !== String(relPath || '').replace(/\\/g, '/'));
}

/** Integration-branch identity used as the coordinate system for line claims. */
function regionBaseline(root, cfg, relPath) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const ref = refExists(root, intRef) ? intRef : 'HEAD';
  const r = runGit(['rev-parse', '--verify', ref], { cwd: root });
  return {
    ref,
    sha: r.ok ? r.stdout.trim() : null,
    // The file blob is the actual line-number coordinate system. Keep the commit
    // too for diagnostics, but do not reject two commits that changed unrelated files.
    blob: relPath ? blobAtRev(root, ref, relPath) : null,
  };
}

function taggedRegions(regions, baseline) {
  const out = regions;
  Object.defineProperties(out, {
    baselineRef: { value: baseline.ref, enumerable: false },
    baselineSha: { value: baseline.sha, enumerable: false },
    baselineBlob: { value: baseline.blob, enumerable: false },
  });
  return out;
}

/** Simple glob -> RegExp (`*` within a segment, `**` across; no-slash pattern -> basename). */
function globToRe(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') { if (glob[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$');
}
function matchesIgnore(relPath, patterns) {
  const base = relPath.split('/').pop();
  for (const p of patterns || []) {
    const re = globToRe(p);
    if (re.test(relPath)) return true;
    if (!p.includes('/') && re.test(base)) return true;
  }
  return false;
}

/** How a file should be coordinated: 'ignore' | 'lite' (line-level) | 'file' (whole). */
function lockModeFor(relPath, cfg) {
  // Every script in a Unity project lives under Assets/ next to its .meta. Forcing that
  // pair to whole-file made every .cs edit lock the entire file, so two people could no
  // longer work in different methods. The pair is still one unit where it matters: the
  // .meta itself is never mergeable, and coordinationConflict / the PreToolUse pair check
  // treat a teammate's LINE claim on X.cs as a claim on X.cs.meta and vice versa.
  const dot = relPath.lastIndexOf('.');
  const ext = dot >= 0 ? relPath.slice(dot).toLowerCase() : '';
  const lite = (cfg.liteLockTypes || []).map((x) => x.toLowerCase());
  return lite.includes(ext) ? 'lite' : 'file';
}

/** Store path for a per-owner region claim (many owners can hold regions on one file). */
function regionStorePath(relPath, owner) {
  return `locks/${pathKey(relPath)}/o-${pathKey(owner)}.json`;
}

/** True if two inclusive line ranges overlap (touching counts as overlap). */
function rangesOverlap(a, b) {
  return a.s <= b.e && b.s <= a.e;
}
function anyOverlap(range, ranges) {
  return (ranges || []).some((r) => rangesOverlap(range, r));
}

/**
 * The line ranges (in BASE coordinates) that the working copy has changed for `relPath`,
 * via `git diff -U0 <base>`. Base = integration branch if available, else HEAD. Because
 * everyone diffs against the same base, these ranges are directly comparable across
 * machines and overlap == a real git merge conflict.
 */
function fileHunks(root, cfg, relPath, pre = null) {
  if (pre && typeof pre.hunksFor === 'function') return pre.hunksFor(relPath);
  const baseline = regionBaseline(root, cfg, relPath);
  const base = baseline.ref;
  const baseBlob = blobAtRev(root, base, relPath);
  baseline.blob = baseBlob;
  if (baseBlob === null) {
    // Not on base: a brand-new file -> treat as the whole file.
    return taggedRegions(workingBlobHash(root, relPath) !== null ? [{ ...WHOLE_RANGE }] : [], baseline);
  }
  const r = runGit(['diff', '--unified=0', base, '--', `:(literal)${relPath}`], { cwd: root });
  // null means "could not answer". It must never be confused with [] (proved no
  // differences), because GC interprets [] as permission to release a claim.
  if (!r.ok) return null;
  if (!r.stdout) return taggedRegions([], baseline);
  const ranges = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (!m) continue;
    const s = parseInt(m[1], 10);
    const cnt = m[2] != null ? parseInt(m[2], 10) : 1;
    ranges.push({ s, e: cnt === 0 ? s : s + cnt - 1 }); // cnt 0 = insertion at line s
  }
  return taggedRegions(ranges, baseline);
}

/**
 * Translate a line range from YOUR working file into BASE (integration-branch) line
 * numbers.
 *
 * Stored regions are in base coordinates on purpose: that is the one axis every
 * machine shares, which is what makes "do our edits overlap" answerable at all. But a
 * range measured in your working file is on a DIFFERENT axis as soon as you have your
 * own unpushed edits above it - insert 200 lines near the top and your line 400 is
 * base line 200. Comparing the two directly produced both false blocks and, worse,
 * silently missed conflicts.
 *
 * The mapping comes from the same `git diff -U0` we already use: each hunk gives
 * (base start,count) -> (working start,count), and everything between hunks shifts by
 * a running offset.
 */
function workingRangeToBase(root, cfg, relPath, range) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const base = refExists(root, intRef) ? intRef : 'HEAD';
  if (blobAtRev(root, base, relPath) === null) return { ...range }; // new file: whole-file anyway
  const r = runGit(['diff', '--unified=0', base, '--', `:(literal)${relPath}`], { cwd: root });
  if (!r.ok) return { ...WHOLE_RANGE }; // unknown mapping -> conservatively overlap
  if (!r.stdout) return { ...range }; // identical to base -> same axis
  const hunks = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? /.exec(line);
    if (!m) continue;
    hunks.push({
      oldStart: parseInt(m[1], 10),
      oldCount: m[2] != null ? parseInt(m[2], 10) : 1,
      newStart: parseInt(m[3], 10),
      newCount: m[4] != null ? parseInt(m[4], 10) : 1,
    });
  }
  if (!hunks.length) return { ...range };

  const toBase = (workingLine) => {
    let offset = 0;
    for (const h of hunks) {
      const newEnd = h.newStart + h.newCount - 1;
      if (h.newCount > 0 && workingLine >= h.newStart && workingLine <= newEnd) {
        // Inside a changed hunk: claim the whole corresponding base span, which is the
        // conservative answer (an insertion has no base line of its own).
        return { s: h.oldStart, e: h.oldStart + Math.max(h.oldCount, 1) - 1 };
      }
      if (workingLine > newEnd) offset += h.oldCount - h.newCount;
      else break;
    }
    return { s: workingLine + offset, e: workingLine + offset };
  };

  if (range.e >= 1e9) return { ...range }; // whole-file range stays whole-file
  const a = toBase(range.s);
  const b = toBase(range.e);
  return { s: Math.min(a.s, b.s), e: Math.max(a.e, b.e) };
}

/** All region claim records other owners hold on `relPath` (excluding `selfOwner`).
 * `inactiveOwners` is optional so older hook callers keep their existing contract while
 * roster-aware desktop checks can ignore people the verified access lease retired. */
function otherRegionRecords(store, relPath, selfOwner, inactiveOwners = null) {
  const out = [];
  for (const p of store.listPrefix(`locks/${pathKey(relPath)}/`)) {
    const raw = store.read(p);
    if (!raw) continue;
    try {
      const rec = JSON.parse(raw);
      if (
        rec.status === 'active' && rec.owner !== selfOwner &&
        !(inactiveOwners && inactiveOwners.has(rec.owner))
      ) out.push(rec);
    } catch {
      /* skip */
    }
  }
  return out;
}

/** Own region record for a file (or null). */
function ownRegionRecord(store, relPath, owner) {
  const raw = store.read(regionStorePath(relPath, owner));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function makeRegionRecord(root, cfg, relPath, regions, opts = {}) {
  const now = nowIso();
  const baseline = regions && regions.baselineSha !== undefined
    ? { ref: regions.baselineRef, sha: regions.baselineSha, blob: regions.baselineBlob }
    : regionBaseline(root, cfg, relPath);
  const working = workingBlobHash(root, relPath);
  return {
    path: relPath,
    owner: cfg.owner,
    mode: 'lite',
    regions,
    branch: currentBranch(root),
    // Which branch THIS machine resolves claims against. Published so a teammate whose
    // copy disagrees is visible: they hold every lock forever, and until now the only
    // symptom was somebody else asking why a file never freed.
    integrationBranch: cfg.integrationBranch || null,
    // Line numbers only have meaning on the exact base commit that produced them.
    // A branch name is insufficient: two machines can have different origin/dev tips.
    baselineRef: baseline.ref || null,
    baselineSha: baseline.sha || null,
    baselineBlob: baseline.blob || null,
    baseBlob: baseline.blob || null,
    workingHash: working,
    divergedBlob: working,
    everDiverged: regions.length > 0,
    workBranch: currentBranch(root),
    note: opts.note || '',
    origin: opts.origin || 'auto-edit',
    status: 'active',
    createdAt: opts.createdAt || now,
    updatedAt: now,
    ttlHours: cfg.ttlHours,
  };
}

/**
 * For a LITE file: is the intended edit `targetRange` in conflict with another owner?
 * Returns { conflict:bool, owner, kind } where kind is 'region' (overlapping lines) or
 * 'file' (someone escalated to a whole-file lock on this path).
 */
function classifyRegionEdit(store, cfg, relPath, targetRange, root, inactiveOwners = null) {
  const whole = getLock(store, relPath);
  // Only a DELIBERATE escalation blocks the whole file. This used to test
  // `mode !== 'lite'`, which was true for every record ever minted by
  // makeClaimRecord (it set no mode at all) - so a single Lock click, or any
  // auto-claim, made an entire .cs untouchable no matter which lines you wanted.
  // Records written before `escalated` existed are treated as advisory: they say
  // "someone is working here", not "keep out".
  if (
    whole &&
    whole.status === 'active' &&
    whole.owner !== cfg.owner &&
    !(inactiveOwners && inactiveOwners.has(whole.owner)) &&
    whole.escalated === true &&
    !isExpired(whole, cfg.ttlHours) &&
    !claimSettledElsewhere(root, cfg, whole)
  ) {
    return { conflict: true, owner: whole.owner, kind: 'file' };
  }
  const advisory =
    whole && whole.status === 'active' && whole.owner !== cfg.owner && whole.mode !== 'lite'
      ? { owner: whole.owner, kind: 'legacy-file' }
      : null;
  for (const rec of otherRegionRecords(store, relPath, cfg.owner, inactiveOwners)) {
    if (isExpired(rec, cfg.ttlHours)) continue;
    // Their work reached the server, so these lines are no longer anybody's to hold.
    if (claimSettledElsewhere(root, cfg, rec)) continue;
    if (root && (rec.baselineBlob || rec.baselineSha)) {
      const ours = regionBaseline(root, cfg, relPath);
      const sameAxis = rec.baselineBlob != null
        ? ours.blob === rec.baselineBlob
        : ours.sha && ours.sha === rec.baselineSha;
      if (!sameAxis) {
        return {
          conflict: true,
          owner: rec.owner,
          kind: 'baseline',
          at: rec.regions || [],
          baseline: rec.baselineSha,
          localBaseline: ours.sha,
          baselineBlob: rec.baselineBlob || null,
          localBaselineBlob: ours.blob || null,
        };
      }
    }
    if (anyOverlap(targetRange, rec.regions || [])) {
      return { conflict: true, owner: rec.owner, kind: 'region', at: rec.regions };
    }
  }
  return { conflict: false, advisory };
}

/**
 * Any active foreign ownership record on exactly one path. Unlike classify(),
 * advisory line claims count: when checking the other half of a Unity pair, even
 * non-overlapping lines belong to the same logical asset transaction.
 */
function foreignClaimOnPath(store, cfg, relPath, root, inactiveOwners = null) {
  for (const whole of wholeClaimRecords(store, relPath)) {
    if (
      whole.status === 'active' && whole.owner !== cfg.owner &&
      !(inactiveOwners && inactiveOwners.has(whole.owner)) &&
      !isExpired(whole, cfg.ttlHours) &&
      !claimSettledElsewhere(root, cfg, whole)
    ) return whole;
  }
  for (const rec of otherRegionRecords(store, relPath, cfg.owner, inactiveOwners)) {
    if (isExpired(rec, cfg.ttlHours)) continue;
    if (claimSettledElsewhere(root, cfg, rec)) continue;
    return rec;
  }
  return null;
}

/** Foreign claim on this path or either member of its Unity asset/.meta unit. */
function coordinationConflict(store, cfg, relPath, root, inactiveOwners = null) {
  for (const p of coordinationUnitPaths(relPath)) {
    const lock = foreignClaimOnPath(store, cfg, p, root, inactiveOwners);
    if (lock) return { conflict: true, owner: lock.owner, lock, claimPath: p, related: p !== relPath };
  }
  return { conflict: false, owner: null, lock: null, claimPath: null, related: false };
}

/**
 * Does the owner's working copy of `relPath` diverge from the shared baseline?
 * This is the single source of truth for "busy vs free":
 *   - shared branch has the file  -> use `git diff` (robust to CRLF/gitattributes)
 *   - shared branch lacks the file -> a locally-present file is a new/untracked
 *     divergence; an absent file means both sides agree it's gone.
 * Falls back to HEAD when no remote/integration branch is available (offline mode).
 */
function divergesFromShared(root, cfg, relPath, pre) {
  if (pre) {
    const baselineBlob = pre.blobAt(pre.baselineRev, relPath);
    const wh = pre.working.has(relPath) ? pre.working.get(relPath) : workingBlobHash(root, relPath);
    if (baselineBlob === null) return wh !== null;
    const d = pre.diff;
    // The batched diff failed, so it knows nothing about this path. Ask about this path
    // alone - failing back to the safe answer (held) rather than the cheap one (free).
    if (!d.ok) return !unchangedVsRev(root, pre.baselineRev, relPath);
    return d.set.has(relPath);
  }
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const baselineRev = refExists(root, intRef) ? intRef : 'HEAD';
  const baselineBlob = blobAtRev(root, baselineRev, relPath); // null if not present there
  const workingExists = workingBlobHash(root, relPath) !== null;
  if (baselineBlob === null) {
    // Not on the shared branch: diverges iff the file exists locally (new file).
    return workingExists;
  }
  // Present on the shared branch: git diff handles content, deletions, and CRLF.
  return !unchangedVsRev(root, baselineRev, relPath);
}

function directLockStorePath(repoRelPath) {
  return `locks/${pathKey(repoRelPath)}.json`;
}

function lockStorePath(repoRelPath) {
  // Both halves of a Unity unit must contend on the same compare-and-swap key. The
  // asset path is canonical, so existing asset-side records remain fully compatible;
  // getLock/foreignClaimOnPath also read the legacy meta-only key during migration.
  return directLockStorePath(coordinationUnitPaths(repoRelPath)[0]);
}

function lockStorePaths(repoRelPath) {
  return [...new Set([lockStorePath(repoRelPath), directLockStorePath(repoRelPath)])];
}

function recordStorePath(rec) {
  return rec && rec._storePath ? rec._storePath : lockStorePath(rec && rec.path);
}

function parseStoredLock(store, storePath) {
  const versioned = typeof store.readVersioned === 'function'
    ? store.readVersioned(storePath)
    : { content: store.read(storePath), oid: null };
  if (!versioned.content) return null;
  try {
    const rec = JSON.parse(versioned.content);
    Object.defineProperty(rec, '_storePath', {
      value: storePath,
      enumerable: false,
      configurable: false,
    });
    if (versioned.oid) {
      Object.defineProperty(rec, '_storeOid', {
        value: versioned.oid,
        enumerable: false,
        configurable: false,
      });
    }
    return rec;
  } catch {
    return null;
  }
}

function wholeClaimRecords(store, repoRelPath) {
  return lockStorePaths(repoRelPath).map((p) => parseStoredLock(store, p)).filter(Boolean);
}

/**
 * A released lock is stored as a TOMBSTONE (status:'released'), not deleted - because
 * the registry is merged as a union of trees and a plain deletion would be resurrected
 * from another machine that still has the active record. The tombstone carries a fresh
 * updatedAt so the union's newest-wins rule retires the lock everywhere. One file per
 * path means tombstones don't accumulate (a re-claim overwrites the same file).
 */
function tombstoneRecord(rec) {
  return { ...rec, status: 'released', updatedAt: nowIso() };
}

/**
 * Staleness is judged from the VIEWER's ttl policy (a local safety valve: "ignore
 * locks older than N hours"), falling back to the lock's own declared ttl.
 */
function isExpired(rec, viewerTtlHours) {
  const ttl = viewerTtlHours != null ? viewerTtlHours : rec.ttlHours || 72;
  const updated = Date.parse(rec.updatedAt || rec.createdAt || 0);
  if (!updated) return false;
  return Date.now() - updated > ttl * 3600 * 1000;
}

/**
 * How old a claim that still holds work may get before its owner's app renews it.
 *
 * Only the `ttlHours` expiry depends on this. "Are they at their computer" is answered by the
 * one presence record a person has: renewing every claim every three minutes for that made
 * thirty claims rewrite and re-send thirty records twenty times an hour on every machine.
 */
function refreshMs(cfg, ttlHours = (cfg && cfg.ttlHours) || 72) {
  return Math.min(6, ttlHours / 4) * 3600000;
}

/** Read all active lock records from the store. */
function allLocks(store) {
  const out = [];
  for (const p of store.listPrefix('locks/')) {
    const rec = parseStoredLock(store, p);
    if (rec) out.push(rec);
  }
  return out;
}

/** Where the flat, machine-readable index of active locks lives in the registry. */
const INDEX_PATH = 'index/locks.tsv';

/**
 * A plain-text mirror of who holds what.
 *
 * The real records are JSON keyed by the SHA-1 of the path, which is fine for this app
 * and useless to anything else. A git hook has to answer "is this file taken?" from a
 * shell, on a machine that may have neither Node nor this app installed - so the same
 * facts are also written as tab-separated lines that grep can read.
 *
 * Regenerated inside the SAME commit as the change it describes, so the index can never
 * disagree with the records it mirrors.
 *
 * @param {object} store           the GitStore
 * @param {Array}  pendingChanges  writes about to be committed, applied on top
 * @returns {{path: string, content: string}} one more change for that commit
 */
/** When this claim stops counting, in unix seconds. 0 when it cannot be worked out. */
function expirySeconds(rec, store) {
  const t = Date.parse(rec.updatedAt || '');
  if (!Number.isFinite(t)) return 0;
  const ttl = (store && store.ttlHours) || 72;
  return Math.floor(t / 1000) + Math.round(ttl * 3600);
}

function locksIndexChange(store, pendingChanges) {
  // Apply pending writes by their registry key first. Unity asset and .meta claims share
  // one key, so a new meta record replaces the prior asset record even though rec.path
  // differs. Keying this intermediate view by rec.path would leave the overwritten owner
  // behind in the shell-hook index.
  const byStorePath = new Map();
  for (const rec of allLocks(store)) byStorePath.set(recordStorePath(rec), rec);
  for (const ch of pendingChanges || []) {
    if (!ch || !ch.path || !ch.path.startsWith('locks/')) continue;
    try { byStorePath.set(ch.path, JSON.parse(ch.content)); } catch { /* not a lock record */ }
  }

  const byPath = new Map();
  const take = (rec) => {
    if (!rec || !rec.path) return;
    if (rec.status !== 'active') { byPath.delete(rec.path + '|' + rec.owner); return; }
    byPath.set(rec.path + '|' + rec.owner, rec);
  };
  for (const rec of byStorePath.values()) take(rec);

  const lines = [
    '# Active file claims, mirrored from the JSON records for tools that cannot read them.',
    '# path\towner\tmode\tbranch\tupdatedAt\texpiresAt',
    '# mode: file = whole file, lite = line ranges. expiresAt: unix seconds, 0 = unknown.',
  ];
  for (const rec of [...byPath.values()].sort((a, b) => String(a.path).localeCompare(String(b.path)))) {
    lines.push([
      String(rec.path).replace(/\t/g, ' '),
      String(rec.owner || '').replace(/\t/g, ' '),
      rec.mode === 'lite' ? 'lite' : 'file',
      String(rec.branch || '').replace(/\t/g, ' '),
      String(rec.updatedAt || ''),
      // Precomputed so a POSIX shell can tell a live claim from an abandoned one with
      // `date +%s` and nothing else - no date parsing, no Node, no GNU-only flags.
      expirySeconds(rec, store),
    ].join('\t'));
  }
  return { path: INDEX_PATH, content: lines.join('\n') + '\n' };
}

/**
 * Keep the flat index in step with every lock write on this store.
 *
 * Called once where the store is built; after that no write can miss it.
 */
function attachIndex(store) {
  store.augment = (changes) => {
    if (!(changes || []).some((c) => c && c.path && c.path.startsWith('locks/'))) return changes;
    return changes.concat(locksIndexChange(store, changes));
  };
  return store;
}

function getLock(store, repoRelPath) {
  const records = wholeClaimRecords(store, repoRelPath);
  const active = records.filter((r) => r.status === 'active');
  const pool = active.length ? active : records;
  return pool.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))[0] || null;
}

/**
 * Create or refresh a claim for `repoRelPath` owned by `cfg.owner`.
 * Captures the baseline blobs so we can later detect "reverted" vs "merged".
 */
function makeClaimRecord(root, cfg, repoRelPath, opts = {}, pre) {
  // Roughly ten git processes without `pre`, which is fine for one file from a hook and
  // was 20+ seconds of busy spinner when the desktop auto-claimed a 130-file change set.
  const everDiverged = !!opts.everDiverged || divergesFromShared(root, cfg, repoRelPath, pre);
  const headBlob = pre ? pre.blobAt('HEAD', repoRelPath) : blobAtRev(root, 'HEAD', repoRelPath);
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const intExists = pre ? pre.intExists : refExists(root, intRef);
  const baseBlob = intExists ? (pre ? pre.blobAt(intRef, repoRelPath) : blobAtRev(root, intRef, repoRelPath)) : headBlob;
  const wh = pre && pre.working.has(repoRelPath) ? pre.working.get(repoRelPath) : workingBlobHash(root, repoRelPath);
  const branchNow = pre ? pre.branch : currentBranch(root);
  const now = nowIso();
  return {
    path: repoRelPath,
    owner: cfg.owner,
    sessionId: opts.sessionId || null,
    branch: branchNow,
    // Which branch THIS machine resolves claims against. Published so a teammate whose
    // copy disagrees is visible: they hold every lock forever, and until now the only
    // symptom was somebody else asking why a file never freed.
    integrationBranch: cfg.integrationBranch || null,
    headBlob: headBlob || null,
    baseBlob: baseBlob || null,
    workingHash: wh,
    // A claim can be a pure INTENT to edit (file not yet changed). We only
    // auto-release once the file actually diverged and then came back to the
    // shared baseline (reverted or merged). Until it has diverged at least once,
    // the claim is held so pre-flight "claim before editing" actually protects it.
    everDiverged,
    // Where the work lives. A branch name for the UI to quote back; a commit sha for the
    // decision, because the sha survives the branch being renamed, deleted after a merge
    // request lands, or pruned - all of which used to read as "the work is shared".
    //
    // Set as soon as divergence is visible rather than at claim time: people claim a file
    // and then switch to the branch they actually mean to edit it on. On the auto-claim
    // path the edit has ALREADY happened by the time the hook runs, so this has to be
    // filled in here too - leaving it for the gc repair pass never fired, because that
    // pass is gated on everDiverged going false -> true and it is already true.
    workBranch: opts.workBranch || (everDiverged ? branchNow : null),
    // The bytes this claim's work produced. See workIsShared for why this and not a sha.
    divergedBlob: opts.divergedBlob || (everDiverged ? wh : null),
    note: opts.note || '',
    origin: opts.origin || 'manual', // manual | auto-edit | override | takeover
    // A whole-file record on a MERGEABLE file only blocks other people when someone
    // deliberately escalated it. Without these two fields the record was
    // indistinguishable from "no opinion", and `mode !== 'lite'` was read as "locked
    // for everyone" - which is how one Lock click on a .cs blocked every line of it.
    // `mode` describes WHERE this record lives (one blob for the whole path), not what
    // kind of file it is - gc routes tombstones by it, so it must always be 'file' here.
    // `escalated` is the separate question of whether it should block other people.
    mode: 'file',
    escalated: opts.escalated === true,
    status: 'active',
    createdAt: opts.createdAt || now,
    updatedAt: now,
    ttlHours: cfg.ttlHours,
  };
}

/**
 * Decide whether an existing lock still protects a diverging file.
 * Returns true when the file is FREE (lock should be released).
 */
/**
 * The connector's own directory. Claiming it is always wrong: it is per-machine state,
 * so it differs from the shared branch on every machine forever, and a lock that can
 * never resolve is a lock nobody can clear except by hand.
 */
const SELF_OWNED_PREFIX = '.claude-connector/';
function isSelfOwned(p) {
  return String(p || '').replace(/\\/g, '/').startsWith(SELF_OWNED_PREFIX);
}

/**
 * Has the work behind this claim actually reached everyone?
 *
 * Comparing the working copy to the integration branch is not enough, because leaving a
 * branch produces the same picture as finishing the work. Commit a scene on feature/x,
 * push it, then `git checkout main`: the file on disk is now identical to origin/main,
 * so the claim looked resolved and was tombstoned - telling a teammate the scene was free
 * while the change sat unmerged on a branch they had never fetched. That is the failure
 * this whole mechanism exists to prevent, produced by the mechanism itself.
 *
 * So the question asked here is whether the produced bytes reached the configured
 * integration branch. A task branch is retrievable, but it is not integrated: declaring
 * the file free there lets another task edit the same Unity asset before the MR lands.
 *
 * Records written before this field existed fall back to the branch captured at claim
 * time, which is the same answer whenever the work stayed where it started.
 */
function workIsShared(root, cfg, rec, pre) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  const intExists = pre ? pre.intExists : refExists(root, intRef);
  if (!intExists) return true; // the offline branch of isResolved handles this

  // What the work produced, captured while the file still differed from the shared branch.
  //
  // Deliberately not workingHash, and deliberately not a commit sha. workingHash is
  // refreshed every tick and becomes the shared content the moment you switch branches -
  // it erases the only evidence of what you did. A commit sha would have to be caught in
  // the few seconds between committing and switching away, and a poll that runs every
  // eight seconds cannot promise to be looking.
  const mine = rec.divergedBlob;
  if (!mine) return true; // nothing was ever seen to diverge, so nothing is outstanding

  // Merged, by any route. A merge commit, a fast-forward, a squash and a rebase all end
  // with the same bytes at this path on the shared branch - which is the question actually
  // being asked. Commit ancestry is only a proxy for it, and squash breaks the proxy.
  if ((pre ? pre.blobAt(intRef, rec.path) : blobAtRev(root, intRef, rec.path)) === mine) return true;

  // Not integrated. Either it is still on a task branch/stash, or it was thrown away -
  // opposite answers, so look for the content on the refs that belong to this claim.
  // Found means unmerged work still exists; found nowhere means it was reverted/discarded.
  //
  // Deliberately not every remote ref: a teammate's branch carrying coincidentally equal
  // bytes is not this claim's work. The owner workBranch remote is included explicitly.
  //
  // Bounded by the number of refs, and reached only when the working tree ALREADY matches
  // the shared branch - a claim that looks finished. It never runs on the ordinary tick of
  // a claim whose file is still being edited.
  for (const ref of candidateRefs(root, cfg, rec, pre)) {
    if ((pre ? pre.blobAt(ref, rec.path) : blobAtRev(root, ref, rec.path)) !== mine) continue;
    // A normal merge/fast-forward can be proved even if integration changed this file
    // again after merging. Squash/rebase still use the exact-blob proof above.
    if (!String(ref).match(/^[0-9a-f]{40,64}$/) && isAncestor(root, ref, intRef)) return true;
    return false;
  }
  // Ref absence is not proof of a revert: a task branch may have been deleted or renamed
  // remotely while the work is still unmerged. Only the owner standing on the recorded
  // work branch with the file visibly back at the integration bytes is an explicit local
  // revert/discard. Every other ambiguous disappearance stays held until manual release.
  const branchNow = pre ? pre.branch : currentBranch(root);
  const workBranch = rec.workBranch || rec.branch || '';
  return !!workBranch && branchNow === workBranch;
}

/**
 * The refs that could still be holding THIS claim's unshared work.
 *
 * Every local branch, because the work may have been moved to one; plus the remote copy of
 * the branch it was made on, because pushing a branch and deleting it locally is routine
 * while a merge request is open, and the work is still only on the server.
 *
 * Deliberately NOT every remote ref. Searching those meant a teammate's branch that
 * happens to carry the same bytes pinned the claim open, citing their branch by name -
 * their work is not our unshared work.
 */
function candidateRefs(root, cfg, rec, pre) {
  const out = [];
  const heads = pre
    ? pre.localRefs
    : (runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: root }).stdout || '')
        .split('\n').map((x) => x.trim()).filter(Boolean);
  for (const ref of heads) {
    if (ref.endsWith('/HEAD') || ref === cfg.syncBranch) continue;
    out.push(ref);
  }
  const wb = rec.workBranch;
  if (wb && wb !== 'DETACHED' && wb !== cfg.integrationBranch) {
    const remoteCopy = `${cfg.remote}/${wb}`;
    const exists = pre ? pre.remoteRefs.includes(remoteCopy) : refExists(root, remoteCopy);
    if (exists) out.push(remoteCopy);
  }
  // The stash holds unshared work too, and it is the one place that looks exactly like
  // throwing the work away: stashing a claimed scene puts the shared version back on
  // disk, the content is on no branch, and the pass concluded the work had been
  // discarded and released the claim - telling everyone the scene was free while it sat
  // in a stash. Measured, before this line existed: one stash push, one sync, and the
  // claim came back freed.
  //
  // Reached only when a claim already looks finished, and there are rarely more than a
  // handful of entries, so the cost is a few cat-file reads on a path that is not the
  // ordinary tick.
  for (const ref of stashRefs(root, pre)) out.push(ref);
  return out;
}

/**
 * Files the shared branch has changed that this checkout has not taken yet.
 *
 * The case this exists for: someone finishes a scene and pushes it. Their claim releases,
 * correctly - the work reached everyone. But a teammate who has not pulled still has the
 * OLD scene on disk, and nothing anywhere said so. They open it, edit it, and produce a
 * change against a base that no longer exists. Git cannot merge a scene, so one of the two
 * versions is going to be thrown away.
 *
 * A claim cannot express this: nobody is holding the file. It is a property of the
 * checkout, not of the registry, and git already knows it - three dots asks for what the
 * other side has since the two parted, which is exactly "what came in that I do not have".
 *
 * Fail-open on any error: a guard that cannot answer must not become a wall.
 */
function upstreamChanged(root, cfg) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (!refExists(root, intRef)) return new Set();
  const r = runGit(['diff', '--name-only', '-z', '--no-renames', `HEAD...${intRef}`], { cwd: root });
  if (!r.ok) return new Set();
  return new Set(r.stdout.split('\0').filter(Boolean));
}

/**
 * Is a merge, rebase, cherry-pick, revert or bisect half-finished?
 *
 * Every "you are behind the shared branch" answer is wrong during one of these: HEAD does
 * not move until the operation completes, so the incoming work still reads as missing
 * while the person is standing in the middle of taking it. Refusing edits there refuses
 * the resolution of the very conflict being reported.
 */
function inProgressOperation(root) {
  const gitDir = runGit(['rev-parse', '--git-dir'], { cwd: root });
  if (!gitDir.ok) return false;
  const dir = gitDir.stdout.trim();
  const abs = require('path').isAbsolute(dir) ? dir : require('path').join(root, dir);
  // Deliberately NOT REBASE_HEAD: git leaves it behind after a conflicted rebase that
  // was carried through with --continue, and it only disappears on --abort or the next
  // clean rebase. Reading it as "a rebase is running" would switch this guard off for
  // good on any checkout that ever hit a rebase conflict. The rebase-merge and
  // rebase-apply directories are the ones git actually removes when it finishes.
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG',
    'rebase-merge', 'rebase-apply']) {
    try {
      if (require('fs').existsSync(require('path').join(abs, name))) return true;
    } catch { /* unreadable git dir: no opinion */ }
  }
  return false;
}

/**
 * The same question for ONE path, for callers that only care about the file in front of
 * them. `git diff --quiet` exits 1 when it differs, 0 when it does not, and something
 * else on error - which must read as "no opinion", not as "stale".
 */
function upstreamChangedPath(root, cfg, relPath) {
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (!refExists(root, intRef)) return false;
  // :(literal) - a Unity asset called "portraits[a-c].png" is a legal filename and a
  // character class as a pathspec, so git would answer about whatever else matched.
  const r = runGit(['diff', '--quiet', `HEAD...${intRef}`, '--', `:(literal)${relPath}`], { cwd: root });
  return r.code === 1;
}

/**
 * Every entry in the stash, newest first, as revisions that can be read like any other.
 *
 * stash@{N} is a reflog position and shifts as entries are pushed, so the commit ids are
 * used instead - they name the same work whatever else happens to the stack.
 */
function stashRefs(root, pre) {
  if (pre && pre.stashRefs) return pre.stashRefs;
  const r = runGit(['rev-list', '-g', 'refs/stash'], { cwd: root });
  if (!r.ok) return []; // no stash at all: git errors rather than printing nothing
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

/** Which ref is still holding the work behind this claim, for the UI to name. */
function unmergedRefFor(root, cfg, rec, pre) {
  const mine = rec.divergedBlob;
  if (!mine) return '';
  const stashes = new Set(stashRefs(root, pre));
  for (const ref of candidateRefs(root, cfg, rec, pre)) {
    if ((pre ? pre.blobAt(ref, rec.path) : blobAtRev(root, ref, rec.path)) !== mine) continue;
    // A stash entry is a commit id, and the interface says "held until X reaches dev" -
    // which is nonsense about a stash: it never reaches anything, it comes back out.
    // Naming it as a stash is both shorter and the truth.
    return stashes.has(ref) ? 'stash' : ref;
  }
  return '';
}

/**
 * @param {boolean} [diverging] pass it in when the caller has already worked it out -
 *   the answer costs a git spawn or three, and gc needs it for its own reasons anyway.
 */
function isResolved(root, cfg, rec, diverging, pre) {
  // An intent-only claim - one on a file that never actually changed - is held until it is
  // released by hand or ages out. That is right for a RESERVATION: a deliberate Lock, or a
  // file the queue just handed you, both of which mean "this is mine to edit next" before
  // any editing has happened.
  //
  // It is wrong for an AUTOMATIC claim. Those exist only because a file was modified, so
  // if the file never registered as modified the reason was never true - and the claim
  // then outlives every commit and push, which is the bug behind "I pushed and YOUR CLAIMS
  // is still full". Automatic ones are judged on the ordinary rule below instead.
  const automatic = String(rec.origin || '').startsWith('auto');
  if (!rec.everDiverged && !automatic) return false;

  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (pre ? pre.intExists : refExists(root, intRef)) {
    const diff = diverging === undefined ? divergesFromShared(root, cfg, rec.path, pre) : diverging;
    // Online: the working copy has to match the shared branch AND the work has to have
    // got there. Without the second half, switching branches releases the lock.
    return !diff && workIsShared(root, cfg, rec, pre);
  }

  // Offline / no integration branch: a local COMMIT must NOT free the lock (the work
  // is still unshared). Only a revert back to the claim-time baseline frees it.
  const working = pre && pre.working.has(rec.path) ? pre.working.get(rec.path) : workingBlobHash(root, rec.path);
  if (working === null) return rec.baseBlob == null; // deleted & never had a baseline
  return rec.baseBlob != null && working === rec.baseBlob;
}

/**
 * Is somebody else's claim already finished, as seen from HERE?
 *
 * A claim is released by the machine that made it: isResolved above is asked during that
 * machine's sync, and part of what it asks - has the working copy gone back to matching the
 * shared branch - only that machine can answer. Everyone else waited for the release to be
 * published, and until it was, the claim went on blocking them.
 *
 * Reported as: the desktop says "nobody holds anything" while Claude Code refuses the same
 * file as held. Both were reading the same registry; only one of them had applied the test.
 *
 * The half that does travel is the half that matters to an onlooker - whether the work has
 * reached the integration branch. That fact is visible from refs alone, so any machine can
 * retire the stale published record after the MR lands even if the owner went offline.
 *
 * Deliberately NOT asked:
 *  - a deliberate reservation with nothing yet edited. That is somebody saying "this is mine
 *    to edit next", and it is held until released by hand or aged out, exactly as isResolved
 *    treats it. Freeing those would break the one case the product exists for.
 *  - anything at all when the integration branch is missing. Then "is it shared" has no
 *    meaning here, and the honest answer is to leave the claim standing.
 */
function claimSettledElsewhere(root, cfg, rec) {
  if (!root || !rec) return false;
  if (cfg._registryOnlyPreflight === true) return false;
  // POSITIVE EVIDENCE ONLY. isResolved asks two things of a claim, and the half this cannot
  // see - whether the owner's working copy has gone back to matching the shared branch - is
  // the half that keeps a fresh claim alive. Dropping it and keeping only "is it shared"
  // frees a claim on a file whose owner has not pushed anything yet: workIsShared answers
  // "nothing was ever seen to diverge, so nothing is outstanding", which is true for THEM
  // and meaningless here. Caught by the line-level tests, which stopped blocking at all.
  //
  // So the question asked here is narrower and needs proof: their edit was seen, it produced
  // known bytes, and those bytes are now on the server. No recorded bytes, no answer.
  const mine = rec.divergedBlob;
  if (!mine) return false;
  const automatic = String(rec.origin || '').startsWith('auto');
  if (!rec.everDiverged && !automatic) return false;
  const intRef = `${cfg.remote}/${cfg.integrationBranch}`;
  if (!refExists(root, intRef)) return false;
  try {
    // Their bytes on the shared branch: merged, by whatever route.
    if (blobAtRev(root, intRef, rec.path) === mine) return true;
    const wb = rec.workBranch;
    if (wb && wb !== 'DETACHED' && wb !== cfg.integrationBranch) {
      const remoteWork = `${cfg.remote}/${wb}`;
      if (refExists(root, remoteWork) && blobAtRev(root, remoteWork, rec.path) === mine &&
          isAncestor(root, remoteWork, intRef)) return true;
    }
  } catch { return false; }
  // Deliberately NOT workIsShared's last step. That one treats "these bytes exist nowhere"
  // as "the work was thrown away, the claim is finished" - sound on the machine that made the
  // claim, where its own branches and stash are there to be searched. From anywhere else the
  // same absence means only that the work has not been pushed yet, which is precisely when
  // the claim matters most. Caught by the queue tests: every blocked edit stopped blocking.
  return false;
}

/**
 * Classify a target file for the current machine.
 * Returns { state, lock } where state is one of:
 *   'free'       - no active lock by anyone else
 *   'self'       - locked by us (fine to edit)
 *   'busy'       - locked by someone else
 *   'stale'      - locked by someone else but expired (treated as free, with a note)
 *
 * `root` is optional and only widens what can be answered: with it, a claim whose work is
 * already on the server reads as free here instead of waiting for its owner to publish the
 * release. Callers without a repository to hand behave exactly as before.
 */
function classify(store, cfg, repoRelPath, root, inactiveOwners = null) {
  const lock = getLock(store, repoRelPath);
  if (!lock || lock.status !== 'active') return { state: 'free', lock: null };
  if (lock.owner === cfg.owner) return { state: 'self', lock };
  if (inactiveOwners && inactiveOwners.has(lock.owner)) return { state: 'free', lock: null };
  if (isExpired(lock, cfg.ttlHours)) return { state: 'stale', lock };
  if (root && claimSettledElsewhere(root, cfg, lock)) return { state: 'done', lock };
  return { state: 'busy', lock };
}

module.exports = {
  eligibleAutomaticPaths,
  isSelfOwned,
  attachIndex,
  INDEX_PATH,
  locksIndexChange,
  lockStorePath,
  recordStorePath,
  tombstoneRecord,
  isExpired,
  refreshMs,
  allLocks,
  getLock,
  makeClaimRecord,
  isResolved,
  claimSettledElsewhere,
  workIsShared,
  unmergedRefFor,
  divergesFromShared,
  unchangedVsRev,
  gcPrecomp,
  classify,
  // "the shared branch moved and this checkout has not taken it"
  upstreamChanged,
  upstreamChangedPath,
  inProgressOperation,
  stashRefs,
  // line-level ("lite") locking
  matchesIgnore,
  lockModeFor,
  coordinationUnitPaths,
  relatedCoordinationPaths,
  coordinationConflict,
  foreignClaimOnPath,
  regionStorePath,
  fileHunks,
  workingRangeToBase,
  rangesOverlap,
  otherRegionRecords,
  ownRegionRecord,
  makeRegionRecord,
  classifyRegionEdit,
};
