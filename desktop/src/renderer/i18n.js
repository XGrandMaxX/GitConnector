'use strict';

/**
 * Interface language.
 *
 * English is the only bundle that exists today; Russian is planned. The point of having
 * this now, before there is a second language, is that every string added from here on
 * arrives with a key instead of being typed into the markup - so translating later is
 * writing one more file, not hunting through a renderer for text.
 *
 * Two ways in:
 *   - markup: <span data-i18n="branch.rename">Rename</span>, filled by applyI18n().
 *     The English text stays in the HTML so the file reads normally and so a missing key
 *     leaves something sensible on screen rather than an empty element.
 *   - code: t('branch.renamed', { from, to })
 *
 * A missing key returns the key itself. That is deliberately ugly: an untranslated string
 * should be obvious in a screenshot, not silently blank.
 */

const BUNDLES = {
  en: {
    'common.cancel': 'Cancel',
    'common.copied': 'Copied',
    'common.copyFailed': 'Could not copy to the clipboard',

    'branch.rightClick': 'right-click for actions',
    'branch.checkout': 'Checkout',
    'branch.alreadyOn': 'you are on it',
    'branch.new': 'New branch…',
    'branch.from': 'from {name}',
    'branch.rename': 'Rename…',
    'branch.renameTitle': 'Rename branch',
    'branch.renameAction': 'Rename',
    'branch.newName': 'New name',
    'branch.currentName': 'Current name',
    'branch.renamed': 'Renamed {from} to {to}',
    'branch.renameFailed': 'Could not rename the branch',
    'branch.copyName': 'Copy branch name',
    'branch.copied': 'Branch name copied',
    'branch.delete': 'Delete',
    'branch.localOnly': 'local only',
    'branch.switchFirst': 'switch away first',
    'branch.created': 'Created {name}',
  },
};

let current = 'en';

/** Languages with a bundle, for the settings picker. */
function languages() {
  return Object.keys(BUNDLES);
}

function setLanguage(lang) {
  current = BUNDLES[lang] ? lang : 'en';
  return current;
}

function getLanguage() {
  return current;
}

/**
 * Look up `key`, substituting {placeholders} from `vars`.
 *
 * Falls back to English before falling back to the key, so a half-finished translation
 * shows real English words rather than a screenful of dotted identifiers.
 */
function t(key, vars) {
  const s = (BUNDLES[current] && BUNDLES[current][key]) || BUNDLES.en[key] || key;
  if (!vars) return s;
  return s.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
}

/** Fill every data-i18n element under `root` (defaults to the whole document). */
function applyI18n(root) {
  const scope = root || document;
  for (const el of scope.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of scope.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
  for (const el of scope.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
}

// The renderer is plain scripts in a page, not modules - so it hangs off window, the same
// way the rest of the renderer's helpers reach each other.
window.i18n = { t, applyI18n, setLanguage, getLanguage, languages, BUNDLES };
window.t = t;
