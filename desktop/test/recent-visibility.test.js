'use strict';
const assert=require('assert/strict'),{create}=require('../src/renderer/recent-visibility');
let count=0,callback,observed=new Set(),updates=[],animationQueries=0,cancelled=0;
const check=(ok,label)=>{assert(ok,label);count++;};
class Observer{constructor(cb,opts){callback=cb;assert.equal(opts.root,'viewport');}observe(row){observed.add(row);}unobserve(row){observed.delete(row);}disconnect(){observed.clear();}}
const rows=Array.from({length:15000},()=>{const classes=new Set(),properties=new Map();return{classes,properties,style:{setProperty:(key,value)=>properties.set(key,value)},getAnimations(){animationQueries++;return[{cancel(){cancelled++;}}];},classList:{add:name=>classes.add(name),remove:(...names)=>names.forEach(name=>classes.delete(name))}};});
const tracker=create({root:'viewport',Observer,onVisible:row=>updates.push(row)});
tracker.sync(rows);check(tracker.size===15000&&observed.size===15000,'one observer covers the live list');
callback(rows.map((target,i)=>({target,isIntersecting:i<15})));check(tracker.visibleCount===15&&updates.length===15,'only 15 visible rows animate, not all 15000');
check(animationQueries===0,'offscreen targets do not query animation state');
callback([{target:rows[0],isIntersecting:false}]);check(cancelled===1&&animationQueries===1,'scrolling away releases the running compositor animation');
const firstName=rows[0].properties.get('--recent-clock-animation');
callback([{target:rows[0],isIntersecting:true}]);
check(rows[0].properties.get('--recent-clock-animation')!==firstName,'re-entering creates a fresh CSS animation name after compositor cancellation');
const secondName=rows[0].properties.get('--recent-clock-animation');
callback([{target:rows[0],isIntersecting:true}]);
check(rows[0].properties.get('--recent-clock-animation')===secondName,'duplicate visible notifications do not restart live clocks');
for(let turn=0;turn<30;turn++){tracker.sync(rows.slice(turn,turn+100));callback([{target:rows[turn],isIntersecting:true}]);}
check(tracker.size===100&&observed.size===100,'staging/filtering releases retired targets');
tracker.sync([],false);check(tracker.size===0&&tracker.visibleCount===0&&observed.size===0,'hidden window releases every animation target');
callback([{target:rows[0],isIntersecting:true}]);check(tracker.visibleCount===0,'late hidden callbacks cannot restart animations');
tracker.sync(rows.slice(0,10));callback([{target:rows[0],isIntersecting:true}]);
tracker.dispose();check(tracker.size===0&&observed.size===0&&!rows[0].classes.has('recent-visible'),'dispose releases observer and classes');
callback([{target:rows[0],isIntersecting:true}]);check(tracker.visibleCount===0,'unload ignores queued callbacks');
console.log(`ALL PASS: recent visibility ${count} checks; 15000 files`);
