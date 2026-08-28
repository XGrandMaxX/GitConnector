'use strict';

/**
 * Conflict Forecast combines facts the app already had in separate places:
 * local/branch changes, incoming integration-branch paths and teammates' claims. It is
 * deliberately local-only; opening the forecast never fetches or adds background traffic.
 */

const NUL = String.fromCharCode(0);
const MAX_LINE_ANALYSIS = 24;

function statusPaths(status) {
  const out = new Set();
  for (const list of [status.staged || [], status.unstaged || [], status.untracked || [], status.conflicted || []]) {
    for (const item of list) {
      const file = typeof item === 'string' ? item : item && item.path;
      if (file) out.add(file);
      if (item && typeof item === 'object' && item.from) out.add(item.from);
    }
  }
  return out;
}

function related(path) {
  const p = String(path || '');
  return p.endsWith('.meta') ? p.slice(0, -5) : `${p}.meta`;
}

function relation(a, b) {
  if (a === b) return 'same';
  return related(a) === b || related(b) === a ? 'unity-pair' : null;
}

function mergeRanges(numbers) {
  const sorted = [...new Set(numbers.filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  const out = [];
  for (const n of sorted) {
    const last = out[out.length - 1];
    if (last && n <= last.e + 1) last.e = n;
    else out.push({ s: n, e: n });
  }
  return out;
}

/** Lines changed relative to the shared branch, on that branch's (old-line) axis. */
function changedRanges(diffText) {
  const touched = [];
  let oldNo = null;
  let newNo = null;
  let replacementAt = null;
  for (const line of String(diffText || '').split('\n')) {
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))?/.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      replacementAt = null;
      continue;
    }
    if (oldNo == null || /^(--- |\+\+\+ )/.test(line)) continue;
    if (line.startsWith('-')) {
      if (replacementAt == null) replacementAt = oldNo;
      touched.push(Math.max(1, oldNo));
      oldNo++;
      continue;
    }
    if (line.startsWith('+')) {
      // An insertion has no old line. Its collision point is the place in the shared file
      // where it is being inserted, matching the gutter/claim logic in the renderer.
      touched.push(Math.max(1, replacementAt == null ? oldNo : replacementAt));
      newNo++;
      continue;
    }
    if (!line.startsWith('\\')) { replacementAt = null; oldNo++; newNo++; }
  }
  return mergeRanges(touched);
}

function rangesOverlap(a, b) {
  const left = a || [];
  const right = b || [];
  const hits = [];
  for (const x of left) for (const y of right) {
    const s = Math.max(Number(x.s) || 0, Number(y.s) || 0);
    const xe = Number(x.e) >= 1e9 ? Infinity : Number(x.e) || Number(x.s) || 0;
    const ye = Number(y.e) >= 1e9 ? Infinity : Number(y.e) || Number(y.s) || 0;
    const e = Math.min(xe, ye);
    if (s <= e) hits.push({ s, e: Number.isFinite(e) ? e : 1e9 });
  }
  return hits;
}

function matching(set, path) {
  for (const candidate of set) {
    const kind = relation(candidate, path);
    if (kind) return { path: candidate, relation: kind };
  }
  return null;
}

function riskKey(risk) {
  return [risk.kind, risk.path, risk.owner || '', risk.relatedPath || ''].join('\0');
}

function addRisk(map, risk) {
  const key = riskKey(risk);
  if (!map.has(key)) map.set(key, risk);
}

async function mapLimit(items, limit, fn) {
  const result = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      result[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return result;
}

/**
 * @param {string} repo
 * @param {{gitSvc: object, gitOverview: object, coordination: object}} inputs
 */
async function build(repo, inputs) {
  const gitSvc = inputs.gitSvc;
  const gitOverview = inputs.gitOverview || {};
  const coordination = inputs.coordination || {};
  const status = gitOverview.status || { staged: [], unstaged: [], untracked: [], conflicted: [] };
  const local = statusPaths(status);
  const risks = new Map();
  const remote = coordination.remote || 'origin';
  const integration = coordination.integrationBranch || '';
  const integrationRef = integration ? `${remote}/${integration}` : '';

  let branch = new Set();
  let incoming = new Set();
  if (integrationRef) {
    const [branchRaw, incomingFiles] = await Promise.all([
      gitSvc.out(repo, ['diff', '--name-only', '-z', '--no-renames', `${integrationRef}...HEAD`]).catch(() => null),
      gitSvc.upstreamStale(repo, { remote, integrationBranch: integration }).catch(() => []),
    ]);
    branch = new Set(branchRaw ? branchRaw.split(NUL).filter(Boolean) : []);
    incoming = new Set(incomingFiles || []);
  }

  for (const path of status.conflicted || []) {
    addRisk(risks, {
      level: 'critical', kind: 'git-conflict', path: typeof path === 'string' ? path : path.path,
      message: 'Git conflict is already present in the working tree.',
    });
  }

  // The shared branch and our local/feature work both touched the same logical Unity asset.
  for (const incomingPath of incoming) {
    const localHit = matching(local, incomingPath);
    const branchHit = matching(branch, incomingPath);
    const hit = localHit || branchHit;
    if (!hit) continue;
    addRisk(risks, {
      level: localHit ? 'critical' : 'high',
      kind: localHit ? 'incoming-local' : 'incoming-branch',
      path: hit.path,
      relatedPath: incomingPath === hit.path ? '' : incomingPath,
      relation: hit.relation,
      message: localHit
        ? 'The shared branch changed this while you also have local changes.'
        : 'The shared branch and your feature branch changed the same file.',
    });
  }

  // One row per teammate/path. Older registries may contain both a file record and a lite
  // range record, so merge them and retain the strongest mode plus all known ranges.
  const claims = new Map();
  for (const claim of coordination.others || []) {
    if (!claim || !claim.path) continue;
    const key = `${claim.owner || ''}\0${claim.path}`;
    const old = claims.get(key);
    if (!old) claims.set(key, { ...claim });
    else claims.set(key, {
      ...old,
      ...claim,
      mode: old.mode !== 'lite' || claim.mode !== 'lite' ? 'file' : 'lite',
      regions: old.regions || claim.regions || null,
      away: old.away || claim.away,
      stale: old.stale || claim.stale,
    });
  }

  const lineJobs = [];
  for (const claim of claims.values()) {
    const localHit = matching(local, claim.path);
    const branchHit = matching(branch, claim.path);
    const hit = localHit || branchHit;
    if (!hit) continue;
    const base = {
      path: hit.path,
      relatedPath: claim.path === hit.path ? '' : claim.path,
      relation: hit.relation,
      owner: claim.owner || '',
      ownerBranch: claim.branch || '',
      away: !!claim.away,
      stale: !!claim.stale,
      regions: claim.regions || null,
    };
    if (hit.relation === 'unity-pair' || claim.mode !== 'lite' || !(claim.regions || []).length) {
      addRisk(risks, {
        ...base,
        level: localHit ? 'high' : 'medium',
        kind: hit.relation === 'unity-pair' ? 'unity-pair-claim' : localHit ? 'whole-claim-local' : 'whole-claim-branch',
        message: hit.relation === 'unity-pair'
          ? 'The asset and its Unity .meta file are one logical change and are split between people.'
          : localHit ? 'A teammate claims this file while you have local changes.'
            : 'A teammate claims a file already changed on your branch.',
      });
      continue;
    }
    lineJobs.push({ claim, base, localHit, path: claim.path });
  }

  let lineAnalysisLimited = false;
  const analyzed = lineJobs.slice(0, MAX_LINE_ANALYSIS);
  if (lineJobs.length > analyzed.length) lineAnalysisLimited = true;
  await mapLimit(analyzed, 2, async ({ claim, base, localHit, path }) => {
    let text = '';
    if (integrationRef) {
      const diff = await gitSvc.runGit(repo,
        ['diff', '--no-ext-diff', '--unified=0', '--no-renames', integrationRef, '--', path],
        { readOnly: true, timeoutMs: 15000 }).catch(() => null);
      text = diff && diff.ok ? diff.stdout : '';
    }
    const changed = changedRanges(text);
    const overlap = rangesOverlap(changed, claim.regions || []);
    addRisk(risks, {
      ...base,
      level: overlap.length ? 'high' : 'medium',
      kind: overlap.length ? 'line-overlap' : localHit ? 'same-file-lines' : 'branch-lines',
      changedRegions: changed,
      overlap,
      message: overlap.length
        ? 'Your changes overlap lines currently claimed by a teammate.'
        : 'Both of you touch this file, but no claimed-line overlap was found.',
    });
  });

  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  const list = [...risks.values()].sort((a, b) =>
    (order[a.level] ?? 9) - (order[b.level] ?? 9) || a.path.localeCompare(b.path));
  return {
    ok: true,
    integrationRef: integrationRef || null,
    analyzedAt: Date.now(),
    localFiles: local.size,
    branchFiles: branch.size,
    incomingFiles: incoming.size,
    lineAnalysisLimited,
    risks: list,
    counts: list.reduce((acc, item) => { acc[item.level] = (acc[item.level] || 0) + 1; return acc; }, {}),
  };
}

module.exports = {
  build,
  changedRanges,
  rangesOverlap,
  relation,
  statusPaths,
};
