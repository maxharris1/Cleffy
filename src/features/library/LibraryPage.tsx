import { loadSearchPage, loadViewerPage } from '@/app/routePreload';
import {
    lazy,
    memo,
    Suspense,
    useCallback,
    useEffect,
    useEffectEvent,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { Link, useOutletContext, useSearchParams } from 'react-router';

import { TrialEndingBanner } from '@/features/billing/TrialEndingBanner';
import { HomeScreenPromptBanner } from '@/features/install/HomeScreenPromptBanner';
import {
    LIBRARY_PAGE_SIZE,
    deleteDocument,
    fetchDocumentsByIds,
    fetchLibraryPage,
    leaveSharedDocument,
    listDocuments,
    listFavoriteDocumentIds,
    renameDocument,
    setDocumentFavorite,
    sweepPendingStorageCleanup,
} from '@/features/library/documentsService';
import {
    fetchLibraryBootstrap,
    prependCachedLibraryDocument,
    readCachedLibraryList,
    writeCachedLibraryList,
} from '@/features/library/libraryBootstrap';
import { primeLibraryCovers } from '@/features/library/thumbnailService';
import { applyLibraryStarter } from '@/features/library/libraryStarter';
import { libraryMutationEpoch } from '@/features/library/libraryCache';
import { readHotLibraryList } from '@/features/library/libraryHotCache';
import { coverDownloadsSettled } from '@/features/library/thumbnailRemote';
import {
    appendPage,
    applyLibraryFilters,
    displayTitleOf,
    groupByComposer,
    groupByTag,
    isFiltering,
    sortDocuments,
    type LibraryGroup,
    type LibrarySort,
} from '@/features/library/libraryView';
import { UPLOAD_ACCEPT } from '@/features/import/prepareUpload';
import { FileDropZone } from '@/features/library/FileDropZone';
import { formatUpdated } from '@/features/library/libraryFormat';
import { readLibraryView, writeLibraryView, type LibraryView } from '@/features/library/libraryPrefs';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { prefetchWhenIdle } from '@/lib/idlePrefetch';
import { perfLogIfDev, perfMark } from '@/lib/perf';
import { isTransportFailure, useOnline } from '@/lib/useOnline';
import { LocalOpenControl } from '@/features/library/LocalOpenControl';
import { RowMenu, SharedScoreMenu } from '@/features/library/RowMenu';
import { CopyPill } from '@/features/library/CopyPill';
import { ScoreCard } from '@/features/library/ScoreCard';
import { sameDocRow, type ScoreActions } from '@/features/library/scoreRow';
import { ScoreLimitNotice } from '@/features/library/ScoreLimitNotice';
import { ScoreThumb } from '@/features/library/ScoreThumb';
import {
    createLibraryTag,
    deleteLibraryTag,
    listDocumentTagMap,
    listLibraryTags,
    renameLibraryTag,
    setDocumentTag,
} from '@/features/library/tagsService';
import { fetchCopyIndex, firstNameOf, withoutCopy, type CopyIndex, type ScoreCopy } from '@/features/roster/copyIndex';
import { listRoster } from '@/features/roster/rosterService';
import type { DocumentRow, LibraryTagRow, ManagedStudentRow } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { ProgressBar } from '@/ui/ProgressBar';
import { PageHead } from '@/ui/PageHead';
import { LibrarySkeleton } from '@/ui/Skeleton';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';
import { toast } from '@/ui/toast';
import { Segmented, type SegmentedOption } from '@/ui/Segmented';
import { ViewToggle } from '@/ui/ViewToggle';
import { buttonClassName, chipClassName, chipRowClassName } from '@/ui/classNames';
import { CloseIcon, PlusIcon, SearchIcon, SettingsIcon, StarIcon, TagIcon, UploadIcon } from '@/ui/icons';

// Lazy: dialog bodies (share link management, student roster assignment, tag
// editors) are opened on demand and don't belong on the initial /library parse.
const ShareDialog = lazy(() => import('@/features/share/ShareDialog').then((m) => ({ default: m.ShareDialog })));
const AssignDialog = lazy(() => import('@/features/roster/AssignDialog').then((m) => ({ default: m.AssignDialog })));
const TagAssignDialog = lazy(() =>
    import('@/features/library/TagAssignDialog').then((m) => ({ default: m.TagAssignDialog })),
);
const TagManageDialog = lazy(() =>
    import('@/features/library/TagManageDialog').then((m) => ({ default: m.TagManageDialog })),
);

/** Max assigned tag names shown under a score title before “+N”. */
const INLINE_TAG_LIMIT = 3;
/** Quiet time after the last keystroke before the search goes to the server. */
const SEARCH_DEBOUNCE_MS = 300;
/**
 * Rows rendered per task — a few screens' worth — whenever the list has more
 * than are on the page: its first paint, and each "load more" page. A hundred
 * cards in one commit took half a second with the CPU slowed 4x; nothing else
 * could happen meanwhile, not the first covers starting, not a scroll. Plain
 * updates, one slice per task, rather than a transition: rows entering the
 * viewport update state as a reader scrolls, and each of those restarted a
 * transition's render, so an appended page could wait seconds to land.
 */
const ROWS_PER_TASK = 32;
// Start with the first desktop grid row. Let the first covers and navigation
// controls paint before constructing menus for the rest of a large library.
const FIRST_ROWS = 8;
/** How long the first cards get to queue their covers before the viewer prefetch looks. */
const COVERS_FIRST_MS = 400;
/** The viewer prefetch waits for the covers at most this long. */
const VIEWER_PREFETCH_MAX_WAIT_MS = 5000;

/**
 * One server-side answer for the current sort + filters, used while the
 * library is only partly loaded. `key` names the request it answers, so a
 * slow response for an earlier query can never be shown under a later one.
 */
interface RemoteResults {
    key: string;
    documents: DocumentRow[];
    hasMore: boolean;
    /** Where the next page continues — see mainCursorRef. */
    cursor: DocumentRow | null;
}

type CopyBook = { generation: number } & (
    { status: 'ready'; students: ManagedStudentRow[]; index: CopyIndex } | { status: 'failed'; message: string }
);

type CopyRows = { rosterId: string } & ({ documents: DocumentRow[] } | { error: string });

type LibraryMode = 'mine' | 'copies';

const MODE_OPTIONS: readonly SegmentedOption<LibraryMode>[] = [
    { value: 'mine', label: 'My scores' },
    { value: 'copies', label: 'Student copies' },
];

const defaultCopiesStudent = (students: ManagedStudentRow[], index: CopyIndex): ManagedStudentRow | undefined =>
    students.find((student) => index.byStudent.has(student.id)) ?? students[0];

const copiesLedBy = (index: CopyIndex | null, rosterId: string | null): Map<string, ScoreCopy> =>
    new Map(
        (rosterId === null ? [] : (index?.byStudent.get(rosterId) ?? [])).map((copy) => [
            copy.id,
            {
                ...copy,
                members: [...copy.members].sort(
                    (a, b) => Number(b.rosterId === rosterId) - Number(a.rosterId === rosterId),
                ),
            },
        ]),
    );

/** documents is null while unloaded and while only a page is loaded: neither length is the library's size. */
const libraryEyebrow = (name: string, documents: DocumentRow[] | null): string =>
    documents === null ? name : `${name} · ${documents.length} ${documents.length === 1 ? 'score' : 'scores'}`;

export const LibraryPage = () => {
    const {
        userId,
        userLabel,
        uploading,
        uploadPct,
        onUpload,
        uploadFading = false,
        limitNotice,
        clearUploadError,
        canManageStudents,
        quotaExhausted = false,
        quotaUpgradeHint = true,
        openPricing,
        entitlements,
    } = useOutletContext<LibraryOutletContext>();
    const [initialHot] = useState(() => readHotLibraryList(userId));
    const [documents, setDocuments] = useState<DocumentRow[] | null>(() => initialHot?.documents ?? null);
    const [searchParams, setSearchParams] = useSearchParams();
    const copiesParam = canManageStudents ? searchParams.get('copies') : null;
    const copiesMode = copiesParam !== null;
    const assignParam = canManageStudents && !copiesMode ? searchParams.get('assign') : null;
    const [copyBook, setCopyBook] = useState<CopyBook | null>(null);
    const [copyRows, setCopyRows] = useState<CopyRows | null>(null);
    const [copyBookGeneration, setCopyBookGeneration] = useState(0);
    const [roster, setRoster] = useState<ManagedStudentRow[] | null>(null);
    const [favorites, setFavorites] = useState<Set<string>>(() => initialHot?.favoriteIds ?? new Set());
    const [tags, setTags] = useState<LibraryTagRow[]>(() => initialHot?.tags ?? []);
    const [assignments, setAssignments] = useState<Map<string, string[]>>(() => initialHot?.documentTags ?? new Map());
    const [hasMore, setHasMore] = useState(() => initialHot?.hasMore ?? false);
    const [error, setError] = useState<string | null>(null);
    /**
     * Nothing to show because the list could not be loaded at all — no
     * snapshot on this device either. Never "No scores yet": that would tell
     * a teacher with a full library that it is empty.
     */
    const [loadFailure, setLoadFailure] = useState<LoadFailure | null>(null);
    /** Bumped to load the list again (reconnect, retry timer, or "Try again"). */
    const [reloadKey, setReloadKey] = useState(0);
    /** Automatic retries since the list last loaded, for their backoff. */
    const autoRetriesRef = useRef(0);
    const [query, setQuery] = useState('');
    /** The search text the server was last asked about (debounced, trimmed). */
    const [debouncedQuery, setDebouncedQuery] = useState('');
    const searchRef = useRef<HTMLInputElement>(null);
    const clearQuery = () => {
        setQuery('');
        setDebouncedQuery('');
        searchRef.current?.focus();
    };
    // Read once on mount: a stored preference that throws (private mode) falls
    // back to the shelf rather than taking the page down with it.
    const [view, setView] = useState<LibraryView>(readLibraryView);
    const [sort, setSort] = useState<LibrarySort>('recent');
    const [groupComposer, setGroupComposer] = useState(false);
    const [groupTag, setGroupTag] = useState(false);
    const [favoritesOnly, setFavoritesOnly] = useState(false);
    const [activeTagId, setActiveTagId] = useState<string | null>(null);
    const [renameTarget, setRenameTarget] = useState<DocumentRow | null>(null);
    const [deleteTarget, setDeleteTarget] = useState<DocumentRow | null>(null);
    const [leaveTarget, setLeaveTarget] = useState<DocumentRow | null>(null);
    const [shareTarget, setShareTarget] = useState<DocumentRow | null>(null);
    const [assignTarget, setAssignTarget] = useState<{ doc: DocumentRow; preselect?: string } | null>(null);
    /** A score picked in assign mode before the roster could say who `assignParam` is. */
    const [pendingPick, setPendingPick] = useState<{ assignParam: string; doc: DocumentRow } | null>(null);
    const [tagTarget, setTagTarget] = useState<DocumentRow | null>(null);
    const [manageTagsOpen, setManageTagsOpen] = useState(false);
    const [busyAction, setBusyAction] = useState(false);
    const [remote, setRemote] = useState<RemoteResults | null>(null);
    /** Keyed like RemoteResults: a failure belongs to the search that failed. */
    const [remoteFailure, setRemoteFailure] = useState<{ key: string; message: string } | null>(null);
    /** Bumped by "Try again" to re-ask the server the same question. */
    const [remoteAttempt, setRemoteAttempt] = useState(0);
    const [loadingMore, setLoadingMore] = useState(false);
    const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
    /**
     * Set when a page added nothing new although the server says there is
     * more. Infinite scroll then stands down and the button is the only way
     * on: a sentinel still in view would otherwise fire again the moment the
     * load settles, and keep firing.
     */
    const [autoLoadPaused, setAutoLoadPaused] = useState(false);
    /**
     * The last row the server handed the main list, kept apart from the rows
     * on screen. A keyset continuation must start from what the server
     * returned — not from a row the page has since renamed, deleted or
     * re-sorted, which would skip or repeat scores. It is also the "is this
     * still the list the page continues?" check: anything that repaints the
     * list from the server sets a new cursor object, and a page that lands
     * for the old one is dropped. Set synchronously alongside the state it
     * describes, so the check holds even before React commits.
     */
    const mainCursorRef = useRef<DocumentRow | null>(null);
    /** Rows on screen as last committed — only used to count what a page added. */
    const documentsRef = useRef<DocumentRow[] | null>(null);
    useEffect(() => {
        documentsRef.current = documents;
    }, [documents]);
    const online = useOnline();
    /**
     * Bumped after a mutation's server write resolved, once the state updates
     * that reflect it are queued. The effect below then persists what is on
     * screen — after the render commits, so it sees the post-edit state, not
     * the closure's copy. The commit edge outranks in-flight bootstraps; this
     * is the write that puts the list the page knows is true.
     */
    const [persistTick, setPersistTick] = useState(0);
    const persistSnapshot = useCallback(() => setPersistTick((t) => t + 1), []);

    const writeFirstPageSnapshot = useEffectEvent(() => {
        if (documents === null) {
            return;
        }
        void writeCachedLibraryList(userId, {
            documents: documents.slice(0, LIBRARY_PAGE_SIZE),
            hasMore: hasMore || documents.length > LIBRARY_PAGE_SIZE,
            favoriteIds: favorites,
            tags,
            documentTags: assignments,
        }).catch(() => undefined);
    });

    useEffect(() => {
        if (persistTick === 0) {
            return;
        }
        writeFirstPageSnapshot();
    }, [persistTick, userId]);

    useEffect(() => {
        let cancelled = false;
        // The network request leaves first: it must not queue behind an
        // IndexedDB open (a schema upgrade can take a good fraction of a
        // second) that it does not depend on. The snapshot read runs alongside.
        let firstResolved = false;
        const first = fetchLibraryBootstrap(userId);
        // The hot list is already on screen. Queue its first local covers
        // alongside the Dexie snapshot, before intersection callbacks arrive.
        const primedHot = initialHot !== null && reloadKey === 0;
        if (primedHot) primeLibraryCovers(initialHot.documents);
        first.then(
            (boot) => {
                // Only a FRESH answer makes the snapshot moot; a payload a
                // mutation outran will be refetched, and the snapshot bridges
                // that gap exactly as it bridges a slow first request.
                firstResolved = libraryMutationEpoch() === boot.fetchedAtEpoch;
            },
            () => undefined,
        );
        void (async () => {
            // Instant paint from the last bootstrap before the network. Only the
            // user-scoped snapshot qualifies: pdfCache (opened PDFs) is shared by
            // every account on this browser, so it stays out of the happy path
            // and appears only under the labelled offline fallback below. A
            // network answer that beat the snapshot read makes the paint moot.
            const cachedList = await readCachedLibraryList(userId).catch(() => null);
            // A bootstrap that already settled must run its then before we
            // decide whether the snapshot is moot — otherwise a fresh answer
            // that beat the Dexie read still paints one frame of stale titles.
            await Promise.resolve();
            let painted = false;
            if (!cancelled && !firstResolved && cachedList && cachedList.documents.length > 0) {
                mainCursorRef.current = cachedList.documents[cachedList.documents.length - 1] ?? null;
                setAutoLoadPaused(false);
                if (!primedHot) primeLibraryCovers(cachedList.documents);
                setDocuments(cachedList.documents);
                setHasMore(cachedList.hasMore);
                setFavorites(cachedList.favoriteIds);
                setTags(cachedList.tags);
                setAssignments(cachedList.documentTags);
                painted = true;
                perfMark('library-cache-paint');
            }
            // A browser that already knows it is offline is told so now, not
            // once the requests below give up: postgrest-js retries each
            // failed GET for seconds (1 s, 2 s, 4 s) before it reports one.
            // A request that gets through after all replaces either state.
            if (!cancelled && !firstResolved && typeof navigator !== 'undefined' && navigator.onLine === false) {
                if (painted) {
                    setError(CACHED_LIST_NOTICE.offline);
                } else {
                    setDocuments((prev) => prev ?? []);
                    setLoadFailure('offline');
                }
            }

            // The painted list is interactive while the network is out, so an
            // edit made in that window outranks a response whose request left
            // before it (the epoch moves on the edit's start AND commit, so a
            // request dispatched mid-write is outranked too). A stale response
            // is not just dropped — that could strand a nothing-painted page
            // on "Loading scores…" forever — it is refetched: the new request
            // sees the post-edit server state. If the refetches are also
            // outrun, the painted state (which already reflects the edits)
            // wins over any of the payloads; only an unpainted page takes the
            // last payload regardless, because anything beats no list at all.
            const showLoadedLibrary = async (
                docs: DocumentRow[],
                more: boolean,
                ids: Set<string>,
                tagRows: LibraryTagRow[],
                tagMap: Map<string, string[]>,
            ) => {
                const shown = await applyLibraryStarter(userId, docs, more);
                if (cancelled) {
                    return;
                }
                const added = shown.find((doc) => !docs.some((existing) => existing.id === doc.id));
                if (added) {
                    void prependCachedLibraryDocument(
                        userId,
                        {
                            documents: docs,
                            hasMore: more,
                            favoriteIds: ids,
                            tags: tagRows,
                            documentTags: tagMap,
                        },
                        added,
                    ).catch(() => undefined);
                }
                mainCursorRef.current = shown[shown.length - 1] ?? null;
                setAutoLoadPaused(false);
                if (!painted && !primedHot) primeLibraryCovers(shown);
                setDocuments(shown);
                setHasMore(more);
                setFavorites(ids);
                setTags(tagRows);
                setAssignments(tagMap);
                setError(null);
                setLoadFailure(null);
                autoRetriesRef.current = 0;
                perfMark('library-network-paint');
                perfLogIfDev();
                window.setTimeout(() => void sweepPendingStorageCleanup(userId), 150);
            };
            for (let pass = 0; pass < 3; pass++) {
                const lastPass = pass === 2;
                try {
                    const boot = await (pass === 0 ? first : fetchLibraryBootstrap(userId));
                    if (cancelled) {
                        return;
                    }
                    if (libraryMutationEpoch() !== boot.fetchedAtEpoch) {
                        if (!lastPass) {
                            continue;
                        }
                        if (painted) {
                            return;
                        }
                    }
                    await showLoadedLibrary(
                        boot.documents,
                        boot.hasMore,
                        boot.favoriteIds,
                        boot.tags,
                        boot.documentTags,
                    );
                    return;
                } catch (err: unknown) {
                    // Fallback: four parallel GETs if the bootstrap RPC is unavailable.
                    try {
                        const epochAtRetry = libraryMutationEpoch();
                        const [{ documents: docs, hasMore: more }, ids, tagRows, tagMap] = await Promise.all([
                            listDocuments(null, userId),
                            listFavoriteDocumentIds().catch(() => new Set<string>()),
                            listLibraryTags().catch(() => [] as LibraryTagRow[]),
                            listDocumentTagMap().catch(() => new Map<string, string[]>()),
                        ]);
                        if (cancelled) {
                            return;
                        }
                        if (libraryMutationEpoch() !== epochAtRetry) {
                            if (!lastPass) {
                                continue;
                            }
                            if (painted) {
                                return;
                            }
                        }
                        await showLoadedLibrary(docs, more, ids, tagRows, tagMap);
                        return;
                    } catch (fallbackErr: unknown) {
                        if (cancelled) {
                            return;
                        }
                        // Prefer the user-scoped Dexie snapshot already painted
                        // above. An empty snapshot plus a failed network is an
                        // unavailable library — opened PDFs are not a library.
                        if (cachedList && cachedList.documents.length > 0) {
                            setError(CACHED_LIST_NOTICE[classifyLoadFailure(err, fallbackErr)]);
                            return;
                        }
                        setDocuments((prev) => prev ?? []);
                        // The raw text ("TypeError: Failed to fetch") means
                        // nothing to a teacher; it goes to the console.
                        console.warn('Could not load the library', err, fallbackErr);
                        setLoadFailure(classifyLoadFailure(err, fallbackErr));
                        return;
                    }
                }
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [userId, reloadKey, initialHot]);

    const retryLoad = () => {
        setLoadFailure(null);
        setDocuments(null);
        setReloadKey((k) => k + 1);
    };
    // Nothing loaded and the network is to blame: load the library again by
    // itself — at once on reconnect, and on a backoff while the browser says
    // it is online but the server could not be reached (DNS, a blocker, an
    // outage), since no 'online' event will come then.
    useEffect(() => {
        if (loadFailure !== 'offline' && loadFailure !== 'unreachable') {
            return;
        }
        const reload = () => {
            setLoadFailure(null);
            setDocuments(null);
            setReloadKey((k) => k + 1);
        };
        window.addEventListener('online', reload);
        if (loadFailure === 'offline' && backOnline()) {
            // Reconnected between the paint and this effect: that 'online'
            // event has been and gone.
            reload();
            return () => window.removeEventListener('online', reload);
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        if (loadFailure === 'unreachable') {
            const attempt = autoRetriesRef.current;
            autoRetriesRef.current = attempt + 1;
            timer = setTimeout(reload, Math.min(LIBRARY_RETRY_BASE_MS * 2 ** attempt, LIBRARY_RETRY_MAX_MS));
        }
        return () => {
            window.removeEventListener('online', reload);
            if (timer) {
                clearTimeout(timer);
            }
        };
    }, [loadFailure]);
    // The list painted from this device's snapshot because the browser was
    // offline: load it afresh on reconnect. The painted rows stay up, and
    // the notice with them, until an answer replaces them.
    useEffect(() => {
        if (error !== CACHED_LIST_NOTICE.offline) {
            return;
        }
        const refresh = () => setReloadKey((k) => k + 1);
        window.addEventListener('online', refresh);
        if (backOnline()) {
            // As above: the reconnect came before this listened.
            refresh();
        }
        return () => window.removeEventListener('online', refresh);
    }, [error]);

    const isCachedListNotice = error !== null && CACHED_LIST_NOTICES.has(error);
    // Either the browser says so, or the library itself could only be painted
    // from this device's snapshot. A server search would just fail.
    const offline = !online || isCachedListNotice;

    const currentBook = copyBook?.generation === copyBookGeneration ? copyBook : null;
    const currentOrLastReadyBook = currentBook ?? (copyBook?.status === 'ready' ? copyBook : null);

    const needsCopyBook =
        canManageStudents && (copiesMode || assignParam !== null || (!offline && view === 'grid' && !groupComposer));
    useEffect(() => {
        if (!needsCopyBook || currentBook !== null) {
            return;
        }
        let cancelled = false;
        const generation = copyBookGeneration;
        const students = listRoster();
        students.then(
            (list) => {
                if (!cancelled) {
                    setRoster(list);
                }
            },
            () => {},
        );
        void Promise.allSettled([students, fetchCopyIndex(students)]).then(([roster, index]) => {
            if (cancelled) {
                return;
            }
            if (roster.status === 'fulfilled' && index.status === 'fulfilled') {
                setCopyBook({ generation, status: 'ready', students: roster.value, index: index.value });
                return;
            }
            const err: unknown = roster.status === 'rejected' ? roster.reason : (index as PromiseRejectedResult).reason;
            setCopyBook((prev) =>
                prev?.status === 'ready'
                    ? prev
                    : {
                          generation,
                          status: 'failed',
                          message: err instanceof Error ? err.message : 'Could not load student copies.',
                      },
            );
        });
        return () => {
            cancelled = true;
        };
    }, [needsCopyBook, currentBook, copyBookGeneration]);

    const forgetCopyBook = () => setCopyBookGeneration((generation) => generation + 1);

    useEffect(() => {
        if (currentBook?.status !== 'failed') {
            return;
        }
        const retry = () => setCopyBookGeneration((generation) => generation + 1);
        window.addEventListener('online', retry);
        return () => window.removeEventListener('online', retry);
    }, [currentBook]);

    const readyBook = currentOrLastReadyBook?.status === 'ready' ? currentOrLastReadyBook : null;
    const pickerStudents =
        readyBook?.students.filter((student) => student.archived_at === null || student.id === copiesParam) ?? [];
    const copiesStudent = pickerStudents.find((student) => student.id === copiesParam) ?? null;
    const copiesStudentId = copiesStudent?.id ?? null;
    const rosterStudents = readyBook?.students ?? roster;
    const assignStudent =
        rosterStudents?.find((student) => student.id === assignParam && student.archived_at === null) ?? null;
    const assignStudentId = assignStudent?.id;
    const assignLookup: 'resolving' | 'found' | 'missing' | 'failed' | null =
        assignParam === null
            ? null
            : rosterStudents
              ? assignStudent
                  ? 'found'
                  : 'missing'
              : currentBook?.status === 'failed'
                ? 'failed'
                : 'resolving';

    if (pendingPick !== null && (assignLookup !== 'resolving' || pendingPick.assignParam !== assignParam)) {
        setPendingPick(null);
        if (pendingPick.assignParam === assignParam && assignStudentId) {
            setAssignTarget({ doc: pendingPick.doc, preselect: assignStudentId });
        }
    }

    const showCopiesOf = useCallback(
        (rosterId: string, replace: boolean) =>
            setSearchParams(
                (prev) => {
                    const next = new URLSearchParams(prev);
                    next.set('copies', rosterId);
                    return next;
                },
                { replace },
            ),
        [setSearchParams],
    );

    useEffect(() => {
        if (copiesParam !== '' || !readyBook) {
            return;
        }
        const first = defaultCopiesStudent(
            readyBook.students.filter((student) => student.archived_at === null),
            readyBook.index,
        );
        if (first) {
            showCopiesOf(first.id, true);
        }
    }, [copiesParam, readyBook, showCopiesOf]);

    useEffect(() => {
        if (!readyBook || copiesStudentId === null) {
            return;
        }
        let cancelled = false;
        const ids = (readyBook.index.byStudent.get(copiesStudentId) ?? []).map((copy) => copy.id);
        fetchDocumentsByIds(ids)
            .then((rows) => {
                if (!cancelled) {
                    setCopyRows({ rosterId: copiesStudentId, documents: rows });
                }
            })
            .catch((err: unknown) => {
                if (!cancelled) {
                    setCopyRows((prev) =>
                        prev?.rosterId === copiesStudentId && 'documents' in prev
                            ? prev
                            : {
                                  rosterId: copiesStudentId,
                                  error: err instanceof Error ? err.message : 'Could not load student copies.',
                              },
                    );
                }
            });
        return () => {
            cancelled = true;
        };
    }, [readyBook, copiesStudentId]);

    const shownCopyRows = copyRows?.rosterId === copiesStudentId ? copyRows : null;
    const copyDocs = shownCopyRows && 'documents' in shownCopyRows ? shownCopyRows.documents : null;
    const copiesError =
        currentBook?.status === 'failed'
            ? currentBook.message
            : shownCopyRows && 'error' in shownCopyRows
              ? shownCopyRows.error
              : null;
    const copiesLoading =
        copiesMode &&
        copiesError === null &&
        (currentOrLastReadyBook === null ||
            (copiesParam === '' && pickerStudents.length > 0) ||
            (copiesStudent !== null && copyDocs === null));
    const copiesNoStudents = copiesMode && readyBook !== null && pickerStudents.length === 0;
    const listDocs = copiesMode ? copyDocs : documents;
    const listHasMore = copiesMode ? false : hasMore;
    const copyIndex = readyBook?.index ?? null;
    const studentCopies = useMemo(() => copiesLedBy(copyIndex, copiesParam || null), [copyIndex, copiesParam]);
    const copyOf = (docId: string): ScoreCopy | undefined => (copiesMode ? studentCopies.get(docId) : undefined);

    const changeMode = (mode: LibraryMode) => {
        if (mode === 'copies') {
            if (currentBook?.status === 'failed') {
                forgetCopyBook();
            }
            const first = readyBook ? defaultCopiesStudent(pickerStudents, readyBook.index) : undefined;
            showCopiesOf(first?.id ?? '', false);
            return;
        }
        setSearchParams((prev) => {
            const next = new URLSearchParams(prev);
            next.delete('copies');
            return next;
        });
    };

    const q = query.trim().toLowerCase();
    const filters = { query: q, favoritesOnly, favorites, tagId: activeTagId, assignments };
    const filtering = isFiltering(filters);

    // The server learns about the query once typing pauses; clearing the box
    // is applied at once (there is nothing to fetch for an empty query).
    useEffect(() => {
        if (q === debouncedQuery) return;
        const timer = setTimeout(() => setDebouncedQuery(q), SEARCH_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [q, debouncedQuery]);

    /**
     * With every score loaded, search, filters and sort all run in memory, as
     * they always did. With more on the server, an in-memory filter would
     * only see the newest page — a teacher with 300 scores could not find the
     * oldest one — so filters and the A–Z order are asked of the server.
     */
    const serverMode = listHasMore && (filtering || sort === 'title');
    // Offline, the loaded rows are all there is: they are searched and sorted
    // in memory, and labelled as such, rather than asking a server that cannot
    // answer. Nothing is asked while the query is still being typed either: a
    // request for the half-typed text would only be thrown away.
    const askServer = serverMode && !offline;
    const remoteKey =
        askServer && debouncedQuery === q ? JSON.stringify([sort, debouncedQuery, activeTagId, favoritesOnly]) : null;
    const remoteRequest = useRef(0);

    useEffect(() => {
        if (remoteKey === null) {
            remoteRequest.current++;
            return;
        }
        const requestId = ++remoteRequest.current;
        fetchLibraryPage({ sort, query: debouncedQuery, tagId: activeTagId, favoritesOnly, viewerId: userId })
            .then((page) => {
                if (remoteRequest.current === requestId) {
                    setRemote({ key: remoteKey, ...page, cursor: page.documents[page.documents.length - 1] ?? null });
                    // An earlier failure of this same question is answered now.
                    setRemoteFailure((failure) => (failure?.key === remoteKey ? null : failure));
                    setLoadMoreError(null);
                    setAutoLoadPaused(false);
                }
            })
            .catch((err: unknown) => {
                if (remoteRequest.current === requestId) {
                    setRemoteFailure({
                        key: remoteKey,
                        message: err instanceof Error ? err.message : 'Search failed.',
                    });
                }
            });
    }, [remoteKey, remoteAttempt, sort, debouncedQuery, activeTagId, favoritesOnly, userId]);

    const remoteResults = remoteKey !== null && remote?.key === remoteKey ? remote : null;
    // Results on screen outrank an older failure of the same question.
    const remoteError =
        remoteKey !== null && remoteResults === null && remoteFailure?.key === remoteKey ? remoteFailure.message : null;
    // Waiting on the server: the loaded rows that match stay on screen in
    // the meantime, labelled as a search in progress rather than an answer.
    const searching = askServer && remoteResults === null && remoteError === null;

    const visible =
        listDocs === null ? null : applyLibraryFilters(remoteResults ? remoteResults.documents : listDocs, filters);
    // Server results arrive in the requested order; re-sorting them in the
    // browser (localeCompare vs. the database's collation) could disagree
    // with where the next page continues.
    const sorted = visible ? (remoteResults ? visible : sortDocuments(visible, sort)) : null;
    const groups: LibraryGroup[] | null = sorted
        ? groupTag
            ? groupByTag(sorted, tags, assignments)
            : groupComposer
              ? groupByComposer(sorted)
              : [{ label: null, documents: sorted }]
        : null;

    // How many rows may be on the page; grows by ROWS_PER_TASK per task while
    // the list has more (see ROWS_PER_TASK). Never shrinks, so a list that
    // was whole once (a search cleared) comes back whole at once.
    const [rowBudget, setRowBudget] = useState(FIRST_ROWS);
    // Within the row budget; a group past it waits for a later slice.
    let budgetLeft = rowBudget;
    const shownGroups =
        groups?.flatMap((group) => {
            if (budgetLeft <= 0) {
                return [];
            }
            const shown = group.documents.length <= budgetLeft ? group.documents : group.documents.slice(0, budgetLeft);
            budgetLeft -= shown.length;
            return [{ ...group, documents: shown }];
        }) ?? null;
    const allRowsShown = (groups ?? []).reduce((n, group) => n + group.documents.length, 0) <= rowBudget;
    useEffect(() => {
        if (allRowsShown) {
            return;
        }
        // One slice per task: between them the browser paints, scrolls,
        // delivers the cards' visibility and starts their covers.
        const next = setTimeout(() => setRowBudget((budget) => budget + ROWS_PER_TASK), 0);
        return () => clearTimeout(next);
    }, [rowBudget, allRowsShown]);

    const canLoadMore = remoteResults ? remoteResults.hasMore : !serverMode && listHasMore;

    /**
     * Fetch the next keyset page after the last row on screen. A page is
     * appended only if the list it continues is still the one showing — a
     * bootstrap that repainted, or a new search, makes the cursor meaningless,
     * and appending anyway could leave a gap or a duplicate run.
     */
    // Mirrors loadingMore synchronously: two observer callbacks (or a tap
    // and a callback) in the same tick both see the state before React
    // re-renders, and would both ask for the same page.
    const loadingMoreRef = useRef(false);
    const loadMore = async () => {
        if (loadingMoreRef.current || !canLoadMore) {
            return;
        }
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);
        /** New rows a page brings, measured against the rows already held. */
        const freshCount = (held: DocumentRow[] | null, page: DocumentRow[]): number => {
            const seen = new Set((held ?? []).map((doc) => doc.id));
            return page.filter((doc) => !seen.has(doc.id)).length;
        };
        try {
            if (remoteResults) {
                const base = remoteResults;
                const cursor = base.cursor;
                if (!cursor) {
                    return;
                }
                const page = await fetchLibraryPage({
                    sort,
                    query: debouncedQuery,
                    tagId: activeTagId,
                    favoritesOnly,
                    after: cursor,
                    viewerId: userId,
                });
                // A server that says "more" but sends nothing would have the
                // next request ask the same question; treat it as the end.
                const more = page.hasMore && page.documents.length > 0;
                setRemote((prev) =>
                    prev && prev.key === base.key && prev.cursor === cursor
                        ? {
                              ...prev,
                              documents: appendPage(prev.documents, page.documents),
                              hasMore: more,
                              cursor: page.documents[page.documents.length - 1] ?? cursor,
                          }
                        : prev,
                );
                setAutoLoadPaused(more && freshCount(base.documents, page.documents) === 0);
                return;
            }
            const cursor = mainCursorRef.current;
            if (!cursor) {
                return;
            }
            const page = await fetchLibraryPage({ sort: 'recent', after: cursor, viewerId: userId });
            if (mainCursorRef.current !== cursor) {
                // The list was repainted from the server while this page was
                // in flight; it no longer continues from here.
                return;
            }
            const more = page.hasMore && page.documents.length > 0;
            mainCursorRef.current = page.documents[page.documents.length - 1] ?? cursor;
            // An updater, not a value: a delete or rename queued while the
            // page was in flight must survive the append.
            setDocuments((prev) => (prev ? appendPage(prev, page.documents) : prev));
            setHasMore(more);
            setAutoLoadPaused(more && freshCount(documentsRef.current, page.documents) === 0);
        } catch (err) {
            setLoadMoreError(err instanceof Error ? err.message : 'Could not load more scores.');
        } finally {
            loadingMoreRef.current = false;
            setLoadingMore(false);
        }
    };
    const onSentinelVisible = useEffectEvent(() => {
        void loadMore();
    });

    // Infinite scroll: the sentinel below the list asks for the next page as
    // it nears the viewport. Re-armed after every page, so a tall screen keeps
    // filling; paused after a failure, where the button is the retry.
    const sentinelRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const node = sentinelRef.current;
        // The sentinel mounts with the last slice of rows (allRowsShown), so
        // that is also when there is first something to observe.
        if (
            !node ||
            !allRowsShown ||
            !canLoadMore ||
            loadingMore ||
            loadMoreError ||
            autoLoadPaused ||
            typeof IntersectionObserver === 'undefined'
        ) {
            return;
        }
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    onSentinelVisible();
                }
            },
            // About three screens ahead: the next page is asked for while
            // the reader is still a good way from the end, so a steady scroll
            // reaches older scores already on the shelf instead of waiting at
            // the bottom for them. Appending is cheap now that rows are memoized.
            { rootMargin: '2400px 0px' },
        );
        observer.observe(node);
        return () => observer.disconnect();
    }, [canLoadMore, loadingMore, loadMoreError, autoLoadPaused, allRowsShown]);

    const hasScores = documents !== null && documents.length > 0;
    // Load only the Find screen's code, never a query. The first navigation
    // can render synchronously even when the library is empty.
    const hasList = documents !== null;
    useEffect(() => {
        if (hasList) prefetchWhenIdle('search', loadSearchPage);
    }, [hasList]);
    // A shelf with scores on it is a score about to be opened: bring in the
    // viewer (and pdf.js) while the teacher looks, not after the tap. Covers
    // first, though: on a first visit those few hundred KB would share the
    // connection with the shelf's first covers and slow them down. Once their
    // downloads go quiet (at once when they come from this device), or after
    // a few seconds at most.
    useEffect(() => {
        if (!hasScores) {
            return;
        }
        let cancelled = false;
        const prefetch = () => {
            if (!cancelled) {
                prefetchWhenIdle('viewer', loadViewerPage);
            }
        };
        // Lets the first cards ask for their covers before the queue is read.
        const settle = setTimeout(() => void coverDownloadsSettled().then(prefetch), COVERS_FIRST_MS);
        const latest = setTimeout(prefetch, VIEWER_PREFETCH_MAX_WAIT_MS);
        return () => {
            cancelled = true;
            clearTimeout(settle);
            clearTimeout(latest);
        };
    }, [hasScores]);
    const statusError = error;
    /**
     * The upload tile is the last cell of the shelf, so it only makes sense
     * when the shelf is the whole library: under a filter it would look like a
     * result, and under a grouping it would have to pick a group to live in.
     */
    const showAddTile = view === 'grid' && !copiesMode && !filtering && !groupComposer && !groupTag;
    const noun = (n: number): string => (copiesMode ? (n === 1 ? 'copy' : 'copies') : n === 1 ? 'score' : 'scores');

    const countLabel = (() => {
        if (listDocs === null || visible === null) {
            return '';
        }
        const n = listDocs.length;
        if (searching) {
            return 'Searching all scores…';
        }
        if (remoteResults) {
            const more = remoteResults.hasMore ? '+' : '';
            return filtering
                ? `${visible.length}${more} found`
                : `${visible.length}${more} ${visible.length === 1 && !more ? 'score' : 'scores'}, A–Z`;
        }
        // Below here with hasMore, the server was not (or could not be)
        // asked: everything counted is what this page has loaded.
        if (filtering) {
            return listHasMore ? `${visible.length} of ${n} loaded` : `${visible.length} of ${n}`;
        }
        if (listHasMore) {
            return sort === 'title' ? `${n} loaded, A–Z` : `Showing ${n} most recent`;
        }
        return `${n} ${noun(n)}`;
    })();

    const changeView = (next: LibraryView) => {
        setView(next);
        writeLibraryView(next);
    };

    // Stable for the life of the page (setters and userId only), so the row
    // actions built from it never change and memoized rows stay put.
    const toggleFavorite = useCallback(
        (doc: DocumentRow, next: boolean) => {
            setFavorites((prev) => {
                if (prev.has(doc.id) === next) {
                    return prev;
                }
                const set = new Set(prev);
                if (next) {
                    set.add(doc.id);
                } else {
                    set.delete(doc.id);
                }
                return set;
            });
            setDocumentFavorite(doc.id, userId, next)
                .then(persistSnapshot)
                .catch((err: unknown) => {
                    setFavorites((prev) => {
                        const set = new Set(prev);
                        if (next) {
                            set.delete(doc.id);
                        } else {
                            set.add(doc.id);
                        }
                        return set;
                    });
                    toast.error(err instanceof Error ? err.message : 'Could not update favorites.');
                });
        },
        [userId, persistSnapshot],
    );

    /** Everything a row can ask for, as one object every row shares (see ScoreActions). */
    const actions = useMemo<ScoreActions>(
        () => ({
            toggleFavorite,
            rename: setRenameTarget,
            share: setShareTarget,
            assign: canManageStudents
                ? (doc) => {
                      setPendingPick(null);
                      setAssignTarget({ doc });
                  }
                : undefined,
            pick: assignStudentId
                ? (doc) => setAssignTarget({ doc, preselect: assignStudentId })
                : assignParam !== null && (assignLookup === 'resolving' || assignLookup === 'failed')
                  ? (doc) => {
                        if (assignLookup === 'failed') {
                            setCopyBookGeneration((generation) => generation + 1);
                        }
                        setPendingPick({ assignParam, doc });
                    }
                  : undefined,
            remove: setDeleteTarget,
            leave: setLeaveTarget,
            editTags: setTagTarget,
            filterTag: (tagId) => setActiveTagId((id) => (id === tagId ? null : tagId)),
        }),
        [toggleFavorite, canManageStudents, assignStudentId, assignParam, assignLookup],
    );

    const patchAssignment = (documentId: string, tagId: string, assigned: boolean) => {
        setAssignments((prev) => {
            const next = new Map(prev);
            const current = next.get(documentId) ?? [];
            if (assigned) {
                if (!current.includes(tagId)) {
                    next.set(documentId, [...current, tagId]);
                }
            } else {
                const filtered = current.filter((id) => id !== tagId);
                if (filtered.length === 0) {
                    next.delete(documentId);
                } else {
                    next.set(documentId, filtered);
                }
            }
            return next;
        });
    };

    const handleToggleTag = async (tagId: string, assigned: boolean) => {
        if (!tagTarget) {
            return;
        }
        const docId = tagTarget.id;
        patchAssignment(docId, tagId, assigned);
        try {
            await setDocumentTag(docId, tagId, assigned);
            persistSnapshot();
        } catch (err) {
            patchAssignment(docId, tagId, !assigned);
            throw err;
        }
    };

    /** Create from assign dialog — also assigns to the open score. */
    const handleCreateAndAssignTag = async (name: string) => {
        if (!tagTarget) {
            return;
        }
        const created = await createLibraryTag(userId, name);
        setTags((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
        patchAssignment(tagTarget.id, created.id, true);
        try {
            await setDocumentTag(tagTarget.id, created.id, true);
        } catch (err) {
            patchAssignment(tagTarget.id, created.id, false);
            throw err;
        } finally {
            // The tag exists either way; the assignment state is whichever
            // branch above left it in.
            persistSnapshot();
        }
    };

    /** Create from manage dialog — no score context, no auto-assign. */
    const handleCreateTagOnly = async (name: string) => {
        const created = await createLibraryTag(userId, name);
        setTags((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
        persistSnapshot();
    };

    const handleRenameTag = async (tagId: string, name: string) => {
        await renameLibraryTag(tagId, name);
        setTags((prev) =>
            prev
                .map((t) => (t.id === tagId ? { ...t, name: name.trim().replace(/\s+/g, ' ') } : t))
                .sort((a, b) => a.name.localeCompare(b.name)),
        );
        persistSnapshot();
    };

    const handleDeleteTag = async (tagId: string) => {
        await deleteLibraryTag(tagId);
        setTags((prev) => prev.filter((t) => t.id !== tagId));
        setAssignments((prev) => {
            const next = new Map(prev);
            for (const [docId, tagIds] of next) {
                const filtered = tagIds.filter((id) => id !== tagId);
                if (filtered.length === 0) {
                    next.delete(docId);
                } else {
                    next.set(docId, filtered);
                }
            }
            return next;
        });
        if (activeTagId === tagId) {
            setActiveTagId(null);
        }
        persistSnapshot();
    };

    const saveRename = async (title: string) => {
        if (!renameTarget) {
            return;
        }
        const target = renameTarget;
        setBusyAction(true);
        try {
            await renameDocument(target.id, title);
            setDocuments((docs) => docs?.map((d) => (d.id === target.id ? { ...d, title } : d)) ?? docs);
            setCopyRows((prev) =>
                prev && 'documents' in prev
                    ? { ...prev, documents: prev.documents.map((d) => (d.id === target.id ? { ...d, title } : d)) }
                    : prev,
            );
            setRemote((prev) =>
                prev
                    ? { ...prev, documents: prev.documents.map((d) => (d.id === target.id ? { ...d, title } : d)) }
                    : prev,
            );
            setRenameTarget(null);
            persistSnapshot();
        } finally {
            setBusyAction(false);
        }
    };

    /** Drop a score from the copy rows and the copy index, so a failed index reload cannot bring it back. */
    const dropCopy = (docId: string) => {
        setCopyRows((prev) =>
            prev && 'documents' in prev ? { ...prev, documents: prev.documents.filter((d) => d.id !== docId) } : prev,
        );
        setCopyBook((prev) => {
            if (prev?.status !== 'ready') {
                return prev;
            }
            const index = withoutCopy(prev.index, docId);
            return index === prev.index ? prev : { ...prev, index };
        });
    };

    const confirmDelete = async () => {
        if (!deleteTarget) {
            return;
        }
        const target = deleteTarget;
        setBusyAction(true);
        try {
            await deleteDocument(target);
            setDocuments((docs) => docs?.filter((d) => d.id !== target.id) ?? docs);
            dropCopy(target.id);
            if (target.copy_kind) {
                forgetCopyBook();
            }
            setRemote((prev) =>
                prev ? { ...prev, documents: prev.documents.filter((d) => d.id !== target.id) } : prev,
            );
            setAssignments((prev) => {
                const next = new Map(prev);
                next.delete(target.id);
                return next;
            });
            // A slot just came free, so the "you are at your score limit" notice
            // from the upload that failed a moment ago is no longer true.
            clearUploadError();
            persistSnapshot();
        } catch (err) {
            // A toast, not a line in the page: the score is still there, and
            // nothing waits on the teacher to dismiss the failure.
            toast.error(err instanceof Error ? err.message : 'Could not delete the score.');
        } finally {
            setBusyAction(false);
            setDeleteTarget(null);
        }
    };

    /** Drop a score from every piece of list state, after it left the library. */
    const forgetLocally = (docId: string) => {
        setDocuments((docs) => docs?.filter((d) => d.id !== docId) ?? docs);
        dropCopy(docId);
        // Server search / A-Z / filter results too, or the score lingers there.
        setRemote((prev) => (prev ? { ...prev, documents: prev.documents.filter((d) => d.id !== docId) } : prev));
        setFavorites((prev) => {
            if (!prev.has(docId)) {
                return prev;
            }
            const next = new Set(prev);
            next.delete(docId);
            return next;
        });
        setAssignments((prev) => {
            if (!prev.has(docId)) {
                return prev;
            }
            const next = new Map(prev);
            next.delete(docId);
            return next;
        });
    };

    const confirmLeave = async () => {
        if (!leaveTarget) {
            return;
        }
        const target = leaveTarget;
        setBusyAction(true);
        try {
            await leaveSharedDocument(target.id);
            forgetLocally(target.id);
            persistSnapshot();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Could not remove the score from your library.');
        } finally {
            setBusyAction(false);
            setLeaveTarget(null);
        }
    };

    // One array per score, rebuilt only when tags or assignments change: a
    // fresh array per render would defeat the memoized rows below.
    const tagsByDoc = useMemo(() => {
        const tagsById = new Map(tags.map((t) => [t.id, t]));
        const byDoc = new Map<string, LibraryTagRow[]>();
        for (const [docId, ids] of assignments) {
            byDoc.set(
                docId,
                ids.map((id) => tagsById.get(id)).filter((t): t is LibraryTagRow => t !== undefined),
            );
        }
        return byDoc;
    }, [tags, assignments]);
    const docTags = (docId: string): LibraryTagRow[] => tagsByDoc.get(docId) ?? NO_TAGS;

    const listShown = copiesMode ? !copiesLoading && copiesError === null : hasScores;
    const modeControls = (
        <>
            {canManageStudents ? (
                <Segmented
                    label="Whose scores"
                    value={copiesMode ? 'copies' : 'mine'}
                    options={MODE_OPTIONS}
                    onChange={changeMode}
                    size="md"
                />
            ) : null}
            {copiesMode && pickerStudents.length > 0 ? (
                <StudentPicker
                    students={pickerStudents}
                    value={copiesStudent?.id ?? ''}
                    onChange={(id) => showCopiesOf(id, true)}
                />
            ) : null}
        </>
    );

    return (
        <FileDropZone
            disabled={uploading || quotaExhausted}
            onFile={(file) => void onUpload(file).catch(() => undefined)}
        >
            <div className="mx-auto max-w-[1280px]">
                <TrialEndingBanner userId={userId} entitlements={entitlements} />
                <HomeScreenPromptBanner />
                {/*
                  No upload button in the header: the shell's top bar carries a
                  persistent one and the shelf ends in an "Add a score" tile. The
                  local-only path has no other home, so it rides alongside the
                  subtitle rather than standing alone where the button used to be.
                */}
                <PageHead
                    width="wide"
                    // Unloaded pages leave documents.length short of the library's size, and a failed
                    // first load leaves an empty placeholder, not an empty library.
                    eyebrow={
                        copiesMode
                            ? copiesStudent
                                ? `Student copies · ${copiesStudent.display_name}`
                                : 'Student copies'
                            : libraryEyebrow(userLabel, hasMore || loadFailure ? null : documents)
                    }
                    title="Library"
                    subtitle={
                        copiesMode ? (
                            copiesStudent ? (
                                <CopiesSubtitle student={copiesStudent} />
                            ) : null
                        ) : assignStudent ? (
                            <AssignSubtitle student={assignStudent} />
                        ) : assignParam !== null && (assignLookup === 'resolving' || assignLookup === 'failed') ? (
                            <AssignWaitSubtitle
                                studentId={assignParam}
                                failed={assignLookup === 'failed'}
                                pickedTitle={pendingPick?.doc.title ?? null}
                                onRetry={forgetCopyBook}
                            />
                        ) : (
                            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                                <p>Upload, organize, and share the scores you teach from.</p>
                                {hasScores ? <LocalOpenControl label="Open locally without uploading" page /> : null}
                            </div>
                        )
                    }
                />

                {canManageStudents && !listShown ? (
                    <div className="mt-8 flex flex-wrap items-center gap-3">{modeControls}</div>
                ) : null}

                {hasScores ? (
                    uploading && uploadPct !== null ? (
                        <ProgressBar
                            value={uploadPct}
                            label="Uploading score"
                            done={uploadFading}
                            className="mt-4 max-w-xs"
                        />
                    ) : null
                ) : copiesMode ? null : loadFailure ? (
                    <LibraryUnavailable reason={loadFailure} onRetry={retryLoad} />
                ) : documents !== null ? (
                    <EmptyLibrary
                        uploading={uploading}
                        quotaExhausted={quotaExhausted}
                        uploadPct={uploadPct}
                        uploadFading={uploadFading}
                        onUpload={onUpload}
                    />
                ) : null}

                {/*
              Both, never one instead of the other. The limit notice outlives the
              upload that raised it — and at the cap it is there before any
              upload, explaining the greyed-out button — so rendering it in place
              of statusError would swallow every later failure: an upload that
              errored, a listDocuments that failed, the offline notice. Two
              different things, and the teacher needs both. (A row action that
              fails — favorite, delete, leave — is a toast: nothing waits on it.)
            */}
                <ScoreLimitNotice
                    limit={limitNotice}
                    upgradeHint={quotaUpgradeHint}
                    onUpgrade={openPricing}
                    className="mt-5"
                    surface="panel"
                />
                {statusError ? (
                    isCachedListNotice ? (
                        <p className="mt-5 text-sm text-amber-800" role="status">
                            {statusError}
                        </p>
                    ) : (
                        <ErrorText className="mt-5">{statusError}</ErrorText>
                    )
                ) : null}

                {copiesMode && copiesError ? <ErrorText className="mt-5">{copiesError}</ErrorText> : null}

                {copiesMode ? (
                    copiesLoading ? (
                        <LibrarySkeleton view={view} label="Loading copies…" />
                    ) : null
                ) : documents === null ? (
                    <LibrarySkeleton view={view} label="Loading scores…" />
                ) : null}
                {listShown ? (
                    <section className="mt-8">
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-5">
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-3">
                                {modeControls}
                                <label className="sr-only" htmlFor="library-search">
                                    Search scores
                                </label>
                                <div className="relative min-w-0 max-sm:w-full sm:w-[300px]">
                                    <SearchIcon
                                        size={18}
                                        aria-hidden="true"
                                        className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-ink-muted"
                                    />
                                    <input
                                        ref={searchRef}
                                        id="library-search"
                                        type="search"
                                        value={query}
                                        onChange={(e) => {
                                            const value = e.target.value;
                                            setQuery(value);
                                            // A pasted title needs no typing pause. Keep matching against
                                            // the full server library whenever the local list is partial.
                                            if (
                                                !value.trim() ||
                                                (e.nativeEvent as InputEvent).inputType === 'insertFromPaste' ||
                                                value.length > query.length + 1
                                            ) {
                                                setDebouncedQuery(value.trim().toLowerCase());
                                            }
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Escape' && query !== '' && !e.nativeEvent.isComposing) {
                                                e.preventDefault();
                                                clearQuery();
                                            }
                                        }}
                                        placeholder="Search by title…"
                                        className={SEARCH_FIELD_CLASS}
                                    />
                                    {query !== '' && (
                                        <button
                                            type="button"
                                            aria-label="Clear search"
                                            onClick={clearQuery}
                                            className="absolute top-1/2 right-0.5 flex h-11 w-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-lg text-ink-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                                        >
                                            <CloseIcon size={18} aria-hidden="true" />
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-3.5 max-sm:justify-between">
                                <p className="text-sm whitespace-nowrap tabular-nums text-ink-muted" aria-live="polite">
                                    {countLabel}
                                </p>
                                <ViewToggle view={view} onChange={changeView} />
                            </div>
                        </div>

                        <div className="mt-4 flex flex-wrap items-center gap-2.5 pointer-coarse:gap-y-3">
                            <Segmented label="Sort" value={sort} options={SORT_OPTIONS} onChange={setSort} size="sm" />
                            <FilterChip
                                active={groupComposer}
                                onClick={() => {
                                    setGroupComposer((v) => !v);
                                    setGroupTag(false);
                                }}
                            >
                                Group by composer
                            </FilterChip>
                            {tags.length > 0 ? (
                                <FilterChip
                                    active={groupTag}
                                    onClick={() => {
                                        setGroupTag((v) => !v);
                                        setGroupComposer(false);
                                    }}
                                >
                                    Group by tag
                                </FilterChip>
                            ) : null}
                            <span aria-hidden="true" className="mx-1 hidden h-[22px] w-px bg-hairline sm:block" />
                            <div className={`${chipRowClassName} py-0.5 sm:gap-2.5 max-sm:basis-[calc(100%+2rem)]`}>
                                <FilterChip
                                    active={favoritesOnly}
                                    icon={<StarIcon size={14} />}
                                    onClick={() => setFavoritesOnly((v) => !v)}
                                >
                                    Favorites
                                </FilterChip>
                                <span className="sr-only">Tags</span>
                                {tags.map((tag) => (
                                    <FilterChip
                                        key={tag.id}
                                        active={activeTagId === tag.id}
                                        icon={<TagIcon size={14} />}
                                        onClick={() => setActiveTagId((id) => (id === tag.id ? null : tag.id))}
                                    >
                                        {tag.name}
                                    </FilterChip>
                                ))}
                                <button
                                    type="button"
                                    onClick={() => setManageTagsOpen(true)}
                                    className={TAG_LINK_CLASS}
                                >
                                    Add a tag…
                                </button>
                                {tags.length > 0 ? (
                                    <button
                                        type="button"
                                        onClick={() => setManageTagsOpen(true)}
                                        className={TAG_LINK_CLASS}
                                    >
                                        <SettingsIcon size={14} />
                                        Manage
                                    </button>
                                ) : null}
                            </div>
                        </div>

                        {serverMode && offline && !isCachedListNotice ? (
                            <p className="mt-4 text-sm text-amber-800" role="status">
                                {filtering
                                    ? `You’re offline, so only the ${listDocs?.length ?? 0} scores loaded here were searched.`
                                    : `You’re offline, so only the ${listDocs?.length ?? 0} scores loaded here are sorted A–Z.`}
                            </p>
                        ) : null}
                        {remoteError ? (
                            <ErrorText className="mt-4">
                                {filtering
                                    ? `Couldn’t search all of your scores, so only matches among the ${listDocs?.length ?? 0} loaded here are shown.`
                                    : `Couldn’t sort all of your scores A–Z, so only the ${listDocs?.length ?? 0} loaded here are shown.`}{' '}
                                {remoteError}{' '}
                                <button
                                    type="button"
                                    className="font-medium underline"
                                    onClick={() => {
                                        setRemoteFailure(null);
                                        setRemoteAttempt((n) => n + 1);
                                    }}
                                >
                                    Try again
                                </button>
                            </ErrorText>
                        ) : null}

                        {copiesNoStudents ? (
                            <EmptyState
                                className="mt-12"
                                title="No students yet"
                                body="Add a student, then assign them a score to see their copy here."
                            >
                                <Link to="/students" className={buttonClassName('primary')}>
                                    Go to Students
                                </Link>
                            </EmptyState>
                        ) : null}
                        {visible && visible.length === 0 ? (
                            <p
                                className="mt-[30px] rounded-2xl border border-panel-line px-6 py-10 text-center text-[15px] text-ink-muted [overflow-wrap:anywhere]"
                                role={searching ? 'status' : undefined}
                            >
                                {searching
                                    ? 'Searching all of your scores…'
                                    : copiesStudent && !filtering
                                      ? `No copies for ${firstNameOf(copiesStudent.display_name)} yet.`
                                      : activeTagId && !query.trim() && !favoritesOnly
                                        ? 'No scores with this tag yet.'
                                        : favoritesOnly && !query.trim()
                                          ? 'No favorites yet — tap the star on a score to keep it handy.'
                                          : `No scores match “${query.trim()}”.`}
                            </p>
                        ) : (
                            shownGroups?.map((group) => (
                                <section key={group.label ?? 'all'}>
                                    {group.label ? (
                                        <h3 className="mt-9 text-xs font-semibold uppercase tracking-[0.08em] text-ink-muted [overflow-wrap:anywhere]">
                                            {group.label}
                                        </h3>
                                    ) : null}
                                    {view === 'grid' && !groupComposer ? (
                                        <div className={`${group.label ? 'mt-4' : 'mt-[30px]'} ${SHELF_GRID}`}>
                                            {group.documents.map((doc) => (
                                                <ScoreCard
                                                    key={`${group.label ?? 'all'}-${doc.id}`}
                                                    doc={doc}
                                                    stripComposer={groupComposer && group.label !== null}
                                                    isFavorite={favorites.has(doc.id)}
                                                    isOwner={doc.owner_id === userId}
                                                    actions={actions}
                                                    copy={copyOf(doc.id)}
                                                    copies={
                                                        !copiesMode && canManageStudents && doc.owner_id === userId
                                                            ? copyIndex?.byOriginal.get(doc.id)
                                                            : undefined
                                                    }
                                                />
                                            ))}
                                            {showAddTile && allRowsShown ? (
                                                <AddScoreTile
                                                    uploading={uploading}
                                                    quotaExhausted={quotaExhausted}
                                                    onUpload={onUpload}
                                                />
                                            ) : null}
                                        </div>
                                    ) : (
                                        <ul
                                            className={`border-b border-hairline ${group.label ? 'mt-3' : 'mt-[30px]'}`}
                                        >
                                            {group.documents.map((doc) => (
                                                <ScoreRow
                                                    key={`${group.label ?? 'all'}-${doc.id}`}
                                                    doc={doc}
                                                    stripComposer={groupComposer && group.label !== null}
                                                    assignedTags={docTags(doc.id)}
                                                    isFavorite={favorites.has(doc.id)}
                                                    isOwner={doc.owner_id === userId}
                                                    actions={actions}
                                                    copy={copyOf(doc.id)}
                                                />
                                            ))}
                                        </ul>
                                    )}
                                </section>
                            ))
                        )}

                        {/* Not before every row is rendered: a sentinel under a
                            partial list would ask for the next page at once. */}
                        {canLoadMore && allRowsShown ? (
                            <div className="mt-8 flex flex-col items-center gap-2">
                                <div ref={sentinelRef} aria-hidden="true" />
                                {loadMoreError ? (
                                    <ErrorText>Couldn’t load more scores. {loadMoreError}</ErrorText>
                                ) : null}
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={loadingMore}
                                    onClick={() => void loadMore()}
                                >
                                    {loadingMore ? 'Loading more…' : loadMoreError ? 'Try again' : 'Load more scores'}
                                </Button>
                            </div>
                        ) : null}
                    </section>
                ) : null}

                {renameTarget ? (
                    <RenameDialog
                        doc={renameTarget}
                        busy={busyAction}
                        onClose={() => setRenameTarget(null)}
                        onSave={saveRename}
                    />
                ) : null}
                {deleteTarget ? (
                    <ConfirmDialog
                        title="Delete this score?"
                        body={`“${deleteTarget.title}” and all of its annotations will be removed for everyone it's shared with. This can't be undone.`}
                        confirmLabel="Delete"
                        danger
                        busy={busyAction}
                        onConfirm={() => void confirmDelete()}
                        onCancel={() => setDeleteTarget(null)}
                    />
                ) : null}
                {leaveTarget ? (
                    <ConfirmDialog
                        title="Remove from your library?"
                        body={`“${leaveTarget.title}” was shared with you. Removing it ends your access on every device — you'd need a new link from its owner to get it back. Marks you made stay on the score for everyone else.`}
                        confirmLabel="Remove"
                        danger
                        busy={busyAction}
                        onConfirm={() => void confirmLeave()}
                        onCancel={() => setLeaveTarget(null)}
                    />
                ) : null}
                <Suspense fallback={null}>
                    {shareTarget ? (
                        <ShareDialog
                            docId={shareTarget.id}
                            userId={userId}
                            role="owner"
                            onClose={() => setShareTarget(null)}
                            onMembersRemoved={forgetCopyBook}
                        />
                    ) : null}
                    {assignTarget ? (
                        <AssignDialog
                            documentId={assignTarget.doc.id}
                            documentTitle={assignTarget.doc.title}
                            preselectStudentId={assignTarget.preselect}
                            onClose={() => setAssignTarget(null)}
                            onAssigned={forgetCopyBook}
                        />
                    ) : null}
                    {tagTarget ? (
                        <TagAssignDialog
                            scoreTitle={tagTarget.title}
                            tags={tags}
                            assignedTagIds={new Set(assignments.get(tagTarget.id) ?? [])}
                            busy={busyAction}
                            onClose={() => setTagTarget(null)}
                            onToggleTag={handleToggleTag}
                            onCreateTag={handleCreateAndAssignTag}
                        />
                    ) : null}
                    {manageTagsOpen ? (
                        <TagManageDialog
                            tags={tags}
                            busy={busyAction}
                            onClose={() => setManageTagsOpen(false)}
                            onCreateTag={handleCreateTagOnly}
                            onRenameTag={handleRenameTag}
                            onDeleteTag={handleDeleteTag}
                        />
                    ) : null}
                </Suspense>
            </div>
        </FileDropZone>
    );
};

export const StudentPicker = ({
    students,
    value,
    onChange,
}: {
    students: readonly Pick<ManagedStudentRow, 'id' | 'display_name'>[];
    value: string;
    onChange: (studentId: string) => void;
}) => (
    <label className="inline-flex min-w-0 max-w-full items-center gap-2 text-sm text-ink-muted max-sm:w-full">
        Student
        <select
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="h-[46px] min-w-0 rounded-xl border-[1.5px] border-field-line bg-white px-3 text-[15px] font-semibold text-ink max-sm:flex-1"
        >
            {value ? null : <option value="">Choose a student</option>}
            {students.map((student) => (
                <option key={student.id} value={student.id}>
                    {student.display_name}
                </option>
            ))}
        </select>
    </label>
);

export const CopiesSubtitle = ({ student }: { student: Pick<ManagedStudentRow, 'id' | 'display_name'> }) => (
    <p>
        {student.display_name}’s copies. Marks you make here land on their page, not on your original.{' '}
        <Link
            to={`/students/${student.id}`}
            className="font-medium underline underline-offset-3 hover:text-ink pointer-coarse:inline-block pointer-coarse:hit-44-y"
        >
            Open {firstNameOf(student.display_name)}’s page
        </Link>
    </p>
);

const AssignSubtitle = ({ student }: { student: Pick<ManagedStudentRow, 'id' | 'display_name'> }) => (
    <p>
        Pick a score to assign to {student.display_name}.{' '}
        <Link
            to={`/students/${student.id}`}
            className="font-medium underline underline-offset-3 hover:text-ink pointer-coarse:inline-block pointer-coarse:hit-44-y"
        >
            Back to {firstNameOf(student.display_name)}’s page
        </Link>
    </p>
);

const AssignWaitSubtitle = ({
    studentId,
    failed,
    pickedTitle,
    onRetry,
}: {
    studentId: string;
    failed: boolean;
    pickedTitle: string | null;
    onRetry: () => void;
}) => (
    <p role="status" aria-label={failed ? 'Couldn’t load your students' : 'Loading your students'}>
        {failed ? (
            <>
                Couldn’t load your students.{' '}
                <button
                    type="button"
                    onClick={onRetry}
                    className="font-medium underline underline-offset-3 hover:text-ink pointer-coarse:inline-block pointer-coarse:hit-44-y"
                >
                    Retry
                </button>
            </>
        ) : pickedTitle ? (
            `Loading your students… “${pickedTitle}” opens to assign once they’re in.`
        ) : (
            'Loading your students… Pick a score to assign.'
        )}{' '}
        <Link
            to={`/students/${studentId}`}
            className="font-medium underline underline-offset-3 hover:text-ink pointer-coarse:inline-block pointer-coarse:hit-44-y"
        >
            Back to student’s page
        </Link>
    </p>
);

const FilterChip = ({
    active,
    icon,
    onClick,
    children,
}: {
    active: boolean;
    icon?: ReactNode;
    onClick: () => void;
    children: string;
}) => (
    <button
        type="button"
        aria-pressed={active}
        onClick={onClick}
        title={children}
        className={chipClassName(active, 'max-w-full [&>svg]:shrink-0')}
    >
        {icon}
        <span className="truncate">{children}</span>
    </button>
);

const SEARCH_FIELD_CLASS =
    'landing-input library-search-input h-[46px] w-full rounded-xl border-[1.5px] border-field-line bg-white pr-12 pl-[42px] text-base text-ink outline-none transition-colors placeholder:text-ink-muted';

const SORT_OPTIONS = [
    { value: 'recent', label: 'Recent' },
    { value: 'title', label: 'A–Z' },
] as const satisfies readonly SegmentedOption<LibrarySort>[];

const TAG_LINK_CLASS =
    'relative inline-flex h-[34px] shrink-0 items-center justify-center gap-1.5 px-1 text-[13px] font-medium whitespace-nowrap text-ink-muted underline underline-offset-[3px] transition-colors hover:text-ink pointer-coarse:hit-44 max-sm:pointer-coarse:min-w-11';

const SHELF_GRID =
    'grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(190px,1fr))] sm:gap-x-7 sm:gap-y-9';

/**
 * Last cell of the shelf. A <label> around a file input rather than a button,
 * for the same reason UploadButton is one — a file picker cannot be opened
 * programmatically without a user gesture on the input itself.
 *
 * The input is `sr-only` rather than `hidden` so it stays focusable: a tile
 * only reachable with a mouse would be the one upload path a keyboard user
 * cannot take.
 */
const AddScoreTile = ({
    uploading,
    quotaExhausted,
    onUpload,
}: {
    uploading: boolean;
    quotaExhausted: boolean;
    onUpload: (file: File) => Promise<void>;
}) => (
    <label
        className={`flex aspect-[1275/1650] cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-[1.5px] border-dashed border-[#b8b2a4] text-sm font-medium text-ink-muted transition-colors hover:border-accent hover:text-accent focus-within:border-accent focus-within:text-accent ${
            uploading || quotaExhausted ? 'pointer-events-none opacity-60' : ''
        }`}
    >
        <PlusIcon size={20} aria-hidden="true" />
        <span className="px-2 text-center">Add a score</span>
        <input
            type="file"
            accept={UPLOAD_ACCEPT}
            className="sr-only"
            disabled={uploading || quotaExhausted}
            onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                    void onUpload(file).catch(() => undefined);
                }
                e.target.value = '';
            }}
        />
    </label>
);

/** Shared by every untagged row, so their props compare equal between renders. */
const NO_TAGS: LibraryTagRow[] = [];

interface ScoreRowProps {
    doc: DocumentRow;
    stripComposer: boolean;
    assignedTags: LibraryTagRow[];
    isFavorite: boolean;
    isOwner: boolean;
    actions: ScoreActions;
    copy?: ScoreCopy;
}

/** The list view's row. Memoized like ScoreCard, for the same reason. */
export const ScoreRow = memo(
    ({ doc, stripComposer, assignedTags, isFavorite, isOwner, actions, copy }: ScoreRowProps) => {
        const hasTags = assignedTags.length > 0;
        const visibleTags = assignedTags.slice(0, INLINE_TAG_LIMIT);
        const overflow = assignedTags.length - visibleTags.length;
        const onTags = () => actions.editTags(doc);

        return (
            <li className="library-list-item library-card-settled">
                <div className="group relative flex items-center gap-0.5 border-t border-hairline px-1 transition-colors pointer-coarse:pr-2 hover:bg-ink/[0.03]">
                    {/*
                      Sibling of the text block, not a child of it: that block turns
                      into a column on phones, which would stack the thumbnail above
                      the title instead of beside it.
                    */}
                    <ScoreThumb docId={doc.id} contentRev={doc.content_rev ?? 0} thumbRev={doc.thumb_rev ?? null} />
                    <div className="ml-3 pointer-coarse:mr-1 flex min-w-0 flex-1 flex-col gap-1 py-2.5 sm:flex-row sm:items-center sm:gap-4 sm:py-3">
                        <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-2">
                                <Link
                                    to={`/doc/${doc.id}`}
                                    onClick={
                                        actions.pick && isOwner
                                            ? (event) => {
                                                  event.preventDefault();
                                                  actions.pick?.(doc);
                                              }
                                            : undefined
                                    }
                                    className="min-w-0 text-[15px] font-semibold text-ink transition-colors line-clamp-2 group-hover:text-accent-hover sm:line-clamp-none sm:block sm:truncate after:absolute after:inset-0 after:content-['']"
                                >
                                    {stripComposer ? displayTitleOf(doc.title) : doc.title}
                                </Link>
                                {copy ? <CopyPill copy={copy} className="relative shrink-0" /> : null}
                                {/* Past the free cap: still readable and exportable, just not writable. */}
                                {doc.archived_at ? (
                                    <span className="relative shrink-0">
                                        <Badge tone="warn">Archived</Badge>
                                    </span>
                                ) : null}
                            </div>
                            {hasTags ? (
                                <div className="relative mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pointer-coarse:mt-2 pointer-coarse:gap-y-4 pointer-coarse:pb-1">
                                    {/* The separator trails its chip rather than leading the
                                        next one, so a wrapped line never starts with a
                                        stray '·'. On touch each chip's hit area is
                                        stretched invisibly to 32px tall, and the margin,
                                        padding and wrap gap grow to match so that ring
                                        never reaches the title, the date or the next line. */}
                                    {visibleTags.map((tag, i) => (
                                        <span key={tag.id} className="inline-flex min-w-0 items-center gap-1.5">
                                            <button
                                                type="button"
                                                onClick={() => actions.filterTag(tag.id)}
                                                className="relative max-w-[8rem] text-xs text-ink-muted transition-colors hover:text-ink hover:underline pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-2"
                                                title={`Filter by ${tag.name}`}
                                            >
                                                {/* Truncated inside, not on the button: its overflow
                                                    would clip the hit area as well as the text. */}
                                                <span className="block truncate">{tag.name}</span>
                                            </button>
                                            {i < visibleTags.length - 1 ? (
                                                <span className="text-stone-300" aria-hidden="true">
                                                    ·
                                                </span>
                                            ) : null}
                                        </span>
                                    ))}
                                    {overflow > 0 ? (
                                        <button
                                            type="button"
                                            onClick={onTags}
                                            className="text-xs text-ink-muted transition-colors hover:text-ink"
                                            aria-label={`Edit tags, ${overflow} more`}
                                        >
                                            +{overflow}
                                        </button>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                        <span className="text-[13px] text-ink-muted tabular-nums sm:shrink-0">
                            {/* The reason, in words: a title tooltip never shows on touch. */}
                            {doc.archived_at ? (
                                <span className="text-amber-700">Read-only: over plan limit · </span>
                            ) : null}
                            {doc.page_count ? `${doc.page_count} ${doc.page_count === 1 ? 'page' : 'pages'} · ` : ''}
                            {formatUpdated(doc.updated_at)}
                        </span>
                    </div>
                    {/*
                      On touch the icons stay 32px (no sm: shrink) and each gets an
                      invisible 44x44 hit area centred on itself; the gaps widen
                      just enough that neighbouring areas never overlap. Growing
                      the buttons instead cost the title ~40px on phones.
                    */}
                    <button
                        type="button"
                        aria-pressed={isFavorite}
                        aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                        title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
                        onClick={() => actions.toggleFavorite(doc, !isFavorite)}
                        className={`relative grid place-items-center rounded-lg p-2 transition-colors hover:bg-ink/5 sm:p-1.5 sm:pointer-coarse:p-2 pointer-coarse:mr-2.5 pointer-coarse:hit-44 ${
                            isFavorite ? 'text-amber-500' : 'text-stone-300 hover:text-stone-500'
                        }`}
                    >
                        <StarIcon size={16} fill={isFavorite ? 'currentColor' : 'none'} />
                    </button>
                    <button
                        type="button"
                        aria-label={hasTags ? 'Edit tags' : 'Add tags'}
                        title={hasTags ? 'Edit tags' : 'Add tags'}
                        onClick={onTags}
                        className={`relative grid place-items-center rounded-lg p-2 transition-colors hover:bg-ink/5 sm:p-1.5 sm:pointer-coarse:p-2 pointer-coarse:mr-2.5 pointer-coarse:hit-44 ${
                            hasTags ? 'text-accent' : 'text-stone-300 hover:text-stone-500'
                        }`}
                    >
                        <TagIcon size={16} />
                    </button>
                    {isOwner ? (
                        <RowMenu
                            inline
                            onRename={() => actions.rename(doc)}
                            onShare={() => actions.share(doc)}
                            onAssign={actions.assign ? () => actions.assign?.(doc) : undefined}
                            onDelete={() => actions.remove(doc)}
                        />
                    ) : (
                        <SharedScoreMenu inline onLeave={() => actions.leave(doc)} />
                    )}
                </div>
            </li>
        );
    },
    (prev, next) =>
        prev.stripComposer === next.stripComposer &&
        prev.assignedTags === next.assignedTags &&
        prev.isFavorite === next.isFavorite &&
        prev.isOwner === next.isOwner &&
        prev.actions === next.actions &&
        prev.copy === next.copy &&
        sameDocRow(prev.doc, next.doc),
);

ScoreRow.displayName = 'ScoreRow';

const RenameDialog = ({
    doc,
    busy,
    onClose,
    onSave,
}: {
    doc: DocumentRow;
    busy: boolean;
    onClose: () => void;
    onSave: (title: string) => Promise<void>;
}) => {
    const [title, setTitle] = useState(doc.title);
    const [error, setError] = useState<string | null>(null);

    const submit = async () => {
        const trimmed = title.trim();
        if (!trimmed) {
            setError('Enter a title.');
            return;
        }
        try {
            await onSave(trimmed);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not rename the score.');
        }
    };

    return (
        <Dialog label="Rename score" onClose={onClose}>
            <TextField
                id="rename-title"
                label="Title"
                value={title}
                autoFocus
                onChange={(e) => setTitle(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        void submit();
                    }
                }}
            />
            {error ? <ErrorText className="mt-2">{error}</ErrorText> : null}
            <div className="mt-5 flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button size="sm" onClick={() => void submit()} disabled={busy}>
                    <SwapLabel labels={{ idle: 'Save changes', busy: 'Saving…' }} active={busy ? 'busy' : 'idle'} />
                </Button>
            </div>
        </Dialog>
    );
};

const UploadButton = ({
    uploading,
    quotaExhausted,
    onUpload,
}: {
    uploading: boolean;
    quotaExhausted: boolean;
    onUpload: (file: File) => Promise<void>;
}) => (
    <label
        className={buttonClassName(
            'primary',
            'sm',
            uploading || quotaExhausted ? 'pointer-events-none opacity-80' : '',
        )}
    >
        <UploadIcon size={16} />
        <SwapLabel labels={{ idle: 'Upload score', busy: 'Uploading…' }} active={uploading ? 'busy' : 'idle'} />
        <input
            type="file"
            accept={UPLOAD_ACCEPT}
            // Named outright: the wrapping label carries the inactive caption
            // too (aria-hidden), which a plain text match would read as one.
            aria-label={uploading ? 'Uploading…' : 'Upload score'}
            className="hidden"
            disabled={uploading || quotaExhausted}
            onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                    void onUpload(file).catch(() => undefined);
                }
                e.target.value = '';
            }}
        />
    </label>
);

/**
 * Why a library with no copy on this device could not be shown:
 * - offline: the browser says so; it loads by itself on reconnect.
 * - unreachable: online, but the request never got an answer (DNS, a
 *   blocker, an outage without CORS headers); retried on a backoff.
 * - error: the server answered with a failure.
 */
type LoadFailure = 'offline' | 'unreachable' | 'error';

const LIBRARY_RETRY_BASE_MS = 5000;
const LIBRARY_RETRY_MAX_MS = 60_000;

/**
 * The browser no longer says it is offline. A page showing an 'offline' state
 * that finds this when it starts listening for 'online' missed the event (it
 * fired between the state's paint and the listener), and must reload itself.
 * An 'offline' state is only ever set while navigator.onLine is false (see
 * classifyLoadFailure), so this cannot loop.
 */
const backOnline = (): boolean => typeof navigator === 'undefined' || navigator.onLine !== false;

const classifyLoadFailure = (...errors: unknown[]): LoadFailure => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return 'offline';
    }
    return errors.some(isTransportFailure) ? 'unreachable' : 'error';
};

/**
 * The notice over the list painted from this device's snapshot when the
 * network load failed — worded by the same split as LIBRARY_UNAVAILABLE_COPY,
 * so a browser that is online but cannot reach the server is not told it is
 * offline.
 */
const CACHED_LIST_NOTICE: Record<LoadFailure, string> = {
    offline: 'Offline — showing scores cached on this device.',
    unreachable: 'Couldn’t reach Cleffy — showing scores cached on this device.',
    error: 'Couldn’t load your latest scores — showing the ones cached on this device.',
};
const CACHED_LIST_NOTICES = new Set(Object.values(CACHED_LIST_NOTICE));

const LIBRARY_UNAVAILABLE_COPY: Record<LoadFailure, { title: string; body: string }> = {
    offline: { title: 'You’re offline', body: 'Your library will appear when you reconnect.' },
    unreachable: {
        title: 'Couldn’t reach Cleffy',
        body: 'Check your connection. We’ll keep trying — your scores are safe.',
    },
    error: {
        title: 'Couldn’t load your scores',
        body: 'Something went wrong loading them. Your scores are safe — try again in a moment.',
    },
};

/** The list could not be loaded and this device holds no copy of it. */
export const LibraryUnavailable = ({ reason, onRetry }: { reason: LoadFailure; onRetry: () => void }) => (
    <div className={EMPTY_PANEL}>
        <EmptyState title={LIBRARY_UNAVAILABLE_COPY[reason].title} body={LIBRARY_UNAVAILABLE_COPY[reason].body}>
            <Button size="sm" variant="secondary" onClick={onRetry}>
                Try again
            </Button>
            <LocalOpenControl label="Or open a PDF locally without uploading" page />
        </EmptyState>
    </div>
);

const EMPTY_PANEL = 'library-empty mt-8 rounded-2xl border border-panel-line px-6 py-12 md:py-16';

export const EmptyLibrary = ({
    uploading,
    quotaExhausted,
    uploadPct,
    uploadFading,
    onUpload,
}: {
    uploading: boolean;
    quotaExhausted: boolean;
    uploadPct: number | null;
    uploadFading: boolean;
    onUpload: (file: File) => Promise<void>;
}) => (
    <div className={EMPTY_PANEL}>
        <EmptyState title="No scores yet" body="Find a score or upload a PDF or photo to start annotating.">
            <div className="flex flex-wrap items-center justify-center gap-3">
                <Link to="/search" className={buttonClassName('primary', 'sm')}>
                    Find a score
                </Link>
                <UploadButton uploading={uploading} quotaExhausted={quotaExhausted} onUpload={onUpload} />
            </div>
            {uploading && uploadPct !== null ? (
                <ProgressBar
                    value={uploadPct}
                    label="Uploading score"
                    done={uploadFading}
                    className="w-full max-w-xs"
                />
            ) : null}
            <LocalOpenControl label="Or open a PDF locally without uploading" page />
        </EmptyState>
    </div>
);
