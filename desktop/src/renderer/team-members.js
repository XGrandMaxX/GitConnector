'use strict';

// Host accounts come from GitLab, never from a peer's nickname or email.
window.createTeamMembers = ({ invoke, t, confirm, toast, changed, accountChanged = () => {} }) => {
  let current = null, loading = null, updated = 0, version = 0, selected = null;
  let identityKey = '', identityAttempts = 0, identityAt = 0, observed = [];
  const prompted = new Set();
  const authentication = window.createAccountDialog({ invoke, t, scope: () => getCurrentScope() });
  async function verify(scope, automatic = false) {
    if (!scope.repo || scope.offline) return;
    if (getCurrentScope().repo !== scope.repo || getCurrentScope().offline) return;
    if (automatic && prompted.has(scope.repo)) return;
    prompted.add(scope.repo);
    if (automatic) return;
    try {
      if (!await authentication.open()) return false;
      if (getCurrentScope().repo !== scope.repo || getCurrentScope().offline) return false;
      accountChanged();
      await refresh(scope.repo, false, true);
      return current?.connected === true;
    } catch (e) {
      if (getCurrentScope().repo !== scope.repo || getCurrentScope().offline) return;
      toast(error(e), 'warn'); return false;
    }
  }
  let getCurrentScope = () => ({});
  const $ = id => document.getElementById(id);
  function error(e) {
    if (/^ACCOUNT_/.test(e?.message || '')) {
      const key = 'account.error.' + e.message.slice(8); return t(key) === key ? t('account.error.NETWORK') : t(key);
    }
    const code = /^GITLAB_([A-Z_]+)$/.exec(e?.message || '')?.[1] || 'NETWORK';
    const key = 'team.error.' + code, translated = t(key);
    return translated === key ? t('team.error.NETWORK') : translated;
  }
  const close = () => { $('team-token').value = ''; $('team-modal').classList.add('hidden'); selected = null; };
  function show(mode) {
    $('team-token').value = '';
    $('team-auth').classList.toggle('hidden', mode !== 'connect');
    $('team-target').classList.toggle('hidden', mode === 'connect');
    $('team-error').textContent = ''; $('team-modal').classList.remove('hidden');
  }
  async function action(work) {
    const buttons = [...$('team-modal').querySelectorAll('button')];
    buttons.forEach(b => { b.disabled = true; });
    try { await work(); }
    catch (e) { $('team-error').textContent = error(e); toast(error(e), 'warn'); }
    finally { buttons.forEach(b => { b.disabled = false; }); }
  }
  async function refresh(repo, offline, force = false) {
    authentication.reconcile();
    if (!repo || offline) { version++; current = null; updated = 0; identityKey = ''; close(); $('team-status').textContent = t('offline.label'); return; }
    const changedRepo = current?.repo !== repo;
    if (changedRepo) { version++; current = { repo }; updated = 0; identityKey = ''; }
    if (loading) {
      if (!force && !changedRepo) return;
      await loading;
      if (getCurrentScope().repo === repo && !getCurrentScope().offline) return refresh(repo, offline, force);
      return;
    }
    if (!force && Date.now() - updated < 60000) return;
    let settle; loading = new Promise(resolve => { settle = resolve; }); const generation = version;
    try {
      const data = await invoke('account:state', { repo, owners: observed });
      if (generation !== version) return;
      current = { ...data, repo };
      $('team-status').textContent = data.connected
        ? t(data.canManage ? 'team.ownerConnected' : 'team.connected', { user: data.user.username }) : t('team.notConnected');
      if (data.connected && data.rosterUnavailable) $('team-status').textContent += ' · ' + t('team.rosterUnavailable');
      if (data.connected && data.identityUnavailable) $('team-status').textContent += ' · ' + t('team.identityUnavailable');
      if (data.connected) $('team-status').textContent += ' · ' + t('profile.role.' + (data.isOwner ? 'owner' : ({40:'maintainer',30:'developer',20:'reporter',15:'planner',10:'guest'}[data.accessLevel] || 'member')));
      $('team-connect').textContent = t(data.connected ? 'team.disconnect' : 'team.connect');
      $('team-retry').classList.toggle('hidden', !data.cleanupPending);
    } catch (e) {
      if (generation !== version) return;
      // Preserve the last verified roster as historical data on a transient
      // failure, but never preserve an actionable permission from that cache.
      current = { ...current, repo, stale: true, canManage: false };
      $('team-status').textContent = error(e) + (current.rosterCheckedAt ? ' · ' + t('team.rosterCached') : '');
      $('team-connect').textContent = t('team.connect'); $('team-retry').classList.add('hidden');
    } finally {
      loading = null; settle();
      if (generation === version) { updated = Date.now(); changed(); }
    }
  }
  function pick(owner, profile) {
    selected = { repo: current.repo, owner, profile }; $('team-profile').textContent = profile;
    const select = $('team-user'); select.replaceChildren();
    const blank = document.createElement('option'); blank.value = ''; blank.textContent = t('team.choose'); select.appendChild(blank);
    for (const m of current.members || []) {
      const option = document.createElement('option'); option.value = String(m.id); option.textContent = '@' + m.username; select.appendChild(option);
    }
    const linked = linkedAccount(owner, false); if (linked) select.value = String(linked.id);
    show('target');
  }
  async function removal(emptyOnly) {
    const scope = selected; if (!scope || current?.repo !== scope.repo) return close();
    const userId = Number($('team-user').value);
    if (!emptyOnly && !userId) throw new Error('GITLAB_TARGET');
    const prepared = await invoke('team:gitlabPrepare', { repo: scope.repo, owner: scope.owner, userId, emptyOnly });
    const vars = { user: prepared.user?.username || scope.profile, project: prepared.project.label };
    close();
    if (!await confirm(t(emptyOnly ? 'team.retireFirst' : 'team.removeFirst', vars), { danger: true })) return;
    const second = await invoke('team:gitlabConfirm', { repo: scope.repo, challenge: prepared.challenge });
    const detail = t(emptyOnly ? 'team.retireSecond' : 'team.removeSecond', vars) +
      (!emptyOnly && prepared.publicReadRemains ? '\n\n' + t('team.publicRead') : '');
    if (!await confirm(detail, { danger: true })) return;
    if (current?.repo !== scope.repo) throw new Error('GITLAB_CHANGED');
    const result = await invoke('team:gitlabRemove', { repo: scope.repo, challenge: second.challenge });
    toast(t(emptyOnly ? 'team.retired' : 'team.removed'), 'ok');
    if (result.publicReadRemains && !emptyOnly) toast(t('team.publicRead'), 'warn');
    await refresh(scope.repo, false, true);
  }
  function decorate(li, owner, profile, self, count, { manage = true, hint: unverified = true } = {}) {
    if (!current?.connected || current.repo !== getCurrentScope().repo) return;
    const linked = linkedAccount(owner, self);
    if (linked) {
      const label = document.createElement('span'); label.className = 'gitlab-login'; label.textContent = ' (' + linked.username + ')';
      const actor = window.ProfileStyle.actor(owner);
      const manual = Object.entries(current.links || {}).some(([name, user]) => user.id === linked.id &&
        (name === owner || actor && window.ProfileStyle.actor(name) === actor));
      label.title = t(self ? 'team.verifiedSelf' : manual ? 'team.ownerLinked' : 'team.accountLinked'); li.querySelector('.lock-name')?.appendChild(label);
      if (self && current.isOwner || linked.id === current.ownerId) {
        const badge = document.createElement('span'); badge.className = 'profile-owner-label';
        badge.textContent = ' (' + t('profile.owner') + ')'; li.querySelector('.lock-name')?.appendChild(badge);
      }
    }
    if (!linked && !self && unverified) {
      const hint = document.createElement('span'); hint.className = 'seen away account-unverified';
      hint.textContent = t('team.accountUnverified'); hint.title = t('team.accountUnverifiedTip');
      li.querySelector('.lp')?.appendChild(hint);
    }
    if (!manage || !current.canManage || self) return;
    const kick = document.createElement('button'); kick.className = 'danger team-kick'; kick.textContent = '×';
    kick.title = t('team.manage'); kick.setAttribute('aria-label', t('team.manage'));
    kick.onclick = () => { pick(owner, profile); $('team-retire').classList.toggle('hidden', count > 0); };
    li.appendChild(kick);
  }
  function accountId(owner, self) {
    if (!current?.connected) return null;
    return linkedAccount(owner, self)?.id || null;
  }
  function linkedAccount(owner, self) {
    if (!current?.connected || current.repo !== getCurrentScope().repo || getCurrentScope().offline) return null;
    if (self) return current.user;
    const actor = window.ProfileStyle.actor(owner);
    const manual = Object.entries(current.links || {}).filter(([name]) => name === owner || actor && window.ProfileStyle.actor(name) === actor).map(([, user]) => user);
    const ids = new Set(manual.map(user => user.id));
    if (ids.size > 1) return null;
    if (ids.size === 1) return manual[0];
    // Snippet (installation id) and push log (owner key) must agree when both speak.
    const bySnippet = actor && current.identities?.[actor] || null, byPush = current.owners?.[owner] || null;
    if (bySnippet && byPush && bySnippet.id !== byPush.id) return null;
    return bySnippet || byPush;
  }
  function renderUnconfirmed(ul, represented) {
    if (!current?.connected) return;
    for (const member of current.projectMembers || []) {
      if (represented.has(member.id)) continue;
      const li = document.createElement('li'); li.className = 'roster-unconfirmed';
      const text = document.createElement('span'); text.className = 'lp';
      const name = document.createElement('span'); name.className = 'lock-name'; name.textContent = '@' + member.username;
      if (member.id === current.ownerId) name.textContent += ' (' + t('profile.owner') + ')';
      const status = document.createElement('span'); status.className = 'seen away'; status.textContent = t('team.coordinationUnknown');
      text.append(name, status); li.appendChild(text);
      const hint = document.createElement('span'); hint.className = 'who';
      hint.textContent = t(current.stale ? 'team.rosterCached' : 'team.memberOnly'); li.appendChild(hint);
      ul.appendChild(li);
    }
  }
  function observeOwners(members) {
    const scope = getCurrentScope();
    observed = (members || []).filter(member => !member.self && member.owner)
      .map(member => ({ owner: member.owner, at: member.lastSeen || '' })).slice(0, 64);
    if (!current?.connected || scope.offline || scope.repo !== current.repo) return;
    const unknown = [...new Set((members || []).filter(member => !member.self && !linkedAccount(member.owner, false))
      .map(member => member.owner).filter(Boolean))].sort();
    const key = scope.repo + ':' + unknown.join(',');
    if (key !== identityKey) { identityKey = key; identityAttempts = 0; identityAt = 0; }
    if (!unknown.length || loading || identityAttempts >= 2 || Date.now() - identityAt < 5000) return;
    identityAttempts++; identityAt = Date.now();
    Promise.resolve().then(() => {
      if (getCurrentScope().repo === scope.repo && !getCurrentScope().offline) return refresh(scope.repo, false, true);
    }).catch(() => {});
  }
  function bind(getScope) {
    getCurrentScope = getScope;
    authentication.bind();
    $('team-close').onclick = close;
    $('team-modal').addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    $('team-connect').onclick = async () => {
      const scope = getScope(); if (!scope.repo || scope.offline) return;
      try {
        if (current?.connected) {
          if (!await confirm(t('team.disconnectAsk'))) return;
          prompted.add(scope.repo);
          await invoke('account:disconnect', { repo: scope.repo }); accountChanged(); await refresh(scope.repo, false, true);
        } else { await verify(scope); }
      } catch (e) { toast(error(e), 'warn'); }
    };
    $('team-refresh').onclick = () => { const s = getScope(); refresh(s.repo, s.offline, true); };
    $('team-save').onclick = () => action(async () => {
      const repo = selected?.repo, token = $('team-token').value; $('team-token').value = '';
      if (!repo || repo !== getScope().repo) throw new Error('GITLAB_CHANGED');
      await invoke('team:gitlabConnect', { repo, token }); accountChanged(); close(); await refresh(repo, false, true);
    });
    $('team-link').onclick = () => action(async () => {
      const scope = selected, userId = Number($('team-user').value), user = $('team-user').selectedOptions[0]?.textContent;
      if (!scope || !userId) throw new Error('GITLAB_TARGET');
      if (!await confirm(t('team.linkAsk', { user, profile: scope.profile }))) return;
      await invoke('team:gitlabLink', { repo: scope.repo, owner: scope.owner, userId }); close(); await refresh(scope.repo, false, true);
    });
    $('team-remove').onclick = () => action(() => removal(false));
    $('team-retire').onclick = () => action(() => removal(true));
    $('team-retry').onclick = async () => {
      const s = getScope();
      try { await invoke('team:gitlabRetry', { repo: s.repo }); await refresh(s.repo, s.offline, true); }
      catch (e) { toast(error(e), 'warn'); }
    };
  }
  return { bind, refresh, decorate, accountId, renderUnconfirmed, observeOwners, verify: () => verify(getCurrentScope()), account: () => current, reconcile: authentication.reconcile };
};
