'use strict';
const drive = String.raw`(async () => {
  const out = {}, tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const original = { invoke, repo: state.repo, language: window.i18n.getLanguage(), theme: document.documentElement.getAttribute('data-theme') };
  let scenario = 'small', calls = 0, late;
  const lock = { path: 'src/Example.cs', owner: 'PreviewPeer#12345678', branch: 'main' };
  const patch = word => '@@ -1 +1 @@\n-old\n+' + word + '\n';
  try {
    state.repo = 'D:/Projects/PreviewFixture'; applyLanguage('en');
    invoke = async (channel, payload) => {
      if (channel === 'preview:close') return {ok: true};
      if (channel !== 'git:wipRead') return original.invoke(channel, payload);
      calls++;
      if (scenario === 'pending') return new Promise(resolve => { late = resolve; });
      const bytes = scenario === 'large' ? 6 * 1024 * 1024 : scenario === 'medium' ? 3 * 1024 * 1024 : 40;
      if (bytes > 2 * 1024 * 1024 && !payload.allowed) return {ok: false, reason:'confirmation', bytes, warning: scenario === 'large' ? 'large' : 'medium'};
      return {ok:true, bytes, revision:scenario + ':' + payload.mode, at:'2026-01-01T12:00:00Z', text:payload.mode==='full'?'complete file text':patch(scenario), full:payload.mode==='full'};
    };
    openLockedFile(lock); await tick(40);
    out.diffDefault = $('locked-body').textContent.includes('small') && $('locked-diff-mode').classList.contains('active');
    scenario = 'edited'; await tick(3200);
    out.live = calls >= 2 && $('locked-body').textContent.includes('edited');
    $('locked-full-mode').click(); await tick(40);
    out.whole = $('locked-body').textContent === 'complete file text';
    closeLockedFile();
    out.closedClears = $('locked-modal').classList.contains('hidden') && !$('locked-body').hasChildNodes() && !$('locked-status').textContent;
    scenario = 'medium'; openLockedFile(lock); await tick(40);
    const warningCalls = calls;
    out.warning = $('locked-status').textContent.includes('over 2') && !!$('locked-body').querySelector('button');
    await tick(3100);
    out.waitsForConsent = calls === warningCalls;
    $('locked-body').querySelector('button').click(); await tick(40);
    out.loadsOnConsent = $('locked-body').textContent.includes('medium');
    closeLockedFile(); scenario = 'large'; openLockedFile(lock); await tick(40);
    out.largeWarning = $('locked-status').textContent.includes('over 4') && $('locked-full-mode').disabled;
    $('locked-body').querySelector('button').click(); await tick(40);
    out.largeDiff = $('locked-body').textContent.includes('large') && $('locked-full-mode').disabled;
    out.themes = true;
    for (const theme of ['dark', 'light', 'pink']) {
      document.documentElement.setAttribute('data-theme', theme);
      const toolbar = document.querySelector('.locked-toolbar').getBoundingClientRect();
      const status = $('locked-status').getBoundingClientRect();
      out.themes = out.themes && status.width > 0 && status.right <= toolbar.right + 1 && status.bottom <= toolbar.bottom + 1;
    }
    closeLockedFile(); scenario = 'pending'; openLockedFile(lock); await tick(20);
    closeLockedFile(); late({ok:true,text:patch('late reply'),revision:'late'}); await tick(40);
    out.lateDiscarded = !$('locked-body').hasChildNodes() && $('locked-modal').classList.contains('hidden');
    scenario = 'small';
    for (let index = 0; index < 20; index++) { openLockedFile(lock); await tick(0); closeLockedFile(); }
    const closedCalls = calls; await tick(3100);
    out.noClosedRequests = calls === closedCalls && !$('locked-body').hasChildNodes();
  } finally {
    closeLockedFile(); invoke = original.invoke; state.repo = original.repo;
    applyLanguage(original.language); document.documentElement.setAttribute('data-theme', original.theme || 'dark');
  }
  return out;
})()`;
function verify(check, result) {
  for (const [name, value] of Object.entries(result)) check('live preview: ' + name, value === true);
}
module.exports = { drive, verify };
