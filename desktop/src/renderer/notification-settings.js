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
  const picker = control('picker'), list = control('branches'), edit = control('edit');
  const search = control('search'), filter = control('project-search'), only = control('selected');
  const cache = new Map();
  let projects = [], draft = null, current = null, rows = [], limit = 50, request = 0;

  function summary(selection) {
    const projects = new Set([...selection.values()].map(row=>row.repo)).size;
    return t('notify.summary',{projects,branches:selection.size});
  }
  function update() {
    renderFeedback();
    $('notification-options').classList.toggle('hidden',!$('set-notif').checked);
    control('targets').classList.toggle('hidden',!control('commits').checked);
    const single = choices.size===1 && choices.values().next().value;
    const project = single && projects.find(r=>r.path===single.repo);
    const count=control('count');
    count.textContent = !choices.size ? t('notify.none') : project
      ? (project.name || project.path)+'  /  '+single.remote+'/'+single.branch : summary(choices);
    count.title = count.textContent;
    count.classList.remove('invalid');
  }
  function countDraft() {
    const selected = new Map();
    for (const {repo} of draft.values()) selected.set(repo,(selected.get(repo)||0)+1);
    for (const [repo,node] of counts) node.textContent = selected.get(repo)||'';
    control('total').textContent = draft.size>=256 ? t('notify.limit') : draft.size ? summary(draft) : t('notify.none');
    control('done').disabled = !draft.size;
  }
  function showProjects() {
    const query = filter.value.trim().toLowerCase();
    const frag = document.createDocumentFragment();
    counts.clear();
    for (const p of projects) {
      const label = p.name || p.path;
      if (!label.toLowerCase().includes(query)) continue;
      const button = element('button','notify-project');
      button.type='button';
      button.title=p.path;
      button.setAttribute('aria-pressed',String(p===current));
      const count=element('span','');
      counts.set(p.path,count);
      button.append(element('bdi','',label),count);
      button.onclick=()=>selectProject(p);
      frag.append(button);
    }
    if (!frag.childElementCount) frag.append(element('p','',t(projects.length?'notify.noMatches':'notify.empty')));
    host.replaceChildren(frag);
    countDraft();
  }
  function draw() {
    if (!draft || !current || list.getAttribute('aria-busy')==='true') return;
    const query = search.value.trim().toLowerCase();
    const frag=document.createDocumentFragment();
    if (!cache.has(current.path)) {
      const retry=element('button','',t('common.retry'));
      retry.type='button';
      retry.onclick=()=>selectProject(current);
      frag.append(element('p','',t('notify.failed')),retry);
    }
    let n=0;
    for (const [id,row] of rows) {
      const selected=draft.has(id), name=row.remote+'/'+row.branch;
      if ((only.checked && !selected) || !name.toLowerCase().includes(query)) continue;
      if (++n>limit) {
        const more=element('button','link',t('notify.more'));
        more.type='button';
        more.onclick=()=>{limit+=50;draw();};
        frag.append(more);
        break;
      }
      const label=element('label','notify-choice'), cb=element('input','');
      cb.type='checkbox';
      cb.checked=selected;
      cb.disabled=!selected && draft.size>=256;
      cb.onchange=()=>{
        if(cb.checked && draft.size<256) draft.set(id,row);
        else draft.delete(id);
        countDraft();
        if (only.checked) draw();
        else if (draft.size===256 || draft.size===255) {
          for (const input of list.querySelectorAll('input:not(:checked)')) input.disabled = draft.size>=256;
        }
      };
      const ref=element('bdi','');
      ref.append(element('span','',row.remote+'/'),document.createTextNode(row.branch));
      label.append(cb,ref);
      frag.append(label);
    }
    if (!n && cache.has(current.path)) frag.append(element('p','',t(!rows.size?'notify.fetch':
      only.checked && !query ? 'notify.noneSelected' : 'notify.noMatches')));
    list.replaceChildren(frag);
  }
  async function selectProject(p) {
    const ticket=++request, repo=p.path;
    current=p;
    for (const [path,count] of counts) count.parentElement.setAttribute('aria-pressed',String(path===repo));
    control('project-name').textContent=p.name || repo;
    control('project-name').title=repo;
    search.value='';
    limit=50;
    list.scrollTop=0;
    list.setAttribute('aria-busy','true');
    list.textContent=t('ui.loading');
    if (!cache.has(repo)) {
      const task=window.api.invoke('git:branches',{repo}).then(response=>{
        if (!response?.ok || !Array.isArray(response.data?.remote)) throw Error();
        return response.data.remote;
      }).catch(()=>{
        if(cache.get(repo)===task) cache.delete(repo);
        return [];
      });
      cache.set(repo,task);
    }
    const branches=await cache.get(repo);
    if (ticket!==request || !draft) return;
    rows=new Map();
    for (const item of draft.values()) if (item.repo===repo) rows.set(key(item),item);
    for (const {name} of branches) {
      const slash=name.indexOf('/');
      const remote=name.slice(0,slash),branch=name.slice(slash+1);
      if (slash<1 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}$/.test(remote) ||
          !branch || branch.length>240 || branch==='HEAD' || branch==='claude-connector') continue;
      const row={repo,remote,branch};
      rows.set(key(row),row);
    }
    list.setAttribute('aria-busy','false');
    draw();
  }
  function closePicker() {
    ++request;
    draft=null;
    rows=[];
    current=null;
    counts.clear();
    cache.clear();
    host.replaceChildren();
    list.replaceChildren();
    if(picker.open) picker.close();
  }
  edit.onclick=()=>{
    draft=new Map(choices);
    filter.value=search.value='';
    only.checked=false;
    const first=projects.find(p=>p.path===state.repo) ||
      projects.find(p=>p.path===draft.values().next().value?.repo) || projects[0];
    showProjects();
    control('project-name').textContent='';
    search.disabled=only.disabled=!first;
    if(first) selectProject(first);
    picker.showModal();
    counts.get(first?.path)?.parentElement.scrollIntoView({block:'nearest'});
    search.focus();
  };
  filter.oninput=showProjects;
  search.oninput=only.onchange=()=>{limit=50;list.scrollTop=0;draw();};
  control('cancel').onclick=control('close').onclick=closePicker;
  picker.oncancel=event=>{event.preventDefault();closePicker();};
  picker.onkeydown=event=>event.stopPropagation();
  control('done').onclick=()=>{
    choices.clear();
    for(const [id,row] of draft) choices.set(id,row);
    closePicker();
    update();
  };
  function open(cfg) {
    closePicker();
    generation++;
    feedback = '';
    test.disabled = false;
    const opts = cfg.notificationOptions || {};
    for (const name of switches) control(name).checked = ['commits','locks'].includes(name) ? opts[name]===true : opts[name]!==false;
    choices.clear();
    projects = state.repos || [];
    const saved = new Set(projects.map(r=>r.path));
    for (const row of opts.watches || []) if (saved.has(row.repo)) choices.set(key(row),row);
    update();
  }
  function read() {
    const options = Object.fromEntries(switches.map(name=>[name,control(name).checked]));
    if ($('set-notif').checked && options.commits && !choices.size) {
      control('count').classList.add('invalid');
      edit.focus();
      return null;
    }
    return {...options,watches:[...choices.values()]};
  }
  $('set-notif').onchange = control('commits').onchange = update;
  return {open,read,update};
};
