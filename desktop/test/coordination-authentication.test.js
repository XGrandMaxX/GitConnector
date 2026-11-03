'use strict';
const assert = require('assert/strict');
const path = require('path');
const main = process.env.GC_TEST_COORDINATION_MAIN_DIR || path.resolve(__dirname, '../src/main');
const { createProvider, target } = require(path.join(main, 'coordination-authentication'));
const URL = 'https://gitlab.com/demo-team/demo-project.git';
let checks = 0;
const check = value => { assert(value); checks++; };
function fixture() {
  const s = { offline: false, oauth: true, time: 1000, url: URL, token: 'synthetic-account-token', calls: 0, refreshes: 0 };
  const provider = createProvider({ remote: async () => s.url, oauthSession: () => s.oauth,
    token: async () => { s.refreshes++; return s.token; }, isOffline: () => s.offline, now: () => s.time,
    withAccount: async (_repo, work) => {
      s.calls++; if (s.beforeProof) await s.beforeProof();
      return work({ provider: 'gitlab', token: s.token, user: { id: 10 }, project: { label: 'demo-team/demo-project' } });
    } });
  return { s, provider };
}
(async () => {
  for (const url of ['https://gitlab.com.invalid/demo/project', 'https://token@gitlab.com/demo/project',
    'https://gitlab.com/demo/project?token=fixture', 'ssh://git@gitlab.com/demo/project', 'file:///demo/project']) check(target(url) === null);
  const f = fixture();
  check((await f.provider('repo')).url === URL && f.s.calls === 1);
  await f.provider('repo'); check(f.s.calls === 1 && f.s.refreshes === 4);
  f.s.time += 60001; await f.provider('repo'); check(f.s.calls === 2);
  f.s.token = 'synthetic-rotated-token'; check((await f.provider('repo')).token === f.s.token && f.s.calls === 3);
  f.s.offline = true; check(await f.provider('repo') === null); check(f.s.refreshes === 8);
  f.s.offline = false; f.s.oauth = false; check(await f.provider('repo') === null);
  const changed = fixture(); changed.s.beforeProof = () => { changed.s.url = 'https://gitlab.com/other/project'; };
  check(await changed.provider('repo') === null);
  const paused = fixture(); paused.s.beforeProof = () => { paused.s.offline = true; };
  check(await paused.provider('repo') === null);
  const switched = fixture(); switched.s.beforeProof = () => { switched.s.token = 'synthetic-other-account'; };
  check(await switched.provider('repo') === null);
  const pending = fixture(); let release;
  pending.s.beforeProof = () => new Promise(resolve => { release = resolve; });
  const a = pending.provider('repo'), b = pending.provider('repo');
  await new Promise(resolve => setImmediate(resolve)); check(pending.s.calls === 1);
  release(); check((await a).token === pending.s.token && (await b).url === URL);
  const failed = fixture(); failed.s.beforeProof = () => { throw Error('synthetic-server-body'); };
  check(await failed.provider('repo') === null);
  console.log('COORDINATION AUTHENTICATION: ' + checks + ' checks passed');
})().catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
