'use strict';
const drive = String.raw`(async () => {
  const saved = { repo: state.repo, overview: state.overview, selected: state.selected, filter: changeFilter,
    invoke, copyText, log: eventLog, paneStyle: document.querySelector('.pane-left').getAttribute('style'),
    termOpen: !$('term-panel').classList.contains('hidden'), logTabOpen, view: state.view,
    mode: appCfg.offlineMode, language: window.i18n.getLanguage(), theme: document.documentElement.getAttribute('data-theme'),
    scale: document.documentElement.style.getPropertyValue('--fs'), subject: $('commit-subject').value, body: $('commit-msg').value, amend: $('amend').checked };
  const out = {};
  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    state.repo = 'D:/filter-fixture'; state.selected = null; setView('changes');
    const all = ['src/A.cs', 'src/A.cs.meta', 'src/B.bsl', 'src/C.cpp', 'src/D.java', 'src/E.prefab', 'src/E.prefab.meta', 'src/F.png', 'src/F.png.meta', 'README.md'];
    state.overview = { status: {staged: all.map(path => ({path, code: 'M'})), unstaged: all.map(path => ({path, code: 'M'})), untracked: [], conflicted: []}, locks: {} };
    picked.unstaged.add('README.md');
    $('filters-unstaged').querySelector('[data-filter="code"]').click();
    out.code = visibleChangeFiles(false).join('|') === all.slice(0, 5).join('|') && filesUnder('src', false).length === 5;
    out.safeSelection = picked.unstaged.size === 0 && picked.staged.size === 0;
    out.counts = $('h-unstaged').textContent.includes('5/10') && $('h-staged').textContent.includes('5/10');
    out.buttons = $('filters-staged').querySelector('[data-filter="code"]').getAttribute('aria-pressed') === 'true' && $('btn-stage').textContent === t('ui.stageAll') && $('btn-unstage').textContent === t('ui.unstageAll');
    out.commitAll = !$('btn-commit').disabled && $('btn-commit').title === t('filter.commitAll');
    let staged = [], unstaged = [];
    invoke = async (channel, payload) => {
      if (channel === 'git:stage') { staged = payload.files; return {ok: false, stderr: 'fixture refusal'}; }
      if (channel === 'git:unstage') { unstaged = payload.files; return {ok: false, stderr: 'fixture refusal'}; }
      return saved.invoke(channel, payload);
    };
    picked.unstaged.add('src/A.cs'); picked.staged.add('src/A.cs');
    paintChangeActionLabels();
    out.buttons = out.buttons && $('btn-stage').textContent === t('ui.stageAll') && $('btn-unstage').textContent === t('ui.unstageAll');
    await $('btn-stage').onclick(); await $('btn-unstage').onclick();
    out.bulkScope = staged.join('|') === all.join('|') && unstaged.join('|') === staged.join('|');
    invoke = saved.invoke;
    $('filters-staged').querySelector('[data-filter="images"]').click();
    out.images = visibleChangeFiles(false).join('|') === all.slice(7, 9).join('|');
    $('filters-unstaged').querySelector('[data-filter="assets"]').click();
    out.assets = visibleChangeFiles(false).join('|') === all.slice(5, 7).join('|');
    $('filters-unstaged').querySelector('[data-filter="all"]').click();
    out.reset = visibleChangeFiles(false).length === 10;
    const pane = document.querySelector('.pane-left');
    const root = document.documentElement;
    const heads = [...document.querySelectorAll('.change-head')];
    const geometry = () => JSON.stringify([...heads, ...heads.flatMap(head => [...head.querySelectorAll('button')]), $('btn-commit')].map(el => {
      const r = el.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(v => Math.round(v * 10));
    }));
    out.layout = out.stableLayout = true;
    for (const theme of ['dark', 'light']) for (const lang of ['ru', 'en']) for (const scale of [0.7, 0.9, 1.3]) for (const width of [300, 350, 500, 700]) {
      root.setAttribute('data-theme', theme); root.style.setProperty('--fs', String(scale));
      window.i18n.setLanguage(lang); pane.style.cssText = 'width:' + width + 'px;flex:0 0 ' + width + 'px';
      changeFilter = 'all'; clearPicked(); renderChanges();
      const before = geometry();
      for (const filter of ['code', 'assets', 'images', 'all']) {
        changeFilter = filter; clearPicked(); paintChangeFilters(); renderChanges();
        out.stableLayout = out.stableLayout && before === geometry();
        out.layout = out.layout && heads.every(head => head.scrollWidth <= head.clientWidth + 1 && [...head.querySelectorAll('.filter-btn')].every(button => {
          const r = button.getBoundingClientRect(), icon = button.querySelector('svg').getBoundingClientRect();
          return Math.abs(r.width - 22.95) < 0.1 && Math.abs(r.height - 22.1) < 0.1 && Math.abs(icon.width - 15.3) < 0.1;
        }));
      }
      picked.unstaged.add('src/A.cs'); picked.staged.add('src/A.cs'); renderChanges();
      out.stableLayout = out.stableLayout && before === geometry();
    }
    clearPicked(); root.setAttribute('data-theme', saved.theme); root.style.setProperty('--fs', saved.scale || '1');
    window.i18n.setLanguage('ru'); renderChanges();
    // Completion cards keep the exact command's duration, including after language changes.
    [...$('toast-stack').children].forEach(dismissToast);
    const card = toastCompleted(t('git.pulled'), {durationMs: 62000}, null, {messageKey: 'git.pulled'});
    const longCard = toastCompleted('Long fixture', {durationMs: 6110000});
    out.completedFormat = card.textContent.includes('Pull завершён · 1м 2с') && longCard.textContent.includes('1ч 41м 50с');
    window.i18n.setLanguage('en'); refreshToastLanguage();
    out.languageDuration = card.textContent.includes('Pulled · 1m 2s') && longCard.textContent.includes('1h 41m 50s');
    window.i18n.setLanguage('ru'); refreshToastLanguage();
    const quick = toastCompleted(t('git.fetched'), {durationMs: 0}, null, {messageKey: 'git.fetched'});
    out.quick = quick.textContent.includes(' · <1с');
    // Hide all team controls and reject a late radar response, not just its visible tab.
    appCfg.offlineMode = false; applyCoordinationMode();
    const coordinationNav = document.querySelector('.nav-item[data-view="coord"]');
    out.online = !$('btn-radar').classList.contains('hidden') && !coordinationNav.classList.contains('hidden') && [...document.querySelectorAll('[data-act="sync"]')].every(button => !button.classList.contains('hidden'));
    let radarCalls = 0, resolveRadar;
    invoke = async (channel, payload) => {
      if (channel === 'repos:radar') { radarCalls++; return new Promise(resolve => { resolveRadar = resolve; }); }
      return saved.invoke(channel, payload);
    };
    const savedRepos = state.repos; state.repos = [{path: state.repo, name: 'Demo'}];
    const pendingRadar = loadTeamRadar(true); state.view = 'radar';
    appCfg.offlineMode = true; applyCoordinationMode();
    resolveRadar([{repo: state.repo}]); await pendingRadar; await loadTeamRadar(true); setView('radar'); state.repos = savedRepos;
    out.offline = $('btn-radar').classList.contains('hidden') && coordinationNav.classList.contains('hidden') && [...document.querySelectorAll('[data-act="sync"]')].every(button => button.classList.contains('hidden')) && radarCalls === 1 && radarSnapshot === null && state.view === 'changes';
    setView('coord'); out.offlineCoordNavigation = state.view === 'changes' && $('view-coord').classList.contains('hidden');
    state.view = 'coord'; applyCoordinationMode(); out.leavesOpenCoordination = state.view === 'changes';
    invoke = saved.invoke;
    // These are the real UI handlers through the test preload, not calls to the toast helper.
    const timed = key => [...$('toast-stack').children].some(box => box._messageKey === key && Number.isFinite(box._durationMs) && box.textContent.includes(' · '));
    [...$('toast-stack').children].forEach(dismissToast);
    await runFetch({repo: state.repo, remote: 'origin'}); out.fetchTimed = timed('git.fetched');
    await runPullRequest({repo: state.repo, remote: 'origin', branch: 'dev', stash: false, rebase: false}); out.pullTimed = timed('git.pulled');
    await openPushDialog(); $('push-mr').checked = false; window.probe.setPushResult({ok: true});
    const syncBefore = window.probe.syncCalls(); await doPush(); out.pushTimed = timed('git.pushed');
    out.offlinePush = window.probe.syncCalls() === syncBefore;
    window.probe.setStatusAndBranch({status: {staged: [], unstaged: [], untracked: [], conflicted: []}, branch: {branch: 'dev', ahead: 1}});
    $('commit-subject').value = 'duration fixture'; $('commit-msg').value = ''; $('amend').checked = false;
    await doCommit(); out.commitTimed = timed('git.committed'); await tick(30);
    window.probe.setStageDelay(1100);
    const pending = saved.invoke('git:stage', {repo: state.repo, files: ['src/A.cs']});
    out.live = !$('sb-operation').classList.contains('hidden') && $('sb-operation').textContent.includes('stage');
    await pending;
    window.probe.setStageDelay(0);
    out.timerCleanup = activeOperations.size === 0 && operationTicker === null && $('sb-operation').textContent.includes(formatDuration(1100));
    window.probe.setStageResult({ok: false, timedOut: true, stderr: 'exact timeout diagnostic ABC123'});
    [...$('toast-stack').children].forEach(dismissToast);
    const failed = await saved.invoke('git:stage', {repo: state.repo, files: ['src/A.cs']});
    showGitFailure(failed);
    const boxes = [...$('toast-stack').children];
    out.timeoutOnce = boxes.length === 1 && boxes[0].dataset.toastCritical === '1' && !!boxes[0]._dismissTimer;
    boxes[0].querySelector('.toast-action').click(); await tick(20);
    out.consoleLink = !$('term-panel').classList.contains('hidden') && !logTabOpen && $('term-out').querySelector('.term-diagnostic').textContent.includes('ABC123');
    let copied = '';
    copyText = text => { copied = text; };
    $('term-copy').click();
    out.copyConsole = copied.includes('ABC123') && copied.includes(state.repo);
    showLogTab(true); $('term-copy').click();
    out.copyLog = copied.includes('ABC123') && copied.includes(state.repo);
    out.format = formatDuration(62000) === '1' + t('duration.m') + ' 2' + t('duration.s') && formatDuration(6110000).startsWith('1' + t('duration.h'));
  } finally {
    window.probe.setStageDelay(0); window.probe.setStageResult({ok: true, staged: 1, blocked: []});
    clearTimeout(operationHideTimer); $('sb-operation').classList.add('hidden');
    invoke = saved.invoke; copyText = saved.copyText; eventLog = saved.log;
    state.repo = saved.repo; state.overview = saved.overview; state.selected = saved.selected;
    appCfg.offlineMode = saved.mode; state.view = saved.view; applyCoordinationMode();
    document.documentElement.setAttribute('data-theme', saved.theme);
    if (saved.scale) document.documentElement.style.setProperty('--fs', saved.scale); else document.documentElement.style.removeProperty('--fs');
    window.i18n.setLanguage(saved.language); refreshToastLanguage();
    $('commit-subject').value = saved.subject; $('commit-msg').value = saved.body; $('amend').checked = saved.amend;
    changeFilter = saved.filter; clearPicked(); paintChangeFilters();
    const pane = document.querySelector('.pane-left');
    if (saved.paneStyle === null) pane.removeAttribute('style'); else pane.setAttribute('style', saved.paneStyle);
    if (state.overview) renderChanges();
    [...$('toast-stack').children].forEach(dismissToast);
    toggleTerminal(saved.termOpen); showLogTab(saved.logTabOpen);
  }
  return out;
})()`;
function verify(check, out) {
  check('type filters include C#, 1C, C++, Java and Unity companion metadata', out.code && out.images && out.assets && out.reset, JSON.stringify(out));
  check('header actions always include the entire list regardless of filter or selection; folder actions respect the filter', out.bulkScope && out.safeSelection && out.code);
  check('filters have readable icons, synchronized selection, counts and honest Commit scope', out.layout && out.buttons && out.counts && out.commitAll);
  check('filter and Stage/Unstage toolbar geometry stays fixed across widths, languages, themes and font sizes', out.stableLayout, JSON.stringify(out));
  check('completion duration formats subsecond, minutes and hours and survives language changes', out.completedFormat && out.languageDuration && out.quick);
  check('real Fetch/Pull/Push/Commit completion handlers show their own measured duration', out.fetchTimed && out.pullTimed && out.pushTimed && out.commitTimed, JSON.stringify(out));
  check('offline hides Sync, Radar and Coordination and ignores late radar results; online restores them', out.offline && out.online && out.offlinePush && out.offlineCoordNavigation && out.leavesOpenCoordination, JSON.stringify(out));
  check('live operation timer formats minutes/hours and releases its interval when idle', out.live && out.timerCleanup && out.format);
  check('timeout creates one durable card and links to the exact highlighted console error', out.timeoutOnce && out.consoleLink);
  check('one-click Console and Log copying includes the exact error and repository', out.copyConsole && out.copyLog);
}
module.exports = {drive, verify};
