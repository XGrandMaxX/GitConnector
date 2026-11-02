'use strict';
async function run(check,win,execute){
  win.showInactive();
  await execute(`window.probe.emit('app:visibility',{visible:true})`);
  try{
    const out=await execute(`(async()=>{
      const saved={cfg:appCfg,repo:state.repo,overview:state.overview,view:state.view,invoke,filter:changeFilter};
      const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms)),out={};
      try{
        appCfg={...appCfg,recentFileIndicators:true,changeSort:'recent',recentFilter:'clocks'};
        state.repo='D:/Projects/AnimationDemo';setView('changes');changeFilter='all';
        const now=Date.now(),files=Array.from({length:2000},(_,i)=>({path:'src/demo-'+String(i).padStart(5,'0')+'.cs',code:'M'}));
        const stamps=new Map(files.map((file,i)=>[file.path,now-70000-i*10]));
        state.overview={locks:{},status:{staged:[],unstaged:files,untracked:[],conflicted:[]}};
        invoke=async(channel,payload)=>channel==='repo:fileTimes'?{files:payload.paths.map(path=>({path,modifiedMs:stamps.get(path)}))}:channel==='app:setSettings'?appCfg:saved.invoke(channel,payload);
        renderChanges();await tick(150);
        const pane=$('list-unstaged'),first=changeRowIndex.get('u:'+files[0].path),last=changeRowIndex.get('u:'+files.at(-1).path);
        pane.scrollTop=0;await tick(100);
        const clockAnimations=()=>document.getAnimations().filter(a=>a.effect?.target?.classList?.contains('clock-minute')||a.effect?.target?.classList?.contains('clock-hour'));
        out.allRows=$('list-unstaged').children.length===2000;
        out.viewportBounded=recentVisibility.visibleCount>0&&recentVisibility.visibleCount<50&&clockAnimations().length<=recentVisibility.visibleCount*2;
        out.onlyVisibleAnimate=matchMedia('(prefers-reduced-motion: reduce)').matches||first.getAnimations({subtree:true}).length===2&&last.getAnimations({subtree:true}).length===0;
        for(const row of pane.children)row.classList.add('stage-move-feedback');
        out.stageFeedbackVisibleOnly=last.getAnimations({subtree:true}).length===0;
        for(const row of pane.children)row.classList.remove('stage-move-feedback');
        out.diagnostic={observed:recentVisibility.size,visible:recentVisibility.visibleCount,animations:clockAnimations().length,first:first.getAnimations({subtree:true}).length,last:last.getAnimations({subtree:true}).length,scroll:pane.scrollTop,height:pane.clientHeight,hidden:document.hidden};
        const gaps=[];await new Promise(resolve=>{let before=performance.now(),start=before;const frame=time=>{gaps.push(time-before);before=time;if(time-start<600)requestAnimationFrame(frame);else resolve();};requestAnimationFrame(frame);});
        const sorted=gaps.filter(x=>x>0).sort((a,b)=>a-b),median=sorted[Math.floor(sorted.length/2)];
        out.frames={count:sorted.length,medianMs:Math.round(median*10)/10,p95Ms:Math.round(sorted[Math.floor(sorted.length*.95)]*10)/10};
        out.smooth=sorted.length>=12&&median<40;
        pane.scrollTop=pane.scrollHeight;
        for(let i=0;i<20&&first.classList.contains('recent-visible');i++)await tick(25);
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        out.scrollDiagnostic={top:pane.scrollTop,firstTop:first.getBoundingClientRect().top,rootTop:pane.getBoundingClientRect().top,visible:recentVisibility.visibleCount,firstVisible:first.classList.contains('recent-visible'),animations:clockAnimations().length,firstAnimations:first.getAnimations({subtree:true}).map(x=>x.animationName||x.transitionProperty||'unknown')};
        out.scrolledOutStopped=!first.classList.contains('recent-visible')&&first.getAnimations({subtree:true}).length===0&&clockAnimations().length<=recentVisibility.visibleCount*2;
        pane.scrollTop=0;
        for(let i=0;i<20&&!first.classList.contains('recent-visible');i++)await tick(25);
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        out.scrolledBackRestarts=first.classList.contains('recent-visible')&&(matchMedia('(prefers-reduced-motion: reduce)').matches||first.getAnimations({subtree:true}).length===2);
        out.backDiagnostic={top:pane.scrollTop,firstTop:first.getBoundingClientRect().top,rootTop:pane.getBoundingClientRect().top,visible:recentVisibility.visibleCount,firstVisible:first.classList.contains('recent-visible'),animations:first.getAnimations({subtree:true}).map(x=>x.animationName||x.transitionProperty||'unknown')};
        out.repeatedViewportRestarts=true;
        for(let turn=0;turn<6;turn++){
          pane.scrollTop=pane.scrollHeight;
          for(let i=0;i<20&&first.classList.contains('recent-visible');i++)await tick(25);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          pane.scrollTop=0;
          for(let i=0;i<20&&!first.classList.contains('recent-visible');i++)await tick(25);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
          if(!first.classList.contains('recent-visible')||!matchMedia('(prefers-reduced-motion: reduce)').matches&&first.getAnimations({subtree:true}).length!==2){out.repeatedViewportRestarts=false;break;}
        }
        const stamp=stamps.get(files[0].path);stamps.set(files[0].path,Date.now());
        recency.invalidate([files[0].path]);await tick(100);
        out.refilterOnEdit=!changeRowIndex.has('u:'+files[0].path);
        // Observe the transient flash itself; a fixed pause may outlive it.
        let sawLightning=false,finishLightning,lightningTimer;
        const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)').matches;
        const lightningStarted=new Promise(resolve=>{finishLightning=resolve;});
        const onLightning=event=>{
          const row=event.target.closest?.('li');
          if(event.animationName!=='recent-lightning-flash'||row!==changeRowIndex.get('u:'+files[0].path))return;
          sawLightning=row.classList.contains('recent-flash')&&row.querySelector('.recent-badge').classList.contains('fresh')&&recentVisibility.isVisible(row);
          finishLightning();
        };
        document.addEventListener('animationstart',onLightning,true);
        try{
          lightningTimer=setTimeout(finishLightning,5000);
          selectRecentFilter('all');
          if(reducedMotion){
            for(let i=0;i<40;i++){
              const row=changeRowIndex.get('u:'+files[0].path);
              if(row?.classList.contains('recent-flash')&&recentVisibility.isVisible(row))break;
              await tick(25);
            }
          }else await lightningStarted;
          const newest=changeRowIndex.get('u:'+files[0].path);
          out.visibleLightning=!!newest&&newest.querySelector('.recent-badge').classList.contains('fresh')&&(reducedMotion?newest.classList.contains('recent-flash')&&recentVisibility.isVisible(newest):sawLightning);
          out.lightningDiagnostic={event:sawLightning,reducedMotion,visible:!!newest&&recentVisibility.isVisible(newest),flash:!!newest&&newest.classList.contains('recent-flash')};
        }finally{clearTimeout(lightningTimer);document.removeEventListener('animationstart',onLightning,true);}
        const oldNow=Date.now;
        try{Date.now=()=>stamps.get(files[0].path)+599600;renderChanges();await tick(50);
          out.fadeBeforeExpiry=changeRowIndex.get('u:'+files[0].path)?.classList.contains('recent-expiring');
          Date.now=()=>stamps.get(files[0].path)+600000;renderChanges();
          out.expiresCleanly=!changeRowIndex.has('u:'+files[0].path);
        }finally{Date.now=oldNow;}
        for(let i=0;i<6;i++){selectRecentFilter('flash');selectRecentFilter('clocks');}
        await tick(100);out.noObserverGrowth=recentVisibility.size<=2000;
      }finally{
        invoke=saved.invoke;appCfg=saved.cfg;state.repo=saved.repo;state.overview=saved.overview||{status:{staged:[],unstaged:[],untracked:[],conflicted:[]},locks:{}};changeFilter=saved.filter;setView(saved.view);renderChanges();state.overview=saved.overview;
      }
      return out;
    })()`);
    for(const [key,value]of Object.entries(out))if(!['frames','diagnostic','scrollDiagnostic','backDiagnostic','lightningDiagnostic'].includes(key))check('recent performance: '+key,value===true,JSON.stringify(key==='visibleLightning'?out.lightningDiagnostic:key==='smooth'?out.frames:key==='scrolledOutStopped'?out.scrollDiagnostic:key==='scrolledBackRestarts'?out.backDiagnostic:out.diagnostic));
    console.log('Recent animation frames: '+JSON.stringify(out.frames)+'; 2000 live files');
    win.webContents.setBackgroundThrottling(true);win.hide();
    await execute(`window.probe.emit('app:visibility',{visible:false})`);
    await new Promise(resolve=>setTimeout(resolve,80));
    const hidden=await execute(`({count:recentVisibility.visibleCount,size:recentVisibility.size,visible:recentWindowVisible,hidden:document.hidden,enabled:appCfg.recentFileIndicators,view:state.view})`);
    check('recent performance: hidden window releases animation targets',hidden.count===0&&hidden.size===0,JSON.stringify(hidden));
  }finally{win.webContents.setBackgroundThrottling(false);win.hide();await execute(`window.probe.emit('app:visibility',{visible:true})`);}
}
module.exports={run};
