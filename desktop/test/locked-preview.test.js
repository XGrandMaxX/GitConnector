'use strict';
const assert = require('assert/strict');
const { create } = require('../src/renderer/locked-preview');

(async () => {
  const waiting = [], paints = [], cancelled = [], timers = new Map();
  let timerId = 0, visible = true;
  const viewer = create({
    load: payload => new Promise(resolve => waiting.push({ payload, resolve })),
    cancel: id => cancelled.push(id), paint: (value, meta) => paints.push({ value, meta }),
    visible: () => visible,
    schedule: fn => { timers.set(++timerId, fn); return timerId; },
    unschedule: id => timers.delete(id),
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  viewer.open({ repo: 'demo', owner: 'peer', file: 'src/Example.cs' });
  assert.equal(waiting.length, 1);
  waiting[0].resolve({ ok: true, revision: 'one', text: 'first' }); await settle();
  assert.equal(timers.size, 1);
  const [id, tick] = timers.entries().next().value; timers.delete(id); tick();
  assert.equal(waiting[1].payload.known, 'one');
  viewer.close();
  assert.equal(cancelled[0], waiting[1].payload.requestId);
  assert.equal(timers.size, 0);
  const count = paints.length;
  waiting[1].resolve({ ok: true, text: 'late content' }); await settle();
  assert.equal(paints.length, count, 'late replies cannot repopulate a closed view');
  assert.equal(paints.at(-1).meta.closed, true);

  viewer.open({ repo: 'demo', file: 'src/Large.cs' });
  waiting[2].resolve({ ok: false, reason: 'confirmation', warning: 'medium' }); await settle();
  assert.equal(timers.size, 0, 'no background content loading while confirmation is pending');
  viewer.allow('medium');
  assert.equal(waiting[3].payload.allowed, 'medium');
  waiting[3].resolve({ ok: true, revision: 'two', text: 'large' }); await settle();
  viewer.mode('full');
  assert.equal(waiting[4].payload.mode, 'full');
  assert.equal(waiting[4].payload.known, '');
  visible = false; viewer.visibility();
  assert.equal(timers.size, 0);
  waiting[4].resolve({ ok: true, text: 'hidden reply' }); await settle();
  visible = true; viewer.visibility();
  assert.equal(waiting.length, 6, 'one request resumes when visible again');
  viewer.open({ repo: 'another', file: 'Other.cs' });
  waiting[5].resolve({ ok: true, text: 'wrong repository' }); await settle();
  assert.notEqual(paints.at(-1).value?.text, 'wrong repository');
  viewer.close();
  assert.equal(timers.size, 0);
  console.log('LOCKED PREVIEW: lifecycle, confirmations, visibility, cancellation and stale replies passed');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
