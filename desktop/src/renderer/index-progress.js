'use strict';

// The original indeterminate activity indicator, not a completion percentage.
// Phase counts belong in the status text: Git does not report total work reliably.
(function (root) {
  function create({element, translate, duration, now = () => performance.now()}) {
    let slot = null, closed = false, backgroundBusy = false;
    function hide() {
      slot = null;
      const track = element('progress');
      if (track) {
        track.className = 'progress'; track.title = '';
        track.setAttribute('aria-hidden', 'true');
        track.removeAttribute('aria-busy'); track.removeAttribute('aria-label');
      }
    }
    function paint(op) {
      const track = element('progress');
      if (!track) return;
      const bulk = op?.bulk;
      let caption = translate('indexProgress.waiting');
      if (op) {
        caption = op.channel === 'git:stage' ? translate('indexProgress.stage', {n: op.total}) :
          op.channel === 'git:unstage' ? translate('indexProgress.unstage', {n: op.total}) : op.name;
        if (op.channel === 'git:stage' && bulk && ['prepare', 'pack', 'index'].includes(bulk.phase) &&
            Number.isSafeInteger(bulk.completed) && Number.isSafeInteger(bulk.total) &&
            bulk.completed >= 0 && bulk.completed <= bulk.total) {
          const keys = {prepare: 'operation.stage.prepare', pack: 'operation.stage.pack', index: 'operation.stage.index'};
          caption = translate(keys[bulk.phase], bulk);
        }
      }
      const text = op ? `${caption} · ${duration(Math.max(0, now() - op.started))}` : caption;
      track.title = text;
      track.setAttribute('aria-busy', 'true');
      track.setAttribute('aria-hidden', 'false'); track.setAttribute('aria-label', text);
      track.className = 'progress active';
    }
    function sync(repo, operations, busy = false) {
      if (closed) return null;
      backgroundBusy = !!busy;
      const local = operations.filter(op => op.repo === repo || !op.repo);
      const operation = local.find(op => op.channel === 'git:stage' || op.channel === 'git:unstage') || local.at(-1);
      if (operation) {
        slot = operation;
        paint(slot); return operation;
      }
      slot = null;
      if (backgroundBusy) paint(null);
      else hide();
      return null;
    }
    function finish(operation) {
      if (closed || !operation || slot?.id !== operation.id || slot.repo !== operation.repo) return;
      hide(); if (backgroundBusy) paint(null);
    }
    function dispose() {closed = true; backgroundBusy = false; hide();}
    return {sync, finish, dispose};
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {create};
  else root.indexProgress = {create};
})(typeof window === 'undefined' ? globalThis : window);
