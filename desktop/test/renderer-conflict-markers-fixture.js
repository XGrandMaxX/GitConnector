'use strict';
const drive=String.raw`(async()=>{
  const saved={overview:state.overview,selected:state.selected,full:diffFullMode,select:selectFile};
  const out={};
  const base=saved.overview||{};
  const status={staged:[],unstaged:[],untracked:[],conflicted:[],markerConflicts:[{path:'src/Demo<script>.cs',line:12,markers:2}]};
  try{
    state.overview={...base,status};state.selected=null;renderChanges();
    const box=$('marker-warning'),button=box.querySelector('button');
    out.cleanVisible=!box.classList.contains('hidden')&&box.textContent.includes('src/Demo<script>.cs:12');
    out.literal=!box.querySelector('script,img,iframe')&&button.textContent==='src/Demo<script>.cs:12';
    out.retained=fileStillListed('src/Demo<script>.cs');
    selectFile=async(file,staged)=>{out.opened=file==='src/Demo<script>.cs'&&staged===false&&diffFullMode;};
    button.click();await Promise.resolve();
    out.blocked=gitFailureNotice({errorCode:'CONFLICT_MARKERS_PRESENT'}).key==='markers.blocked';
    out.failedNotice=gitFailureNotice({errorCode:'CONFLICT_CHECK_FAILED'}).key==='markers.failed';
    out.hiddenFailure=gitFailureNotice({errorCode:'HIDDEN_METADATA_UNAVAILABLE'}).key==='hidden.metadataUnavailable';
    state.overview.status={...status,markerConflicts:[],markerScanFailed:true};renderChanges();
    out.failed=!box.classList.contains('hidden')&&box.textContent.includes(t('markers.failed'));
    state.overview.status={...status,markerConflicts:[],hiddenMarkerCount:1};renderChanges();
    out.hiddenProtected=!box.classList.contains('hidden')&&!box.querySelector('button');
    state.overview.status={...status,markerConflicts:[]};renderChanges();
    out.cleared=box.classList.contains('hidden')&&box.children.length===0;
  }finally{selectFile=saved.select;diffFullMode=saved.full;state.overview=saved.overview;state.selected=saved.selected;if(state.overview?.status)renderChanges();else paintMarkerWarning({});}
  return out;
})()`;
function verify(check,result){for(const [key,label]of Object.entries({
 cleanVisible:'committed conflict markers remain visible with zero local changes',
 literal:'marker warning renders filenames as text, never HTML',
 retained:'a committed marker file remains selectable during refresh',
 opened:'marker file opens its full working contents, not an empty diff',
 blocked:'commit/push marker rejection is translated',failedNotice:'incomplete verification has a distinct translated failure',
 hiddenFailure:'hidden-policy failure has a distinct translated refusal',
 failed:'failed scan cannot appear as a clean green state',hiddenProtected:'hidden marker paths remain hidden',
 cleared:'resolved marker warning disappears without a restart',
}))check('conflict marker UX: '+label,result[key]===true);}
module.exports={drive,verify};
