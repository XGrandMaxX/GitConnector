'use strict';

// Release notes, version order, update errors and worker lanes: everything a release
// edits by itself, kept apart so that it does not rerun the slow services suites.
const {
  fs, path, LockService, check, run,
} = require('./services-fixture');

run(async ({ repo }) => {
  LockService.init(repo);
  // ---- the flat index the hook reads -------------------------------------
  const locksMod2 = require("../../scripts/locks");
  const fakeStore = { listPrefix: () => [], read: () => null };
  const idx = locksMod2.locksIndexChange(fakeStore, [
    { path: "locks/abc.json", content: JSON.stringify({ path: "Assets/A.unity", owner: "dani#1", mode: "file", status: "active", branch: "dev", updatedAt: "t" }) },
    { path: "locks/def.json", content: JSON.stringify({ path: "Assets/B.cs", owner: "me#2", mode: "lite", status: "active", branch: "dev", updatedAt: "t" }) },
    { path: "locks/ghi.json", content: JSON.stringify({ path: "Assets/C.unity", owner: "x#3", mode: "file", status: "released", branch: "dev", updatedAt: "t" }) },
  ]);
  check("the index is written where the hook looks", idx.path === locksMod2.INDEX_PATH);
  const TAB = String.fromCharCode(9);
  check('an active whole-file claim is listed',
    idx.content.includes(['Assets/A.unity', 'dani#1', 'file'].join(TAB)), JSON.stringify(idx.content));
  check('a lite claim is listed and marked lite',
    idx.content.includes(['Assets/B.cs', 'me#2', 'lite'].join(TAB)));
  check('a released claim is not listed', !idx.content.includes('Assets/C.unity'));

  // ---- the short changelog the update dialog shows ------------------------
  // RELEASE_NOTES.md is written for whoever decides whether to restart now; the dialog
  // needs the lead of each bullet and nothing else, in plain punctuation.
  console.log('\n[release notes for the update dialog]');
  const notesMod = require('../build/release-notes');
  check('the compact-language classifier rejects plain English',
    notesMod.readsRussianSummary('Git operations no longer hang and updates stay responsive') === false);
  check('the compact-language classifier accepts normal Russian',
    notesMod.readsRussianSummary('Обновление теперь загружается в фоне и не мешает работе') === true);
  check('the compact-language classifier allows Russian with technical Latin names',
    notesMod.readsRussianSummary(
      'Stage и Unstage в GitConnector работают быстрее с Unity и Git-проектами') === true);
  const englishWithQuotedRussianLabel = 'Fixed Координация label';
  check('the RU-valid classifier still recognises a quoted Russian label',
    notesMod.readsRussianSummary(englishWithQuotedRussianLabel) === true);
  check('the English gate allows an English lead that quotes a Russian label',
    notesMod.readsPredominantlyRussianSummary(englishWithQuotedRussianLabel) === false);
  check('the English gate still detects predominantly Russian text',
    notesMod.readsPredominantlyRussianSummary(
      'Исправлена подпись Координация в английском интерфейсе') === true);

  // A non-empty compact list proves only that a block exists. It says nothing about the
  // language pasted into it. Keep the build gate attached to the raw authored bullets in
  // both named blocks, so an English short-ru (or Russian short) cannot ship just because
  // compactNotes successfully produced some text.
  const stageSource = fs.readFileSync(path.join(__dirname, '..', 'build', 'stage.js'), 'utf8');
  check('stage validates raw English summary bullets with the predominant-language guard',
    /topBullets\(englishBlock\(md,\s*v\.version\)\)\.some\(readsPredominantlyRussianSummary\)/.test(stageSource));
  check('stage validates raw Russian summary bullets with readsRussianSummary',
    /topBullets\(russianShortBlock\(md,\s*v\.version\)\)[\s\S]{0,180}?some\(\(bullet\)\s*=>\s*!readsRussianSummary\(bullet\)\)/.test(stageSource));

  const sample = [
    '# Release notes', '', 'preamble that must never be shown', '',
    '## 1.2.3', '',
    // Deliberately put short-ru first. The names share a prefix, so a loose `short`
    // matcher would otherwise consume the Russian block as English and the bug would
    // stay hidden merely because the real file normally puts English first.
    '<!-- short-ru',
    '- **Первое краткое изменение.** Длинное объяснение для русского диалога.',
    '- **Второе краткое изменение.** Ещё одно объяснение.',
    '-->', '',
    '<!-- short',
    '- **First change.** The long explanation with a dash - and "quotes",',
    '  continued on a second line.',
    '- **Second change.** More explanation...',
    '- A bullet with no bold. A second sentence is not needed.',
    '-->', '',
    '<!-- ru',
    '- **Полное русское описание.** Оно предназначено для панели, а не для диалога.',
    '-->', '',
    '- **Full English description.** It belongs to the panel, not the dialog.', '',
    '## 1.2.2', '', '<!-- en', '- Old change', '-->', '',
  ].join('\n');
  const out = notesMod.compactNotes(sample, '1.2.3', 'en');
  const outRu = notesMod.compactNotes(sample, '1.2.3', 'ru');
  check('short and short-ru blocks are isolated',
    out.includes('-First change') && !/[А-Яа-яЁё]/.test(out) &&
    outRu.includes('-Первое краткое изменение') && !/First change/.test(outRu),
    JSON.stringify({ en: out, ru: outRu }));
  check('starts with the English header', out.startsWith('Changes:'), JSON.stringify(out));
  check('Russian notes start with the Russian header', outRu.startsWith('Изменения:'), JSON.stringify(outRu));
  check('one line per English bullet', out.split('\n').length === 4, JSON.stringify(out));
  check('one line per Russian bullet', outRu.split('\n').length === 3, JSON.stringify(outRu));
  check('takes the bold lead, not the explanation',
    out.includes('-First change') && !out.includes('long explanation'), JSON.stringify(out));
  check('Russian compact notes use short-ru, not the full ru prose',
    !outRu.includes('Полное русское описание') && !outRu.includes('Длинное объяснение'), JSON.stringify(outRu));
  check('a bullet without bold falls back to its first sentence',
    out.includes('-A bullet with no bold') && !out.includes('second sentence'), JSON.stringify(out));
  check('never reaches into the next version', !out.includes('Old change'));
  check('never shows the file preamble', !out.includes('preamble'));
  check('no em-dashes or curly quotes survive', !/[—–…«»“”]/.test(out), JSON.stringify(out));
  check('both languages stay within 300 characters',
    out.length <= notesMod.MAX_CHARS && outRu.length <= notesMod.MAX_CHARS,
    JSON.stringify({ en: out.length, ru: outRu.length }));
  check('an unknown locale falls back to English',
    notesMod.compactNotes(sample, '1.2.3', 'uk') === out);
  check('an unknown version yields nothing', notesMod.compactNotes(sample, '9.9.9') === '');
  check('a version with no English block yields nothing',
    notesMod.compactNotes(['## 3.0.0', '', '- only russian', ''].join('\n'), '3.0.0') === '');

  // A beta heading is a version too: the What's new panel is built from versionsIn(), and
  // a build that is itself a beta must not skip its own section and show the last stable.
  const withBeta = [
    '## 0.18.0-beta.1', '',
    '<!-- en', '- **Beta thing.** short', '-->', '',
    '<!-- ru', '- **Бета.** ru prose', '-->', '',
    '- **Beta thing.** the full english prose', '',
    '## 0.17.3', '', '<!-- en', '- **Stable thing.** x', '-->', '',
  ].join('\n');
  check('a prerelease heading is listed as a version',
    notesMod.versionsIn(withBeta)[0] === '0.18.0-beta.1', JSON.stringify(notesMod.versionsIn(withBeta)));
  check('...and the panel carries its bullets',
    notesMod.parseVersions(withBeta, 5)[0].items[0].title === 'Beta thing');
  check('...and its short list still resolves',
    notesMod.compactNotes(withBeta, '0.18.0-beta.1').includes('-Beta thing'));

  const longSection = ['## 2.0.0', '', '<!-- short'].concat(
    Array.from({ length: 12 }, (_, i) => '- **' + ('Item number ' + i).repeat(4) + '.** x'))
    .concat(['-->', '', '<!-- short-ru'])
    .concat(Array.from({ length: 12 }, (_, i) => '- **' + ('Длинный пункт ' + i).repeat(4) + '.** х'))
    .concat(['-->']).join('\n');
  const capped = notesMod.compactNotes(longSection, '2.0.0');
  const cappedRu = notesMod.compactNotes(longSection, '2.0.0', 'ru');
  check('long lists in both languages are cut at line boundaries',
    capped.length <= notesMod.MAX_CHARS && cappedRu.length <= notesMod.MAX_CHARS &&
    !capped.endsWith('-') && !cappedRu.endsWith('-'),
    JSON.stringify({ en: capped.length, ru: cappedRu.length }));

  // The shipped panel is sourced from the real file, not a fixture. Every one of its
  // five visible versions must remain authored in both languages, in the same order,
  // including the explicit speed/optimisation markers. This intentionally fails the
  // next release if its translation is forgotten before it pushes an older translated
  // version out of the five-version window.
  const realNotes = fs.readFileSync(path.join(__dirname, '..', '..', 'RELEASE_NOTES.md'), 'utf8');
  const latestFive = notesMod.parseVersions(realNotes, 5);
  check('the real changelog supplies exactly the latest five versions',
    latestFive.length === 5 &&
    latestFive.map((v) => v.version).join(',') === notesMod.versionsIn(realNotes).slice(0, 5).join(','),
    JSON.stringify(latestFive.map((v) => v.version)));
  check('the latest five versions have matching non-empty English and Russian item counts',
    latestFive.every((v) => v.items.length > 0 && v.itemsRu.length === v.items.length),
    JSON.stringify(latestFive.map((v) => ({ v: v.version, en: v.items.length, ru: v.itemsRu.length }))));
  check('the latest five preserve every highlight marker across languages',
    latestFive.every((v) => v.items.every((item, i) =>
      v.itemsRu[i] && item.highlight === v.itemsRu[i].highlight)),
    JSON.stringify(latestFive.map((v) => ({
      v: v.version,
      en: v.items.map((i) => i.highlight),
      ru: v.itemsRu.map((i) => i.highlight),
    }))));
  check('the latest five Russian entries really contain Cyrillic',
    latestFive.every((v) => /[А-Яа-яЁё]/.test(v.itemsRu.map((i) => i.title + ' ' + i.body).join(' '))),
    JSON.stringify(latestFive.map((v) => v.version)));
  check('the latest five have compact summaries in both languages',
    latestFive.every((v) => notesMod.compactNotes(realNotes, v.version, 'en') &&
      notesMod.compactNotes(realNotes, v.version, 'ru')),
    JSON.stringify(latestFive.map((v) => v.version)));

  // electron-updater parses channel YAML with js-yaml and preserves additive fields.
  // Lock that behaviour down: dropping this field would make the renderer's locale
  // selection correct but permanently starve it of Russian text in production.
  const { parseUpdateInfo } = require('electron-updater/out/providers/Provider');
  const parsedUpdate = parseUpdateInfo([
    'version: 9.8.7',
    'files: []',
    'releaseNotes: |',
    '  Changes:',
    '  -English transport',
    'releaseNotesRu: |',
    '  Изменения:',
    '  -Русский транспорт',
  ].join('\n'), 'latest.yml', 'test://latest.yml');
  check('electron-updater preserves the additive releaseNotesRu field',
    /English transport/.test(parsedUpdate.releaseNotes || '') &&
    /Русский транспорт/.test(parsedUpdate.releaseNotesRu || ''), JSON.stringify(parsedUpdate));

  // ---- version numbers, prerelease included ------------------------------
  // A beta ships as MAJOR.MINOR.PATCH-prerelease; sync-version must PARSE and ORDER it, or
  // the release aborts at the version step (which is exactly how the first beta failed to
  // ship) and the updater cannot compare it against the last published release.
  console.log('\n[version parsing and ordering]');
  const sv = require('../build/sync-version');
  check('a plain version parses', sv.parse('0.18.0') && sv.parse('0.18.0').pre.length === 0);
  const beta = sv.parse('0.18.0-beta.1');
  check('a prerelease version parses', !!beta && beta.pre.join('.') === 'beta.1',
    JSON.stringify(beta));
  check('...and round-trips through fmt', sv.fmt(beta) === '0.18.0-beta.1');
  check('garbage is rejected', sv.parse('not.a.version') === null && sv.parse('1.2') === null);
  const order = (a, b) => sv.cmp(sv.parse(a), sv.parse(b));
  check('a beta is higher than the last stable', order('0.18.0-beta.1', '0.17.3') === 1);
  check('...but lower than its own final release', order('0.18.0-beta.1', '0.18.0') === -1);
  check('...beta.10 is higher than beta.2 (numeric, not lexical)',
    order('0.18.0-beta.10', '0.18.0-beta.2') === 1);
  check('...rc outranks beta', order('0.18.0-rc.1', '0.18.0-beta.9') === 1);
  check('...equal versions compare equal', order('0.18.0-beta.1', '0.18.0-beta.1') === 0);
  {
    const published = sv.publishedVersionsFromLsRemote([
      `${'a'.repeat(40)} refs/tags/v0.9.12`,
      `${'b'.repeat(40)} refs/tags/v0.10.0-beta.2`,
      `${'c'.repeat(40)} refs/tags/v0.10.0-beta.2^{}`,
      `${'d'.repeat(40)} refs/tags/not-a-release`,
    ].join('\n'));
    check('published versions come only from real remote tag refs',
      published.map(sv.fmt).join(',') === '0.9.12,0.10.0-beta.2',
      published.map(sv.fmt).join(','));
    const tags = sv.publishedTagsFromLsRemote([
      `${'a'.repeat(40)} refs/tags/v1.2.3`,
      `${'b'.repeat(40)} refs/tags/v1.2.3^{}`,
      `${'c'.repeat(40)} refs/tags/v1.2.2`,
    ].join('\n'));
    const annotated = tags.find((tag) => tag.name === '1.2.3');
    const lightweight = tags.find((tag) => tag.name === '1.2.2');
    check('remote annotated tags use their peeled source commit',
      annotated && annotated.annotated === true && annotated.commit === 'b'.repeat(40));
    check('remote lightweight tags remain distinguishable',
      lightweight && lightweight.annotated === false && lightweight.commit === 'c'.repeat(40));
  }
  {
    const lockPath = require('path').join(__dirname, '..', 'package-lock.json');
    const lock = JSON.parse(require('fs').readFileSync(lockPath, 'utf8'));
    const desktopVersion = require('../package.json').version;
    const slots = sv.versionSlots(lockPath, lock);
    check('package-lock exposes both version slots', slots.length === 2, JSON.stringify(slots));
    check('package-lock versions agree with the desktop manifest',
      slots.every((slot) => slot.version === desktopVersion), JSON.stringify(slots));
    const copy = JSON.parse(JSON.stringify(lock));
    sv.setManifestVersion(lockPath, copy, '9.8.7');
    check('sync-version updates both package-lock version slots',
      copy.version === '9.8.7' && copy.packages[''].version === '9.8.7');
  }

  // ---- updater: the check that runs at startup ---------------------------
  // It has to fire ONCE. It is wired to the window's did-finish-load, and closing to the
  // tray and reopening builds a new window - so without a guard the offer would reappear
  // every single time the window came back.
  // ---- an update error a person can read -----------------------------------
  // electron-updater puts the whole exchange in err.message, body included. When gitlab.com
  // (behind Cloudflare) refuses a request from a blocked country it answers with an HTML
  // page, and that page went into the settings panel verbatim - markup, headers and all.
  console.log('\n[update errors are readable]');
  {
    const { readableError } = require('../src/main/updater.js');
    const blocked = '403\n"method: GET url: https://gitlab.com/api/v4/projects/84583184/packages/generic/' +
      'gitconnector/latest/latest.yml\n\nData:\n <!DOCTYPE html>\\n<html>\\n <head>\\n <title>Blocked - ' +
      'GitLab</title>\\n <p>You are currently viewing from a blocked IP address or country.</p>\\n ' +
      'Client IP: 188.191.22.238\\n Ray ID: a202e5033ea78ba1\\n Location: UA\\n </body></html>"\n' +
      'Headers:\n{ "cache-control": "private, max-age=0, no-store" }';
    const r = readableError(new Error(blocked));
    check('a blocked location is named as one', r.kind === 'blocked', JSON.stringify(r));
    check('...and says where', r.where === 'UA', r.where);
    check('...and keeps the status code', /403/.test(r.text), r.text);
    check('...and no markup reaches the interface',
      !/[<>]/.test(r.text) && !/DOCTYPE|<html/i.test(r.text), r.text);
    check('...and fits on a line', r.text.length <= 90, String(r.text.length));

    const proxy = readableError(new Error('Error: net::ERR_PROXY_CONNECTION_FAILED\n    at SimpleURLLoaderWrapper'));
    check('a dead system proxy is named as one', proxy.kind === 'proxy' &&
      /proxy/i.test(proxy.text) && !/\n/.test(proxy.text), JSON.stringify(proxy));
    const offline = readableError(new Error('net::ERR_INTERNET_DISCONNECTED'));
    check('a connectivity failure is a network error', offline.kind === 'network' &&
      /ERR_INTERNET_DISCONNECTED/.test(offline.text), JSON.stringify(offline));
    const dns = readableError(new Error('net::ERR_NAME_NOT_RESOLVED'));
    check('...as is a DNS failure', dns.kind === 'network', JSON.stringify(dns));
    const huge = readableError(new Error('x'.repeat(5000)));
    check('...and a runaway one is cut short', huge.text.length <= 200, String(huge.text.length));
  }

  console.log('\n[updater startup check]');
  const upd = require('../src/main/updater');
  check('checkOnStartup is exported', typeof upd.checkOnStartup === 'function');
  const linesBefore = upd.publicState().log.length;
  upd.checkOnStartup(5);
  await new Promise((r) => setTimeout(r, 60));
  const afterFirst = upd.publicState().log.length;
  check('checkOnStartup actually runs a check', afterFirst > linesBefore,
    `${linesBefore} -> ${afterFirst} log lines`);
  upd.checkOnStartup(5);
  await new Promise((r) => setTimeout(r, 60));
  check('a second call is a no-op (a reopened window must not re-announce)',
    upd.publicState().log.length === afterFirst, `${afterFirst} -> ${upd.publicState().log.length}`);

  // ---- worker lanes ------------------------------------------------------
  // Reads must never be routed onto the worker that does fetch/push, or a slow remote
  // stalls the whole UI. This asserts the routing table matches the engine.
  console.log('\n[worker lanes]');
  const { LANE_OF } = require('../src/main/lock-service');
  const READ_ONLY_OPS = ['isInitialized', 'lockMap', 'editGuard', 'summary', 'rulesGet', 'getConfig'];
  check('every read op is on the read lane',
    READ_ONLY_OPS.every((op) => LANE_OF[op] === 'read'),
    JSON.stringify(READ_ONLY_OPS.map((op) => `${op}:${LANE_OF[op]}`)));

  // The routing table and the object callers actually use are two lists that must agree.
  // Adding an operation to one and not the other throws at the call site, in production,
  // as "LockService[...] is not a function" - which is what shipped in 0.10.0.
  check('sync is on the net lane', LANE_OF.sync === 'net');
  // Acquisition needs a fresh remote view and final-owner verification. Other interactive
  // writes remain local-first because they do not decide between competing owners.
  check('claim is on the net lane', LANE_OF.claim === 'net', LANE_OF.claim);
  check('non-acquisition interactive writes are on the local lane',
    ['release', 'enqueue', 'dequeue', 'handoff'].every((op) => LANE_OF[op] === 'read'),
    JSON.stringify(['release', 'enqueue', 'dequeue', 'handoff'].map((op) => `${op}:${LANE_OF[op]}`)));
  check('the deferred push itself is on the net lane', LANE_OF.pushNow === 'net');
  // ...and they must honour push:false, or "local write" is a lie.
  const noPush = LockService.enqueue(repo, ['src/nopush.asset'], '', { push: false });
  check('enqueue accepts push:false', noPush.ok === true, JSON.stringify(noPush));
  check('local-only enqueue still records the entry',
    LockService.summary(repo).queue.some((q) => q.path === 'src/nopush.asset'));
  LockService.dequeue(repo, ['src/nopush.asset'], { push: false });
  const routed = Object.keys(LANE_OF);
  const missing = routed.filter((op) => typeof LockService[op] !== 'function');
  check('every routed op exists on the engine', missing.length === 0, JSON.stringify(missing));
  // And on the PROXY, which is the object the app actually calls. Checking only the engine
  // passed happily while the proxy was missing incoming/receive/handoffSend, and the app
  // threw "LockService[...] is not a function" the moment Coordination was opened.
  const proxy = require('../src/main/lock-service').LockService;
  const proxyMissing = routed.filter((op) => typeof proxy[op] !== 'function');
  check('every routed op exists on the proxy the app calls', proxyMissing.length === 0, JSON.stringify(proxyMissing));
  const unrouted = Object.keys(proxy).filter((op) => !LANE_OF[op]);
  check('every proxy op is routed to a lane', unrouted.length === 0, JSON.stringify(unrouted));
  check('no op is routed to an unknown lane', routed.every((op) =>
    LANE_OF[op] === 'read' || LANE_OF[op] === 'net' || (op === 'verifyRegistry' && LANE_OF[op] === 'proof')));
});
