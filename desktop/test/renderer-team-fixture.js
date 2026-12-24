'use strict';
const drive = String.raw`(async () => {
  const result = {}, original = {invoke, confirmDialog, toast, refreshActive}, savedOverview = state.overview;
  const restoreRepo = state.repo;
  try {
    const rows = Array.from({length: 10000}, (_, i) => ({path: 'Assets/Folder' + i + '/Demo' + i + '.asset', owner: i === 9999 ? 'UniqueOwner' : 'DemoOwner'}));
    const main = $('coord-main'), search = value => { $('coord-search').value = value; $('coord-search').oninput({target:$('coord-search')}); };
    const board = (coordination, status) => { state.overview = {...savedOverview, coordination: {initialized:true, owner:'Demo#1', ...coordination},
      status: {staged:[], unstaged:[], untracked:[], conflicted:[], ...status}}; paintCoordBoard(state.overview.coordination); };
    const views = ['board', 'tree'], current = () => main.classList.contains('cb-board') ? 'board' : 'tree', startView = current();
    search('');
    for (const view of views) {
      if (current() !== view) $('coord-view').click();
      search(''); board({others: rows});
      const drawn = () => main.querySelectorAll('.cb-row,.cb-dir').length, first = drawn();
      result['boundedRows-'+view] = first > 0 && first <= 121;
      if (main.querySelector('.cb-more')) { main.querySelector('.cb-more').click(); result['more-'+view] = drawn() > first && drawn() <= first + 200; }
      const quiet = coordBoard.painted(); board({others: rows}); result['samePollRebuildsNothing-'+view] = coordBoard.painted() === quiet;
      search('uniqueowner'); result['searchesOwner-'+view] = main.querySelectorAll('.cb-row').length === 1 && main.textContent.includes('Demo9999.asset');
      search('folder123/'); result['searchesPath-'+view] = main.querySelectorAll('.cb-row').length === 1 && main.textContent.includes('Demo123.asset');
      search('not-a-fixture-path'); board({others: rows});
      result['emptyFilteredSurvivesPoll-'+view] = main.textContent.includes(t('team.noResults')) && $('coord-search').value === 'not-a-fixture-path';
    }
    search(''); if (current() !== 'board') $('coord-view').click();
    // What has to be decided: the same lines do, different lines git joins by itself.
    const hostile = 'Assets/"><img data-injected>.cs', lite = (owner, s, e) => ({path: hostile, owner, mode: 'lite', regions: [{s, e}], phase: 'working'});
    const cards = () => $('coord-decide-list').querySelectorAll('.cb-card').length;
    const clash = to => board({others: [lite('Peer#2', 10, to)], mine: [lite('Demo#1', 20, 30)]}, {unstaged: [{path: hostile, code: 'M'}]});
    clash(15); result.differentLinesNeedNoDecision = cards() === 0 && $('coord-decide').classList.contains('hidden');
    clash(22); result.sameLinesAreADecision = cards() === 1 && $('coord-decide-list').textContent.includes('20-22');
    result.namesCannotInjectMarkup = !document.querySelector('#view-coord [data-injected]');
    [...$('coord-decide-list').querySelectorAll('button')].find(b => b.textContent === t('decide.goOn')).click();
    clash(22); const hiddenWhileSame = cards() === 0; clash(15); clash(22); result.putOffLastsUntilItChanges = hiddenWhileSame && cards() === 1;
    // A forced unlock goes for the asset together with its .meta, and never claims success it did not get.
    const sent = [], said = []; let answer = {ok: true};
    invoke = async (channel, payload) => { if (channel === 'lock:forceRelease') { sent.push(payload); return answer; } return null; };
    confirmDialog = async () => true; toast = message => { said.push(message); return null; }; refreshActive = async () => {};
    const scene = ['Assets/Level.unity', 'Assets/Level.unity.meta'].map(path => ({path, owner: 'Peer#2', mode: 'file', phase: 'working'}));
    board({others: scene}); result.metaIsOneRow = main.querySelectorAll('.cb-row').length === 1; main.querySelector('.cb-row').click();
    const press = async key => { [...$('coord-inspect').querySelectorAll('button')].find(b => b.textContent === t(key)).click(); await new Promise(r => setTimeout(r, 0)); };
    await press('inspect.take');
    result.takesAssetWithMeta = sent.length === 1 && sent[0].files.length === 2 && sent[0].takeOver === true && said.at(-1) === t('force.tookOver', {file: 'Level.unity'});
    for (const [errorCode, key] of [['COORDINATION_UNAVAILABLE', 'force.unavailable'], ['COORDINATION_PUBLISH_PENDING', 'force.pending'], ['COORDINATION_STILL_HELD', 'force.stillHeld']]) {
      answer = {ok: false, errorCode, still: [{ownerName: 'Peer'}]}; await press('inspect.free');
      result['honest-' + key] = said.at(-1) === t(key, {file: 'Level.unity', who: 'Peer'});
    }
    ({invoke, confirmDialog, toast, refreshActive} = original); board({});
    if (current() !== startView) $('coord-view').click();
    let owner = true, connected = true, confirmations = 0, identities = {}, links = {}; const calls = [];
    const scope = {repo: 'D:/Projects/DemoGame', offline: false};
    const manager = window.createTeamMembers({ t, changed() {}, toast() {}, confirm: async () => { confirmations++; return true; },
      invoke: async (channel, p) => {
        calls.push(channel);
        if (channel === 'account:state') return {connected, canManage:owner, user:{id:1,username:'verified-self'}, members:[{id:2,username:'real-peer'}], projectMembers:[{id:1,username:'verified-self'},{id:2,username:'real-peer'}], identities, links};
        if (channel === 'account:describe') return {provider:'gitlab',project:'demo/team',configured:{gitlab:true,github:true}};
        if (channel === 'team:gitlabConnect') return {connected:true};
        if (channel === 'team:gitlabPrepare') return {challenge:'first',project:{label:'demo/team'},user:{username:'real-peer'}};
        if (channel === 'team:gitlabConfirm') return {challenge:'second'};
        if (channel === 'team:gitlabRemove') return {removed:true};
        return {};
      },
    });
    manager.bind(() => scope); await manager.refresh(scope.repo, false, true);
    const peer = document.createElement('li'); peer.innerHTML = '<span class="lock-name">Custom nickname</span>';
    manager.decorate(peer, 'DemoPeer#22222222', 'Custom nickname', false, 0);
    result.ownerCross = !!peer.querySelector('.team-kick');
    result.untrustedNotInferred = !peer.querySelector('.gitlab-login');
    const self = document.createElement('li'); self.innerHTML = '<span class="lock-name">My nickname</span>';
    manager.decorate(self, 'DemoSelf#11111111', 'My nickname', true, 0);
    result.verifiedLogin = self.textContent.includes('(verified-self)') && !self.querySelector('.team-kick');
    identities = {'22222222':{id:2,username:'real-peer'}};
    await manager.refresh(scope.repo, false, true);
    const renamed = document.createElement('li'); renamed.innerHTML = '<span class="lock-name">Renamed display</span>';
    manager.decorate(renamed,'RenamedDisplay#22222222','Renamed display',false,0);
    result.automaticAccount = renamed.textContent.includes('(real-peer)') && manager.accountId('RenamedDisplay#22222222',false) === 2;
    const roster = document.createElement('ul'); manager.renderUnconfirmed(roster,new Set([1,manager.accountId('RenamedDisplay#22222222',false)]));
    result.noDuplicateAccountRow = roster.children.length === 0;
    result.noNicknameGuess = manager.accountId('RenamedDisplay#33333333',false) === null;
    identities = {}; links = {'OldDisplay#22222222':{id:2,username:'real-peer'}};
    await manager.refresh(scope.repo,false,true);
    result.manualLinkSurvivesRename = manager.accountId('RenamedDisplay#22222222',false) === 2;
    links = {}; await manager.refresh(scope.repo,false,true);
    peer.querySelector('.team-kick').onclick();
    result.noGuessedSelection = $('team-user').value === '' && $('team-user').options[1].textContent === '@real-peer';
    $('team-user').value = '2'; await $('team-remove').onclick();
    result.twoConfirmations = confirmations === 2 && calls.filter(c => c === 'team:gitlabConfirm').length === 1 && calls.filter(c => c === 'team:gitlabRemove').length === 1;
    owner = false; await manager.refresh(scope.repo, false, true);
    const regular = document.createElement('li'); regular.innerHTML = '<span class="lock-name">Peer</span>';
    manager.decorate(regular, 'DemoPeer#22222222', 'Peer', false, 0);
    result.nonOwnerNoCross = !regular.querySelector('.team-kick');
    connected = false; await manager.refresh(scope.repo, false, true);
    const authentication = $('team-connect').onclick(); await new Promise(r=>setTimeout(r,30));
    result.browserDialog = !$('account-modal').classList.contains('hidden') && $('account-provider').value === 'gitlab';
    $('account-cancel').click(); await authentication;
    result.noTokenPrompt = $('team-token').value === '' && $('team-modal').classList.contains('hidden');
    const before = calls.length; await manager.refresh(scope.repo, true, true);
    result.offlineNoApi = calls.length === before && $('team-modal').classList.contains('hidden');
  } finally {
    state.repo = restoreRepo;
    $('team-modal').classList.add('hidden'); $('team-token').value = '';
    ({invoke, confirmDialog, toast, refreshActive} = original); state.overview = savedOverview;
    $('coord-search').value = ''; $('coord-search').oninput?.({target:$('coord-search')}); paintCoordBoard({});
    teamMembers.bind(() => ({repo:state.repo,offline:appCfg.offlineMode === true}));
  }
  return result;
})()`;
function verify(check, result) { for (const [label, pass] of Object.entries(result)) check('coordination UX: ' + label, pass === true); }
module.exports = { drive, verify };
