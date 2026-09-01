'use strict';

/**
 * Turn one section of RELEASE_NOTES.md into the short list the update dialog shows.
 *
 * The file is written for whoever decides whether to restart now: full sentences, the
 * reasoning, the measurements. That is the right shape for a changelog and the wrong
 * shape for a dialog, where nobody reads past a few lines. So the dialog gets the lead
 * of each bullet - the part written in bold - and nothing else.
 *
 * Typographic characters are flattened on the way out. An em-dash, a curly quote or an
 * ellipsis glyph renders differently across fonts and reads as machine-written padding;
 * plain ASCII punctuation does not.
 */

const MAX_CHARS = 300;
const MAX_ITEMS = 6;

/** Does a compact authored lead contain enough Russian to be a real translation? */
function readsRussianSummary(s) {
  const cyr = (String(s).match(/[Ѐ-ӿ]/g) || []).length;
  const lat = (String(s).match(/[A-Za-z]/g) || []).length;
  // Technical product names may stay Latin, but a pure English copy must never pass.
  return cyr >= 5 && cyr > (cyr + lat) * 0.25;
}

/** Stronger inverse check for EN leads, which may legitimately quote a Russian UI label. */
function readsPredominantlyRussianSummary(s) {
  const cyr = (String(s).match(/[Ѐ-ӿ]/g) || []).length;
  const lat = (String(s).match(/[A-Za-z]/g) || []).length;
  return cyr >= 5 && cyr > (cyr + lat) * 0.55;
}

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
 * sentence. Entries follow "- **What changed.** Why, and how it is known."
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
 * The deliberately compact English list for the update dialog. Each language is authored
 * beside the full notes rather than translated at build time, so the two UI locales remain
 * predictable and reviewable.
 */
function englishBlock(markdown, version) {
  const body = sectionFor(markdown, version);
  // `short` is the current name; `en` is what it was called while the long prose was
  // Russian and this block was the only English in the file. Both are read, because the
  // older sections are still in the file and still have to parse.
  const m = /<!--\s*(?:short|en)(?=\s)\s*([\s\S]*?)-->/.exec(body);
  return m ? m[1] : '';
}

/** The deliberately compact Russian list for the update dialog. */
function russianShortBlock(markdown, version) {
  const body = sectionFor(markdown, version);
  const m = /<!--\s*(?:short-ru|ru-short)(?=\s)\s*([\s\S]*?)-->/.exec(body);
  return m ? m[1] : '';
}

/**
 * @param {string} markdown  the whole RELEASE_NOTES.md
 * @param {string} version   e.g. "0.6.2"
 * @param {'en'|'ru'} language
 * @returns {string} "Changes:\n-item\n-item", at most MAX_CHARS characters, or ''
 */
/** Top-level bullets only: an indented line is a sub-point of the bullet above it. */
function topBullets(body) {
  const bullets = [];
  let current = null;
  for (const line of String(body || '').split('\n')) {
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
  return bullets;
}

function compactNotes(markdown, version, language = 'en') {
  const lang = language === 'ru' ? 'ru' : 'en';
  const body = lang === 'ru' ? russianShortBlock(markdown, version) : englishBlock(markdown, version);
  if (!body) return '';

  const bullets = topBullets(body);

  const items = bullets.map(leadOf).filter(Boolean).slice(0, MAX_ITEMS);
  if (!items.length) return '';

  const header = lang === 'ru' ? 'Изменения:' : 'Changes:';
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

/**
 * Every "## <version>" heading, in the order the file lists them (newest first).
 *
 * The suffix is optional so a prerelease heading - "## 0.18.0-beta.1" - is a version too.
 * Without it the What's new panel (which is built from this list) would skip every beta
 * section and show the last stable as the newest, on a build that is itself a beta.
 */
function versionsIn(markdown) {
  const out = [];
  const re = /^##[ \t]+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[ \t]*$/gm;
  let m;
  while ((m = re.exec(String(markdown || '')))) out.push(m[1]);
  return out;
}

/**
 * The changelog as data, for the What's new panel.
 *
 * The full English and Russian prose ships here, not either compact list: those exist to
 * fit the 300-character update dialog, while this panel has room for the real changelog.
 *
 * A bullet starting with the highlight marker is called out separately. It is authored,
 * never guessed: "is this a big one" is a judgement about the change, and a keyword
 * search for "faster" would both miss deliberate work and promote passing mentions.
 *
 * @returns {Array<{version:string, items:Array<{title:string, body:string, highlight:boolean}>}>}
 */
const HIGHLIGHT = '⚡'; // high voltage sign

/** One bullet -> {title, body, highlight}. */
function itemOf(raw) {
  const highlight = raw.trimStart().startsWith(HIGHLIGHT);
  const text = raw.replace(/^\s*⚡\s*/, '');
  const bold = /\*\*([\s\S]+?)\*\*/.exec(text);
  const title = bold ? plain(bold[1].replace(/[`*]/g, '')).replace(/[.\s]+$/, '') : '';
  const rest = bold ? text.slice(text.indexOf(bold[0]) + bold[0].length) : text;
  // Only the bold markers and backticks go: a lone `*` is multiplication in a code
  // fragment, and stripping it turned calc(Npx * var(--fs)) into nonsense. The
  // leading punctuation is whatever joined the lead to the sentence after it, which
  // has no job left once the lead is its own line.
  const plainRest = plain(rest.replace(/\*\*/g, '').replace(/`/g, ''));
  return { title, body: plainRest.replace(/^[\s\-:,.;]+/, ''), highlight };
}

/** The `<!-- ru ... -->` block of a section, if it has one. */
function russianBlock(markdown, version) {
  const body = sectionFor(markdown, version);
  const m = /<!--\s*ru(?=\s)\s*([\s\S]*?)-->/.exec(body);
  return m ? m[1] : '';
}

function parseVersions(markdown, limit = 5) {
  return versionsIn(markdown).slice(0, limit).map((version) => {
    // HTML comments carry the summary list and the Russian text - the prose outside them
    // is the English entry.
    const section = sectionFor(markdown, version);
    const body = section.replace(/<!--[\s\S]*?-->/g, '');
    const keep = (i) => i.title || i.body;
    return {
      version,
      // A release can say for itself that it is a big one. Used for the ones that matter
      // because of WHAT changed rather than how much - a single fix can be the reason to
      // restart today. Everything else is judged by weight, in the panel.
      major: /<!--\s*major\s*-->/.test(section),
      items: topBullets(body).map(itemOf).filter(keep),
      // Empty when a version predates the Russian interface; the panel then shows English
      // rather than a gap, which is the same fallback the interface itself uses.
      itemsRu: topBullets(russianBlock(markdown, version)).map(itemOf).filter(keep),
    };
  });
}

module.exports = {
  compactNotes, sectionFor, englishBlock, leadOf, plain, topBullets,
  versionsIn, parseVersions, russianBlock, russianShortBlock,
  readsRussianSummary, readsPredominantlyRussianSummary,
  HIGHLIGHT, MAX_CHARS,
};
