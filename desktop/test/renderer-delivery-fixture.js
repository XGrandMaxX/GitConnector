'use strict';
const drive = String.raw`(async () => {
  const saved = { overview: state.overview, theme: document.documentElement.getAttribute('data-theme'),
    scale: document.documentElement.style.getPropertyValue('--fs'), open: $('coord-published').open,
    modalHidden: $('whatsnew-modal').classList.contains('hidden') };
  const result = {}, root = document.documentElement;
  const views = [...document.querySelectorAll('.view')], hidden = views.map(el=>el.classList.contains('hidden'));
  const panel = claimPanels.get('locks-mine'), publishedPanel = claimPanels.get('locks-published');
  const query = $('locks-published-search').value;
  try {
    const rows = Array.from({length:1000}, (_, i)=>({path:'Assets/Demo-'+i+'.asset',owner:'DemoOwner',publicationPending:i===999}));
    const coordination = { published: rows };
    state.overview = {...state.overview,coordination};
    $('coord-published').open = false; renderPublishedClaims(coordination);
    result.closedHasNoCards = $('locks-published').children.length === 0 && !claimPanels.has('locks-published');
    result.collapsedCount = $('cnt-published').textContent === '1000';
    $('coord-published').open = true; renderPublishedClaims(coordination);
    result.openIsBounded = $('locks-published').children.length === 90;
    $('locks-published-search').value = 'Demo-999.asset'; $('locks-published-search').oninput();
    result.searchAndPending = $('locks-published').children.length === 1 && !!document.querySelector('#locks-published .coord-phase.pending');
    $('coord-published').open = false; renderPublishedClaims(coordination);
    result.closeReleasesCards = $('locks-published').children.length === 0 && !claimPanels.has('locks-published') &&
      $('locks-published-search').oninput === null && $('locks-published-more').onclick === null;
    for (const view of views) view.classList.toggle('hidden', view.id !== 'view-coord');
    const phases = ['working','committed','reserved','published','pending'];
    fillLockCol('locks-mine', phases.map(phase=>({path:'Assets/'+phase+'.asset',phase})), 'empty');
    result.fiveDistinctLabels = new Set([...$('locks-mine').querySelectorAll('.coord-phase')].map(el=>el.textContent)).size === 5;
    const card = document.createElement('div'); card.className = 'wn-ver major'; card.innerHTML = '<div class="wn-head"><span class="wn-num">0.40.0</span><span class="wn-major">'+esc(t('wn.major'))+'</span></div><div class="wn-item">'+esc(t('coord.publishedHint'))+'</div>';
    $('whatsnew-body').appendChild(card);
    $('whatsnew-modal').classList.remove('hidden');
    for (const theme of ['dark','light','rose']) for (const scale of [1,2]) {
      root.setAttribute('data-theme',theme); root.style.setProperty('--fs',String(scale));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const frame = getComputedStyle(card,'::before');
      result['frameStatic-'+theme+'-'+scale] = frame.animationName === 'none' && frame.pointerEvents === 'none' && frame.backgroundImage.includes('linear-gradient');
      const box = card.getBoundingClientRect(), body = $('whatsnew-body').getBoundingClientRect();
      result['frameFit-'+theme+'-'+scale] = box.width > 0 && box.left >= body.left-1 && box.right <= body.right+1 &&
        card.querySelector('.wn-head').scrollWidth <= card.querySelector('.wn-head').clientWidth+1;
      const badges = [...$('locks-mine').querySelectorAll('.coord-phase')];
      result['badgesFit-'+theme+'-'+scale] = badges.length===5 && badges.every(el=>el.scrollWidth <= el.clientWidth+1);
    }
    card.remove();
  } finally {
    state.overview = saved.overview; root.setAttribute('data-theme',saved.theme); root.style.setProperty('--fs',saved.scale);
    $('whatsnew-modal').classList.toggle('hidden',saved.modalHidden);
    views.forEach((el,i)=>el.classList.toggle('hidden',hidden[i]));
    $('coord-published').open = saved.open; $('locks-published-search').value = query;
    if (publishedPanel) fillLockCol('locks-published',publishedPanel.items,publishedPanel.emptyText); else {claimPanels.delete('locks-published');$('locks-published').replaceChildren();}
    if (panel) fillLockCol('locks-mine',panel.items,panel.emptyText); else {claimPanels.delete('locks-mine');$('locks-mine').replaceChildren();}
  }
  return result;
})()`;
function verify(check,result) { for(const [label,ok] of Object.entries(result)) check('delivery UX: '+label,ok===true); }
module.exports = {drive,verify};
