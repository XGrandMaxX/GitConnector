'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
const source = fs.readFileSync(path.join(__dirname, '../src/main/lock-core.js'), 'utf8');
const start = source.indexOf('  verifyRegistry(repo, timeout = 6000) {');
const method = source.slice(start, source.indexOf('\n  /** Fetch ->', start)).trim().replace(/,$/, '');
let checks = 0;
const check = value => { assert(value); checks++; };
function fixture(result, { race = false, remote = true } = {}) {
  const s = { calls: [], tip: result.registryMissing ? null : 'a'.repeat(40), reads: 0 };
  const store = { hasRemote: () => remote, remoteTip: () => { s.reads++; if (race && s.reads > 1) return 'b'.repeat(40); return s.tip; },
    fetch(timeout, options) { s.calls.push({ timeout, options }); this.lastFetchResult = result; },
  };
  const verify = vm.runInNewContext('({' + method + '}).verifyRegistry', {
    isInitialized: () => true, eng: { config: { loadLocalConfig: () => ({ remote: 'origin', syncBranch: 'team-registry' }) } },
    GitStore: function () { return store; },
  });
  return { s, result: verify('fixture', 4500) };
}
const fresh = fixture({ registryFetched: true });
check(fresh.result.ok && fresh.result.registryTip === 'a'.repeat(40));
check(fresh.s.calls.length === 1 && fresh.s.calls[0].options.registryOnly && fresh.s.calls[0].options.verifyUnchanged);
check(fresh.s.calls[0].timeout === 4500 && fresh.s.reads === 2);
check(fixture({ registryVerified: true, registryTip: 'a'.repeat(40) }).result.ok);
check(!fixture({ registryVerified: true, registryTip: 'b'.repeat(40) }).result.ok);
check(!fixture({ registryFetched: true }, { race: true }).result.ok);
check(!fixture({ accessProven: true, integrationFetched: true }).result.ok);
check(!fixture({ accessDenied: true }).result.ok);
check(fixture({ registryMissing: true }).result.ok && fixture({ registryMissing: true }).result.registryTip === null);
check(!fixture({}, { remote: false }).result.ok);
console.log('REGISTRY VERIFICATION: ' + checks + ' checks passed');
