'use strict';
const drive = String.raw`(async () => {
  const out = {}, tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const fields = $('commit-fields'), split = $('split-stage'), box = $('commit-box'), grip = $('commit-dock-grip');
  const saved = { invoke, repo: state.repo, usage: state.usage, usageRepo: state.usageRepo,
    subject: $('commit-subject').value, body: $('commit-msg').value, page: settingsPage,
    language: window.i18n.getLanguage(), theme: document.documentElement.getAttribute('data-theme'),
    scale: document.documentElement.style.getPropertyValue('--fs'),
    dock: box.parentElement.classList.contains('pane-right') ? 'right' : 'left', fraction: Number(split.getAttribute('aria-valuenow')) / 100,
    modal: $('settings-modal').classList.contains('hidden'), checks: new Map(integrationChecks) };
  let saves = [], checkCalls = 0;
  const moveStage = fraction => {
    const rect = split.getBoundingClientRect(), group = $('grp-unstaged').getBoundingClientRect();
    const room = document.querySelector('.stage-panes').clientHeight - split.offsetHeight;
    split.dispatchEvent(new MouseEvent('mousedown', {button: 0, clientY: rect.top + 3, bubbles: true}));
    document.dispatchEvent(new MouseEvent('mousemove', {clientY: rect.top + 3 + room * fraction - group.height, bubbles: true}));
    document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
  };
  try {
    setView('changes');
    state.repo = 'D:/settings-fixture';
    invoke = async (channel, payload) => {
      if (channel === 'app:setSettings') { saves.push(JSON.parse(JSON.stringify(payload.layout))); return {ok: true}; }
      if (channel === 'agents:status') return [{id: 'codex', label: 'Codex (ChatGPT)', detected: true, configured: true, installed: true}];
      if (channel === 'agents:check') { checkCalls++; await tick(30); return {ok: false, code: 'programMissing'}; }
      if (channel === 'update:builds') return {ok: true, current: '0.37.2', builds: [
        {version:'0.37.2', channel:'stable', date:'2026-10-02', file:'current'},
        {version:'0.37.1', channel:'stable', date:'2026-09-30T23:59:00Z', file:'older'},
        {version:'0.38.0-beta.1', channel:'beta', date:'bad-date', file:'beta'}]};
      return saved.invoke(channel, payload);
    };
    $('commit-subject').value = 'Keep title unchanged'; $('commit-msg').value = 'Keep description\nSecond line';
    const subjectNode = $('commit-subject'), bodyNode = $('commit-msg'), commitNode = $('btn-commit'), splitterNode = $('split-commit');
    const moveDock = side => grip.dispatchEvent(new KeyboardEvent('keydown', {key:side === 'right' ? 'ArrowRight' : 'ArrowLeft', bubbles:true}));
    moveDock('right'); await tick(20);
    out.keyboardDock = box.parentElement.classList.contains('pane-right') && splitterNode.parentElement === box.parentElement;
    out.fieldsStayTogether = fields.firstElementChild.dataset.commitField === 'subject' && box.contains(subjectNode) && box.contains(bodyNode) && box.contains(commitNode);
    renderSubjectSuggestions('Tempter fix', ['Tempter fix #1', 'Tempter fix #2']);
    const suggestionRect = $('subject-sugg').getBoundingClientRect();
    out.suggestionsFit = $('subject-sugg').parentElement === document.body && !$('subject-sugg').classList.contains('hidden') &&
      suggestionRect.top >= 0 && suggestionRect.bottom <= innerHeight && suggestionRect.width > 100;
    closeSuggestions();
    out.draftSafe = $('commit-subject').value === 'Keep title unchanged' && $('commit-msg').value === 'Keep description\nSecond line';
    // Pointer capture is normally provided by Chromium for real input. Direct handler tests
    // additionally cover cancellation without injecting a second window-global drag system.
    const capture = grip.setPointerCapture, release = grip.releasePointerCapture;
    grip.setPointerCapture = () => {}; grip.releasePointerCapture = () => {};
    $('commit-subject').focus(); $('commit-subject').setSelectionRange(5, 9);
    const start = grip.getBoundingClientRect(), left = document.querySelector('#view-changes .pane-left').getBoundingClientRect();
    const drop = {pointerId:71, clientX:left.left + left.width / 2, clientY:left.bottom - 20};
    grip.onpointerdown({button:0, pointerId:71, clientX:start.left + 5, clientY:start.top + 5, preventDefault(){}});
    grip.onpointermove(drop);
    out.dropPreview = document.querySelectorAll('.commit-drop-zone:not(.hidden)').length === 2 && !!document.querySelector('.commit-drop-zone.active');
    grip.onpointerup(drop);
    out.pointerDock = box.parentElement.classList.contains('pane-left') && splitterNode.parentElement === box.parentElement;
    out.cursorSafe = document.activeElement === $('commit-subject') && $('commit-subject').selectionStart === 5 && $('commit-subject').selectionEnd === 9;
    grip.onpointerdown({button:0, pointerId:72, clientX:start.left, clientY:start.top, preventDefault(){}});
    grip.onpointercancel({pointerId:72});
    out.cancelled = !box.classList.contains('moving') && !document.querySelector('.commit-drop-zone') && box.parentElement.classList.contains('pane-left');
    out.repeatedDockSafe = true;
    for (let index = 0; index < 20; index++) {
      $('commit-dock-toggle').click();
      grip.onpointerdown({button:0, pointerId:80 + index, clientX:start.left, clientY:start.top, preventDefault(){}});
      window.dispatchEvent(new Event('blur'));
      out.repeatedDockSafe &&= !document.querySelector('.commit-drop-zone') && !document.body.classList.contains('resizing');
    }
    out.repeatedDockSafe &&= $('commit-subject') === subjectNode && $('commit-msg') === bodyNode && $('btn-commit') === commitNode && document.querySelectorAll('#commit-box').length === 1;
    grip.onpointerdown({button:0, pointerId:111, clientX:start.left, clientY:start.top, preventDefault(){}});
    window.dispatchEvent(new Event('resize'));
    out.resizeCancelsDock = !document.querySelector('.commit-drop-zone') && !box.classList.contains('moving');
    moveDock('right'); await tick(20);
    const dockBoxRect = box.getBoundingClientRect(), commitRect = commitNode.getBoundingClientRect(), right = document.querySelector('#view-changes .pane-right').getBoundingClientRect();
    out.rightCommitReachable = commitRect.left >= right.left && commitRect.right <= right.right + 1 && commitRect.bottom <= dockBoxRect.bottom + 1;
    const resizeAt = splitterNode.getBoundingClientRect();
    splitterNode.dispatchEvent(new MouseEvent('mousedown', {button:0,clientY:resizeAt.top + 2,bubbles:true}));
    document.dispatchEvent(new MouseEvent('mousemove', {clientY:resizeAt.top - 28,bubbles:true}));
    document.dispatchEvent(new MouseEvent('mouseup', {bubbles:true}));
    out.rightResize = box.getBoundingClientRect().height > dockBoxRect.height + 20 && splitterNode.parentElement === box.parentElement;
    splitterNode.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
    moveDock('left');
    grip.setPointerCapture = capture; grip.releasePointerCapture = release;
    const before = $('grp-unstaged').getBoundingClientRect().height;
    moveStage(.67); await tick(40);
    // Small windows deliberately clamp the requested ratio so neither list collapses.
    const stageRoom = document.querySelector('.stage-panes').clientHeight - split.offsetHeight;
    out.stageDrag = $('grp-unstaged').getBoundingClientRect().height > before + Math.min(12, stageRoom * .05) &&
      $('grp-staged').getBoundingClientRect().height >= Math.min(65, stageRoom * .39);
    out.stageDragDiagnostic = {before,after:$('grp-unstaged').getBoundingClientRect().height,staged:$('grp-staged').getBoundingClientRect().height,
      room:document.querySelector('.stage-panes').clientHeight,view:state.view,hidden:document.querySelector('.split').className};
    split.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp', bubbles:true}));
    out.stageKeyboard = Number(split.getAttribute('aria-valuenow')) < 67;
    split.dispatchEvent(new MouseEvent('mousedown', {button:0, clientY:split.getBoundingClientRect().top, bubbles:true}));
    window.dispatchEvent(new Event('blur'));
    out.dragCleanup = !document.body.classList.contains('resizing') && !split.classList.contains('dragging');
    split.dispatchEvent(new MouseEvent('dblclick', {bubbles:true})); await tick(40);
    out.reset = Math.abs($('grp-unstaged').getBoundingClientRect().height - $('grp-staged').getBoundingClientRect().height) <= 2;
    await tick(450);
    out.persisted = saves.some(item => item.stageFraction === .5 && item.commitDock === 'left' && !('commitOrder' in item)) && saves.length <= 2;
    moveDock('right'); await tick(450);
    out.dockPersisted = saves.at(-1).commitDock === 'right';
    moveDock('left');
    openSettings(); await tick(40);
    out.profileFirst = document.querySelector('.settings-nav-item').dataset.settingsPage === 'profile' && !!document.querySelector('.settings-nav-divider');
    showSettingsPage('project');
    out.projectHelp = !!document.querySelector('.settings-examples .good') && !!document.querySelector('.settings-examples .bad') && !!document.querySelector('[data-i18n="settings.projectExplain"]');
    out.settingScopes = !$('set-autoclaim-local') && !$('set-autoclaim-new') && !!document.querySelector('[data-i18n="ui.automaticCoordination"]') &&
      $('set-share-wip').closest('[data-settings-panel]').dataset.settingsPanel === 'project' &&
      $('set-username').closest('[data-settings-panel]').dataset.settingsPanel === 'profile';
    state.usage = [{id:'codex', activity:{durationMs:3720000, partial:true}}]; state.usageRepo = state.repo;
    await renderSetupAgents(); showSettingsPage('integrations'); paintIntegrationDetails();
    const check = document.querySelector('#settings-agents .sa-check');
    const first = check.onclick(); check.onclick();
    out.checkPending = check.disabled;
    await first;
    out.checkHonest = checkCalls === 1 && !check.disabled && document.querySelector('.sa-check-result').textContent === t('integration.programMissing') &&
      document.querySelector('#settings-agents .sa-state').textContent === t('integration.notPassed');
    integrationChecks.set('codex',{ok:true,code:'ready',localOnly:true,trustReview:true}); paintIntegrationDetails();
    out.checkRecovers = !document.querySelector('#settings-agents .setup-agent').classList.contains('check-failed') &&
      document.querySelector('#settings-agents .sa-state').textContent === t('integration.ready') &&
      document.querySelector('.sa-check-result').classList.contains('hidden') && document.querySelector('.sa-check-result').textContent === '';
    integrationChecks.set('codex',{ok:true,code:'unexpected'}); paintIntegrationDetails();
    out.unknownIsNotSuccess = document.querySelector('#settings-agents .sa-state').textContent === t('integration.notPassed') &&
      !document.querySelector('#settings-agents .setup-agent').classList.contains('check-passed');
    integrationChecks.delete('codex'); paintIntegrationDetails();
    out.uncheckedIsHonest = document.querySelector('#settings-agents .sa-state').textContent === t('integration.notChecked') && document.querySelector('.sa-check-result').classList.contains('hidden');
    out.usageVisible = document.querySelector('.sa-usage').textContent.includes('≈') && document.querySelector('.sa-usage').textContent.includes('1') && document.querySelector('.sa-usage').title.length > 40;
    state.usageRepo = 'another-repo'; paintIntegrationDetails();
    out.noStaleUsage = document.querySelector('.sa-usage').textContent === t('settings.activityNoData');
    showSettingsPage('updates'); await showBuilds();
    out.dates = [...document.querySelectorAll('.build-date')].slice(0,2).every(item => !item.textContent.includes(':') && item.textContent.includes('2026'));
    out.unknownDate = [...document.querySelectorAll('.build-date')].at(-1).textContent === t('settings.unknownDate');
    out.installedNoAction = !document.querySelector('.build-row').querySelector('button');
    out.layout = true;
    for (const theme of ['light','dark']) for (const language of ['ru','en']) for (const scale of [0.7,1.3]) {
      document.documentElement.setAttribute('data-theme', theme); document.documentElement.style.setProperty('--fs', String(scale));
      applyLanguage(language);
      for (const page of ['profile','project','integrations','updates']) {
        showSettingsPage(page); await tick(10);
        const panel = document.querySelector('[data-settings-panel="'+page+'"]');
        out.layout = out.layout && panel.scrollWidth <= panel.clientWidth + 1 && document.querySelector('.settings-pages').scrollWidth <= document.querySelector('.settings-pages').clientWidth + 1;
      }
    }
    closeSettings(); out.dockFitsBothPanes = true;
    for (const scale of [0.7,1.3]) for (const side of ['left','right']) {
      document.documentElement.style.setProperty('--fs', String(scale)); moveDock(side); await tick(20);
      const paneRect = box.parentElement.getBoundingClientRect(), boxRect = box.getBoundingClientRect(), actionRect = commitNode.getBoundingClientRect();
      out.dockFitsBothPanes &&= actionRect.left >= paneRect.left && actionRect.right <= paneRect.right + 1 && actionRect.bottom <= boxRect.bottom + 1 &&
        subjectNode.getBoundingClientRect().right <= paneRect.right + 1 && bodyNode.getBoundingClientRect().bottom <= actionRect.top;
      if (!out.dockFitsBothPanes) out.dockFitDiagnostic = {scale,side,pane: paneRect.toJSON(),box:boxRect.toJSON(),action:actionRect.toJSON(),body:bodyNode.getBoundingClientRect().toJSON()};
    }
  } finally {
    closeSettings();
    document.documentElement.setAttribute('data-theme', saved.theme); document.documentElement.style.setProperty('--fs', saved.scale);
    integrationChecks.clear(); for (const [id,result] of saved.checks) integrationChecks.set(id,result);
    state.repo = saved.repo; state.usage = saved.usage; state.usageRepo = saved.usageRepo;
    grip.dispatchEvent(new KeyboardEvent('keydown', {key:saved.dock === 'right' ? 'ArrowRight' : 'ArrowLeft', bubbles:true}));
    moveStage(saved.fraction); await tick(450); invoke = saved.invoke;
    $('commit-subject').value = saved.subject; $('commit-msg').value = saved.body;
    showSettingsPage(saved.page); applyLanguage(saved.language);
    await renderSetupAgents();
    if (!saved.modal) openSettings();
  }
  return out;
})()`;
function verify(check, out) {
  for (const [name,value] of Object.entries(out)) {
    if (name.endsWith('Diagnostic')) continue;
    check('settings / resizable composer: '+name, value === true, JSON.stringify(name === 'stageDrag' ? out.stageDragDiagnostic : name === 'dockFitsBothPanes' ? out.dockFitDiagnostic : value));
  }
}
module.exports = { drive, verify };
