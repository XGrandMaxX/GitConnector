'use strict';

/*
 * Local semantic search for commit subjects.
 *
 * This deliberately uses no network model. A repository already contains the vocabulary,
 * spelling and numbering conventions that matter; indexing those once is faster, private and
 * deterministic. The renderer reuses one immutable index while the refs stay unchanged.
 */
(function expose(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.SubjectSearch = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSubjectSearch() {
  const LIMITS = Object.freeze({
    subjects: 2000,
    subjectChars: 512,
    queryChars: 256,
    tokens: 24,
    clauses: 6,
    results: 6,
    fuzzyCandidates: 64,
    queryCache: 32,
  });

  const STOP = new Set([
    'a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'and', 'plus',
    'и', 'а', 'но', 'в', 'во', 'на', 'для', 'по', 'из', 'с', 'со',
  ]);
  const arrayCache = new WeakMap();

  function text(value, cap = LIMITS.subjectChars) {
    return String(value == null ? '' : value).slice(0, cap).trim().replace(/\s+/g, ' ');
  }

  function normalized(value) {
    return text(value).normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
      // Unicode NFKC expands `№1` to `No1`. Remove every conventional ordinal marker
      // before punctuation is flattened so #1, №1, No. 1 and a bare trailing 1 share the
      // same exact key everywhere (duplicate checks, suggestions and history search).
      .replace(/(?:#|\bno\.?)\s*(?=\d)/giu, ' ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  }

  function words(value) {
    const key = normalized(value);
    return key ? key.split(' ').slice(0, LIMITS.tokens) : [];
  }

  function meaningful(list) {
    const out = [];
    for (const token of list || []) {
      if (!token || STOP.has(token) || (token.length < 2 && !/^\d+$/.test(token))) continue;
      out.push(token);
      if (out.length >= LIMITS.tokens) break;
    }
    return out;
  }

  function wordSpans(raw, base = 0) {
    const out = [];
    const re = /[\p{L}\p{N}]+/gu;
    let match;
    while ((match = re.exec(raw)) && out.length < LIMITS.tokens) {
      out.push({
        raw: match[0],
        token: normalized(match[0]),
        start: base + match.index,
        end: base + match.index + match[0].length,
      });
    }
    return out;
  }

  function usefulSpans(clause) {
    return (clause && clause.spans || []).filter((span) =>
      span.token && !STOP.has(span.token) &&
      (span.token.length >= 2 || /^\d+$/.test(span.token)));
  }

  function gramSet(value) {
    const raw = String(value || '');
    const out = new Set();
    if (raw.length < 2) { if (raw) out.add(raw); return out; }
    for (let i = 0; i < raw.length - 1; i++) out.add(raw.slice(i, i + 2));
    return out;
  }

  /* Only visibly separate intents. Requiring whitespace around symbolic separators keeps
     C++, R&D, paths and names containing punctuation intact; a semicolon is unambiguous. */
  function clauseSpans(value) {
    const raw = text(value);
    if (!raw) return [];
    const out = [];
    const join = /(?:\s+(?:&|\+|\||\/)\s+|\s*;\s*)/gu;
    let from = 0;
    let match;
    const push = (start, end) => {
      while (start < end && /\s/.test(raw[start])) start++;
      while (end > start && /\s/.test(raw[end - 1])) end--;
      if (end <= start || out.length >= LIMITS.clauses) return;
      const part = raw.slice(start, end);
      const spans = wordSpans(part, start);
      out.push({ raw: part, key: normalized(part), start, end, spans, tokens: meaningful(spans.map((x) => x.token)) });
    };
    while ((match = join.exec(raw)) && out.length < LIMITS.clauses - 1) {
      push(from, match.index);
      from = match.index + match[0].length;
    }
    push(from, raw.length);
    return out;
  }

  function seriesInClause(clause) {
    if (!clause || !clause.raw) return null;
    const raw = clause.raw;
    let found = null;
    // Explicit markers may occur before a suffix; the family is the meaningful prefix.
    const marked = /(?:#|№|\bno\.?)\s*(\d+)\b/giu;
    let match;
    while ((match = marked.exec(raw))) found = match;
    // A plain terminal integer is also conventional, but decimal/semver tails and bare years
    // are not. An explicit #2026 remains explicit; only an unmarked likely year is excluded.
    if (!found) {
      const plain = /(?:\s|!)(\d+)\s*$/u.exec(raw);
      if (plain) {
        const maybeYear = Number.parseInt(plain[1], 10);
        if (!(plain[1].length === 4 && maybeYear >= 1900 && maybeYear <= 2199)) found = plain;
      }
    }
    if (!found) return null;
    const digits = found[1];
    const numberOffset = found.index + found[0].indexOf(digits);
    const familyRaw = raw.slice(0, found.index).replace(/[\s._!#№-]+$/u, '').trim();
    const family = normalized(familyRaw);
    const n = Number.parseInt(digits, 10);
    if (!family || !Number.isFinite(n)) return null;
    return {
      family,
      label: familyRaw,
      n,
      numberStart: clause.start + numberOffset,
      numberEnd: clause.start + numberOffset + digits.length,
      familyEnd: clause.start + familyRaw.length,
    };
  }

  function endsInBareYear(value) {
    const match = /(?:^|\s)(\d{4})\s*$/u.exec(String(value || ''));
    if (!match) return false;
    const year = Number.parseInt(match[1], 10);
    return year >= 1900 && year <= 2199;
  }

  function makeMeta(value, rank) {
    const original = text(typeof value === 'object' && value ? value.subject : value);
    const clauses = clauseSpans(original);
    for (const clause of clauses) {
      clause.series = seriesInClause(clause);
      clause.grams = gramSet(clause.key);
      clause.familyGrams = clause.series ? gramSet(clause.series.family) : null;
    }
    const tokenList = meaningful(words(original));
    return {
      text: original,
      key: normalized(original),
      low: original.toLowerCase(),
      tokens: tokenList,
      tokenSet: new Set(tokenList),
      clauses,
      grams: gramSet(normalized(original)),
      rank,
      source: value,
    };
  }

  function addMapList(map, key, value) {
    if (!key) return;
    let list = map.get(key);
    if (!list) { list = []; map.set(key, list); }
    list.push(value);
  }

  function remember(cache, key, value) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > LIMITS.queryCache) cache.delete(cache.keys().next().value);
    return value;
  }

  function buildIndex(subjects) {
    const list = Array.isArray(subjects) ? subjects : [];
    const cached = arrayCache.get(list);
    if (cached) return cached;
    const items = list.slice(0, LIMITS.subjects).map(makeMeta).filter((x) => x.text);
    const exact = new Map();
    const families = new Map();
    const bare = new Map();
    const familyByFirst = new Map();
    for (const item of items) {
      if (!exact.has(item.key)) exact.set(item.key, item);
      for (const clause of item.clauses) {
        if (clause.series) {
          let family = families.get(clause.series.family);
          if (!family) {
            family = { key: clause.series.family, label: clause.series.label, records: [], numbers: new Set() };
            families.set(family.key, family);
          }
          family.records.push({ item, clause, series: clause.series });
          family.numbers.add(clause.series.n);
        } else if (clause.key && !endsInBareYear(clause.raw)) {
          addMapList(bare, clause.key, { item, clause });
        }
      }
    }
    const allFamilyKeys = new Set([...families.keys(), ...bare.keys()]);
    for (const key of allFamilyKeys) {
      const first = meaningful(key.split(' '))[0];
      if (first) addMapList(familyByFirst, first, key);
    }
    const familyCandidates = [...allFamilyKeys].map((key) => ({ key, grams: gramSet(key) }));
    const index = {
      items, exact, families, bare, familyByFirst, familyCandidates,
      analyzeCache: new Map(), suggestCache: new Map(),
      stats: { builds: 1, items: items.length, candidatesScored: 0, distanceCalls: 0 },
    };
    arrayCache.set(list, index);
    return index;
  }

  function distance(a, b, limit, stats) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > limit) return -1;
    if (stats) stats.distanceCalls++;
    let prev2 = null;
    let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      let best = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        let v = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        // Optimal-string-alignment transposition: "Temtper" is one slip, not two.
        if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
          v = Math.min(v, prev2[j - 2] + 1);
        }
        cur[j] = v;
        if (v < best) best = v;
      }
      if (best > limit) return -1;
      prev2 = prev; prev = cur;
    }
    return prev[b.length] <= limit ? prev[b.length] : -1;
  }

  function typoLimit(value) {
    return Math.max(1, Math.min(3, Math.round(String(value || '').length / 6)));
  }

  function digits(value) {
    return String(value || '').replace(/\D+/g, '');
  }

  function close(a, b, stats) {
    if (!a || !b || digits(a) !== digits(b)) return false;
    const limit = typoLimit(a.length >= b.length ? a : b);
    return distance(a, b, limit, stats) >= 0;
  }

  function tokenQuality(needle, candidate, fuzzy, stats) {
    if (needle === candidate) return 3;
    if (needle.length >= 3 && candidate.length >= 3 &&
        (candidate.startsWith(needle) || needle.startsWith(candidate))) return 2;
    if (fuzzy && needle.length >= 4 && candidate.length >= 4 && digits(needle) === digits(candidate)) {
      const limit = needle.length >= 8 ? 2 : 1;
      if (distance(needle, candidate, limit, stats) >= 0) return 1;
    }
    return 0;
  }

  function covers(queryTokens, candidateTokens, fuzzy, stats) {
    if (!queryTokens.length) return { all: false, count: 0, quality: 0 };
    let count = 0;
    let quality = 0;
    for (const q of queryTokens) {
      let best = 0;
      for (const c of candidateTokens) best = Math.max(best, tokenQuality(q, c, fuzzy, stats));
      if (best) { count++; quality += best; }
    }
    return { all: count === queryTokens.length, count, quality };
  }

  function sequencePosition(haystack, needle) {
    if (!needle.length || needle.length > haystack.length) return -1;
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
      return i;
    }
    return -1;
  }

  function exactSequence(queryTokens, candidateTokens) {
    return sequencePosition(candidateTokens || [], queryTokens || []);
  }

  function fuzzySequence(queryTokens, candidateTokens, stats) {
    if (!queryTokens.length || queryTokens.length > candidateTokens.length) return null;
    let best = null;
    for (let from = 0; from <= candidateTokens.length - queryTokens.length; from++) {
      let quality = 0;
      let ok = true;
      for (let i = 0; i < queryTokens.length; i++) {
        const q = tokenQuality(queryTokens[i], candidateTokens[from + i], true, stats);
        if (!q) { ok = false; break; }
        quality += q;
      }
      if (ok && (!best || quality > best.quality)) best = { from, quality };
    }
    return best;
  }

  function clauseRelation(queryClause, candidateClause, fuzzy, stats) {
    const queryTokens = queryClause && queryClause.tokens || [];
    const candidateTokens = candidateClause && candidateClause.tokens || [];
    if (!queryTokens.length || !candidateTokens.length) return null;
    const at = exactSequence(queryTokens, candidateTokens);
    if (at >= 0) return { at, quality: queryTokens.length * 3, fuzzy: false };
    if (!fuzzy) return null;
    const near = fuzzySequence(queryTokens, candidateTokens, stats);
    return near ? { at: near.from, quality: near.quality, fuzzy: true } : null;
  }

  function cheapKeyScore(queryKey, candidateKey, queryGrams, candidateGrams) {
    if (!queryKey || !candidateKey || digits(queryKey) !== digits(candidateKey)) return -1;
    const delta = Math.abs(queryKey.length - candidateKey.length);
    if (delta > typoLimit(queryKey.length >= candidateKey.length ? queryKey : candidateKey)) return -1;
    let overlap = 0;
    const small = queryGrams.size <= candidateGrams.size ? queryGrams : candidateGrams;
    const large = small === queryGrams ? candidateGrams : queryGrams;
    for (const gram of small) if (large.has(gram)) overlap++;
    return overlap * 8 - delta * 3 +
      (queryKey[0] === candidateKey[0] ? 5 : 0) +
      (queryKey[queryKey.length - 1] === candidateKey[candidateKey.length - 1] ? 3 : 0);
  }

  function pushShortlist(rows, value, score, cap = LIMITS.fuzzyCandidates) {
    if (score < 0) return;
    let at = rows.length;
    while (at > 0 && (score > rows[at - 1].score ||
      (score === rows[at - 1].score && value.rank < rows[at - 1].value.rank))) at--;
    if (at >= cap) return;
    rows.splice(at, 0, { value, score });
    if (rows.length > cap) rows.pop();
  }

  function familyShortlist(index, familyKey) {
    const queryGrams = gramSet(familyKey);
    const rows = [];
    for (let rank = 0; rank < index.familyCandidates.length; rank++) {
      const candidate = index.familyCandidates[rank];
      candidate.rank = rank;
      pushShortlist(rows, candidate,
        cheapKeyScore(familyKey, candidate.key, queryGrams, candidate.grams));
    }
    return rows;
  }

  function familyInfo(index, key) {
    const explicit = index.families.get(key) || null;
    const unnumbered = index.bare.get(key) || [];
    if (!explicit && !unnumbered.length) return null;
    const numbers = new Set(explicit ? explicit.numbers : []);
    const explicitHasFirst = numbers.has(1);
    const inferredFirst = unnumbered.length > 0 && !numbers.has(1);
    if (inferredFirst) numbers.add(1);
    const sorted = [...numbers].sort((a, b) => a - b);
    const explicitRecord = explicit && explicit.records[0];
    const bareRecord = unnumbered[0];
    return {
      key,
      label: explicit ? explicit.label : bareRecord.clause.raw,
      numbers: sorted,
      inferredFirst,
      explicit: !!explicit,
      explicitHasFirst,
      like: explicitRecord ? explicitRecord.item.text : bareRecord.item.text,
      record: explicitRecord || bareRecord,
    };
  }

  function exactOrNearFamily(index, familyKey) {
    const exact = familyInfo(index, familyKey);
    if (exact) return { info: exact, typo: false };
    if (familyKey.length < 4) return null;
    for (const row of familyShortlist(index, familyKey)) {
      if (!close(row.value.key, familyKey, index.stats)) continue;
      return { info: familyInfo(index, row.value.key), typo: true };
    }
    return null;
  }

  function nextNumber(info) {
    return info && info.numbers.length ? info.numbers[info.numbers.length - 1] + 1 : 2;
  }

  function replaceNumber(raw, series, next) {
    return raw.slice(0, series.numberStart) + String(next) + raw.slice(series.numberEnd);
  }

  function insertNumber(raw, at, next) {
    return raw.slice(0, at).replace(/\s+$/u, '') + ` #${next}` + raw.slice(at);
  }

  function canonicalNumbered(info, next) {
    const record = info && info.record;
    if (record && record.series) return replaceNumber(record.item.text, record.series, next);
    return `${info.label} #${next}`;
  }

  function containedFamily(rawMeta, index) {
    let best = null;
    for (const clause of rawMeta.clauses) {
      const clauseTokens = clause.tokens;
      if (!clauseTokens.length) continue;
      const candidates = new Set();
      for (const token of clauseTokens) {
        for (const key of index.familyByFirst.get(token) || []) candidates.add(key);
      }
      for (const key of candidates) {
        const familyTokens = meaningful(key.split(' '));
        if (!familyTokens.length) continue;
        const spans = usefulSpans(clause);
        const pos = sequencePosition(spans.map((x) => x.token), familyTokens);
        if (pos < 0) continue;
        const info = familyInfo(index, key);
        if (!info) continue;
        const exactClause = clause.key === key;
        // An unnumbered historical title is only a likely #1 when it is this entire intent.
        // Prefixes of a longer clause ("Fix login" -> "Fix login colours") are ordinary
        // related work, not proof that the user intended a numbered series.
        if (!info.explicit && !exactClause) continue;
        if (familyTokens.length === 1 && !exactClause) continue;
        const score = (info.explicit ? 100 : 70) + (exactClause ? 30 : 0) + familyTokens.length * 4;
        const endSpan = spans[pos + familyTokens.length - 1];
        if (!best || score > best.score) best = { info, score, insertAt: endSpan.end, exactClause };
      }
    }
    return best;
  }

  function fullTypo(meta, index) {
    if (meta.key.length < 5) return null;
    const rows = [];
    for (const item of index.items) {
      pushShortlist(rows, item, cheapKeyScore(meta.key, item.key, meta.grams, item.grams));
    }
    for (const row of rows) if (close(row.value.key, meta.key, index.stats)) return row.value;
    return null;
  }

  function analyze(subject, source) {
    const index = source && source.items ? source : buildIndex(source);
    const raw = text(subject, LIMITS.queryChars);
    const cacheKey = raw;
    if (index.analyzeCache.has(cacheKey)) return index.analyzeCache.get(cacheKey);
    const empty = { state: 'empty', suggestion: null, near: [], num: null, like: null, reason: null, series: null };
    if (!raw) return remember(index.analyzeCache, cacheKey, empty);
    index.stats.distanceCalls = 0;
    const meta = makeMeta(raw, 0);
    const takenAs = index.exact.get(meta.key) || null;
    const querySeries = meta.clauses.map((x) => x.series).find(Boolean) || null;

    if (querySeries) {
      const family = exactOrNearFamily(index, querySeries.family);
      if (family && family.info) {
        const info = family.info;
        const used = info.numbers.includes(querySeries.n);
        const next = nextNumber(info);
        let suggestion = null;
        if (used || family.typo || takenAs) {
          suggestion = family.typo && meta.clauses.length === 1
            ? canonicalNumbered(info, next)
            : replaceNumber(raw, querySeries, next);
        }
        const inferredOnly = used && info.inferredFirst && querySeries.n === 1 && !info.explicitHasFirst;
        const result = {
          state: takenAs ? 'taken' : family.typo ? 'similar' : inferredOnly ? 'related' : used ? 'taken' : 'free',
          suggestion,
          near: info.numbers,
          num: querySeries.n,
          like: takenAs ? takenAs.text : info.like,
          reason: family.typo ? 'typo' : info.inferredFirst && querySeries.n === 1 ? 'unnumbered-first' : 'series',
          series: info.label,
          inferredFirst: info.inferredFirst,
        };
        return remember(index.analyzeCache, cacheKey, result);
      }
      if (takenAs) {
        return remember(index.analyzeCache, cacheKey, {
          state: 'taken', suggestion: null, near: [], num: querySeries.n,
          like: takenAs.text, reason: 'duplicate', series: querySeries.label,
        });
      }
    } else if (takenAs) {
      return remember(index.analyzeCache, cacheKey, {
        state: 'taken', suggestion: null, near: [], num: null,
        like: takenAs.text, reason: 'duplicate', series: null,
      });
    }

    if (!querySeries) {
      const related = containedFamily(meta, index);
      if (related) {
        const info = related.info;
        const next = nextNumber(info);
        return remember(index.analyzeCache, cacheKey, {
          state: 'related',
          suggestion: insertNumber(raw, related.insertAt, next),
          near: info.numbers,
          num: null,
          like: info.like,
          reason: info.inferredFirst && !info.explicit ? 'unnumbered-first' : 'series',
          series: info.label,
          inferredFirst: info.inferredFirst,
        });
      }
    }

    const typo = fullTypo(meta, index);
    if (typo) {
      return remember(index.analyzeCache, cacheKey, {
        state: 'similar', suggestion: null, near: [], num: querySeries ? querySeries.n : null,
        like: typo.text, reason: 'typo', series: null,
      });
    }
    return remember(index.analyzeCache, cacheKey, {
      state: 'free', suggestion: null, near: [], num: querySeries ? querySeries.n : null,
      like: null, reason: null, series: querySeries ? querySeries.label : null,
    });
  }

  function clauseTextScore(queryClause, candidateClause) {
    if (!queryClause.key || !candidateClause.key) return 0;
    if (queryClause.key === candidateClause.key) return 340;
    if (candidateClause.key.startsWith(queryClause.key)) return 310;
    if (candidateClause.key.includes(queryClause.key)) return 280;
    const relation = clauseRelation(queryClause, candidateClause, false, null);
    return relation ? 250 + relation.quality : 0;
  }

  function scoreSuggestionExact(query, item) {
    if (!query.key || !item.key) return 0;
    if (item.key === query.key) return 1300;
    if (item.key.startsWith(query.key)) return 1200;
    if (item.key.includes(query.key)) return 1120;
    let matched = 0;
    let quality = 0;
    for (const queryClause of query.clauses) {
      let best = 0;
      for (const candidateClause of item.clauses) {
        best = Math.max(best, clauseTextScore(queryClause, candidateClause));
      }
      if (best) { matched++; quality += best; }
    }
    if (matched === query.clauses.length && matched) return 980 + quality;
    // A complete intent inside a composite query is useful context, but scattered words are
    // deliberately not. This is what keeps "Tempter card fix" out of "Tempter fix".
    if (matched && query.clauses.length > 1) return 700 + quality;
    return 0;
  }

  function cheapMetaScore(query, item) {
    let best = cheapKeyScore(query.key, item.key, query.grams, item.grams);
    for (const queryClause of query.clauses) {
      const qGrams = queryClause.grams;
      for (const candidateClause of item.clauses) {
        best = Math.max(best, cheapKeyScore(queryClause.key, candidateClause.key,
          qGrams, candidateClause.grams));
        if (candidateClause.series) {
          best = Math.max(best, cheapKeyScore(queryClause.key, candidateClause.series.family,
            qGrams, candidateClause.familyGrams));
        }
      }
    }
    return best;
  }

  function scoreSuggestionFuzzy(query, item, stats) {
    let matched = 0;
    let quality = 0;
    for (const queryClause of query.clauses) {
      let best = null;
      for (const candidateClause of item.clauses) {
        const relation = clauseRelation(queryClause, candidateClause, true, stats);
        if (relation && (!best || relation.quality > best.quality)) best = relation;
      }
      if (best) { matched++; quality += best.quality; }
    }
    if (matched === query.clauses.length && matched) return 440 + quality;
    if (matched && query.clauses.length > 1) return 360 + quality;
    return 0;
  }

  function offerForItem(item, index) {
    const numberedClause = item.clauses.find((clause) => clause.series);
    if (numberedClause) {
      const info = familyInfo(index, numberedClause.series.family);
      const use = info ? replaceNumber(item.text, numberedClause.series, nextNumber(info)) : item.text;
      return { use, from: item.text, taken: false, reason: 'series', subject: item.text };
    }
    // Once a real numbered series exists, its earlier unnumbered spelling should lead to the
    // same next actionable result. A lone unnumbered title remains recall-only.
    for (const clause of item.clauses) {
      const info = familyInfo(index, clause.key);
      if (info && info.explicit) {
        return {
          use: insertNumber(item.text, clause.end, nextNumber(info)),
          from: item.text,
          taken: false,
          reason: 'series',
          subject: item.text,
        };
      }
    }
    return { use: item.text, from: '', taken: true, reason: 'duplicate', subject: item.text };
  }

  function pushOffer(rows, offer, score, rank, cap = 32) {
    const key = normalized(offer.use);
    const same = rows.findIndex((row) => row.key === key);
    if (same >= 0) {
      const old = rows[same];
      if (old.score > score || (old.score === score && old.rank <= rank)) return;
      rows.splice(same, 1);
    }
    let at = rows.length;
    while (at > 0 && (score > rows[at - 1].score ||
      (score === rows[at - 1].score && rank < rows[at - 1].rank))) at--;
    if (at >= cap) return;
    rows.splice(at, 0, { key, offer, score, rank });
    if (rows.length > cap) rows.pop();
  }

  function copyOffers(rows) {
    return rows.map((row) => ({ ...row }));
  }

  function suggest(typed, source, limit = 4) {
    const index = source && source.items ? source : buildIndex(source);
    const raw = text(typed, LIMITS.queryChars);
    const cap = Math.max(1, Math.min(LIMITS.results, Number(limit) || 4));
    const cacheKey = `${raw}\u0000${cap}`;
    if (index.suggestCache.has(cacheKey)) return copyOffers(index.suggestCache.get(cacheKey));
    const query = makeMeta(raw, 0);
    if (query.key.length < 2) return [];
    const offers = [];
    const fuzzy = [];
    index.stats.candidatesScored = 0;
    index.stats.distanceCalls = 0;
    for (const item of index.items) {
      index.stats.candidatesScored++;
      const score = scoreSuggestionExact(query, item);
      if (score) pushOffer(offers, offerForItem(item, index), score, item.rank);
      else pushShortlist(fuzzy, item, cheapMetaScore(query, item));
    }
    // Expensive typo work is confined to the best cheap candidates across the entire history.
    for (const row of fuzzy) {
      const score = scoreSuggestionFuzzy(query, row.value, index.stats);
      if (score) pushOffer(offers, offerForItem(row.value, index), score, row.value.rank);
    }
    const out = offers.slice(0, cap).map((row) => row.offer);
    remember(index.suggestCache, cacheKey, copyOffers(out));
    return copyOffers(out);
  }

  function match(queryValue, candidateValue) {
    const query = makeMeta(text(queryValue, LIMITS.queryChars), 0);
    const candidate = makeMeta(candidateValue, 0);
    if (!query.key || !candidate.key) return { matched: false, type: null, score: 0, tokens: [] };
    if (query.key === candidate.key) {
      return { matched: true, type: 'exact', score: 1000, tokens: query.tokens };
    }
    let exactClauses = 0;
    let exactQuality = 0;
    let bestTokens = [];
    for (const queryClause of query.clauses) {
      let best = null;
      for (const candidateClause of candidate.clauses) {
        const relation = clauseRelation(queryClause, candidateClause, false, null);
        if (relation && (!best || relation.quality > best.quality)) best = relation;
      }
      if (best) {
        exactClauses++;
        exactQuality += best.quality;
        if (queryClause.tokens.length > bestTokens.length) bestTokens = queryClause.tokens;
      }
    }
    if (exactClauses === query.clauses.length && exactClauses) {
      const exactShape = query.clauses.length === candidate.clauses.length;
      return {
        matched: true,
        type: exactShape ? 'exact' : 'related',
        score: (exactShape ? 900 : 700) + exactQuality,
        tokens: query.tokens,
      };
    }
    if (exactClauses) {
      return { matched: true, type: 'related', score: 680 + exactQuality, tokens: bestTokens };
    }
    let fuzzyClauses = 0;
    let fuzzyQuality = 0;
    for (const queryClause of query.clauses) {
      let best = null;
      for (const candidateClause of candidate.clauses) {
        const relation = clauseRelation(queryClause, candidateClause, true, null);
        if (relation && relation.fuzzy && (!best || relation.quality > best.quality)) best = relation;
      }
      if (best) { fuzzyClauses++; fuzzyQuality += best.quality; }
    }
    if (fuzzyClauses === query.clauses.length && fuzzyClauses) {
      return { matched: true, type: 'similar', score: 450 + fuzzyQuality, tokens: query.tokens };
    }
    return { matched: false, type: null, score: 0, tokens: [] };
  }

  return { LIMITS, buildIndex, analyze, suggest, match, normalized, clauseSpans };
});
