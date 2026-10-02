'use strict';

// Runs inside the real Electron renderer. Git is stubbed; geometry, scrolling,
// context menus, row actions, refresh and move highlights are the production code.
const drive = String.raw`(async () => {
  const tick = () => new Promise(resolve => setTimeout(resolve, 50));
  const saved = { repo: state.repo, view: state.view, overview: state.overview,
    selected: state.selected, highlight: appCfg.stageMoveHighlight, invoke };
  const visible = [...document.querySelectorAll('.view')].filter(el => !el.classList.contains('hidden'));
  const repo = 'D:/gitconnector-scroll-fixture';
  const out = {};
  const lists = [$('list-unstaged'), $('list-staged')];
  const positions = () => lists.map(el => Math.round(el.scrollTop));
  const same = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 1);
  const reposition = async () => {
    closeContextMenu();
    lists[0].scrollTop = lists[0].scrollHeight - lists[0].clientHeight - 400;
    lists[1].scrollTop = lists[1].scrollHeight - lists[1].clientHeight - 500;
    await tick(); await tick();
    return positions();
  };
  const visibleRow = list => {
    const bounds = list.getBoundingClientRect();
    for (let y = bounds.top + 12; y < bounds.bottom - 8; y += 22) {
      const el = document.elementFromPoint(bounds.left + Math.min(140, bounds.width / 2), y);
      const row = el && el.closest('li[data-path]');
      if (row && row.parentElement === list) return row;
    }
    throw new Error('No visible file row in ' + list.id);
  };
  const rightClick = row => {
    const bounds = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      clientX: bounds.left + 100, clientY: bounds.top + 8 }));
  };
  const files = prefix => Array.from({ length: 1500 }, (_, i) => ({ code: 'M',
    path: 'Assets/' + prefix + '/Group' + String(Math.floor(i / 50)).padStart(2, '0') +
      '/File' + String(Math.floor(i / 2)).padStart(4, '0') + '.asset' + (i % 2 ? '.meta' : '') }));
  let model = { refsSig: 'scroll-test', locks: {}, branch: { branch: 'dev' },
    coordination: { initialized: false, mine: [], others: [], queue: [] },
    status: { unstaged: files('Working'), staged: files('Index'), untracked: [], conflicted: [] } };
  let mutations = 0;
  let detachedRows = 0;
  const observer = new MutationObserver(records => {
    for (const record of records) detachedRows += record.removedNodes.length;
  });
  try {
    clearPicked(); clearStageMoveHighlights();
    closeFileEditorSurface();
    state.repo = repo; state.view = 'changes'; state.selected = null; state.overview = model;
    for (const el of document.querySelectorAll('.view')) el.classList.toggle('hidden', el.id !== 'view-changes');
    cacheModel(repo, { overview: model });
    invoke = async (channel, payload) => {
      if (payload && payload.repo === repo) {
        if (channel === 'repo:overview' || channel === 'repo:localOverview') return model;
        if (channel === 'git:statusAndBranch') return {status: model.status, branch: model.branch};
        if (channel === 'git:stage' || channel === 'git:unstage') {
          const toStage = channel === 'git:stage';
          const from = toStage ? 'unstaged' : 'staged', to = toStage ? 'staged' : 'unstaged';
          const wanted = new Set(payload.files);
          const moved = model.status[from].filter(file => wanted.has(file.path));
          model = { ...model, status: { ...model.status,
            [from]: model.status[from].filter(file => !wanted.has(file.path)),
            [to]: [...model.status[to], ...moved] } };
          mutations++;
          return { ok: true, staged: moved.length, blocked: [] };
        }
      }
      return saved.invoke(channel, payload);
    };
    renderChanges(); await tick();
    for (const list of lists) observer.observe(list, { childList: true });
    let before = await reposition();
    out.largeScrollableLists = before.every(value => value > 10000) && lists.every(el => el.clientHeight > 40);
    visibleRow(lists[0]).click(); await tick(); await tick();
    out.leftClick = { before, after: positions(), detachedRows };

    for (const [index, name] of [[0, 'stage'], [1, 'unstage']]) {
      clearPicked(); before = await reposition();
      const row = visibleRow(lists[index]);
      const file = row.dataset.path;
      detachedRows = 0;
      const scrollEvents = [];
      const traceScroll = event => { if (scrollEvents.length < 10) scrollEvents.push(event.target.id || event.target.nodeName); };
      document.addEventListener('scroll', traceScroll, true);
      rightClick(row); await tick(); await tick();
      document.removeEventListener('scroll', traceScroll, true);
      out[name + 'Menu'] = { before, after: positions(),
        visible: !$('ctx-menu').classList.contains('hidden'), scrollEvents, detachedRows };
      // The action must genuinely run; no passing a geometry assertion over a no-op.
      const previousMutations = mutations;
      $('ctx-menu').querySelector('.ctx-item').click();
      for (let i = 0; i < 20 && (mutations === previousMutations || refreshBusy); i++) await tick();
      await tick(); await tick();
      out[name + 'Move'] = { before, after: positions(), called: mutations === previousMutations + 1,
        moved: model.status[index === 0 ? 'staged' : 'unstaged'].some(item => item.path === file), detachedRows };
    }
    out.middleMenus = true;
    for (const list of lists) {
      closeContextMenu(); clearPicked();
      lists[0].scrollTop = 14000; lists[1].scrollTop = 17000;
      await tick(); await tick();
      before = positions(); detachedRows = 0;
      rightClick(visibleRow(list)); await tick(); await tick();
      out.middleMenus = out.middleMenus && same(before, positions()) &&
        !$('ctx-menu').classList.contains('hidden') && detachedRows === 0;
    }
    lists[1].scrollTop += 25;
    // Hidden Electron windows may defer native scroll delivery. Deliver the
    // event deterministically after actually changing the scroll offset.
    lists[1].dispatchEvent(new Event('scroll'));
    await tick(); await tick();
    out.realScrollClosesMenu = $('ctx-menu').classList.contains('hidden') && !$('ctx-menu')._changeScroll;
    before = await reposition();
    for (let i = 0; i < 8; i++) { renderChanges(); await tick(); }
    out.background = { before, after: positions() };
    // No animation is needed to retain the scroll position, including double-click.
    appCfg.stageMoveHighlight = false;
    before = await reposition();
    visibleRow(lists[0]).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await tick(); await tick(); await tick();
    out.noHighlight = { before, after: positions() };
    // If a source list empties it clamps to zero; the other pane must stay put.
    before = await reposition();
    model = { ...model, status: { ...model.status, unstaged: [] } };
    state.overview = model; renderChanges(); await tick();
    out.emptied = lists[0].scrollTop === 0 && Math.abs(lists[1].scrollTop - before[1]) <= 1;
    out.stable = ['leftClick', 'stageMenu', 'unstageMenu', 'stageMove', 'unstageMove', 'background', 'noHighlight']
      .every(name => same(out[name].before, out[name].after));
    return out;
  } finally {
    observer.disconnect();
    invoke = saved.invoke;
    closeContextMenu(); clearStageMoveHighlights(); clearPicked();
    state.repo = saved.repo; state.view = saved.view; state.overview = saved.overview; state.selected = saved.selected;
    appCfg.stageMoveHighlight = saved.highlight;
    repoModels.delete(repo);
    for (const el of document.querySelectorAll('.view')) el.classList.toggle('hidden', !visible.includes(el));
    if (state.overview) renderChanges();
    document.querySelectorAll('#toast-stack .toast').forEach(dismissToast);
  }
})()`;

function verify(check, out) {
  const stable = name => out[name].before.every((value, i) => Math.abs(value - out[name].after[i]) <= 1);
  check('scroll fixture has 3,000 rows across two independently scrolled lists', out.largeScrollableLists);
  check('ordinary left click keeps attached rows and both scroll positions',
    stable('leftClick') && out.leftClick.detachedRows === 0, JSON.stringify(out.leftClick));
  for (const name of ['stage', 'unstage']) {
    check(`${name} context menu stays open without scrolling either list`,
      stable(name + 'Menu') && out[name + 'Menu'].visible && out[name + 'Menu'].detachedRows === 0, JSON.stringify(out[name + 'Menu']));
    check(`${name} menu action moves the file without resetting either scrollbar`,
      stable(name + 'Move') && out[name + 'Move'].called && out[name + 'Move'].moved && out[name + 'Move'].detachedRows < 100,
      JSON.stringify(out[name + 'Move']));
  }
  check('repeated background tree paints retain both scroll positions', stable('background'), JSON.stringify(out.background));
  check('context menus also remain stable in the middle of both long lists', out.middleMenus);
  check('actual scrolling dismisses the context menu and releases its snapshot', out.realScrollClosesMenu);
  check('double-click Stage retains scroll with highlighting disabled', stable('noHighlight'), JSON.stringify(out.noHighlight));
  check('emptying one change list clamps only that pane', out.emptied);
}

module.exports = { drive, verify };
