'use strict';

/**
 * Diagnoses the release credentials and prints WHY GitLab is refusing.
 *
 * A 401 from the package registry is uninformative on its own - it means "wrong token,
 * wrong project, wrong scope, wrong role or expired" and never says which. This asks
 * GitLab the specific questions one at a time.
 *
 * Never prints a token value, only its type and length.
 *
 * Run: node build/check-token.js       (or: check-token.bat from the repo root)
 */

const https = require('https');
const path = require('path');
const { URL } = require('url');
const { authHeader, tokenProblem, readTokenProblem } = require('./upload-gitlab');

const CFG = require(path.join(__dirname, '..', 'package.json'));
const FEED = (CFG.build && CFG.build.publish && CFG.build.publish.url) || '';

function api(pathname, token) {
  return new Promise((resolve) => {
    const url = new URL(pathname, 'https://gitlab.com');
    https
      .get(
        { hostname: url.hostname, path: url.pathname + url.search, headers: authHeader(token) },
        (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => {
            let json = null;
            try { json = JSON.parse(body); } catch { /* not json */ }
            resolve({ status: res.statusCode, json, body });
          });
        }
      )
      .on('error', (e) => resolve({ status: 0, body: e.message }));
  });
}

function describe(name, token) {
  if (!token) return `${name}: NOT SET`;
  const kind = Object.keys(authHeader(token))[0];
  const problem = tokenProblem(token);
  return (
    `${name}: ${token.slice(0, 5)}… (${token.length} chars, sent as ${kind})` +
    (problem ? `\n      >>> PROBLEM: this ${problem}` : '')
  );
}

function describeRead(name, token) {
  if (!token) return `${name}: NOT SET`;
  const kind = Object.keys(authHeader(token))[0];
  const problem = readTokenProblem(token);
  return `${name}: ${token.slice(0, 5)}… (${token.length} chars, sent as ${kind})` +
    (problem ? `\n      >>> PROBLEM: this ${problem}` : '');
}

async function main() {
  const write = process.env.GITLAB_DIST_TOKEN;
  const read = process.env.GITLAB_DIST_READ_TOKEN;

  console.log('\n=== Tokens ===');
  console.log('  ' + describe('GITLAB_DIST_TOKEN     ', write));
  console.log('  ' + describeRead('GITLAB_DIST_READ_TOKEN', read));

  const m = /\/projects\/(\d+)\//.exec(FEED);
  const projectId = m ? m[1] : null;
  console.log('\n=== Feed ===');
  console.log('  ' + (FEED || '(not configured)'));
  console.log('  project id: ' + (projectId || 'NOT FOUND in the URL'));
  if (!projectId) {
    console.log('\n  Fix desktop/package.json > build.publish.url first.');
    return;
  }
  // Stop before any HTTP call if a value is obviously not a token: a non-ASCII value
  // would otherwise crash inside Node's header validation with ERR_INVALID_CHAR.
  const bad = tokenProblem(write);
  if (bad) {
    console.log(`\n  GITLAB_DIST_TOKEN ${bad}.`);
    console.log('  Set it to the value copied from GitLab (Settings > Access tokens), then open a NEW terminal:');
    console.log("    [Environment]::SetEnvironmentVariable('GITLAB_DIST_TOKEN', '<paste the glpat- value here>', 'User')\n");
    return;
  }
  if (!write) return;

  console.log('\n=== Can the write token see that project? ===');
  const proj = await api(`/api/v4/projects/${projectId}`, write);
  if (proj.status === 200 && proj.json) {
    console.log(`  YES: ${proj.json.path_with_namespace}  (visibility: ${proj.json.visibility})`);
  } else if (proj.status === 404) {
    console.log('  NO (404). Either the project id is wrong, or this token belongs to a');
    console.log('  DIFFERENT project. A project access token only ever works on its own project.');
  } else if (proj.status === 401) {
    console.log('  NO (401). The token is invalid, revoked or expired.');
  } else {
    console.log(`  Unexpected HTTP ${proj.status}: ${String(proj.body).slice(0, 160)}`);
  }

  console.log('\n=== What can the write token do? ===');
  const self = await api('/api/v4/personal_access_tokens/self', write);
  if (self.status === 200 && self.json) {
    const s = self.json;
    console.log('  name:    ' + s.name);
    console.log('  scopes:  ' + (s.scopes || []).join(', '));
    console.log('  expires: ' + (s.expires_at || 'never'));
    console.log('  active:  ' + s.active);
    if (!(s.scopes || []).includes('api')) {
      console.log('\n  >>> PROBLEM: the "api" scope is missing. Publishing a package needs it;');
      console.log('      read_api / read_registry are not enough. Create a new token with "api".');
    }
    if (s.revoked) console.log('\n  >>> PROBLEM: this token has been revoked.');
    if (s.expires_at && new Date(s.expires_at) < new Date()) console.log('\n  >>> PROBLEM: this token has expired.');
  } else {
    console.log(`  Could not read token metadata (HTTP ${self.status}).`);
    console.log('  That endpoint needs the "api" scope, so this ALSO suggests the scope is missing.');
  }

  console.log('\n=== Role on the project (packages need Developer or higher) ===');
  const members = await api(`/api/v4/projects/${projectId}/members/all`, write);
  if (members.status === 200 && Array.isArray(members.json)) {
    const LEVELS = { 10: 'Guest', 20: 'Reporter', 30: 'Developer', 40: 'Maintainer', 50: 'Owner' };
    for (const mem of members.json) console.log(`  ${mem.username}: ${LEVELS[mem.access_level] || mem.access_level}`);
  } else {
    console.log(`  (could not list members, HTTP ${members.status} - not fatal)`);
  }

  console.log('\n=== Summary ===');
  console.log('  A project access token that can publish needs ALL of:');
  console.log('    - created ON the dist project (not on the source project, not personal)');
  console.log('    - scope: api');
  console.log('    - role:  Developer or Maintainer');
  console.log('    - not expired\n');
}

main();
