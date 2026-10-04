'use strict';
(() => {
  function create({fetchTimes,onUpdate,now=Date.now,schedule=setTimeout,cancel=clearTimeout}) {
    let repo='',enabled=false,active=true,epoch=0,revision=0,running=false,timer=null;
    const times=new Map(),versions=new Map();let paths=[];
    function clearTimer(){if(timer!==null)cancel(timer);timer=null;}
    function arm() {
      clearTimer();if(!enabled||!active)return;
      let delay=Infinity;const at=now();
      for(const value of times.values())for(const stamp of [value.modifiedMs,value.createdMs]) {
        if(stamp<=0||stamp>at+5000)continue;
        for(const boundary of [60000,180000,360000]){const left=stamp+boundary-at;if(left>0)delay=Math.min(delay,left);}
      }
      if(Number.isFinite(delay))timer=schedule(()=>{timer=null;onUpdate(false);arm();},Math.max(1000,delay));
    }
    async function pump() {
      if(running||!enabled||!active||!repo)return;
      running=true;const start=epoch,owner=repo;let changed=false,failed=false;
      try {
        const missing=paths.filter(p=>!times.has(p));
        for(let i=0;i<missing.length;i+=512) {
          if(!enabled||epoch!==start||repo!==owner)break;
          const batch=missing.slice(i,i+512),seen=new Map(batch.map(p=>[p,versions.get(p)||0]));
          let response;
          try{response=await fetchTimes(owner,batch);}catch{failed=true;break;}
          if(!enabled||epoch!==start||repo!==owner)break;
          if(!response||response.enabled===false||!Array.isArray(response.files)){failed=true;break;}
          const returned=new Map(response.files.map(x=>[x.path,x]));
          for(const p of batch) {
            if((versions.get(p)||0)!==seen.get(p)||!versions.has(p))continue;
            const meta=returned.get(p);
            times.set(p,{modifiedMs:Number(meta?.modifiedMs)||0,createdMs:Number(meta?.createdMs)||0,checkedAt:now()});changed=true;
          }
        }
      } finally {
        running=false;
        if(enabled&&repo===owner&&epoch===start){if(changed)onUpdate(true);arm();}
        if(!failed&&enabled&&active&&paths.some(p=>!times.has(p)))queueMicrotask(pump);
      }
    }
    function sync(nextRepo,on,items) {
      if(repo!==nextRepo||enabled!==on){epoch++;clearTimer();times.clear();versions.clear();}
      repo=nextRepo;enabled=on===true;
      paths=enabled?Array.from(new Set(items.map(x=>typeof x==='string'?x:x.path))):[];
      const keep=new Set(paths);
      for(const p of versions.keys())if(!keep.has(p)){versions.delete(p);times.delete(p);}
      for(const p of paths)if(!versions.has(p))versions.set(p,++revision);
      // A watcher can be unavailable on removable/network volumes. Existing list
      // refreshes occasionally revalidate metadata; aging alone never adds I/O timers.
      const at=now();
      for(const [p,value]of times)if(at-value.checkedAt>=30000){times.delete(p);versions.set(p,++revision);}
      if(enabled){pump();arm();}
    }
    function invalidate(changed) {
      const selected=Array.isArray(changed)?changed:paths;
      for(const p of selected)if(versions.has(p)){times.delete(p);versions.set(p,++revision);}
      if(enabled)pump();
    }
    function setActive(value){if(active!==(value===true))epoch++;active=value===true;arm();if(active)pump();}
    function dispose(){enabled=false;epoch++;paths=[];times.clear();versions.clear();clearTimer();}
    return {times,sync,invalidate,setActive,dispose};
  }
  const api=Object.freeze({create});
  if(typeof module==='object'&&module.exports)module.exports=api;else window.recentFiles=api;
})();
