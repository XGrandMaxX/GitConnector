'use strict';

// A single active-project index. The only source read is for an expanded card.
window.createAiHints = function ({$, t, state, online, editing, ask, notify, repaint, navigate, clearFilter, paint, toggleHintFilters}) {
  const trigger = $('hints-open'), panel = $('hints-panel');
  const input = panel.querySelector('input'), results = panel.querySelector('.hint-results');
  const scopes = panel.querySelectorAll('[data-scope]');
  let repo = null, enabled = false, generation = 0, pending = null, rerun = false, timer, searchTimer;
  let local = [], team = [], version, revision, failed = false;
  let rows = [], byFile = new Map(), scope = 'file', file = '', expanded = null, detailSeq = 0;
  let scopeFile = '', markers = null, limit = 30;
  const visible = () => !panel.classList.contains('hidden');
  const count = p => repo === state.repo ? byFile.get(p)?.length || 0 : 0;
  const current = () => state.selected?.file || '';
  const icon = () => trigger.querySelector('svg').cloneNode(true);
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(cls, label, fn) {
    const node = el('button',cls,label);
    node.type = 'button';
    node.onclick = fn;
    return node;
  }
  async function call(channel, payload) {
    const data = await window.api.invoke(channel, payload);
    if (!data?.ok) throw Error('Hint read unavailable');
    return data.data;
  }
  function reset() {
    generation++;
    clearTimeout(timer);
    close();
    enabled = false;
    trigger.classList.add('hidden');
    toggleHintFilters(false);
    if (markers) for (const mark of $('diff').querySelectorAll('.hint-mark')) mark.remove();
    repo = state.repo;
    local = []; team = []; rows = []; byFile.clear();
    pending = null; rerun = false; failed = false;
    version = revision = undefined;
    input.value = ''; file = scopeFile = ''; markers = null;
    trigger.querySelector('.hint-count').textContent = '';
    trigger.classList.remove('has-hints');
    clearFilter();
  }
  function refresh() {
    if (repo !== state.repo) reset();
    if (!repo || state.overview?.coordination?.aiHints !== true) {
      if (enabled) { reset(); repaint(); }
      return;
    }
    if (!enabled) {
      enabled = true;
      trigger.classList.remove('hidden');
      toggleHintFilters(true);
      selection();
    }
    if (pending) { rerun = true; return; }
    const ticket = generation;
    pending = load(ticket).finally(() => {
      if (generation !== ticket) return;
      pending = null;
      if (rerun) { rerun = false; refresh(); }
    });
  }
  async function load(ticket) {
    const rev = online() ? state.overview?.coordination?.hintRevision || '' : '';
    const [own, others] = await Promise.allSettled([
      call('repo:aiHints',{repo,version}),
      rev && revision !== rev ? call('lock:teamHints',{repo}) : null,
    ]);
    if (generation !== ticket || state.repo !== repo) return;
    const error = own.status === 'rejected' || others.status === 'rejected';
    let changed = failed !== error;
    failed = error;
    if (Array.isArray(own.value?.rows)) {
      changed ||= own.value.rows.length > 0 || local.length > 0;
      local = own.value.rows;
      version = own.value.version;
    }
    if (!rev || !online()) {
      changed ||= team.length > 0;
      team = []; revision = '';
    } else if (Array.isArray(others.value)) {
      revision = rev;
      changed ||= JSON.stringify(team) !== JSON.stringify(others.value);
      team = others.value;
    }
    if (!changed) return;
    byFile = new Map();
    rows = [];
    const seen = new Set();
    for (const h of [...team, ...local]) {
      const key = JSON.stringify([h.file,h.title,h.hash,h.line,h.tip,h.example]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!byFile.has(h.file)) byFile.set(h.file, []);
      byFile.get(h.file).push(h);
      rows.push(h);
    }
    const hadMarkers = !!markers;
    repaint();
    selection(true,hadMarkers);
    if (visible()) {
      if (expanded && !rows.includes(expanded)) expanded = null;
      draw();
    }
  }
  function invalidate(paths) {
    if (!enabled || !repo || state.view !== 'changes') return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 350);
    if (expanded && Array.isArray(paths) && paths.includes(expanded.file)) {
      expanded = null;
      draw();
    }
  }
  function badge(li,p) {
    const n = count(p);
    if (!n) return;
    const mark = button('hint-badge','',e => { e.stopPropagation(); open(p); });
    mark.ondblclick = e => e.stopPropagation();
    mark.append(icon(),String(n));
    mark.title = t('hints.index',{n});
    mark.setAttribute('aria-label',mark.title + ' · ' + p);
    li.querySelector('.fname').after(mark);
  }
  function startLines() {
    markers = null;
    if (!count(current()) || state.selected.staged) return;
    markers = new Map();
    for (const h of byFile.get(current())) if (!markers.has(h.line)) markers.set(h.line,h);
  }
  function line(span,n) {
    const h = markers?.get(n);
    if (!h) return;
    const mark = button('hint-mark','',e => { e.stopPropagation(); open(h.file,h); });
    mark.append(icon());
    mark.title = h.title;
    mark.setAttribute('aria-label',t('hints.name') + ' · ' + h.title);
    span.querySelector('.lnn').append(mark);
  }
  function selection(redecorate = false, hadMarkers = false) {
    if (!enabled) return;
    const p = current();
    if (file !== p) { close(); file = p; }
    const n = count(file);
    trigger.querySelector('.hint-count').textContent = n ? String(n) : '';
    trigger.classList.toggle('has-hints',n > 0);
    if (!redecorate || (!n && !hadMarkers)) return;
    startLines();
    for (const mark of $('diff').querySelectorAll('.hint-mark')) mark.remove();
    if (markers) for (const cell of $('diff').querySelectorAll('.lnn')) line(cell.parentElement,Number(cell.textContent));
  }
  function open(p,h = null) {
    if (!enabled) return;
    scopeFile = p || current();
    scope = scopeFile ? 'file' : 'project';
    input.value = '';
    expanded = h;
    limit = 30;
    panel.classList.remove('hidden');
    trigger.setAttribute('aria-expanded','true');
    draw();
    if (!h) input.focus();
    refresh();
  }
  function close() {
    clearTimeout(searchTimer);
    detailSeq++;
    expanded = null;
    trigger.setAttribute('aria-expanded','false');
    panel.classList.add('hidden');
    results.replaceChildren();
  }
  async function share(h, btn) {
    const target = repo;
    const description = [t('hints.confirm'),'',h.file + ':' + h.line,h.title,h.tip,h.example].join('\n');
    if (!await ask(description, {title:t('hints.name'),ok:t('hints.share')}) ||
        repo !== target || state.repo !== target || !online() || !btn.isConnected) return;
    btn.disabled = true;
    try {
      const r = await call('lock:shareHint',{repo:target,id:h.id});
      if (state.repo !== target) return;
      if (!r?.ok) {
        notify(t(r?.pending ? 'hints.pending' : r?.reason === 'private' ? 'hints.private' :
          r?.reason === 'stale' ? 'hints.stale' : r?.reason === 'full' ? 'hints.full' : 'hints.shareFailed'),'warn');
        return;
      }
      notify(t('hints.shared'),'ok');
      revision = undefined;
      btn.textContent = t('hints.team');
      btn.dataset.shared = 'true';
    } catch { if (repo === target) notify(t('hints.shareFailed'),'warn'); }
    finally { if (!btn.dataset.shared) btn.disabled = false; }
  }
  // Compare whole identifiers and numbers, so e.g. 10f → 12f highlights
  // both literals. The example is capped at 220 characters by the index.
  function exampleChange(before,after) {
    const tokens = s => s.match(/\d+(?:\.\d+)?[\w]*|[\p{L}\p{M}_$][\p{L}\p{M}\d_$]*|\s+|./gu);
    const a = tokens(before), b = tokens(after);
    let left = 0, right = 0;
    const n = Math.min(a.length,b.length);
    while (left < n && a[left] === b[left]) left++;
    while (left + right < n && a.at(-1-right) === b.at(-1-right)) right++;
    return {start:a.slice(0,left).join('').length, tail:right ? a.slice(-right).join('').length : 0};
  }
  function emphasize(code,start,end) {
    // Keep the syntax highlighter's token spans and the exact copyable text.
    if (start >= end) return;
    const walk = document.createTreeWalker(code,NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    for (let node; (node = walk.nextNode());) {
      const next = offset + node.length;
      if (offset <= start && start < next) range.setStart(node,start-offset);
      if (end <= next) {
        range.setEnd(node,end-offset);
        const mark = el('mark','hint-delta');
        mark.append(range.extractContents());
        range.insertNode(mark);
        return;
      }
      offset = next;
    }
  }
  function exampleBox(text,file,budget) {
    const box = el('section','hint-example');
    const head = el('div','hint-example-head');
    head.append(el('strong','',t('hints.example')));
    box.append(head);
    // An example is descriptive, never an edit. Preserve ambiguous text verbatim.
    const parts = text.split(/\s*→\s*|\s+->\s+/u);
    if (parts.length !== 2 || !parts.every(s => s.trim())) {
      box.append(el('code','hint-example-text',text));
      return box;
    }
    const [after,...note] = parts[1].split(/\s+·\s+/u);
    if (note.length) head.append(el('span','hint-outcome',note.join(' · ')));
    const compact = Math.max(parts[0].length,after.length) <= 8;
    const change = compact ? null : exampleChange(parts[0],after);
    const pair = el('div',compact ? 'hint-pair' : 'hint-pair stacked');
    for (const [key,value] of [['before',parts[0]],['after',after]]) {
      if (key === 'after' && compact) {
        const arrow = el('span','hint-arrow');
        arrow.setAttribute('aria-hidden','true');
        pair.append(arrow);
      }
      const side = el('div','hint-' + key);
      const code = el('code','');
      if (compact) code.textContent = value;
      else {
        paint(code,value,file,budget);
        if (change.start || change.tail) emphasize(code,change.start,value.length-change.tail);
      }
      side.append(el('span','hint-side-label',t('hints.'+key)),code);
      pair.append(side);
    }
    box.append(pair);
    return box;
  }
  async function details(h,body) {
    const ticket = ++detailSeq;
    body.textContent = t('hints.checking');
    const preview = await call('repo:hintPreview',{repo,file:h.file,line:h.line,hash:h.hash}).catch(() => null);
    if (ticket !== detailSeq || !body.isConnected || expanded !== h || repo !== state.repo) return;
    body.replaceChildren();
    const valid = preview?.state === 'current' && !editing(h.file);
    async function jump(line) {
      close();
      if (!await navigate(h.file,line,h.hash)) notify(t('hints.unavailable'),'warn');
    }
    if (!valid) body.append(el('b','hint-warning',t(editing(h.file) || preview?.state === 'stale' ? 'hints.stale' : 'hints.unavailable')));
    if (valid && preview.scope?.length) {
      const trail = el('div','hint-trail');
      for (const item of preview.scope) {
        const method = item.kind === 'method';
        const part = button('hint-symbol','',() => jump(item.line));
        part.title = t('hints.open') + ' · ' + item.name + ':' + item.line;
        part.append(el('small','',t(method ? 'hints.method' : 'hints.type')),
          el('b',method ? 'tk-fn' : 'tk-ty',item.name + (method ? '()' : '')),
          el('small','',':' + item.line));
        trail.append(part);
      }
      body.append(trail);
    }
    const tip = el('div','hint-tip');
    const title = el('strong','',t('hints.comment'));
    title.prepend(icon());
    tip.append(title,el('div','',h.tip));
    body.append(tip);
    if (!valid) return;
    const source = el('pre','hint-source');
    const budget = {styled:0};
    const indent = Math.min(...preview.lines.filter(s => s.trim()).map(s => s.search(/\S/)));
    preview.lines.forEach((text,i) => {
      const n = preview.start + i;
      const row = el('span', n === h.line ? 'hint-target' : '');
      const content = el('span','');
      row.append(el('i','',n),content);
      paint(content,text.slice(indent),h.file,budget);
      source.append(row);
    });
    body.append(el('small','',t('hints.working')),source);
    if (h.example) body.append(exampleBox(h.example,h.file,budget));
    const actions = el('div','hint-actions');
    actions.append(button('hbtn',t('hints.open'),() => jump(h.line)));
    if (h.id && online() && state.overview?.coordination?.initialized) {
      actions.append(button('link',t('hints.share'),e => share(h,e.currentTarget)));
    }
    if (actions.childElementCount) body.append(actions);
  }
  function draw() {
    if (!visible()) return;
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const base = scope === 'file' ? byFile.get(scopeFile) || [] : rows;
    const hits = !words.length ? base : base.filter(h => {
      const hay = [h.title,h.tip,h.file,h.example].join(' ').toLowerCase();
      return words.every(w => hay.includes(w));
    });
    panel.querySelector('.hint-total').textContent = String(hits.length);
    for (const btn of scopes) {
      btn.disabled = btn.dataset.scope === 'file' && !scopeFile;
      btn.setAttribute('aria-pressed',String(scope === btn.dataset.scope));
    }
    const frag = document.createDocumentFragment();
    if (failed) frag.append(el('p','hint-warning',t('hints.failed')));
    if (!hits.length && !failed) {
      const empty = el('div','hint-empty');
      if (!rows.length) empty.append(icon(),el('b','',t('hints.empty')));
      empty.append(el('p','',t(scope === 'file' && !input.value.trim() ? 'hints.noFile' : rows.length ? 'hints.none' : 'hints.guide')));
      frag.append(empty);
    }
    const at = hits.indexOf(expanded);
    const shown = hits.slice(0,limit);
    if (at >= limit) shown.unshift(expanded);
    let detail;
    for (const h of shown) {
      const card = el('article','hint-card');
      const active = expanded === h;
      const header = button('hint-summary','',() => {
        expanded = active ? null : h;
        draw();
        results.querySelectorAll('.hint-summary')[shown.indexOf(h)]?.focus({preventScroll:true});
      });
      header.setAttribute('aria-expanded',String(active));
      const label = el('span','hint-location',h.file + ':' + h.line);
      label.title = label.textContent;
      header.append(el('b','',h.title),label,el('small','',t(h.id ? 'hints.local' : 'hints.team')));
      card.append(header);
      if (active) {
        detail = el('div','hint-detail');
        card.append(detail);
      }
      frag.append(card);
    }
    if (hits.length > limit) frag.append(button('link hint-more',t('hints.more'),() => {limit+=30;draw();}));
    const scroll = results.scrollTop;
    results.replaceChildren(frag);
    results.scrollTop = scroll;
    if (detail) {
      detail.parentElement.scrollIntoView({block:'nearest'});
      details(expanded,detail);
    }
  }
  trigger.onclick = () => visible() ? close() : open(current());
  panel.querySelector('.hint-close').onclick = () => {close();trigger.focus();};
  for (const btn of scopes) btn.onclick = () => {
    scope = btn.dataset.scope; limit = 30; expanded = null; results.scrollTop = 0; draw();
  };
  input.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {limit = 30; expanded = null; results.scrollTop = 0; draw();},100);
  };
  panel.addEventListener('keydown',e => {
    if (e.key === 'Escape') {e.preventDefault();e.stopPropagation();close();trigger.focus();}
    else if (e.target === input && e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation(); clearTimeout(searchTimer); draw();
      results.querySelector('.hint-summary')?.click();
    }
  });
  document.addEventListener('pointerdown',e => {
    if (visible() && !panel.contains(e.target) && !trigger.contains(e.target) &&
        !e.target.closest('#confirm-modal,#code-theme,.hint-badge,.hint-mark')) close();
  });
  window.addEventListener('focus',() => { if (state.view === 'changes') refresh(); });
  return {reset, refresh, selection, close, count, badge, line, startLines, invalidate};
};
