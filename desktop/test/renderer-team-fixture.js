'use strict';
const drive = String.raw`(async () => {
  const result = {}, savedPanel = claimPanels.get('locks-mine'), query = $('locks-mine-search').value;
  const restoreRepo = state.repo;
  try {
    const rows = Array.from({length: 10000}, (_, i) => ({path: 'Assets/Folder' + i + '/Demo' + i + '.asset', owner: i === 9999 ? 'UniqueOwner' : 'DemoOwner'}));
    $('locks-mine-search').value = ''; fillLockCol('locks-mine', rows, 'empty');
    result.boundedCards = $('locks-mine').children.length === 90 && !$('locks-mine-more').classList.contains('hidden');
    $('locks-mine-more').onclick(); result.more = $('locks-mine').children.length === 180;
    $('locks-mine-search').value = 'uniqueowner'; $('locks-mine-search').oninput();
    result.searchesOwner = $('locks-mine').children.length === 1 && $('locks-mine').textContent.includes('Demo9999.asset');
    $('locks-mine-search').value = 'folder123/'; $('locks-mine-search').oninput();
    result.searchesPath = $('locks-mine').children.length === 1 && $('locks-mine').textContent.includes('Demo123.asset');
    $('locks-mine-search').value = 'not-a-fixture-path'; $('locks-mine-search').oninput();
    result.emptyFiltered = $('locks-mine').textContent.includes(t('team.noResults')) && $('locks-mine-more').classList.contains('hidden');
    fillLockCol('locks-mine', rows, 'empty'); result.querySurvivesPoll = $('locks-mine-search').value === 'not-a-fixture-path';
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
    $('locks-mine-search').value = query;
    if (savedPanel) fillLockCol('locks-mine', savedPanel.items, savedPanel.emptyText); else { claimPanels.delete('locks-mine'); $('locks-mine').replaceChildren(); }
    teamMembers.bind(() => ({repo:state.repo,offline:appCfg.offlineMode === true}));
  }
  return result;
})()`;
function verify(check, result) { for (const [label, pass] of Object.entries(result)) check('coordination UX: ' + label, pass === true); }
module.exports = { drive, verify };
