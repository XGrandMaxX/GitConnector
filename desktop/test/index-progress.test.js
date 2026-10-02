'use strict';
const assert = require('assert');
const {create} = require('../src/renderer/index-progress');
const fs = require('fs'), path = require('path');
let passed = 0;
function check(name, fn) {fn(); passed++; console.log('  ✓ ' + name);}
function node() {
  const attributes = new Map();
  const el = {className: '', textContent: '', title: '', style: {removeProperty(key) {delete this[key];}},
    setAttribute(k, v) {attributes.set(k, String(v));}, removeAttribute(k) {attributes.delete(k);},
    getAttribute(k) {return attributes.get(k) ?? null;}};
  el.classList = {
    add(name) {el.className = [...new Set([...el.className.split(' ').filter(Boolean), name])].join(' ');},
    remove(name) {el.className = el.className.split(' ').filter(n => n !== name).join(' ');},
    contains(name) {return el.className.split(' ').includes(name);},
  };
  return el;
}
const elements = new Map([['progress',node()],['progress-fill',node()]]);
let clock = 0, next = 1, peak = 0;
const pending = new Map();
const ui = create({element: id => elements.get(id), now: () => clock,
  translate: (key, args) => key + (args ? JSON.stringify(args) : ''), duration: ms => ms + 'ms',
  schedule: (fn, delay) => {const id = next++; pending.set(id, {fn, delay}); peak = Math.max(peak, pending.size); return id;},
  cancel: id => {pending.delete(id);},
});
const stage = {id: 1, channel: 'git:stage', repo: 'D:/repo', started: 0, total: 512};
const track = elements.get('progress'), fill = elements.get('progress-fill');
check('the sole top rail starts quietly waiting; exact preparation counts produce real fill', () => {
  ui.sync(stage.repo, [stage]); assert(track.classList.contains('waiting'));
  assert.strictEqual(track.getAttribute('aria-valuenow'), null);
  assert.strictEqual(fill.style.transform, 'scaleX(0)');
  stage.bulk = {phase: 'prepare', completed: 256, total: 512}; clock = 1500; ui.sync(stage.repo, [stage]);
  assert.strictEqual(track.getAttribute('aria-valuenow'), '50'); assert.strictEqual(fill.style.transform, 'scaleX(0.5)');
  assert(track.title.includes('256') && track.title.includes('1500ms'));
});
check('unknown Git phases retain the last real fill and never invent percentages or reset it', () => {
  for (const bulk of [{phase: 'pack', completed: 512, total: 512}, {phase: 'index', completed: 512, total: 512},
    {phase: 'prepare', completed: 2, total: 1}, {phase: 'prepare', completed: 0, total: 0}, {phase: 'prepare', completed: NaN, total: 512}]) {
    stage.bulk = bulk; ui.sync(stage.repo, [stage]); assert(track.classList.contains('waiting'));
    assert.strictEqual(track.getAttribute('aria-valuenow'), null); assert.strictEqual(fill.style.transform, 'scaleX(0.5)');
  }
});
check('out-of-order preparation updates cannot make the slider move backwards', () => {
  stage.bulk = {phase:'prepare',completed:32,total:512}; ui.sync(stage.repo,[stage]);
  assert.strictEqual(fill.style.transform,'scaleX(0.5)'); assert.strictEqual(track.getAttribute('aria-valuenow'),'50');
});
check('Only successful completion is green/100%; elapsed time freezes and duplicate finishes create no extra timer', () => {
  ui.finish(stage, true); assert(track.classList.contains('complete')); assert.strictEqual(track.getAttribute('aria-valuenow'), '100');
  const frozen = track.title; clock = 3000; ui.sync(stage.repo, []); assert.strictEqual(track.title, frozen);
  assert.strictEqual(pending.size, 1); ui.finish(stage, true); assert.strictEqual(pending.size, 1);
});
check('A cancelled old completion timer cannot hide a newer job', () => {
  const oldTimer = [...pending.values()][0];
  const newer = {...stage, id: 3, bulk:null}; ui.sync(stage.repo, [newer]);
  oldTimer.fn(); assert.strictEqual(track.getAttribute('aria-hidden'), 'false');
  ui.finish(newer, false); assert(track.classList.contains('failed')); assert.strictEqual(track.getAttribute('aria-valuenow'), null);
});
check('Repo switching and late completion cannot resurrect progress from the old tab', () => {
  ui.sync('D:/other', []); assert.strictEqual(track.getAttribute('aria-hidden'), 'true'); assert.strictEqual(pending.size, 0);
  ui.finish(stage, true); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('Unstage shares the same rail and succeeds only when its command completes', () => {
  const op = {id: 5, channel: 'git:unstage', repo: 'D:/repo', started: clock, total: 15129};
  ui.sync(op.repo, [op]);
  assert(track.classList.contains('waiting')); assert.strictEqual(track.getAttribute('aria-valuenow'), null);
  ui.finish(op, true); assert.strictEqual(track.getAttribute('aria-valuenow'), '100');
});
check('Fetch and anonymous busy work use the same rail without a second animation or percentage', () => {
  const op = {id:6,name:'fetch',channel:'git:fetch',repo:stage.repo,started:clock};
  ui.sync(op.repo,[op]); assert(track.classList.contains('waiting'));
  assert(track.title.startsWith('fetch')); assert.strictEqual(fill.style.transform,'scaleX(0)');
  ui.finish(op,true); ui.sync('D:/another',[],true); assert(track.classList.contains('waiting'));
  assert.strictEqual(track.getAttribute('aria-valuenow'),null); ui.sync('D:/another',[],false);
  assert.strictEqual(track.getAttribute('aria-hidden'),'true');
});
check('the rail and status select the same index job rather than an unrelated parallel fetch', () => {
  const op = {...stage,id:8,bulk:null}, fetch = {...op,id:9,channel:'git:fetch',name:'fetch'};
  assert.strictEqual(ui.sync(stage.repo,[op,fetch]),op); ui.finish(fetch,true);
  assert(track.classList.contains('waiting')); ui.finish(op,true);
});
check('Repeated operations keep one cleanup timer; disposing clears the rail and rejects late work', () => {
  for (let i = 0; i < 1000; i++) {
    const a = {...stage, id: 10 + i * 2}, b = {...a, channel: 'git:unstage', id: a.id + 1};
    ui.sync(a.repo, [a, b]); ui.finish(a, true); ui.sync(b.repo,[b]); ui.finish(b, true);
    assert(pending.size <= 1);
  }
  assert(peak <= 1); ui.dispose(); assert.strictEqual(pending.size, 0);
  assert.strictEqual(track.getAttribute('aria-busy'), null);
  ui.sync(stage.repo, [stage]); ui.finish(stage, true); assert.strictEqual(pending.size, 0);
});
check('the only rail is fixed-height, respects reduced motion, and has no racing/moving animations', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../src/renderer/styles.css'), 'utf8');
  const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index-progress.js'), 'utf8');
  assert(css.includes('.progress { height: 4px;') && css.includes('.progress .bar { transition: none; }'));
  assert(!/@keyframes (?:prog|index-progress-)/.test(css));
  assert(!/setInterval|requestAnimationFrame|addEventListener/.test(source));
});
console.log('INDEX PROGRESS: ' + passed + ' checks passed');
