'use strict';

window.createAccountDialog = ({ invoke, t, scope }) => {
  const $ = id => document.getElementById(id);
  let session = null, timer = null, previousFocus = null, sequence = 0, bound = false;
  const message = e => {
    const code = /^(?:ACCOUNT|GITLAB)_([A-Z_]+)$/.exec(e?.message || '')?.[1] || 'NETWORK';
    const key = 'account.error.' + code;
    return t(key) === key ? t('account.error.NETWORK') : t(key);
  };
  const current = s => session === s && scope().repo === s.repo && !scope().offline;
  function finish(value = false) {
    const s = session; session = null; sequence++; clearTimeout(timer); timer = null;
    $('account-modal').classList.add('hidden'); $('account-code').textContent = ''; $('account-client').value = '';
    if (s) { invoke('account:cancel', { repo: s.repo }).catch(() => {}); s.resolve(value); }
    if (previousFocus?.isConnected) previousFocus.focus();
  }
  function choices() {
    const s = session; if (!s) return;
    const provider = $('account-provider').value, matches = provider === s.target?.provider;
    const configured = s.target?.configured?.[provider] === true;
    $('account-setup').classList.toggle('hidden', configured || !matches);
    $('account-start').disabled = !matches || s.busy || !!s.attempt;
    $('account-provider').disabled = s.busy || !!s.attempt;
    $('account-register').disabled = s.busy;
    $('account-client').disabled = s.busy;
    if (!matches) $('account-status').textContent = t('account.providerMismatch', { provider: s.target?.provider === 'github' ? 'GitHub' : 'GitLab' });
    else if (!s.busy && !s.attempt) $('account-status').textContent = t(configured ? 'account.ready' : 'account.setupNeeded');
  }
  async function poll(s) {
    if (!current(s)) return finish();
    try {
      const result = await invoke('account:poll', { repo: s.repo, attempt: s.attempt });
      if (!current(s)) return;
      if (result.connected === true) return finish(true);
      timer = setTimeout(() => poll(s), 1000);
    } catch (e) {
      if (!current(s)) return;
      s.attempt = null; s.busy = false; choices(); $('account-status').textContent = message(e);
      $('account-code-wrap').classList.add('hidden');
    }
  }
  function bind() {
    $('account-close').onclick = () => finish();
    $('account-cancel').onclick = () => finish();
    $('account-provider').onchange = choices;
    $('account-register').onclick = async () => {
      const s = session; if (!s || s.busy) return;
      try { await invoke('account:registration', { repo: s.repo, provider: $('account-provider').value }); }
      catch (e) { if (current(s)) $('account-status').textContent = message(e); }
    };
    $('account-start').onclick = async () => {
      const s = session; if (!s || s.busy || s.attempt) return;
      s.busy = true; choices(); $('account-status').textContent = t('account.opening');
      const provider = $('account-provider').value;
      try {
        if (!s.target.configured[provider]) {
          await invoke('account:configure', { repo: s.repo, provider, clientId: $('account-client').value.trim() });
          if (!current(s)) return;
          s.target.configured[provider] = true; $('account-setup').classList.add('hidden');
        }
        const result = await invoke('account:begin', { repo: s.repo, provider });
        if (!current(s)) return;
        s.attempt = result.attempt;
        $('account-code').textContent = result.userCode; $('account-code-wrap').classList.remove('hidden');
        $('account-status').textContent = t('account.waiting'); choices();
        timer = setTimeout(() => poll(s), 1000);
      } catch (e) { if (current(s)) { s.busy = false; choices(); $('account-status').textContent = message(e); } }
    };
    if (bound) return; bound = true;
    $('account-modal').addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
      if (e.key !== 'Tab') return;
      const items = [...$('account-modal').querySelectorAll('button,select,input,a[href]')].filter(x => !x.disabled && x.getClientRects().length);
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    });
    window.addEventListener('pagehide', () => finish(), { once: true });
  }
  async function open() {
    if (session) return session.promise;
    const context = scope(); if (!context.repo || context.offline) return false;
    const s = { repo: context.repo, busy: true, id: ++sequence };
    s.promise = new Promise(resolve => { s.resolve = resolve; }); session = s;
    previousFocus = document.activeElement;
    $('account-status').textContent = t('profile.checking'); $('account-code-wrap').classList.add('hidden');
    $('account-setup').classList.add('hidden'); $('account-start').disabled = true;
    $('account-modal').classList.remove('hidden'); $('account-cancel').focus();
    try {
      const target = await invoke('account:describe', { repo: s.repo });
      if (!current(s)) { if (session === s) finish(); return false; }
      s.target = target; s.busy = false;
      $('account-provider').value = target.provider; $('account-project').textContent = target.project; choices();
    } catch (e) { if (current(s)) $('account-status').textContent = message(e); }
    return s.promise;
  }
  return { bind, open, reconcile: () => { if (session && !current(session)) finish(); } };
};
