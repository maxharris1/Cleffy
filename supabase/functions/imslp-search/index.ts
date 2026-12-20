import { searchPreflight, type LocalSearchRow } from './preflight.ts';
import { withServerTiming, type RequestTiming, type TelemetryFields } from '../_shared/serverTiming.ts';
import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { SEARCH_TIMEOUT_COPY } from '../_shared/scoreSearchCopy.ts';
import {
    COMPOSER_FACETS,
    FORM_FACETS,
    categoriesInGroups,
    browseCategoryGroupsFor,
    categoryGroupsFor,
    facetBoost,
    facetTokens,
    hardFilterGroups,
    hasActiveFilters,
    parseFilters,
    parseSort,
    titleMatchesFilters,
    type RelaxedConstraint,
    type SearchFilters,
} from '../_shared/searchFacetData.ts';
import { browseFromIndex as queryBrowseIndex, type BrowseRpcClient } from '../_shared/imslpBrowse.ts';
import {
    checkRateLimit,
    clientKey,
    mwFetch,
    parseComposerFromTitle,
    serviceClient,
    workPageUrl,
} from '../_shared/imslp.ts';
import { POPULAR_WORKS, WORK_ALIASES } from '../_shared/popularWorks.ts';
import { CONTROL_BODY_MAX_BYTES, isJsonObject, PAYLOAD_TOO_LARGE, readCappedJson } from '../_shared/readCappedJson.ts';
import {
    aliasTitlesForQuery,
    buildSearchVariants,
    correctTokens,
    extractPeriod,
    foldAccents,
    labelTitlesForQuery,
    markTitlesUnverified,
    mergeAndRank,
    titlesForCachedMembership,
    tokenizeQuery,
    type PeriodEraId,
    type RankBatch,
    type RankedHit,
    type SearchVariant,
} from '../_shared/search.ts';

interface SearchHit {
    title: string;
    pageid: number;
    snippet: string;
    composer: string | null;
    imslpUrl: string;
}

interface MwSearchHit {
    title: string;
    pageid: number;
    snippet?: string;
    timestamp?: string;
}

interface TitleResolution {
    resolvedTitles: Map<string, string>;
    resolvedPageIds: Map<string, number>;
    /** folded resolved title → hard-filter categories the page belongs to */
    categoryHits: Map<string, Set<string>>;
    /** folded titles of chunks whose category lookup failed — unknown, not non-members */
    unverified: Set<string>;
}

/** Folded titles of the curated list — the ranking's popularity prior. */
const POPULAR_TITLES = new Set(POPULAR_WORKS.map((w) => foldAccents(w.title)));

/** Vocabulary the typo corrector snaps near-miss tokens to. */
const CORRECTION_VOCAB: Set<string> = (() => {
    const vocab = new Set<string>();
    const add = (word: string) => {
        const folded = foldAccents(word);
        if (folded.length >= 4) {
            vocab.add(folded);
        }
    };
    for (const work of POPULAR_WORKS) {
        add(work.composer);
    }
    for (const facet of COMPOSER_FACETS) {
        facet.tokens.forEach(add);
    }
    for (const facet of FORM_FACETS) {
        facet.tokens.forEach(add);
    }
    for (const alias of WORK_ALIASES) {
        for (const key of alias.keys) {
            key.split(' ').forEach(add);
        }
    }
    for (const word of [
        'major',
        'minor',
        'piano',
        'violin',
        'cello',
        'orchestra',
        'quartet',
        'quintet',
        'variations',
    ]) {
        add(word);
    }
    return vocab;
})();

const uniq = <T>(values: T[]): T[] => [...new Set(values)];

/** MediaWiki caps srlimit at 50 — page with sroffset to fill larger limits. */
const mwSearch = async (q: string, limit: number, what: 'text' | 'title' = 'text'): Promise<MwSearchHit[]> => {
    const hits: MwSearchHit[] = [];
    let offset = 0;
    while (hits.length < limit) {
        const batch = Math.min(50, limit - hits.length);
        const data = (await mwFetch({
            action: 'query',
            list: 'search',
            srsearch: q,
            // Body-text search by default: MW 1.18 defaults to title-only, which
            // misses nicknames; text mode also returns MW's own relevance order,
            // which the ranker blends in via rankBonus. One title variant
            // (buildSearchVariants) finds single works text search buries.
            srwhat: what,
            srnamespace: '0',
            srlimit: String(batch),
            sroffset: String(offset),
            srprop: 'snippet|timestamp',
        })) as {
            query?: { search?: MwSearchHit[] };
            continue?: { sroffset?: number };
        };
        const page = data.query?.search ?? [];
        if (page.length === 0) {
            break;
        }
        hits.push(...page);
        offset += page.length;
        if (page.length < batch) {
            break;
        }
    }
    return hits;
};

/**
 * Resolve redirects and (when live categories remain) check membership via
 * prop=categories. Cache-backed categories are filled separately.
 */
const resolveTitles = async (titles: string[], hardCategories: string[]): Promise<TitleResolution> => {
    const resolution: TitleResolution = {
        resolvedTitles: new Map(),
        resolvedPageIds: new Map(),
        categoryHits: new Map(),
        unverified: new Set(),
    };
    if (titles.length === 0) {
        return resolution;
    }
    const chunks: string[][] = [];
    for (let i = 0; i < titles.length; i += 40) {
        chunks.push(titles.slice(i, i + 40));
    }
    await Promise.all(
        chunks.map(async (chunk) => {
            try {
                const params: Record<string, string> = {
                    action: 'query',
                    titles: chunk.join('|'),
                    redirects: '1',
                };
                if (hardCategories.length > 0) {
                    params['prop'] = 'categories';
                    params['clcategories'] = hardCategories.map((c) => `Category:${c}`).join('|');
                    params['cllimit'] = 'max';
                }
                const data = (await mwFetch(params)) as {
                    query?: {
                        redirects?: Array<{ from: string; to: string }>;
                        pages?: Record<
                            string,
                            {
                                title?: string;
                                pageid?: number;
                                missing?: boolean;
                                categories?: Array<{ title?: string }>;
                            }
                        >;
                    };
                };
                for (const r of data.query?.redirects ?? []) {
                    resolution.resolvedTitles.set(r.from, r.to);
                }
                for (const page of Object.values(data.query?.pages ?? {})) {
                    if (page.missing || !page.title) {
                        continue;
                    }
                    if (typeof page.pageid === 'number') {
                        resolution.resolvedPageIds.set(page.title, page.pageid);
                    }
                    if (page.categories?.length) {
                        const names = new Set<string>();
                        for (const cat of page.categories) {
                            const name = cat.title?.replace(/^Category:/i, '').trim();
                            if (name) {
                                names.add(name);
                            }
                        }
                        if (names.size > 0) {
                            resolution.categoryHits.set(foldAccents(page.title), names);
                        }
                    }
                }
            } catch {
                if (hardCategories.length > 0) {
                    for (const title of chunk) {
                        resolution.unverified.add(foldAccents(title));
                    }
                }
            }
        }),
    );
    return resolution;
};

const mergeCategoryHits = (into: Map<string, Set<string>>, title: string, category: string) => {
    const folded = foldAccents(title);
    const existing = into.get(folded);
    if (existing) {
        existing.add(category);
    } else {
        into.set(folded, new Set([category]));
    }
};

const toHit = (title: string, pageid: number, snippet = ''): SearchHit => ({
    title,
    pageid,
    snippet,
    composer: parseComposerFromTitle(title),
    imslpUrl: workPageUrl(title),
});

const periodSource = (queryEras: PeriodEraId[], chipEras: PeriodEraId[]): 'query' | 'chip' | 'both' | null => {
    if (queryEras.length === 0 && chipEras.length === 0) {
        return null;
    }
    if (queryEras.length > 0 && chipEras.length > 0) {
        return 'both';
    }
    return queryEras.length > 0 ? 'query' : 'chip';
};

const browseFromIndex = async (
    filters: SearchFilters,
    limit: number,
    offset: number,
    sort: ReturnType<typeof parseSort>,
): Promise<{
    results: SearchHit[];
    total: number;
    indexReady: boolean;
    hasMore: boolean;
    notReady: string[];
}> => {
    const groups = browseCategoryGroupsFor(filters);
    const needed = categoriesInGroups(groups);
    const browsed = await queryBrowseIndex(serviceClient() as BrowseRpcClient | null, {
        groups,
        needed,
        sort,
        limit,
        offset,
        popularTitles: POPULAR_WORKS.map((w) => w.title),
    });
    return {
        results: browsed.rows.map((row) => toHit(row.page_title, row.page_id)),
        total: browsed.total,
        indexReady: browsed.indexReady,
        hasMore: browsed.hasMore,
        notReady: browsed.notReady,
    };
};

const fillCachedMembership = async (
    titles: string[],
    cachedCategories: string[],
    resolution: TitleResolution,
): Promise<void> => {
    if (titles.length === 0 || cachedCategories.length === 0) {
        return;
    }
    const admin = serviceClient();
    if (!admin) {
        markTitlesUnverified(titles, resolution.unverified);
        return;
    }
    const { data, error } = await admin.rpc('imslp_titles_in_categories', {
        titles,
        categories: cachedCategories,
    });
    if (error || !Array.isArray(data)) {
        markTitlesUnverified(titles, resolution.unverified);
        return;
    }
    for (const row of data as Array<{ page_title?: string; category?: string }>) {
        if (row.page_title && row.category) {
            mergeCategoryHits(resolution.categoryHits, row.page_title, row.category);
        }
    }
};

const LOCAL_SEARCH_MIN_HITS = 5;

const searchLocalCatalog = async (
    tokens: string[],
    aliasTitles: string[],
    limit: number,
): Promise<LocalSearchRow[] | null> => {
    const admin = serviceClient();
    if (!admin) {
        return null;
    }
    const { data, error } = await admin.rpc('imslp_search_works', {
        p_tokens: tokens,
        p_alias_titles: aliasTitles,
        p_limit: limit,
    });
    if (error || !Array.isArray(data)) {
        return null;
    }
    return data as LocalSearchRow[];
};

const categoriesMissingSnapshot = async (categories: string[]): Promise<string[]> => {
    if (categories.length === 0) {
        return [];
    }
    const admin = serviceClient();
    if (!admin) {
        return [...categories];
    }
    const { data, error } = await admin.rpc('imslp_index_ready', { categories });
    if (error || !Array.isArray(data)) {
        return [...categories];
    }
    return data as string[];
};

// PostgREST calls are often more expensive than the query. The bundled
// lookup returns the exact same ranked candidates and category gaps. Keep
// the original RPCs for databases still rolling out the migration.
const searchSnapshot = async (categories: string[], tokens: string[], aliases: string[], limit: number) => {
    const admin = serviceClient();
    if (admin && categories.length && (tokens.length || aliases.length)) {
        const { data, error } = await admin.rpc('imslp_search_snapshot', {
            p_categories: categories,
            p_tokens: tokens,
            p_alias_titles: aliases,
            p_limit: limit,
        });
        if (!error && Array.isArray(data?.missing) && Array.isArray(data?.hits)) {
            return { missing: data.missing as string[], hits: data.hits as LocalSearchRow[] };
        }
    }
    const missing = await categoriesMissingSnapshot(categories);
    const hits =
        !missing.length && (tokens.length || aliases.length) ? await searchLocalCatalog(tokens, aliases, limit) : null;
    return { missing, hits };
};

type SearchSpan = 'rl' | 'search_preflight' | 'catalog' | 'mw_search' | 'browse';
const handleSearch = async (req: Request, timing: RequestTiming<SearchSpan>, fields: TelemetryFields) => {
    if (req.method === 'OPTIONS') {
        return optionsResponse(600);
    }
    if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    const client = clientKey(req);
    const denied = (retryAfterSec: number) => jsonResponse({ error: 'Too many requests', retryAfterSec }, 429);
    const reserve = async () => {
        const rate = await timing.time('rl', () => checkRateLimit(`search:${client}`, 40, 60_000));
        return rate.ok ? null : denied(rate.retryAfterSec);
    };

    const read = await readCappedJson(req, CONTROL_BODY_MAX_BYTES);
    const input = read.ok && isJsonObject(read.value) ? read.value : null;
    const q = typeof input?.q === 'string' ? input.q.trim() : '';
    const hasSearchableQuery = /[\p{L}\p{N}]/u.test(q);
    // Only prepare ordinary, bounded queries before admission. Charge malformed,
    // large, punctuation-only and browse requests through the original gate.
    const batch =
        q.length >= 2 &&
        q.length <= 256 &&
        hasSearchableQuery &&
        (input?.limit === undefined || Number.isInteger(input.limit)) &&
        (input?.offset === undefined || Number.isInteger(input.offset));
    if (!batch) {
        const refusal = await reserve();
        if (refusal) return refusal;
    }
    if (!read.ok) {
        return read.status === 413
            ? jsonResponse(PAYLOAD_TOO_LARGE, 413)
            : jsonResponse({ error: 'Invalid JSON body' }, 400);
    }
    if (!isJsonObject(read.value)) {
        return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }
    const body = read.value as {
        q?: string;
        limit?: number;
        offset?: number;
        filters?: unknown;
        sort?: unknown;
    };

    const filters = parseFilters(body.filters);
    const sort = parseSort(body.sort);
    const activeFilters = hasActiveFilters(filters);

    if (q.length < 2 && !activeFilters) {
        return jsonResponse({ error: 'Query must be at least 2 characters' }, 400);
    }

    const limit = Math.min(Math.max(Number(body.limit) || 100, 1), 300);
    const offset = Math.min(Math.max(Number(body.offset) || 0, 0), 10_000);

    try {
        if (q.length >= 2 && !hasSearchableQuery) {
            return jsonResponse({
                results: [],
                total: 0,
                mode: 'search',
                indexReady: true,
                hasMore: false,
                filterRelaxed: false,
                relaxed: [],
                period: null,
            });
        }

        if (q.length < 2 && activeFilters) {
            const browsed = await timing.time('browse', () => browseFromIndex(filters, limit, offset, sort));
            return jsonResponse({
                results: browsed.results,
                total: browsed.total,
                mode: 'browse',
                indexReady: browsed.indexReady,
                hasMore: browsed.hasMore,
                notReady: browsed.notReady,
                filterRelaxed: false,
                relaxed: [],
                period: null,
            });
        }

        const extracted = extractPeriod(q);
        const queryEras = filters.ignoreQueryPeriod ? [] : extracted.eraIds;
        const chipEras = (filters.eras ?? []) as PeriodEraId[];
        const eraIds = uniq<PeriodEraId>([...queryEras, ...chipEras]);
        const searchQ = extracted.rest.length > 0 ? extracted.rest : q;
        const typedFilters: SearchFilters = { ...filters, eras: eraIds };

        // Hard groups: instrument, era, form, composer. Relaxation drops era
        // then instrument only; forms and composers stay required.
        const instrumentGroups = hardFilterGroups({ instruments: typedFilters.instruments });
        const eraGroups = hardFilterGroups({ eras: typedFilters.eras });
        const allGroups = categoryGroupsFor(typedFilters);
        const hardCategories = allGroups.flat();
        let tokens = tokenizeQuery(searchQ);
        // A curated label typed in full ("Prelude in C major (WTC I)") names its
        // page outright; it leads the nickname aliases.
        const labelTitles = labelTitlesForQuery(searchQ, POPULAR_WORKS);
        let aliasTitles = uniq([...labelTitles, ...aliasTitlesForQuery(q, WORK_ALIASES)]);

        const candidateLimit = Math.min(300, Math.max(limit * 2, 150));
        const admin = batch && hardCategories.length && (tokens.length || aliasTitles.length) ? serviceClient() : null;
        const result = admin
            ? await timing.time('search_preflight', () =>
                  searchPreflight(admin, client, hardCategories, tokens, aliasTitles, candidateLimit),
              )
            : undefined;
        if (result?.kind === 'denied') return denied(result.retryAfterSec);
        if (batch && result?.kind !== 'admitted') {
            const refusal = await reserve();
            if (refusal) return refusal;
        }
        const { missing: missingSnapshots, hits: localRows } =
            (result?.kind === 'admitted' ? result.snapshot : undefined) ??
            (await timing.time('catalog', () => searchSnapshot(hardCategories, tokens, aliasTitles, candidateLimit)));
        const liveCategories = hardCategories.filter((c) => missingSnapshots.includes(c));
        const cachedCategories = hardCategories.filter((c) => !missingSnapshots.includes(c));
        fields.missingCategories = missingSnapshots.length;
        fields.catalogCandidates = localRows?.length ?? 0;

        const batches: RankBatch[] = [];
        const pushAliasBatch = (titles: string[]) => {
            if (titles.length > 0) {
                batches.push({
                    variant: { q: '__alias__', weight: 0 },
                    hits: titles.map((title) => ({ title, pageid: 0 })),
                });
            }
        };

        const resolution: TitleResolution = {
            resolvedTitles: new Map(),
            resolvedPageIds: new Map(),
            categoryHits: new Map(),
            unverified: new Set(),
        };

        const rank = (requiredGroups: string[][]): RankedHit[] => {
            const ranked = mergeAndRank(batches, {
                query: searchQ,
                tokens,
                aliasTitles,
                exactTitles: labelTitles,
                popularTitles: POPULAR_TITLES,
                resolvedTitles: resolution.resolvedTitles,
                resolvedPageIds: resolution.resolvedPageIds,
                categoryHits: resolution.categoryHits,
                unverifiedTitles: resolution.unverified,
                requiredGroups,
                extraScore: (title) => facetBoost(title, typedFilters),
            });
            if ((typedFilters.keys ?? []).length === 0) {
                return ranked;
            }
            return ranked.filter((h) => titleMatchesFilters(h.title, typedFilters));
        };

        // Fast path: query the 244k-work local Postgres mirror first when all
        // active categories are snapshot-backed, avoiding 2–14 live IMSLP HTTP
        // round-trips on ~95% of searches.
        let usedLocalOnly = false;
        let ranked: RankedHit[] = [];
        if (liveCategories.length === 0 && (tokens.length > 0 || aliasTitles.length > 0)) {
            if (localRows && localRows.length > 0) {
                const localHits: MwSearchHit[] = [];
                for (const row of localRows) {
                    if (!row.page_title || typeof row.page_id !== 'number') {
                        continue;
                    }
                    localHits.push({
                        title: row.page_title,
                        pageid: row.page_id,
                        timestamp: row.touched ?? undefined,
                    });
                    resolution.resolvedPageIds.set(row.page_title, row.page_id);
                    if (Array.isArray(row.categories)) {
                        for (const cat of row.categories) {
                            mergeCategoryHits(resolution.categoryHits, row.page_title, cat);
                        }
                    }
                }
                if (localHits.length > 0) {
                    batches.push({ variant: { q: searchQ, weight: 1.0 }, hits: localHits });
                    pushAliasBatch(aliasTitles);
                    const localRanked = rank(allGroups);
                    const hasExactAlias =
                        aliasTitles.length > 0 && localRanked.some((h) => aliasTitles.includes(h.title));
                    if (localRanked.length >= LOCAL_SEARCH_MIN_HITS || hasExactAlias) {
                        ranked = localRanked;
                        usedLocalOnly = true;
                    }
                }
            }
        }

        const perQuery = Math.min(50, Math.max(limit, 30));
        const collectTitles = (): string[] => {
            const seen = new Set<string>();
            for (const batch of batches) {
                for (const hit of batch.hits) {
                    seen.add(hit.title);
                }
            }
            return [...seen];
        };

        const fillMembership = async (titles: string[]) => {
            await fillCachedMembership(
                titlesForCachedMembership(titles, resolution.resolvedTitles),
                cachedCategories,
                resolution,
            );
        };

        fields.catalogOnly = usedLocalOnly;
        if (!usedLocalOnly) {
            const variants = buildSearchVariants(searchQ, { aliasTitles, facetTokens: facetTokens(typedFilters) });
            let variantFailures = 0;
            let lastVariantError: unknown;
            const liveBatches: RankBatch[] = await Promise.all(
                variants.map(async (variant: SearchVariant) => {
                    try {
                        return {
                            variant,
                            hits: await timing.time('mw_search', () => mwSearch(variant.q, perQuery, variant.what)),
                        };
                    } catch (err) {
                        variantFailures += 1;
                        lastVariantError = err;
                        return { variant, hits: [] as MwSearchHit[] };
                    }
                }),
            );
            batches.push(...liveBatches);
            if (batches.every((b) => b.variant.q !== '__alias__')) {
                pushAliasBatch(aliasTitles);
            }
            if (
                variants.length > 0 &&
                variantFailures === variants.length &&
                aliasTitles.length === 0 &&
                batches.length === 0
            ) {
                throw lastVariantError instanceof Error ? lastVariantError : new Error('Score search failed');
            }

            const unresolved = collectTitles().filter(
                (t) => !resolution.resolvedPageIds.has(t) && !resolution.resolvedTitles.has(t),
            );
            const liveResolution = await resolveTitles(unresolved, liveCategories);
            for (const [from, to] of liveResolution.resolvedTitles) {
                resolution.resolvedTitles.set(from, to);
            }
            for (const [title, id] of liveResolution.resolvedPageIds) {
                resolution.resolvedPageIds.set(title, id);
            }
            for (const [title, cats] of liveResolution.categoryHits) {
                for (const cat of cats) {
                    mergeCategoryHits(resolution.categoryHits, title, cat);
                }
            }
            for (const title of liveResolution.unverified) {
                resolution.unverified.add(title);
            }
            await fillMembership(unresolved);
            ranked = rank(allGroups);
        }

        if (ranked.length < 5) {
            const corrected = correctTokens(tokens, CORRECTION_VOCAB);
            if (corrected) {
                const correctedQ = corrected.join(' ');
                try {
                    fields.catalogOnly = false;
                    batches.push({
                        variant: { q: correctedQ, weight: 0.9 },
                        hits: await mwSearch(correctedQ, perQuery),
                    });
                } catch {
                    // corrected query is best-effort
                }
                const correctedAliases = aliasTitlesForQuery(correctedQ, WORK_ALIASES).filter(
                    (t) => !aliasTitles.includes(t),
                );
                pushAliasBatch(correctedAliases);
                aliasTitles = [...aliasTitles, ...correctedAliases];
                tokens = [...new Set([...tokens, ...corrected])];

                const unresolved = collectTitles().filter(
                    (t) => !resolution.resolvedPageIds.has(t) && !resolution.resolvedTitles.has(t),
                );
                const extra = await resolveTitles(unresolved, liveCategories);
                for (const t of unresolved) {
                    resolution.unverified.delete(foldAccents(t));
                }
                for (const [from, to] of extra.resolvedTitles) {
                    resolution.resolvedTitles.set(from, to);
                }
                for (const [title, id] of extra.resolvedPageIds) {
                    resolution.resolvedPageIds.set(title, id);
                }
                for (const [title, cats] of extra.categoryHits) {
                    resolution.categoryHits.set(title, cats);
                }
                for (const title of extra.unverified) {
                    resolution.unverified.add(title);
                }
                await fillMembership(unresolved);
                ranked = rank(allGroups);
            }
        }

        // Too few survivors: let go of the era first (the softer axis), then the
        // instrument, and only when doing so actually finds more. Forms and
        // composers stay hard.
        const relaxed: RelaxedConstraint[] = [];
        if (eraGroups.length > 0 && ranked.length < 5) {
            const withoutEra = rank(categoryGroupsFor({ ...typedFilters, eras: undefined }));
            if (withoutEra.length > ranked.length) {
                ranked = withoutEra;
                relaxed.push('era');
            }
        }
        if (instrumentGroups.length > 0 && ranked.length < 5) {
            const withoutInstrument = rank(
                categoryGroupsFor({ ...typedFilters, eras: undefined, instruments: undefined }),
            );
            if (withoutInstrument.length > ranked.length) {
                ranked = withoutInstrument;
                relaxed.push('instrument');
                if (eraGroups.length > 0 && !relaxed.includes('era')) {
                    relaxed.push('era');
                }
            }
        }

        if (sort === 'title') {
            ranked.sort((a, b) => a.title.localeCompare(b.title));
        } else if (sort === 'recent') {
            ranked.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '') || b.score - a.score);
        }

        const page = ranked.slice(offset, offset + limit);
        const filterRelaxed = relaxed.length > 0;
        const results = page.map((h) => toHit(h.title, h.pageid, h.snippet));
        const source = periodSource(queryEras, chipEras);

        return jsonResponse({
            results,
            total: ranked.length,
            mode: 'search',
            filterRelaxed,
            relaxed,
            indexReady: true,
            hasMore: ranked.length > offset + page.length,
            period: source ? { eraIds, source } : null,
        });
    } catch (err) {
        const raw = err instanceof Error ? err.message : 'Score search failed';
        const message = /canceling statement|statement timeout/i.test(raw) ? SEARCH_TIMEOUT_COPY : raw;
        return jsonResponse({ error: message }, 502);
    }
};

Deno.serve(withServerTiming('imslp-search', handleSearch));
