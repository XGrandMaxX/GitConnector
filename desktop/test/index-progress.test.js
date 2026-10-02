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
const elements = new Map();
for (const side of ['staged', 'unstaged']) for (const prefix of ['grp-', 'index-progress-', 'index-progress-fill-', 'index-progress-label-']) elements.set(prefix + side, node());
let clock = 0, next = 1, peak = 0;
const pending = new Map(), cancelled = new Map();
const ui = create({element: id => elements.get(id), now: () => clock,
  translate: (key, args) => key + (args ? JSON.stringify(args) : ''), duration: ms => ms + 'ms',
  schedule: (fn, delay) => {const id = next++; pending.set(id, {fn, delay}); peak = Math.max(peak, pending.size); return id;},
  cancel: id => {if (pending.has(id)) cancelled.set(id, pending.get(id)); pending.delete(id);},
});
const stage = {id: 1, channel: 'git:stage', repo: 'D:/repo', started: 0, total: 512};
const track = elements.get('index-progress-unstaged'), fill = elements.get('index-progress-fill-unstaged');
const label = elements.get('index-progress-label-unstaged');
check('Stage starts indeterminate; exact preparation counts produce real progress', () => {
  ui.sync(stage.repo, [stage]); assert(track.classList.contains('indeterminate'));
  assert.strictEqual(track.getAttribute('aria-valuenow'), null);
  stage.bulk = {phase: 'prepare', completed: 256, total: 512}; clock = 1500; ui.sync(stage.repo, [stage]);
  assert.strictEqual(track.getAttribute('aria-valuenow'), '50'); assert.strictEqual(fill.style.transform, 'scaleX(0.5)');
  assert(label.textContent.includes('256') && label.textContent.includes('1500ms'));
});
check('Pack and final indexing never invent percentages; invalid counters cannot yield NaN', () => {
  for (const bulk of [{phase: 'pack', completed: 512, total: 512}, {phase: 'index', completed: 512, total: 512},
    {phase: 'prepare', completed: 2, total: 1}, {phase: 'prepare', completed: 0, total: 0}, {phase: 'prepare', completed: NaN, total: 512}]) {
    stage.bulk = bulk; ui.sync(stage.repo, [stage]); assert(track.classList.contains('indeterminate'));
    assert.strictEqual(track.getAttribute('aria-valuenow'), null); assert.strictEqual(fill.style.transform, undefined);
  }
});
check('Only successful completion is green/100%; elapsed time freezes and duplicate finishes create no extra timer', () => {
  ui.finish(stage, true); assert(track.classList.contains('complete')); assert.strictEqual(track.getAttribute('aria-valuenow'), '100');
  const frozen = label.textContent; clock = 3000; ui.sync(stage.repo, []); assert.strictEqual(label.textContent, frozen);
  assert.strictEqual(pending.size, 1); ui.finish(stage, true); assert.strictEqual(pending.size, 1);
});
check('A cancelled old completion timer cannot hide a newer job', () => {
  const oldTimer = [...pending.values()][0]; stage.id = 2; stage.bulk = null; ui.sync(stage.repo, [stage]);
  // Use a fresh record: real queued operations never reuse their object.
  const newer = {...stage, id: 3}; ui.sync(stage.repo, [newer]);
  oldTimer.fn(); assert.strictEqual(track.getAttribute('aria-hidden'), 'false');
  ui.finish(newer, false); assert(track.classList.contains('failed')); assert.strictEqual(track.getAttribute('aria-valuenow'), null);
});
check('Repo switching and late completion cannot resurrect progress from the old tab', () => {
  ui.sync('D:/other', []); assert.strictEqual(track.getAttribute('aria-hidden'), 'true'); assert.strictEqual(pending.size, 0);
  ui.finish(stage, true); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('Unstage is animated while running and succeeds only when its command completes', () => {
  const op = {id: 5, channel: 'git:unstage', repo: 'D:/repo', started: clock, total: 15129};
  const bar = elements.get('index-progress-staged'); ui.sync(op.repo, [op]);
  assert(bar.classList.contains('indeterminate')); assert.strictEqual(bar.getAttribute('aria-valuenow'), null);
  ui.finish(op, true); assert.strictEqual(bar.getAttribute('aria-valuenow'), '100');
});
check('Repeated operations keep at most two cleanup timers; disposing clears all slots and rejects late work', () => {
  for (let i = 0; i < 1000; i++) {
    const a = {...stage, id: 10 + i * 2}, b = {...a, channel: 'git:unstage', id: a.id + 1};
    ui.sync(a.repo, [a, b]); ui.finish(a, true); ui.finish(b, true);
    assert(pending.size <= 2);
  }
  assert(peak <= 2); ui.dispose(); assert.strictEqual(pending.size, 0);
  assert.strictEqual(elements.get('grp-staged').getAttribute('aria-busy'), null);
  assert.strictEqual(elements.get('grp-unstaged').getAttribute('aria-busy'), null);
  ui.sync(stage.repo, [stage]); ui.finish(stage, true); assert.strictEqual(pending.size, 0);
});
check('Animation is CSS-only, honors reduced motion, and its slot has fixed height', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../src/renderer/styles.css'), 'utf8');
  const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index-progress.js'), 'utf8');
  assert(css.includes('.index-progress { height: 6px;') && css.includes('.index-progress-fill::after { animation: none !important; }'));
  assert(!/setInterval|requestAnimationFrame|addEventListener/.test(source));
});
console.log('INDEX PROGRESS: ' + passed + ' checks passed');
