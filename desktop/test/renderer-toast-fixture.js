'use strict';

// Real Chromium layout and hit testing; the smoke preload stubs every Git call.
const drive = String.raw`(async () => {
  const root = document.documentElement;
  const saved = { theme: root.getAttribute('data-theme'), scale: root.style.getPropertyValue('--fs') };
  const elements = [...document.querySelectorAll('.view'), $('sidebar'), $('split-sidebar'), $('setup-gate')].filter(Boolean);
  const hidden = elements.map(el => el.classList.contains('hidden'));
  const sidebarStyle = $('sidebar').getAttribute('style');
  const pane = document.querySelector('.pane-left');
  const paneStyle = pane.getAttribute('style');
  const clear = () => [...$('toast-stack').children].forEach(dismissToast);
  const tick = () => new Promise(resolve => setTimeout(resolve, 60));
  const rect = el => el.getBoundingClientRect();
  const fits = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
  const out = [];
  try {
    for (const el of elements) el.classList.toggle('hidden', el.id === 'setup-gate' || (el.classList.contains('view') && el.id !== 'view-changes'));
    // Exercise the narrowest sidebar and file pane as well as large text.
    $('sidebar').style.cssText = 'width:150px;flex:0 0 150px';
    pane.style.cssText = 'width:300px;flex:0 0 300px';
    for (const theme of ['dark', 'light']) for (const scale of [0.9, 1.3]) {
      clear();
      root.setAttribute('data-theme', theme);
      root.style.setProperty('--fs', String(scale));
      const short = toast('Перемещено в Stage: 1', 'ok');
      await tick();
      const sr = rect(short), footer = rect($('statusbar'));
      const commit = $('btn-commit'), cr = rect(commit);
      const hit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      const result = { theme, scale, width: innerWidth,
        compact: sr.width < 290 && sr.height < 60,
        leftBottom: sr.left >= 8 && sr.left <= 16 && sr.bottom <= footer.top - 6 && footer.top - sr.bottom < 24,
        commitReachable: cr.width > 0 && (hit === commit || commit.contains(hit)),
      };
      clear();
      let actions = 0;
      const text = 'Индекс Git занят другим процессом. Закройте Git-операции и повторите.\n' + 'D:/Project/Assets/VeryLongPath/'.repeat(80);
      const error = toast(text, 'err', { label: 'Повторить', run: () => { actions++; return KEEP_TOAST_OPEN; },
        actions: [{ label: 'Удалить зависший index.lock и повторить…', danger: true, run: () => KEEP_TOAST_OPEN }] });
      await tick();
      const er = rect(error), message = error.querySelector('.toast-message'), close = error.querySelector('.toast-close');
      const buttons = [...error.querySelectorAll('.toast-action')];
      const controls = error.querySelector('.toast-controls');
      const stack = $('toast-stack');
      result.errorBounded = er.width <= 321 && er.height < 310 && er.left >= 0 && er.bottom <= footer.top - 6;
      result.fullText = message.textContent === text && message.scrollHeight > message.clientHeight;
      result.controlsFit = buttons.every(button => fits(rect(button), er)) && rect(controls).top >= rect(message).bottom - 1 && fits(rect(close), er);
      result.noHorizontalOverflow = stack.scrollWidth <= stack.clientWidth + 1 && error.scrollWidth <= error.clientWidth + 1;
      const ch = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      result.errorLeavesCommit = ch === commit || commit.contains(ch);
      message.scrollTop = message.scrollHeight;
      result.messageScrolls = message.scrollTop > 0 && fits(rect(close), er);
      buttons[0].click(); await tick();
      result.actionWorks = actions === 1 && error.isConnected && !buttons[0].disabled;
      close.click();
      result.dismissWorks = !error.isConnected;
      for (let i = 0; i < 10; i++) toast('Уведомление ' + i, 'warn');
      await tick();
      result.stackBounded = rect(stack).height <= 361 && rect(stack).bottom <= footer.top - 6;
      clear();
      const operation={id:987654, name:'commit', channel:'git:commit', repo:'D:/Projects/DemoGame', started:performance.now()-21000};
      activeOperations.set(operation.id,operation);
      try {
        handleOperationState({operationId:operation.id,state:'progress',phase:'compress',percent:41});
        result.realPhase=operation.networkProgress.percent===41 && $('sb-operation').textContent.includes('41%');
        handleOperationState({operationId:operation.id,state:'disk-busy',drive:'D:',busyPercent:97});
        await tick();
        const warning=operation.diskToast, wr=rect(warning);
        result.diskWarningCompact=wr.width<=321 && wr.bottom<=footer.top-6 &&
          warning.querySelector('.toast-action').textContent.includes('commit') && !!warning._dismissTimer;
        const commitHit=document.elementFromPoint(cr.left+cr.width/2,cr.top+cr.height/2);
        result.diskWarningLeavesCommit=commitHit===commit || commit.contains(commitHit);
        result.diskWarningHonest=warning.querySelector('.toast-message').textContent===t('operation.diskBusy',{drive:'D:',command:'commit'});
        result.diskWarningOrange=warning.classList.contains('warn')&&!warning.classList.contains('err');
        handleOperationState({operationId:987655,state:'progress',phase:'send',percent:99});
        result.lateEventsIgnored=operation.networkProgress.percent===41;
        const amendInfo=document.querySelector('[data-tip-danger="tip.amendDanger"]');
        amendInfo.setAttribute('data-tip',t('tip.amend'));showTipFor(amendInfo);
        const danger=tipEl.querySelector('.tip-danger');
        result.amendRedLine=!!danger && danger.textContent===t('tip.amendDanger') &&
          getComputedStyle(danger).display==='block' && getComputedStyle(danger).color!==getComputedStyle(tipEl).color;
      } finally {hideTip();dismissToast(operation.diskToast);activeOperations.delete(operation.id);}
      out.push(result);
    }
    return out;
  } finally {
    clear();
    if (saved.theme === null) root.removeAttribute('data-theme'); else root.setAttribute('data-theme', saved.theme);
    if (saved.scale) root.style.setProperty('--fs', saved.scale); else root.style.removeProperty('--fs');
    elements.forEach((el, i) => el.classList.toggle('hidden', hidden[i]));
    if (sidebarStyle === null) $('sidebar').removeAttribute('style'); else $('sidebar').setAttribute('style', sidebarStyle);
    if (paneStyle === null) pane.removeAttribute('style'); else pane.setAttribute('style', paneStyle);
  }
})()`;

async function run(check, window, executeRenderer) {
  const original = window.getSize();
  try {
    if (await executeRenderer(`typeof window.gitAuthPrompt === 'object'`)) {
      const auth = await executeRenderer(`(async()=>{
        const original=$('auth-modal'), clone=original.cloneNode(true);original.after(clone);
        const find=id=>id==='auth-modal'?clone:clone.querySelector('#'+id);
        const theme=document.documentElement.getAttribute('data-theme'),scale=appCfg.textScale,language=window.i18n.getLanguage();
        let ctx={repo:'demo',name:'Demo project',offline:false},release,verified=0,attempts=0;
        const doc={getElementById:find,get activeElement(){return document.activeElement;},
          addEventListener:(...args)=>document.addEventListener(...args),removeEventListener:(...args)=>document.removeEventListener(...args)};
        const ui=window.gitAuthPrompt.create({document:doc,context:()=>ctx,t,verified:()=>verified++,request:async channel=>{
          if(channel==='git:authenticationTarget')return {supported:true};
          if(channel==='git:authenticate'){attempts++;return new Promise(resolve=>release=resolve);}
          return {ok:true};
        }});
        const result={themesFit:true,redWarning:true};
        try {
          applyLanguage('ru');
          for(const current of ['dark','light','rose'])for(const size of [100,200]){
            applyTheme(current);applyTextScale(size,{instant:true});await ui.open('demo');
            const r=find('auth-modal').querySelector('.modal').getBoundingClientRect(),button=find('auth-go').getBoundingClientRect();
            result.themesFit=result.themesFit&&r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1&&button.bottom<=r.bottom+1;
            result.redWarning=result.redWarning&&getComputedStyle(find('auth-required')).color!==getComputedStyle(find('auth-description')).color;
            ui.close();
          }
          applyTextScale(100,{instant:true});await ui.open('demo');
          result.noPasswordCapture=!clone.querySelector('input,iframe,webview')&&find('auth-required').textContent.includes('подтвердите вход');
          result.safeFocus=document.activeElement===find('auth-cancel');
          find('auth-go').click();await new Promise(resolve=>setTimeout(resolve,0));find('auth-go').click();
          result.singleAttempt=attempts===1&&find('auth-go').disabled&&find('auth-status').textContent.includes('браузере');
          ui.close();release({ok:true,synchronized:true});await new Promise(resolve=>setTimeout(resolve,0));
          result.cancelSafe=verified===0&&clone.classList.contains('hidden');
          await ui.open('demo');ctx.offline=true;ui.reconcile();result.offlineSafe=clone.classList.contains('hidden');
          return result;
        }finally{ui.dispose();clone.remove();applyTheme(theme);applyTextScale(scale,{instant:true});applyLanguage(language);}
      })()`);
      for (const key of ['themesFit','redWarning','noPasswordCapture','safeFocus','singleAttempt','cancelSafe','offlineSafe']) check('GitLab sign-in dialog: '+key,auth[key],JSON.stringify(auth));
    }
    const localRead = await executeRenderer(`(async()=>{
      const stack=$('toast-stack'), clear=()=>[...stack.children].forEach(dismissToast);
      const language=window.i18n.getLanguage();clear();applyLanguage('ru');
      try {
        await window.probe.setModelReadFailure({ok:false,error:'raw ls-tree diagnostic',errorCode:'COORDINATION_LOCAL_TIMEOUT',transient:true,timedOut:true,command:'ls-tree',timeoutMs:10000});
        let rejected=false;
        try { await invoke('git:status',{repo:state.repo}); } catch(error) { rejected=error.code==='COORDINATION_LOCAL_TIMEOUT'&&error.transient; }
        await window.probe.setModelReadFailure({ok:false,error:'raw ls-tree diagnostic',errorCode:'COORDINATION_LOCAL_TIMEOUT',transient:true,timedOut:true,command:'ls-tree',timeoutMs:10000},'lock:release');
        let actionRejected=false;
        try { await invoke('lock:release',{repo:state.repo,files:['shared.prefab']}); } catch(error) { actionRejected=error.code==='COORDINATION_LOCAL_TIMEOUT'&&error.transient; }
        await window.probe.emit('coord:pushRefused',{localReadTimeout:true});
        const cards=[...stack.children],text=cards.map(card=>card.textContent).join(' ');
        return {rejected,actionRejected,oneWarning:cards.length===1&&cards[0].classList.contains('warn')&&cards[0].dataset.toastCritical!=='1',
          honest:text.includes('Локальное чтение')&&!/raw ls-tree|Git-сервер|соединение|[a-f0-9]{40}/.test(text)};
      } finally { await window.probe.setModelReadFailure(null);clear();applyLanguage(language); }
    })()`);
    for (const key of ['rejected','actionRejected','oneWarning','honest']) check('local coordination timeout notification: '+key,localRead[key],JSON.stringify(localRead));
    const coordination = await executeRenderer(`(async()=>{
      const stack=$('toast-stack'),clear=()=>[...stack.children].forEach(dismissToast);
      const language=window.i18n.getLanguage(),previousRepo=state.repo;
      const repo='D:/Projects/DemoGame',peer='D:/Projects/DemoPeer';
      const originalNotice=repositoryAuthentication.notice;let releaseOld;
      clear();applyLanguage('ru');state.repo=repo;
      try {
        const unrelated=toast('Unrelated fixture warning','warn'),before=new Set(eventLog);
        const detail='00:00:00 http.c:1033 == Info: Authorization: Bearer fixture-secret\\nfatal: Could not resolve host: example.invalid';
        await window.probe.emit('coord:pushRefused',{repo,syncPublishFailed:true,detail});
        const notices=[...stack.children].filter(box=>box._coordinationRepo===repo);
        const journal=eventLog.find(row=>row.message.includes('Could not resolve host'));
        const singleDiagnostic=eventLog.filter(row=>!before.has(row)).length===1&&!!journal&&!journal.message.includes('fixture-secret')&&!journal.message.includes('http.c');
        await window.probe.emit('coord:pushRefused',{repo:peer,syncPublishFailed:true});
        await window.probe.emit('coord:pushRefused',{repo,recovered:true});
        const recoveryScoped=!notices[0].isConnected&&unrelated.isConnected&&[...stack.children].some(box=>box._coordinationRepo===peer);
        const recoveredGreen=[...stack.children].some(box=>box.classList.contains('ok')&&box.textContent.includes('снова доходят'));
        await window.probe.setModelReadFailure({ok:true,data:{ok:true,synchronized:false,registryVerified:true,syncIssue:'publish-failed',pushed:{ok:false,detail:'fatal: synthetic publication failure'}}},'lock:sync');
        await invoke('lock:sync',{repo});
        const operation=eventLog.find(row=>row.message.includes('synthetic publication failure'));
        clear();
        repositoryAuthentication.notice=()=>new Promise(resolve=>{releaseOld=resolve;});
        const pending=window.probe.emit('coord:pushRefused',{repo,authRequired:true});
        while(!releaseOld)await new Promise(resolve=>setTimeout(resolve,0));
        await window.probe.emit('coord:pushRefused',{repo,recovered:true});
        releaseOld(false);await pending;
        const obsoleteAuthSuppressed=![...stack.children].some(box=>box._coordinationRepo===repo);
        return {singleDiagnostic,recoveryScoped,recoveredGreen,obsoleteAuthSuppressed,incompleteNotDone:!!operation&&operation.level==='warn'&&operation.message.includes('ошибка')&&!operation.message.includes('завершено')};
      } finally {releaseOld?.(false);repositoryAuthentication.notice=originalNotice;await window.probe.setModelReadFailure(null,'lock:sync');state.repo=previousRepo;clear();applyLanguage(language);}
    })()`);
    for (const key of ['singleDiagnostic','recoveryScoped','recoveredGreen','incompleteNotDone','obsoleteAuthSuppressed']) check('coordination publication feedback: '+key,coordination[key],JSON.stringify(coordination));
    for (const [width, height] of [[1280, 800], [720, 700]]) {
      window.setSize(width, height);
      await new Promise(resolve => setTimeout(resolve, 100));
      const results = await executeRenderer(drive);
      for (const key of ['compact', 'leftBottom', 'commitReachable', 'errorBounded', 'fullText',
        'controlsFit', 'noHorizontalOverflow', 'errorLeavesCommit', 'messageScrolls', 'actionWorks', 'dismissWorks', 'stackBounded',
        'realPhase','diskWarningCompact','diskWarningLeavesCommit','diskWarningHonest','lateEventsIgnored','amendRedLine']) {
        check('compact notifications ' + width + ': ' + key, results.every(result => result[key]),
          JSON.stringify(results.filter(result => !result[key])));
      }
    }
  } finally { window.setSize(...original); }
}

module.exports = { drive, run };
