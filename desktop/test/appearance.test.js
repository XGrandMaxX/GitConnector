'use strict';
const assert=require('assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),vm=require('vm');
const api=require('../src/renderer/appearance'),locales=require('../src/renderer/locales');
let count=0;
function check(value,message){assert(value,message);count++;}
for(const [input,expected] of [[15,60],[200,120],[400,120],[-100,60],[999,120],[85.6,86],['75',75],[null,100],[true,100],['',100],[undefined,100],[Infinity,100],['bad',100]])check(api.scale(input)===expected,'scale is bounded and old 400% preferences recover');
check(api.languages.length===30&&new Set(api.languages.map(x=>x.code)).size===30,'30 distinct searchable languages');
check(api.language('bad')==='en'&&api.language('en')==='en'&&api.theme('pink')==='pink','safe language and theme defaults');
for(const [query,locale,code] of [['French','en','fr'],['Français','en','fr'],['Francais','en','fr'],['француз','ru','fr'],['日本','en','ja'],['Қазақ','en','kk'],['zh-TW','en','zh-TW']])check(api.search(query,locale).some(x=>x.code===code),'search matches native, English, localized and accent-folded names');
check(api.search('unmatched_language').length===0,'empty search is real');
const now=1000000;
for(const [age,phase] of [[0,'fresh'],[59999,'fresh'],[60000,'recent'],[239999,'recent'],[240000,'fading'],[419999,'fading'],[420000,'old'],[599999,'old'],[600000,''],[now,'']])check(api.phase(now-age,now)===phase,'exact age boundary');
check(api.phase(now+6000,now)===''&&api.phase(NaN,now)===''&&api.phase(0,now)==='','no fabricated or far-future recency');
const meta={modifiedMs:1,createdMs:4};
check(api.timestamp(meta)===1&&api.timestamp(meta,true)===4&&api.timestamp({modifiedMs:Infinity})===0,'copied additions use creation time but tracked files use modification time');
const times=new Map([['a',{modifiedMs:100}],['z',{modifiedMs:300}],['b',{modifiedMs:100}],['c',{modifiedMs:1,createdMs:200}]]);
check(['a','z','unknown','b','c'].map(p=>({path:p,untracked:p==='c'})).sort((a,b)=>api.newest(a,b,times)).map(x=>x.path).join(',')==='z,c,a,b,unknown','newest globally first; stable paths break ties; unknown last');
const recentTimes=new Map([['new',{modifiedMs:now}],['clock',{modifiedMs:now-240000}],['old',{modifiedMs:now-600000}]]);
for(const [name,kind,expected]of [['new','flash',true],['new','clocks',false],['clock','clocks',true],['clock','flash',false],['old','all',false],['unknown','all',false]])check(api.matchesRecent({path:name},recentTimes,kind,now)===expected,'recent filters exclude unknown and expired times');
const sandbox={window:{uiLocales:locales},Intl};sandbox.window.window=sandbox.window;
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src/renderer/i18n.js'),'utf8'),sandbox);
const i18n=sandbox.window.i18n;
for(const {code} of api.languages){
  i18n.setLanguage(code);check(i18n.getLanguage()===code,'language actually selectable');
  for(const key of ['ui.settings','ui.stageAll','ui.unstageAll','ui.language','ui.pink','language.search','scale.custom','recent.setting','recent.hint','recent.sortRecent','recent.changedAt'])check(i18n.t(key)!==key,'main and new settings have real translations');
  check(i18n.t('recent.changedAt',{time:'TIME'}).includes('TIME'),'timestamp placeholder preserved');
}
const coreKeys=Object.keys(locales.fr);
for(const bundle of Object.values(locales))check(coreKeys.length>=62&&coreKeys.every(k=>bundle[k]?.trim()),'new language bundle has complete curated core coverage');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'appearance-'));
try{
  const load=()=>{const mod=require.resolve('../src/main/app-settings');delete require.cache[mod];const settings=require(mod);settings.init(temp);return settings;};
  let settings=load(),d=settings.get();
  check(d.language==='en'&&d.recentFileIndicators===false&&d.textScale===100&&d.changeSort==='path','fresh defaults are English, 100%, indicators off');
  settings.set({language:'ru',textScale:85,theme:'pink',recentFileIndicators:true,changeSort:'recent'});
  d=load().get();check(d.language==='ru'&&d.textScale===85&&d.theme==='pink'&&d.changeSort==='recent','saved choices survive restart');
  settings=load();d=settings.set({language:'unknown',theme:'invalid',textScale:500,recentFileIndicators:false,changeSort:'recent'});
  check(d.language==='en'&&d.theme==='dark'&&d.textScale===120&&d.changeSort==='path','persisted values use the same validated rules');
}finally{fs.rmSync(temp,{recursive:true,force:true});}
console.log(`ALL PASS: appearance ${count} checks`);
