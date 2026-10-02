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
    out.single = document.querySelectorAll('[role="progressbar"]').length === 1 && !document.querySelector('.index-progress');
    setBusy(true); out.genericBusy = bar.classList.contains('waiting') && before === geometry(); setBusy(false);
    window.probe.setStageDelay(1300);
    const pending = invoke('git:stage', {repo: state.repo, files: ['b.cs']});
    const op = [...activeOperations.values()].find(x => x.channel === 'git:stage' && x.repo === state.repo);
    out.started = bar.classList.contains('waiting') && bar.getAttribute('aria-valuenow') === null && $('btn-stage').disabled && $('btn-unstage').disabled;
    await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id + 999, phase: 'prepare', completed: 256, total: 512});
    out.wrongId = bar.getAttribute('aria-valuenow') === null;
    await window.probe.emit('git:stageProgress', {repo: 'D:/wrong', progressId: op.id, phase: 'prepare', completed: 256, total: 512});
    out.wrongRepo = bar.getAttribute('aria-valuenow') === null;
    await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id, phase: 'prepare', completed: 256, total: 512});
    out.exact = bar.getAttribute('aria-valuenow') === '50' && $('progress-fill').style.transform === 'scaleX(0.5)' && $('sb-operation').textContent.includes('256/512');
    out.stable = before === geometry() && headings === [$('h-unstaged').textContent,$('h-staged').textContent].join('|');
    await tick(500);
    await window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:384,total:512});
    // Hidden Electron windows suspend the compositor clock. Sample the actual CSS
    // transition at its midpoint rather than relying on a wall-clock/GPU frame race.
    const animation = $('progress-fill').getAnimations().find(x => x.transitionProperty === 'transform');
    if (animation) {animation.pause(); animation.currentTime = 225;}
    const fraction = new DOMMatrix(getComputedStyle($('progress-fill')).transform).a;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    out.smooth = (reducedMotion ? !animation && Math.abs(fraction-.75)<.001 :
      !!animation && animation.effect.getTiming().duration === 450 && fraction > .5 && fraction < .75) && getComputedStyle($('progress-fill')).animationName === 'none';
    if (animation) animation.finish();
    await window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:128,total:512});
    out.noRewind = bar.getAttribute('aria-valuenow') === '75' && $('sb-operation').textContent.includes('384/512');
    for (const phase of ['pack','index']) {
      await window.probe.emit('git:stageProgress', {repo: state.repo, progressId: op.id, phase, completed: 512, total: 512});
      out.unknown = (out.unknown ?? true) && bar.classList.contains('waiting') && bar.getAttribute('aria-valuenow') === null && $('progress-fill').style.transform === 'scaleX(0.75)';
    }
    await window.probe.emit('git:stageProgress',{repo:state.repo,progressId:op.id,phase:'prepare',completed:256,total:512});
    out.noRewind = out.noRewind && op.bulk.phase === 'index' && $('progress-fill').style.transform === 'scaleX(0.75)';
    await pending;
    out.done = bar.classList.contains('complete') && bar.getAttribute('aria-valuenow') === '100' && !$('btn-stage').disabled;
    out.stable = out.stable && before === geometry();
    await tick(1100); out.hidden = bar.getAttribute('aria-hidden') === 'true';
    window.probe.setUnstageDelay(150);
    const unstaging = invoke('git:unstage', {repo: state.repo, files: ['a.cs']});
    out.unstage = bar.classList.contains('waiting') && bar.getAttribute('aria-valuenow') === null;
    await unstaging; out.unstage = out.unstage && bar.classList.contains('complete');
    window.probe.setStageResult({ok: false, stderr: 'progress fixture rejection'}); window.probe.setStageDelay(0);
    await invoke('git:stage', {repo: state.repo, files: ['b.cs']});
    out.failure = bar.classList.contains('failed') && bar.getAttribute('aria-valuenow') === null;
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
  check('all busy work and real Stage/Unstage handlers share ONE top rail and disable conflicting header actions', out.single && out.genericBusy && out.started && out.unstage, JSON.stringify(out));
  check('Stage progress correlates the exact request and repo, with real preparation counts and no fake Git percentages', out.wrongId && out.wrongRepo && out.exact && out.unknown, JSON.stringify(out));
  check('the slider fills smoothly between real counter updates; old counters/phases cannot rewind it', out.smooth && out.noRewind, JSON.stringify(out));
  check('the shared progress rail keeps both file viewports, headings and Commit geometry stationary', out.stable, JSON.stringify(out));
  check('progress turns green only on success, red on failure, and clears after completion or tab switching', out.done && out.hidden && out.failure && out.tab && out.cleanup, JSON.stringify(out));
}
const capture = String.raw`(() => {
  closeSettings(); setView('changes'); $('empty').classList.add('hidden'); applyLanguage('ru');
  state.repo = 'D:/Projects/CrashTheCastleSteam'; state.selected = null; changeFilter = 'all'; clearPicked();
  state.overview = {status: {staged: [], unstaged: Array.from({length:159}, (_,i) => ({path:'Assets/_Project/Develop/Scripts/Gameplay/Script'+i+'.cs',code:'M'})), untracked: [], conflicted: []}, locks: {}};
  renderChanges(); window.probe.setStageDelay(2500);
  window.progressCapture = invoke('git:stage', {repo: state.repo, files: ['example.cs']});
  const op = [...activeOperations.values()].find(x => x.channel === 'git:stage' && x.repo === state.repo);
  return window.probe.emit('git:stageProgress', {repo:state.repo,progressId:op.id,phase:'prepare',completed:101,total:159});
})()`;
module.exports = {drive, verify, capture};
