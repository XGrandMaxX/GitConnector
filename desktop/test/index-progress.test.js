'use strict';
const assert = require('assert');
const {create} = require('../src/renderer/index-progress');
const fs = require('fs'), path = require('path');
let passed = 0;
function check(name, fn) {fn(); passed++; console.log('  ✓ ' + name);}
function node() {
  const attributes = new Map();
  const el = {className: '', title: '',
    setAttribute(k, v) {attributes.set(k, String(v));}, removeAttribute(k) {attributes.delete(k);},
    getAttribute(k) {return attributes.get(k) ?? null;}};
  el.classList = {contains(name) {return el.className.split(' ').includes(name);}};
  return el;
}
const track = node();
let clock = 0;
const ui = create({element: id => id === 'progress' ? track : null, now: () => clock,
  translate: (key, args) => key + (args ? JSON.stringify(args) : ''), duration: ms => ms + 'ms'});
const stage = {id: 1, channel: 'git:stage', repo: 'D:/repo', started: 0, total: 512};
check('the indicator is inactive when no operation is running', () => {
  ui.sync(stage.repo, []); assert.strictEqual(track.className, 'progress');
  assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('Stage starts the original activity indicator immediately, without any percentage', () => {
  assert.strictEqual(ui.sync(stage.repo, [stage]), stage);
  assert.strictEqual(track.className, 'progress active');
  assert.strictEqual(track.getAttribute('aria-busy'), 'true');
  assert.strictEqual(track.getAttribute('aria-valuenow'), null);
});
check('every phase keeps the same indicator; real counts and elapsed time remain textual', () => {
  clock = 1500;
  for (const phase of ['prepare', 'pack', 'index']) {
    stage.bulk = {phase, completed: 256, total: 512}; ui.sync(stage.repo, [stage]);
    assert.strictEqual(track.className, 'progress active');
    assert(track.title.includes('256') && track.title.includes('1500ms'));
    assert.strictEqual(track.getAttribute('aria-label'), track.title);
    assert.strictEqual(track.getAttribute('aria-valuenow'), null);
  }
});
check('invalid counters never create a percentage or misleading phase text', () => {
  for (const bulk of [{phase:'prepare',completed:2,total:1}, {phase:'prepare',completed:NaN,total:512},
    {phase:'unknown',completed:1,total:1}]) {
    stage.bulk = bulk; ui.sync(stage.repo, [stage]);
    assert(track.title.startsWith('indexProgress.stage'));
    assert.strictEqual(track.className, 'progress active');
  }
});
check('completion stops immediately instead of filling to 100% or delaying cleanup', () => {
  ui.finish(stage); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
  assert.strictEqual(track.className, 'progress'); assert.strictEqual(track.title, '');
  ui.finish(stage); assert.strictEqual(track.className, 'progress');
});
check('late completion cannot hide a newer job or another repository', () => {
  const newer = {...stage, id: 2, bulk: null}; ui.sync(newer.repo, [newer]);
  ui.finish(stage); assert(track.classList.contains('active'));
  ui.finish({...newer, repo:'D:/wrong'}); assert(track.classList.contains('active'));
  ui.sync('D:/other', []); ui.finish(newer);
  assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('Unstage, Fetch, Pull, Push and Commit all use the same immediate busy state', () => {
  for (const name of ['unstage','fetch','pull','push','commit']) {
    const op = {id:3,name,channel:'git:'+name,repo:stage.repo,started:clock,total:15129};
    ui.sync(op.repo, [op]); assert(track.classList.contains('active'));
    assert.strictEqual(track.getAttribute('aria-valuenow'), null);
    ui.finish(op); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
  }
});
check('anonymous busy work remains visible until its wrapper ends', () => {
  ui.sync(stage.repo, [], true); assert(track.classList.contains('active'));
  ui.sync(stage.repo, [stage], true); ui.finish(stage);
  assert(track.classList.contains('active')); assert(track.title.startsWith('indexProgress.waiting'));
  ui.sync(stage.repo, [], false); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('activity and status text prioritize the same index job over a parallel Fetch', () => {
  const op = {...stage,id:8,bulk:null}, fetch = {...op,id:9,channel:'git:fetch',name:'fetch'};
  assert.strictEqual(ui.sync(stage.repo,[op,fetch]),op); ui.finish(fetch);
  assert(track.classList.contains('active')); ui.finish(op);
  assert.strictEqual(ui.sync(stage.repo,[fetch]),fetch);
});
check('global operations are visible while jobs from another tab do not leak into the indicator', () => {
  const global = {id:10,name:'update',channel:'app:update',started:clock};
  assert.strictEqual(ui.sync(stage.repo,[{...stage,repo:'D:/other'},global]),global);
  ui.finish(global); assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
});
check('repeated jobs and disposal need no timers and reject late work', () => {
  for (let i = 0; i < 1000; i++) {
    const op = {...stage,id:20+i}; ui.sync(op.repo,[op]); ui.finish(op);
    assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
  }
  ui.dispose(); assert.strictEqual(track.getAttribute('aria-busy'), null);
  ui.sync(stage.repo,[stage],true); ui.finish(stage);
  assert.strictEqual(track.getAttribute('aria-hidden'), 'true');
  assert.strictEqual(create({element:()=>null,translate:()=>'',duration:()=>''}).sync(stage.repo,[stage]),stage);
});
check('the original thin indicator preserves layout, respects reduced motion, and never fills', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../src/renderer/styles.css'), 'utf8');
  const html = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
  const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index-progress.js'), 'utf8');
  assert(css.includes('.progress { height: 3px; flex: none;'));
  assert(css.includes('.progress.active .bar { opacity: 1; animation: prog 1.1s ease-in-out infinite; }'));
  assert(css.includes('.progress.active .bar { animation: none; transform: none;'));
  const railCss = css.slice(css.indexOf('.progress {'), css.indexOf('#body {'));
  assert(!railCss.includes('.progress.complete') && !railCss.includes('.progress.waiting') && !railCss.includes('scaleX('));
  assert(!html.includes('id="progress-fill"') && !html.includes('role="progressbar"'));
  assert(!/setTimeout|setInterval|requestAnimationFrame|addEventListener|aria-valuenow|\.style/.test(source));
});
console.log('INDEX ACTIVITY: ' + passed + ' checks passed');
