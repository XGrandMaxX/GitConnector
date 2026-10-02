'use strict';

// One shared top rail. No file arrays, polling, frame loops or invented percentages.
(function (root) {
  function create({element, translate, duration, now = () => performance.now(),
    schedule = setTimeout, cancel = clearTimeout}) {
    let slot = null, closed = false, backgroundBusy = false;
    const nodes = () => ({track: element('progress'), fill: element('progress-fill')});
    function hide() {
      if (slot?.timer) cancel(slot.timer);
      slot = null;
      const {track, fill} = nodes();
      if (track) {
        track.className = 'progress'; track.title = '';
        track.setAttribute('aria-hidden', 'true');
        track.removeAttribute('aria-busy');
        track.removeAttribute('aria-valuenow'); track.removeAttribute('aria-valuetext');
      }
      fill?.style.removeProperty('transform'); fill?.style.removeProperty('transition');
    }
    function paint(record) {
      const {track, fill} = nodes();
      if (!track || !fill) return;
      const op = record?.operation, bulk = op?.bulk;
      let caption = translate('indexProgress.waiting'), fraction = null;
      if (record && !record.running) {
        caption = translate(record.success ? 'indexProgress.done' : 'operation.failed');
        if (record.success) fraction = 1;
      } else if (op) {
        caption = op.channel === 'git:stage' ? translate('indexProgress.stage', {n: op.total}) :
          op.channel === 'git:unstage' ? translate('indexProgress.unstage', {n: op.total}) : op.name;
        if (op.channel === 'git:stage' && bulk && ['prepare', 'pack', 'index'].includes(bulk.phase) &&
            Number.isSafeInteger(bulk.completed) && Number.isSafeInteger(bulk.total) &&
            bulk.completed >= 0 && bulk.completed <= bulk.total) {
          const keys = {prepare: 'operation.stage.prepare', pack: 'operation.stage.pack', index: 'operation.stage.index'};
          caption = translate(keys[bulk.phase], bulk);
          if (bulk.phase === 'prepare' && bulk.total > 0) fraction = bulk.completed / bulk.total;
        }
      }
      if (record && fraction !== null) {
        record.value = Math.max(record.value || 0, fraction); fraction = record.value;
      }
      const text = op ? `${caption} · ${duration(record.elapsed ?? Math.max(0, now() - op.started))}` : caption;
      track.title = text;
      const running = !record || record.running;
      track.setAttribute('aria-busy', String(running));
      track.setAttribute('aria-hidden', 'false'); track.setAttribute('aria-valuetext', text);
      // Unknown phases freeze the last known fill rather than resetting it or racing
      // a second stripe across the UI. A dotted rail identifies unmeasured work.
      track.className = 'progress active' + (running && fraction === null ? ' waiting' : '') +
        (record?.value ? ' has-value' : '') + (!running ? record.success ? ' complete' : ' failed' : '');
      if (fraction === null) track.removeAttribute('aria-valuenow');
      else track.setAttribute('aria-valuenow', String(Math.round(fraction * 1000) / 10));
      fill.style.transform = `scaleX(${record?.value || 0})`;
      if (record?.fresh) {
        fill.style.transition = 'none'; record.fresh = false;
      } else fill.style.removeProperty('transition');
    }
    function sync(repo, operations, busy = false) {
      if (closed) return null;
      backgroundBusy = !!busy;
      const local = operations.filter(op => op.repo === repo || !op.repo);
      const operation = local.find(op => op.channel === 'git:stage' || op.channel === 'git:unstage') || local.at(-1);
      if (slot && slot.operation.repo && slot.operation.repo !== repo) hide();
      if (operation) {
        if (!slot || slot.operation.id !== operation.id) {
          hide(); slot = {operation, running: true, value: 0, fresh: true};
        }
        paint(slot); return operation;
      }
      if (slot?.running) hide();
      if (slot) paint(slot);
      else if (backgroundBusy) paint(null);
      else hide();
      return null;
    }
    function finish(operation, success) {
      if (closed || !operation || !slot?.running || slot.operation.id !== operation.id || slot.operation.repo !== operation.repo) return;
      slot.running = false; slot.success = !!success; slot.elapsed = Math.max(0, now() - operation.started);
      paint(slot);
      const finished = slot;
      slot.timer = schedule(() => {
        if (slot !== finished) return;
        hide(); if (backgroundBusy) paint(null);
      }, success ? 1000 : 2000);
    }
    function dispose() {closed = true; backgroundBusy = false; hide();}
    return {sync, finish, dispose};
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {create};
  else root.indexProgress = {create};
})(typeof window === 'undefined' ? globalThis : window);
