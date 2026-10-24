'use strict';
const drive = String.raw`(async () => {
  const out = {}, tick = () => new Promise(r => setTimeout(r,50));
  // IntersectionObserver runs after a compositor frame, not after a fixed 50 ms.
  // Loaded/hidden Windows builders can deliver that frame considerably later.
  const until = async predicate => { const end=performance.now()+2500; while(!predicate()&&performance.now()<end)await tick();return predicate(); };
  const style = {...ProfileStyle.defaults(),color:'#db1744',pulse:true,frame:'double'};
  const profile = {name:'DemoDisplay',user:{id:10,username:'demo-owner'},isOwner:true,installationId:'abcdef12',style};
  const peer = {name:'DemoPeer',user:{id:20,username:'demo-peer'},isOwner:false,role:'maintainer',installationId:'abcdef34',style:ProfileStyle.defaults()};
  const resolved = {authors:{'author@example.test':'10'},profiles:{'10':profile}};
  const account = {connected:true,isOwner:true,canManage:true,role:'owner',accessLevel:50,user:profile.user,profiles:[profile,peer],members:[],links:{},style};
  state.repo='D:/Projects/DemoGame'; appCfg={...appCfg,username:'DemoDisplay',offlineMode:false,profileStyle:style};
  probe.setProfileReply(account,resolved);
  await teamMembers.refresh(state.repo,false,true);
  await openSettings();showSettingsPage('profile');await profileEditor.open(style);
  probe.setProfileSaveDelay(250);
  try {
    const publishing=$('profile-publish').onclick();await tick();$('confirm-yes').click();await tick();
    out.publishingProgress=$('profile-publish').disabled&&$('set-save').disabled&&$('profile-save-status').textContent===t('profile.publishing')&&!$('profile-save-status').classList.contains('saved');
    $('profile-frame').value='dashed';$('profile-frame').dispatchEvent(new Event('input',{bubbles:true}));
    await publishing;
    out.publishKeepsNewerEdits=$('profile-frame').value==='dashed'&&$('profile-save-status').textContent.includes(t('profile.unsavedChanges'))&&!$('set-save').disabled;
  } finally {probe.setProfileSaveDelay(0);}
  await profileEditor.open(style);
  out.editorVisible=!$('settings-modal').classList.contains('hidden')&&$('profile-preview').textContent.includes('DemoDisplay');
  out.ownerControls=!$('profile-pulse').disabled&&$('profile-pulse').checked;
  out.ownerExplained=$('profile-owner-hint').textContent===t('profile.ownerUnlocked');
  out.oneAccountEntry=!$('set-git-signin')&&$('profile-verify').textContent===t('profile.reauthenticate');
  out.verifiedAccountVisible=!$('profile-account-badge').classList.contains('hidden')&&$('profile-status').classList.contains('verified')&&$('profile-status').textContent.includes('@demo-owner');
  applyLanguage('ru');out.verifiedActionLocalized=$('profile-verify').textContent===t('profile.reauthenticate')&&$('profile-account-badge').textContent===t('profile.verified');applyLanguage('en');
  const cancelledReset=$('profile-reset').onclick();await tick();
  out.resetAsks=!$('confirm-modal').classList.contains('hidden')&&$('profile-frame').value==='double';
  $('confirm-no').click();await cancelledReset;out.resetCancelPreserves=$('profile-frame').value==='double';
  const acceptedReset=$('profile-reset').onclick();await tick();$('confirm-yes').click();await acceptedReset;
  out.resetAfterConfirmation=$('profile-frame').value===ProfileStyle.defaults().frame;
  await profileEditor.open(style);
  out.previewFrame=!!document.querySelector('#profile-preview .frame-double');
  const originalInvoke=invoke, saveCalls=[];
  invoke=async(ch,payload)=>{
    saveCalls.push({ch,payload});
    if(ch==='app:setSettings')return {...appCfg,...payload};
    if(ch==='lock:profile'||ch==='lock:setConfig')throw new Error('COSMETIC_SAVE_ENTERED_COORDINATION');
    return originalInvoke(ch,payload);
  };
  try {
    $('profile-frame').value='glow';$('profile-frame').dispatchEvent(new Event('input',{bubbles:true}));
    await saveSettings();
    out.cosmeticSaveSkipsCoordination=!saveCalls.some(x=>x.ch==='lock:profile'||x.ch==='lock:setConfig')&&!Object.hasOwn(saveCalls.find(x=>x.ch==='app:setSettings').payload,'username');
    out.localSaveVisible=$('profile-save-status').classList.contains('saved')&&$('profile-save-status').textContent===t('profile.saved');
  } finally {invoke=originalInvoke;}
  await openSettings();showSettingsPage('profile');await profileEditor.open(style);
  const privacyCalls=[];
  invoke=async(ch,payload)=>{if(ch==='lock:setConfig'){privacyCalls.push(payload);return {ok:true};}return originalInvoke(ch,payload);};
  const ignoreBefore=$('ignore-text').value;
  try {
    $('ignore-text').value=ignoreBefore+'\nDemoIgnored/';
    await saveProjectPrivacy({quiet:true});await saveProjectPrivacy({quiet:true});
    out.privacyWritesOnlyChanges=privacyCalls.length===1&&privacyCalls[0].key==='lockIgnore';
  } finally {invoke=originalInvoke;$('ignore-text').value=ignoreBefore;}
  const preview=$('profile-preview');preview.scrollIntoView({block:'center'});
  out.visiblePulse=await until(()=>preview.querySelector('.profile-pulse').classList.contains('profile-in-view'));
  if(!out.visiblePulse)console.log('PROFILE_VISIBILITY_DIAGNOSTIC '+JSON.stringify({rect:preview.getBoundingClientRect().toJSON(),viewport:[innerWidth,innerHeight],hidden:document.hidden,panelHidden:document.querySelector('[data-settings-panel="profile"]').classList.contains('hidden')}));
  out.noUnsafeImage=![...preview.querySelectorAll('img')].some(x=>!x.src.startsWith('data:image/png;base64,'));
  out.themeLayout=true;
  for(const theme of ['dark','light','pink'])for(const scale of [100,200]) {
    applyTheme(theme);document.documentElement.style.setProperty('--fs',String(scale/100));
    profileEditor.preview();
    const panel=document.querySelector('[data-settings-panel="profile"]'),box=panel.getBoundingClientRect();
    out.themeLayout=out.themeLayout&&panel.scrollWidth<=panel.clientWidth+2&&box.width>0&&!!getComputedStyle(document.querySelector('#profile-preview .profile-preview-name')).color;
  }
  applyTheme('dark');document.documentElement.style.setProperty('--fs','1');
  closeSettings();
  $('empty').classList.add('hidden'); $('main').classList.remove('hidden');
  state.commits=Array.from({length:10000},(_,i)=>({sha:String(i).padStart(40,'a'),short:'sha'+i,parents:i<9999?[String(i+1).padStart(40,'a')]:[],author:'Original Git author',email:'author@example.test',ts:Date.now()-i*1000,subject:'Demo commit '+i,refs:i===0?['HEAD -> main']:[]}));
  state.graph=computeGraph(state.commits);state.view='history';
  for(const view of document.querySelectorAll('.view'))view.classList.add('hidden');
  $('view-history').classList.remove('hidden');renderCommitRows(true);
  await profileEditor.load(['author@example.test']);await tick();
  const rows=[...$('commit-rows').querySelectorAll('tr:not(.vspace)')];
  out.hiddenPreviewPaused=await until(()=>!preview.querySelector('.profile-pulse').classList.contains('profile-in-view'));
  out.historyVirtualized=rows.length>0&&rows.length<150;
  out.allVisibleAuthors=rows.length>0&&rows.every(x=>x.querySelector('.profile-author')?.textContent==='DemoDisplay'&&x.querySelector('.frame-double'));
  out.originalAuthorPreserved=rows.every(x=>x.querySelector('.profile-author')?.dataset.originalAuthor==='Original Git author');
  out.noPerRowTimers=!window.createProfileEditor.toString().includes('setInterval');
  $('history-top').scrollTop=100000;renderCommitRows(true);await tick();
  out.scrollKeepsStyle=[...$('commit-rows').querySelectorAll('tr:not(.vspace)')].every(x=>x.querySelector('.profile-author')?.textContent==='DemoDisplay');
  state.overview={coordination:{members:[],others:[],mine:[]}};
  const li=document.createElement('li');li.innerHTML='<span class="lp"><span class="lock-name">DemoDisplay</span></span>';
  teamMembers.decorate(li,'Demo#abcdef12','DemoDisplay',true,0);profileEditor.decorate(li,'Demo#abcdef12',true);
  out.ownerLabel=li.textContent.includes('('+t('profile.owner')+')')&&!!li.querySelector('.profile-owner-label')&&li.querySelector('.profile-owner-label').style.color==='';
  const peerRow=document.createElement('li');peerRow.innerHTML='<span class="lp"><span class="lock-name">DemoPeer</span></span>';
  profileEditor.decorate(peerRow,'DemoPeer#abcdef34',false);
  out.verifiedPeerRole=peerRow.querySelector('.profile-role-label')?.textContent===' ('+t('profile.role.maintainer')+')';
  out.noAdminHeading=t('coord.teamRoster')==='Participants';
  appCfg.offlineMode=true;profileEditor.modeChanged();await tick();
  out.offlineClearsCosmetics=$('commit-rows').querySelectorAll('.profile-avatar,.profile-custom-name,.profile-pulse').length===0;
  out.offlineClearsVerification=$('profile-account-badge').classList.contains('hidden')&&!$('profile-status').classList.contains('verified')&&$('profile-verify').textContent===t('profile.verify');
  await profileEditor.open(style);
  out.offlineOwnerControlsDisabled=$('profile-pulse').disabled&&!$('profile-pulse').checked&&$('profile-account-badge').classList.contains('hidden');
  const nonOwner={...account,isOwner:false,canManage:false,role:'developer',accessLevel:30,profiles:[]};
  appCfg.offlineMode=false;probe.setProfileReply(nonOwner,{authors:{},profiles:{}});
  await openSettings();showSettingsPage('profile');await profileEditor.open(style);
  out.regularCannotPulse=$('profile-pulse').disabled&&!$('profile-pulse').checked;
  out.nonOwnerExplained=$('profile-owner-hint').textContent===t('profile.notOwner');
  $('profile-color').value='#ffdddd';$('profile-color').dispatchEvent(new Event('input',{bubbles:true}));
  out.regularCannotRed=!ProfileStyle.red($('profile-color').value);
  probe.setProfileReply({connected:false,style:ProfileStyle.defaults(),profiles:[]},{authors:{},profiles:{}});
  await profileEditor.open(ProfileStyle.defaults());
  out.disconnectedIsNotGreen=$('profile-account-badge').classList.contains('hidden')&&!$('profile-status').classList.contains('verified')&&$('profile-verify').textContent===t('profile.verify');
  // One real Chromium dialog: no automatic token prompt; browser starts only on click.
  let authCalls=[],authDone=false,authConfigured=false;
  const authScope={repo:state.repo,offline:false};
  const auth=window.createAccountDialog({t,scope:()=>authScope,invoke:async(channel,payload)=>{
    authCalls.push(channel);
    if(channel==='account:describe')return {provider:'gitlab',project:'demo/team',configured:{gitlab:authConfigured,github:true}};
    if(channel==='account:begin')return {attempt:'fixture-attempt',flow:'browser',expiresIn:300};
    if(channel==='account:poll')return {connected:true};
    return {};
  }});
  auth.bind();const unavailable=auth.open();await tick();
  out.noRegistrationUi=!$('account-setup')&&!$('account-client')&&!$('account-register');
  out.unavailableIsSimple=$('account-start').disabled&&$('account-status').textContent===t('account.unavailable');
  await $('account-start').onclick();out.unavailableCannotBegin=!authCalls.includes('account:begin');
  $('account-cancel').click();await unavailable;authConfigured=true;
  const authResult=auth.open().then(value=>{authDone=value;});await tick();
  const buttonRect=$('account-cancel').getBoundingClientRect();
  out.authAboveSettings=$('account-modal').contains(document.elementFromPoint(buttonRect.left+buttonRect.width/2,buttonRect.top+buttonRect.height/2));
  if(!out.authAboveSettings)console.log('ACCOUNT_LAYER_DIAGNOSTIC '+JSON.stringify({button:buttonRect.toJSON(),viewport:[innerWidth,innerHeight],top:document.elementFromPoint(buttonRect.left+buttonRect.width/2,buttonRect.top+buttonRect.height/2)?.id}));
  $('account-provider').value='github';$('account-provider').onchange();
  out.wrongProviderBlocked=$('account-start').disabled&&$('account-status').textContent.includes('GitLab');
  $('account-provider').value='gitlab';$('account-provider').onchange();
  await $('account-start').onclick();
  out.browserNeedsNoCode=$('account-code-wrap').classList.contains('hidden')&&$('account-status').textContent===t('account.waitingBrowser')&&!authCalls.includes('account:configure')&&authCalls.includes('account:begin')&&!authDone;
  await authResult;out.browserSuccessAfterApi=authDone&&$('account-modal').classList.contains('hidden');
  const again=auth.open();await tick();authScope.offline=true;auth.reconcile();out.offlineCancelsAuth=await again===false&&$('account-modal').classList.contains('hidden');
  teamMembers.bind(()=>({repo:state.repo,offline:appCfg.offlineMode===true}));
  // Leave a neutral, self-contained profile view for optional screenshot QA.
  probe.setProfileReply(account,resolved);await profileEditor.open(style);
  $('profile-preview').scrollIntoView({block:'center'});await new Promise(r=>setTimeout(r,350));
  for(const animation of document.getAnimations())if(animation.effect.getTiming().iterations!==Infinity)animation.finish();
  return out;
})()`;
function verify(check,result) { for(const [name,value] of Object.entries(result)) check('profile UX: '+name,value===true); }
function verifyImage(check,nativeImage) {
  const {normalizeImage}=require('../src/main/profile-images');
  const original=nativeImage.createFromBitmap(Buffer.alloc(4*4*2,255),{width:4,height:2}).toPNG();
  const result=normalizeImage('data:image/png;base64,'+Buffer.concat([original,Buffer.from('discarded metadata')]).toString('base64'),nativeImage);
  const bytes=Buffer.from(result.split(',')[1],'base64'),size=nativeImage.createFromBuffer(bytes).getSize();
  check('profile image: real native decode, crop and bounded PNG output',size.width===192&&size.height===192&&bytes.length<=256000);
  check('profile image: appended data removed',!bytes.includes(Buffer.from('discarded metadata')));
}
module.exports={drive,verify,verifyImage};
