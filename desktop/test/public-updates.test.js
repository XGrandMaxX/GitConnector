'use strict';
const assert = require('assert/strict');
const { updateConfigForBuild } = require('../build/stage');
const { authHeader } = require('../build/upload-gitlab');
const { RELEASE_FEED, feedIdentity } = require('../build/ship');
const pkg = require('../package.json');
let checks = 0;
const check = (value, label) => { assert(value, label); checks++; };
const read = 'gldt-' + 'r'.repeat(24), write = 'glpat-' + 'w'.repeat(24);
for (const value of ['', read, write]) {
  const configuration = updateConfigForBuild(pkg, { GITLAB_DIST_READ_TOKEN: value, GITLAB_DIST_TOKEN: write });
  check(configuration.publicUpdates === true && Object.keys(configuration).length === 1,
    'public build configuration contains only its explicit anonymous-update mode');
  check(!JSON.stringify(configuration).includes(read) && !JSON.stringify(configuration).includes(write),
    'neither publisher nor legacy read credentials enter the public artifact');
}
check(Object.keys(authHeader('')).length === 0, 'anonymous verification sends no authentication header');
check(feedIdentity(pkg.build.publish.url).projectId === RELEASE_FEED.projectId && RELEASE_FEED.projectId === '84578514',
  'publisher and packaged client agree on the exact public package');
const privatePackage = { build: { publish: { url: 'https://gitlab.com/api/v4/projects/84583184/packages/generic/gitconnector/latest/' } } };
check(updateConfigForBuild(privatePackage, { GITLAB_DIST_READ_TOKEN: read }).readToken === read,
  'authorized legacy private deployments retain their scoped read capability');
assert.throws(() => updateConfigForBuild(privatePackage, { GITLAB_DIST_READ_TOKEN: write })); checks++;
assert.throws(() => updateConfigForBuild({ build: { publish: { url: 'https://example.invalid/updates/' } } },
  { GITLAB_DIST_READ_TOKEN: read })); checks++;
console.log('ALL PASS: public update channel ' + checks + ' checks');
