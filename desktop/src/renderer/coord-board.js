'use strict';

// The Coordination panel: who holds which files. One set of rows, drawn either as a board
// (a column per person) or as one folder tree, with the files that need a decision on top.
//
// Every poll repaints it, so nothing is rebuilt that did not change: a block keeps its
// elements while its signature holds, and a list draws a bounded number of lines however many
// files the project has.
window.createCoordBoard = ({ t, esc, plural, fileIcon, ranges, allRanges, ago, decorate, act }) => {
  const $ = id => document.getElementById(id);
  const LINES = 60, MORE = 200, CARDS = 3, MORE_CARDS = 20;
  const VIEW_KEY = 'gc-coord-view';
  const folded = new Map(), limits = new Map(), pending = new Map();
  let model = { repo: '', rows: [], cards: [], people: [] }, byKey = new Map(), cardByKey = new Map();
  let selected = '', query = '', cardLimit = CARDS, painted = 0, dragging = null, wired = false;
  let view = stored(VIEW_KEY) === 'tree' ? 'tree' : 'board';

  function stored(key) { try { return localStorage.getItem(key); } catch { return null; } }
  function store(key, value) { try { localStorage.setItem(key, value); } catch { /* a preference, not data */ } }
  const count = n => `${n} ${plural(n, [t('board.fileOne'), t('board.fileFew'), t('board.fileMany')])}`;

  // ---- Rows ----------------------------------------------------------------
  /**
   * One row per file and person. A script has a whole-file and a line record, and Unity keeps
   * a .meta beside every asset: both pairs are one thing to the person reading the list.
   */
  function rowsOf(list, kind, personOf) {
    const found = new Map(), id = (owner, path) => `${kind}|${owner}|${path}`;
    for (const lock of list || []) {
      const key = id(lock.owner || lock.holder || '', lock.path), current = found.get(key);
      if (!current || lock.mode === 'lite' && current.mode !== 'lite') found.set(key, lock);
    }
    const rows = [];
    for (const [key, lock] of found) {
      const owner = lock.owner || lock.holder || '';
      if (lock.path.endsWith('.meta') && found.has(id(owner, lock.path.slice(0, -5)))) continue;
      const cut = lock.path.lastIndexOf('/');
      rows.push({ key, kind, lock, path: lock.path, name: lock.path.slice(cut + 1), dir: cut < 0 ? '' : lock.path.slice(0, cut),
        paths: found.has(key + '.meta') ? [lock.path, lock.path + '.meta'] : [lock.path],
        person: kind === 'wait' && !owner ? null : personOf(owner, kind), clash: '' });
    }
    return rows;
  }

  function overlap(a, b) {
    const out = [];
    for (const x of a || []) for (const y of b || []) {
      if (x && y && x.s <= y.e && y.s <= x.e) out.push({ s: Math.max(x.s, y.s), e: Math.min(x.e, y.e) });
    }
    return out;
  }

  /**
   * Is a teammate working on a file that is changed here too?
   * '' when git will join the two by itself: that is not something to decide about.
   */
  function clashOf(row, changed, mine) {
    const touched = row.paths.some(path => changed.has(path) || mine.get(path) && mine.get(path).phase !== 'reserved');
    if (!touched) return { kind: '' };
    const theirs = row.lock.mode === 'lite' && row.lock.regions;
    if (!theirs || !theirs.length) return { kind: 'whole' };
    const ours = mine.get(row.path)?.regions;
    if (!ours || !ours.length) return { kind: 'file' };
    const same = overlap(ours, theirs);
    return same.length ? { kind: 'lines', same } : { kind: '' };
  }

  function build(input) {
    const c = input.coordination, personOf = input.person;
    const mineList = c.mine || [], mine = new Map(mineList.map(l => [l.path, l]));
    const others = rowsOf(c.others, 'other', personOf), own = rowsOf(mineList, 'mine', personOf);
    const queue = rowsOf(c.queue, 'wait', personOf);
    const queued = new Set((c.queue || []).map(q => q.path));
    for (const row of others) {
      const clash = clashOf(row, input.changed, mine);
      row.clash = clash.kind; row.same = clash.same; row.queued = queued.has(row.path);
    }
    const waiting = c.waitersByPath || {};
    for (const row of own) row.waiters = row.paths.flatMap(path => Object.hasOwn(waiting, path) ? waiting[path] : [])
      .filter((w, i, all) => all.findIndex(x => x.owner === w.owner) === i);
    const rows = [...others, ...own, ...queue];
    for (const row of rows) {
      const s = stateOf(row, input);
      row.state = s.text; row.tone = s.tone; row.phase = s.phase || '';
      row.sig = [row.key, row.paths.length, row.state, row.tone, row.clash, row.queued, row.waiters?.length, row.person?.name].join('~');
      row.find = `${row.path} ${row.person?.name || ''}`.toLocaleLowerCase();
    }
    return { repo: input.repo, rows, people: input.people, behind: input.behind, branch: c.integrationBranch || '',
      cards: decisions({ others, own, queue, input, personOf }) };
  }

  /** What the row says about itself in two or three words. */
  function stateOf(row, input) {
    const l = row.lock;
    if (row.kind === 'wait') {
      return l.requiresPull ? { text: t('board.getFirst'), tone: 'gold' } : l.ready ? { text: t('board.ready'), tone: 'green' }
        : { text: t('board.place', { n: l.position || 1 }), tone: '' };
    }
    if (row.kind === 'mine') {
      if (l.granted && input.behind > 0) return { text: t('board.getFirst'), tone: 'gold' };
      const phase = l.publicationPending ? 'pending' : l.phase || (l.everDiverged ? 'working' : 'reserved');
      return { text: t('coord.phase.' + phase), tone: '', phase };
    }
    if (l.stale) return { text: t('board.expired'), tone: 'dim' };
    if (l.phase === 'committed') return { text: t('coord.phase.committed'), tone: '', phase: 'committed' };
    const lines = l.mode === 'lite' && ranges(l.regions);
    return { text: lines && lines !== 'whole' ? t('board.lines', { lines }) : t('board.whole'), tone: '' };
  }

  // ---- Decide now ----------------------------------------------------------
  const laterKey = () => 'gc-coord-later:' + model.repo;
  let later = { repo: null, keys: new Set() };
  function laterFor(repo) {
    if (later.repo !== repo) {
      let keys = [];
      try { keys = JSON.parse(stored('gc-coord-later:' + repo) || '[]'); } catch { /* start clean */ }
      later = { repo, keys: new Set(Array.isArray(keys) ? keys : []) };
    }
    return later.keys;
  }
  function putOff(key) {
    laterFor(model.repo).add(key);
    store(laterKey(), JSON.stringify([...later.keys].slice(-200)));
    model.cards = model.cards.filter(card => card.key !== key); cardByKey.delete(key); paint();
  }

  function decisions({ others, own, queue, input, personOf }) {
    const cards = [];
    if (input.conflicts) {
      cards.push({ key: 'conflict', tone: 'red', title: t('decide.conflict', { files: count(input.conflicts) }), text: t('decide.conflictText'),
        buttons: [{ label: t('decide.openChanges'), accent: true, run: act.changes }] });
    }
    const order = { lines: 0, whole: 1, file: 2 };
    for (const row of others.filter(r => r.clash).sort((a, b) => order[a.clash] - order[b.clash])) {
      const who = row.person.name, key = `clash|${row.clash}|${row.key}`;
      cards.push({ key, row: row.key, tone: row.clash === 'file' ? 'gold' : 'red', path: row.path,
        title: t(row.clash === 'lines' ? 'decide.sameLines' : row.clash === 'whole' ? 'decide.wholeFile' : 'decide.sameFile',
          { who, file: row.name, lines: ranges(row.same) }),
        text: t(row.lock.phase === 'committed' ? 'decide.committedText' : row.clash === 'lines' ? 'decide.sameLinesText'
          : row.clash === 'whole' ? 'decide.wholeFileText' : 'decide.sameFileText', { who }),
        buttons: [{ label: t('decide.compare'), accent: true, run: () => act.compare(row) },
          row.queued ? { label: t('decide.waiting'), disabled: true } : { label: t('decide.wait'), run: () => act.wait(row.paths) },
          { label: t('decide.goOn'), title: t('decide.goOnTip'), run: () => putOff(key) }] });
    }
    if (input.updates.length) {
      const touched = input.updates.filter(path => input.changed.has(path));
      cards.push({ key: 'updates', tone: touched.length ? 'red' : 'gold', files: input.updates,
        title: t('decide.updates', { files: count(input.updates.length) }),
        text: touched.length ? t('decide.updatesTouched', { files: count(touched.length) }) : t('decide.updatesText'),
        buttons: [{ label: t('decide.pull'), accent: true, run: act.pull }] });
    }
    const asked = new Map();
    for (const row of own) for (const w of row.waiters) {
      const person = personOf(w.owner);
      if (!asked.has(person.id)) asked.set(person.id, { person, owner: w.owner, rows: [] });
      asked.get(person.id).rows.push(row);
    }
    for (const { person, owner, rows } of asked.values()) {
      const key = `asked|${person.id}|${rows.map(r => r.path).sort().join('|')}`;
      cards.push({ key, tone: 'blue', files: rows.length > 1 ? rows.map(r => r.path) : null, path: rows.length === 1 ? rows[0].path : '',
        title: rows.length === 1 ? t('decide.asked', { who: person.name, file: rows[0].name })
          : t('decide.askedMany', { who: person.name, files: count(rows.length) }),
        text: t('decide.askedText'),
        buttons: [...(rows.length === 1 ? [{ label: t('decide.give'), accent: true, run: () => act.handoff(rows[0], owner) }] : []),
          { label: t('decide.later'), run: () => putOff(key) }] });
    }
    for (const row of queue.filter(r => r.lock.ready)) {
      cards.push({ key: 'ready|' + row.path, tone: 'blue', path: row.path, title: t('decide.ready', { file: row.name }), text: t('decide.readyText'), buttons: [] });
    }
    // An answer holds only while the question is the same one: when the overlap is gone, its
    // key goes too, and a new overlap in that file asks again.
    const keys = laterFor(input.repo), live = new Set(cards.map(card => card.key));
    for (const key of [...keys]) if (!live.has(key)) keys.delete(key);
    return cards.filter(card => !keys.has(card.key));
  }

  // ---- Lines: folders and files -------------------------------------------
  const isOpen = (key, roomy) => folded.has(key) ? folded.get(key) : roomy;
  /** Board column: folders side by side, each with its files. */
  function folderLines(rows, scope) {
    const dirs = new Map(), out = [], roomy = !!query || rows.length <= LINES;
    for (const row of rows) { if (!dirs.has(row.dir)) dirs.set(row.dir, []); dirs.get(row.dir).push(row); }
    for (const dir of [...dirs.keys()].sort((a, b) => a.localeCompare(b))) {
      const list = dirs.get(dir), key = `${scope}/${dir}`, open = isOpen(key, roomy);
      out.push({ dir: key, name: dir.split('/').slice(-2).join('/') || t('board.root'), title: dir, count: list.length, open, depth: 0 });
      if (open) for (const row of list.sort((a, b) => a.name.localeCompare(b.name))) out.push({ row, depth: 1 });
    }
    return out;
  }
  /** Tree: real nesting, with a chain of single folders on one line. */
  function treeLines(rows) {
    const node = () => ({ dirs: new Map(), rows: [], total: 0 });
    const root = node(), out = [], roomy = !!query || rows.length <= LINES;
    for (const row of rows) {
      let at = root;
      for (const part of row.dir ? row.dir.split('/') : []) {
        at.total++;
        if (!at.dirs.has(part)) at.dirs.set(part, node());
        at = at.dirs.get(part);
      }
      at.total++; at.rows.push(row);
    }
    const walk = (from, path, depth) => {
      for (const first of [...from.dirs.keys()].sort((a, b) => a.localeCompare(b))) {
        let name = first, child = from.dirs.get(first), full = path + first;
        while (!child.rows.length && child.dirs.size === 1) {
          const [part, only] = child.dirs.entries().next().value;
          name += '/' + part; full += '/' + part; child = only;
        }
        const open = isOpen('tree/' + full, roomy || depth === 0);
        out.push({ dir: 'tree/' + full, name, title: full, count: child.total, open, depth });
        if (open) walk(child, full + '/', depth + 1);
      }
      for (const row of from.rows.sort((a, b) => a.name.localeCompare(b.name))) out.push({ row, depth });
    };
    walk(root, '', 0);
    return out;
  }

  function lineHTML(line, withPerson) {
    const pad = ` style="--depth:${Math.min(line.depth, 12)}"`;
    if (!line.row) {
      return `<button class="cb-dir" data-fold="${esc(line.dir)}" data-focus="${esc(line.dir)}" aria-expanded="${line.open}" title="${esc(line.title)}"${pad}>` +
        `<span class="cb-caret" aria-hidden="true"></span><span class="cb-dir-name">${esc(line.name)}</span><span class="cb-n">${line.count}</span></button>`;
    }
    const r = line.row, wait = pending.get(r.key);
    const waiters = r.waiters?.length ? `<span class="cb-ask" title="${esc(t('board.askedTip'))}">${esc(t('board.asked', { n: r.waiters.length }))}</span>` : '';
    return `<div class="cb-row ${r.kind}${r.clash ? ' clash' : ''}${wait ? ' busy' : ''}${r.key === selected ? ' selected' : ''}" role="button" tabindex="0"` +
      ` data-row="${esc(r.key)}" data-focus="${esc(r.key)}" title="${esc(r.path)}"${r.kind === 'mine' ? ' draggable="true"' : ''}${pad}>` +
      `<span class="lock-name">${fileIcon(r.path)}<span class="cb-file">${esc(r.name)}</span></span>` +
      (r.paths.length > 1 ? '<span class="cb-meta">+ .meta</span>' : '') + waiters +
      `<span class="${r.phase ? `coord-phase ${r.phase}` : `cb-state ${r.tone}`}">${esc(wait || r.state)}</span>` +
      (withPerson ? `<span class="cb-owner">${esc(r.kind === 'wait' ? t('board.waitingShort') : r.person.self ? t('board.you') : r.person.name)}</span>` : '') + '</div>';
  }

  function listHTML(lines, scope, withPerson) {
    const limit = limits.get(scope) || LINES, hidden = lines.length - limit;
    return lines.slice(0, limit).map(line => lineHTML(line, withPerson)).join('') +
      (hidden > 0 ? `<button class="cb-more" data-more="${esc(scope)}">${esc(t('board.more', { n: hidden }))}</button>` : '');
  }

  // ---- Blocks --------------------------------------------------------------
  const el = (tag, className, html) => { const node = document.createElement(tag); node.className = className; node.innerHTML = html; return node; };

  /** Put the blocks into the host, keeping every element whose signature did not change. */
  function patch(host, blocks) {
    const focused = host.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    const old = new Map([...host.children].map(node => [node.dataset.block, node]));
    let next = host.firstElementChild;
    for (const block of blocks) {
      let node = old.get(block.key);
      old.delete(block.key);
      if (!node || node._sig !== block.sig) {
        const fresh = block.make();
        fresh.dataset.block = block.key; fresh._sig = block.sig; painted++;
        if (node) { if (next === node) next = fresh; node.replaceWith(fresh); }
        node = fresh;
      }
      if (node === next) next = next.nextElementSibling; else host.insertBefore(node, next);
      block.tick?.(node);
    }
    for (const node of old.values()) node.remove();
    if (focused && !host.contains(document.activeElement)) {
      [...host.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focused)?.focus({ preventScroll: true });
    }
  }

  // Everything that changes how the same rows are drawn, without the rows themselves.
  let revision = 0;
  const base = () => `${document.documentElement.lang}~${query}~${revision}~`;

  function personHead(person, rows, action) {
    const head = el('header', 'cb-head', `<span class="lp"><span class="lock-name">${esc(person.self ? t('board.you') : person.name)}</span><span class="seen"></span></span>` +
      `<span class="cb-n">${rows.length}</span>` + (action ? `<button class="cb-mini" data-all="${esc(person.id)}" title="${esc(action.title)}">${esc(action.label)}</button>` : ''));
    decorate(head, person);
    return head;
  }
  function seenTick(person) {
    return node => {
      const seen = node.querySelector('.seen'); if (!seen || person.self) return;
      const text = person.lastSeen ? ago(person.lastSeen) : t('handoff.neverSeen');
      if (seen.textContent !== text) seen.textContent = text;
      seen.classList.toggle('away', !!person.away);
    };
  }

  function boardBlocks(rows) {
    const columns = new Map();
    for (const row of rows) {
      const id = row.kind === 'wait' ? 'wait' : row.person.id;
      if (!columns.has(id)) columns.set(id, { id, person: row.kind === 'wait' ? null : row.person, rows: [] });
      columns.get(id).rows.push(row);
    }
    const rank = col => col.id === 'wait' ? 2 : col.person.self ? 1 : 0;
    const clashes = col => col.rows.filter(r => r.clash).length;
    return [...columns.values()].sort((a, b) => rank(a) - rank(b) || clashes(b) - clashes(a) || b.rows.length - a.rows.length ||
      a.id.localeCompare(b.id)).map(col => {
      const p = col.person, kind = col.id === 'wait' ? 'wait' : p.self ? 'mine' : 'other';
      return {
        key: 'col|' + col.id,
        sig: base() + `${p?.name}~${p?.sig}~` + col.rows.map(r => r.sig + (pending.get(r.key) || '')).join('\n'),
        tick: p ? seenTick(p) : null,
        make: () => {
          const node = el('section', `cb-col ${kind}`, '');
          if (p && !p.self) node.dataset.person = p.owner;
          node.append(p ? personHead(p, col.rows, p.self
            ? col.rows.length > 1 && { label: t('board.releaseAll'), title: t('board.releaseAllTip') }
            : { label: t('board.freeAll'), title: t('board.freeAllTip', { who: p.name }) })
            : el('header', 'cb-head', `<span class="lp"><span class="lock-name">${esc(t('board.waitingFor'))}</span></span><span class="cb-n">${col.rows.length}</span>`));
          node.append(el('div', 'cb-list', listHTML(folderLines(col.rows, col.id), col.id, false)));
          return node;
        },
      };
    });
  }

  function treeBlocks(rows) {
    return !rows.length ? [] : [{ key: 'tree', sig: base() + rows.map(r => r.sig + (pending.get(r.key) || '')).join('\n'),
      make: () => el('section', 'cb-tree', `<div class="cb-list">${listHTML(treeLines(rows), 'tree', true)}</div>`) }];
  }

  function cardBlocks() {
    return model.cards.slice(0, cardLimit).map(card => ({
      key: card.key,
      sig: base() + [card.tone, card.title, card.text, card.path, (card.files || []).join('|'), card.buttons.map(b => b.label + !!b.disabled).join()].join('~'),
      make: () => {
        const files = card.files?.length ? `<details class="cb-files"><summary>${esc(t('decide.which'))}</summary><ul>` +
          card.files.slice(0, 50).map(path => `<li title="${esc(path)}">${fileIcon(path)}<bdi>${esc(path)}</bdi></li>`).join('') +
          (card.files.length > 50 ? `<li>${esc(t('decide.andMore', { n: card.files.length - 50 }))}</li>` : '') + '</ul></details>' : '';
        return el('article', `cb-card ${card.tone}`, `<div class="cb-card-text"><strong>${esc(card.title)}</strong>` +
          (card.path ? `<span class="cb-path" title="${esc(card.path)}"><bdi>${esc(card.path)}</bdi></span>` : '') +
          `<p>${esc(card.text)}</p>${files}</div><div class="cb-card-acts">` + card.buttons.map((b, i) =>
          `<button data-card="${i}" data-focus="${esc(card.key + i)}" class="${b.accent ? 'accent' : ''}" title="${esc(b.title || '')}"${b.disabled ? ' disabled' : ''}>${esc(b.label)}</button>`).join('') + '</div>');
      },
    }));
  }

  // ---- The chosen file -----------------------------------------------------
  function explain(row) {
    const l = row.lock, who = row.person?.name || '';
    const notes = [];
    if (row.kind === 'other') {
      const lines = l.mode === 'lite' && allRanges(l.regions);
      notes.push(l.phase === 'committed' ? t('inspect.committed', { who })
        : lines && lines !== 'whole' ? t('inspect.lines', { who, lines }) : t('inspect.whole', { who }));
      if (l.stale) notes.push(t('inspect.stale'));
      else if (row.person.away) notes.push(t('inspect.away', { who, when: row.person.lastSeen ? ago(row.person.lastSeen) : t('handoff.neverSeen') }));
      if (row.queued) notes.push(t('inspect.queued'));
    } else if (row.kind === 'mine') {
      notes.push(l.publicationPending ? t('inspect.pending')
        : l.granted && model.behind > 0 ? t('inspect.granted')
          : l.unmergedOn === 'stash' ? t('coord.inStash')
            : l.unmergedOn ? t('inspect.unmerged', { branch: l.unmergedOn, shared: model.branch }) : t('inspect.mine'));
      if (row.waiters.length) notes.push(t('inspect.waiters', { who: row.waiters.map(w => act.name(w.owner)).join(', ') }));
    } else notes.push(l.requiresPull ? t('coord.receiveFirst') : l.ready ? t('decide.readyText')
      : t('inspect.waiting', { who: who || '—', n: l.position || 1 }));
    return notes.join(' ');
  }
  function inspectButtons(row) {
    if (row.kind === 'mine') return [
      ...(row.lock.granted && model.behind > 0 ? [{ label: t('decide.pull'), accent: true, run: act.pull }] : []),
      { label: t('inspect.give'), accent: true, run: () => act.handoff(row) },
      { label: t('inspect.reveal'), run: () => act.reveal(row.path) },
      { label: t('inspect.release'), title: t('inspect.releaseTip'), run: () => act.release(row.paths) }];
    const wait = row.kind === 'wait' || row.queued ? { label: t('menu.leaveQueue'), run: () => act.leave(row.paths) }
      : { label: t('decide.wait'), title: t('inspect.waitTip'), accent: true, run: () => act.wait(row.paths) };
    if (row.kind === 'wait') return [wait];
    // Committed work is already part of their history and reaches the server with their next
    // push. Taking the file away cannot undo that; it would only hide the conflict.
    return [wait, { label: t('decide.compare'), run: () => act.compare(row) }, ...(row.lock.phase === 'committed' ? [] : [
      { label: t('inspect.take'), title: t('inspect.takeTip'), danger: true, run: () => act.force(row, true) },
      { label: t('inspect.free'), title: t('inspect.freeTip'), danger: true, run: () => act.force(row, false) }])];
  }
  function paintInspector() {
    const host = $('coord-inspect'), row = byKey.get(selected);
    host.classList.toggle('hidden', !row);
    if (!row) { patch(host, []); return; }
    const wait = pending.get(row.key), buttons = inspectButtons(row), text = wait || explain(row);
    patch(host, [{ key: 'inspect', sig: base() + row.sig + text + buttons.map(b => b.label).join(), make: () =>
      el('div', 'cb-inspect-in', `<div class="cb-inspect-text"><strong>${fileIcon(row.path)}<span>${esc(row.name)}</span></strong>` +
        `<span class="cb-path" title="${esc(row.path)}"><bdi>${esc(row.path)}</bdi></span><p>${esc(text)}</p></div><div class="cb-card-acts">` +
        buttons.map((b, i) => `<button data-inspect="${i}" data-focus="inspect${i}" class="${b.accent ? 'accent' : b.danger ? 'danger' : ''}" title="${esc(b.title || '')}"${wait ? ' disabled' : ''}>${esc(b.label)}</button>`).join('') +
        `<button class="cb-close" data-inspect="close" aria-label="${esc(t('common.close'))}" title="${esc(t('common.close'))}">×</button></div>`) }]);
  }

  // ---- Painting ------------------------------------------------------------
  function paint() {
    wire();
    const shown = query ? model.rows.filter(row => row.find.includes(query)) : model.rows;
    const main = $('coord-main'), decide = $('coord-decide');
    decide.classList.toggle('hidden', !model.cards.length);
    $('coord-decide-count').textContent = model.cards.length > 1 ? String(model.cards.length) : '';
    patch($('coord-decide-list'), cardBlocks());
    const rest = model.cards.length - cardLimit;
    $('coord-decide-more').classList.toggle('hidden', rest <= 0);
    $('coord-decide-more').textContent = t('board.more', { n: rest });
    main.classList.toggle('cb-board', view === 'board'); main.classList.toggle('cb-as-tree', view === 'tree');
    const blocks = view === 'tree' ? treeBlocks(shown) : boardBlocks(shown);
    patch(main, blocks.length ? blocks : [{ key: 'empty', sig: base() + model.rows.length, make: () =>
      el('p', 'cb-empty', esc(t(model.rows.length ? 'team.noResults' : 'board.empty'))) }]);
    // Nobody disappears: a teammate without files is still somebody to hand a file to.
    const busyPeople = new Set(model.rows.filter(r => r.person && r.kind === 'other').map(r => r.person.id));
    const idle = model.people.filter(p => !p.self && !busyPeople.has(p.id));
    $('coord-idle').classList.toggle('hidden', !idle.length);
    patch($('coord-idle-list'), idle.map(p => ({ key: p.id, sig: base() + p.name + p.sig, tick: seenTick(p), make: () => {
      const node = el('li', 'cb-person', `<span class="lp"><span class="lock-name">${esc(p.name)}</span><span class="seen"></span></span>`);
      node.dataset.person = p.owner; decorate(node, p); return node;
    } })));
    const button = $('coord-view');
    button.textContent = t(view === 'board' ? 'board.toTree' : 'board.toBoard');
    button.title = t(view === 'board' ? 'board.toTreeTip' : 'board.toBoardTip');
    paintInspector();
  }

  function render(input) {
    if (input.repo !== model.repo) { folded.clear(); limits.clear(); pending.clear(); selected = ''; cardLimit = CARDS; }
    model = { ...model, repo: input.repo };
    model = build(input);
    byKey = new Map(model.rows.map(row => [row.key, row]));
    cardByKey = new Map(model.cards.map(card => [card.key, card]));
    if (selected && !byKey.has(selected)) selected = '';
    paint();
  }
  function select(key) {
    selected = selected === key ? '' : key;
    for (const node of $('coord-main').querySelectorAll('.cb-row')) node.classList.toggle('selected', node.dataset.row === selected);
    paintInspector();
  }
  /** Show on the row itself that the server is being asked; null clears it. */
  function busy(keys, text) {
    for (const key of keys) if (text) pending.set(key, text); else pending.delete(key);
    paint();
  }

  // ---- Input: one set of listeners for the whole panel ----------------------
  function wire() {
    if (wired) return;
    wired = true;
    const root = $('coord-body');
    root.addEventListener('click', event => {
      const hit = event.target.closest('[data-card],[data-fold],[data-more],[data-all],[data-row]');
      if (!hit) return;
      const d = hit.dataset;
      if (d.card !== undefined) cardByKey.get(hit.closest('[data-block]').dataset.block)?.buttons[Number(d.card)]?.run?.();
      else if (d.fold !== undefined) { folded.set(d.fold, hit.getAttribute('aria-expanded') !== 'true'); revision++; paint(); }
      else if (d.more !== undefined) { limits.set(d.more, (limits.get(d.more) || LINES) + MORE); revision++; paint(); }
      else if (d.all !== undefined) act.all(d.all, model.rows.filter(r => r.kind !== 'wait' && r.person.id === d.all));
      else select(d.row);
    });
    root.addEventListener('dblclick', event => {
      const row = byKey.get(event.target.closest('[data-row]')?.dataset.row);
      if (row) { if (row.kind === 'other') act.compare(row); else act.reveal(row.path); }
    });
    root.addEventListener('keydown', event => {
      const at = event.target.closest('[data-row],[data-fold]'); if (!at) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const all = [...root.querySelectorAll('[data-row],[data-fold]')];
        all[all.indexOf(at) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus(); event.preventDefault();
      } else if (at.dataset.row !== undefined && (event.key === 'Enter' || event.key === ' ')) { select(at.dataset.row); event.preventDefault(); }
    });
    // Handing over: drag your file onto a teammate. The usual dialog still asks before sending.
    const target = event => dragging && event.target.closest?.('[data-person]');
    const mark = node => { for (const x of root.querySelectorAll('.cb-drop')) if (x !== node) x.classList.remove('cb-drop'); node?.classList.add('cb-drop'); };
    root.addEventListener('dragstart', event => {
      dragging = byKey.get(event.target.closest?.('[data-row]')?.dataset.row) || null;
      if (dragging?.kind !== 'mine') { dragging = null; return; }
      event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', dragging.path);
      root.classList.add('cb-dragging');
    });
    root.addEventListener('dragover', event => { const node = target(event); mark(node); if (node) event.preventDefault(); });
    root.addEventListener('drop', event => {
      const node = target(event), row = dragging; if (!node) return;
      event.preventDefault(); act.handoff(row, node.dataset.person);
    });
    root.addEventListener('dragend', () => { dragging = null; mark(null); root.classList.remove('cb-dragging'); });
    $('coord-inspect').addEventListener('click', event => {
      const which = event.target.closest('[data-inspect]')?.dataset.inspect; if (which === undefined) return;
      if (which === 'close') select(selected); else inspectButtons(byKey.get(selected))[Number(which)]?.run();
    });
    $('coord-search').oninput = event => { query = event.target.value.trim().toLocaleLowerCase(); limits.clear(); paint(); };
    $('coord-view').onclick = () => { view = view === 'board' ? 'tree' : 'board'; store(VIEW_KEY, view); paint(); };
    $('coord-decide-more').onclick = () => { cardLimit += MORE_CARDS; paint(); };
  }

  return { render, busy, select, repaint: () => { revision++; if (model.repo) paint(); }, painted: () => painted };
};
