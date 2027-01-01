'use strict';

// Shared, pure rules: the settings store and sandboxed renderer use the same bounds.
(() => {
  const languages = [
    ['en','English','English'],['ru','Русский','Russian'],['es','Español','Spanish'],
    ['fr','Français','French'],['de','Deutsch','German'],['pt-BR','Português (Brasil)','Portuguese'],
    ['it','Italiano','Italian'],['zh-CN','简体中文','Chinese Simplified'],['zh-TW','繁體中文','Chinese Traditional'],
    ['ja','日本語','Japanese'],['ko','한국어','Korean'],['ar','العربية','Arabic'],
    ['hi','हिन्दी','Hindi'],['bn','বাংলা','Bengali'],['tr','Türkçe','Turkish'],
    ['vi','Tiếng Việt','Vietnamese'],['id','Bahasa Indonesia','Indonesian'],['th','ไทย','Thai'],
    ['fa','فارسی','Persian'],['uk','Українська','Ukrainian'],['pl','Polski','Polish'],
    ['nl','Nederlands','Dutch'],['sv','Svenska','Swedish'],['da','Dansk','Danish'],
    ['fi','Suomi','Finnish'],['cs','Čeština','Czech'],['ro','Română','Romanian'],
    ['el','Ελληνικά','Greek'],['he','עברית','Hebrew'],['kk','Қазақша','Kazakh'],
  ].map(([code,name,english]) => Object.freeze({code,name,english}));
  const codes = new Set(languages.map(x=>x.code));
  function scale(value) {
    if(value===null||typeof value==='boolean'||(typeof value==='string'&&!value.trim()))return 100;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(60,Math.min(120,Math.round(n))) : 100;
  }
  // Fractional zoom frames re-rasterize every glyph and move the slider under
  // the pointer. Commit a whole percentage once, on the control's change event.
  function scaleTransition({apply}) {
    let current;
    return Object.freeze({
      set(value,{instant=false}={}) {
        const next=scale(value);
        if(next===current&&!instant)return;
        current=next;
        apply(next);
      },
    });
  }
  function language(value) { return codes.has(value) ? value : 'en'; }
  function theme(value) { return ['dark','light','pink','terminal'].includes(value) ? value : 'dark'; }
  function phase(at, now=Date.now()) {
    if (!Number.isFinite(at) || at <= 0 || at > now + 5000) return '';
    const age = Math.max(0,now-at);
    return age < 60000 ? 'fresh' : age < 240000 ? 'recent' : age < 420000 ? 'fading' : age < 600000 ? 'old' : '';
  }
  function recentFilter(value){return ['all','flash','clocks'].includes(value)?value:'all';}
  function matchesRecent(file,times,kind='all',now=Date.now()){
    const p=phase(timestamp(times.get(file.path),file.untracked===true),now);
    return !!p&&(kind==='flash'?p==='fresh':kind==='clocks'?p!=='fresh':true);
  }
  function timestamp(meta, added=false) {
    if (!meta) return 0;
    const valid=value=>Number.isFinite(Number(value))&&Number(value)>0?Number(value):0;
    const m=valid(meta.modifiedMs),b=valid(meta.createdMs);
    return added ? Math.max(m,b) : m;
  }
  function newest(a,b,times) {
    const at=x=>timestamp(times.get(x.path),x.untracked===true);
    return at(b)-at(a) || a.path.localeCompare(b.path);
  }
  function search(query,locale='en') {
    const fold=x=>String(x).normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase();
    const q=fold(query).trim();
    let display;try{display=new Intl.DisplayNames([language(locale)],{type:'language'});}catch{}
    return languages.filter(x=>fold(`${x.name} ${x.english} ${x.code} ${display?.of(x.code)||''}`).includes(q));
  }
  const api=Object.freeze({languages:Object.freeze(languages),scale,scaleTransition,language,theme,phase,timestamp,newest,search,recentFilter,matchesRecent});
  if (typeof module==='object'&&module.exports) module.exports=api;
  else window.appearance=api;
})();
