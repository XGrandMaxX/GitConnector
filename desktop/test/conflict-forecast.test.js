#!/usr/bin/env node
'use strict';

const forecast = require('../src/main/conflict-forecast');

let pass = 0;
function check(name, cond, detail = '') {
  if (!cond) throw new Error(`${name}${detail ? `: ${detail}` : ''}`);
  pass++;
  console.log('  ✓ ' + name);
}

(async () => {
  const ranges = forecast.changedRanges([
    'diff --git a/src/A.cs b/src/A.cs',
    '@@ -2,2 +2,3 @@',
    '-old two',
    '+new two',
    '+inserted',
    ' context',
  ].join('\n'));
  check('changed line parser keeps the shared/old line axis',
    ranges.length === 1 && ranges[0].s === 2 && ranges[0].e === 2, JSON.stringify(ranges));
  check('range intersection returns the exact overlap',
    JSON.stringify(forecast.rangesOverlap([{ s: 10, e: 20 }], [{ s: 15, e: 25 }])) === JSON.stringify([{ s: 15, e: 20 }]));
  check('Unity asset and .meta are treated as one logical change',
    forecast.relation('Assets/Hero.prefab', 'Assets/Hero.prefab.meta') === 'unity-pair');

  const gitSvc = {
    out: async () => ['src/A.cs', 'Assets/Hero.prefab.meta', ''].join(String.fromCharCode(0)),
    upstreamStale: async () => ['src/A.cs'],
    runGit: async (_repo, args) => ({
      ok: true,
      stdout: args.includes('src/A.cs')
        ? '@@ -2,1 +2,1 @@\n-old\n+new'
        : '@@ -1,0 +1,1 @@\n+meta',
    }),
  };
  const result = await forecast.build('X:/repo', {
    gitSvc,
    gitOverview: {
      status: {
        staged: [],
        unstaged: [{ path: 'src/A.cs', code: 'M' }, { path: 'Assets/Hero.prefab.meta', code: 'M' }],
        untracked: [],
        conflicted: [],
      },
    },
    coordination: {
      remote: 'origin', integrationBranch: 'dev',
      others: [
        { path: 'src/A.cs', owner: 'Mate#1', mode: 'lite', regions: [{ s: 2, e: 3 }] },
        { path: 'Assets/Hero.prefab', owner: 'Artist#2', mode: 'file' },
      ],
    },
  });
  const kinds = new Set(result.risks.map((r) => r.kind));
  check('incoming shared work overlapping local edits is critical',
    result.risks.some((r) => r.kind === 'incoming-local' && r.level === 'critical'), JSON.stringify(result.risks));
  check('claimed line overlap is forecast before merge',
    result.risks.some((r) => r.kind === 'line-overlap' && r.overlap[0].s === 2), JSON.stringify(result.risks));
  check('a claimed Unity asset warns when its .meta is changed', kinds.has('unity-pair-claim'), JSON.stringify(result.risks));
  check('forecast reports analyzed scope for explainability',
    result.localFiles === 2 && result.branchFiles === 2 && result.incomingFiles === 1, JSON.stringify(result));

  console.log(`\nALL PASS: ${pass} passed`);
})().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

