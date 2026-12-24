'use strict';

// An app OAuth credential belongs to one verified HTTPS project and one synchronous
// worker operation. It is never saved in Git configuration or a credential helper.
const fs = require('fs');
const os = require('os');
const path = require('path');
let active = null;

function changed() { const error = new Error('GIT_AUTH_CHANGED'); error.code = 'GIT_AUTH_CHANGED'; throw error; }
function projectUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.hostname !== 'gitlab.com' || u.port || u.username || u.password || u.search || u.hash ||
        !/^\/[\w.-]+(?:\/[\w.-]+)+$/.test(u.pathname) || u.pathname.split('/').some(x => x === '.' || x === '..')) return null;
    // GitLab answers a project URL without `.git` with a 301 to the `.git` form. Redirects
    // stay off (they could carry the header to another host), so ask for the canonical
    // smart-HTTP address directly: same host, same project, no redirect to follow.
    const identity = u.href.replace(/\.git$/, '');
    return { url: identity + '.git', identity };
  } catch { return null; }
}
function withAuthentication(record, fn) {
  if (!record) return fn();
  const target = projectUrl(record.url);
  if (!target || !path.isAbsolute(record.root) || !/^[\w][\w./-]{0,255}$/.test(record.remote || '') ||
      typeof record.token !== 'string' || !/^[\x21-\x7e]{8,2048}$/.test(record.token)) changed();
  const previous = active;
  const hooks = fs.mkdtempSync(path.join(os.tmpdir(), 'gitconnector-auth-hooks-'));
  active = { ...record, target, hooks };
  try { return redact(fn(), record.token); }
  catch (error) {
    if (error && typeof error.message === 'string') error.message = redact(error.message, record.token);
    throw error;
  }
  finally {
    active = previous;
    // This operation owns an empty, unique directory. Never recursively delete it.
    try { fs.rmdirSync(hooks); } catch { /* a failed cleanup cannot expose a credential */ }
  }
}
function sameRoot(a, b) {
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(a) === normalize(b);
}
function remoteIndex(args) {
  if (!['fetch', 'push', 'ls-remote'].includes(args[0])) return -1;
  // Registry callers use only flag options. A custom executable/option with a
  // separate operand must not be reinterpreted as a remote carrying our secret.
  for (let i = 1; i < args.length; i++) {
    const item = String(args[i]);
    if (item === '--') return i + 1 < args.length ? i + 1 : -1;
    if (/^--(?:upload-pack|receive-pack|exec)(?:=|$)/.test(item)) changed();
    if (!item.startsWith('-')) return i;
  }
  return -1;
}
function cleanEnvironment(original) {
  const env = { ...original };
  for (const name of Object.keys(env)) {
    if (/^(?:GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)|GIT_TRACE.*|GCM_TRACE.*|GIT_CURL_VERBOSE|GIT_SSL_NO_VERIFY|GIT_SSL_CAINFO|GIT_SSL_CAPATH|CURL_CA_BUNDLE|SSL_CERT_FILE|SSL_CERT_DIR|GIT_ASKPASS|SSH_ASKPASS)$/i.test(name)) delete env[name];
  }
  return env;
}
function prepare(args, options, resolveRemote) {
  const record = active;
  if (!record || !['fetch', 'push', 'ls-remote'].includes(args[0])) return { args, options };
  if (!options.cwd || !sameRoot(record.root, options.cwd)) changed();
  const index = remoteIndex(args);
  if (index < 0 || args[index] !== record.remote) changed();
  // Resolution runs without the credential and includes Git's insteadOf rules.
  // Recheck both directions for each command, not just once when the tab opened.
  const urls = resolveRemote(record.remote);
  const from = urls && projectUrl(urls.fetch), to = urls && projectUrl(urls.push);
  if (!from || !to || from.identity !== record.target.identity || to.identity !== record.target.identity) changed();
  const url = args[0] === 'push' ? to.url : from.url;
  const header = 'Authorization: Basic ' + Buffer.from('oauth2:' + record.token).toString('base64');
  const entries = [
    ['credential.helper', ''], [`credential.${url}.helper`, ''], ['credential.interactive', 'false'], ['core.hooksPath', record.hooks],
    ['protocol.allow', 'never'], ['protocol.https.allow', 'always'],
    // The environment above is rebuilt from scratch, which also dropped the runner's
    // maintenance.auto=false: every authenticated registry fetch then started Git's own
    // `maintenance run --auto --detach`, a repack nobody could yield or bound - measured
    // at over an hour on a slow disk. Background maintenance has its own scheduler.
    ['maintenance.auto', 'false'], ['gc.auto', '0'],
    ['http.followRedirects', 'false'], [`http.${url}.followRedirects`, 'false'],
    ['http.extraHeader', ''], [`http.${url}.extraHeader`, ''], [`http.${url}.extraHeader`, header],
    ['http.proxy', ''], [`http.${url}.proxy`, ''],
    ['http.sslVerify', 'true'], [`http.${url}.sslVerify`, 'true'],
  ];
  if (process.platform === 'win32') entries.push(
    ['http.sslBackend', 'schannel'], [`http.${url}.sslBackend`, 'schannel'],
    ['http.schannelUseSSLCAInfo', 'false'], [`http.${url}.schannelUseSSLCAInfo`, 'false']);
  // The registry's own fixed settings survive the rebuild; nothing else from outside does.
  entries.push(...require('./registry-objects').ownSettings(options.env));
  const env = cleanEnvironment(options.env);
  entries.forEach(([key, value], n) => { env['GIT_CONFIG_KEY_' + n] = key; env['GIT_CONFIG_VALUE_' + n] = value; });
  env.GIT_CONFIG_COUNT = String(entries.length);
  env.GIT_ALLOW_PROTOCOL = 'https';
  env.GIT_TERMINAL_PROMPT = '0'; env.GCM_INTERACTIVE = 'never'; env.GCM_GUI_PROMPT = 'false';
  // Git tests GIT_CURL_VERBOSE for presence; the string "0" enables tracing too.
  env.GIT_TRACE = '0'; env.GIT_TRACE_CURL = '0'; env.GCM_TRACE = '0'; env.GCM_TRACE_SECRETS = '0';
  const next = args.slice();
  // A URL operand avoids repository-controlled remote.<name>.vcs or uploadpack.
  next[index] = url;
  return { args: next, options: { ...options, env }, redact: value => redact(value, record.token) };
}
function redact(value, token = active?.token) {
  if (!token) return value;
  const secrets = [token, Buffer.from('oauth2:' + token).toString('base64'), encodeURIComponent(token)];
  if (Buffer.isBuffer(value)) {
    if (!secrets.some(secret => value.includes(Buffer.from(secret)))) return value;
    return Buffer.from(redact(value.toString('utf8'), token));
  }
  if (typeof value === 'string') { for (const secret of secrets) value = value.split(secret).join('[credential]'); return value; }
  if (Array.isArray(value)) return value.map(item => redact(item, token));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, token)]));
  return value;
}
module.exports = { withAuthentication, prepare, redact, projectUrl };
