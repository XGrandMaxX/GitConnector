'use strict';

// Real Chromium DOM/lifecycle and renderer functions; only backend replies stubbed.
const drive = String.raw`(async () => {
  const saved = {repo: state.repo, overview: state.overview, selected: state.selected, view: state.view, invoke};
  const repo = 'D:/renderer-bulk-fixture', out = {};
  const tick = () => new Promise(resolve => setTimeout(resolve, 15));
  const pane = document.createElement('pre');
  document.body.appendChild(pane);
  let finishOverview, overviewJob, deadline;
  try {
    state.repo = repo; state.selected = null;
    const patch = '--- a/Stone.mat\n+++ b/Stone.mat\n@@ -1,1 +1,3900 @@\n-old\n' +
      Array.from({length: 3900}, (_, i) => '+  m_Value_' + i + ': 42').join('\n');
    const at = performance.now();
    renderDiff(pane, patch, {label: 'Stage', fn: () => {}, lineSelection: {file: 'Stone.mat', staged: false, repo}});
    out.firstPaintMs = Math.round(performance.now() - at);
    out.yields = pane.querySelectorAll('.ln').length <= DIFF_BATCH_LINES && progressiveDiffRenders.has(pane);
    for (let i = 0; i < 400 && progressiveDiffRenders.has(pane); i++) await tick();
    out.complete = !progressiveDiffRenders.has(pane) && pane.querySelectorAll('.ln').length === 3904 &&
      pane.textContent.includes('m_Value_3899') && !!pane.querySelector('.tk-nu');
    const last = pane.querySelector('.ln:last-child');
    out.lineIds = last && last.dataset.selectionKey === '0:3900' && last.querySelector('.lnn').textContent === '3900';
    for (let i = 0; i < 25; i++) {
      renderDiff(pane, patch);
      renderPlain(pane, 'replacement', 'Stone.mat');
    }
    await tick();
    out.replaced = !progressiveDiffRenders.has(pane) && !pane.textContent.includes('m_Value_3899');
    renderDiff(pane, patch); pane.remove();
    await tick(); await tick();
    out.removed = !progressiveDiffRenders.has(pane);

    // A 30-second overview/lock read cannot hold successful Stage feedback hostage.
    state.view = 'changes';
    const status = {staged: [], unstaged: [{path: 'Stone.mat', code: 'M'}], untracked: [], conflicted: []};
    const old = {status, locks: {}, branch: {branch: 'main'}, coordination: {initialized: false}};
    state.overview = old; cacheModel(repo, {overview: old}); renderChanges();
    let current = status;
    invoke = async (channel, payload) => {
      if (payload && payload.repo === repo) {
        if (channel === 'repo:overview') return new Promise(resolve => {finishOverview = resolve;});
        if (channel === 'git:stage') { current = {...status, staged: status.unstaged, unstaged: []}; return {ok: true, staged: 1, blocked: []}; }
        if (channel === 'git:statusAndBranch') return {status: current, branch: old.branch};
        if (channel === 'git:branches') return {local: [], remote: []};
      }
      return saved.invoke(channel, payload);
    };
    overviewJob = refreshActive({claim: false});
    await tick();
    out.overviewPending = refreshBusy && typeof finishOverview === 'function';
    const stage = runStageFiles(['Stone.mat']);
    out.stageBypassesSlowOverview = await Promise.race([stage, new Promise(resolve => {deadline = setTimeout(() => resolve(false), 2000);})]);
    clearTimeout(deadline);
    finishOverview(old); await overviewJob;
    out.oldReplyIgnored = state.overview.status.staged.some(file => file.path === 'Stone.mat');
  } finally {
    clearTimeout(deadline);
    if (finishOverview) finishOverview(null);
    if (overviewJob) await overviewJob.catch(() => {});
    cancelProgressiveDiff(pane); pane.remove();
    invoke = saved.invoke; state.repo = saved.repo; state.overview = saved.overview;
    state.selected = saved.selected; state.view = saved.view;
    if (saved.overview) renderChanges();
    document.querySelectorAll('#toast-stack .toast').forEach(dismissToast);
  }
  return out;
})()`;

function verify(check, out) {
  check('large Unity diff yields between batches and retains syntax, text and line IDs',
    out.yields && out.complete && out.lineIds, JSON.stringify(out));
  check('replacing/removing bulk previews releases callbacks and detached containers', out.replaced && out.removed);
  check('Stage confirms the move without waiting for a slow overview, and ignores its late reply',
    out.overviewPending && out.stageBypassesSlowOverview && out.oldReplyIgnored, JSON.stringify(out));
}

module.exports = {drive, verify};
