'use strict';

/**
 * Turn one section of RELEASE_NOTES.md into the short list the update dialog shows.
 *
 * The file is written for whoever decides whether to restart now: full sentences, the
 * reasoning, the measurements. That is the right shape for a changelog and the wrong
 * shape for a dialog, where nobody reads past a few lines. So the dialog gets the lead
 * of each bullet - the part I already write in bold - and nothing else.
 *
 * Typographic characters are flattened on the way out. An em-dash, a curly quote or an
 * ellipsis glyph renders differently across fonts and reads as machine-written padding;
 * plain ASCII punctuation does not.
 */

const MAX_CHARS = 300;
const MAX_ITEMS = 6;

/** Flatten anything that is not plain punctuation. */
function plain(s) {
  return String(s)
    .replace(/[—–―−]/g, '-')   // em/en dash, horizontal bar, minus
    .replace(/[‘’‛]/g, "'")          // curly single quotes
    .replace(/[“”„«»]/g, '"') // curly + guillemet doubles
    .replace(/…/g, '...')                      // ellipsis glyph
    .replace(/ /g, ' ')                        // non-breaking space
    .replace(/[•·]/g, '-')                // bullet, middot
    .replace(/\s+/g, ' ')
    .trim();
}

/** The raw body of "## <version>" up to the next "## ". */
function sectionFor(markdown, version) {
  const text = String(markdown || '');
  const head = `## ${version}`;
  const at = text.indexOf(head);
  if (at < 0) return '';
  const rest = text.slice(at + head.length);
  const next = rest.indexOf('\n## ');
  return next >= 0 ? rest.slice(0, next) : rest;
}

/**
 * The one-line summary of a bullet: its bold lead if it has one, else its first
 * sentence. Everything I write follows "- **What changed.** Why, and how I know."
 */
function leadOf(bullet) {
  const bold = /\*\*(.+?)\*\*/s.exec(bullet);
  let lead = bold ? bold[1] : bullet;
  lead = plain(lead.replace(/`/g, '').replace(/\*\*/g, ''));
  if (!bold) {
    const stop = lead.search(/[.:!?](\s|$)/);
    if (stop > 0) lead = lead.slice(0, stop);
  }
  return lead.replace(/[.\s]+$/, '');
}

/**
 * The English list for the dialog, taken from the "<!-- en ... -->" block that each
 * version's section carries.
 *
 * The app is in English; RELEASE_NOTES.md is in Russian because it is written for the
 * person running the release. Rather than translate prose at build time - which is how
 * you end up shipping a machine translation of your own changelog - each section states
 * its own short English list, right next to the long Russian one so the two cannot drift
 * apart unnoticed.
 */
function englishBlock(markdown, version) {
  const body = sectionFor(markdown, version);
  const m = /<!--\s*en\s*([\s\S]*?)-->/.exec(body);
  return m ? m[1] : '';
}

/**
 * @param {string} markdown  the whole RELEASE_NOTES.md
 * @param {string} version   e.g. "0.6.2"
 * @returns {string} "Changes:\n-item\n-item", at most MAX_CHARS characters, or ''
 */
function compactNotes(markdown, version) {
  const body = englishBlock(markdown, version);
  if (!body) return '';

  // Top-level bullets only: an indented one is a sub-point of the bullet above it.
  const bullets = [];
  let current = null;
  for (const line of body.split('\n')) {
    if (/^- /.test(line)) {
      if (current) bullets.push(current);
      current = line.replace(/^- /, '');
    } else if (current !== null && /^\s{2,}\S/.test(line)) {
      current += ' ' + line.trim();
    } else if (/^\s*$/.test(line) && current) {
      bullets.push(current);
      current = null;
    }
  }
  if (current) bullets.push(current);

  const items = bullets.map(leadOf).filter(Boolean).slice(0, MAX_ITEMS);
  if (!items.length) return '';

  const header = 'Changes:';
  const out = [];
  let used = header.length;
  for (const it of items) {
    const line = '-' + it;
    // Stop at the limit rather than cutting a line in half: a truncated sentence reads
    // as a bug in the app, not as a shortened list.
    if (used + 1 + line.length > MAX_CHARS) break;
    out.push(line);
    used += 1 + line.length;
  }
  if (!out.length) {
    // One very long first item: keep it, trimmed at a word boundary.
    const room = MAX_CHARS - header.length - 2;
    const first = items[0].slice(0, room);
    out.push('-' + first.slice(0, Math.max(first.lastIndexOf(' '), 20)).trim());
  }
  return [header, ...out].join('\n');
}

module.exports = { compactNotes, sectionFor, englishBlock, leadOf, plain, MAX_CHARS };
