'use strict';

// Keep no response/content cache. A completed response is handed straight to the DOM
// renderer; closing releases that DOM and all request/timer ownership immediately.
(function (scope) {
  function create({ load, cancel, paint, visible = () => true, delay = 3000,
    schedule = setTimeout, unschedule = clearTimeout }) {
    let context = null, timer = null, pending = '', epoch = 0, serial = 0;
    let mode = 'diff', allowed = '', known = '', blocked = false;
    function stop() {
      epoch++;
      if (timer !== null) unschedule(timer);
      timer = null;
      if (pending) cancel(pending, context);
      pending = '';
    }
    async function refresh() {
      if (!context || pending || !visible()) return;
      const current = epoch, selected = context;
      const requestId = `preview-${++serial}-${Date.now()}`;
      pending = requestId;
      let response;
      try { response = await load({ ...selected, requestId, mode, allowed, known }); }
      catch { response = { ok: false, reason: 'unavailable' }; }
      if (epoch !== current || context !== selected || pending !== requestId) return;
      pending = '';
      blocked = response?.reason === 'confirmation' || response?.reason === 'too-large';
      if (response?.ok && response.revision) known = response.revision;
      if (!response?.ok) known = '';
      if (!response?.unchanged) paint(response, { mode });
      response = null;
      if (context && !blocked && visible()) timer = schedule(() => { timer = null; refresh(); }, delay);
    }
    return {
      open(value) { stop(); context = { ...value }; mode = 'diff'; allowed = ''; known = ''; blocked = false; paint(null, { mode }); refresh(); },
      close() { stop(); context = null; known = ''; allowed = ''; blocked = false; paint(null, { closed: true }); },
      mode(value) { if (!context) return; stop(); mode = value === 'full' ? 'full' : 'diff'; known = ''; blocked = false; paint(null, { mode }); refresh(); },
      allow(value) { if (!context) return; stop(); allowed = value === 'large' ? 'large' : 'medium'; blocked = false; refresh(); },
      visibility() { stop(); if (context && visible() && !blocked) refresh(); },
    };
  }
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else scope.lockedPreview = { create };
})(typeof window === 'object' ? window : globalThis);
