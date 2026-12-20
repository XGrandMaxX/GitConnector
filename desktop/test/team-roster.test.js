'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert/strict');
class Element {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.value = ''; this._text = ''; this.classes = new Set();
    this.classList = { add: x => this.classes.add(x), remove: x => this.classes.delete(x), toggle: (x, on) => on ? this.classes.add(x) : this.classes.delete(x) }; }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
  appendChild(child) { this.children.push(child); return child; }
  append(...children) { children.forEach(child => this.appendChild(child)); }
  addEventListener() {}
  querySelectorAll() { return []; }
}
const elements = new Map();
const $ = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/team-members.js'), 'utf8');
const window = { ProfileStyle: require('../src/renderer/profile-style'), createAccountDialog: () => ({ reconcile() {}, bind() {} }) };
let clock = Date.now(); class Clock extends Date { static now() { return clock; } }
vm.runInNewContext(source, { window, document: { getElementById: $, createElement: tag => new Element(tag) }, Set, Date: Clock, Promise });
let scope = { repo: 'A', offline: false }, error = null, calls = 0;
const state = { connected: true, canManage: true, ownerId: 11, user: { id: 11, username: 'demo-owner' },
  members: [{ id: 22, username: 'demo-peer' }], projectMembers: [{ id: 11, username: 'demo-owner' }, { id: 22, username: 'demo-peer' }],
  rosterCheckedAt: new Date().toISOString(), links: { 'peer#22222222': { id: 22, username: 'demo-peer' } } };
const team = window.createTeamMembers({ invoke: async () => { calls++; if (error) throw error; return structuredClone(state); },
  t: key => key, confirm: async () => false, toast() {}, changed() {} });
team.bind(() => scope);
let checks = 0;
const check = value => { assert(value); checks++; };
(async () => {
  await team.refresh('A', false, true);
  const rows = new Element('ul'); team.renderUnconfirmed(rows, new Set([11]));
  check(rows.children.length === 1 && rows.textContent.includes('@demo-peer'));
  check(rows.textContent.includes('team.coordinationUnknown') && rows.textContent.includes('team.memberOnly'));
  check(!rows.textContent.includes('offline') && !rows.textContent.includes('coord.noLocks'));
  check(rows.children[0].children.every(child => child.tagName !== 'button'));
  state.rosterUnavailable = true; await team.refresh('A', false, true);
  check($('team-status').textContent.includes('team.rosterUnavailable'));
  state.rosterUnavailable = false;
  const deduped = new Element('ul'); team.renderUnconfirmed(deduped, new Set([team.accountId('', true), team.accountId('peer#22222222', false)]));
  check(deduped.children.length === 0);
  state.links = {}; state.identities = {}; await team.refresh('A',false,true);
  const refreshBefore = calls;
  for (let i=0;i<10;i++) team.observeOwners([{owner:'CustomNickname#22222222'}]);
  await new Promise(resolve => setImmediate(resolve));
  check(calls === refreshBefore + 1);
  state.identities = {'22222222':{id:22,username:'demo-peer'}}; clock += 6000;
  team.observeOwners([{owner:'CustomNickname#22222222'}]); await new Promise(resolve => setImmediate(resolve));
  check(team.accountId('CustomNickname#22222222',false) === 22);
  state.links = {}; state.identities = {'22222222':{id:22,username:'demo-peer'}};
  await team.refresh('A',false,true);
  check(team.accountId('ChangedNickname#22222222',false) === 22);
  const automatic = new Element('ul'); team.renderUnconfirmed(automatic,new Set([11,team.accountId('ChangedNickname#22222222',false)]));
  check(automatic.children.length === 0);
  check(team.accountId('demo-peer#33333333',false) === null);
  error = new Error('GITLAB_NETWORK'); await team.refresh('A', false, true);
  check(team.account().stale === true && team.account().canManage === false);
  const stale = new Element('ul'); team.renderUnconfirmed(stale, new Set([11]));
  check(stale.textContent.includes('team.rosterCached') && stale.children.length === 1);
  scope = { repo: 'B', offline: false };
  check(team.accountId('ChangedNickname#22222222',false) === null);
  await team.refresh('B', false, true);
  const other = new Element('ul'); team.renderUnconfirmed(other, new Set());
  check(other.children.length === 0);
  error = null; await team.refresh('B', false, true);
  scope.offline = true; const before = calls; await team.refresh('B', true, true);
  check(team.account() === null && calls === before);
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const recipients = vm.runInNewContext(app.slice(app.indexOf('function handoffRecipients('), app.indexOf('function renderHandoffRecipients(')) + '\nhandoffRecipients');
  const rowsForHandoff = recipients([
    {owner:'self',self:true}, {owner:'other-self'}, {owner:'recent',lastSeen:20},
    {owner:'queued',aliases:['old-key'],lastSeen:10}, {owner:'unlinked',lastSeen:5},
  ], [{owner:'old-key'}], owner => ({self:11,'other-self':11,recent:22,queued:22})[owner]);
  check(rowsForHandoff.map(row=>row.owner).join(',') === 'queued,unlinked');
  check(rowsForHandoff[0].waitingOwner === 'old-key');
  console.log('TEAM ROSTER: ' + checks + ' checks passed');
})().catch(error => { console.error(error.code || error.name); process.exitCode = 1; });
