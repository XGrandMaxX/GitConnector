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
const APP = fs.readFileSync(path.join(R, 'app.js'), 'utf8');
const HTML = fs.readFileSync(path.join(R, 'index.html'), 'utf8');
// Comments are stripped first: a note like `/* darker than --red: 4.5:1 */` otherwise
// parses as a declaration and swallows the real one that follows it.
const CSS = fs.readFileSync(path.join(R, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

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

console.log(`\n${FAIL ? 'FAILURES:\n  ' + fails.join('\n  ') + '\n' : ''}` +
  `${FAIL ? 'FAILED' : 'ALL PASS'}: ${PASS} passed, ${FAIL} failed`);
process.exit(FAIL ? 1 : 0);
