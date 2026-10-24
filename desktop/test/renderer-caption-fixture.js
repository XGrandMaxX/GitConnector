'use strict';
const fs = require('fs'), path = require('path');
async function run(check, win, execute) {
  const saved = await execute(`({scale:settingsTextScale,theme:document.documentElement.dataset.theme,language:window.i18n.getLanguage()})`);
  const bounds = win.getBounds(), visible = win.isVisible();
  try {
    await execute(`(async()=>{closeSettings();await openSettings();return true;})()`);
    win.setSize(960, 600);
    for (const theme of ['dark', 'light', 'pink']) for (const percent of [15, 50, 75, 100, 125, 150, 200]) {
      const result = await execute(`(()=>{
        applyTheme(${JSON.stringify(theme)});applyTextScale(${percent},{instant:true});
        const host=$('window-controls'),r=host.getBoundingClientRect(),h=$('tabbar').getBoundingClientRect();
        const zoom=Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'));
        const buttons=[...host.querySelectorAll('button')].map(b=>b.getBoundingClientRect());
        const icon=host.querySelector('svg').getBoundingClientRect(),usage=$('usage-chips').getBoundingClientRect();
        const dialog=document.querySelector('.settings-window').getBoundingClientRect();
        return {fits:r.left>=0&&Math.abs(r.right-innerWidth)<1&&r.top===0&&r.bottom<=h.bottom+.5,
          height:r.height*zoom,width:r.width*zoom,icon:icon.width*zoom,usageFits:usage.right<=r.left+1,
          settingsBelowCaption:dialog.top>=r.bottom+.5,
          buttonsFit:buttons.every(b=>b.top>=r.top-.1&&b.bottom<=r.bottom+.1&&b.left>=r.left-.1&&b.right<=r.right+.1)};
      })()`);
      check('caption: '+theme+' controls and glyphs fit at '+percent+'%', result.fits && result.buttonsFit && result.usageFits && result.settingsBelowCaption &&
        Math.abs(result.height-38*percent/100)<.8 && Math.abs(result.width-138*percent/100)<.8 && Math.abs(result.icon-12*percent/100)<.5,
      JSON.stringify(result));
      if (process.env.GC_RENDERER_CAPTION_CAPTURE === '1' && ((theme === 'dark' && percent === 75) || (theme === 'pink' && percent === 200))) {
        win.showInactive();
        await new Promise(resolve=>setTimeout(resolve,180));
        const target=path.resolve(__dirname,'../../.cache','caption-'+theme+'-'+percent+'.png');
        fs.writeFileSync(target,(await win.webContents.capturePage({x:0,y:0,width:960,height:100})).toPNG());
      }
    }
    const behavior = await execute(`(async()=>{
      applyTextScale(75,{instant:true});applyLanguage('ru');await openSettings();
      const close=$('window-close'),r=close.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
      const overlayReachable=hit===close||close.contains(hit);
      const strips=document.querySelectorAll('.drag-strip').length;wireTitlebar();wireTitlebar();
      const oneWire=document.querySelectorAll('.drag-strip').length===strips;
      window.probe.resetWindowControlCalls();
      $('window-minimize').click();$('window-maximize').click();await new Promise(r=>setTimeout(r,20));
      const restored=$('window-maximize').getAttribute('aria-label')==='Восстановить размер окна'&&
        getComputedStyle(document.querySelector('.caption-restore')).display!=='none'&&getComputedStyle(document.querySelector('.caption-maximize')).display==='none';
      $('window-maximize').click();await new Promise(r=>setTimeout(r,20));$('window-close').click();await new Promise(r=>setTimeout(r,20));
      const commands=window.probe.windowControlCalls().join('|')==='minimize|maximize|maximize|close';
      await window.probe.emit('app:windowState',{customControls:true,available:true,maximized:true,fullscreen:false,minimizable:false,maximizable:true,closable:false});
      const stateUpdated=$('window-minimize').disabled&&$('window-close').disabled&&$('window-controls').classList.contains('maximized');
      await window.probe.emit('app:windowState',{customControls:true,available:true,maximized:false,fullscreen:false,minimizable:true,maximizable:true,closable:true});
      return {overlayReachable,oneWire,restored,commands,stateUpdated};
    })()`);
    for (const [key,value] of Object.entries(behavior)) check('caption: '+key,value === true);
  } finally {
    win.setBounds(bounds);
    if (!visible) win.hide();
    await execute(`(()=>{closeSettings();applyTextScale(${saved.scale},{instant:true});applyTheme(${JSON.stringify(saved.theme)});applyLanguage(${JSON.stringify(saved.language)});return true;})()`);
  }
}
module.exports = { run };
