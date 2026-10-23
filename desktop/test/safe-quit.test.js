'use strict';
const assert = require('assert/strict');
const path = require('path');
const { createSafeQuit } = require(path.join(process.env.GC_TEST_SAFETY_MAIN_DIR || path.resolve(__dirname, '../src/main'), 'safe-quit'));
let checks = 0;
const check = (ok, label) => { assert(ok, label); checks++; };
let busy = 2, quit = 0, waits = 0, reservation = null, scheduled;
const manager = createSafeQuit({ isBusy: () => busy > 0,
  reserve: () => reservation ? null : (reservation = {}),
  release: token => { assert.equal(token, reservation); reservation = null; },
  retryQuit: () => { quit++; }, onWait: () => { waits++; },
  schedule: fn => { scheduled = fn; return 1; }, cancelTimer: () => { scheduled = null; },
});
const event = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });
const tick = () => { const next = scheduled; scheduled = null; next(); };
const first = event(); manager.beforeQuit(first);
check(first.defaultPrevented && !quit && waits === 1, 'quit waits instead of terminating an active writer');
manager.beforeQuit(event()); check(waits === 1, 'repeated quit does not leak timers/dialogs');
tick(); check(!quit && !reservation, 'busy write cannot reserve shutdown');
busy = 0; tick(); check(quit === 1 && reservation, 'all accepted writes drain before quit is retried');
const again = event(); manager.beforeQuit(again); check(!again.defaultPrevented, 'reserved retry proceeds to beforeunload');
manager.cancel(); check(!reservation && !scheduled, 'Stay in unsaved editor releases the reservation');
busy = 1; manager.beforeQuit(event()); manager.cancel(); busy = 0;
check(!scheduled && quit === 1, 'cancelled wait never schedules a late hard quit');
const prevented = event(); prevented.preventDefault(); manager.beforeQuit(prevented);
check(!reservation, 'updater or another quit guard retains its own control');
const idle = event(); manager.beforeQuit(idle); check(!idle.defaultPrevented && reservation, 'idle quit atomically reserves mutation admission');
manager.cancel();
console.log('ALL PASS: safe quit ' + checks + ' checks');
