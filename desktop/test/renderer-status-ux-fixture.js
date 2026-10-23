'use strict';
const drive = String.raw`(async()=>{
  const out={},tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const saved={cfg:appCfg, repo:state.repo, overview:state.overview, language:window.i18n.getLanguage(), page:settingsPage, invoke,
    modal:$('settings-modal').classList.contains('hidden'), checks:new Map(integrationChecks),
    terminal:$('term-panel').classList.contains('hidden')};
  const priorToasts=new Set($('toast-stack').children);
  try {
    applyLanguage('ru');
    out.russian=document.querySelector('[data-i18n="ui.branches"]').textContent==='Локальные ветки' &&
      document.querySelector('[data-i18n="ui.remotes"]').textContent==='Удалённые ветки' &&
      $('btn-commit').textContent==='Создать коммит' && document.querySelector('[data-i18n="ui.amend"]').textContent==='Изменить последний';
    applyLanguage('en');
    out.english=document.querySelector('[data-i18n="ui.branches"]').textContent==='Local branches' &&
      document.querySelector('[data-i18n="ui.remotes"]').textContent==='Remote branches';
    applyLanguage('ru'); appCfg={...appCfg,offlineMode:true}; applyCoordinationMode();
    const host=$('sb-offline'),button=$('sb-offline-toggle'),menu=$('sb-offline-menu');
    const geometry=()=>JSON.stringify(['statusbar','grp-staged','btn-commit'].map(id=>{const r=$(id).getBoundingClientRect();return[r.x,r.y,r.width,r.height];}));
    const before=geometry();
    out.compact=!host.classList.contains('hidden') && host.getBoundingClientRect().width<=29 && menu.classList.contains('hidden') && !!button.querySelector('svg');
    host.dispatchEvent(new PointerEvent('pointerenter'));
    out.hover=!menu.classList.contains('hidden') && button.getAttribute('aria-expanded')==='true' &&
      $('sb-offline-label').textContent===t('offline.label') && $('sb-offline-enable').textContent===t('offline.enable') && before===geometry();
    host.dispatchEvent(new PointerEvent('pointerleave'));
    out.hover=out.hover && menu.classList.contains('hidden');
    button.focus();
    // A hidden Electron window has no document focus: focus() sets activeElement,
    // but the foreground Tab focus event must be dispatched explicitly in this harness.
    if (!document.hasFocus()) button.dispatchEvent(new FocusEvent('focusin',{bubbles:true}));
    out.keyboardOpened=!menu.classList.contains('hidden');
    $('sb-offline-enable').focus(); host.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    out.keyboardClosed=menu.classList.contains('hidden') && button.getAttribute('aria-expanded')==='false';
    out.keyboardFocus=document.activeElement===button;
    out.keyboard=out.keyboardOpened && out.keyboardClosed && out.keyboardFocus;
    state.repo='D:/Projects/DemoGame';
    invoke=async(ch,payload)=>ch==='lock:getConfig'?{}:saved.invoke(ch,payload);
    button.click(); $('sb-offline-enable').click(); await tick(60);
    out.settings=!$('settings-modal').classList.contains('hidden') && settingsPage==='profile' &&
      document.activeElement===$('set-offline-mode') && $('set-offline-mode').checked && appCfg.offlineMode===true && menu.classList.contains('hidden');
    closeSettings(); invoke=saved.invoke;
    appCfg={...appCfg,offlineMode:false}; applyCoordinationMode();
    out.online=host.classList.contains('hidden') && menu.classList.contains('hidden') && button.getAttribute('aria-expanded')==='false';
    integrationChecks.clear();
    paintSetupAgents([
      {id:'codex',label:'Codex (ChatGPT)',detected:true,configured:true,installed:true},
      {id:'claude',label:'Claude Code',detected:true,configured:false,installed:false},
      {id:'missing',label:'Unavailable integration',detected:false,configured:true,installed:true}]);
    const connected=document.querySelector('#settings-agents [data-agent-id="codex"]'), off=document.querySelector('#settings-agents [data-agent-id="claude"]'), missing=document.querySelector('#settings-agents [data-agent-id="missing"]');
    out.connection=connected.classList.contains('on') && connected.querySelector('.sa-connection').textContent===t('integration.connected') &&
      connected.querySelector('.sa-disconnect').classList.contains('danger-btn') && off.querySelector('.sa-actions button').classList.contains('accent') &&
      off.querySelector('.sa-connection').textContent===t('integration.disconnected') && !missing.classList.contains('on') &&
      missing.querySelector('.sa-connection').textContent===t('integration.attention');
    out.honest=connected.querySelector('.sa-state').textContent===t('integration.notChecked') && !connected.classList.contains('check-passed');
    integrationChecks.set('codex',{ok:false,code:'programMissing'});paintIntegrationDetails();
    out.honest=out.honest && connected.classList.contains('check-failed') && connected.querySelector('.sa-state').textContent===t('integration.notPassed') &&
      connected.querySelector('.sa-check-result').textContent===t('integration.programMissing') && !connected.classList.contains('on') &&
      connected.querySelector('.sa-connection').textContent===t('integration.attention');
    window.probe.setModelReadFailure({ok:false,errorCode:'GIT_MODEL_READ_FAILED',command:'status',stderr:'Git exited with code 1 without diagnostic output.',error:'Git repository model read failed: git status (Git exited with code 1 without diagnostic output.)'});
    try {await saved.invoke('git:status',{repo:state.repo});} catch(e) {out.errorCode=e.code==='GIT_MODEL_READ_FAILED';}
    const notice=[...$('toast-stack').children].find(el=>!priorToasts.has(el) && el.textContent.includes(t('git.modelReadFailed')));
    const action=notice && [...notice.querySelectorAll('button')].find(el=>el.textContent===t('operation.openConsole'));
    out.diagnostic=!!action;
    action?.click();await tick(10);
    out.diagnostic=out.diagnostic && !$('term-panel').classList.contains('hidden') && $('term-out').querySelector('.term-diagnostic')?.textContent.includes('code 1');
    appCfg={...appCfg,username:'Demo profile'};
    const self={owner:'legacy#11111111',ownerName:'old local fallback',aliases:['legacy#11111111'],self:true,lastSeen:Date.now(),away:false};
    const peer={owner:'Peer#22222222',ownerName:'<b>Демо ник</b>',aliases:['Peer#22222222','Old#22222222'],self:false,lastSeen:Date.now(),away:false};
    const separate={owner:'Other#33333333',ownerName:'<b>Демо ник</b>',aliases:[],self:false,lastSeen:Date.now(),away:false};
    state.overview={coordination:{owner:self.owner,members:[self,peer,separate]}};
    renderRoster([self,peer,separate],[{owner:peer.owner,path:'demo.cs'},{owner:'Old#22222222',path:'demo.cs'}]);
    const rows=[...$('roster').children];
    out.profileSelf=rows.length===3 && rows[0].textContent.includes('Demo profile') && rows[0].textContent.includes(t('coord.you')) && !rows[0].querySelector('button');
    out.profileAliases=rows[1].textContent.includes('<b>Демо ник</b>') && !rows[1].querySelector('b') && !rows[1].textContent.includes('Old#') && rows[1].textContent.includes('1 ');
    out.profileSeparate=rows[2].textContent.includes('<b>Демо ник</b>') && shortOwner('Old#22222222')==='<b>Демо ник</b>' && shortOwner(self.owner)==='Demo profile';
  } finally {
    window.probe.setModelReadFailure(null);invoke=saved.invoke;appCfg=saved.cfg;state.repo=saved.repo;state.overview=saved.overview;
    integrationChecks.clear();for(const [id,value] of saved.checks)integrationChecks.set(id,value);
    setOfflinePopoverOpen(false);applyCoordinationMode();applyLanguage(saved.language);showSettingsPage(saved.page);
    await renderSetupAgents();
    if(saved.modal)closeSettings();else await openSettings();
    toggleTerminal(!saved.terminal);
    for(const toast of [...$('toast-stack').children])if(!priorToasts.has(toast))toast.querySelector('.toast-close')?.click();
  }
  return out;
})()`;
function verify(check,out) {
  check('local/remote branch headings, Commit and Amend are correctly localized',out.russian&&out.english,JSON.stringify(out));
  check('offline mode is a compact icon; hover reveals its explanation and action without layout shifts',out.compact&&out.hover,JSON.stringify(out));
  check('offline details work with keyboard focus and Escape',out.keyboard,JSON.stringify(out));
  check('Enable sync opens the correct profile setting without silently changing or saving the mode',out.settings&&out.online,JSON.stringify(out));
  check('connected integrations have an explicit badge and red Disconnect, without falsely marking absent apps connected',out.connection&&out.honest,JSON.stringify(out));
  check('model read failures are localized and link to the exact copyable console diagnosis',out.errorCode&&out.diagnostic,JSON.stringify(out));
  check('roster shows the selected local profile with a self marker, never a mail-derived guess',out.profileSelf,JSON.stringify(out));
  check('legacy nickname aliases share one escaped participant row and one file count',out.profileAliases,JSON.stringify(out));
  check('identical nicknames on different IDs remain separate and aliases use current labels',out.profileSeparate,JSON.stringify(out));
}
module.exports={drive,verify};
