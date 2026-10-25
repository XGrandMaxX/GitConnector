'use strict';
const drive=String.raw`(async()=>{
 const saved={invoke,confirm:confirmDialog,refresh:refreshActive,toast:toastCompleted};
 const out={},calls=[],ask=[];let accept=false;
 try{
  refreshActive=async()=>{};toastCompleted=()=>{};
  confirmDialog=async(message,options)=>{ask.push({message,danger:options.danger});return accept;};
  invoke=async(channel,payload)=>{calls.push({channel,payload});return payload.force?{ok:true}:{ok:false,conflict:true};};
  await undoDiscard('D:/Projects/DemoGame','demo-token');
  out.cancel=calls.length===1&&!calls[0].payload.force;
  out.danger=ask.length===1&&ask[0].danger===true&&ask[0].message===t('discard.undoConflictConfirm');
  calls.length=0;ask.length=0;accept=true;
  await undoDiscard('D:/Projects/DemoGame','demo-token');
  out.confirmed=calls.length===2&&!calls[0].payload.force&&calls[1].payload.force===true;
  out.bound=calls.every(row=>row.channel==='git:undoDiscard'&&row.payload.repo==='D:/Projects/DemoGame'&&row.payload.undoToken==='demo-token');
  calls.length=0;ask.length=0;
  invoke=async(channel,payload)=>{calls.push({channel,payload});return {ok:false,conflict:true,unreadable:true,error:'Demo unreadable state'};};
  await undoDiscard('D:/Projects/DemoGame','demo-token');
  out.unreadable=calls.length===1&&ask.length===0&&!calls[0].payload.force;
 }finally{invoke=saved.invoke;confirmDialog=saved.confirm;refreshActive=saved.refresh;toastCompleted=saved.toast;}
 return out;
})()`;
function verify(check,result){for(const [key,label]of Object.entries({
 cancel:'Cancel never forces an Undo over newer working bytes',danger:'overwriting newer working bytes requires a danger confirmation',
 confirmed:'force is sent only after explicit confirmation',bound:'confirmed recovery stays bound to the captured repository/token',
 unreadable:'an unverifiable read cannot be turned into a force retry',
}))check('Discard safety UX: '+label,result[key]===true);}
module.exports={drive,verify};
