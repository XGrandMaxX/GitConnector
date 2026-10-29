'use strict';

// Preview refs contain independent snapshots, never parents from project history. Only
// metadata (object IDs/stat identities) is cached; file text belongs to one open request.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { gitCommand } = require('./git-runtime');
const { normalizeRepoRelative, resolveRepoRelative } = require('./ipc-security');
const legacy = require('./wip');
const ROOT = 'refs/gitconnector/preview';
const FULL_ROOT = 'refs/gitconnector/preview-full';
const MIB = 1024 * 1024;
const FULL_MAX = 5 * MIB, DIFF_MAX = 400 * 1024;
const LEDGER = '.claude-connector/preview-ledger.json';
const states = new Map(), jobs = new Map(), emptyPublications = new Set();
const running = new Set();
let offline = false;
const oid = value => /^[a-f0-9]{40,64}$/.test(value || '');
const signature = st => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
const prefix = (owner, file) => `${ROOT}/${legacy.ownerKey(owner)}/${crypto.createHash('sha256').update(file).digest('hex')}/`;
const fullPrefix = (owner, file) => prefix(owner, file).replace(ROOT + '/', FULL_ROOT + '/');
const eligible = file => legacy.allowedTextPath(file) || ['.gitignore', '.gitattributes', '.editorconfig'].includes(path.posix.basename(file));

function ownersFor(repo) {
  try {
    const file = resolveRepoRelative(repo, LEDGER);
    if (!fs.existsSync(file)) return [];
    if (fs.statSync(file).size > 64 * 1024) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value.version === 1 && Array.isArray(value.owners) && value.owners.length <= 128 &&
      value.owners.every(owner => typeof owner === 'string' && /^[A-Za-z0-9._-]{1,512}$/.test(owner)) ? value.owners : null;
  } catch { return null; }
}

function rememberOwners(repo, owners) {
  const file = resolveRepoRelative(repo, LEDGER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  resolveRepoRelative(repo, LEDGER); // Revalidate the newly created parent.
  const relative = `.claude-connector/preview-ledger-${crypto.randomUUID()}.tmp`;
  const temporary = resolveRepoRelative(repo, relative);
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, owners }) + '\n', { flag: 'wx', mode: 0o600 });
    if (resolveRepoRelative(repo, relative, { mustExist: true }) !== temporary || resolveRepoRelative(repo, LEDGER) !== file) throw new Error('preview ledger changed');
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch { /* Already renamed. */ } }
}

function git(repo, args, { input, signal, max = DIFF_MAX + 64 * 1024, truncate = false } = {}) {
  return new Promise(resolve => {
    if (offline || signal?.aborted) return resolve({ ok: false, cancelled: true, text: '' });
    const outerSignal = signal, controller = new AbortController();
    const abort = () => controller.abort();
    outerSignal?.addEventListener('abort', abort, { once: true });
    signal = controller.signal;
    running.add(controller);
    let child, timer, bytes = 0, overflow = false, stopped = false;
    const chunks = [];
    const stop = () => {
      stopped = true;
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else child.kill('SIGKILL');
    };
    const finish = code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      outerSignal?.removeEventListener('abort', abort);
      running.delete(controller);
      const text = Buffer.concat(chunks, bytes).toString('utf8');
      chunks.length = 0;
      resolve({ ok: code === 0 && !overflow && !stopped, text,
        cancelled: !!signal?.aborted, truncated: overflow && truncate });
    };
    try {
      child = spawn(gitCommand(), ['--literal-pathspecs', ...args], { cwd: repo, windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_OPTIONAL_LOCKS: '0' },
        stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { finish(-1); return; }
    child.stdout.on('data', chunk => {
      const keep = chunk.subarray(0, Math.max(0, max - bytes));
      if (keep.length) { chunks.push(Buffer.from(keep)); bytes += keep.length; }
      if (keep.length < chunk.length && !overflow) { overflow = true; stop(); }
    });
    child.once('error', () => {});
    child.once('close', finish);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    timer = setTimeout(stop, 20000);
    timer.unref?.();
  });
}

function setOffline(value) {
  offline = value === true;
  if (!offline) return;
  for (const job of jobs.values()) job.next = null;
  for (const controller of running) controller.abort();
}

async function refs(repo, owner, remote, signal) {
  const p = `${ROOT}/${legacy.ownerKey(owner)}/`;
  const full = `${FULL_ROOT}/${legacy.ownerKey(owner)}/`;
  const result = await git(repo, ['ls-remote', '--refs', remote, `${p}*`, `${full}*`], { signal, max: 2 * MIB });
  if (!result.ok) return null;
  return result.text.split('\n').map(line => line.trim().split(/\s+/))
    .filter(([id, ref]) => oid(id) && (ref?.startsWith(p) || ref?.startsWith(full)));
}

async function pushSpecs(repo, remote, specs) {
  // Stay below Windows' command-line ceiling even for thousands of claimed paths.
  for (let start = 0; start < specs.length; start += 64) {
    const result = await git(repo, ['push', '--porcelain', remote, ...specs.slice(start, start + 64)]);
    if (!result.ok) return result;
  }
  return { ok: true };
}

// Stream the complete privacy scan, including for files whose whole contents are never
// published. A small overlap catches tokens split across IO blocks. Keep <=5 MiB only.
async function inspect(repo, file) {
  if (!eligible(file)) return null;
  let absolute, handle;
  try {
    absolute = resolveRepoRelative(repo, file, { mustExist: true, regularFile: true });
    handle = await fs.promises.open(absolute, 'r');
    const st = await handle.stat(), sig = signature(st), chunks = [];
    const block = Buffer.alloc(64 * 1024);
    let tail = '', total = 0;
    while (true) {
      const { bytesRead } = await handle.read(block, 0, block.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      const part = block.subarray(0, bytesRead);
      if (part.includes(0)) return null;
      const text = tail + part.toString('utf8');
      if (legacy.containsLikelySecret(text)) return null;
      tail = text.slice(-4096);
      if (st.size <= FULL_MAX && total <= FULL_MAX) chunks.push(Buffer.from(part));
      if (total > st.size) return null;
    }
    if (total !== st.size || signature(await handle.stat()) !== sig) return null;
    return { absolute, sig, bytes: total, content: st.size <= FULL_MAX ? Buffer.concat(chunks, total) : null };
  } catch { return null; }
  finally { await handle?.close().catch(() => {}); }
}

async function snapshot(repo, file, base) {
  const data = await inspect(repo, file);
  if (!data) return null;
  let full = '';
  if (data.content) {
    const hashed = await git(repo, ['hash-object', '-w', '--stdin'], { input: data.content });
    if (!hashed.ok || !oid(hashed.text.trim())) return null;
    full = hashed.text.trim();
    data.content = null;
  }
  const baseline = await git(repo, ['rev-parse', '--verify', '--quiet', `${base}:${file}`]);
  const before = baseline.ok && oid(baseline.text.trim()) ? baseline.text.trim() : '';
  let patch;
  if (full && before === full) patch = { ok: true, text: '', truncated: false };
  else if (full && before) patch = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', before, full], { max: DIFF_MAX, truncate: true });
  else if (before) patch = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', base, '--', file], { max: DIFF_MAX, truncate: true });
  else if (full) {
    const added = await git(repo, ['cat-file', 'blob', full], { max: DIFF_MAX, truncate: true });
    patch = { ...added, text: '@@ -0,0 +1 @@\n' + added.text.split('\n').map(line => '+' + line).join('\n') };
  } else {
    const handle = await fs.promises.open(data.absolute, 'r');
    try {
      const buffer = Buffer.alloc(DIFF_MAX / 2);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      patch = { ok: true, truncated: bytesRead < data.bytes,
        text: '@@ -0,0 +1 @@\n' + buffer.subarray(0, bytesRead).toString('utf8').split('\n').map(line => '+' + line).join('\n') };
    } finally { await handle.close(); }
  }
  if ((!patch.ok && !patch.truncated) || legacy.containsLikelySecret(patch.text)) return null;
  if (Buffer.byteLength(patch.text) > DIFF_MAX) {
    patch.text = Buffer.from(patch.text).subarray(0, DIFF_MAX).toString('utf8');
    patch.truncated = true;
  }
  // Never send a patch calculated from a different save than the privacy scan.
  try { if (signature(await fs.promises.stat(data.absolute)) !== data.sig) return null; } catch { return null; }
  let fullCommit = '';
  if (full) {
    const tree = await git(repo, ['mktree'], { input: `100644 blob ${full}\tcontent\n` });
    if (!tree.ok || !oid(tree.text.trim())) return null;
    const commit = await git(repo, ['commit-tree', tree.text.trim(), '-m', 'gitconnector: full preview']);
    if (!commit.ok || !oid(commit.text.trim())) return null;
    fullCommit = commit.text.trim();
  }
  // A diff commit deliberately cannot reach the full-file blob. Opening Changes fetches
  // only this bounded payload; the independent full ref is fetched on explicit demand.
  const preview = JSON.stringify({ version: 1, file, bytes: data.bytes, full, fullCommit, base: before,
    at: new Date().toISOString(), truncated: !!patch.truncated, diff: patch.text });
  const meta = await git(repo, ['hash-object', '-w', '--stdin'], { input: preview });
  if (!meta.ok || !oid(meta.text.trim())) return null;
  const tree = await git(repo, ['mktree'], { input: `100644 blob ${meta.text.trim()}\tpreview.json\n` });
  if (!tree.ok || !oid(tree.text.trim())) return null;
  const commit = await git(repo, ['commit-tree', tree.text.trim(), '-m', 'gitconnector: live preview']);
  return commit.ok && oid(commit.text.trim()) ? { sig: data.sig, bytes: data.bytes, id: commit.text.trim(), fullCommit } : null;
}

async function publishOnce(repo, owner, mine, remote, integration) {
  const knownOwners = ownersFor(repo);
  if (!knownOwners) return { ok: false };
  const currentOwner = legacy.ownerKey(owner);
  if (!/^[A-Za-z0-9._-]{1,512}$/.test(currentOwner)) return { ok: false };
  if (!knownOwners.includes(currentOwner)) {
    if (knownOwners.length >= 128) return { ok: false };
    knownOwners.push(currentOwner);
    rememberOwners(repo, knownOwners); // Survives a crash between push and acknowledgement.
  }
  const advertised = [];
  for (const previousOwner of knownOwners) {
    const found = await refs(repo, previousOwner, remote);
    if (!found) return { ok: false };
    advertised.push(...found);
  }
  const existing = new Map(advertised.map(([id, ref]) => [ref, id]));
  if (!mine?.length) {
    states.delete(`${repo}\0${owner}`);
    if (!existing.size) return { ok: true, pushed: 0 };
    const removed = await pushSpecs(repo, remote, [...existing.keys()].map(ref => `:${ref}`));
    if (removed.ok && knownOwners.length > 1) rememberOwners(repo, [currentOwner]);
    return { ok: removed.ok, pushed: existing.size };
  }
  const baseResult = await git(repo, ['rev-parse', '--verify', '--quiet', integration ? `refs/remotes/${remote}/${integration}` : 'HEAD']);
  if (!baseResult.ok || !oid(baseResult.text.trim())) return { ok: false };
  const base = baseResult.text.trim();
  const key = `${repo}\0${owner}`;
  const cache = states.get(key) || new Map();
  states.delete(key); states.set(key, cache);
  while (states.size > 24) states.delete(states.keys().next().value);
  const wanted = new Set(), specs = [];
  // One tracking check for the entire batch. Untracked/private paths stay excluded.
  const trackedResult = await git(repo, ['ls-files', '-z'], { max: 4 * MIB });
  if (!trackedResult.ok) return { ok: false };
  const tracked = new Set(trackedResult.text.split('\0'));
  for (const row of mine || []) {
    let file;
    try { file = normalizeRepoRelative(row.path); } catch { continue; }
    if (!tracked.has(file) || !eligible(file)) continue;
    let sig;
    try { sig = signature(await fs.promises.stat(resolveRepoRelative(repo, file, { mustExist: true, regularFile: true }))); } catch { continue; }
    let rec = cache.get(file);
    if (!rec || rec.sig !== sig || rec.base !== base || Date.now() - rec.checkedAt > 300000) {
      rec = await snapshot(repo, file, base);
      if (!rec) { cache.delete(file); continue; }
      rec.base = base; rec.checkedAt = Date.now(); cache.set(file, rec);
    }
    const ref = prefix(owner, file) + rec.bytes;
    wanted.add(ref);
    if (existing.get(ref) !== rec.id) specs.push(`+${rec.id}:${ref}`);
    if (rec.fullCommit) {
      const fullRef = fullPrefix(owner, file) + rec.bytes;
      wanted.add(fullRef);
      if (existing.get(fullRef) !== rec.fullCommit) specs.push(`+${rec.fullCommit}:${fullRef}`);
    }
  }
  for (const ref of existing.keys()) if (!wanted.has(ref)) specs.push(`:${ref}`);
  for (const file of cache.keys()) if (!wanted.has(prefix(owner, file) + cache.get(file).bytes)) cache.delete(file);
  // Bound idle metadata even when a project has hundreds of thousands of claims.
  while (cache.size > 4096) cache.delete(cache.keys().next().value);
  if (!specs.length) return { ok: true, pushed: 0 };
  const pushed = await pushSpecs(repo, remote, specs);
  if (pushed.ok && knownOwners.length > 1) rememberOwners(repo, [currentOwner]);
  return { ok: pushed.ok, pushed: specs.length };
}

function publish(repo, owner, mine, remote = 'origin', integration = '') {
  const emptyKey = `${repo}\0${owner}\0${remote}`;
  const active = jobs.get(repo);
  if (!active && !mine?.length && emptyPublications.has(emptyKey)) return Promise.resolve({ ok: true, pushed: 0 });
  if (active) { active.next = [repo, owner, mine, remote, integration]; return active.promise; }
  const job = { next: [repo, owner, mine, remote, integration] };
  job.promise = (async () => {
    let result;
    while (job.next) {
      const args = job.next; job.next = null;
      const key = `${args[0]}\0${args[1]}\0${args[3]}`;
      emptyPublications.delete(key);
      result = await publishOnce(...args);
      if (result.ok && !args[2]?.length) {
        emptyPublications.add(key);
        while (emptyPublications.size > 48) emptyPublications.delete(emptyPublications.values().next().value);
      }
    }
    return result;
  })().finally(() => { if (jobs.get(repo) === job) jobs.delete(repo); });
  jobs.set(repo, job);
  return job.promise;
}

async function withdraw(repo, owner, remote = 'origin') {
  // Joining the publisher queue prevents a delayed upload from resurrecting a ref.
  return publish(repo, owner, [], remote);
}

function policy(bytes, mode, allowed) {
  if (mode === 'full' && bytes > FULL_MAX) return 'too-large';
  if (bytes > (allowed === 'large' ? FULL_MAX : allowed === 'medium' ? 4 * MIB : 2 * MIB)) {
    // >5 MiB still permits its bounded diff, with explicit acknowledgement.
    if (!(mode !== 'full' && allowed === 'large')) return 'confirmation';
  }
  return '';
}

async function read(repo, owner, relative, { mode = 'diff', allowed = '', known = '', signal, remote = 'origin', blob } = {}) {
  let file;
  try { file = normalizeRepoRelative(relative); } catch { return { ok: false, reason: 'invalid-path' }; }
  if (!eligible(file)) return { ok: false, reason: 'excluded' };
  const listing = await git(repo, ['ls-remote', '--refs', remote, `${prefix(owner, file)}*`], { signal });
  if (!listing.ok) return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unavailable' };
  const candidates = listing.text.split('\n').map(line => line.trim().split(/\s+/)).filter(([id, ref]) =>
    oid(id) && ref?.startsWith(prefix(owner, file)) && /^\d+$/.test(ref.slice(prefix(owner, file).length)));
  if (!candidates.length) return oid(blob) ? readCommitted(repo, file, blob, { mode, allowed, known, signal }) : { ok: false, reason: 'not-published' };
  if (candidates.length !== 1) return { ok: false, reason: 'updating' };
  const [id, ref] = candidates[0], bytes = Number(ref.slice(prefix(owner, file).length));
  if (!Number.isSafeInteger(bytes) || bytes < 0) return { ok: false, reason: 'invalid-preview' };
  const reason = policy(bytes, mode, allowed);
  if (reason) return { ok: false, reason, bytes, warning: bytes > 4 * MIB ? 'large' : 'medium' };
  if (known === `${id}:${mode}`) return { ok: true, unchanged: true, revision: known, bytes };
  const fetched = await git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', remote, id], { signal });
  if (!fetched.ok) return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unavailable' };
  const meta = await git(repo, ['show', `${id}:preview.json`], { signal, max: DIFF_MAX * 7 });
  let data;
  try { data = meta.ok && JSON.parse(meta.text); } catch { /* malformed remote snapshot */ }
  if (!data || data.version !== 1 || data.file !== file || data.bytes !== bytes || typeof data.diff !== 'string' ||
      typeof data.at !== 'string' || data.at.length > 40 || !Number.isFinite(Date.parse(data.at)) ||
      Buffer.byteLength(data.diff) > DIFF_MAX + 10000 || legacy.containsLikelySecret(data.diff)) return { ok: false, reason: 'invalid-preview' };
  const result = { ok: true, bytes, revision: `${id}:${mode}`, at: data.at, truncated: !!data.truncated };
  if (mode === 'full') {
    if (!oid(data.full) || !oid(data.fullCommit)) return { ok: false, reason: 'too-large', bytes };
    const fetchedFull = await git(repo, ['fetch', '--no-tags', '--no-write-fetch-head', remote, data.fullCommit], { signal });
    if (!fetchedFull.ok) return { ok: false, reason: signal?.aborted ? 'cancelled' : 'unavailable' };
    const size = await git(repo, ['cat-file', '-s', `${data.fullCommit}:content`], { signal });
    if (!size.ok || Number(size.text.trim()) !== bytes || bytes > FULL_MAX) return { ok: false, reason: 'invalid-preview' };
    const full = await git(repo, ['cat-file', 'blob', `${data.fullCommit}:content`], { signal, max: FULL_MAX });
    if (!full.ok || legacy.containsLikelySecret(full.text) || full.text.includes('\0')) return { ok: false, reason: 'excluded' };
    return { ...result, text: full.text, full: true, truncated: false };
  }
  return { ...result, text: data.diff, same: !data.diff };
}

async function readCommitted(repo, file, blob, { mode, allowed, known, signal }) {
  const size = await git(repo, ['cat-file', '-s', blob], { signal });
  const bytes = size.ok ? Number(size.text.trim()) : NaN;
  if (!Number.isSafeInteger(bytes) || bytes < 0) return { ok: false, reason: 'not-published' };
  const reason = policy(bytes, mode, allowed);
  if (reason) return { ok: false, reason, bytes, warning: bytes > 4 * MIB ? 'large' : 'medium' };
  const base = await git(repo, ['rev-parse', '--verify', '--quiet', `HEAD:${file}`], { signal });
  const before = base.ok && oid(base.text.trim()) ? base.text.trim() : '';
  const revision = `${blob}:${before}:${mode}`;
  if (known === revision) return { ok: true, unchanged: true, revision, bytes };
  let result;
  if (mode === 'full' || !before) {
    result = await git(repo, ['cat-file', 'blob', blob], { signal, max: mode === 'full' ? FULL_MAX : DIFF_MAX / 2, truncate: mode !== 'full' });
    if (mode !== 'full') result.text = '@@ -0,0 +1 @@\n' + result.text.split('\n').map(line => '+' + line).join('\n');
  } else result = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--unified=3', before, blob], { signal, max: DIFF_MAX, truncate: true });
  if ((!result.ok && !result.truncated) || result.text.includes('\0') || legacy.containsLikelySecret(result.text)) return { ok: false, reason: 'excluded' };
  return { ok: true, text: result.text, full: mode === 'full', same: !result.text,
    revision, bytes, committed: true, truncated: !!result.truncated };
}

module.exports = { publish, withdraw, read, setOffline, policy, FULL_MAX, DIFF_MAX, ROOT, prefix };
