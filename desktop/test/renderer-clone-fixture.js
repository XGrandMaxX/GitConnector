'use strict';

const drive = String.raw`(async () => {
  const out = {}, wait = () => new Promise(r=>setTimeout(r,60));
  const original = {loadRepos, selectRepo, toast, repos:state.repos, repo:state.repo, overview:state.overview,
    refreshTeam:teamMembers.refresh, observeOwners:teamMembers.observeOwners, offline:appCfg.offlineMode};
  const language = window.i18n.getLanguage();
  let loaded = 0, opened = null;
  try {
    document.querySelectorAll('.modal-backdrop').forEach(el=>el.classList.add('hidden'));
    applyLanguage('ru');
    $('btn-add').click();
    out.menu = !$('repo-add-menu').classList.contains('hidden') && $('btn-add').getAttribute('aria-expanded') === 'true'
      && $('repo-add-menu').querySelectorAll('button').length === 3;
    const menuRect=$('repo-add-menu').getBoundingClientRect();
    out.menuFits=menuRect.left>=0 && menuRect.right<=innerWidth;
    $('repo-add-local').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
    out.keyboard = document.activeElement === $('repo-add-clone');
    $('repo-add-clone').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
    out.thirdKeyboard = document.activeElement === $('repo-add-connect');
    $('repo-add-connect').click();
    out.connectDialog = cloneUi.mode === 'connect' && $('clone-title').textContent === t('repoAdd.connect') &&
      $('clone-description').textContent === t('connect.description') && $('clone-go').textContent === t('connect.go');
    for (const theme of ['dark','light','pink']) {
      document.documentElement.setAttribute('data-theme',theme);await wait();
      const card=$('clone-modal').querySelector('.modal'), rect=card.getBoundingClientRect();
      out['connectLayout_'+theme] = rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
        card.scrollWidth <= card.clientWidth+1 && $('clone-go').getBoundingClientRect().right <= rect.right;
    }
    await cancelCloneDialog();
    $('repo-add-clone').click();
    out.dialog = !$('clone-modal').classList.contains('hidden') && $('repo-add-menu').classList.contains('hidden') && document.activeElement === $('clone-url');
    for (const theme of ['dark','light','pink']) {
      document.documentElement.setAttribute('data-theme',theme);
      await wait();
      const card=$('clone-modal').querySelector('.modal'), rect=card.getBoundingClientRect();
      out['layout_'+theme] = rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
        && card.scrollWidth <= card.clientWidth+1 && $('clone-go').getBoundingClientRect().right <= rect.right;
    }
    $('clone-url').value='https://example.invalid/team/project';
    window.probe.setCloneReply(null);
    const pending=startClone({preventDefault(){}}); await wait();
    const payload=window.probe.clonePayloads().at(-1);
    out.busy=cloneUi.busy && $('clone-go').disabled && $('clone-url').disabled;
    await window.probe.emit('repos:cloneProgress',{id:payload.id,phase:'receive',percent:37,path:'D:/Projects/Project'});
    out.progress=$('clone-status').textContent.includes('37%') && $('clone-progress').value===37 && $('clone-path').textContent==='D:/Projects/Project';
    await window.probe.emit('repos:cloneProgress',{id:'stale',phase:'receive',percent:99});
    out.stale=$('clone-progress').value===37;
    await startClone({preventDefault(){}});
    out.single=window.probe.clonePayloads().filter(x=>x.id===payload.id).length===1;
    await cancelCloneDialog();await pending;
    out.cancel=window.probe.cloneCancelled().at(-1).id===payload.id && !cloneUi.busy && !$('clone-go').disabled
      && $('clone-status').textContent.includes(t('clone.error.CANCELLED')) && $('clone-path').textContent==='D:/Projects/Incomplete';
    window.probe.setCloneReply({ok:false,errorCode:'EXISTS'});
    await startClone({preventDefault(){}});
    out.error=$('clone-feedback').classList.contains('error') && $('clone-status').textContent===t('clone.error.EXISTS') && !cloneUi.busy;
    loadRepos=async()=>{loaded++;state.repos=[{name:'Project',path:'D:/Projects/Project'}];};
    selectRepo=async repo=>{opened=repo.path;};toast=()=>{};
    window.probe.setCloneReply({ok:true,path:'D:/Projects/Project'});
    await startClone({preventDefault(){}});
    out.success=loaded===1 && opened==='D:/Projects/Project' && $('clone-modal').classList.contains('hidden');
    out.payload=payload.url==='https://example.invalid/team/project' && !Object.hasOwn(payload,'path') && !Object.hasOwn(payload,'parent');
    $('repo-add-connect').click();
    $('clone-url').value='https://example.invalid/team/empty';
    window.probe.setCloneReply({ok:false,errorCode:'REMOTE_NOT_EMPTY'});
    await startClone({preventDefault(){}});
    out.connectError=$('clone-status').textContent===t('connect.error.REMOTE_NOT_EMPTY') && !cloneUi.busy;
    const connectPayload=window.probe.clonePayloads().at(-1);
    out.connectChannel=connectPayload.channel==='repos:connect' && !Object.hasOwn(connectPayload,'path');
    window.probe.setCloneReply(null);
    const connectPending=startClone({preventDefault(){}});await wait();
    const initPayload=window.probe.clonePayloads().at(-1);
    await window.probe.emit('repos:connectProgress',{id:initPayload.id,phase:'initialize'});
    const cancelCount=window.probe.cloneCancelled().length;
    await cancelCloneDialog();
    out.initializing=cloneUi.initializing && $('clone-cancel').disabled && $('clone-close').disabled &&
      window.probe.cloneCancelled().length===cancelCount;
    window.probe.finishClone({ok:true,path:'D:/Projects/Project'});await connectPending;
    out.connectSuccess=loaded===2 && opened==='D:/Projects/Project' && !cloneUi.initializing &&
      !$('clone-close').disabled && $('clone-modal').classList.contains('hidden');
    $('repo-add-connect').click();$('clone-url').value='https://example.invalid/team/project';
    const files=Array.from({length:51},(_,index)=>({index,name:'src/file-'+index+'.txt',kind:'conflict'}));
    files.push({index:51,name:'README.md',kind:'add'});
    window.probe.setCloneReply({ok:false,review:{token:'test-token',branch:'main',commit:'abc123',files,conflicts:51,additions:1,unchanged:0},path:'D:/Projects/Project'});
    await startClone({preventDefault(){}});
    out.review=!!cloneUi.review && !$('connect-review').classList.contains('hidden') && $('clone-url').disabled;
    out.manyWarning=!$('connect-many').classList.contains('hidden') && $('clone-go').disabled;
    out.addition=$('connect-additions-list').textContent.includes('README.md') && $('connect-review-summary').textContent.includes('51');
    $('connect-manual').click();
    out.boundedList=$('connect-file-list').children.length===50 && !$('connect-conflicts').classList.contains('hidden');
    $('connect-page-next').click();out.paging=$('connect-file-list').children.length===1;
    $('connect-all-local').click();out.complete=cloneUi.review.choices.size===51 && !$('clone-go').disabled;
    $('connect-search').value='file-50.txt';$('connect-search').dispatchEvent(new Event('input'));
    out.search=$('connect-file-list').children.length===1;
    await previewConnectFile(files[50]);
    out.sides=$('connect-preview-local').textContent==='local preview' && $('connect-preview-remote').textContent==='server preview';
    for(const theme of ['dark','light','pink']){
      document.documentElement.setAttribute('data-theme',theme);await wait();
      const card=$('clone-modal').querySelector('.modal'),rect=card.getBoundingClientRect();
      out['reviewLayout_'+theme]=rect.left>=0&&rect.right<=innerWidth&&card.scrollWidth<=card.clientWidth+1;
    }
    window.probe.setCloneReply({ok:true,path:'D:/Projects/Project'});await startClone({preventDefault(){}});
    const approval=window.probe.clonePayloads().at(-1);
    out.approval=approval.channel==='repos:connectApply'&&approval.manualMany===true&&approval.choices.length===51&&!Object.hasOwn(approval,'path');
    out.reviewFreed=!cloneUi.review&&$('connect-preview-local').textContent===''&&$('connect-file-list').children.length===0;
    markRepoLoading({name:'Demo Repository',path:'D:/Projects/Demo'});
    const loader=$('repo-switch-loading'), push=document.querySelector('[data-act="push"]');
    const prevented=!document.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true,cancelable:true}));
    out.switchGuard=!loader.classList.contains('hidden') && $('repo-switch-name').textContent==='Demo Repository'
      && document.activeElement===loader && push.closest('[inert]')===$('body') && $('repo-tabs').closest('[inert]')===$('tabbar') && prevented;
    markRepoLoading(null);
    out.switchRestored=loader.classList.contains('hidden') && !push.closest('[inert]') && !$('repo-tabs').closest('[inert]');

    state.repo='D:/Projects/Demo'; appCfg.offlineMode=false;
    teamMembers.refresh=async()=>{}; teamMembers.observeOwners=()=>{};
    state.overview={coordination:{members:[
      {owner:'participant#11111111',ownerName:'Demo Teammate',aliases:['old#11111111']},
      {owner:'participant#22222222',ownerName:'Another Teammate'},
    ]}};
    const file='Assets/Game/Scripts/Runtime/Long Folder Name/Another Folder/A Long But Readable File.cs';
    openHandoff(file,[{owner:'old#11111111'}]);
    const card=$('handoff-modal').querySelector('.modal');
    out.handoffNames=$('ho-owner').textContent.includes('Demo Teammate') && !$('ho-owner').textContent.includes('participant#')
      && $('ho-owner').querySelector('.handoff-waiting')?.textContent===t('handoff.waiting');
    out.handoffFile=$('ho-file').textContent==='A Long But Readable File.cs'
      && $('ho-directory').textContent===splitPath(file).dir && card.scrollWidth<=card.clientWidth+1;
    const second=$('ho-owner').querySelectorAll('input')[1];
    second.click();
    state.overview.coordination.members[1].ownerName='Renamed Teammate';
    renderHandoffRecipients();
    out.handoffRefresh=$('ho-owner').querySelector(':checked').closest('li').textContent.includes('Renamed Teammate');
    state.overview.coordination.members.pop();renderHandoffRecipients();
    out.handoffNoSilentRetarget=$('ho-go').disabled && !$('ho-owner').querySelector(':checked');
    closeHandoff();
    const previousGraph=state.graph, previousSelection=state.selectedCommit;
    try {
      const commits=['First','Second'].map((subject,index)=>({
        sha:String(index+1).repeat(40), short:String(index+1).repeat(7), parents:[],
        author:'Demo', email:'demo@example.invalid', ts:Date.now(), subject,
        refs:index===0?['HEAD -> main']:[],
      }));
      state.graph=computeGraph(commits);
      state.selectedCommit=commits[1].sha;
      const current=commitRowEl(commits[0],0);
      const picked=commitRowEl(commits[1],1);
      commits[0].refs=['main'];commits[1].refs=['HEAD'];
      out.checkoutMarker=current.getAttribute('aria-current')==='true' && !current.classList.contains('selected')
        && !picked.hasAttribute('aria-current') && picked.classList.contains('selected')
        && !commitRowEl(commits[0],0).classList.contains('current-head')
        && commitRowEl(commits[1],1).querySelector('.current-head-badge')?.textContent===t('commitView.current');
    } finally { state.graph=previousGraph;state.selectedCommit=previousSelection; }
    out.noErrors=(window.__errors||[]).length===0;
  } finally {
    closeHandoff();markRepoLoading(null);
    loadRepos=original.loadRepos;selectRepo=original.selectRepo;toast=original.toast;state.repos=original.repos;
    state.repo=original.repo;state.overview=original.overview;appCfg.offlineMode=original.offline;
    teamMembers.refresh=original.refreshTeam;teamMembers.observeOwners=original.observeOwners;
    $('clone-modal').classList.add('hidden');setRepoAddMenu(false);
    applyLanguage(language);document.documentElement.setAttribute('data-theme',appCfg.theme||'dark');
  }
  return out;
})()`;
function verify(check, result) {
  for (const [name,value] of Object.entries(result)) check('clone workflow: '+name,value===true,JSON.stringify(result));
}
module.exports = {drive, verify};
