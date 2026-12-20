import {
    useCallback,
    useDeferredValue,
    useEffect,
    useEffectEvent,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';

import {
    displayWorkTitle,
    friendlySearchError,
    hasSearchableQuery,
    highlightRanges,
    searchTokens,
    splitSearchResults,
} from '@/features/imslp/imslpDisplay';
import { instantMatches, type DisplayHit } from './instantMatches';
import {
    cachedSearch,
    canPrefetchImslpWork,
    prefetchImslpWork,
    searchImslp,
    type ImslpPeriod,
    type ImslpSearchHit,
} from '@/features/imslp/imslpApi';
import { ImslpScoreCard } from '@/features/imslp/ImslpScoreCard';
import { readImslpView, writeImslpView, type ImslpView } from '@/features/imslp/imslpPrefs';
import {
    filterPopularWorks,
    groupPopularByComposer,
    POPULAR_WORKS,
    popularWorkTags,
    type PopularWork,
} from '@/features/imslp/popularWorks';
import {
    buildSearchFilters,
    categoryBackedFilters,
    ERA_FACETS,
    FACET_DIMENSIONS,
    facetValuesFor,
    filtersToStatusParts,
    hasActiveFilters,
    INSTRUMENT_FACETS,
    joinLabels,
    labelsForCategories,
    MAX_FILTERS_PER_DIMENSION,
    type FacetDimension,
    type RelaxedConstraint,
    type SearchSort,
} from '@/features/imslp/searchFacets';
import { Button } from '@/ui/Button';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { ViewToggle } from '@/ui/ViewToggle';
import { chipClassName, chipRowClassName } from '@/ui/classNames';
import { ChevronRightIcon, CloseIcon, SearchIcon } from '@/ui/icons';

interface ImslpSearchPanelProps {
    disabled?: boolean;
    onSelectTitle: (title: string) => void;
}

const DEFAULT_SEARCH_LIMIT = 100;

/**
 * Cleffy's OMR reads piano music, so the search starts piano-scoped. The chip
 * also covers IMSLP's keyboard, harpsichord and clavichord works (Bach's WTC is
 * never "For piano"), see INSTRUMENT_FACETS.
 */
const DEFAULT_INSTRUMENT = 'piano';

/** The library shelf's exact columns — both pages fill the same shell width. */
const GRID_UL_CLASS = 'grid grid-cols-2 gap-x-5 gap-y-7 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6';

const SEARCH_FIELD_CLASS =
    'landing-input imslp-search-input h-[52px] w-full rounded-xl border-[1.5px] border-field-line bg-white pr-12 pl-[42px] text-base text-ink outline-none transition-colors placeholder:text-ink-muted';

const COLUMNS_CLASS = 'columns-[2_420px] gap-x-14';

const RULED_UL_CLASS = 'border-b border-hairline';

const ROW_BUTTON_CLASS =
    'flex min-h-[60px] w-full cursor-pointer items-center justify-between gap-3 px-1 py-2 text-left text-ink transition-colors hover:bg-ink/5 disabled:cursor-default disabled:opacity-50';

const EYEBROW_CLASS = 'text-[12px] font-semibold uppercase tracking-[0.08em] text-ink-muted';

const RowChevron = () => (
    <span className="flex-none text-ink-muted">
        <ChevronRightIcon size={18} aria-hidden="true" />
    </span>
);

const setsEqual = (a: Set<string>, b: Set<string>): boolean => {
    if (a.size !== b.size) {
        return false;
    }
    for (const v of a) {
        if (!b.has(v)) {
            return false;
        }
    }
    return true;
};

const toggleInSet = (prev: Set<string>, id: string): Set<string> => {
    const next = new Set(prev);
    if (next.has(id)) {
        next.delete(id);
    } else {
        next.add(id);
    }
    return next;
};

const highlightMatches = (text: string, tokens: string[]): ReactNode => {
    const ranges = tokens.length > 0 && text ? highlightRanges(text, tokens) : [];
    if (ranges.length === 0) {
        return text;
    }
    const parts: ReactNode[] = [];
    let cursor = 0;
    for (const { start, end } of ranges) {
        if (start > cursor) {
            parts.push(<span key={`t${cursor}`}>{text.slice(cursor, start)}</span>);
        }
        parts.push(
            <mark key={`m${start}`} className="imslp-hit-mark">
                {text.slice(start, end)}
            </mark>,
        );
        cursor = end;
    }
    if (cursor < text.length) {
        parts.push(<span key={`t${cursor}`}>{text.slice(cursor)}</span>);
    }
    return parts;
};

export const ImslpSearchPanel = ({ disabled = false, onSelectTitle }: ImslpSearchPanelProps) => {
    const searchId = useId();
    const searchRef = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
        // Continue keyboard input after following Find. Do not steal focus on
        // a deep link or bring up the software keyboard during touch navigation.
        if (document.activeElement?.matches('a[href="/search"]') && !window.matchMedia?.('(pointer: coarse)').matches) {
            searchRef.current?.focus({ preventScroll: true });
        }
    }, []);
    const [query, setQuery] = useState('');
    const [resultKey, setResultKey] = useState<string | null>(null);
    const [results, setResults] = useState<ImslpSearchHit[] | null>(null);
    const [searching, setSearching] = useState(false);
    const [searchError, setSearchError] = useState<string | null>(null);
    const [filterRelaxed, setFilterRelaxed] = useState(false);
    const [relaxed, setRelaxed] = useState<RelaxedConstraint[]>([]);
    const [total, setTotal] = useState(0);
    const [hasMore, setHasMore] = useState(false);
    const [indexReady, setIndexReady] = useState(true);
    const [notReady, setNotReady] = useState<string[]>([]);
    const [period, setPeriod] = useState<ImslpPeriod | null>(null);
    const [searchMode, setSearchMode] = useState<'browse' | 'search' | null>(null);
    const [dimension, setDimension] = useState<FacetDimension>('composer');
    const [composerIds, setComposerIds] = useState<Set<string>>(() => new Set());
    const [instrumentIds, setInstrumentIds] = useState<Set<string>>(() => new Set([DEFAULT_INSTRUMENT]));
    const [formIds, setFormIds] = useState<Set<string>>(() => new Set());
    const [keyIds, setKeyIds] = useState<Set<string>>(() => new Set());
    const [eraIds, setEraIds] = useState<Set<string>>(() => new Set());
    const [ignoreQueryPeriod, setIgnoreQueryPeriod] = useState(false);
    const [sort, setSort] = useState<SearchSort>('relevance');
    const [view, setView] = useState<ImslpView>(readImslpView);

    const seqRef = useRef(0);
    const abortRef = useRef<AbortController | null>(null);
    const [searchTick, setSearchTick] = useState(0);
    const immediateRef = useRef(false);
    const activeSearch = useRef<string | null>(null);
    /** Show-more params staged by the click for the tick effect to consume. */
    const moreRef = useRef<{ limit: number; offset: number } | null>(null);
    const [moreTick, setMoreTick] = useState(0);
    const [errorKey, setErrorKey] = useState<string | null>(null);

    const filters = useMemo(
        () =>
            buildSearchFilters({
                composerIds,
                instrumentIds,
                formIds,
                keyIds,
                eraIds,
                ignoreQueryPeriod,
            }),
        [composerIds, instrumentIds, formIds, keyIds, eraIds, ignoreQueryPeriod],
    );
    const isDefaultFilterState =
        setsEqual(instrumentIds, new Set([DEFAULT_INSTRUMENT])) &&
        composerIds.size === 0 &&
        formIds.size === 0 &&
        keyIds.size === 0 &&
        eraIds.size === 0;
    const isDefaultState = isDefaultFilterState && sort === 'relevance' && query.trim() === '';

    const q = query.trim();
    const punctuationOnly = q.length >= 2 && !hasSearchableQuery(q);
    const isLiveQuery = q.length >= 2 || (categoryBackedFilters(filters) && !isDefaultFilterState);
    const requestKey = (nextQ: string, nextFilters: unknown, nextSort: SearchSort) =>
        `${nextQ}\0${JSON.stringify(nextFilters)}\0${nextSort}`;
    const key = requestKey(q, filters, sort);
    const liveError = searchError && errorKey === key ? searchError : null;
    const current = resultKey === key;
    const cached = !current && isLiveQuery ? cachedSearch(q, { filters, sort, limit: DEFAULT_SEARCH_LIMIT }) : null;

    const applyResponse = (response: Awaited<ReturnType<typeof searchImslp>>, append: boolean, seq: number) => {
        if (seq !== seqRef.current) {
            return;
        }
        setResultKey(key);
        setResults((prev) => {
            if (!append || !prev) {
                return response.results;
            }
            const seen = new Set(prev.map((h) => h.pageid));
            const extra = response.results.filter((h) => !seen.has(h.pageid));
            return [...prev, ...extra];
        });
        setFilterRelaxed(response.filterRelaxed);
        setRelaxed(response.relaxed);
        setTotal(response.total);
        setHasMore(response.hasMore);
        setIndexReady(response.indexReady);
        setNotReady(response.notReady ?? []);
        setPeriod(response.period);
        setSearchMode(response.mode ?? (q.length >= 2 ? 'search' : 'browse'));
        setSearchError(null);
        setErrorKey(null);
    };

    const runSearch = useEffectEvent(
        async (
            nextQ: string,
            nextFilters = filters,
            nextSort = sort,
            opts: { limit?: number; offset?: number; append?: boolean } = {},
        ) => {
            const trimmed = nextQ.trim();
            const withFilters = hasActiveFilters(nextFilters);
            const seq = ++seqRef.current;
            abortRef.current?.abort();
            const controller = new AbortController();
            abortRef.current = controller;
            activeSearch.current = key;
            setSearching(true);
            setSearchError(null);
            setErrorKey(null);
            try {
                const response = await searchImslp(trimmed, {
                    limit: opts.limit ?? DEFAULT_SEARCH_LIMIT,
                    offset: opts.offset ?? 0,
                    filters: withFilters ? nextFilters : undefined,
                    sort: nextSort,
                    signal: controller.signal,
                });
                applyResponse(response, opts.append === true, seq);
            } catch (err) {
                if (seq !== seqRef.current) {
                    return;
                }
                if (err instanceof DOMException && err.name === 'AbortError') {
                    return;
                }
                setSearchError(friendlySearchError(err));
                setErrorKey(requestKey(trimmed, nextFilters, nextSort));
            } finally {
                if (seq === seqRef.current) {
                    activeSearch.current = null;
                    setSearching(false);
                }
            }
        },
    );

    const resetSearch = useCallback(
        (nextResults: ImslpSearchHit[] | null, mode: 'search' | null) => {
            seqRef.current++;
            abortRef.current?.abort();
            setResultKey(nextResults ? key : null);
            setResults(nextResults);
            setSearching(false);
            setSearchError(null);
            setFilterRelaxed(false);
            setRelaxed([]);
            setTotal(0);
            setHasMore(false);
            setIndexReady(true);
            setNotReady([]);
            setPeriod(null);
            setSearchMode(mode);
            setErrorKey(null);
        },
        [key],
    );

    useEffect(() => {
        // Invalidate on edit, not when the next debounce finally fires.
        seqRef.current++;
        abortRef.current?.abort();
        activeSearch.current = null;
        const delay =
            immediateRef.current || !isLiveQuery || cachedSearch(q, { filters, sort, limit: DEFAULT_SEARCH_LIMIT })
                ? 0
                : 120;
        immediateRef.current = false;
        const handle = window.setTimeout(() => {
            if (punctuationOnly) {
                resetSearch([], 'search');
                return;
            }
            if (!isLiveQuery) {
                resetSearch(null, null);
                return;
            }
            void runSearch(q, filters, sort, { limit: DEFAULT_SEARCH_LIMIT, offset: 0 });
        }, delay);
        return () => window.clearTimeout(handle);
    }, [q, filters, sort, isLiveQuery, punctuationOnly, searchTick, key, resetSearch]);

    useEffect(() => {
        moreRef.current = null;
    }, [q, filters, sort]);

    const appendSearchPage = useEffectEvent(() => {
        const params = moreRef.current;
        if (!params) {
            return;
        }
        moreRef.current = null;
        void runSearch(q, filters, sort, { ...params, append: true });
    });

    useEffect(() => {
        appendSearchPage();
    }, [moreTick]);

    useEffect(
        () => () => {
            abortRef.current?.abort();
        },
        [],
    );

    const searchNow = () => {
        immediateRef.current = true;
        setSearchTick((t) => t + 1);
    };

    const submitNow = () => {
        if (activeSearch.current !== key) searchNow();
        searchRef.current?.blur();
    };

    // The Popular shelf has many rows. Let the input and filters mount
    // first, and never let a deferred shelf compete with a real query.
    const readyForShelf = useDeferredValue(true, false);
    const showCurated = !isLiveQuery && readyForShelf;
    const showResults = isLiveQuery && current && results !== null;
    const tokens = useMemo(() => searchTokens(q), [q]);

    const curatedWorks = useMemo(
        () =>
            filterPopularWorks(POPULAR_WORKS, {
                composerIds,
                instrumentIds,
                formIds,
                keyIds,
                eraIds,
            }),
        [composerIds, instrumentIds, formIds, keyIds, eraIds],
    );
    const curatedGroups = useMemo(() => groupPopularByComposer(curatedWorks), [curatedWorks]);

    const preview = useMemo(
        () =>
            !current && !cached && !liveError && isLiveQuery && sort === 'relevance' && !punctuationOnly
                ? instantMatches(q, curatedWorks)
                : [],
        [current, cached, liveError, isLiveQuery, sort, punctuationOnly, q, curatedWorks],
    );
    const visible =
        results && (showResults || (liveError && results.length > 0)) ? results : (cached?.results ?? preview);
    const { best, more } = useMemo(() => splitSearchResults(visible), [visible]);

    // Touch users have no hover lead time. Only speculate on one settled
    // candidate and let a tap join the very same request.
    // A single unambiguous Popular match signals intent. Do not fetch a
    // random anthology for a broad composer or a typo with many results.
    const topTitle =
        preview.length === 1
            ? preview[0]?.title
            : visible.length === 1 || (best[0] && curatedWorks.some((w) => w.title === best[0]?.title))
              ? best[0]?.title
              : undefined;
    useEffect(() => {
        if (disabled || q.length < 4 || !topTitle || liveError || sort !== 'relevance') return;
        const timer = window.setTimeout(() => prefetchImslpWork(topTitle), 160);
        return () => window.clearTimeout(timer);
    }, [disabled, q, key, topTitle, liveError, sort]);

    const inferredEraIds =
        current && period?.source === 'query' && !ignoreQueryPeriod ? new Set(period.eraIds) : new Set<string>();

    const facetPrefix = (() => {
        const facetParts = filtersToStatusParts(filters);
        // An era read from the query is in force too — say so next to its pressed chip.
        for (const id of inferredEraIds) {
            const label = ERA_FACETS.find((e) => e.id === id)?.label;
            if (label && !facetParts.includes(label)) {
                facetParts.push(label);
            }
        }
        return facetParts.length > 0 ? `${facetParts.join(' · ')} · ` : '';
    })();

    const statusLine = searching
        ? `${facetPrefix}Searching scores…`
        : showResults
          ? searchMode === 'browse' && indexReady
              ? `${facetPrefix}${total} score${total === 1 ? '' : 's'}`
              : hasMore && total > results.length
                ? `${facetPrefix}${results.length} of ${total}`
                : `${facetPrefix}${results.length} result${results.length === 1 ? '' : 's'}`
          : isLiveQuery
            ? `${facetPrefix}${liveError ? 'Search unavailable' : 'Searching scores…'}`
            : `${facetPrefix}Popular · ${curatedWorks.length} ${curatedWorks.length === 1 ? 'score' : 'scores'}`;

    const relaxedHint = (() => {
        if (relaxed.length === 0) {
            return filterRelaxed ? 'Showing close matches — few matching scores were found for this search.' : null;
        }
        const names = relaxed.map((constraint) => {
            switch (constraint) {
                case 'instrument': {
                    const labels = [...instrumentIds]
                        .map((id) => INSTRUMENT_FACETS.find((i) => i.id === id)?.label.toLowerCase())
                        .filter((v): v is string => Boolean(v));
                    return labels.length > 0 ? labels.join('/') : 'instrument';
                }
                case 'era':
                    return 'era';
                default: {
                    const _exhaustive: never = constraint;
                    return _exhaustive;
                }
            }
        });
        return `Showing close matches — the ${names.join(' and ')} filter${relaxed.length === 1 ? '' : 's'} matched too few scores.`;
    })();

    const toggleValue = (id: string) => {
        // A deliberate facet change is a complete edit, like a pasted title.
        immediateRef.current = true;
        switch (dimension) {
            case 'composer':
                setComposerIds((prev) => toggleInSet(prev, id));
                break;
            case 'instrument':
                setInstrumentIds((prev) => toggleInSet(prev, id));
                break;
            case 'form':
                setFormIds((prev) => toggleInSet(prev, id));
                break;
            case 'key':
                setKeyIds((prev) => toggleInSet(prev, id));
                break;
            case 'era':
                if (inferredEraIds.has(id) && !eraIds.has(id)) {
                    setIgnoreQueryPeriod(true);
                    break;
                }
                setEraIds((prev) => toggleInSet(prev, id));
                break;
            default: {
                const _exhaustive: never = dimension;
                return _exhaustive;
            }
        }
    };

    const selectedForDimension = (() => {
        switch (dimension) {
            case 'composer':
                return composerIds;
            case 'instrument':
                return instrumentIds;
            case 'form':
                return formIds;
            case 'key':
                return keyIds;
            case 'era':
                return eraIds;
            default: {
                const _exhaustive: never = dimension;
                return _exhaustive;
            }
        }
    })();

    const changeView = (next: ImslpView) => {
        setView(next);
        writeImslpView(next);
    };

    const isChipPressed = (id: string): boolean => {
        if (dimension === 'era' && inferredEraIds.has(id)) {
            return true;
        }
        return selectedForDimension.has(id);
    };

    const resetToDefault = () => {
        setQuery('');
        setComposerIds(new Set());
        setInstrumentIds(new Set([DEFAULT_INSTRUMENT]));
        setFormIds(new Set());
        setKeyIds(new Set());
        setEraIds(new Set());
        setIgnoreQueryPeriod(false);
        setSort('relevance');
        setDimension('composer');
    };

    const clearQuery = () => {
        resetSearch(null, null);
        setQuery('');
        setIgnoreQueryPeriod(false);
        setSearchTick((t) => t + 1);
        searchRef.current?.focus();
    };

    const showMore = () => {
        // runSearch is an Effect Event, callable only from effects — the click
        // stages its params and bumps the tick for the effect below to consume.
        moreRef.current = { limit: DEFAULT_SEARCH_LIMIT, offset: results?.length ?? 0 };
        setMoreTick((t) => t + 1);
    };

    const hoverTimer = useRef<number | undefined>(undefined);
    const cancelHover = () => window.clearTimeout(hoverTimer.current);
    useEffect(() => cancelHover, [key, disabled, view]);
    const rowIntent = (title: string) => ({
        onFocus: () => prefetchImslpWork(title),
        onPointerEnter: (event: React.PointerEvent) => {
            if (disabled || event.pointerType === 'touch') return;
            cancelHover();
            hoverTimer.current = window.setTimeout(() => prefetchImslpWork(title), 65);
        },
        onPointerLeave: cancelHover,
        onPointerDown: () => prefetchImslpWork(title),
    });

    const renderHit = (hit: DisplayHit) => {
        const parsed = displayWorkTitle(hit.title);
        const composer = hit.composer ?? parsed.composer;
        return (
            <li key={hit.title} className="break-inside-avoid border-t border-hairline">
                <button
                    type="button"
                    onClick={() => onSelectTitle(hit.title)}
                    {...rowIntent(hit.title)}
                    disabled={disabled}
                    className={ROW_BUTTON_CLASS}
                >
                    <span className="min-w-0">
                        <span className="block text-base font-semibold">{highlightMatches(parsed.work, tokens)}</span>
                        {composer ? (
                            <span className="mt-0.5 block text-[13px] text-ink-muted">
                                {highlightMatches(composer, tokens)}
                            </span>
                        ) : null}
                        {hit.snippet ? (
                            <span className="mt-0.5 line-clamp-2 text-[13px] leading-relaxed text-ink-muted">
                                {hit.snippet}
                            </span>
                        ) : null}
                    </span>
                    <RowChevron />
                </button>
            </li>
        );
    };

    const renderHitCard = (hit: DisplayHit, index: number) => {
        const parsed = displayWorkTitle(hit.title);
        const composer = hit.composer ?? parsed.composer;
        return (
            <ImslpScoreCard
                key={hit.title}
                index={index}
                coverTitle={parsed.work}
                coverComposer={composer}
                title={highlightMatches(parsed.work, tokens)}
                composer={composer ? highlightMatches(composer, tokens) : null}
                description={hit.snippet || null}
                disabled={disabled}
                settled
                onClick={() => onSelectTitle(hit.title)}
                onPrefetch={canPrefetchImslpWork(hit.title) ? () => prefetchImslpWork(hit.title) : undefined}
            />
        );
    };

    const valueFacets = dimension === 'era' ? ERA_FACETS : facetValuesFor(dimension);
    const emptyParts = filtersToStatusParts(filters);
    // Name every chip whose category has no snapshot yet, not the first raw title.
    const indexLabel = joinLabels(labelsForCategories(notReady)) || 'these filters';
    const dimensionFull = selectedForDimension.size >= MAX_FILTERS_PER_DIMENSION;

    // Stagger runs on across group and section boundaries, like the library's.
    let cardIndex = 0;

    return (
        <div>
            <div className="imslp-search-sticky">
                <form
                    role="search"
                    className="relative"
                    onSubmit={(e) => {
                        e.preventDefault();
                        submitNow();
                    }}
                >
                    <label className="sr-only" htmlFor={searchId}>
                        Search scores by composer or piece
                    </label>
                    <SearchIcon
                        size={18}
                        aria-hidden="true"
                        className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-ink-muted"
                    />
                    <input
                        ref={searchRef}
                        id={searchId}
                        type="search"
                        value={query}
                        onChange={(e) => {
                            // A paste or autofill is already a complete edit.
                            const inputType = (e.nativeEvent as InputEvent).inputType;
                            immediateRef.current =
                                inputType === 'insertFromPaste' ||
                                inputType === 'insertReplacementText' ||
                                e.target.value.length > query.length + 1;
                            setQuery(e.target.value);
                            // An edited query voids the "ignore its period" choice.
                            setIgnoreQueryPeriod(false);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Escape' && !e.nativeEvent.isComposing && query !== '') {
                                e.preventDefault();
                                clearQuery();
                            }
                        }}
                        placeholder="Beethoven moonlight, bolero, Chopin nocturne…"
                        className={SEARCH_FIELD_CLASS}
                        autoComplete="off"
                        enterKeyHint="search"
                    />
                    {query !== '' && (
                        <button
                            type="button"
                            aria-label="Clear search"
                            onClick={clearQuery}
                            className="absolute top-1/2 right-1 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                        >
                            <CloseIcon size={18} aria-hidden="true" />
                        </button>
                    )}
                </form>

                <div className="mt-[18px] flex items-center justify-between gap-3.5">
                    <p className="text-sm tabular-nums text-ink-muted" aria-live="polite">
                        {statusLine}
                    </p>
                    {/* Never disabled with the panel: switching views is free. */}
                    <ViewToggle view={view} onChange={changeView} />
                </div>
            </div>

            <div role="group" aria-label="Filter by" className={`${chipRowClassName} mt-3`}>
                {FACET_DIMENSIONS.map((dim) => (
                    <button
                        key={dim.id}
                        type="button"
                        aria-pressed={dimension === dim.id}
                        className={chipClassName(dimension === dim.id)}
                        onClick={() => setDimension(dim.id)}
                        disabled={disabled}
                    >
                        {dim.label}
                    </button>
                ))}
                {!isDefaultState ? (
                    <button type="button" className={chipClassName(false)} onClick={resetToDefault} disabled={disabled}>
                        Reset
                    </button>
                ) : null}
            </div>

            <div role="group" aria-label={`${dimension} values`} className={`${chipRowClassName} mt-3`}>
                {valueFacets.map((value) => (
                    <button
                        key={value.id}
                        type="button"
                        aria-pressed={isChipPressed(value.id)}
                        className={chipClassName(isChipPressed(value.id))}
                        onClick={() => toggleValue(value.id)}
                        // The server keeps at most six per dimension; do not offer a seventh
                        // that would be dropped silently.
                        disabled={disabled || (dimensionFull && !isChipPressed(value.id))}
                    >
                        {value.label}
                    </button>
                ))}
            </div>
            {dimensionFull ? (
                <p className="mt-2 text-[13px] text-ink-muted">
                    Up to {MAX_FILTERS_PER_DIMENSION} per group — unselect one to choose another.
                </p>
            ) : null}

            {(showResults || visible.length > 0) && (q.length >= 2 || categoryBackedFilters(filters)) ? (
                <div role="group" aria-label="Sort results" className={`${chipRowClassName} mt-3`}>
                    {(
                        [
                            { id: 'relevance' as const, label: 'Best' },
                            { id: 'title' as const, label: 'A–Z' },
                            { id: 'recent' as const, label: 'New' },
                        ] as const
                    ).map((opt) => (
                        <button
                            key={opt.id}
                            type="button"
                            aria-pressed={sort === opt.id}
                            className={chipClassName(sort === opt.id)}
                            onClick={() => {
                                if (sort !== opt.id) {
                                    immediateRef.current = true;
                                    setSort(opt.id);
                                }
                            }}
                            disabled={disabled}
                        >
                            {opt.label}
                        </button>
                    ))}
                </div>
            ) : null}

            {liveError ? (
                <div className="mt-6 flex flex-wrap items-center gap-3 border-y border-hairline px-1 py-3">
                    <ErrorText>{liveError}</ErrorText>
                    {!current && results?.length ? <span>Showing the previous search results.</span> : null}
                    <Button variant="secondary" size="sm" onClick={searchNow}>
                        Try again
                    </Button>
                </div>
            ) : null}

            {showResults && relaxedHint && (results?.length ?? 0) > 0 ? (
                <p className="mt-3 text-[13px] text-ink-muted">{relaxedHint}</p>
            ) : null}

            {showCurated ? (
                <div key="popular" className="imslp-panel-view imslp-immediate mt-9">
                    <h3 className={EYEBROW_CLASS}>Popular</h3>
                    <div className={view === 'grid' ? 'mt-[18px]' : `mt-[18px] ${COLUMNS_CLASS}`}>
                        {curatedGroups.map((group) => (
                            <section key={group.composer} className="mb-7 break-inside-avoid">
                                <h4 className="display-opsz text-balance font-display text-2xl leading-[1.15] font-semibold tracking-[-0.01em] text-ink">
                                    {group.composer}
                                </h4>
                                <ul className={view === 'grid' ? `mt-3 ${GRID_UL_CLASS}` : `mt-3 ${RULED_UL_CLASS}`}>
                                    {group.works.map((item: PopularWork) =>
                                        view === 'grid' ? (
                                            // Composer omitted on the card — the group
                                            // heading above already says it (the same
                                            // reasoning as the library's stripComposer).
                                            <ImslpScoreCard
                                                key={`${item.label}-${item.title}`}
                                                index={cardIndex++}
                                                coverTitle={item.label}
                                                coverComposer={null}
                                                title={item.label}
                                                tags={popularWorkTags(item)}
                                                description={item.note ?? null}
                                                disabled={disabled}
                                                onClick={() => onSelectTitle(item.title)}
                                                onPrefetch={() => prefetchImslpWork(item.title)}
                                            />
                                        ) : (
                                            <li
                                                key={`${item.label}-${item.title}`}
                                                className="border-t border-hairline"
                                            >
                                                <button
                                                    type="button"
                                                    onClick={() => onSelectTitle(item.title)}
                                                    {...rowIntent(item.title)}
                                                    disabled={disabled}
                                                    className={ROW_BUTTON_CLASS}
                                                >
                                                    <span className="min-w-0">
                                                        <span className="block text-base font-semibold">
                                                            {item.label}
                                                        </span>
                                                        <span className="mt-0.5 block text-[13px] text-ink-muted">
                                                            {item.composer}
                                                            {item.note ? ` · ${item.note}` : ''}
                                                        </span>
                                                    </span>
                                                    <RowChevron />
                                                </button>
                                            </li>
                                        ),
                                    )}
                                </ul>
                            </section>
                        ))}
                    </div>
                </div>
            ) : null}

            {showResults && results.length === 0 && !searching && !liveError ? (
                <div className="imslp-panel-view mt-9 border-y border-hairline px-1 py-12">
                    <EmptyState
                        title={!indexReady ? 'Preparing scores' : 'No matches'}
                        body={
                            !indexReady
                                ? `We’re still preparing scores for ${indexLabel}. Try typing a title.`
                                : q.length >= 2
                                  ? `No scores match “${q}” with these filters. Try a nickname like “moonlight”, or fewer filters.`
                                  : `No scores are in all of: ${emptyParts.join(' · ') || 'these filters'}.`
                        }
                    >
                        {!isDefaultState ? (
                            <Button variant="secondary" size="sm" onClick={resetToDefault}>
                                Reset filters
                            </Button>
                        ) : null}
                    </EmptyState>
                </div>
            ) : null}

            {isLiveQuery && visible.length > 0 ? (
                <div
                    key="results"
                    aria-busy={searching || (!current && !cached && !liveError)}
                    className={`imslp-panel-view imslp-immediate mt-9 transition-opacity ${searching && current ? 'opacity-60' : ''}`}
                >
                    <h3 className={EYEBROW_CLASS}>{preview.length ? 'Popular matches' : 'Best matches'}</h3>
                    <ul
                        className={
                            view === 'grid' ? `mt-[18px] ${GRID_UL_CLASS}` : `mt-3 ${COLUMNS_CLASS} ${RULED_UL_CLASS}`
                        }
                    >
                        {best.map((hit, i) => (view === 'grid' ? renderHitCard(hit, i) : renderHit(hit)))}
                    </ul>
                    {more.length > 0 ? (
                        <>
                            <h3 className={`mt-9 ${EYEBROW_CLASS}`}>More scores</h3>
                            <ul
                                className={
                                    view === 'grid'
                                        ? `mt-[18px] ${GRID_UL_CLASS}`
                                        : `mt-3 ${COLUMNS_CLASS} ${RULED_UL_CLASS}`
                                }
                            >
                                {more.map((hit, i) =>
                                    view === 'grid' ? renderHitCard(hit, best.length + i) : renderHit(hit),
                                )}
                            </ul>
                        </>
                    ) : null}
                    {showResults && hasMore ? (
                        <div className="mt-4">
                            <Button variant="secondary" size="sm" onClick={showMore} disabled={searching}>
                                Show more
                            </Button>
                        </div>
                    ) : null}
                </div>
            ) : null}
            <p className="mt-8 text-[13px] text-ink-muted">Public-domain scores via IMSLP</p>
        </div>
    );
};
