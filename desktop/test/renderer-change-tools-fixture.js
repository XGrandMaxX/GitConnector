'use strict';
const drive = String.raw`(async () => {
  const saved = { repo: state.repo, overview: state.overview, selected: state.selected, filter: changeFilter,
    invoke, copyText, log: eventLog, paneStyle: document.querySelector('.pane-left').getAttribute('style'),
    termOpen: !$('term-panel').classList.contains('hidden'), logTabOpen };
  const out = {};
  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    state.repo = 'D:/filter-fixture'; state.selected = null;
    const all = ['src/A.cs', 'src/A.cs.meta', 'src/B.bsl', 'src/C.cpp', 'src/D.java', 'src/E.prefab', 'src/E.prefab.meta', 'src/F.png', 'src/F.png.meta', 'README.md'];
    state.overview = { status: {staged: all.map(path => ({path, code: 'M'})), unstaged: all.map(path => ({path, code: 'M'})), untracked: [], conflicted: []}, locks: {} };
    picked.unstaged.add('README.md');
    $('filters-unstaged').querySelector('[data-filter="code"]').click();
    out.code = visibleChangeFiles(false).join('|') === all.slice(0, 5).join('|') && filesUnder('src', false).length === 5;
    out.safeSelection = picked.unstaged.size === 0 && picked.staged.size === 0;
    out.counts = $('h-unstaged').textContent.includes('5/10') && $('h-staged').textContent.includes('5/10');
    out.buttons = $('filters-staged').querySelector('[data-filter="code"]').getAttribute('aria-pressed') === 'true' && $('btn-stage').textContent === t('filter.stageVisible');
    out.commitAll = !$('btn-commit').disabled && $('btn-commit').title === t('filter.commitAll');
    let staged = [], unstaged = [];
    invoke = async (channel, payload) => {
      if (channel === 'git:stage') { staged = payload.files; return {ok: false, stderr: 'fixture refusal'}; }
      if (channel === 'git:unstage') { unstaged = payload.files; return {ok: false, stderr: 'fixture refusal'}; }
      return saved.invoke(channel, payload);
    };
    await $('btn-stage').onclick(); await $('btn-unstage').onclick();
    out.bulkScope = staged.join('|') === all.slice(0, 5).join('|') && unstaged.join('|') === staged.join('|');
    invoke = saved.invoke;
    $('filters-staged').querySelector('[data-filter="images"]').click();
    out.images = visibleChangeFiles(false).join('|') === all.slice(7, 9).join('|');
    $('filters-unstaged').querySelector('[data-filter="assets"]').click();
    out.assets = visibleChangeFiles(false).join('|') === all.slice(5, 7).join('|');
    $('filters-unstaged').querySelector('[data-filter="all"]').click();
    out.reset = visibleChangeFiles(false).length === 10;
    const pane = document.querySelector('.pane-left');
    pane.style.cssText = 'width:300px;flex:0 0 300px';
    out.layout = [...document.querySelectorAll('.change-head')].every(head => head.scrollWidth <= head.clientWidth + 1 && [...head.querySelectorAll('button')].every(button => button.getBoundingClientRect().width >= 26));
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
  check('filtered bulk actions and folder actions never include hidden files or old selection', out.bulkScope && out.safeSelection);
  check('filters have readable icons, synchronized selection, counts and honest Commit scope', out.layout && out.buttons && out.counts && out.commitAll);
  check('live operation timer formats minutes/hours and releases its interval when idle', out.live && out.timerCleanup && out.format);
  check('timeout creates one durable card and links to the exact highlighted console error', out.timeoutOnce && out.consoleLink);
  check('one-click Console and Log copying includes the exact error and repository', out.copyConsole && out.copyLog);
}
module.exports = {drive, verify};
