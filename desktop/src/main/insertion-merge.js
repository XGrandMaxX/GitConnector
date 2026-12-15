'use strict';

/**
 * Both sides of a C# conflict only ADDED lines to the common base, and nothing either side
 * removed or changed. Git still stops when the additions touch the same spot - typically two
 * new methods appended after the same member - although the answer is to keep both.
 *
 * Each side is diffed against the base on its own. Only pure insertions qualify: one changed
 * or removed base line anywhere in the file and the conflict stays with the person. Every
 * insertion is placed at its own base position, "mine" before "server" at a shared position;
 * each block is a complete sequence of members at that position, so the result is the base
 * with both sets of members added. Blocks that do not balance their braces, or two sides that
 * declare the same member name, are refused: that is a real conflict, not two additions.
 */

const MODIFIERS = '(?:public|private|protected|internal|static|override|virtual|async|readonly|sealed|abstract|new|extern|unsafe|const|event|partial|required|volatile)';
const MEMBER = new RegExp('^\\s*(?:\\[[^\\]]*\\]\\s*)*(?:' + MODIFIERS + '\\s+)+(?:[\\w.<>\\[\\],?()]+\\s+)*?(\\w+)\\s*(?:<[^>]*>)?\\s*(\\(|=>|=|;|\\{)');

/** Pure insertions of a `git diff -U0` between base and one side: Map(baseLine -> lines). */
function insertionsOf(diffText) {
  const out = new Map();
  let current = null;
  for (const line of String(diffText || '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (hunk) {
      if ((hunk[2] === undefined ? 1 : Number(hunk[2])) !== 0) return null; // a base line changed
      const at = Number(hunk[1]);
      if (!out.has(at)) out.set(at, []);
      current = out.get(at);
      continue;
    }
    if (!current) continue; // diff headers
    if (line.startsWith('+')) current.push(line.slice(1));
    else if (line.startsWith('-')) return null;
    // "\ No newline at end of file" and blank trailers carry no content.
  }
  return out;
}

/** Strings, chars and comments removed, so braces and names inside them do not count. */
function code(line) {
  return line.replace(/@?"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/\/\/.*$/, '');
}

function balanced(lines) {
  let depth = 0, comment = false;
  for (const raw of lines) {
    let text = code(raw);
    if (comment) { const end = text.indexOf('*/'); if (end < 0) continue; text = text.slice(end + 2); comment = false; }
    text = text.replace(/\/\*.*?\*\//g, '');
    const open = text.indexOf('/*');
    if (open >= 0) { text = text.slice(0, open); comment = true; }
    for (const ch of text) {
      if (ch === '{') depth++;
      else if (ch === '}' && --depth < 0) return false;
    }
  }
  return depth === 0 && !comment;
}

function memberNames(lines) {
  const names = [];
  for (const line of lines) {
    const match = MEMBER.exec(code(line));
    if (match) names.push(match[1]);
  }
  return names;
}

/**
 * @param {string} base   stage 1 text
 * @param {string} mineDiff   `git diff -U0 base mine`
 * @param {string} serverDiff `git diff -U0 base server`
 * @returns {{ok:true, text:string, mine:string[], server:string[]} | {ok:false, reason:string}}
 */
function mergeInsertions(base, mineDiff, serverDiff) {
  const mine = insertionsOf(mineDiff), server = insertionsOf(serverDiff);
  if (!mine || !server) return { ok: false, reason: 'changed-lines' };
  if (!mine.size || !server.size) return { ok: false, reason: 'one-sided' };
  for (const blocks of [mine, server]) {
    for (const lines of blocks.values()) if (!balanced(lines)) return { ok: false, reason: 'partial-member' };
  }
  const mineNames = [...mine.values()].flatMap(memberNames);
  const serverNames = [...server.values()].flatMap(memberNames);
  if (!mineNames.length || !serverNames.length) return { ok: false, reason: 'no-members' };
  const text = String(base);
  const trailing = text.endsWith('\n');
  const lines = text.split('\n');
  if (trailing) lines.pop();
  const existing = new Set(memberNames(lines));
  const added = [...mineNames, ...serverNames];
  if (new Set(added).size !== added.length || added.some((name) => existing.has(name))) {
    return { ok: false, reason: 'same-member' };
  }
  const out = [];
  const place = (at) => {
    for (const block of [mine.get(at), server.get(at)]) if (block) out.push(...block);
  };
  place(0);
  for (let i = 0; i < lines.length; i++) { out.push(lines[i]); place(i + 1); }
  for (const at of [...mine.keys(), ...server.keys()]) if (at > lines.length) return { ok: false, reason: 'changed-lines' };
  return { ok: true, text: out.join('\n') + (trailing ? '\n' : ''), mine: mineNames, server: serverNames };
}

module.exports = { mergeInsertions, insertionsOf, memberNames };
