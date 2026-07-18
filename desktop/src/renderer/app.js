'use strict';

/* GitConnector Desktop - renderer (vanilla JS). Fork-like layout, async IPC. */

const $ = (id) => document.getElementById(id);
const state = {
  repos: [],
  repo: null,
  repoName: null,
  view: 'changes', // changes | history | coord
  overview: null,
  selected: null,
  commits: [],
  selectedCommit: null,
};

// ---- IPC helpers ---------------------------------------------------------
async function invoke(channel, payload) {
  const r = await window.api.invoke(channel, payload);
  if (!r || !r.ok) {
    toast((r && r.error) || 'Operation failed', 'err');
    throw new Error((r && r.error) || 'error');
  }
  return r.data;
}
async function gitMut(channel, payload, okMsg) {
  const data = await invoke(channel, payload);
  if (data && data.ok === false) {
    toast(data.stderr || data.error || 'git failed', 'err');
    return false;
  }
  if (okMsg) toast(okMsg, 'ok');
  return true;
}
let toastTimer = null;
function toast(msg, type = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast ' + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}
function esc(s) {
  return String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
}
const codeClass = (c) => (/[MADR]/.test(c) ? c : 'U');
function fmtRegions(regions) {
  return (regions || [])
    .map((r) => (r.e >= 1e9 ? 'whole' : r.s === r.e ? `${r.s}` : `${r.s}-${r.e}`))
    .join(', ');
}

// Busy indicator (shows the top progress bar while async work runs).
let busyCount = 0;
function setBusy(on) {
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  $('progress').classList.toggle('hidden', busyCount === 0);
}
async function withBusy(fn) {
  setBusy(true);
  try { return await fn(); } finally { setBusy(false); }
}

// Client-side glob ignore matching (mirrors lock-core; keeps auto-claim network-quiet).
function globToRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*') { if (g[i + 1] === '*') { re += '.*'; i++; } else re += '[^/]*'; }
    else if ('\\^$.|?+()[]{}'.includes(ch)) re += '\\' + ch;
    else re += ch;
  }
  return new RegExp('^' + re + '$');
}
function matchesIgnore(p, patterns) {
  const base = p.split('/').pop();
  for (const pat of patterns || []) {
    const re = globToRe(pat);
    if (re.test(p)) return true;
    if (!pat.includes('/') && re.test(base)) return true;
  }
  return false;
}
let autoClaiming = false;

// ---- App settings (theme / name / notifications) - GitConnector-only ----
let appCfg = { theme: 'dark', username: '', notifications: true, installId: '' };
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}
async function loadAppSettings() {
  try { appCfg = await invoke('app:getSettings'); } catch { /* keep defaults */ }
  applyTheme(appCfg.theme);
}
function openSettings() {
  for (const b of document.querySelectorAll('#theme-seg button')) {
    b.classList.toggle('active', b.dataset.theme === (appCfg.theme || 'dark'));
  }
  $('set-username').value = appCfg.username || '';
  $('set-notif').checked = appCfg.notifications !== false;
  $('settings-modal').classList.remove('hidden');
}
function closeSettings() {
  applyTheme(appCfg.theme); // revert any unsaved live-preview
  $('settings-modal').classList.add('hidden');
}
async function saveSettings() {
  const themeBtn = document.querySelector('#theme-seg button.active');
  const theme = themeBtn ? themeBtn.dataset.theme : 'dark';
  const username = $('set-username').value.trim();
  const notifications = $('set-notif').checked;
  appCfg = await invoke('app:setSettings', { theme, username, notifications });
  applyTheme(theme);
  const changed = await applyIdentity();
  closeSettings();
  toast('Settings saved', 'ok');
  if (changed) await refreshActive();
}
/** Push the chosen display name as the lock owner for the active repo (GitConnector only). */
async function applyIdentity() {
  if (!state.repo || !appCfg.username) return false;
  const owner = `${appCfg.username}#${appCfg.installId || 'gc'}`;
  const cfg = await invoke('lock:getConfig', { repo: state.repo });
  let changed = false;
  if (!cfg || cfg.owner !== owner) {
    await invoke('lock:setConfig', { repo: state.repo, key: 'owner', value: owner });
    changed = true;
  }
  // Move any of our old/auto-derived locks onto the chosen name (fixes "old name still shown").
  const r = await invoke('lock:renameOwner', { repo: state.repo, newOwner: owner });
  return changed || (r && r.migrated > 0);
}

// ---- Repositories (tabs) -------------------------------------------------
async function loadRepos() {
  state.repos = await invoke('repos:list');
  renderTabs();
}
// Small host badges shown on each repo tab, based on the repo's origin remote.
function hostIcon(host) {
  if (host === 'github')
    return '<svg class="hico" viewBox="0 0 16 16" fill="#24292f"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';
  if (host === 'gitlab')
    return '<svg class="hico" viewBox="0 0 24 24" fill="#e24329"><path d="m23.6 9.6-.03-.09-3.3-8.6a.86.86 0 0 0-.86-.55.85.85 0 0 0-.5.2.86.86 0 0 0-.28.42l-2.23 6.8H7.6L5.37 1a.85.85 0 0 0-.28-.43.86.86 0 0 0-1.36.35L.43 9.5l-.04.1a6.13 6.13 0 0 0 2.03 7.07l.03.02 5.02 3.76 2.48 1.88 1.51 1.14a1 1 0 0 0 1.22 0l1.51-1.14 2.48-1.88 5.05-3.78.01-.01A6.13 6.13 0 0 0 23.6 9.6Z"/></svg>';
  if (host === 'bitbucket')
    return '<svg class="hico" viewBox="0 0 16 16" fill="#2684ff"><path d="M1.3 2a.6.6 0 0 0-.6.7l2 11.6a.8.8 0 0 0 .8.7h9a.6.6 0 0 0 .6-.5l2-11.8a.6.6 0 0 0-.6-.7H1.3zM9.6 10.2H6.4L5.6 6h4.6l-.6 4.2z"/></svg>';
  if (host === 'git')
    return '<svg class="hico" viewBox="0 0 16 16" fill="none" stroke="#6a737d" stroke-width="1.4"><circle cx="4" cy="4" r="1.5"/><circle cx="4" cy="12" r="1.5"/><circle cx="12" cy="7" r="1.5"/><path d="M4 5.5v5M4 8h4a2 2 0 0 0 2-2v-.5"/></svg>';
  return '';
}

let dragPath = null;
function renderTabs() {
  const ul = $('repo-tabs');
  ul.innerHTML = '';
  for (const r of state.repos) {
    const li = document.createElement('li');
    li.className = (r.path === state.repo ? 'active' : '') + (r.exists ? '' : ' missing');
    li.title =
      r.path + (r.exists ? '' : '  (missing)') + (r.host ? `\norigin: ${r.host}` : '\nno remote') + '\n(drag to reorder)';
    li.innerHTML = `${hostIcon(r.host)}<span class="rn">${esc(r.name)}</span><span class="x" title="Remove">✕</span>`;
    li.querySelector('.rn').onclick = () => selectRepo(r);
    li.querySelector('.x').onclick = (e) => {
      e.stopPropagation();
      invoke('repos:remove', { path: r.path }).then(() => {
        if (state.repo === r.path) resetToEmpty();
        loadRepos();
      });
    };
    // drag & drop reorder
    li.draggable = true;
    li.ondragstart = (e) => { dragPath = r.path; e.dataTransfer.effectAllowed = 'move'; };
    li.ondragend = () => { dragPath = null; ul.querySelectorAll('.drop-target').forEach((x) => x.classList.remove('drop-target')); };
    li.ondragover = (e) => { if (dragPath && dragPath !== r.path) { e.preventDefault(); li.classList.add('drop-target'); } };
    li.ondragleave = () => li.classList.remove('drop-target');
    li.ondrop = (e) => { e.preventDefault(); li.classList.remove('drop-target'); reorderTabs(dragPath, r.path); };
    ul.appendChild(li);
  }
}
async function reorderTabs(from, to) {
  if (!from || from === to) return;
  const order = state.repos.map((r) => r.path);
  const fi = order.indexOf(from);
  const ti = order.indexOf(to);
  if (fi < 0 || ti < 0) return;
  order.splice(ti, 0, order.splice(fi, 1)[0]);
  await invoke('repos:reorder', { order });
  await loadRepos();
}
function resetToEmpty() {
  state.repo = null;
  window.api.setActiveRepo(null);
  $('sidebar').classList.add('hidden');
  $('toolbar').classList.add('hidden');
  for (const v of document.querySelectorAll('.view')) v.classList.add('hidden');
  $('empty').classList.remove('hidden');
}

function showLoading(on, text) {
  const el = $('main-loading');
  if (!el) return;
  if (text) el.querySelector('.ml-text').textContent = text;
  el.classList.toggle('hidden', !on);
}

async function selectRepo(r) {
  state.repo = r.path;
  state.repoName = r.name;
  state.selected = null;
  state.selectedCommit = null;
  window.api.setActiveRepo(r.path);
  $('sidebar').classList.remove('hidden');
  $('toolbar').classList.remove('hidden');
  $('empty').classList.add('hidden');
  $('repo-title').textContent = r.name;
  renderTabs();
  showLoading(true, `Loading ${r.name}…`);
  try {
    await applyIdentity(); // ensure lock owner reflects the chosen display name
    await refreshActive();
    await renderSidebarBranches();
    setView('changes');
  } catch (e) {
    toast('Failed to load repo: ' + (e.message || e), 'err');
  } finally {
    showLoading(false);
  }
}

// ---- Overview / counts ---------------------------------------------------
async function refreshActive() {
  if (!state.repo) return;
  state.overview = await invoke('repo:overview', { repo: state.repo });
  const { status, coordination } = state.overview;
  const changeCount = status.staged.length + status.unstaged.length + status.untracked.length + status.conflicted.length;
  setPill('n-changes', changeCount, false);
  setPill('n-coord', coordination.initialized ? coordination.others.length : 0, true);
  if (state.view === 'changes') renderChanges();
  if (state.view === 'coord') renderCoord();
  maybeAutoClaim();
}

/** Auto-claim every changed file that isn't ignored or already locked, in one batch. */
function maybeAutoClaim() {
  if (autoClaiming || !state.overview) return;
  const c = state.overview.coordination;
  if (!c || c.autoClaimLocalChanges === false) return;
  const s = state.overview.status;
  const changed = [
    ...s.staged.map((f) => f.path),
    ...s.unstaged.map((f) => f.path),
    ...s.untracked,
    ...s.conflicted,
  ];
  const seen = new Set();
  const patterns = c.lockIgnore || [];
  const exceptions = new Set(c.exceptions || []);
  const need = changed.filter((p) => {
    if (seen.has(p)) return false;
    seen.add(p);
    const l = state.overview.locks[p];
    if (l && (l.state === 'self' || l.state === 'busy')) return false;
    if (exceptions.has(p)) return false; // user manually unlocked it
    if (matchesIgnore(p, patterns)) return false;
    return true;
  });
  if (!need.length) return;
  autoClaiming = true;
  setBusy(true);
  invoke('lock:autoClaim', { repo: state.repo, changedPaths: need })
    .catch(() => {})
    .finally(() => {
      autoClaiming = false;
      setBusy(false);
      refreshActive(); // reflect the new locks (converges: nothing left to claim)
    });
}
function setPill(id, n, warn) {
  const b = $(id);
  b.textContent = n;
  b.className = 'pill' + (n > 0 ? ' show' : '') + (warn ? ' warn' : '');
}

// ---- Views ---------------------------------------------------------------
function setView(view) {
  state.view = view;
  for (const it of document.querySelectorAll('.nav-item')) it.classList.toggle('active', it.dataset.view === view);
  for (const v of document.querySelectorAll('.view')) v.classList.add('hidden');
  $('view-' + view).classList.remove('hidden');
  if (view === 'changes') renderChanges();
  if (view === 'history') loadHistory(true);
  if (view === 'coord') renderCoord();
}

// ---- Sidebar branches ----------------------------------------------------
async function renderSidebarBranches() {
  const b = await invoke('git:branches', { repo: state.repo });
  const bl = $('side-branches');
  const br = $('side-remotes');
  bl.innerHTML = '';
  br.innerHTML = '';
  for (const x of b.local) {
    if (x.name === SYNC_BRANCH) continue; // hide the coordination registry
    const li = document.createElement('li');
    li.className = x.current ? 'current' : '';
    const tracking = [];
    if (x.behind) tracking.push(`${x.behind}↓`);
    if (x.ahead) tracking.push(`${x.ahead}↑`);
    li.innerHTML =
      `<span class="bico">${x.current ? '✓' : '⎇'}</span>` +
      `<span class="bname">${esc(x.name)}</span>` +
      (tracking.length ? `<span class="behind">${tracking.join(' ')}</span>` : '');
    li.title = x.name + (x.upstream ? ` -> ${x.upstream}` : '') + (x.current ? '' : '  (right-click to delete)');
    if (!x.current) li.onclick = () => checkout(x.name);
    li.oncontextmenu = (e) => {
      e.preventDefault();
      if (x.current) { toast("Can't delete the current branch - switch away first", 'err'); return; }
      deleteLocalBranch(x.name);
    };
    bl.appendChild(li);
  }
  for (const x of b.remote) {
    if (x.name.endsWith('/' + SYNC_BRANCH)) continue;
    const li = document.createElement('li');
    li.innerHTML = `<span class="bico">⬡</span><span class="bname">${esc(x.name)}</span>`;
    li.title = `${x.name} - click to check out; remote branches can't be deleted here`;
    li.onclick = () => checkoutRemote(x.name);
    br.appendChild(li);
  }
  // Tags & Stashes: shown only when they actually exist.
  const [tags, stashes] = await Promise.all([
    invoke('git:tags', { repo: state.repo }),
    invoke('git:stashes', { repo: state.repo }),
  ]);
  renderTree('side-tags', 'sec-tags', tags, (t) => `<span class="bico">🏷</span><span class="bname">${esc(t)}</span>`);
  renderTree('side-stashes', 'sec-stashes', stashes, (s) => `<span class="bico">≡</span><span class="bname">${esc(s)}</span>`);
}
function renderTree(ulId, secId, items, itemHtml) {
  const ul = $(ulId);
  ul.innerHTML = '';
  $(secId).classList.toggle('hidden', !items || !items.length);
  for (const it of items || []) {
    const li = document.createElement('li');
    li.innerHTML = itemHtml(it);
    li.title = it;
    ul.appendChild(li);
  }
}
async function checkout(branch) {
  if (!confirm(`Switch to branch "${branch}"? Uncommitted changes may block the switch.`)) return;
  await withBusy(async () => {
    if (await gitMut('git:checkout', { repo: state.repo, branch }, 'Checked out ' + branch)) {
      await refreshActive();
      await renderSidebarBranches();
    }
  });
}
async function checkoutRemote(remoteRef) {
  const local = remoteRef.includes('/') ? remoteRef.slice(remoteRef.indexOf('/') + 1) : remoteRef;
  if (!confirm(`Check out remote branch "${remoteRef}"?\nThis creates/switches to a local tracking branch "${local}".`)) return;
  await withBusy(async () => {
    if (await gitMut('git:checkoutRemote', { repo: state.repo, remoteRef }, 'Checked out ' + remoteRef)) {
      await refreshActive();
      await renderSidebarBranches();
    }
  });
}
async function deleteLocalBranch(name) {
  if (!confirm(`Delete LOCAL branch "${name}"? This does not touch the remote.`)) return;
  await withBusy(async () => {
    let r = await invoke('git:deleteBranch', { repo: state.repo, name });
    if (r && r.ok === false) {
      if (/not fully merged|use the force|'-D'/i.test(r.stderr || '')) {
        if (!confirm(`"${name}" is not fully merged. Force-delete anyway? Unmerged commits on it will be lost.`)) return;
        r = await invoke('git:deleteBranch', { repo: state.repo, name, force: true });
      }
      if (r && r.ok === false) { toast(r.stderr || 'delete failed', 'err'); return; }
    }
    toast('Deleted branch ' + name, 'ok');
    await renderSidebarBranches();
  });
}
async function newBranch() {
  const name = prompt('New branch name:');
  if (!name) return;
  await withBusy(async () => {
    if (await gitMut('git:createBranch', { repo: state.repo, name: name.trim() }, 'Created ' + name)) {
      await refreshActive();
      await renderSidebarBranches();
    }
  });
}

// ---- Changes -------------------------------------------------------------
function lockFor(file) {
  return (state.overview && state.overview.locks && state.overview.locks[file]) || null;
}
function fileRow(f, staged) {
  const code = typeof f === 'string' ? '?' : f.code;
  const p = typeof f === 'string' ? f : f.path;
  const li = document.createElement('li');
  li.className = state.selected && state.selected.file === p && state.selected.staged === staged ? 'selected' : '';
  const lock = lockFor(p);
  const lockHtml = lock
    ? `<span class="lockbadge ${lock.state}" title="${esc(lock.owner)} · ${esc(lock.branch)}${lock.mode === 'lite' && lock.regions ? ' · lines ' + fmtRegions(lock.regions) : ''}">${lock.state === 'self' ? '🔒 you' : lock.state === 'busy' ? '🔒 ' + esc(lock.owner) : '⚠ stale'}</span>`
    : '';
  // Working-tree rows get Discard + Lock/Unlock on hover; staged rows just the checkbox.
  const actions = staged
    ? ''
    : `<button data-a="discard" title="Discard changes">Discard</button>` +
      (lock && lock.state === 'self' ? `<button data-a="release">Unlock</button>` : '') +
      (!lock ? `<button data-a="claim">Lock</button>` : '');
  li.innerHTML =
    `<input type="checkbox" class="stage-cb"${staged ? ' checked' : ''} title="${staged ? 'Unstage' : 'Stage'}" />` +
    `<span class="code ${codeClass(code)}">${code}</span>` +
    `<span class="fp">${esc(p)}</span>` + lockHtml +
    `<span class="row-actions">${actions}</span>`;
  const cb = li.querySelector('.stage-cb');
  cb.onclick = (e) => e.stopPropagation();
  cb.onchange = () => rowAction(staged ? 'unstage' : 'stage', p);
  li.onclick = (e) => {
    if (e.target.dataset.a) { e.stopPropagation(); rowAction(e.target.dataset.a, p); }
    else selectFile(p, staged);
  };
  return li;
}
function renderChanges() {
  if (!state.overview) return;
  const { status } = state.overview;
  const stagedList = $('list-staged');
  const unstaged = $('list-unstaged');
  stagedList.innerHTML = '';
  unstaged.innerHTML = '';
  for (const f of status.staged) stagedList.appendChild(fileRow(f, true));
  const changed = [
    ...status.unstaged,
    ...status.conflicted.map((p) => ({ path: p, code: 'U' })),
    ...status.untracked.map((p) => ({ path: p, code: '?' })),
  ];
  for (const f of changed) unstaged.appendChild(fileRow(f, false));
  // Both sections always visible, with live counts.
  $('h-staged').textContent = `Staged (${status.staged.length})`;
  $('h-unstaged').textContent = `Changes (${changed.length})`;
  $('grp-staged').classList.remove('hidden');
  const emptyS = $('empty-staged');
  const emptyU = $('empty-unstaged');
  if (emptyS) emptyS.classList.toggle('hidden', status.staged.length > 0);
  if (emptyU) emptyU.classList.toggle('hidden', changed.length > 0);
  if (state.selected) selectFile(state.selected.file, state.selected.staged, true);
}
async function rowAction(action, file) {
  // Lock/Unlock: optimistic + background (feels instant), syncs via origin.
  if (action === 'claim') { toast('Locked ' + file, 'ok'); return runClaim([file]); }
  if (action === 'release') { toast('Unlocked ' + file, 'ok'); return runRelease('lock:release', [file]); }
  if (action === 'discard' && !confirm(`Discard changes to ${file}?`)) return;
  await withBusy(async () => {
    if (action === 'stage') await gitMut('git:stage', { repo: state.repo, files: [file] });
    else if (action === 'unstage') await gitMut('git:unstage', { repo: state.repo, files: [file] });
    else if (action === 'discard') await gitMut('git:discard', { repo: state.repo, files: [file] });
    await refreshActive();
  });
}
async function selectFile(file, staged, keep) {
  state.selected = { file, staged };
  if (!keep) renderChanges();
  const d = await invoke('git:diff', { repo: state.repo, file, staged });
  $('diff-head').textContent = (staged ? '● staged · ' : '') + file;
  const hunkAction = d.untracked
    ? null
    : { label: staged ? 'Unstage hunk' : 'Stage hunk', fn: (i) => applyHunk(file, staged, i) };
  renderDiff($('diff'), d.untracked ? d.text.split('\n').map((l) => '+' + l).join('\n') : d.text, hunkAction);
}

/** Split a file diff into its header (before first @@) and individual hunks. */
function splitDiff(text) {
  const lines = text.split('\n');
  const hi = lines.findIndex((l) => l.startsWith('@@'));
  if (hi < 0) return { header: '', hunks: [] };
  const header = lines.slice(0, hi).join('\n');
  const hunks = [];
  let cur = null;
  for (let i = hi; i < lines.length; i++) {
    if (lines[i].startsWith('@@')) { if (cur) hunks.push(cur); cur = [lines[i]]; }
    else if (cur) cur.push(lines[i]);
  }
  if (cur) hunks.push(cur);
  return { header, hunks: hunks.map((h) => h.join('\n')) };
}

async function applyHunk(file, staged, idx) {
  const d = await invoke('git:diff', { repo: state.repo, file, staged });
  const { header, hunks } = splitDiff(d.text);
  if (!hunks[idx]) return;
  const patch = header + '\n' + hunks[idx] + '\n';
  await withBusy(async () => {
    const res = await invoke('git:apply', { repo: state.repo, patch, reverse: staged });
    if (res && res.ok === false) { toast(res.stderr || 'apply failed', 'err'); return; }
    toast(staged ? 'Unstaged hunk' : 'Staged hunk', 'ok');
    await refreshActive();
    selectFile(file, staged, true);
  });
}

// ---- Diff ----------------------------------------------------------------
function renderDiff(container, text, hunkAction) {
  container.innerHTML = '';
  if (!text) { container.innerHTML = '<span class="ln meta">(no changes)</span>'; return; }
  const frag = document.createDocumentFragment();
  let hunkIdx = -1;
  for (const line of text.split('\n')) {
    const span = document.createElement('span');
    let cls = 'ln';
    if (line.startsWith('@@')) {
      cls += ' hunk';
      hunkIdx++;
      if (hunkAction) {
        span.className = cls;
        span.appendChild(document.createTextNode(line + '  '));
        const btn = document.createElement('button');
        btn.className = 'hunk-btn';
        btn.textContent = hunkAction.label;
        const idx = hunkIdx;
        btn.onclick = (e) => { e.stopPropagation(); hunkAction.fn(idx); };
        span.appendChild(btn);
        frag.appendChild(span);
        continue;
      }
    } else if (line.startsWith('+') && !line.startsWith('+++')) cls += ' add';
    else if (line.startsWith('-') && !line.startsWith('---')) cls += ' del';
    else if (/^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) cls += ' meta';
    span.className = cls;
    span.textContent = line || ' ';
    frag.appendChild(span);
  }
  container.appendChild(frag);
}

// ---- Commit --------------------------------------------------------------
async function doCommit() {
  const msg = $('commit-msg').value.trim();
  if (!msg) return toast('Enter a commit message', 'err');
  const amend = $('amend').checked;
  await withBusy(async () => {
    if (await gitMut('git:commit', { repo: state.repo, message: msg, amend }, 'Committed')) {
      $('commit-msg').value = '';
      $('amend').checked = false;
      await refreshActive();
    }
  });
}

// ---- History + commit graph ----------------------------------------------
const LANE_COLORS = ['#d68a1e', '#d1495b', '#17968b', '#8a5cd1', '#3f9d52', '#2f6fed', '#a86b3c', '#d1519e'];
const LANE_W = 14;
const ROW_H = 30;
const AVATAR_COLORS = ['#2f6fed', '#3f9d52', '#d68a1e', '#8a5cd1', '#d1495b', '#17968b', '#a86b3c', '#d1519e'];
function hashHue(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function avatarHTML(author) {
  const color = AVATAR_COLORS[hashHue(author || '?') % AVATAR_COLORS.length];
  return `<span class="avatar" style="background:${color}">${esc((author || '?').trim()[0] || '?')}</span>`;
}
function reflabelHTML(refs) {
  return refs
    .map((r) => {
      if (r.startsWith('tag:')) return `<span class="reflabel tag">🏷 ${esc(r.slice(4).trim())}</span>`;
      if (r.startsWith('HEAD -> ')) return `<span class="reflabel head">⎇ ${esc(r.slice(8))}</span>`;
      if (r === 'HEAD') return '';
      if (r.includes('/')) return `<span class="reflabel remote">⬡ ${esc(r)}</span>`;
      return `<span class="reflabel local">⎇ ${esc(r)}</span>`;
    })
    .join('');
}
const SYNC_BRANCH = 'claude-connector';

/**
 * Compute a railway-style commit graph. For each commit returns its lane column and
 * the lane arrays entering (top) and leaving (bottom) its row, so we can draw the lines.
 */
function computeGraph(commits) {
  let lanes = []; // lanes[i] = sha the lane is waiting for
  const rows = [];
  let maxLanes = 1;
  const firstFree = () => {
    const k = lanes.indexOf(null);
    return k >= 0 ? k : lanes.length;
  };
  for (const c of commits) {
    const cols = [];
    lanes.forEach((s, j) => s === c.sha && cols.push(j));
    const node = cols.length ? cols[0] : firstFree();
    if (node >= lanes.length) lanes.push(null);
    const top = lanes.slice();
    // this commit consumes every lane waiting for it (they merge into `node`)
    for (const col of cols) lanes[col] = null;
    lanes[node] = null;
    // route parents: first parent stays in `node`, others open/rejoin lanes
    c.parents.forEach((p, pi) => {
      if (lanes.indexOf(p) >= 0) return; // already routed into an existing lane
      let target;
      if (pi === 0) target = node;
      else {
        target = firstFree();
        if (target >= lanes.length) lanes.push(null);
      }
      lanes[target] = p;
    });
    const bottom = lanes.slice();
    maxLanes = Math.max(maxLanes, top.length, bottom.length);
    rows.push({ node, top, bottom, sha: c.sha, parents: c.parents });
  }
  return { rows, maxLanes };
}

function rowGraphSVG(g, width) {
  const w = width * LANE_W;
  const mid = ROW_H / 2;
  const x = (k) => k * LANE_W + LANE_W / 2;
  const color = (k) => LANE_COLORS[k % LANE_COLORS.length];
  const seg = (x1, y1, x2, y2, col) =>
    `<path d="M${x1} ${y1} C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}" stroke="${col}" fill="none" stroke-width="1.6"/>`;
  let paths = '';
  const maxCols = Math.max(g.top.length, g.bottom.length);
  for (let k = 0; k < maxCols; k++) {
    const t = g.top[k];
    const b = g.bottom[k];
    // straight passthrough lane
    if (t && k !== g.node && b === t) paths += seg(x(k), 0, x(k), ROW_H, color(k));
  }
  // incoming lines: lanes at top that were waiting for this commit -> node
  g.top.forEach((s, k) => {
    if (s === g.sha) paths += seg(x(k), 0, x(g.node), mid, color(k));
  });
  // node's own continuation downward (first parent) + branch-outs
  g.bottom.forEach((s, k) => {
    if (s && g.parents.includes(s) && !(g.top[k] === s && k !== g.node)) {
      paths += seg(x(g.node), mid, x(k), ROW_H, color(k));
    }
  });
  const node = `<circle cx="${x(g.node)}" cy="${mid}" r="4" fill="${color(g.node)}" stroke="#fff" stroke-width="1"/>`;
  return `<svg width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}">${paths}${node}</svg>`;
}

async function loadHistory(showLoad) {
  if (showLoad) showLoading(true, 'Loading history…');
  try {
    await loadHistoryInner();
  } finally {
    if (showLoad) showLoading(false);
  }
}
async function loadHistoryInner() {
  state.commits = await invoke('git:log', { repo: state.repo, limit: 300 });
  const graph = computeGraph(state.commits);
  const gw = graph.maxLanes * LANE_W;
  const tb = $('commit-rows');
  tb.innerHTML = '';
  state.commits.forEach((c, i) => {
    const tr = document.createElement('tr');
    tr.className = state.selectedCommit === c.sha ? 'selected' : '';
    const isHead = c.refs.some((r) => r.startsWith('HEAD'));
    tr.innerHTML =
      `<td class="c-graph" style="width:${gw}px">${rowGraphSVG(graph.rows[i], graph.maxLanes)}</td>` +
      `<td class="c-msg${isHead ? ' head' : ''}">${reflabelHTML(c.refs)}${esc(c.subject)}</td>` +
      `<td class="c-author"><span class="who">${avatarHTML(c.author)}<span class="an">${esc(c.author)}</span></span></td>` +
      `<td class="c-sha">${esc(c.short)}</td>` +
      `<td class="c-date">${new Date(c.ts).toLocaleString()}</td>`;
    tr.onclick = () => selectCommit(c);
    tb.appendChild(tr);
  });
}
async function selectCommit(c) {
  state.selectedCommit = c.sha;
  for (const tr of $('commit-rows').children) tr.classList.remove('selected');
  loadHistoryInner();
  $('commit-meta').innerHTML =
    `<b>${esc(c.subject)}</b> &nbsp; <span class="c-sha">${esc(c.short)}</span> · ${esc(c.author)} · ${new Date(c.ts).toLocaleString()}`;
  const files = await invoke('git:commitFiles', { repo: state.repo, sha: c.sha });
  const ul = $('commit-files');
  ul.innerHTML = '';
  $('commit-diff').innerHTML = '';
  for (const f of files) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="code ${codeClass(f.code)}">${f.code}</span><span class="fp">${esc(f.path)}</span>`;
    li.onclick = async () => {
      for (const x of ul.children) x.classList.remove('selected');
      li.classList.add('selected');
      const d = await invoke('git:commitFileDiff', { repo: state.repo, sha: c.sha, file: f.path });
      renderDiff($('commit-diff'), d.text);
    };
    ul.appendChild(li);
  }
  if (ul.firstChild) ul.firstChild.click();
}

// ---- Coordination --------------------------------------------------------
async function renderCoord() {
  const c = (state.overview && state.overview.coordination) || (await invoke('lock:summary', { repo: state.repo }));
  if (!c || !c.initialized) {
    $('coord-meta').textContent = 'Not initialised yet - starts automatically on first Sync.';
  } else {
    $('coord-meta').innerHTML = `Owner <b>${esc(c.owner)}</b> · integration <b>${esc(c.integrationBranch)}</b>`;
    $('policy-select').value = c.policy;
  }
  fillLockCol('locks-mine', (c.mine || []).map((l) => ({ path: l.path, who: l.branch, release: true })));
  fillLockCol('locks-others', (c.others || []).map((l) => ({
    path: l.path + (l.mode === 'lite' && l.regions ? `  ·L ${fmtRegions(l.regions)}` : ''),
    who: `${l.owner}${l.away ? ' ⚠ away' : ''}${l.stale ? ' (stale)' : ''}`,
    force: true,
    forcePath: l.path,
  })));
  fillLockCol('locks-deferred', (c.deferred || []).map((d) => ({ path: d.path, who: d.status })));
  renderRoster(c.others || []);
  if (document.activeElement !== $('ignore-text')) $('ignore-text').value = (c.lockIgnore || []).join('\n');
  const text = await invoke('lock:rulesGet', { repo: state.repo });
  if (document.activeElement !== $('rules-text')) $('rules-text').value = text || '';
  refreshClaudeStatus();
}

async function refreshClaudeStatus() {
  try {
    const st = await invoke('claude:status');
    const el = $('claude-status');
    if (el) {
      el.textContent = st.installed ? '· enabled' : '· not enabled';
      el.className = 'muted ' + (st.installed ? 'on' : 'off');
      $('btn-claude-toggle').textContent = st.installed ? 'Disable' : 'Enable';
      $('btn-claude-toggle').dataset.installed = st.installed ? '1' : '';
    }
    return st.installed;
  } catch { return true; /* don't lock the user out on error */ }
}
async function toggleClaude() {
  const installed = $('btn-claude-toggle').dataset.installed === '1';
  await withBusy(async () => {
    await invoke(installed ? 'claude:uninstall' : 'claude:install');
    toast(installed ? 'Claude Code integration disabled' : 'Claude Code integration enabled', 'ok');
    await refreshClaudeStatus();
    await enforceGate(); // disabling re-locks the app
  });
}

/** The app is useless without the Claude Code coordination, so gate access on it. */
async function enforceGate() {
  const installed = await refreshClaudeStatus();
  $('setup-gate').classList.toggle('hidden', !!installed);
  return installed;
}
async function saveIgnore() {
  const patterns = $('ignore-text').value.split('\n').map((s) => s.trim()).filter(Boolean);
  await invoke('lock:setConfig', { repo: state.repo, key: 'lockIgnore', value: patterns });
  toast('Ignore list saved', 'ok');
  await refreshActive();
}
function fillLockCol(id, items) {
  const ul = $(id);
  ul.innerHTML = '';
  if (!items.length) { ul.innerHTML = '<li class="who">(none)</li>'; return; }
  for (const it of items) {
    const li = document.createElement('li');
    li.innerHTML = `<span class="lp" title="${esc(it.path)}">${esc(it.path)}</span><span class="who">${esc(it.who || '')}</span>`;
    if (it.release) {
      const btn = document.createElement('button');
      btn.textContent = 'Unlock';
      btn.onclick = () => { li.remove(); toast('Unlocked ' + it.path, 'ok'); runRelease('lock:release', [it.path]); };
      li.appendChild(btn);
    }
    if (it.force) {
      const btn = document.createElement('button');
      btn.textContent = 'Force unlock';
      btn.className = 'danger';
      const fpath = it.forcePath || it.path;
      btn.onclick = () => {
        if (!confirm(`Force-unlock "${fpath}"? This clears someone else's lock so the file isn't blocked.`)) return;
        li.remove();
        toast('Force-unlocked ' + fpath, 'ok');
        runRelease('lock:forceRelease', [fpath]);
      };
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
}

/** Fire a release in the background; optimistically drop the badge first. Syncs via origin. */
function runRelease(channel, files) {
  if (state.overview && state.overview.locks) for (const f of files) delete state.overview.locks[f];
  if (state.view === 'changes') renderChanges();
  setBusy(true);
  invoke(channel, { repo: state.repo, files })
    .catch(() => toast('Sync failed - will retry on next sync', 'err'))
    .finally(async () => {
      setBusy(false);
      await refreshActive();
      if (state.view === 'coord') renderCoord();
    });
}
/** Fire a claim in the background; optimistically show the lock badge first. */
function runClaim(files) {
  if (state.overview && state.overview.locks) {
    for (const f of files) state.overview.locks[f] = { state: 'self', owner: 'you', branch: '' };
  }
  if (state.view === 'changes') renderChanges();
  setBusy(true);
  invoke('lock:claim', { repo: state.repo, files, note: 'via desktop' })
    .catch(() => toast('Lock failed - will retry on next sync', 'err'))
    .finally(async () => {
      setBusy(false);
      await refreshActive();
      if (state.view === 'coord') renderCoord();
    });
}

/** Admin roster: group others' locks by owner, with a bulk "Release all" per owner. */
function renderRoster(others) {
  const ul = $('roster');
  ul.innerHTML = '';
  const byOwner = new Map();
  for (const l of others) {
    if (!byOwner.has(l.owner)) byOwner.set(l.owner, { count: 0, stale: false });
    const o = byOwner.get(l.owner);
    o.count++;
    if (l.stale) o.stale = true;
  }
  if (!byOwner.size) { ul.innerHTML = '<li class="who">(no one else holds locks)</li>'; return; }
  for (const [owner, o] of byOwner) {
    const li = document.createElement('li');
    li.innerHTML =
      `<span class="lp"><span class="owner-name">${esc(owner)}</span>${o.stale ? ' <span class="who">(stale)</span>' : ''}</span>` +
      `<span class="who">${o.count} lock${o.count > 1 ? 's' : ''}</span>`;
    const btn = document.createElement('button');
    btn.textContent = 'Release all';
    btn.className = 'danger';
    btn.onclick = () => {
      if (!confirm(`Release ALL ${o.count} lock(s) held by "${owner}"? Use when they have left the project or lost access.`)) return;
      li.remove();
      toast(`Releasing all locks of ${owner}…`, 'ok');
      setBusy(true);
      invoke('lock:forceReleaseOwner', { repo: state.repo, owner })
        .then((r) => toast(`Released ${r && r.released ? r.released.length : 0} lock(s) of ${owner}`, 'ok'))
        .catch(() => toast('Sync failed - will retry on next sync', 'err'))
        .finally(async () => { setBusy(false); await refreshActive(); if (state.view === 'coord') renderCoord(); });
    };
    li.appendChild(btn);
    ul.appendChild(li);
  }
}
async function saveRules() {
  await invoke('lock:rulesSet', { repo: state.repo, text: $('rules-text').value });
  toast('Rules saved & queued for sync', 'ok');
}
async function setPolicy() {
  await invoke('lock:setConfig', { repo: state.repo, key: 'policy', value: $('policy-select').value });
  toast('Policy updated', 'ok');
}

// ---- Toolbar -------------------------------------------------------------
async function openPushDialog() {
  if (!state.repo) return;
  const bi = state.overview ? state.overview.branch : await invoke('git:branchInfo', { repo: state.repo });
  $('push-branch').value = bi.branch;
  const rems = await invoke('git:remotes', { repo: state.repo });
  const list = rems.length ? rems : ['origin'];
  const def = bi.upstream ? bi.upstream.split('/')[0] : list[0];
  const sel = $('push-remote');
  sel.innerHTML = '';
  for (const r of list) {
    const o = document.createElement('option');
    o.value = r;
    o.textContent = r + (r === def ? '  (default)' : '');
    if (r === def) o.selected = true;
    sel.appendChild(o);
  }
  $('push-tags').checked = false;
  $('push-force').checked = false;
  $('push-modal').classList.remove('hidden');
}
function closePush() { $('push-modal').classList.add('hidden'); }
async function doPush() {
  const remote = $('push-remote').value;
  const branch = $('push-branch').value;
  const force = $('push-force').checked;
  const tags = $('push-tags').checked;
  const setUpstream = !(state.overview && state.overview.branch && state.overview.branch.upstream);
  closePush();
  await withBusy(async () => {
    if (await gitMut('git:push', { repo: state.repo, remote, branch, force, tags, setUpstream }, 'Pushed')) {
      await refreshActive();
    }
  });
}

async function toolbar(act) {
  if (act === 'push') return openPushDialog();
  await withBusy(async () => {
    if (act === 'fetch') await gitMut('git:fetch', { repo: state.repo }, 'Fetched');
    else if (act === 'pull') await gitMut('git:pull', { repo: state.repo }, 'Pulled');
    else if (act === 'sync') {
      const r = await invoke('lock:sync', { repo: state.repo });
      toast(`Locks synced${r.freed && r.freed.length ? ' · freed ' + r.freed.length : ''}`, 'ok');
    }
    await refreshActive();
    if (state.view === 'history') loadHistoryInner();
  });
}

// ---- Wiring --------------------------------------------------------------
function wire() {
  $('btn-add').onclick = async () => {
    const res = await window.api.pickFolder();
    if (res && res.ok && res.data) {
      const add = await invoke('repos:add', { path: res.data });
      if (add.ok === false) toast(add.error, 'err');
      await loadRepos();
    }
  };
  for (const it of document.querySelectorAll('.nav-item')) it.onclick = () => setView(it.dataset.view);
  for (const btn of document.querySelectorAll('#toolbar button')) btn.onclick = () => toolbar(btn.dataset.act);
  for (const btn of document.querySelectorAll('#view-coord [data-act="sync"]')) btn.onclick = () => toolbar('sync');
  $('btn-commit').onclick = doCommit;
  $('btn-new-branch').onclick = newBranch;
  $('btn-rules-save').onclick = saveRules;
  $('btn-ignore-save').onclick = saveIgnore;
  $('btn-claude-toggle').onclick = toggleClaude;
  // Settings modal
  document.querySelector('.repo-title .gear').onclick = openSettings;
  $('btn-settings').onclick = openSettings;
  $('set-close').onclick = closeSettings;
  $('set-cancel').onclick = closeSettings;
  $('set-save').onclick = saveSettings;
  $('settings-modal').onclick = (e) => { if (e.target === $('settings-modal')) closeSettings(); };
  $('push-close').onclick = closePush;
  $('push-cancel').onclick = closePush;
  $('push-go').onclick = doPush;
  $('push-modal').onclick = (e) => { if (e.target === $('push-modal')) closePush(); };
  for (const b of document.querySelectorAll('#theme-seg button')) {
    b.onclick = () => {
      for (const x of document.querySelectorAll('#theme-seg button')) x.classList.remove('active');
      b.classList.add('active');
      applyTheme(b.dataset.theme); // live preview
    };
  }
  $('setup-enable').onclick = async () => {
    const btn = $('setup-enable');
    btn.disabled = true;
    btn.textContent = 'Enabling…';
    try {
      await invoke('claude:install');
      await enforceGate();
      toast('Claude Code coordination enabled', 'ok');
    } catch (e) {
      toast('Could not enable: ' + (e.message || e), 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Enable Claude Code coordination';
    }
  };
  $('policy-select').onchange = setPolicy;
  document.querySelector('[data-act="stage-all"]').onclick = async () => {
    const files = [...state.overview.status.unstaged.map((f) => f.path), ...state.overview.status.untracked];
    if (files.length) { await gitMut('git:stage', { repo: state.repo, files }); await refreshActive(); }
  };
  document.querySelector('[data-act="unstage-all"]').onclick = async () => {
    const files = state.overview.status.staged.map((f) => f.path);
    if (files.length) { await gitMut('git:unstage', { repo: state.repo, files }); await refreshActive(); }
  };
  window.api.on('repo:changed', ({ repo }) => {
    if (repo === state.repo) refreshActive();
  });
}

loadAppSettings(); // apply theme ASAP
wire();
enforceGate(); // locked until Claude Code coordination is enabled
loadRepos();
