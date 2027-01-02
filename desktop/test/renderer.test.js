#!/usr/bin/env node
'use strict';

/**
 * Static checks over the renderer sources.
 *
 * The renderer is one large script with no module boundaries, so two functions can end
 * up sharing a name. JavaScript does not complain: the later `function` declaration
 * silently replaces the earlier one, and `node --check` is happy. In 0.4.8 exactly that
 * happened twice - a new fileRow(path, label, pad) for the commit File Tree replaced the
 * fileRow(f, staged) that draws Local Changes, so every row in the main screen rendered
 * its second argument and the file list read "false" nineteen times.
 *
 * Nothing in the test suite could have caught it, because the suite only exercises the
 * main process. This is the cheap check that would have.
 *
 * Run: node test/renderer.test.js
 */

const fs = require('fs');
const path = require('path');

let PASS = 0, FAIL = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✓ ' + name); }
  else { FAIL++; fails.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? '  (' + detail + ')' : '')); }
}

const R = path.join(__dirname, '..', 'src', 'renderer');
// Source-boundary checks must behave identically in LF and Windows CRLF checkouts.
const APP = fs.readFileSync(path.join(R, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const HTML = fs.readFileSync(path.join(R, 'index.html'), 'utf8');
const APP_SETTINGS = fs.readFileSync(path.join(R, '..', 'main', 'app-settings.js'), 'utf8');
const UPDATER = fs.readFileSync(path.join(R, '..', 'main', 'updater.js'), 'utf8');
const MAIN = fs.readFileSync(path.join(R, '..', 'main', 'main.js'), 'utf8');
const GIT_SERVICE = fs.readFileSync(path.join(R, '..', 'main', 'git-service.js'), 'utf8');
const IPC = fs.readFileSync(path.join(R, '..', 'main', 'ipc.js'), 'utf8');
const I18N = fs.readFileSync(path.join(R, 'i18n.js'), 'utf8');
const SUBJECT_SEARCH = fs.readFileSync(path.join(R, 'subject-search.js'), 'utf8');
const SHIP = fs.readFileSync(path.join(R, '..', '..', 'build', 'ship.js'), 'utf8');
// Comments are stripped first: a note like `/* darker than --red: 4.5:1 */` otherwise
// parses as a declaration and swallows the real one that follows it.
const CSS = fs.readFileSync(path.join(R, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
check('Amend warning is a separate localized red tooltip line, not HTML from repository data',
  HTML.includes('data-tip-danger="tip.amendDanger"') && APP.includes("warning.textContent = t(danger)") &&
  /\.tip-danger\s*\{[^}]*display:\s*block[^}]*color:\s*var\(--red\)/.test(CSS) &&
  (I18N.match(/'tip.amendDanger':/g)||[]).length===2);
check('disk warnings and real Git phase progress are scoped to active operation identifiers',
  APP.includes("window.api.on('git:operationState', handleOperationState)") &&
  APP.includes('activeOperations.get(data.operationId)') && APP.includes("window.api.invoke('git:stopOperation'") &&
  APP.includes('dismissToast(operation?.diskToast)') && !APP.includes('loaded by another process'));

check('bulk Stage progress is bounded, localised and detached when the window closes',
  APP.includes("window.api.on('git:stageProgress'") && APP.includes('completed > total || total > 100000') &&
  APP.includes("x.channel === 'git:stage' && x.repo === repo") &&
  APP.includes("window.addEventListener('beforeunload', () => removeStageProgress?.(), {once: true})") &&
  ['prepare', 'pack', 'index'].every(phase =>
    (I18N.match(new RegExp("'operation.stage." + phase + "':", 'g')) || []).length === 2));
check('the shared progress module loads before app and releases its slot when the window closes',
  HTML.indexOf('src="index-progress.js"') < HTML.indexOf('src="app.js"') &&
  HTML.includes('src="index-progress.js"') && APP.includes('indexOperationProgress.dispose()'));
check('all busy wrappers use the original activity indicator, with no filling bar or replaced panel headings',
  HTML.includes('id="progress" class="progress" role="status"') &&
  !HTML.includes('role="progressbar"') && !HTML.includes('id="progress-fill"') &&
  !HTML.includes('index-progress-unstaged') && !HTML.includes('index-progress-label-') &&
  !APP.includes("$('progress').classList.toggle('hidden'") && APP.includes('busyCount > 0'));
check('header bulk actions have natural localized labels, always cover the full list, and expose their exact scope',
  APP.includes("$('btn-stage').textContent = t('ui.stageAll')") &&
  APP.includes("$('btn-unstage').textContent = t('ui.unstageAll')") &&
  APP.includes('const files = allChangeFiles(false)') && APP.includes('const files = allChangeFiles(true)') &&
  ['stageAllHint','unstageAllHint'].every(key => (I18N.match(new RegExp("'indexProgress."+key+"':",'g')) || []).length === 2));

console.log('\n[renderer: declarations]');

/** Top-level `function name(` declarations, with the line each was found on. */
function declarations(src) {
  const out = new Map();
  const re = /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/gm;
  let m;
  while ((m = re.exec(src))) {
    const line = src.slice(0, m.index).split('\n').length;
    if (!out.has(m[1])) out.set(m[1], []);
    out.get(m[1]).push(line);
  }
  return out;
}

const decls = declarations(APP);
const dupes = [...decls].filter(([, lines]) => lines.length > 1);
check('no function name is declared twice', dupes.length === 0,
  dupes.map(([n, l]) => `${n} at lines ${l.join(' and ')}`).join('; '));

// Same trap, same file: a second `const x =` at top level DOES throw, but only when the
// renderer actually loads - which no automated check here would otherwise reach.
const topConsts = new Map();
const cre = /^(?:const|let)\s+([A-Za-z0-9_$]+)\s*=/gm;
let cm;
while ((cm = cre.exec(APP))) {
  const line = APP.slice(0, cm.index).split('\n').length;
  if (!topConsts.has(cm[1])) topConsts.set(cm[1], []);
  topConsts.get(cm[1]).push(line);
}
const dupConsts = [...topConsts].filter(([, l]) => l.length > 1);
check('no top-level const/let is declared twice', dupConsts.length === 0,
  dupConsts.map(([n, l]) => `${n} at lines ${l.join(' and ')}`).join('; '));

// AI usage is read in a worker and can finish after the user has switched repositories or
// changed a reset setting. The older result must not repaint the newer selection.
check('usage painting is guarded against stale async results',
  /const seq = \+\+usageRequestSeq;[\s\S]{0,700}?seq !== usageRequestSeq \|\| repo !== state\.repo/.test(APP));
check('filesystem saves use the local overview fast path',
  /repo:changed[\s\S]{0,180}?localOnly[\s\S]{0,420}?refreshActive\(\{ localOnly: !!localOnly \}\)/.test(APP) &&
  /useLocal \? 'repo:localOverview' : 'repo:overview'/.test(APP));
check('overview responses which crossed a repository write cannot repaint stale HEAD',
  /const freshness = overviewFreshness;[\s\S]{0,1200}?freshness !== overviewFreshness[\s\S]{0,120}?transientOverview/.test(APP) &&
  /overviewFreshness\+\+;[\s\S]{0,300}?gitMut\('git:commit'[\s\S]{0,260}?finally[\s\S]{0,120}?overviewFreshness\+\+/.test(APP) &&
  /catch \(err\) \{[\s\S]{0,100}?err && err\.transient[\s\S]{0,80}?return cachedOverview/.test(APP));
check('Commit refreshes status and ahead directly without waiting for coordination',
  /async function refreshGitAfterCommit[\s\S]{0,900}?git:statusAndBranch/.test(APP) &&
  /handle\('git:statusAndBranch'[\s\S]{0,100}?statusAndBranchFiltered/.test(IPC) &&
  /POST_COMMIT_READ_ATTEMPTS\s*=\s*3/.test(APP) &&
  /refreshGitAfterCommit\(repo\)[\s\S]{0,180}?toastCompleted\(t\('git.committed'\), committedResult[\s\S]{0,260}?refreshActive\(\{ claim: false \}\)/.test(APP));
check('transient Git model errors are silent, structured and retried',
  /quietBarrierAbort[\s\S]{0,160}?r\.aborted[\s\S]{0,80}?!r\.timedOut/.test(APP) &&
  APP.includes("if (!quietBarrierAbort && !(r && r._timeoutShown) && !/^(?:team|profile|account):/.test(channel)) {") &&
  APP.includes("const modelMessage = r?.memoryPressure ? 'git.memoryPressure' : 'git.modelReadFailed'") &&
  APP.includes("messageKey:modelMessage") && APP.includes('openOperationDiagnostic(entry,detail)') &&
  /err\.transient = !!\(r && r\.transient\)/.test(APP) &&
  /catch \(err\) \{[\s\S]{0,100}?if \(!\(err && err\.transient\)\) throw err/.test(APP) &&
  /errorCode = err\.code[\s\S]{0,160}?failure\.transient/.test(IPC));
{
  const fast = APP.slice(APP.indexOf('async function refreshGitAfterCommit'), APP.indexOf('async function doCommit'));
  const commit = APP.slice(APP.indexOf('async function doCommit'), APP.indexOf('// ---- History'));
  check('post-Commit Push count is painted before the coordination follow-up',
    fast.indexOf('state.overview = overview') < fast.indexOf('renderStatus(overview)') &&
      fast.indexOf('renderStatus(overview)') < fast.indexOf('renderSidebarBranches()') &&
      commit.indexOf('await refreshGitAfterCommit(repo)') < commit.indexOf("toastCompleted(t('git.committed')") &&
      commit.indexOf("toastCompleted(t('git.committed')") < commit.indexOf('refreshActive({ claim: false })'));
  const branchFetch = APP.slice(APP.indexOf('async function renderSidebarBranches()'),
    APP.indexOf('/** Draw the branch/remote sidebar'));
  const branchPaint = APP.slice(APP.indexOf('function renderSidebarBranchesFrom'),
    APP.indexOf('function renderTree', APP.indexOf('function renderSidebarBranchesFrom')));
  check('transient empty branch reads preserve the last cached sidebar model',
    /function branchModelCanReplace[\s\S]*next\.transient === true[\s\S]*Array\.isArray\(next\.local\)/.test(branchFetch) &&
      branchFetch.indexOf('branchModelCanReplace(b)') < branchFetch.indexOf('cacheModel(forRepo') &&
      branchPaint.indexOf('branchModelCanReplace(b)') < branchPaint.indexOf('state.branches = b'));
}
check('a repository switch can only fall back to that repository\'s cached overview',
  /state\.repo = r\.path;[\s\S]{0,180}?const cached = repoModels\.get\(r\.path\);[\s\S]{0,180}?state\.overview = \(cached && cached\.overview\) \|\| null/.test(APP) &&
  /const cachedOverview = \(repoModels\.get\(forRepo\) \|\| \{\}\)\.overview \|\| null/.test(APP));
check('first-run identity is established before project privacy settings are saved',
  /const changed = identityChanged \|\| privacyChanged \? await applyIdentity\(\) : false;[\s\S]{0,120}?await saveProjectPrivacy/.test(APP) &&
  /handleMut\('lock:setConfig'[\s\S]{0,420}?ensureCoordinationInitialized/.test(IPC) &&
  /key === 'owner' \? \{ owner: value \} : \{\}/.test(IPC));
check('unchanged profile labels do not invalidate profiles or update every repository',
  /const identityChanged = [^\n]+safe\.username !== appSettings\.get\(\)\.username/.test(MAIN) &&
  /if \(identityChanged\) profiles\.clear\(\);\s*if \(identityChanged\)/.test(MAIN));
check('history loads are deduplicated by source refs',
  /historyLoadedSig\.has\(repo\)[\s\S]{0,180}?historyLoadedSig\.get\(repo\) === refsSig/.test(APP) &&
  /historyJobs\.get\(repo\)/.test(APP));
check('commit-name suggestions and history use one bounded semantic search module',
  HTML.indexOf('src="subject-search.js"') >= 0 &&
  HTML.indexOf('src="subject-search.js"') < HTML.indexOf('src="app.js"') &&
  /SubjectSearch\.analyze/.test(APP) && /SubjectSearch\.suggest/.test(APP) &&
  /SubjectSearch\.search/.test(APP) && /fuzzyCandidates:\s*64/.test(SUBJECT_SEARCH));
check('commit-name history cache is bounded, shares in-flight work and rejects stale paints',
  /MAX_SUBJECT_REPOS\s*=\s*2/.test(APP) && /subjectJobs\.has\(repo\)/.test(APP) &&
  /seq !== subjectHintSeq \|\| state\.repo !== forRepo \|\| input\.value !== typed/.test(APP));
check('commit-name combobox exposes its list and live verdict accessibly',
  /id="commit-subject"[^>]+role="combobox"[^>]+aria-controls="subject-sugg"/.test(HTML) &&
  /id="subject-sugg"[^>]+role="listbox"/.test(HTML) &&
  /id="subject-hint"[^>]+role="status"[^>]+aria-live="polite"/.test(HTML) &&
  /aria-activedescendant/.test(APP));
check('opening commit search deepens the local window without slowing ordinary history',
  /wantedLimit = commitSearch\.open \? 2000 : 300/.test(APP) &&
  /loadHistoryInner\(wantedLimit\)/.test(APP));
check('Stage / Unstage move feedback survives the list refresh',
  /runStageFiles[\s\S]{0,1800}?refreshGitAfterCommit[\s\S]{0,1200}?queueStageMoveHighlight\(true,[\s\S]{0,180}?paintPendingStageMoveHighlights/.test(APP) &&
  /runUnstageFiles[\s\S]{0,1500}?refreshGitAfterCommit[\s\S]{0,900}?queueStageMoveHighlight\(false,[\s\S]{0,180}?paintPendingStageMoveHighlights/.test(APP) &&
  /paintPendingStageMoveHighlights\(\);/.test(APP));
check('Stage / Unstage confirms the real status without joining the coordination refresh queue',
  (APP.match(/await refreshGitAfterCommit\(repo\)/g) || []).length >= 3 &&
  /repo:localOverview[\s\S]{0,180}?statusOnly/.test(APP));
check('move feedback does not force layout or animate an unbounded bulk operation',
  !/\.scrollIntoView\s*\(/.test(APP.slice(APP.indexOf('function paintPendingStageMoveHighlights'), APP.indexOf('function reconcileChangeRows'))) &&
  /MAX_STAGE_MOVE_ANIMATIONS/.test(APP) &&
  /changeRowIndex\.get/.test(APP));
check('initial change trees attach atomically and later paints keep unchanged rows attached',
  /createDocumentFragment\(\)/.test(APP) && /list\.replaceChildren\(fragment\)/.test(APP) &&
  /reconcileChangeRows\(stagedList, stagedTree\)/.test(APP) &&
  /reconcileChangeRows\(unstaged, unstagedTree\)/.test(APP) &&
  /if \(row === cursor\) cursor = cursor\.nextSibling/.test(APP));
check('Unstage reuses known rename sources instead of pre-scanning status',
  /function runUnstageFiles[\s\S]{0,700}?stagedRenameSources\(requested, beforeStatus\)[\s\S]{0,300}?git:unstage[\s\S]{0,180}?renameSources/.test(APP));
{
  const stageFlow = APP.slice(APP.indexOf('async function runStageFiles'), APP.indexOf('/** Every Unstage entry point'));
  check('a failed git add is handled before success or move feedback',
    stageFlow.indexOf('res.ok === false') >= 0 &&
    stageFlow.indexOf('res.ok === false') < stageFlow.indexOf('queueStageMoveHighlight') &&
    /showGitFailure\(res/.test(stageFlow) && !/`Staged\$\{/.test(APP));
  check('a repository switch cannot hide an in-flight Git failure',
    stageFlow.indexOf('res.ok === false') < stageFlow.indexOf('state.repo !== repo') &&
    /async function runUnstageFiles[\s\S]{0,900}?res\.ok === false[\s\S]{0,350}?state\.repo !== repo/.test(APP) &&
    /git:applyLines[\s\S]{0,500}?res && res\.ok === false[\s\S]{0,350}?repo !== state\.repo/.test(APP));
  check('the Stage IPC preserves git add failure instead of counting intended files',
    /const result = allowed\.length \? await gitSvc\.stage/.test(IPC) &&
    /result\.ok === false[\s\S]{0,260}?ok: false[\s\S]{0,160}?staged: 0/.test(IPC));
  check('console writers share the repository gate while reads and network calls bypass it',
    /userGitCanBypassMutationGate\(payload\.argv\)[\s\S]{0,180}?enqueueMutation\(payload, run\)/.test(IPC) &&
    /'status'[\s\S]{0,100}?'fetch'[\s\S]{0,40}?'push'/.test(IPC) &&
    /process\.platform === 'win32' \? resolved\.toLowerCase\(\)/.test(IPC));
  check('index.lock failures carry structured retry and stale-lock data',
    /errorCode: 'GIT_INDEX_LOCKED'/.test(GIT_SERVICE) &&
    /retryable: true/.test(GIT_SERVICE) && /lockAgeMs/.test(GIT_SERVICE));
}
check('Stage / Unstage move feedback is optional and defaults on',
  /stageMoveHighlight:\s*true/.test(APP) &&
  /stageMoveHighlight:\s*true/.test(APP_SETTINGS) &&
  HTML.includes('id="set-stage-move-highlight"') &&
  /appCfg\.stageMoveHighlight\s*!==\s*false/.test(APP));
check('the selected Stage side follows actual status membership after a move',
  /function actualStageSide\(/.test(APP) &&
  /actualStageSide\(state\.selected\.file, state\.selected\.staged\)/.test(APP) &&
  /if \(!fileEditorState\.open\) state\.selected = null/.test(APP) &&
  (APP.match(/selectFile\(file, actualStageSide\(file, staged\), true\)/g) || []).length >= 2);
check('unsaved editor text guards tab removal and window shutdown',
  /closeRepoTab[\s\S]{0,220}?mayLeaveFileEditor/.test(APP) &&
  /beforeunload/.test(APP) && /will-prevent-unload/.test(MAIN) &&
  !/app\.on\('before-quit',\s*shutdown\)/.test(MAIN));
check('background refresh and Discard Undo cannot erase a dirty editor buffer',
  /function clearFilePreview\(\)\s*\{[\s\S]{0,260}?fileEditorState\.dirty \|\| fileEditorState\.saving[\s\S]{0,120}?return false/.test(APP));
check('editor saves fail closed when team locks cannot be checked',
  /LOCK_CHECK_FAILED/.test(GIT_SERVICE) && /LOCK_CHECK_FAILED/.test(APP));
check('the textarea has a keyboard escape and narrow editor controls wrap',
  /e\.key === 'Escape'[\s\S]{0,420}?file-editor-cancel/.test(APP) &&
  /e\.key === 'Tab' && !e\.shiftKey/.test(APP) &&
  /@container diff-pane \(max-width: 500px\)/.test(CSS));
check('compact code-theme buttons keep localized accessible names',
  /id="ct-jb"[^>]*data-i18n-aria-label="code\.jb"/.test(HTML) &&
  /id="ct-vs"[^>]*data-i18n-aria-label="code\.vs"/.test(HTML));
check('editor status chips use theme-specific contrast colours and Cancel restores focus',
  /--editor-stage-fg:/.test(CSS) && /--editor-dirty-fg:/.test(CSS) &&
  /closeFileEditorSurface\(\);[\s\S]{0,220}?diff-edit[\s\S]{0,120}?\.focus\(\)/.test(APP));
check('the working editor keeps IDE syntax colours through a bounded virtual mirror',
  /id="file-editor-highlight"[^>]*aria-hidden="true"/.test(HTML) &&
  /const FILE_EDITOR_HIGHLIGHT_OVERSCAN = 4/.test(APP) &&
  /const FILE_EDITOR_HIGHLIGHT_MAX_STYLED_TOKENS = 2500/.test(APP) &&
  /budget\.exhausted = true/.test(APP) &&
  /Math\.ceil\(input\.clientHeight \/ lineHeight\)/.test(APP) &&
  /layer\.dataset\.renderedLines/.test(APP) &&
  /resetFileEditorHighlight\(\)/.test(APP) &&
  /pointer-events:\s*none/.test(CSS) &&
  /\.file-editor-code\.syntax-on \.file-editor-text/.test(CSS));
check('editor highlighting follows input, scroll, resize and IME without replacing the textarea',
  /scheduleFileEditorHighlight\(true\)/.test(APP) &&
  /addEventListener\('scroll',[\s\S]{0,120}?scheduleFileEditorHighlight/.test(APP) &&
  /compositionstart[\s\S]{0,520}?compositionend/.test(APP) &&
  /new ResizeObserver/.test(APP) &&
  /<textarea id="file-editor-text"/.test(HTML));
check('Ctrl-click method navigation is scoped to changed C# files and keeps duplicate choices',
  /function changedCsharpFiles\(/.test(APP) && /const SYMBOL_FILE_LIMIT = 200/.test(APP) &&
  /limited:\s*files\.length > SYMBOL_FILE_LIMIT/.test(APP) && /scopeLimited/.test(APP) &&
  /git:findWorkingSymbol/.test(APP) && /git:findWorkingSymbol/.test(IPC) &&
  /findWorkingSymbol/.test(GIT_SERVICE) && /WORKING_SYMBOL_MATCH_LIMIT = 12/.test(GIT_SERVICE) &&
  /chooseSymbolMatch\(matches/.test(APP) && /openContextMenu\(x, y, matches\.map/.test(APP));
check('method navigation and its IDE method colours are localized in English and Russian',
  /--tk-fn:/.test(CSS) && /\.tk-fn/.test(CSS) &&
  /editor\.navHint/.test(I18N) && /editor\.symbolNotFound/.test(I18N) &&
  /Ctrl\+click a method/.test(I18N) && /Ctrl\+клик по методу/.test(I18N));

console.log('\n[renderer: notifications]');
check('errors stay five minutes and ordinary problems stay at least ten seconds',
  /const TOAST_ERROR_MS = 5 \* 60 \* 1000/.test(APP) &&
  /const TOAST_PROBLEM_MS = 10 \* 1000/.test(APP));
check('notifications stack independently and each gets a manual close button',
  HTML.includes('id="toast-stack"') && !HTML.includes('id="toast-message"') &&
  /document\.createElement\('div'\)[\s\S]{0,500}?className = 'toast '/.test(APP) &&
  /className = 'toast-close'/.test(APP) && /close\.onclick = \(\) => dismissToast\(box\)/.test(APP));
check('critical notifications are assertive, atomic and translated',
  /type === 'err' \|\| options\.critical/.test(APP) && /critical \? 'alert' : 'status'/.test(APP) &&
  /aria-atomic/.test(APP) && /toast\.close/.test(I18N) && /toast\.notifications/.test(I18N) &&
  /role="region"[^>]*data-i18n-aria-label="toast\.notifications"/.test(HTML));
check('notification stack is bounded and always reveals the newest card',
  /const MAX_TOAST_CARDS = 12/.test(APP) &&
  /const MAX_CRITICAL_TOASTS = 12/.test(APP) && /toast\.moreErrors/.test(APP) &&
  /stack\.children\.length > MAX_TOAST_CARDS/.test(APP) &&
  /stack\.scrollTop = stack\.scrollHeight/.test(APP));
check('open recoverable Git errors repaint their text and action when language changes',
  /function refreshToastLanguage/.test(APP) && /box\._messageKey/.test(APP) &&
  /box\._actionLabelKey/.test(APP) && /dataset\.toastKey = JSON\.stringify/.test(APP) &&
  /labelKey: 'discard\.undo'/.test(APP) && /labelKey: 'editor\.reload'/.test(APP) &&
  /labelKey: 'handoff\.undo'/.test(APP) && /labelKey: 'push\.copyMrLink'/.test(APP) &&
  /refreshToastLanguage\(\)/.test(APP));
check('notification cards use theme text on a neutral surface with severity edges',
  /\.toast\.err\s*\{\s*border-left-color:\s*var\(--red\)/.test(CSS) &&
  /\.toast-message\s*\{[^}]*user-select:\s*text/.test(CSS) &&
  /\.toast-stack\s*\{[^}]*z-index:\s*110/.test(CSS));
check('notifications are compact at the lower left with bounded scrolling',
  /\.toast-stack\s*\{[^}]*left:\s*12px[^}]*bottom:\s*45px/.test(CSS) &&
  /width:\s*min\(320px,/.test(CSS) &&
  /\.toast-message\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/.test(CSS));
check('notification dismiss stays separate from wrapping recovery actions',
  /box\.appendChild\(close\)/.test(APP) && !/controls\.appendChild\(close\)/.test(APP) &&
  /\.toast-action\s*\{[^}]*white-space:\s*normal/.test(CSS));
check('index.lock errors have Russian and English recovery instructions',
  (I18N.match(/'git\.indexLocked':/g) || []).length === 2 &&
  /git\.indexLockStale/.test(I18N) && /git\.exe/.test(I18N) && /Повторить/.test(I18N));
{
  const pages = ['general', 'appearance', 'profile', 'project', 'integrations', 'updates'];
  check('Settings is split into scalable navigation sections',
    pages.every((page) => HTML.includes(`data-settings-page="${page}"`) &&
      HTML.includes(`data-settings-panel="${page}"`)), pages.join(', '));
  check('Settings sections support keyboard and screen-reader navigation',
    /ArrowDown[\s\S]{0,300}?showSettingsPage/.test(APP) &&
    /aria-selected/.test(APP) && HTML.includes('role="tablist"'));
  check('the local identity is presented as a profile, not an online account',
    HTML.includes('id="set-profile-avatar"') && HTML.includes('settings.identityDesc'));
}

console.log('\n[renderer: element ids]');

// Every $('...') has to name an element that exists, or the call returns null and the
// next property access throws at runtime.
const idsInHtml = new Set([...HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const wanted = [...new Set([...APP.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
const missing = wanted.filter((id) => !idsInHtml.has(id));
check('every $(id) exists in index.html', missing.length === 0, missing.join(', '));

// The reverse is only a smell, not an error, so it is reported without failing.
const unused = [...idsInHtml].filter((id) => !APP.includes(`'${id}'`) && !APP.includes(`"${id}"`));
console.log(`  · ${idsInHtml.size} ids in markup, ${wanted.length} referenced, ${unused.length} not referenced by id`);

console.log('\n[renderer: styles]');

// A var(--x) with no definition silently renders as nothing - which is how a badge once
// shipped with 1.06:1 contrast against its own background.
const defined = new Set([...CSS.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
const used = [...new Set([...CSS.matchAll(/var\((--[a-z0-9-]+)/gi)].map((m) => m[1]))];
const undef = used.filter((v) => !defined.has(v));
check('every var(--x) used in CSS is defined', undef.length === 0, undef.join(', '));

// Defined is not the same as valid: a typo like "#63636 9" still counts as a
// definition and still renders as nothing.
const malformed = [...CSS.matchAll(/(--[a-z0-9-]+)\s*:\s*(#[^;]*)/gi)]
  .filter((m) => !/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(m[2].trim()))
  .map((m) => m[1] + ': ' + m[2].trim());
check('every hex colour is well formed', malformed.length === 0, malformed.join(', '));

// Every COLOUR must be overridden by the light theme, or that one keeps its dark value
// and turns invisible against a light background. Metrics and font stacks are shared on
// purpose, so only colour-valued variables are compared.
const darkBlock = (CSS.match(/:root\s*\{([\s\S]*?)\}/) || [])[1] || '';
const lightBlock = (CSS.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/) || [])[1] || '';
const varsOf = (b) => new Map([...b.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)].map((m) => [m[1], m[2].trim()]));
const isColour = (v) => /^(#|rgba?\(|hsla?\()/i.test(v);
const dark = varsOf(darkBlock);
const light = varsOf(lightBlock);
const onlyDark = [...dark].filter(([n, v]) => isColour(v) && !light.has(n)).map(([n]) => n);
check('the light theme overrides every colour the dark theme defines', onlyDark.length === 0, onlyDark.join(', '));

// ---- the browser only opens when a merge request was asked for ----
// GitLab prints "To create a merge request, visit ..." after every push of a branch, so
// opening any such link hijacked the browser on an ordinary push - onto a page GitLab had
// prefilled from the branch's last commit, which read as a stray description.
check('a merge request link is only opened when one was requested',
  /const url = \(mergeRequest && r\.mrUrl\) \|\| ''/.test(APP));

// ---- a merge request never pushes onto the target branch ----
// Both dropdowns list dev - "push to" and "merge request into" - so picking it in the
// wrong one asked git to put the branch straight onto dev, which is the thing a merge
// request exists to avoid. It is also non-fast-forward the moment dev has moved, which
// is the error that arrived.
check('a merge request forces the push onto the branch\'s own name',
  /if \(mergeRequest && remoteBranch !== branch\)[\s\S]{0,400}?remoteBranch = branch;/.test(APP));

// ---- merge-request route, fallback and browser hand-off -----------------
const mrTargetCode = APP.slice(
  APP.indexOf('function fillPushMrTargets()'),
  APP.indexOf('/** Rebuild the "To" list', APP.indexOf('function fillPushMrTargets()')),
);
const mrHintCode = APP.slice(
  APP.indexOf('function onPushTargetChange()'),
  APP.indexOf('/**\n * Whether the chosen target', APP.indexOf('function onPushTargetChange()')),
);
const doPushCode = APP.slice(
  APP.indexOf('async function doPush()'),
  APP.indexOf('/**\n * Fetch.', APP.indexOf('async function doPush()')),
);
const gitPushCode = GIT_SERVICE.slice(
  GIT_SERVICE.indexOf('async function push(repo,'),
  GIT_SERVICE.indexOf('async function remotes(repo)', GIT_SERVICE.indexOf('async function push(repo,')),
);
const openExternalCode = MAIN.slice(
  MAIN.indexOf("handleTrusted('app:openExternal'"),
  MAIN.indexOf("handleTrusted('app:getSettings'", MAIN.indexOf("handleTrusted('app:openExternal'")),
);

check('the browser IPC waits for shell.openExternal and reports launch rejection',
  /handleTrusted\('app:openExternal',\s*async/.test(openExternalCode) &&
    /await\s+shell\.openExternal\(u\.toString\(\)\)/.test(openExternalCode) &&
    /catch\s*\(e\)[\s\S]{0,100}?ok:\s*false/.test(openExternalCode),
  openExternalCode.slice(0, 220));
check('the browser IPC accepts only HTTP(S) MR links',
  /u\.protocol\s*!==\s*["']https:["'][\s\S]{0,100}?u\.protocol\s*!==\s*["']http:["']/.test(openExternalCode));

check('a no-link MR push resolves the remote and builds a fallback from source, target and title',
  /!mrUrl\s*&&\s*opts\.mergeRequest/.test(gitPushCode) &&
    /\['remote',\s*'get-url',\s*'--push',\s*'--all',\s*remote\]/.test(gitPushCode) &&
    /const remoteUrl = urls\[0\]/.test(gitPushCode) &&
    /mergeRequestCreateUrl\(\s*remoteUrl,\s*opts\.branch,\s*opts\.mrTarget,\s*opts\.mrTitle,?\s*\)/.test(gitPushCode) &&
    /mrUrlFallback\s*=\s*!!mrUrl/.test(gitPushCode),
  gitPushCode.slice(0, 260));
check('fallback and server-provided MR links use the same renderer-to-browser path',
  /const url = \(mergeRequest && r\.mrUrl\) \|\| ''/.test(doPushCode) &&
    /await invoke\('app:openExternal',\s*\{ url \}\)/.test(doPushCode));

check('MR targets are scoped to the selected remote',
  /const \{ remote \} = selectedPushDestination\(\)/.test(mrTargetCode) &&
    /\.filter\(\(full\)\s*=>\s*full\.startsWith\(prefix\)\)/.test(mrTargetCode),
  mrTargetCode.slice(0, 240));
check('MR targets are deduplicated and exclude the source branch',
  /new Set\(\[/.test(mrTargetCode) &&
    /\.filter\(\(name\)\s*=>\s*name\s*&&\s*name\s*!==\s*source\)/.test(mrTargetCode),
  mrTargetCode.slice(0, 240));
check('a narrow clone can type an unfetched MR target and defaults to the integration branch',
  /<input id="push-mr-target"[^>]*list="push-mr-target-list"/.test(HTML) &&
    /\.\.\.\(integration && integration !== source \? \[integration\] : \[\]\)/.test(mrTargetCode) &&
    /input\.value = previous && previous !== source \? previous : \(names\[0\] \|\| ''\)/.test(mrTargetCode),
  mrTargetCode.slice(0, 420));
check('reopening Push clears a stale merge-request target before rebuilding suggestions',
  /\$\('push-mr-target'\)\.value\s*=\s*'';[\s\S]{0,700}?fillPushTargets\(\)/.test(APP));

check('the MR hint shows the actual two-step source-to-target route',
  /if \(\$\('push-mr'\)\.checked\)/.test(mrHintCode) &&
    /esc\(remote\)\}\/\$\{esc\(branch\)\}/.test(mrHintCode) &&
    /t\('push\.mrRoute',\s*\{\s*remote,\s*source:\s*branch,\s*target/.test(mrHintCode) &&
    /remoteBranch\s*=\s*branch/.test(doPushCode) &&
    /mergeRequest,\s*mrTarget,\s*mrTitle,\s*mrRemoveSource/.test(doPushCode));
check('a browser launch failure preserves the MR URL with one-click copy fallback',
  /try\s*\{\s*await invoke\('app:openExternal',\s*\{ url \}\);\s*\}\s*catch/.test(doPushCode) &&
    /toast\(t\('push\.mrBrowserFailed'\),\s*'warn',\s*\{[\s\S]{0,180}?label:\s*t\('push\.copyMrLink'\)[\s\S]{0,180}?run:\s*\(\)\s*=>\s*copyText\(url,\s*t\('push\.mrLinkCopied'\)\)/.test(doPushCode) &&
    /logMessage:\s*`\$\{t\('push\.mrBrowserFailed'\)\} \$\{url\}`/.test(doPushCode));

// ---- selected diff lines and recoverable discard -------------------------
console.log('\n[renderer: partial Stage / Unstage]');
check('rendered changed lines carry stable hunk/row ids',
  /span\.dataset\.selectionKey = `\$\{hunkIdx\}:\$\{hunkBodyIdx\}`/.test(APP) &&
  /if \(hunkIdx >= 0\) hunkBodyIdx\+\+/.test(APP));
check('changed-line input is delegated to the diff pane',
  /pane\.addEventListener\('pointerdown'/.test(APP) && /pane\.addEventListener\('pointerover'/.test(APP) &&
  !/diff-selectable[\s\S]{0,120}?\.onclick\s*=/.test(APP));
check('selected lines are applied atomically by the main process',
  /invoke\('git:applyLines',\s*\{[\s\S]{0,220}?repo,[\s\S]{0,220}?file,[\s\S]{0,220}?diff,[\s\S]{0,220}?selections,[\s\S]{0,220}?reverse:\s*staged/.test(APP));
check('the selected-line action stays above the scrolling diff',
  HTML.includes('id="diff-line-actions"') && /\.diff-line-actions\s*\{[^}]*position:\s*sticky/.test(CSS));
check('line selection is disabled for non-unified full/new/deleted previews',
  /clearDiffLineSelection\(true\)/.test(APP) &&
  /if \(diffFullMode && !isUntrackedRow\) return renderFullFile/.test(APP) &&
  /new file mode\|deleted file mode\|Binary files/.test(APP));

console.log('\n[renderer: discard undo]');
check('Discard offers the undo token through a toast action',
  /undoToken[\s\S]{0,260}?run:\s*\(\)\s*=>\s*undoDiscard/.test(APP) &&
  /git:undoDiscard/.test(APP) && /className = 'toast-action hidden'/.test(APP));
check('Discard confirmation describes the recovery window',
  /'discard\.confirm':\s*'[^']*[Uu]ndo[^']*'/.test(fs.readFileSync(path.join(R, 'i18n.js'), 'utf8')) &&
  !/'discard\.confirm':\s*'[^']*(?:cannot be undone|необратим)[^']*'/i.test(fs.readFileSync(path.join(R, 'i18n.js'), 'utf8')));

console.log('\n[renderer: Team Radar / Conflict Forecast]');
check('Team Radar loads only on explicit open or Refresh',
  (APP.match(/invoke\('repos:radar'/g) || []).length === 1 &&
  /if \(isRadar\)[\s\S]{0,180}?loadTeamRadar\(false\)/.test(APP) &&
  /radar-refresh'\)\.onclick\s*=\s*\(\)\s*=>\s*\{\s*loadTeamRadar\(true\)/.test(APP));
check('Team Radar owns no polling interval',
  !/function loadTeamRadar[\s\S]*?setInterval/.test(APP.slice(APP.indexOf('function loadTeamRadar'), APP.indexOf('/**\n * The repository to re-open', APP.indexOf('function loadTeamRadar')))));
check('Team Radar cards navigate through the normal repository switch',
  /state\.repos[\s\S]{0,180}?item\.path === repo\.path[\s\S]{0,180}?selectRepo\(target\)/.test(APP));
check('Conflict Forecast is cached per repository and invoked outside renderCoord',
  /const forecastCache = new Map\(\)/.test(APP) &&
  (APP.match(/invoke\('repo:forecast'/g) || []).length === 1 &&
  /function ensureConflictForecast[\s\S]{0,700}?forecastCache\.has\(repo\)/.test(APP) &&
  !/async function renderCoord[\s\S]{0,700}?repo:forecast/.test(APP));
check('Forecast runs only when its section is opened, and on explicit Analyze',
  /if \(\$\('forecast-section'\)\.open\) ensureConflictForecast\(\)/.test(APP) &&
  /forecast-refresh'\)\.onclick[\s\S]{0,100}?ensureConflictForecast\(true\)/.test(APP));

console.log('\n[renderer: safe hand-off receive]');
check('an incoming hand-off is previewed before it can be received',
  /invoke\('lock:handoffPreview',\s*\{\s*repo,\s*path:\s*item\.path,\s*blob:\s*item\.blob\s*\}\)/.test(APP) &&
  HTML.includes('id="handoff-receive-modal"'));
check('receive is guarded by the exact blob seen in preview',
  /invoke\('lock:receive',[\s\S]{0,320}?expectedLocalBlob:\s*preview\.localBlob/.test(APP));
check('overwrite confirmation is conditional, not shown for a safe receive',
  /if \(preview\.needsConfirmation\)\s*\{[\s\S]{0,260}?confirmDialog/.test(APP) &&
  /force:\s*preview\.needsConfirmation === true/.test(APP));
check('received bytes offer a tokenized Undo action',
  /undoToken[\s\S]{0,220}?run:\s*\(\)\s*=>\s*undoReceivedHandoff/.test(APP) &&
  /invoke\('lock:undoReceive',\s*\{\s*repo,\s*undoToken\s*\}\)/.test(APP));
check('sender copy explains the file and lock transfer',
  HTML.includes('data-i18n="handoff.transferSummary"') &&
  /lock:handoffSend/.test(APP) &&
  !/ho-deliver|ui\.handOffWhenDone|tip\.handoffSend/.test(APP + HTML));

// ---- one handler per element property ----
// oninput/onclick are PROPERTIES, not listener lists: assigning twice keeps only the last,
// and the first silently never runs. That is how the branch-name space rule was written,
// shipped, and did nothing - with no error anywhere to notice.
{
  const dupes = [];
  const seen = new Map();
  const re = /\$\('([a-z0-9-]+)'\)\.(on[a-z]+)\s*=/gi;
  let m;
  while ((m = re.exec(APP))) {
    const key = `${m[1]}.${m[2]}`;
    const line = APP.slice(0, m.index).split('\n').length;
    if (seen.has(key)) dupes.push(`${key} (lines ${seen.get(key)} and ${line})`);
    else seen.set(key, line);
  }
  check('no element handler is assigned twice', dupes.length === 0, dupes.slice(0, 3).join(' | '));
}

// ---- the markup still nests ----
// Deleting a whole view by slicing between two markers is easy to get wrong by one closing
// tag, and the result is not a crash: the browser silently reparents everything after the
// mistake. That is how the Settings footer disappeared and a stray "Protected branches"
// heading turned up under the commit box - with every other check in this file passing,
// because ids still existed and CSS still resolved.
{
  const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
    'link', 'meta', 'param', 'source', 'track', 'wbr', '!doctype']);
  const stack = [];
  const problems = [];
  const tagRe = /<(\/?)([a-zA-Z!][a-zA-Z0-9-]*)\b[^>]*?(\/?)>/g;
  const withoutComments = HTML.replace(/<!--[\s\S]*?-->/g, '');
  let t;
  while ((t = tagRe.exec(withoutComments))) {
    const [, closing, rawName, selfClose] = t;
    const name = rawName.toLowerCase();
    if (VOID.has(name) || selfClose) continue;
    if (!closing) { stack.push(name); continue; }
    if (!stack.length) { problems.push(`</${name}> with nothing open`); continue; }
    const open = stack.pop();
    if (open !== name) problems.push(`</${name}> closes <${open}>`);
  }
  for (const left of stack) problems.push(`<${left}> never closed`);
  check('every tag in index.html closes the one it opened', problems.length === 0, problems.slice(0, 4).join(' | '));
}

// ---- attributes that end where they were not meant to ----
// A double quote inside a double-quoted attribute closes it, and the browser turns the
// rest of the sentence into attribute names. There is no error anywhere: the tooltip just
// stops mid-word ("It never blocks on error, and ") and the tail vanishes. Nothing about
// reading the source makes that visible, so it has to be checked.
{
  const bad = [];
  const re = /\s(title|placeholder|alt|aria-label)="([^"]*)"/g;
  let m;
  while ((m = re.exec(HTML))) {
    const next = HTML.slice(re.lastIndex, re.lastIndex + 1);
    // A well-formed attribute is followed by whitespace, the end of the tag, or a slash.
    if (!/[\s/>]/.test(next)) bad.push(`${m[1]}="…${m[2].slice(-40)}" then ${JSON.stringify(HTML.slice(re.lastIndex, re.lastIndex + 30))}`);
  }
  check('no attribute is cut short by a quote inside it', bad.length === 0, bad.join(' | '));
}


// ---- the commit graph draws what the history actually is ------------------
//
// Both functions are lifted out of the renderer source and run on their own: they are
// pure (commits in, lanes and SVG out) and need no DOM, so the drawing can be checked
// against a history whose shape is known exactly.
(() => {
  const src = fs.readFileSync(path.join(R, 'app.js'), 'utf8');
  const grab = (name, endMark) => {
    const start = src.indexOf('function ' + name + '(');
    if (start < 0) throw new Error('missing ' + name);
    return src.slice(start, src.indexOf(endMark, start));
  };
  const api = new Function(
    'const LANE_COLORS = ' + (src.match(/const LANE_COLORS = (\[[^\]]*\]);/) || [])[1] + ';' +
    'const ROW_H = 26, LANE_W = 14;' +
    grab('computeGraph', '\nfunction rowGraphSVG') +
    grab('rowGraphSVG', '\nconst isHeadRef') +
    'return { computeGraph, rowGraphSVG };'
  )();

  // dev, with one feature branch cut from it and merged back:
  //   M   merge (dev)      parents: D2, F1
  //   D2  dev commit       parents: D1
  //   F1  feature tip      parents: D1     <- forked here
  //   D1  dev commit       parents: D0
  const commits = [
    { sha: 'M', parents: ['D2', 'F1'] },
    { sha: 'D2', parents: ['D1'] },
    { sha: 'F1', parents: ['D1'] },
    { sha: 'D1', parents: ['D0'] },
    { sha: 'D0', parents: [] },
  ];
  const { rows, maxLanes } = api.computeGraph(commits);

  check('the graph keeps one row per commit', rows.length === 5, String(rows.length));
  check('a merge opens a second lane and no more', maxLanes === 2, String(maxLanes));

  // Where each line ends up on the page.
  const svgOf = (i) => api.rowGraphSVG(rows[i], maxLanes);
  const endsAt = (svg, lane) => svg.indexOf(' ' + (lane * 14 + 7) + ' 26') >= 0;

  // The fork: F1 hangs off D1, which by then lives in the main lane. Before this the
  // line simply stopped at F1 - a branch that appeared out of nowhere and ran into dev.
  const f1 = rows[2];
  check('the branch point is drawn, not left hanging',
    endsAt(svgOf(2), f1.bottom.indexOf('D1')) && f1.bottom.indexOf('D1') !== f1.node,
    JSON.stringify({ node: f1.node, bottom: f1.bottom }));

  check('the merge draws a line into the lane it merges from',
    svgOf(0).split('<path').length - 1 >= 2, svgOf(0));

  // Colour belongs to the line. Two lines alive at once must never share one, and a
  // line must not change colour between the row it opens and the row it closes.
  let clash = 0;
  let flips = 0;
  const colourOf = new Map();
  for (const g of rows) {
    const seen = new Map();
    g.bottom.forEach((sha, k) => {
      if (!sha) return;
      const c = g.bottomColor[k];
      if (seen.has(c) && seen.get(c) !== sha) clash++;
      seen.set(c, sha);
      const prev = colourOf.get(sha);
      if (prev != null && prev !== c) flips++;
      colourOf.set(sha, c);
    });
  }
  check('two lines alive at the same time never share a colour', clash === 0, String(clash));
  check('a line keeps its colour from end to end', flips === 0, String(flips));

  // A column freed by one branch and refilled by another must not come back wearing
  // the same colour - that is what made a line look like it stopped and restarted.
  const reuse = [
    { sha: 'A', parents: ['B'] },
    { sha: 'B', parents: [] },
    { sha: 'C', parents: ['D'] },   // unrelated line, takes the freed column
    { sha: 'D', parents: [] },
  ];
  const r2 = api.computeGraph(reuse).rows;
  const firstLine = r2[0].nodeColor;
  const secondLine = r2[2].nodeColor;
  check('a reused column starts a new colour, not the old one',
    firstLine !== secondLine, JSON.stringify({ first: firstLine, second: secondLine }));

  // A commit whose parents are outside the loaded window must still draw.
  const cut = api.computeGraph([{ sha: 'X', parents: ['gone'] }]).rows[0];
  check('a parent outside the window does not break the row',
    cut && cut.node === 0 && typeof api.rowGraphSVG(cut, 1) === 'string',
    JSON.stringify(cut));
})();

// ── Somebody else's lines, on the row and in the diff ──────────────────────────────────
// The row version was seventeen numbers wide and pushed the buttons off the panel. The diff
// version is the one that matters: a badge saying "lines 29-232" does not tell you whether
// YOUR change is one of them, which is the only question worth asking before you keep typing.
console.log('\n[renderer: claimed lines]');
(() => {
  const src = /function fmtRegionsShort\([\s\S]*?\n}/.exec(APP);
  const cm = /function claimMatcher\([\s\S]*?\n}/.exec(APP);
  if (!src || !cm) { check('the range helpers are present', false, 'not found in app.js'); return; }
  // eslint-disable-next-line no-new-func
  const api = new Function(`${src[0]}\n${cm[0]}\nreturn { fmtRegionsShort, claimMatcher };`)();

  check('one range is written out in full',
    api.fmtRegionsShort([{ s: 29, e: 41 }]) === '29-41', api.fmtRegionsShort([{ s: 29, e: 41 }]));
  check('a single line loses the dash',
    api.fmtRegionsShort([{ s: 43, e: 43 }]) === '43', api.fmtRegionsShort([{ s: 43, e: 43 }]));
  // The real case from the screenshot: eleven ranges, which used to be printed one by one.
  const many = [
    { s: 29, e: 41 }, { s: 43, e: 43 }, { s: 86, e: 86 }, { s: 167, e: 177 }, { s: 184, e: 184 },
    { s: 210, e: 217 }, { s: 218, e: 218 }, { s: 221, e: 221 }, { s: 223, e: 227 }, { s: 229, e: 232 },
  ];
  const short = api.fmtRegionsShort(many);
  check('many ranges become a span and a count', short === '29-232 (10)', short);
  check('...which is short enough to sit on a row', short.length <= 14, String(short.length));
  check('a whole-file claim says so', api.fmtRegionsShort([{ s: 1, e: 1e9 }]) === 'whole',
    api.fmtRegionsShort([{ s: 1, e: 1e9 }]));
  check('no claim, nothing said', api.fmtRegionsShort([]) === '', 'empty');

  const held = api.claimMatcher({ regions: [{ s: 10, e: 20 }, { s: 40, e: 40 }] });
  check('a line inside their claim is theirs', held(15) === true, 'inside');
  check('the edges count', held(10) === true && held(20) === true, 'boundaries');
  check('a line outside is not', held(9) === false && held(21) === false, 'outside');
  check('a one-line claim matches exactly', held(40) === true && held(41) === false, 'single');
  check('an unknown line is not a collision', held(null) === false, 'null');
  check('a whole-file claim covers everything',
    api.claimMatcher({ regions: [{ s: 1, e: 1e9 }] })(99999) === true, 'whole');
  check('nobody holding anything needs no matcher',
    api.claimMatcher({ regions: [] }) === null && api.claimMatcher(null) === null, 'none');
})();

// The collision colour has to exist in BOTH themes. A variable defined only in the dark block
// renders as nothing in the light one - the warning would be there and invisible.
console.log('\n[renderer: collision colours]');
{
  const dark = /:root\s*\{([\s\S]*?)\}/.exec(CSS);
  const light = /:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/.exec(CSS);
  for (const v of ['--clash-edge', '--clash-bg', '--clash-text']) {
    check(`${v} is defined for the dark theme`, !!dark && CSS.includes(v + ':'), 'missing');
    check(`${v} is defined for the light theme`, !!light && light[1].includes(v + ':'), 'missing');
  }
  check('a changed line inside a claim is styled', /\.ln\.clash\s*\{/.test(CSS), 'no .ln.clash');
  check('a claimed line you did not touch is marked more quietly',
    /\.ln\.claimed\s*\{/.test(CSS), 'no .ln.claimed');
  check('the warning above the diff is styled', /\.clash-note\s*\{/.test(CSS), 'no .clash-note');
  check('the row badge cannot run past the panel',
    /\.lockbadge\s*\{[^}]*max-width/.test(CSS), 'no max-width on .lockbadge');
}

// ── Every key the interface asks for exists, in both languages ─────────────────────────────
// A missing key does not throw: it renders as the key itself, or as English inside a Russian
// window. Both read as damage and neither shows up in any other check here.
console.log('\n[renderer: translations]');
{
  const prev = global.window;
  global.window = {};
  // eslint-disable-next-line global-require
  delete require.cache[require.resolve(path.join(R, 'i18n.js'))];
  require(path.join(R, 'i18n.js'));
  const B = global.window.i18n.BUNDLES;
  global.window = prev;
  const used = [...new Set([...APP.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)].map((m) => m[1]))];
  const markup = [...new Set([...HTML.matchAll(/data-i18n(?:-(?:title|placeholder|html|aria-label))?="([^"]+)"/g)].map((m) => m[1]))];
  const all = [...new Set([...used, ...markup])];
  const missEn = all.filter((k) => !B.en[k]);
  const missRu = all.filter((k) => !B.ru[k]);
  check(`every key the code asks for exists in English (${all.length} keys)`,
    missEn.length === 0, missEn.slice(0, 8).join(', '));
  check('every key the code asks for exists in Russian',
    missRu.length === 0, missRu.slice(0, 8).join(', '));
  const lfsSource=fs.readFileSync(path.join(__dirname,'../src/main/git-large-files.js'),'utf8');
  const pushKeys=[...new Set([...lfsSource.matchAll(/'(LFS_[A-Z_]+)'/g)].map(x=>'push.'+x[1])),
    ...['large','lfsQuota','behind','auth','protected','rejected','failed'].map(x=>'push.failure.'+x)];
  check('every dynamic LFS and Push diagnosis is translated',pushKeys.every(k=>B.en[k]&&B.ru[k]),pushKeys.filter(k=>!B.en[k]||!B.ru[k]).join(', '));
  // These keys are assembled from backend enum values at runtime, so the static t('key')
  // scan above cannot see them. Keep the contract explicit here.
  const forecastKinds = ['gitConflict', 'incomingLocal', 'incomingBranch', 'unityPairClaim',
    'incomingHandoffOverwrite', 'wholeClaimLocal', 'wholeClaimBranch', 'lineOverlap',
    'sameFileLines', 'branchLines', 'unknown'];
  const dynamic = [
    ...['working','committed','reserved','published','pending'].map(x => `coord.phase.${x}`),
    ...['critical', 'high', 'medium', 'low'].map((x) => `forecast.level.${x}`),
    ...forecastKinds.flatMap((x) => [`forecast.kind.${x}`, `forecast.detail.${x}`]),
    ...['modified', 'untracked', 'deleted', 'clean', 'missing', 'identical', 'unknown']
      .map((x) => `handoff.localState.${x}`),
  ];
  check('dynamic Forecast and hand-off enums are translated in both languages',
    dynamic.every((key) => B.en[key] && B.ru[key]), dynamic.filter((key) => !B.en[key] || !B.ru[key]).join(', '));

  // Update events overwrite the static data-i18n labels after the window is open. Those
  // strings therefore need an explicit contract: merely translating the HTML title does
  // not stop update:available or update:progress from replacing it with English again.
  const updateKeys = [
    'wn.loading', 'wn.none', 'wn.speedBand',
    'upd.availableTitle', 'upd.version', 'upd.availableText',
    'upd.downloadingTitle', 'upd.downloadingText', 'upd.downloadedTitle',
    'upd.finishing', 'upd.installingTitle', 'upd.restarting',
    'upd.finishingButton', 'upd.waiting', 'upd.restartNow',
    'upd.autoUnavailable', 'upd.checked', 'upd.lastDownload', 'upd.lastError',
    'upd.justNow', 'upd.minutesAgo', 'upd.hoursAgo', 'upd.daysAgo',
    'upd.checking', 'upd.checkStartFailed', 'upd.autoOff', 'upd.availableVersion',
    'upd.couldNotCheck', 'upd.checkIncomplete', 'upd.latest',
    'upd.errorComponentUnavailable', 'upd.errorTokenMissing', 'upd.errorDeclined',
    'upd.transferOf', 'upd.transferFull',
  ];
  check('every dynamic update string exists in both languages',
    updateKeys.every((key) => B.en[key] && B.ru[key]),
    updateKeys.filter((key) => !B.en[key] || !B.ru[key]).join(', '));
  check('the Russian update strings are authored in Russian rather than falling back',
    updateKeys.every((key) => /[А-Яа-яЁё]/.test(B.ru[key])),
    updateKeys.filter((key) => !/[А-Яа-яЁё]/.test(B.ru[key] || '')).join(', '));

  const whatsNewCode = APP.slice(APP.indexOf('async function openWhatsNew'), APP.indexOf('function closeWhatsNew'));
  const updateCode = APP.slice(APP.indexOf('function wireUpdates'), APP.indexOf('/** Last few updater log lines'));
  const lifecycleKeys = [
    'upd.availableTitle', 'upd.version', 'upd.availableText',
    'upd.downloadingTitle', 'upd.downloadingText', 'upd.downloadedTitle',
    'upd.finishing', 'upd.installingTitle', 'upd.restarting',
    'upd.finishingButton', 'upd.waiting', 'upd.restartNow', 'ui.downloadInstall',
  ];
  check('What\'s new routes its loading, empty and optimisation labels through i18n',
    ['wn.loading', 'wn.none', 'wn.speedBand'].every((key) => whatsNewCode.includes(`t('${key}')`)),
    whatsNewCode.slice(0, 120));
  check('every update-dialog lifecycle label is routed through i18n',
    lifecycleKeys.every((key) => updateCode.includes(`t('${key}'`)),
    lifecycleKeys.filter((key) => !updateCode.includes(`t('${key}'`)).join(', '));
  check('the Russian update dialog selects releaseNotesRu and falls back to English',
    /getLanguage\(\)\s*===\s*'ru'[\s\S]{0,180}?releaseNotesRu[\s\S]{0,180}?:[\s\S]{0,80}?releaseNotes/.test(updateCode));
  check('the update-note formatter accepts both localized feed headers',
    /Изменения:[^\n]*\|[^\n]*Changes:|Changes:[^\n]*\|[^\n]*Изменения:/.test(APP));

  // Main replays updater state as soon as a reopened window finishes loading. Settings
  // arrive over a separate async IPC call, so every replayable event must cross the same
  // barrier before its first paint. Guarding only `available` still lets progress or a
  // completed download flash the default English strings and can reorder dialog states.
  const replayableUpdateEvents = ['update:available', 'update:progress', 'update:downloaded', 'update:waiting'];
  const waitsForSettingsFirst = (event) => {
    const quoted = event.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const trivia = '(?:\\s|\\/\\/[^\\n]*(?:\\n|$)|\\/\\*[\\s\\S]*?\\*\\/)*';
    return new RegExp(
      "window\\.api\\.on\\('" + quoted + "',\\s*async\\s*\\([^)]*\\)\\s*=>\\s*\\{" +
      trivia + 'await\\s+appSettingsReady\\s*;'
    ).test(updateCode);
  };
  const unguardedUpdateEvents = replayableUpdateEvents.filter((event) => !waitsForSettingsFirst(event));
  check('every replayable updater event waits for persisted settings before painting',
    /appSettingsReady\s*=\s*loadAppSettings\(\)/.test(APP) && unguardedUpdateEvents.length === 0,
    unguardedUpdateEvents.join(', '));

  // send() deliberately drops live updater events while the renderer is loading: its
  // subscriptions do not exist yet, so delivery would be timing-dependent. That is safe
  // only while createWindow() replays the latest monotonic state after did-finish-load.
  const updaterSendCode = UPDATER.slice(UPDATER.indexOf('function send('), UPDATER.indexOf('/**', UPDATER.indexOf('function send(')));
  const updaterReplayCode = UPDATER.slice(UPDATER.indexOf('function replay('), UPDATER.indexOf('function init(', UPDATER.indexOf('function replay(')));
  check('updater suppresses live events during load and replays state after the renderer subscribes',
    /webContents\.isLoading\(\)\)\s*return;[\s\S]*webContents\.send\(channel,\s*payload\)/.test(updaterSendCode) &&
    /webContents\.once\('did-finish-load',[\s\S]{0,180}?updater\.replay\(\)/.test(MAIN) &&
    /send\('update:downloaded',[\s\S]*send\('update:available'/.test(updaterReplayCode));

  const updateErrorCode = APP.slice(APP.indexOf('function updateErrorText('), APP.indexOf('/** Translate the human part', APP.indexOf('function updateErrorText(')));
  const internalUpdateErrors = [
    ['electron-updater is not available in this build', 'upd.errorComponentUnavailable'],
    ['this build was made without an update token', 'upd.errorTokenMissing'],
    ['the updater declined to run (is this a packaged build?)', 'upd.errorDeclined'],
  ];
  const unmappedUpdateErrors = internalUpdateErrors.filter(([message, key]) =>
    !updateErrorCode.includes(`'${message}': '${key}'`) || !B.en[key] || !B.ru[key]);
  check('three internal English updater errors are translated before they reach the UI',
    unmappedUpdateErrors.length === 0 && /return\s+t\(known\[st\.lastError\]\)/.test(updateErrorCode),
    unmappedUpdateErrors.map(([message]) => message).join(', '));

  const updateTransferCode = APP.slice(APP.indexOf('function updateTransferText('), APP.indexOf('function updateAgo(', APP.indexOf('function updateTransferText(')));
  check('measured and full-download transfer diagnostics go through dedicated i18n keys',
    /full download \(no usable diff\)'\)\s*return t\('upd\.transferFull'\)/.test(updateTransferCode) &&
    /t\('upd\.transferOf',\s*\{\s*part:\s*measured\[1\],\s*total:\s*measured\[2\],\s*percent:\s*measured\[3\]\s*\}\)/.test(updateTransferCode) &&
    /t\('upd\.lastDownload',\s*\{\s*transfer:\s*updateTransferText\(st\.transfer\)\s*\}\)/.test(APP));

  // releaseNotesRu crosses three independent boundaries: YAML generation, the updater
  // event payload and renderer locale selection. Static checks complement the parser
  // fixture in services-updates.test so a refactor cannot silently drop it at either hand-off.
  check('the release pipeline writes and verifies a Russian notes field',
    /compactNotes\(md,\s*version,\s*'ru'\)/.test(SHIP) &&
    /yamlBlock\('releaseNotesRu',\s*shortNotesRu\)/.test(SHIP) &&
    /readBlock\('releaseNotesRu'\)/.test(SHIP));
  check('the updater forwards releaseNotesRu in update:available',
    /releaseNotesRu:\s*info\.releaseNotesRu\s*\|\|\s*''/.test(UPDATER) &&
    /send\('update:available',\s*state\.available\)/.test(UPDATER));
  // A key written twice in one bundle is not an error in JavaScript - the later wins, in
  // silence. Found exactly that way: a Russian string had been pasted into the English block
  // directly under its English twin, so the English window showed Russian and the Russian
  // bundle had no entry at all. Both halves passed every check that existed.
  {
    const I18N = fs.readFileSync(path.join(R, 'i18n.js'), 'utf8');
    const blocks = { en: /\n  en: \{([\s\S]*?)\n  \},/.exec(I18N), ru: /\n  ru: \{([\s\S]*?)\n  \},/.exec(I18N) };
    for (const [lang, m] of Object.entries(blocks)) {
      if (!m) { check(`the ${lang} bundle can be read`, false, 'not found'); continue; }
      const seen = new Map();
      const dupes = [];
      for (const k of m[1].matchAll(/^\s*'([^']+)':/gm)) {
        if (seen.has(k[1])) dupes.push(k[1]);
        else seen.set(k[1], true);
      }
      check(`no key is written twice in the ${lang} bundle`, dupes.length === 0, dupes.slice(0, 6).join(', '));
    }
  }

  // A placeholder present on one side and not the other silently drops the value.
  const slotty = all.filter((k) => B.en[k] && B.ru[k] && /\{[a-z]+\}/.test(B.en[k]));
  const mismatched = slotty.filter((k) => {
    const slots = (s) => (String(s).match(/\{[a-z]+\}/g) || []).sort().join(',');
    return slots(B.en[k]) !== slots(B.ru[k]);
  });
  check('a placeholder in one language is in the other too',
    mismatched.length === 0, mismatched.slice(0, 6).join(', '));
}

// Both languages, or the warning reads as a raw key on one of them.
console.log('\n[renderer: warning text]');
{
  const I18N = fs.readFileSync(path.join(R, 'i18n.js'), 'utf8');
  const hits = (I18N.match(/'diff\.clash'/g) || []).length;
  check('the collision warning is written in both languages', hits === 2, String(hits));
  for (const slot of ['{n}', '{who}', '{where}']) {
    const both = (I18N.match(new RegExp(slot.replace(/[{}]/g, '\\$&'), 'g')) || []).length;
    check(`both languages carry ${slot}`, both >= 2, String(both));
  }
}
console.log(`\n${FAIL ? 'FAILURES:\n  ' + fails.join('\n  ') + '\n' : ''}` +
  `${FAIL ? 'FAILED' : 'ALL PASS'}: ${PASS} passed, ${FAIL} failed`);
process.exit(FAIL ? 1 : 0);
