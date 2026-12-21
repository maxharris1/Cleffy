// Replay the local-only branch of imslp-search on the frozen SQL output.
// Bundle with the repository's Rolldown so the UI's TS imports resolve.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { displayWorkTitle } from '../../../src/features/imslp/imslpDisplay.ts';
import { POPULAR_WORKS, WORK_ALIASES } from '../../../supabase/functions/_shared/popularWorks.ts';
import {
    aliasTitlesForQuery,
    extractPeriod,
    foldAccents,
    labelTitlesForQuery,
    mergeAndRank,
    tokenizeQuery,
} from '../../../supabase/functions/_shared/search.ts';
import { categoryGroupsFor, facetBoost } from '../../../supabase/functions/_shared/searchFacetData.ts';

const filters = { instruments: ['piano'], eras: [] };
const popularTitles = new Set(POPULAR_WORKS.map((w) => foldAccents(w.title)));
const requiredGroups = categoryGroupsFor(filters);
const fixtures = new Map();
const runs = [];
for (const line of readFileSync(0, 'utf8').trim().split('\n')) {
    const { hits, term: query, ...trial } = JSON.parse(line);
    assert.equal(hits.length, 200);
    const tokens = tokenizeQuery(query);
    assert.deepEqual(tokens, [query.toLowerCase()]);
    assert.deepEqual(extractPeriod(query).eraIds, []);
    assert.deepEqual(aliasTitlesForQuery(query, WORK_ALIASES), []);
    assert.deepEqual(labelTitlesForQuery(query, POPULAR_WORKS), []);
    const categoryHits = new Map();
    const inputs = hits.map(({ page_title: title, page_id: pageid, categories, touched: timestamp }) => {
        const key = foldAccents(title);
        const cats = categoryHits.get(key) ?? new Set();
        for (const category of categories) cats.add(category);
        categoryHits.set(key, cats);
        return { title, pageid, timestamp };
    });
    const ranked = mergeAndRank([{ variant: { q: query, weight: 1 }, hits: inputs }], {
        query,
        tokens,
        popularTitles,
        categoryHits,
        requiredGroups,
        extraScore: (title) => facetBoost(title, filters),
    });
    assert.ok(ranked.length >= 10);
    const page = ranked.slice(0, 100);
    const labels = page.map((hit) => {
        const { work, composer } = displayWorkTitle(hit.title);
        return [work, composer].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    });
    let textHash = 0;
    for (const c of labels.join('|')) textHash = (textHash * 31 + c.charCodeAt(0)) | 0;
    const ids = inputs.map((h) => h.pageid);
    const key = query + '/' + ids.join(',');
    if (!fixtures.has(key))
        fixtures.set(key, { id: fixtures.size, query, ids, page: page.map((h) => h.pageid), textHash });
    runs.push({ ...trial, fixture: fixtures.get(key).id });
}
assert.equal(runs.length, 160);
for (const fixture of fixtures.values()) process.stdout.write(JSON.stringify(fixture) + '\n');
for (const run of runs) process.stdout.write(JSON.stringify(run) + '\n');
