'use strict';
(() => {
  // One viewport observer; no per-file timers, scroll listeners or geometry loops.
  function create({root,onVisible,Observer=IntersectionObserver}){
    const observed=new Set(),visible=new Set(),phases=new WeakMap();let active=true,disposed=false;
    function stop(row){
      const wasVisible=visible.delete(row);
      row.classList.remove('recent-visible','recent-flash','recent-expiring');
      // Explicitly release compositor animations when a visible row leaves. Only
      // the handful of visible rows need this; never query every offscreen row.
      if(wasVisible)for(const animation of row.getAnimations?.({subtree:true})||[])animation.cancel();
    }
    const observer=new Observer(entries=>{
      if(disposed||!active)return;
      for(const entry of entries){
        const row=entry.target;if(!observed.has(row))continue;
        if(entry.isIntersecting){
          if(!visible.has(row)){
            // Chromium may skip style resolution offscreen. Cancelling an old CSS
            // animation then reusing the same name can leave it permanently cancelled
            // even after the class returns. Alternate two equivalent names so each
            // viewport entry creates a fresh animation, without reflow or retained
            // Animation objects. Weak keys disappear with retired file rows.
            const phase=!phases.get(row);phases.set(row,phase);
            row.style?.setProperty('--recent-clock-animation',phase?'recent-clock-tick':'recent-clock-tick-alt');
          }
          visible.add(row);row.classList.add('recent-visible');onVisible(row);
        }
        else stop(row);
      }
    },{root,threshold:0});
    function sync(rows,on=true){
      active=on===true;
      const wanted=new Set(active?rows:[]);
      for(const row of observed)if(!wanted.has(row)){
        observer.unobserve(row);observed.delete(row);stop(row);
      }
      if(!disposed)for(const row of wanted)if(!observed.has(row)){observed.add(row);observer.observe(row);}
    }
    function dispose(){sync([],false);disposed=true;observer.disconnect();}
    return {sync,dispose,isVisible:row=>visible.has(row),get size(){return observed.size;},get visibleCount(){return visible.size;}};
  }
  const api=Object.freeze({create});
  if(typeof module==='object'&&module.exports)module.exports=api;else window.recentVisibility=api;
})();
