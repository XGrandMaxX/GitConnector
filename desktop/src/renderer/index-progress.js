'use strict';

// Two fixed-size UI slots. No file arrays, polling, frame loops or per-file timers.
(function (root) {
  function create({element, translate, duration, now = () => performance.now(),
    schedule = setTimeout, cancel = clearTimeout}) {
    const slots = new Map();
    let closed = false;
    const suffix = kind => kind === 'stage' ? 'unstaged' : 'staged';
    const nodes = kind => {
      const side = suffix(kind);
      return {group: element('grp-' + side), track: element('index-progress-' + side),
        fill: element('index-progress-fill-' + side), label: element('index-progress-label-' + side)};
    };
    function hide(kind) {
      const slot = slots.get(kind);
      if (slot?.timer) cancel(slot.timer);
      slots.delete(kind);
      const {group, track, fill, label} = nodes(kind);
      group?.classList.remove('index-running');
      group?.removeAttribute('aria-busy');
      if (track) {
        track.className = 'index-progress';
        track.setAttribute('aria-hidden', 'true');
        track.removeAttribute('aria-valuenow'); track.removeAttribute('aria-valuetext');
      }
      fill?.style.removeProperty('transform');
      if (label) {label.textContent = ''; label.title = '';}
    }
    function paint(kind, slot) {
      const {group, track, fill, label} = nodes(kind);
      if (!group || !track || !fill || !label) return;
      const op = slot.operation, bulk = op.bulk;
      const elapsed = duration(slot.elapsed ?? Math.max(0, now() - op.started));
      let caption, fraction = null;
      if (!slot.running) {
        caption = translate(slot.success ? 'indexProgress.done' : 'operation.failed');
        if (slot.success) fraction = 1;
      } else if (kind === 'stage' && bulk && ['prepare', 'pack', 'index'].includes(bulk.phase)) {
        const keys = {prepare: 'operation.stage.prepare', pack: 'operation.stage.pack', index: 'operation.stage.index'};
        caption = translate(keys[bulk.phase], bulk);
        if (bulk.phase === 'prepare' && Number.isSafeInteger(bulk.completed) &&
            Number.isSafeInteger(bulk.total) && bulk.total > 0 && bulk.completed >= 0 && bulk.completed <= bulk.total) {
          fraction = bulk.completed / bulk.total;
        }
      } else caption = translate(kind === 'stage' ? 'indexProgress.stage' : 'indexProgress.unstage', {n: op.total});
      const text = `${caption} · ${elapsed}`;
      label.textContent = text; label.title = text;
      group.classList.add('index-running'); group.setAttribute('aria-busy', String(slot.running));
      track.setAttribute('aria-hidden', 'false'); track.setAttribute('aria-valuetext', text);
      track.className = 'index-progress active' + (slot.running && fraction === null ? ' indeterminate' : '') +
        (!slot.running ? slot.success ? ' complete' : ' failed' : '');
      if (fraction === null) {
        track.removeAttribute('aria-valuenow'); fill.style.removeProperty('transform');
      } else {
        track.setAttribute('aria-valuenow', String(Math.round(fraction * 1000) / 10));
        fill.style.transform = `scaleX(${fraction})`;
      }
    }
    function sync(repo, operations) {
      if (closed) return;
      for (const kind of ['stage', 'unstage']) {
        const operation = operations.find(op => op.repo === repo && op.channel === 'git:' + kind);
        let slot = slots.get(kind);
        if (slot && slot.operation.repo !== repo) {hide(kind); slot = null;}
        if (operation) {
          if (!slot || slot.operation.id !== operation.id) {
            hide(kind); slot = {operation, running: true}; slots.set(kind, slot);
          }
          paint(kind, slot);
        } else if (slot?.running) hide(kind);
        else if (slot) paint(kind, slot);
      }
    }
    function finish(operation, success) {
      if (closed || !operation) return;
      const kind = operation.channel === 'git:stage' ? 'stage' : operation.channel === 'git:unstage' ? 'unstage' : '';
      const slot = slots.get(kind);
      if (!slot || !slot.running || slot.operation.id !== operation.id || slot.operation.repo !== operation.repo) return;
      slot.running = false; slot.success = !!success; slot.elapsed = Math.max(0, now() - operation.started);
      paint(kind, slot);
      slot.timer = schedule(() => {if (slots.get(kind) === slot) hide(kind);}, success ? 1000 : 2000);
    }
    function dispose() {closed = true; for (const kind of ['stage', 'unstage']) hide(kind);}
    return {sync, finish, dispose};
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = {create};
  else root.indexProgress = {create};
})(typeof window === 'undefined' ? globalThis : window);
