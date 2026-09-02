#!/usr/bin/env node
'use strict';

const assert = require('assert');
const { performance } = require('perf_hooks');
const subjectSearch = require('../src/renderer/subject-search');

const { buildIndex, analyze, suggest, match, LIMITS } = subjectSearch;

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

const bareOrdinal = analyze('Tempter fix #1', buildIndex(['Tempter fix 1']));
check('a bare ordinal occupies the equivalent hash-numbered subject',
  bareOrdinal && bareOrdinal.state === 'taken', describe(bareOrdinal));
check('an occupied bare ordinal offers the next free number',
  suggestionText(bareOrdinal) === 'Tempter fix #2', describe(bareOrdinal));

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
