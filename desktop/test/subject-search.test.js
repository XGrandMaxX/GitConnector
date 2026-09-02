#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { performance } = require('perf_hooks');
const subjectSearch = require('../src/renderer/subject-search');

const { buildIndex, analyze, suggest, match, search, LIMITS } = subjectSearch;

let passed = 0;
const failures = [];
function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log('  ✓ ' + name);
    return;
  }
  const message = `${name}${detail ? `: ${detail}` : ''}`;
  failures.push(message);
  console.error('  ✗ ' + message);
}

function resultText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  return String(item.use || item.suggestion || item.subject || item.text || item.value || '');
}

function sourceText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  return String(item.from || item.source || item.candidate || item.subject || item.text || item.use || '');
}

function suggestionText(verdict) {
  if (!verdict || typeof verdict !== 'object') return '';
  if (verdict.suggestion) return resultText(verdict.suggestion);
  if (verdict.next) return resultText(verdict.next);
  if (Array.isArray(verdict.suggestions) && verdict.suggestions.length) {
    return resultText(verdict.suggestions[0]);
  }
  return '';
}

function isMatch(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (!value || typeof value !== 'object') return false;
  if (typeof value.matched === 'boolean') return value.matched;
  if (typeof value.match === 'boolean') return value.match;
  if (typeof value.ok === 'boolean') return value.ok;
  return Number.isFinite(value.score) && value.score > 0;
}

function aliasKey(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/ё/g, 'е')
    .replace(/(?:#|№|\bno\.?)(?=\s*\d)/giu, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function describe(value) {
  return JSON.stringify(value, null, 2);
}

check('subject-search exposes the bounded CommonJS API',
  typeof buildIndex === 'function' && typeof analyze === 'function' &&
  typeof suggest === 'function' && typeof match === 'function' &&
  LIMITS && typeof LIMITS === 'object');

// People use all of these spellings for the same ordinal. Search, duplicate detection and
// the next-number hint must therefore share one canonical form.
for (const historical of [
  'Tempter fix #1',
  'TEMPTER FIX №1',
  'tempter-fix No. 1',
  'Tempter fix 1',
]) {
  const index = buildIndex([historical]);
  const verdict = analyze('tempter FIX #1', index);
  check(`case/punctuation alias is occupied: ${historical}`,
    verdict && verdict.state === 'taken', describe(verdict));
  check(`case/punctuation alias advances to #2: ${historical}`,
    aliasKey(suggestionText(verdict)) === 'tempter fix 2', describe(verdict));
  check(`match canonicalizes the ordinal alias: ${historical}`,
    isMatch(match('Tempter fix #1', historical)), describe(match('Tempter fix #1', historical)));
}

const implicitFirst = analyze(
  'Tempter fix & Test clouds',
  buildIndex(['Tempter fix']),
);
check('an unnumbered historical clause is treated as a likely implicit #1',
  implicitFirst && implicitFirst.state === 'related', describe(implicitFirst));
check('implicit #1 advances only that clause and preserves the composite suffix',
  suggestionText(implicitFirst) === 'Tempter fix #2 & Test clouds', describe(implicitFirst));

const sixth = analyze(
  'Tempter fix & Test clouds',
  buildIndex(['Tempter fix #6']),
);
check('a numbered historical clause advances from #6 to #7 inside a composite',
  suggestionText(sixth) === 'Tempter fix #7 & Test clouds', describe(sixth));

// The dropdown is actionable: accepting its first row replaces the whole input. It must
// therefore preserve the new intent around the matched family, rather than copying an old
// subject and silently throwing away "& Test clouds" (or bringing an old suffix back).
for (const [history, expected] of [
  [['Tempter fix'], 'Tempter fix #2 & Test clouds'],
  [['Tempter fix #6'], 'Tempter fix #7 & Test clouds'],
  [['Tempter fix #1 & Old note'], 'Tempter fix #2 & Test clouds'],
]) {
  const rows = suggest('Tempter fix & Test clouds', buildIndex(history), 6);
  check(`the first actionable composite suggestion preserves the typed suffix: ${history[0]}`,
    rows.length > 0 && resultText(rows[0]) === expected, describe(rows));
}

const bareOrdinal = analyze('Tempter fix #1', buildIndex(['Tempter fix 1']));
check('a bare ordinal occupies the equivalent hash-numbered subject',
  bareOrdinal && bareOrdinal.state === 'taken', describe(bareOrdinal));
check('an occupied bare ordinal offers the next free number',
  suggestionText(bareOrdinal) === 'Tempter fix #2', describe(bareOrdinal));

// A #number in the middle of a clause is normally an issue/task reference, not a series
// ordinal. Repeating the exact subject is still a duplicate, but the app must never suggest
// changing the referenced issue just to manufacture a new commit name.
const issueReferenceIndex = buildIndex(['Fix #122 login']);
const sameIssueSubject = analyze('Fix #122 login', issueReferenceIndex);
check('an issue reference in the middle of a subject is not parsed as a numbered series',
  sameIssueSubject && sameIssueSubject.series == null && sameIssueSubject.reason === 'duplicate',
  describe(sameIssueSubject));
check('an exact subject containing an issue reference remains taken without rewriting the issue',
  sameIssueSubject && sameIssueSubject.state === 'taken' && !suggestionText(sameIssueSubject),
  describe(sameIssueSubject));
const otherIssueWork = analyze('Fix #122 auth', issueReferenceIndex);
check('different work for the same issue is not rejected as an occupied series number',
  otherIssueWork && otherIssueWork.state === 'free' && !suggestionText(otherIssueWork),
  describe(otherIssueWork));

const reverseComposite = analyze('Tempter fix #1', buildIndex(['Tempter fix & Test clouds']));
check('an unnumbered clause inside an old composite is only a likely #1, not an exact duplicate',
  reverseComposite && reverseComposite.state === 'related', describe(reverseComposite));
check('the likely #1 in an old composite advances to #2',
  aliasKey(suggestionText(reverseComposite)) === 'tempter fix 2', describe(reverseComposite));

const unrelated = analyze(
  'Tempter fix & Test clouds',
  buildIndex(['Tempter card fix']),
);
check('shared words do not turn Tempter card fix into the Tempter fix series',
  unrelated && unrelated.state === 'free' && !suggestionText(unrelated), describe(unrelated));
check('shared non-contiguous words are not a direct semantic match',
  !isMatch(match('Tempter fix', 'Tempter card fix')),
  describe(match('Tempter fix', 'Tempter card fix')));
check('an unrelated shared-word subject is not suggested for the composite query',
  !suggest('Tempter fix & Test clouds', buildIndex(['Tempter card fix']))
    .some((row) => sourceText(row) === 'Tempter card fix'),
  describe(suggest('Tempter fix & Test clouds', buildIndex(['Tempter card fix']))));

const longerOrdinary = analyze('Fix login screen colors', buildIndex(['Fix login screen']));
check('an ordinary old subject is not promoted to implicit #1 inside a longer clause',
  longerOrdinary.state === 'free' && !suggestionText(longerOrdinary), describe(longerOrdinary));
const bareYear = analyze('Unity 2022 & shaders', buildIndex(['Unity 2022']));
check('a bare four-digit year is not promoted to a numbered series',
  bareYear.state === 'free' && !suggestionText(bareYear), describe(bareYear));
const ampersandName = analyze('R&D fix & Test clouds', buildIndex(['R&D fix']));
check('an ampersand inside a name is preserved while a spaced ampersand splits clauses',
  suggestionText(ampersandName) === 'R&D fix #2 & Test clouds', describe(ampersandName));

for (const [historical, typed] of [
  ['release 0.20.4', 'release 0.20.5'],
  ['Release v2.10.1', 'Release v2.10.2'],
  ['engine 2026.09.01', 'engine 2026.09.02'],
]) {
  const verdict = analyze(typed, buildIndex([historical]));
  check(`version/date digits are not mistaken for a numbered series: ${typed}`,
    verdict && verdict.state === 'free' && !suggestionText(verdict), describe(verdict));
  check(`a different version/date is not a typo match: ${typed}`,
    !isMatch(match(typed, historical)), describe(match(typed, historical)));
}

const typo = analyze('Temtper fix #1', buildIndex(['Tempter fix #1']));
check('a short transposition finds the established commit family',
  typo && typo.state === 'similar', describe(typo));
check('a typo suggestion uses the established spelling and its next free number',
  suggestionText(typo) === 'Tempter fix #2', describe(typo));
check('bounded fuzzy matching recognizes a transposition',
  isMatch(match('Temtper fix #1', 'Tempter fix #1')),
  describe(match('Temtper fix #1', 'Tempter fix #1')));

check('a complete clause matches inside a composite subject',
  isMatch(match('Test clouds', 'Tempter fix #4 & Test clouds')),
  describe(match('Test clouds', 'Tempter fix #4 & Test clouds')));
check('all query clauses can match a numbered composite subject',
  isMatch(match('Tempter fix & Test clouds', 'Tempter fix #4 & Test clouds')),
  describe(match('Tempter fix & Test clouds', 'Tempter fix #4 & Test clouds')));

const rankedIndex = buildIndex([
  'Temtper fix #9',                    // newest, but fuzzy
  'Refactor Tempter fix documentation', // contains the query
  'Tempter fix shaders',               // prefix
  'Tempter fix & Test clouds',          // exact clause
  'Tempter fix',                        // oldest, but exact
]);
const ranked = suggest('Tempter fix', rankedIndex, 6);
check('suggest returns an array', Array.isArray(ranked), describe(ranked));
const rankedSources = ranked.map(sourceText);
check('an exact subject outranks a newer prefix/contains/fuzzy candidate',
  aliasKey(rankedSources[0]) === 'tempter fix', describe(ranked));
const compositeAt = rankedSources.findIndex((s) => s === 'Tempter fix & Test clouds');
const fuzzyAt = rankedSources.findIndex((s) => s === 'Temtper fix #9');
check('an exact composite clause outranks a fuzzy candidate',
  compositeAt >= 0 && (fuzzyAt < 0 || compositeAt < fuzzyAt), describe(ranked));

// Every member of a series produces the same actionable next name. The dropdown should show
// it once rather than repeat it for every commit that established the series.
const duplicateSeries = suggest('Build', buildIndex([
  'Build #3',
  'build No. 2',
  'BUILD №1',
  'Build 1',
  'Build #1',
]), 99);
const duplicateUses = duplicateSeries.map(resultText).map(aliasKey).filter(Boolean);
check('suggestions are deduplicated by the actionable result',
  new Set(duplicateUses).size === duplicateUses.length, describe(duplicateSeries));
check('a numbered series offers one actionable next name instead of old occupied names',
  duplicateUses.length === 1 && duplicateUses[0] === 'build 4', describe(duplicateSeries));

const oldTypoHistory = Array.from({ length: 100 }, (_, i) => `Unrelated cleanup ${i}`)
  .concat('Tempter fix #1');
const oldTypo = analyze('Temtper fix #1', buildIndex(oldTypoHistory));
check('the fuzzy shortlist finds a relevant older family beyond the first 64 subjects',
  oldTypo.state === 'similar' && suggestionText(oldTypo) === 'Tempter fix #2', describe(oldTypo));

// Deep history search must reuse the immutable metadata index rather than rebuilding query and
// candidate Sets for every one of 2,000 rows on every keystroke. Its rows expose the original
// history rank together with the semantic match used by the renderer for type/score/highlights.
check('subject-search exposes an indexed history search API', typeof search === 'function');
const searchHistory = [
  'Renderer cleanup',
  'Temtper fix #4 & Test clouds',
  'Tempter fix #4 & Test clouds',
  'Tempter fix #3 & Old note',
];
const searchIndex = buildIndex(searchHistory);
const indexedSearch = typeof search === 'function'
  ? search('Tempter fix & Test clouds', searchIndex, false)
  : [];
const arraySearch = typeof search === 'function'
  ? search('Tempter fix & Test clouds', searchHistory, false)
  : [];
check('indexed history search returns the strongest semantic subject with its original rank',
  indexedSearch.length > 0 && indexedSearch[0].rank === 2 &&
  sourceText(indexedSearch[0]) === searchHistory[2], describe(indexedSearch));
check('history search rows preserve the semantic match result used for ranking',
  indexedSearch.length > 0 && indexedSearch[0].match &&
  indexedSearch[0].match.matched === true && indexedSearch[0].match.type === 'exact' &&
  Number.isFinite(indexedSearch[0].match.score), describe(indexedSearch));
check('history search accepts either a prebuilt index or its source array without changing ranks',
  arraySearch.length > 0 && indexedSearch.length > 0 &&
  arraySearch[0].rank === indexedSearch[0].rank &&
  sourceText(arraySearch[0]) === sourceText(indexedSearch[0]),
  describe({ indexedSearch, arraySearch }));
const fuzzySearch = typeof search === 'function'
  ? search('Temtper fix & Test clouds', searchIndex, true)
  : [];
check('indexed history search can include a bounded semantic typo match',
  fuzzySearch.some((row) => row.rank === 2 && row.match && row.match.matched === true),
  describe(fuzzySearch));
const embeddedTypoHistory = Array.from({ length: 120 }, (_, i) => ({
  subject: `commit subject number ${i}`,
}));
const embeddedTypo = typeof search === 'function'
  ? search('numbir 42', embeddedTypoHistory, true)
  : [];
check('a typo in an embedded phrase survives the bounded history shortlist',
  embeddedTypo.some((row) => row.rank === 42 && row.match && row.match.type === 'similar'),
  describe(embeddedTypo));
check('turning fuzzy history search off removes that typo result',
  typeof search === 'function' && search('numbir 42', embeddedTypoHistory, false).length === 0);

// Long, similarly shaped subjects saturated the old 32-bit gram mask. After 64 newer rows
// tied on that mask, a valid old typo was never checked. Keep the target deliberately deep
// and avoid digits, which would make the cheap digits guard hide the collision pressure.
const alphaName = (value) => {
  let n = value;
  let out = '';
  for (let i = 0; i < 5; i++) { out = String.fromCharCode(97 + (n % 26)) + out; n = Math.floor(n / 26); }
  return out;
};
const deepTypoHistory = Array.from({ length: 2000 }, (_, i) =>
  `Renderer pipeline cleanup module ${alphaName(i)} validation cache safety`);
deepTypoHistory[1777] = 'Renderer pipeline cleanup module zzzzz validation cache safety';
const deepTypoIndex = buildIndex(deepTypoHistory);
const deepTypoRows = typeof search === 'function'
  ? search('Renederer pipeline cleanup module zzzzz validation cache safety', deepTypoIndex, true)
  : [];
check('an old typo is not hidden by 64 newer similarly shaped subjects',
  deepTypoRows.some((row) => row.rank === 1777 && row.match && row.match.type === 'similar'),
  describe(deepTypoRows.slice(0, 5)));
check('deep fuzzy history search still bounds expensive edit-distance work',
  deepTypoIndex.stats.distanceCalls <= LIMITS.fuzzyDistanceCalls,
  describe(deepTypoIndex.stats));
const crowdedClause = (name) =>
  `Renderer pipeline cleanup module ${name} validation cache safety`;
const crowdedSubjects = Array.from({ length: 100 }, (_, i) =>
  Array.from({ length: LIMITS.clauses }, () => crowdedClause(alphaName(i))).join(' & '));
const crowdedIndex = buildIndex(crowdedSubjects);
const crowdedQuery = Array.from({ length: LIMITS.clauses }, () =>
  crowdedClause('zzzzz').replace('Renderer', 'Renederer')).join(' & ');
if (typeof search === 'function') search(crowdedQuery, crowdedIndex, true);
check('many clauses share one global edit-distance budget',
  crowdedIndex.stats.distanceCalls <= LIMITS.fuzzyDistanceCalls,
  describe(crowdedIndex.stats));

const configuredResultLimit = Number(
  LIMITS.RESULTS || LIMITS.MAX_RESULTS || LIMITS.SUGGESTIONS || LIMITS.maxResults || 6,
);
const many = Array.from({ length: 100 }, (_, i) => `Fix subsystem ${i} #1`);
const bounded = suggest('fix', buildIndex(many), 10_000);
check('callers cannot bypass the configured result bound',
  bounded.length <= configuredResultLimit && bounded.length <= 6,
  describe({ configuredResultLimit, length: bounded.length }));
check('an explicit lower result limit is respected',
  suggest('fix', buildIndex(many), 2).length <= 2);

// Performance is intentionally tested after correctness: this is a renderer hot path and the
// index must make repeated keystrokes cheap. Thresholds are loose enough for loaded Windows CI
// and antivirus scanning, while still catching an accidental unbounded/factorial matcher.
const synthetic = Array.from({ length: 2000 }, (_, i) => {
  if (i % 4 === 0) return `Synthetic feature ${i} #${(i % 17) + 1} & Cloud test ${i % 31}`;
  if (i % 4 === 1) return `Синтетический фикс ${i} №${(i % 13) + 1}`;
  if (i % 4 === 2) return `Release 0.${i % 100}.${Math.floor(i / 100)}`;
  return `Renderer cleanup ${i} / memory test ${i % 29}`;
});
const buildStarted = performance.now();
const largeIndex = buildIndex(synthetic);
const buildMs = performance.now() - buildStarted;
check('an index accepts the full 2000-subject history',
  isMatch(match('Synthetic feature 1996', synthetic[1996])) &&
  suggest('Синтетический фикс 1997', largeIndex, 2).length > 0,
  describe({ buildMs }));
check('building a 2000-subject index stays within a generous Windows budget',
  buildMs < 5000, `${buildMs.toFixed(1)} ms`);

// Warm up JIT and any query cache before measuring the steady typing path.
suggest('Synthetic feature 100', largeIndex, 6);
analyze('Synthetic feature 100 #16 & Cloud test 7', largeIndex);
const warmStarted = performance.now();
for (let i = 0; i < 300; i++) {
  const n = (i * 37) % 2000;
  const rows = suggest(`Synthetic feature ${n}`, largeIndex, 6);
  assert(rows.length <= configuredResultLimit && rows.length <= 6);
  analyze(`Synthetic feature ${n} #${(n % 17) + 1} & Cloud test ${n % 31}`, largeIndex);
}
const warmMs = performance.now() - warmStarted;
check('300 warm analyze/suggest cycles stay responsive on a 2000-subject index',
  warmMs < 5000, `${warmMs.toFixed(1)} ms`);

console.log(`\nRESULT: ${passed} passed, ${failures.length} failed ` +
  `(${buildMs.toFixed(1)} ms build, ${warmMs.toFixed(1)} ms warm loop)`);
if (failures.length) {
  throw new assert.AssertionError({
    message: `${failures.length} subject-search check(s) failed:\n- ${failures.join('\n- ')}`,
    actual: failures.length,
    expected: 0,
    operator: 'strictEqual',
  });
}
