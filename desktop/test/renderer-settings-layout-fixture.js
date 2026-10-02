'use strict';
const drive = String.raw`(async () => {
  const out = {}, tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const fields = $('commit-fields'), split = $('split-stage');
  const saved = { invoke, repo: state.repo, usage: state.usage, usageRepo: state.usageRepo,
    subject: $('commit-subject').value, body: $('commit-msg').value, page: settingsPage,
    language: window.i18n.getLanguage(), theme: document.documentElement.getAttribute('data-theme'),
    scale: document.documentElement.style.getPropertyValue('--fs'),
    order: fields.firstElementChild.dataset.commitField, fraction: Number(split.getAttribute('aria-valuenow')) / 100,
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
    const subject = fields.querySelector('[data-commit-field="subject"]'), grip = subject.querySelector('.commit-grip');
    grip.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown', bubbles:true}));
    out.keyboardOrder = fields.firstElementChild.dataset.commitField === 'description';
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
    grip.onpointerdown({button:0, pointerId:71, preventDefault(){}});
    grip.onpointerup({pointerId:71, clientY: fields.getBoundingClientRect().top - 10});
    out.pointerOrder = fields.firstElementChild.dataset.commitField === 'subject';
    out.cursorSafe = document.activeElement === $('commit-subject') && $('commit-subject').selectionStart === 5 && $('commit-subject').selectionEnd === 9;
    grip.onpointerdown({button:0, pointerId:72, preventDefault(){}});
    grip.onpointercancel({pointerId:72});
    out.cancelled = !subject.classList.contains('moving') && fields.firstElementChild.dataset.commitField === 'subject';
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
    out.persisted = saves.some(item => item.stageFraction === .5 && item.commitOrder === 'subject-first') && saves.length <= 2;
    openSettings(); await tick(40);
    out.profileFirst = document.querySelector('.settings-nav-item').dataset.settingsPage === 'profile' && !!document.querySelector('.settings-nav-divider');
    showSettingsPage('project');
    out.projectHelp = !!document.querySelector('.settings-examples .good') && !!document.querySelector('.settings-examples .bad') && !!document.querySelector('[data-i18n="settings.projectExplain"]');
    out.settingScopes = $('set-autoclaim-local').closest('[data-settings-panel]').dataset.settingsPanel === 'project' &&
      $('set-share-wip').closest('[data-settings-panel]').dataset.settingsPanel === 'project' &&
      $('set-username').closest('[data-settings-panel]').dataset.settingsPanel === 'profile';
    state.usage = [{id:'codex', activity:{durationMs:3720000, partial:true}}]; state.usageRepo = state.repo;
    await renderSetupAgents(); showSettingsPage('integrations'); paintIntegrationDetails();
    const check = document.querySelector('#settings-agents .sa-check');
    const first = check.onclick(); check.onclick();
    out.checkPending = check.disabled;
    await first;
    out.checkHonest = checkCalls === 1 && !check.disabled && document.querySelector('.sa-check-result').textContent.includes(t('integration.programMissing'));
    integrationChecks.set('codex',{ok:true,code:'ready',localOnly:true,trustReview:true}); paintIntegrationDetails();
    out.checkRecovers = !document.querySelector('#settings-agents .setup-agent').classList.contains('check-failed') &&
      document.querySelector('#settings-agents .sa-state').textContent === t('setup.configured') &&
      document.querySelector('.sa-check-result').textContent.includes(t('integration.localOnly'));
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
  } finally {
    closeSettings();
    document.documentElement.setAttribute('data-theme', saved.theme); document.documentElement.style.setProperty('--fs', saved.scale);
    integrationChecks.clear(); for (const [id,result] of saved.checks) integrationChecks.set(id,result);
    state.repo = saved.repo; state.usage = saved.usage; state.usageRepo = saved.usageRepo;
    fields.querySelector('[data-commit-field="subject"] .commit-grip').dispatchEvent(new KeyboardEvent('keydown', {key:saved.order === 'subject' ? 'ArrowUp' : 'ArrowDown', bubbles:true}));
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
    check('settings / resizable composer: '+name, value === true, JSON.stringify(name === 'stageDrag' ? out.stageDragDiagnostic : value));
  }
}
module.exports = { drive, verify };
