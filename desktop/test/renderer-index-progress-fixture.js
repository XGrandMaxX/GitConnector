'use strict';
const drive = String.raw`(async () => {
  const saved = {repo: state.repo, overview: state.overview, selected: state.selected, filter: changeFilter,
    view: state.view, language: window.i18n.getLanguage(), paneStyle: document.querySelector('.pane-left').getAttribute('style')};
  const out = {}, tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  try {
    state.repo = 'D:/index-progress-fixture'; state.selected = null; changeFilter = 'all'; clearPicked(); setView('changes');
    window.i18n.setLanguage('ru');
    state.overview = {status: {staged: [{path: 'a.cs', code: 'M'}], unstaged: [{path: 'b.cs', code: 'M'}], untracked: [], conflicted: []}, locks: {}};
    renderChanges();
    const bar = $('progress');
    const geometry = () => JSON.stringify(['grp-unstaged','grp-staged','list-unstaged','list-staged','btn-stage','btn-unstage','btn-commit'].map(id => {
      const r = $(id).getBoundingClientRect(); return [r.x,r.y,r.width,r.height];
    }));
    const before = geometry();
    const headings = [$('h-unstaged').textContent,$('h-staged').textContent].join('|');
    out.single = bar.getAttribute('role') === 'status' && !document.querySelector('[role="progressbar"]') &&
      !document.querySelector('.index-progress') && !$('progress-fill') && bar.querySelectorAll('.bar').length === 1;
    const stripe = bar.querySelector('.bar');
    setBusy(true); out.genericBusy = bar.classList.contains('active') && before === geometry(); setBusy(false);
    window.probe.setStageDelay(1300);
    const pending = invoke('git:stage', {repo: state.repo, files: ['b.cs']});
    const op = [...activeOperations.values()].find(x => x.channel === 'git:stage' && x.repo === state.repo);
    out.started = bar.classList.contains('active') && bar.getAttribute('aria-valuenow') === null && $('btn-stage').disabled && $('btn-unstage').disabled;
    await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id + 999, phase: 'prepare', completed: 256, total: 512});
    out.wrongId = !op.bulk;
    await window.probe.emit('git:stageProgress', {repo: 'D:/wrong', progressId: op.id, phase: 'prepare', completed: 256, total: 512});
    out.wrongRepo = !op.bulk;
    await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id, phase: 'prepare', completed: 256, total: 512});
    out.exact = bar.getAttribute('aria-valuenow') === null && stripe.style.transform === '' && $('sb-operation').textContent.includes('256/512');
    out.stable = before === geometry() && headings === [$('h-unstaged').textContent,$('h-staged').textContent].join('|');
    const initialAnimation = stripe.getAnimations()[0];
    await tick(100);
    await window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:384,total:512});
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const style = getComputedStyle(stripe), animation = stripe.getAnimations()[0];
    out.original = reducedMotion ? !animation && style.animationName === 'none' :
      style.animationName === 'prog' && style.animationDuration === '1.1s' && style.animationIterationCount === 'infinite' &&
      animation === initialAnimation && Math.abs(stripe.getBoundingClientRect().width/bar.getBoundingClientRect().width-.32)<.001;
    await window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:128,total:512});
    out.noRewind = $('sb-operation').textContent.includes('384/512');
    for (const phase of ['pack','index']) {
      await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id, phase, completed: 512, total: 512});
      out.unknown = (out.unknown ?? true) && bar.className === 'progress active' && bar.getAttribute('aria-valuenow') === null && stripe.style.transform === '';
    }
    await window.probe.emit('git:stageProgress',{repo:state.repo,progressId:op.id,phase:'prepare',completed:256,total:512});
    out.noRewind = out.noRewind && op.bulk.phase === 'index';
    await pending;
    out.done = bar.className === 'progress' && bar.getAttribute('aria-hidden') === 'true' && !$('btn-stage').disabled &&
      /^stage · \d+с$/.test($('sb-operation').textContent);
    out.stable = out.stable && before === geometry();
    await tick(30); out.hidden = bar.getAttribute('aria-hidden') === 'true';
    window.probe.setUnstageDelay(150);
    const unstaging = invoke('git:unstage', {repo: state.repo, files: ['a.cs']});
    out.unstage = bar.classList.contains('active') && bar.getAttribute('aria-valuenow') === null;
    await unstaging; out.unstage = out.unstage && bar.getAttribute('aria-hidden') === 'true';
    window.probe.setStageResult({ok: false, stderr: 'progress fixture rejection'}); window.probe.setStageDelay(0);
    await invoke('git:stage', {repo: state.repo, files: ['b.cs']});
    out.failure = bar.getAttribute('aria-hidden') === 'true' && bar.getAttribute('aria-valuenow') === null;
    window.probe.setStageResult({ok: true, staged: 1, blocked: []}); window.probe.setStageDelay(150);
    const late = invoke('git:stage', {repo: state.repo, files: ['b.cs']});
    state.repo = 'D:/another-tab'; paintOperationTime();
    out.tab = bar.getAttribute('aria-hidden') === 'true';
    await late; out.tab = out.tab && bar.getAttribute('aria-hidden') === 'true';
    out.cleanup = activeOperations.size === 0 && operationTicker === null;
  } finally {
    window.probe.setStageDelay(0); window.probe.setUnstageDelay(0); window.probe.setStageResult({ok: true, staged: 1, blocked: []});
    clearTimeout(operationHideTimer); $('sb-operation').classList.add('hidden');
    state.repo = saved.repo; state.overview = saved.overview; state.selected = saved.selected; state.view = saved.view;
    changeFilter = saved.filter; clearPicked(); window.i18n.setLanguage(saved.language); paintChangeFilters(); renderChanges();
    const pane = document.querySelector('.pane-left');
    if (saved.paneStyle === null) pane.removeAttribute('style'); else pane.setAttribute('style', saved.paneStyle);
  }
  return out;
})()`;
function verify(check, out) {
  check('busy work and Stage/Unstage use ONE original activity indicator and disable conflicting actions', out.single && out.genericBusy && out.started && out.unstage, JSON.stringify(out));
  check('phase counts correlate the exact request and repo, stay in status text, and never produce a filling percentage', out.wrongId && out.wrongRepo && out.exact && out.unknown, JSON.stringify(out));
  check('the original animation does not restart with counter updates; old counters/phases cannot rewind status text', out.original && out.noRewind, JSON.stringify(out));
  check('file viewports, headings and Commit remain stationary when activity starts and ends', out.stable, JSON.stringify(out));
  check('completion retains its timer text and immediately stops the indicator, including errors or tab switching', out.done && out.hidden && out.failure && out.tab && out.cleanup, JSON.stringify(out));
}
const capture = String.raw`(() => {
  closeSettings(); setView('changes'); $('empty').classList.add('hidden'); applyLanguage('ru');
  state.repo = 'D:/Projects/DemoGame'; state.selected = null; changeFilter = 'all'; clearPicked();
  state.overview = {status: {staged: [], unstaged: Array.from({length:159}, (_,i) => ({path:'Assets/_Project/Develop/Scripts/Gameplay/Script'+i+'.cs',code:'M'})), untracked: [], conflicted: []}, locks: {}};
  renderChanges(); window.probe.setStageDelay(2500);
  window.progressCapture = invoke('git:stage', {repo: state.repo, files: ['example.cs']});
  const op = [...activeOperations.values()].find(x => x.channel === 'git:stage' && x.repo === state.repo);
  return window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:101,total:159});
})()`;
module.exports = {drive, verify, capture};
