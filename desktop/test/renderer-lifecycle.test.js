#!/usr/bin/env node
'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

let pass = 0;
let fail = 0;
function check(name, condition) {
  if (condition) { pass++; console.log('  \u2713 ' + name); }
  else { fail++; console.log('  \u2717 ' + name); }
}

console.log('\n[renderer lifecycle]');
const modulePath = path.join(__dirname, '..', 'src', 'main', 'renderer-lifecycle');
delete require.cache[require.resolve(modulePath)];
const lifecycle = require(modulePath);

const contents = new EventEmitter();
let pid = 41001;
let created = 1000;
const readMetrics = () => [{ pid, type: 'Tab', creationTime: created }];
contents.getOSProcessId = () => pid;
lifecycle.trackRenderer(contents, readMetrics);

const order = [];
const BrowserWindow = {
  getAllWindows: () => [{
    isDestroyed: () => false,
    destroy: () => order.push('destroy-window'),
  }],
};
const killed = lifecycle.forceRendererShutdown(BrowserWindow, (value) => {
  order.push(`kill-${value}`);
}, readMetrics);
check('hard shutdown destroys windows before terminating a lingering renderer',
  killed === 1 && order.join(',') === 'destroy-window,kill-41001');

// Re-track through the same webContents after Chromium has replaced its process.
pid = 41002;
contents.emit('did-start-loading');
contents.emit('render-process-gone');
const cleanExitKills = [];
lifecycle.forceRendererShutdown({ getAllWindows: () => [] }, (value) => cleanExitKills.push(value), readMetrics);
check('a renderer that reported process-gone is not killed a second time',
  cleanExitKills.length === 0);

const invalid = new EventEmitter();
invalid.getOSProcessId = () => process.pid;
lifecycle.trackRenderer(invalid);
const ownPidKills = [];
lifecycle.forceRendererShutdown({ getAllWindows: () => [] }, (value) => ownPidKills.push(value));
check('the lifecycle tracker can never target the main process', ownPidKills.length === 0);

pid = 41003;
contents.emit('did-start-loading');
created++;
const recycledPidKills = [];
lifecycle.forceRendererShutdown({ getAllWindows: () => [] }, (value) => recycledPidKills.push(value), readMetrics);
check('a PID reused by another process cannot be killed with the old renderer identity', recycledPidKills.length === 0);

contents.emit('did-start-loading');
const unknownKills = [];
lifecycle.forceRendererShutdown({ getAllWindows: () => [] }, (value) => unknownKills.push(value), () => []);
check('shutdown fails closed if current renderer ownership cannot be verified', unknownKills.length === 0);

const mainSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
const shutdownSource = mainSource.slice(
  mainSource.indexOf('function shutdown()'), mainSource.indexOf("app.on('will-quit', shutdown)"));
check('main tracks every BrowserWindow renderer and reaps it before forced exit',
  /trackRenderer\(win\.webContents\)/.test(mainSource) &&
  shutdownSource.indexOf('forceRendererShutdown(BrowserWindow)') >= 0 &&
  shutdownSource.indexOf('forceRendererShutdown(BrowserWindow)') < shutdownSource.indexOf('setTimeout(() =>') &&
  shutdownSource.indexOf('setTimeout(() =>') < shutdownSource.indexOf('app.exit(0)'));

// A git the registry worker started must not outlive the app: one kept a repack running
// for hours after the window closed. Only git.exe children of this process are reaped.
const reaper = mainSource.slice(mainSource.indexOf('function reapGitChildren('), mainSource.indexOf('function reapGitChildren(') + 900);
check('forced exit reaps only this process\'s own git children',
  /ParentProcessId=\$\{Number\(pid\)\} and Name='git\.exe'/.test(reaper) && /taskkill\.exe \/T \/F/.test(reaper) &&
  shutdownSource.indexOf('reapGitChildren()') > shutdownSource.indexOf('setTimeout(() =>') &&
  shutdownSource.indexOf('reapGitChildren()') < shutdownSource.indexOf('app.exit(0)'));

console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'}: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
