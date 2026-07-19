'use strict';

/**
 * GitLab REST client - the part of the team model that is actually ENFORCED.
 *
 * Everything this app stores in the coordination registry is advisory: any machine that
 * can write a lock can write any record in it, so an app-side role check is a
 * convention, not a control. GitLab is different - it rejects a push to a protected
 * branch no matter which client made it, and it decides who is in the project at all.
 * So roles and push rights are READ FROM HERE rather than invented locally.
 *
 * The token belongs to the person using the app and never leaves this machine. A token
 * also cannot exceed its owner's own role: a Developer's token still gets 403 where a
 * Developer would, which is exactly what we want - the app cannot grant anyone more than
 * GitLab already gives them.
 */

const https = require('https');
const http = require('http');
const { URL } = require('url');

const TIMEOUT_MS = 12000;

/** GitLab's fixed role ladder. Not customisable below Ultimate - see ROLE_NOTE. */
const ROLES = {
  0: 'No access',
  5: 'Minimal',
  10: 'Guest',
  15: 'Planner',
  20: 'Reporter',
  30: 'Developer',
  40: 'Maintainer',
  50: 'Owner',
};

/** What a role can do to the repository, in the app's own words. */
const ROLE_CAN = {
  10: 'Can see the project. Cannot pull or push.',
  20: 'Can pull. Cannot push.',
  30: 'Can push to unprotected branches and open merge requests.',
  40: 'Can push to protected branches and manage project settings.',
  50: 'Full control of the project.',
};

/**
 * Project path out of a git remote URL.
 *
 * Handles the three shapes people actually have: https://host/group/proj(.git),
 * ssh://git@host/group/proj.git and the scp-like git@host:group/proj.git.
 */
function parseRemote(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;
  let host = '';
  let path = '';
  const scp = /^([^@]+@)?([^:/]+):(.+)$/.exec(raw);
  if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('ssh://')) {
    try {
      const u = new URL(raw);
      host = u.host;
      path = u.pathname;
    } catch { return null; }
  } else if (scp && !raw.includes('://')) {
    host = scp[2];
    path = scp[3];
  } else {
    return null;
  }
  path = path.replace(/^\/+/, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!host || !path || !path.includes('/')) return null;
  return { host, projectPath: path, projectId: encodeURIComponent(path) };
}

/** GitLab needs a DIFFERENT header per token type, and the wrong one is a bare 401. */
function authHeader(token) {
  const t = String(token || '');
  return t.startsWith('gldt-') ? { 'DEPLOY-TOKEN': t } : { 'PRIVATE-TOKEN': t };
}

function request(host, apiPath, token, { method = 'GET' } = {}) {
  return new Promise((resolve) => {
    const isHttp = host.startsWith('localhost') || host.startsWith('127.');
    const lib = isHttp ? http : https;
    const req = lib.request(
      { host: host.split(':')[0], port: host.includes(':') ? host.split(':')[1] : (isHttp ? 80 : 443),
        path: apiPath, method, headers: { ...authHeader(token), 'User-Agent': 'GitConnector' } },
      (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(body); } catch { /* not json */ }
          resolve({ status: res.statusCode, json, body });
        });
      }
    );
    req.setTimeout(TIMEOUT_MS, () => { req.destroy(); resolve({ status: 0, json: null, body: 'timed out' }); });
    req.on('error', (e) => resolve({ status: 0, json: null, body: e.message }));
    req.end();
  });
}

/**
 * Turn an HTTP result into something the UI can say honestly.
 *
 * The distinction that matters: a token that CANNOT SEE the members is not the same as a
 * user with no role. GitLab answers 404 for a private project you are not a member of,
 * and 401/403 for a token with the wrong scope. Treating either as "no permissions"
 * would silently demote an admin whose token scope was mistyped.
 */
function explain(res) {
  if (res.status === 0) return 'GitLab did not respond: ' + res.body;
  if (res.status === 401) return 'the token was rejected (expired, revoked, or mistyped)';
  if (res.status === 403) return 'the token is valid but not allowed to read this';
  if (res.status === 404) return 'not found - either the project path is wrong, or this account is not a member';
  if (res.status >= 400) return `GitLab returned ${res.status}`;
  return '';
}

/**
 * A project or group access token is not a person: GitLab mints a bot account for it, and
 * that bot is a member of the ONE project (or group) the token was created in. Pasting the
 * token used to publish releases therefore identifies you as
 * "project_84583184_bot_..." somewhere else entirely - which reads as "you are not a
 * member" unless the bot is named for what it is.
 */
function describeToken(username) {
  const m = /^(project|group)_(\d+)_bot_/.exec(String(username || ''));
  if (!m) return { kind: 'personal', ownerId: null };
  return { kind: m[1] + '-token', ownerId: Number(m[2]) };
}

/**
 * Who is this token, and what is their role on the project?
 *
 * Membership and visibility both fail with 404 - GitLab hides the existence of projects
 * you cannot see - so asking only about membership cannot tell "you are not on this
 * project" apart from "this token cannot see this project at all". They need opposite
 * fixes: one is a request to the owner, the other is a wrong token or a wrong path. So the
 * project itself is probed first, and access is only ever OFFERED when the project is
 * visible and the membership lookup came back a definite no.
 */
async function whoAmI(remoteUrl, token) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const me = await request(at.host, '/api/v4/user', token);
  if (me.status !== 200 || !me.json) return { ok: false, error: explain(me) || 'could not identify the token' };

  const tok = describeToken(me.json.username);
  const proj = await request(at.host, `/api/v4/projects/${at.projectId}`, token);
  const projectVisible = proj.status === 200 && proj.json && proj.json.id != null;
  const projectId = projectVisible ? proj.json.id : null;

  const mem = projectVisible
    ? await request(at.host, `/api/v4/projects/${at.projectId}/members/all/${me.json.id}`, token)
    : { status: 0, json: null, body: '' };
  const level = mem.status === 200 && mem.json ? mem.json.access_level : null;

  // Only a visible project with a definite "no such member" is an invitation to ask.
  const canRequestAccess = projectVisible && mem.status === 404 && tok.kind === 'personal';

  let note = '';
  if (!projectVisible) {
    if (tok.kind !== 'personal' && tok.ownerId != null) {
      note = `this is a ${tok.kind.replace('-', ' ')} belonging to project ${tok.ownerId}, which is not ${at.projectPath} - ` +
        'it can only see the project it was created in. Use a personal access token instead.';
    } else if (proj.status === 401) note = explain(proj);
    else if (proj.status === 403) note = 'the token is valid but not allowed to read this project - it needs the "api" or "read_api" scope';
    else note = `this token cannot see ${at.projectPath} - either the path is wrong, or the token has no access to it`;
  } else if (tok.kind !== 'personal') {
    note = `signed in as a ${tok.kind.replace('-', ' ')}, not as you - roles shown are the token's, not yours`;
  }

  return {
    ok: true,
    host: at.host,
    projectPath: at.projectPath,
    projectVisible,
    projectId,
    tokenKind: tok.kind,
    tokenOwnerProjectId: tok.ownerId,
    canRequestAccess,
    diagnosis: note,
    user: { id: me.json.id, username: me.json.username, name: me.json.name, email: me.json.email || '' },
    // null means UNKNOWN, never "none" - see explain().
    accessLevel: level,
    roleName: level == null ? null : (ROLES[level] || String(level)),
    roleNote: level == null ? (note || explain(mem)) : (ROLE_CAN[level] || ''),
  };
}

/**
 * Everyone on the project, including inherited group members.
 *
 * GitLab counts access tokens as members: each one gets a bot account, and the bot is
 * listed here alongside people. On the web they live in their own Access tokens page, so
 * nobody thinks of them as teammates - but through the API they arrive in the same list,
 * which is how one project ended up showing three colleagues named "OwnerToken".
 *
 * They are separated rather than dropped: a token with Owner on the project is worth
 * knowing about, it is just not a person and does not belong in a roster of people.
 */
async function members(remoteUrl, token) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const res = await request(at.host, `/api/v4/projects/${at.projectId}/members/all?per_page=100`, token);
  if (res.status !== 200 || !Array.isArray(res.json)) return { ok: false, error: explain(res) };
  return { ok: true, ...classifyMembers(res.json) };
}

/** Split GitLab's member rows into people, tokens, and accounts that are no longer active. */
function classifyMembers(json) {
  const rows = (json || []).map((m) => ({
    id: m.id, username: m.username, name: m.name,
    accessLevel: m.access_level, roleName: ROLES[m.access_level] || String(m.access_level),
    roleNote: ROLE_CAN[m.access_level] || '',
    // A revoked token leaves its bot behind until GitLab cleans it up, and a deactivated
    // account is not somebody you can hand work to. Neither is "on the team" today.
    state: m.state || 'active',
    kind: describeToken(m.username).kind,
  })).sort((a, b) => b.accessLevel - a.accessLevel || String(a.name).localeCompare(String(b.name)));
  const active = rows.filter((m) => m.state === 'active');
  return {
    members: active.filter((m) => m.kind === 'personal'),
    tokens: active.filter((m) => m.kind !== 'personal'),
    inactive: rows.filter((m) => m.state !== 'active'),
  };
}

/**
 * The branch protection rules - the only push restrictions that are real.
 *
 * Reported verbatim rather than interpreted: "Developers can push to dev" is a fact
 * about the server, and the app should repeat it, not restate it as its own rule.
 */
async function protectedBranches(remoteUrl, token) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const res = await request(at.host, `/api/v4/projects/${at.projectId}/protected_branches?per_page=100`, token);
  if (res.status !== 200 || !Array.isArray(res.json)) return { ok: false, error: explain(res) };
  const levelName = (arr) => (arr || []).map((x) =>
    x.access_level === 0 ? 'No one' : (ROLES[x.access_level] || String(x.access_level))).join(', ') || 'No one';
  return {
    ok: true,
    branches: res.json.map((b) => ({
      name: b.name,
      push: levelName(b.push_access_levels),
      merge: levelName(b.merge_access_levels),
      allowForcePush: !!b.allow_force_push,
    })),
  };
}

/** Pending requests to join the project, for whoever can approve them. */
async function accessRequests(remoteUrl, token) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const res = await request(at.host, `/api/v4/projects/${at.projectId}/access_requests`, token);
  if (res.status !== 200 || !Array.isArray(res.json)) return { ok: false, error: explain(res) };
  return { ok: true, requests: res.json.map((r) => ({ id: r.id, username: r.username, name: r.name, requestedAt: r.requested_at })) };
}

/** Ask to join. GitLab records it; a Maintainer approves it there or here. */
async function requestAccess(remoteUrl, token) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const res = await request(at.host, `/api/v4/projects/${at.projectId}/access_requests`, token, { method: 'POST' });
  if (res.status === 201) return { ok: true };
  if (res.status === 409) return { ok: false, error: 'you have already requested access, or are already a member' };
  return { ok: false, error: explain(res) || 'GitLab refused the request' };
}

/** Approve a pending request at the given role (30 = Developer by default in GitLab). */
async function approveAccess(remoteUrl, token, userId, accessLevel) {
  const at = parseRemote(remoteUrl);
  if (!at) return { ok: false, error: 'this remote does not look like a GitLab URL' };
  const q = accessLevel ? `?access_level=${encodeURIComponent(accessLevel)}` : '';
  const res = await request(at.host, `/api/v4/projects/${at.projectId}/access_requests/${userId}/approve${q}`, token, { method: 'PUT' });
  if (res.status === 200 || res.status === 201) return { ok: true };
  return { ok: false, error: explain(res) || 'GitLab refused to approve it' };
}

module.exports = {
  ROLES, ROLE_CAN,
  parseRemote, authHeader, explain, describeToken, classifyMembers,
  whoAmI, members, protectedBranches, accessRequests, requestAccess, approveAccess,
};
