(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.gitAuthPrompt = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';
  function create({ document, request, context, t, verified, focus = element => element.focus({ preventScroll: true }) }) {
    const el = id => document.getElementById(id);
    const modal = el('auth-modal'), go = el('auth-go'), cancel = el('auth-cancel'), status = el('auth-status');
    const seen = new Set();
    let repo = null, busy = false, generation = 0, previousFocus = null;
    const valid = target => target && context().repo === target && !context().offline;
    function close() {
      const old = repo; generation++; repo = null; busy = false;
      modal.classList.add('hidden'); go.disabled = false;
      if (old) Promise.resolve(request('git:cancelAuthentication', { repo: old })).catch(() => {});
      if (previousFocus?.isConnected) focus(previousFocus);
      previousFocus = null;
    }
    function display(target) {
      if (!valid(target) || (repo === target && !modal.classList.contains('hidden'))) return false;
      if (repo) close();
      repo = target; generation++; previousFocus = document.activeElement;
      el('auth-title').textContent = t('auth.title');
      el('auth-required').textContent = t('auth.required');
      el('auth-description').textContent = t('auth.description');
      el('auth-repo').textContent = context().name || '';
      status.textContent = ''; go.textContent = t('auth.signIn'); cancel.textContent = t('auth.later');
      el('auth-close').setAttribute('aria-label', t('common.close'));
      modal.classList.remove('hidden'); focus(cancel);
      return true;
    }
    async function open(target) {
      if (!valid(target)) return false;
      const token = generation;
      try {
        const result = await request('git:authenticationTarget', { repo: target });
        if (token !== generation || !valid(target) || result?.supported !== true) return false;
        return display(target);
      } catch { return false; }
    }
    async function start() {
      if (busy || !valid(repo)) return;
      const target = repo, token = generation;
      busy = true; go.disabled = true; status.textContent = t('auth.waiting'); cancel.textContent = t('common.cancel');
      try {
        const result = await request('git:authenticate', { repo: target });
        if (token !== generation || !valid(target)) return;
        if (result?.ok === true && result.synchronized === true) {
          seen.delete(target); repo = null; close(); verified(target); return;
        }
        const key = ({ AUTH_TIMEOUT: 'auth.timeout', AUTH_UNSUPPORTED: 'auth.unsupported', AUTH_OFFLINE: 'offline.detail',
          AUTH_CANCELLED: 'auth.cancelled', AUTH_CHANGED: 'auth.changed', AUTH_BUSY: 'auth.busy',
          AUTH_SYNC_UNVERIFIED: 'auth.unverified', AUTH_HELPER_UNAVAILABLE: 'auth.helperMissing' })[result?.errorCode] || 'auth.failed';
        status.textContent = t(key);
      } catch { if (token === generation && valid(target)) status.textContent = t('auth.failed'); }
      finally { if (token === generation && valid(target)) { busy = false; go.disabled = false; cancel.textContent = t('auth.later'); } }
    }
    go.onclick = start; cancel.onclick = close; el('auth-close').onclick = close;
    const keydown = event => {
      if (!repo || modal.classList.contains('hidden')) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'Tab') {
        const buttons = [el('auth-close'), cancel, go].filter(x => !x.disabled);
        const index = buttons.indexOf(document.activeElement);
        if (event.shiftKey && index <= 0) { event.preventDefault(); buttons.at(-1).focus(); }
        else if (!event.shiftKey && (index < 0 || index === buttons.length - 1)) { event.preventDefault(); buttons[0].focus(); }
      }
    };
    document.addEventListener('keydown', keydown, true);
    return {
      open, close,
      async notice(data) {
        if (data?.authRequired !== true || !valid(data.repo) || seen.has(data.repo)) return false;
        seen.add(data.repo); while (seen.size > 48) seen.delete(seen.values().next().value);
        return open(data.repo);
      },
      reconcile() { if (repo && !valid(repo)) close(); },
      dispose() { close(); document.removeEventListener('keydown', keydown, true); },
    };
  }
  return { create };
});
