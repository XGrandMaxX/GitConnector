'use strict';

window.createProfileEditor = ({ invoke, t, toast, confirm, scope, account, verify, saved, changed = () => {} }) => {
  const $ = id => document.getElementById(id), P = window.ProfileStyle;
  const esc = value => String(value || '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
  let draft = P.defaults(), initial = '', repo = '', authority = false, generation = 0, touched = false, teamAt = 0;
  let sharingSupported = true, publishing = false, saving = false, verifiedAccount = null, draftRevision = 0;
  const edited = () => { touched = true; draftRevision++; };
  const authors = new Map(), asked = new Map(), inflight = new Set();
  let teamProfiles = [];
  const observed = new Set();
  let motionPending = false, disposed = false;
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) entry.target.classList.toggle('profile-in-view', entry.isIntersecting);
  });
  function motion() {
    if (disposed || motionPending) return;
    motionPending = true;
    queueMicrotask(() => {
      motionPending = false; if (disposed) return;
      for (const node of observed) if (!node.isConnected || !node.classList.contains('profile-pulse')) { observer.unobserve(node); observed.delete(node); }
      for (const node of document.querySelectorAll('.profile-pulse')) if (!observed.has(node)) { observed.add(node); observer.observe(node); }
    });
  }
  document.addEventListener('visibilitychange', () => document.documentElement.classList.toggle('profile-motion-paused', document.hidden));
  document.documentElement.classList.toggle('profile-motion-paused', document.hidden);
  window.addEventListener('pagehide', () => { disposed = true; observer.disconnect(); observed.clear(); }, { once: true });
  const current = () => {
    const s = scope();
    if (repo !== s.repo) { repo = s.repo; generation++; authors.clear(); asked.clear(); teamProfiles = []; authority = false; teamAt = 0; verifiedAccount = null; }
    return s;
  };
  const bg = () => getComputedStyle(document.documentElement).getPropertyValue('--panel').trim() || '#1e222a';
  function avatarHTML(name, style, email = '') {
    const words = name.trim().split(/\s+/), initials = words.length > 1 ? words.slice(0, 2).map(x => [...x][0]).join('') : [...name.trim()].slice(0, 2).join('');
    const s = P.sanitize(style, true), face = s.image ? `<img src="${esc(s.image)}" alt="" />` : esc(initials.toUpperCase() || 'GC');
    return `<span class="avatar profile-avatar frame-${s.frame}" data-av="${esc(email)}" style="--profile-a:${s.background};--profile-b:${s.backgroundEnd};--profile-f:${s.frameColor};--profile-g:${s.frameEnd};--profile-angle:${s.angle}deg;--profile-width:${s.width}px;--profile-radius:${s.radius}%"><span class="profile-avatar-face">${face}</span></span>`;
  }
  function nameHTML(author, email, fallback) {
    current(); const key = String(email || '').trim().toLowerCase(), p = authors.get(key);
    return `<span class="an profile-author${p ? ' profile-custom-name' : ''}${p?.style.pulse ? ' profile-pulse' : ''}" data-profile-email="${esc(key)}" data-original-author="${esc(author)}" title="${esc(author)}"${p ? ` style="color:${P.contrast(p.style.color, bg())}"` : ''}>${p ? esc(p.name) : fallback}</span>`;
  }
  function paint() {
    for (const el of document.querySelectorAll('[data-profile-email]')) {
      const p = authors.get(el.dataset.profileEmail);
      if (!p) {
        if (el.classList.contains('profile-custom-name')) el.textContent = el.dataset.originalAuthor || '';
        el.style.color = ''; el.classList.remove('profile-pulse', 'profile-custom-name'); continue;
      }
      el.textContent = p.name; el.style.color = P.contrast(p.style.color, bg());
      el.classList.add('profile-custom-name');
      el.classList.toggle('profile-pulse', p.style.pulse);
      el.title = (el.dataset.originalAuthor || '') + ' · @' + p.user.username + '\n' + t('profile.cosmeticOnly');
    }
    for (const el of document.querySelectorAll('.avatar[data-av]')) {
      const p = authors.get(el.dataset.av); if (p) el.outerHTML = avatarHTML(p.name, p.style, el.dataset.av);
    }
    motion();
  }
  async function load(input) {
    motion();
    const s = current(); if (!s.repo || s.offline) return;
    const now = Date.now(), keys = [...new Set(input.map(x => String(x || '').trim().toLowerCase()))]
      .filter(x => x && x.length <= 254 && now - (asked.get(x) || 0) > 60000).slice(0, 100);
    if (!keys.length) return;
    const id = generation, key = s.repo;
    keys.forEach(x => asked.set(x, now));
    while (asked.size > 2000) asked.delete(asked.keys().next().value);
    if (inflight.size >= 2) { keys.forEach(x => asked.delete(x)); return; }
    const job = {}; inflight.add(job);
    try {
      const result = await invoke('profile:resolve', { repo: key, emails: keys });
      if (id !== generation || current().repo !== key || current().offline) return;
      for (const email of keys) {
        const p = result?.profiles?.[result.authors?.[email]];
        if (p && typeof p.name === 'string' && p.name.length <= 80 && p.user?.id) {
          authors.set(email, { ...p, style: P.sanitize(p.style, p.isOwner === true) });
        } else authors.delete(email);
      }
      while (authors.size > 1000) authors.delete(authors.keys().next().value);
      paint();
    } catch { /* no account/network: retain Git's original authors, no toast storm */ }
    finally { inflight.delete(job); }
  }
  function read() {
    for (const field of ['color', 'background', 'backgroundEnd', 'frameColor', 'frameEnd', 'frame']) draft[field] = $('profile-' + field).value;
    for (const field of ['angle', 'width', 'radius']) draft[field] = Number($('profile-' + field).value);
    draft.pulse = authority && $('profile-pulse').checked;
    if (!authority && P.red(draft.color)) { draft.color = P.defaults().color; $('profile-color').value = draft.color; $('profile-status').textContent = t('profile.ownerOnly'); }
    preview();
  }
  function preview() {
    const name = $('set-username').value.trim() || 'GC';
    $('profile-preview').innerHTML = avatarHTML(name, draft) + `<span class="profile-preview-name${draft.pulse ? ' profile-pulse' : ''}" style="color:${P.contrast(draft.color, bg())}">${esc(name)}${authority ? ' (' + esc(t('profile.owner')) + ')' : ''}</span>`;
    $('set-profile-avatar').innerHTML = avatarHTML(name, draft);
    motion();
  }
  function fill() {
    for (const field of ['color', 'background', 'backgroundEnd', 'frameColor', 'frameEnd', 'frame', 'angle', 'width', 'radius']) $('profile-' + field).value = draft[field];
    $('profile-pulse').checked = authority && draft.pulse; $('profile-pulse').disabled = !authority;
    $('profile-owner-hint').textContent = t(authority ? 'profile.ownerUnlocked' : verifiedAccount?.connected ? 'profile.notOwner' : 'profile.confirmOwner');
    $('profile-publish').disabled = publishing || saving || !sharingSupported || !scope().repo || scope().offline;
    accountStatus();
    preview();
  }
  function accountStatus() {
    const connected = verifiedAccount?.connected === true && verifiedAccount.repo === scope().repo && !!scope().repo && !scope().offline;
    const key = connected ? 'profile.reauthenticate' : 'profile.verify';
    $('profile-verify').dataset.i18n = key;
    $('profile-verify').textContent = t(key);
    $('profile-account-badge').classList.toggle('hidden', !connected);
    $('profile-status').classList.toggle('verified', connected);
  }
  async function open(style, useSaved = true) {
    const s = current(), id = ++generation;
    const keepDirty = !useSaved && touched, previousInitial = initial;
    sharingSupported = true;
    verifiedAccount = !s.offline && account()?.repo === s.repo && account()?.connected === true ? account() : null;
    $('profile-save-status').textContent = ''; $('profile-save-status').classList.remove('saved');
    $('profile-sharing-status').textContent = t('profile.sharingHint');
    initial = JSON.stringify(style || P.defaults()); draft = P.sanitize(style, true); authority = verifiedAccount?.isOwner === true; touched = false;
    $('profile-status').textContent = s.offline ? t('offline.label') : verifiedAccount
      ? '@' + verifiedAccount.user.username + ' · ' + t('profile.verified') : t('profile.checking'); fill();
    if (!s.repo || s.offline) { draft = P.sanitize(style); fill(); return; }
    try {
      const result = await invoke('profile:state', { repo: s.repo });
      if (id !== generation || current().repo !== s.repo || current().offline) return;
      authority = result.isOwner === true; teamProfiles = result.profiles || [];
      verifiedAccount = result.connected === true ? { ...result, repo: s.repo } : null;
      draft = P.sanitize(touched ? draft : useSaved ? result.style || style : style, authority);
      if (useSaved && !touched) saved(draft);
      $('profile-status').textContent = result.connected ? (result.provider === 'github' ? 'GitHub' : 'GitLab') + ' · @' + result.user.username + ' · ' + t('profile.role.' + result.role) : t('profile.needsAccount');
      sharingSupported = result.sharingSupported !== false;
      $('profile-sharing-status').textContent = result.sharingSupported === false ? t('profile.githubSharing') : t('profile.sharingHint');
      fill();
    } catch { if (id === generation) { verifiedAccount = null; $('profile-status').textContent = t('profile.needsAccount'); draft = P.sanitize(style); fill(); } }
    if (id === generation && keepDirty) { touched = true; initial = previousInitial; }
  }
  async function save(publish = false) {
    const s = current();
    if (!publish && !touched) return;
    read();
    if (!publish && JSON.stringify(draft) === initial) return;
    if (!s.repo) throw new Error(t('profile.openRepo'));
    if (publish && (!account()?.connected || account()?.repo !== s.repo)) {
      await verify();
      if (!account()?.connected || current().repo !== s.repo) return;
    }
    if (publish && $('set-username').value.trim() !== (s.username || '').trim()) {
      toast(t('profile.saveNameFirst'), 'warn'); return;
    }
    if (publish && !await confirm(t('profile.publishAsk'))) return;
    if (current().repo !== s.repo || publish && current().offline) return;
    const revision = draftRevision, id = generation;
    const status = $('profile-save-status'); status.classList.remove('saved');
    status.textContent = t(publish ? 'profile.publishing' : 'profile.saving');
    let result; saving = true; $('profile-publish').disabled = true;
    try { result = await invoke('profile:save', { repo: s.repo, style: draft, publish }); }
    catch (e) { if (current().repo === s.repo && generation === id) status.textContent = t('profile.saveFailed'); throw e; }
    finally { saving = false; $('profile-publish').disabled = publishing || !sharingSupported || !current().repo || current().offline; }
    if (current().repo !== s.repo || generation !== id) return;
    initial = JSON.stringify(result.style);
    if (revision === draftRevision) { draft = result.style; touched = false; }
    saved(result.style);
    status.textContent = t(result.published ? 'profile.published' : 'profile.saved') + (touched ? ' ' + t('profile.unsavedChanges') : ''); status.classList.add('saved');
    authors.clear(); asked.clear(); fill();
    load([...document.querySelectorAll('[data-profile-email]')].map(x => x.dataset.profileEmail));
    if (publish) toast(t(result.published ? 'profile.published' : 'profile.saved'), 'ok');
  }
  function decorate(li, owner, self, shared = null) {
    const name = li.querySelector('.lock-name'); if (!name) return;
    // Without a verified GitLab profile: the look their own machine published in the
    // registry, or the default avatar - every teammate has a face, signed in or not.
    const label = (name.firstChild && name.firstChild.nodeType === 3 ? name.firstChild.textContent : name.textContent).split(' · ')[0].trim();
    const p = self ? teamProfiles.find(x => x.user.id === account()?.user?.id) || { style: P.sanitize(scope().style, account()?.isOwner === true), name: scope().username || '' }
      : actorProfile(owner) || { style: P.sanitize(shared || {}, false), name: label, registry: true };
    if (!p.registry || shared?.color) name.style.color = P.contrast(p.style.color, bg());
    name.classList.toggle('profile-pulse', p.style.pulse);
    name.parentElement.insertAdjacentHTML('afterbegin', avatarHTML(p.name || owner, p.style));
    if (!self && p.isOwner && !name.querySelector('.profile-owner-label')) {
      const badge = document.createElement('span'); badge.className = 'profile-owner-label'; badge.textContent = ' (' + t('profile.owner') + ')'; name.appendChild(badge);
    }
    if (!p.isOwner && ['maintainer', 'developer', 'reporter', 'planner', 'guest'].includes(p.role)) {
      const badge = document.createElement('span'); badge.className = 'profile-owner-label profile-role-label';
      badge.textContent = ' (' + t('profile.role.' + p.role) + ')'; name.appendChild(badge);
    }
    motion();
  }
  function accountId(owner, self) {
    current();
    if (self) return account()?.user?.id || null;
    return actorProfile(owner)?.user?.id || null;
  }
  function actorProfile(owner) {
    const actor = P.actor(owner), data = account();
    if (!actor || data?.ambiguousIdentities?.includes(actor)) return null;
    const linked = data?.identities?.[actor];
    const candidates = teamProfiles.filter(profile => linked ? profile.user?.id === linked.id : profile.installationId === actor);
    return new Set(candidates.map(profile => profile.user?.id)).size === 1 ? candidates[0] : null;
  }
  async function refreshTeam() {
    const s = current(), now = Date.now();
    if (!s.repo || s.offline || now - teamAt < 60000) return;
    teamAt = now; const expected = s.repo, id = generation;
    try {
      const result = await invoke('profile:state', { repo: expected });
      if (id !== generation || current().repo !== expected || current().offline) return;
      authority = result.isOwner === true;
      verifiedAccount = result.connected === true ? { ...result, repo: expected } : null;
      $('profile-status').textContent = result.connected ? '@' + result.user.username + ' · ' + t('profile.role.' + result.role) : t('profile.needsAccount');
      sharingSupported = result.sharingSupported !== false;
      $('profile-sharing-status').textContent = sharingSupported ? t('profile.sharingHint') : t('profile.githubSharing');
      fill();
      teamProfiles = result.profiles || []; if (result.style) saved(result.style); changed();
    } catch { /* account status is explained by the shared account controls */ }
  }
  function bind() {
    for (const field of ['color', 'background', 'backgroundEnd', 'frameColor', 'frameEnd', 'frame', 'angle', 'width', 'radius', 'pulse']) $('profile-' + field).addEventListener('input', () => { edited(); read(); });
    $('set-username').addEventListener('input', preview);
    $('profile-reset').onclick = async () => {
      const id = generation, s = current();
      if (!await confirm(t('profile.resetAsk'), { danger: true })) return;
      if (id !== generation || current().repo !== s.repo) return;
      edited(); draft = P.defaults(); fill();
    };
    $('profile-remove-image').onclick = () => { edited(); draft.image = ''; fill(); };
    $('profile-image').onchange = async e => {
      const s = current(), id = generation, file = e.target.files[0]; e.target.value = '';
      if (!file) return;
      if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 2097152) { toast(t('profile.imageHint'), 'warn'); return; }
      try {
        const uri = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(file); });
        const image = await invoke('profile:image', { repo: s.repo, image: uri });
        if (id !== generation || current().repo !== s.repo) return;
        edited(); draft.image = image; fill();
      } catch { toast(t('profile.imageHint'), 'warn'); }
    };
    $('profile-publish').onclick = async () => {
      if (publishing) return; publishing = true;
      const settingsSaveDisabled = $('set-save').disabled; $('set-save').disabled = true;
      const button = $('profile-publish'); button.disabled = true; button.textContent = t('profile.publishing');
      try { await save(true); }
      catch (e) { toast(/^GITLAB_/.test(e.message) ? t('profile.apiAccess') : t('profile.saveFailed'), 'warn'); }
      finally { publishing = false; $('set-save').disabled = settingsSaveDisabled; button.textContent = t('profile.publish'); button.disabled = !sharingSupported || !current().repo || current().offline; }
    };
    $('profile-verify').onclick = async () => {
      const button = $('profile-verify'); button.disabled = true;
      try {
        if (await verify()) {
          await open(draft, false);
          if (verifiedAccount?.connected && !current().offline) toast(t('profile.verifiedToast', {
            provider: verifiedAccount.provider === 'github' ? 'GitHub' : 'GitLab', user: verifiedAccount.user.username,
          }), 'ok');
        }
      }
      catch { toast(t('profile.apiAccess'), 'warn'); }
      finally { button.disabled = !current().repo || current().offline; }
    };
  }
  function modeChanged() {
    generation++; authors.clear(); asked.clear(); teamProfiles = []; authority = false; teamAt = 0; verifiedAccount = null;
    $('profile-status').textContent = t(scope().offline ? 'offline.label' : 'profile.needsAccount');
    fill();
    paint();
    for (const el of document.querySelectorAll('.profile-avatar[data-av]')) {
      const original = document.querySelector(`[data-profile-email="${CSS.escape(el.dataset.av)}"]`)?.dataset.originalAuthor || '?';
      el.outerHTML = `<span class="avatar" data-av="${esc(el.dataset.av)}">${esc([...original][0])}</span>`;
    }
  }
  return { bind, open, save, load, nameHTML, decorate, accountId, modeChanged, preview, refreshTeam, repaint: paint,
    avatar: (author, email) => { current(); const p = authors.get(String(email || '').trim().toLowerCase()); return p ? avatarHTML(p.name, p.style, String(email).trim().toLowerCase()) : ''; } };
};
