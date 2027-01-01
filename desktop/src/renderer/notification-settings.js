'use strict';

window.createNotificationSettings = function ({$,state,t}) {
  const switches = ['commits','queue','removed','locks','sound'];
  const choices = new Map();
  const key = ({repo,remote,branch}) => JSON.stringify([repo,remote,branch]);
  const host = $('notify-projects');
  const counts = new Map();
  const control = name => $('notify-'+name);
  const test = control('test'), result = control('result');
  let generation = 0, feedback = '';
  function renderFeedback() {
    result.textContent = feedback ? t('notify.'+feedback) : '';
    result.classList.toggle('invalid',['error','unsupported','unknown'].includes(feedback));
  }
  test.onclick = async () => {
    const current = generation;
    test.disabled = true;
    feedback = 'sending';
    renderFeedback();
    try {
      const response = await window.api.invoke('app:testNotification',{
        sound:control('sound').checked, language:window.i18n.getLanguage(),
      });
      if (generation !== current) return;
      feedback = response?.ok && ['sent','unsupported','unknown','busy'].includes(response.data)
        ? response.data : 'error';
    } catch { if (generation === current) feedback = 'error'; }
    finally {
      if (generation === current) {
        test.disabled = false;
        renderFeedback();
      }
    }
  };
  function element(tag,cls,text) {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function update() {
    renderFeedback();
    const enabled = $('set-notif').checked;
    $('notification-options').classList.toggle('hidden',!enabled);
    $('notify-targets').classList.toggle('hidden',!control('commits').checked);
    $('notify-count').textContent = t('notify.selected',{n:choices.size});
    $('notify-none').classList.toggle('hidden',choices.size > 0);
    $('notify-none').classList.remove('invalid');
    const selected = new Map();
    for (const {repo} of choices.values()) selected.set(repo,(selected.get(repo)||0)+1);
    for (const [repo,node] of counts) node.textContent = selected.get(repo)||'';
    for (const box of host.querySelectorAll('input[type=checkbox]')) box.disabled = !box.checked && choices.size>=256;
    if (choices.size>=256) $('notify-count').textContent = t('notify.limit');
  }
  function renderBranches(repo,box,branches,failed) {
    box.replaceChildren();
    const options = new Map();
    for (const item of choices.values()) if (item.repo===repo) options.set(key(item),item);
    for (const {name} of branches || []) {
      const slash = name.indexOf('/');
      const remote = name.slice(0,slash), branch = name.slice(slash+1);
      if (slash<1 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(remote) ||
          !branch || branch.length>240 || branch==='HEAD' || branch==='claude-connector') continue;
      const row = {repo,remote,branch};
      options.set(key(row),row);
    }
    if (failed || !options.size) box.append(element('p','',t(failed?'notify.failed':'notify.fetch')));
    if (!options.size) return;
    const search = element('input','');
    search.type = 'search';
    search.placeholder = t('notify.search');
    search.setAttribute('aria-label',search.placeholder);
    if (options.size>8) box.append(search);
    const list = element('div','');
    box.append(list);
    let limit = 50;
    function draw() {
      const filter = search.value.trim().toLowerCase();
      const frag = document.createDocumentFragment();
      let n = 0;
      for (const [id,row] of options) {
        const name = row.remote+'/'+row.branch;
        if (!name.toLowerCase().includes(filter)) continue;
        if (++n>limit) {
          const more = element('button','link',t('notify.more'));
          more.type = 'button';
          more.onclick = () => {limit+=50;draw();};
          frag.append(more);
          break;
        }
        const label = element('label','notify-choice'), cb = element('input','');
        cb.type = 'checkbox';
        cb.checked = choices.has(id);
        cb.disabled = !cb.checked && choices.size>=256;
        cb.onchange = () => {
          if (cb.checked && choices.size<256) choices.set(id,row);
          else {choices.delete(id);cb.checked=false;}
          update();
        };
        label.append(cb,element('bdi','',name));
        frag.append(label);
      }
      list.replaceChildren(frag);
    }
    search.oninput = () => {limit=50;draw();};
    draw();
  }
  function open(cfg) {
    generation++;
    feedback = '';
    test.disabled = false;
    const opts = cfg.notificationOptions || {};
    for (const name of switches) control(name).checked = ['commits','locks'].includes(name) ? opts[name]===true : opts[name]!==false;
    choices.clear();
    counts.clear();
    host.replaceChildren();
    const projects = state.repos || [];
    const saved = new Set(projects.map(r=>r.path));
    for (const row of opts.watches || []) if (saved.has(row.repo)) choices.set(key(row),row);
    if (!projects.length) host.append(element('small','',t('notify.empty')));
    for (const {path:repo,name} of projects) {
      const button = element('button','notify-project');
      button.type='button';
      button.title=repo;
      button.setAttribute('aria-expanded','false');
      const count = element('span','');
      counts.set(repo,count);
      button.append(element('span','',name || repo),count);
      const box = element('div','notify-branches hidden');
      let loaded = false, pending = false;
      button.onclick = async () => {
        const expanded = box.classList.toggle('hidden') === false;
        button.setAttribute('aria-expanded',String(expanded));
        if (!expanded || loaded || pending) return;
        pending = true;
        box.textContent=t('ui.loading');
        try {
          const response = await window.api.invoke('git:branches',{repo});
          if (!response?.ok || !Array.isArray(response.data?.remote)) throw Error();
          if (!box.isConnected) return;
          renderBranches(repo,box,response.data.remote,false);
          loaded = true;
        } catch { if (box.isConnected) renderBranches(repo,box,[],true); }
        finally { pending=false; }
      };
      host.append(button,box);
    }
    update();
  }
  function read() {
    const options = Object.fromEntries(switches.map(name=>[name,control(name).checked]));
    if ($('set-notif').checked && options.commits && !choices.size) {
      $('notify-none').classList.add('invalid');
      control('commits').focus();
      return null;
    }
    return {...options,watches:[...choices.values()]};
  }
  $('set-notif').onchange = control('commits').onchange = update;
  return {open,read,update};
};
