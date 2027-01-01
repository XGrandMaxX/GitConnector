'use strict';
const fs=require('fs'),path=require('path');
const drive=String.raw`(async()=>{
  const saved={cfg:appCfg,repo:state.repo,overview:state.overview,view:state.view,invoke,filter:changeFilter,lang:window.i18n.getLanguage(),now:Date.now,page:settingsPage};
  const out={},tick=()=>new Promise(r=>setTimeout(r,20)),base=Date.now();let clock=base,reads=0,patch=null;
  try{
    appCfg={...appCfg,recentFileIndicators:false,changeSort:'path',offlineMode:true,textScale:100,language:'en'};
    state.repo='D:/Projects/DemoGame';setView('changes');changeFilter='all';clearPicked();
    state.overview={locks:{},status:{staged:[{path:'staged.txt',code:'M'}],unstaged:[{path:'a/older.cs',code:'M'},{path:'z/newest.cs',code:'M'},{path:'b/middle.cs',code:'M'}],untracked:['copied.txt'],conflicted:[]}};
    const stamps={'a/older.cs':base-900000,'z/newest.cs':base,'b/middle.cs':base-70000,'copied.txt':base-10000};
    invoke=async(channel,payload)=>{
      if(channel==='repo:fileTimes'){reads++;return{files:payload.paths.map(path=>({path,modifiedMs:path==='copied.txt'?base-900000:stamps[path],createdMs:path==='copied.txt'?base-10000:0}))};}
      // Match the real settings store: unrelated layout patches do not erase the
      // previously persisted sort preference during a compositor frame.
      if(channel==='app:setSettings'){patch={...patch,...payload};return{...appCfg,...payload};}
      return saved.invoke(channel,payload);
    };
    renderChanges();await tick();out.offHasNoReads=reads===0&&document.querySelectorAll('.recent-badge').length===0&&$('change-sort').classList.contains('hidden');
    appCfg.recentFileIndicators=true;renderChanges();await tick();
    const row=p=>changeRowIndex.get('u:'+p),badge=p=>row(p).querySelector('.recent-badge');
    out.realTooltip=badge('z/newest.cs').title.includes(new Intl.DateTimeFormat('en',{dateStyle:'medium',timeStyle:'medium'}).format(base));
    out.additionTime=badge('copied.txt').title.includes(new Intl.DateTimeFormat('en',{dateStyle:'medium',timeStyle:'medium'}).format(base-10000));
    out.onlyUnstaged=!changeRowIndex.get('s:staged.txt').querySelector('.recent-badge')&&badge('a/older.cs').classList.contains('inactive');
    const original=row('z/newest.cs'),before=original.querySelector('.fname').getBoundingClientRect().x;
    Date.now=()=>clock;clock=base+60000;paintRecentFileIcons();out.phase60=badge('z/newest.cs').classList.contains('recent');
    clock=base+240000;paintRecentFileIcons();out.phase240=badge('z/newest.cs').classList.contains('fading');
    clock=base+420000;paintRecentFileIcons();out.phase420=badge('z/newest.cs').classList.contains('old');
    clock=base+600000;paintRecentFileIcons();out.expired=badge('z/newest.cs').classList.contains('inactive')&&badge('z/newest.cs').tabIndex===-1;
    out.noAgingLayoutJump=original===row('z/newest.cs')&&before===original.querySelector('.fname').getBoundingClientRect().x;
    clock=base;paintRecentFileIcons();$('change-sort').click();await tick();
    out.recentMenu=!$('recent-menu').classList.contains('hidden')&&$('recent-menu').querySelectorAll('[role="menuitemradio"]').length===3;
    $('recent-menu').querySelector('[data-recent-filter="all"]').click();await tick();
    out.globalNewest=[...$('list-unstaged').querySelectorAll('li[data-path]')].map(x=>x.dataset.path).join('|')==='z/newest.cs|copied.txt|b/middle.cs';
    out.flatPaths=row('z/newest.cs').querySelector('.fname').textContent==='z/newest.cs'&&$('list-unstaged').querySelectorAll('.folderrow').length===0;
    out.sortSaved=patch.changeSort==='recent';
    selectRecentFilter('flash');out.onlyFlashes=$('list-unstaged').querySelectorAll('li[data-path]').length===2;
    selectRecentFilter('clocks');out.onlyClocks=$('list-unstaged').querySelectorAll('li[data-path]').length===1&&$('list-unstaged').querySelector('li').dataset.path==='b/middle.cs';
    selectRecentFilter('all');clock=base+600000;renderChanges();out.expiredListEmpty=$('list-unstaged').children.length===0&&!$('empty-unstaged').classList.contains('hidden');
    stamps['z/newest.cs']=clock;recency.invalidate(['z/newest.cs']);await tick();
    out.editResetsLightning=$('list-unstaged').children.length===1&&badge('z/newest.cs').classList.contains('fresh');
    clock=base;stamps['z/newest.cs']=base;recency.invalidate(['z/newest.cs']);await tick();renderChanges();
    const pane=document.querySelector('.pane-left'),oldStyle=pane.getAttribute('style');out.headerFits=true;
    for(const language of ['en','ru','de','ja'])for(const width of [240,300,500]){
      applyLanguage(language);pane.style.cssText='width:'+width+'px;flex:0 0 '+width+'px';renderChanges();const head=$('h-unstaged').parentElement;
      out.headerFits=out.headerFits&&head.scrollWidth<=head.clientWidth+1&&head.getBoundingClientRect().height<70;
    }
    if(oldStyle===null)pane.removeAttribute('style');else pane.setAttribute('style',oldStyle);
    await openSettings();showSettingsPage('appearance');
    $('theme-seg').querySelector('[data-theme="pink"]').click();out.pinkPreview=document.documentElement.dataset.theme==='pink';
    $('language-current').click();out.language30=$('language-options').querySelectorAll('[role="option"]').length===30;
    const search=$('language-search');search.value='日本';search.dispatchEvent(new Event('input'));out.nativeSearch=$('language-options').textContent.includes('日本語')&&languageMatches.length===1;
    search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));out.keyboardLanguage=window.i18n.getLanguage()==='ja'&&$('language-menu').classList.contains('hidden');
    $('language-current').click();search.value='unmatched_language';search.dispatchEvent(new Event('input'));out.emptySearch=languageMatches.length===0&&$('language-options').textContent===t('language.empty');
    search.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));out.escapeMenu=$('language-menu').classList.contains('hidden');
    $('textsize-seg').querySelector('[data-scale="custom"]').click();const slider=$('text-scale-slider');out.scaleRange=slider.min==='60'&&slider.max==='120'&&!$('scale-custom').classList.contains('hidden');
    slider.value='117';slider.dispatchEvent(new Event('input'));out.liveScale=settingsTextScale===117&&$('text-scale-value').textContent==='117%';
    $('text-scale-reset').click();out.reset100=settingsTextScale===100&&slider.value==='100';
    closeSettings();out.cancelRestores=settingsTextScale===100&&window.i18n.getLanguage()==='en'&&document.documentElement.dataset.theme===appCfg.theme;
    await openSettings();showSettingsPage('appearance');chooseLanguage('fr');$('theme-seg').querySelector('[data-theme="pink"]').click();
    $('textsize-seg').querySelector('[data-scale="custom"]').click();slider.value='113';slider.dispatchEvent(new Event('input'));$('set-recent-files').checked=false;
    await saveSettings();out.savedSettings=patch.textScale===113&&patch.language==='fr'&&patch.theme==='pink'&&patch.recentFileIndicators===false;
    out.toggleAppliesImmediately=document.querySelectorAll('.recent-badge').length===0&&$('change-sort').classList.contains('hidden');
    out.presetThree=[...$('textsize-seg').querySelectorAll('[data-scale]')].filter(x=>x.dataset.scale!=='custom').length===3;
    document.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit0',key:'0',ctrlKey:true,bubbles:true}));out.shortcutRecovery=settingsTextScale===100;
  }finally{
    Date.now=saved.now;invoke=saved.invoke;appCfg=saved.cfg;state.repo=saved.repo;state.overview=saved.overview;changeFilter=saved.filter;
    closeSettings();applyTheme(appCfg.theme);applyTextScale(appCfg.textScale);applyLanguage(saved.lang);showSettingsPage(saved.page);setView(saved.view);renderChanges();
  }
  return out;
})()`;
async function run(check,win,execute){
  await require('./renderer-caption-fixture').run(check,win,execute);
  const out=await execute(drive);
  for(const [key,value]of Object.entries(out))check('appearance: '+key,value===true,JSON.stringify(value));
  await require('./renderer-recent-performance-fixture').run(check,win,execute);
  const saved=await execute(`({scale:appCfg.textScale,lang:window.i18n.getLanguage(),theme:document.documentElement.dataset.theme})`);
  try{
    for(const percent of [60,100,120]){
      await execute(`(async()=>{await openSettings();showSettingsPage('appearance');applyTextScale(${percent},{instant:true});$('textsize-seg').querySelector('[data-scale="custom"]').click();return true;})()`);
      await new Promise(r=>setTimeout(r,100));
      const geometry=await execute(`(()=>{
        const dialog=document.querySelector('.settings-window'),reset=$('text-scale-reset'),r=reset.getBoundingClientRect(),d=dialog.getBoundingClientRect();
        const zoom=Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'));
        return{fits:d.left>=-1&&d.top>=-1&&d.right<=innerWidth+1&&d.bottom<=innerHeight+1,reachable:r.width*zoom>50&&r.height*zoom>14&&r.left>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1,diagnostic:[innerWidth,innerHeight,d.x,d.y,d.width,d.height,r.x,r.y,r.width,r.height]};
      })()`);
      check('appearance: recoverable at '+percent+'%',geometry.fits&&geometry.reachable,JSON.stringify(geometry));
    }
    win.showInactive();
    const frames=await execute(`(async()=>{
      applyTextScale(100,{instant:true});
      // Chromium updates innerWidth asynchronously after webFrame.setZoomFactor.
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      const samples=[],physicalWidth=innerWidth;
      const sample=()=>{
        const d=document.querySelector('.settings-window').getBoundingClientRect();
        samples.push({scale:Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale')),width:d.width*physicalWidth/innerWidth,caption:$('window-controls').getBoundingClientRect().width*physicalWidth/innerWidth});
      };
      const slider=$('text-scale-slider');
      for(const value of [107,114,120]){
        slider.value=value;slider.dispatchEvent(new Event('input'));sample();
      }
      slider.dispatchEvent(new Event('change'));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);sample();
      return samples;
    })()`);
    check('appearance: drag updates percentage without intermediate zoom frames',frames.length===4&&frames.slice(0,3).every(x=>x.scale===1)&&Math.abs(frames[3].scale-1.2)<.001,JSON.stringify({frames:frames.length}));
    check('appearance: Settings stays stationary throughout zoom',frames.every(x=>Math.abs(x.width-880)<4),JSON.stringify({min:Math.min(...frames.map(x=>x.width)),max:Math.max(...frames.map(x=>x.width))}));
    check('caption: controls follow every animation frame without separate IPC resizing',frames.every(x=>Math.abs(x.caption-138*x.scale)<1));
    win.hide();
    await execute(`(()=>{applyTextScale(100,{instant:true});$('theme-seg').querySelector('[data-theme="pink"]').click();chooseLanguage('ru');showSettingsPage('appearance');return true;})()`);
    check('appearance: Rose choice has no decorative dot',await execute(`getComputedStyle($('theme-seg').querySelector('[data-theme="pink"]'),'::before').content==='none'`));
    win.webContents.debugger.attach('1.3');
    try {
      await win.webContents.debugger.sendCommand('DOM.enable');
      await win.webContents.debugger.sendCommand('CSS.enable');
      const {root}=await win.webContents.debugger.sendCommand('DOM.getDocument');
      for(const theme of ['dark','light','pink']){
        const {nodeId}=await win.webContents.debugger.sendCommand('DOM.querySelector',{nodeId:root.nodeId,selector:'#theme-seg button[data-theme="'+theme+'"]'});
        await execute(`$('theme-seg').querySelector('[data-theme="${theme==='pink'?'dark':'pink'}"]').click()`);
        await win.webContents.debugger.sendCommand('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:['hover']});
        check('appearance: '+theme+' has a single one-second text gleam',await execute(`(()=>{const s=getComputedStyle($('theme-seg').querySelector('[data-theme="${theme}"] span'));return s.animationName==='theme-text-gleam'&&s.animationDuration==='1s'&&s.animationIterationCount==='1';})()`));
        await execute(`$('theme-seg').querySelector('[data-theme="${theme}"]').click()`);
        check('appearance: selected '+theme+' does not animate',await execute(`getComputedStyle($('theme-seg').querySelector('[data-theme="${theme}"] span')).animationName==='none'`));
        await win.webContents.debugger.sendCommand('CSS.forcePseudoState',{nodeId,forcedPseudoClasses:[]});
      }
    }finally{win.webContents.debugger.detach();}
    await execute(`$('theme-seg').querySelector('[data-theme="pink"]').click()`);
    const contrast=await execute(`(()=>{
      const luminance=s=>{const rgb=s.match(/[0-9.]+/g).slice(0,3).map(Number).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;});return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;};
      const root=getComputedStyle(document.documentElement),panel=root.getPropertyValue('--panel').trim(),ratio=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05);};
      const color=value=>{const el=document.createElement('span');el.style.color=value;document.body.append(el);const result=getComputedStyle(el).color;el.remove();return result;};
      const core=['--text','--text-dim','--text-faint'].every(key=>['--bg','--panel','--panel-2','--sidebar','--tabbar','--sel'].every(bg=>ratio(color(root.getPropertyValue(key)),color(root.getPropertyValue(bg)))>=4.5));
      const pairs=[['--tip-fg','--tip-bg'],['--diff-add-fg','--diff-add-bg'],['--diff-del-fg','--diff-del-bg'],['--rl-local-fg','--rl-local-bg'],['--rl-remote-fg','--rl-remote-bg'],['--rl-tag-fg','--rl-tag-bg'],['--pill-fg','--pill-bg'],['--pill-warn-fg','--pill-warn-bg']];
      return core&&pairs.every(([fg,bg])=>ratio(color(root.getPropertyValue(fg)),color(root.getPropertyValue(bg)))>=4.5);
    })()`);
    check('appearance: pink text has accessible contrast',contrast);
    if(process.env.GC_RENDERER_APPEARANCE_CAPTURE==='1'){
      // A hidden Windows window can retain its initial compositor frame even though
      // layout reads are current. Showing without focus supplies the real visual check.
      win.showInactive();
      await new Promise(r=>setTimeout(r,450));
      const dir=path.resolve(process.env.GC_TEST_CACHE_ROOT || path.resolve(__dirname,'../../.cache'));fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,'appearance-pink-preview.png'),(await win.webContents.capturePage()).toPNG());
      win.hide();
    }
  }finally{
    win.webContents.setZoomFactor(Math.max(25,saved.scale||100)/100);
    await execute(`(()=>{closeSettings();applyTheme(${JSON.stringify(saved.theme)});applyTextScale(${JSON.stringify(saved.scale)},{instant:true});applyLanguage(${JSON.stringify(saved.lang)});return true;})()`);
  }
}
module.exports={drive,run};
