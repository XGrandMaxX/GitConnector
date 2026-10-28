'use strict';

const drive = String.raw`(async () => {
  const out = {}, wait = () => new Promise(r=>setTimeout(r,60));
  const original = {loadRepos, selectRepo, toast, repos:state.repos};
  const language = window.i18n.getLanguage();
  let loaded = 0, opened = null;
  try {
    document.querySelectorAll('.modal-backdrop').forEach(el=>el.classList.add('hidden'));
    applyLanguage('ru');
    $('btn-add').click();
    out.menu = !$('repo-add-menu').classList.contains('hidden') && $('btn-add').getAttribute('aria-expanded') === 'true'
      && $('repo-add-menu').querySelectorAll('button').length === 2;
    const menuRect=$('repo-add-menu').getBoundingClientRect();
    out.menuFits=menuRect.left>=0 && menuRect.right<=innerWidth;
    $('repo-add-local').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
    out.keyboard = document.activeElement === $('repo-add-clone');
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
    out.noErrors=(window.__errors||[]).length===0;
  } finally {
    loadRepos=original.loadRepos;selectRepo=original.selectRepo;toast=original.toast;state.repos=original.repos;
    $('clone-modal').classList.add('hidden');setRepoAddMenu(false);
    applyLanguage(language);document.documentElement.setAttribute('data-theme',appCfg.theme||'dark');
  }
  return out;
})()`;
function verify(check, result) {
  for (const [name,value] of Object.entries(result)) check('clone workflow: '+name,value===true,JSON.stringify(result));
}
module.exports = {drive, verify};
