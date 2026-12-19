import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as InstallSurfaceModule from '@/features/install/installSurface';
import { libraryMutationEpoch, noteLibraryMutation } from '@/features/library/libraryCache';
import { LibraryPage } from '@/features/library/LibraryPage';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import type * as copyIndexModule from '@/features/roster/copyIndex';
import { buildCopyIndex } from '@/features/roster/copyIndex';
import type * as rosterServiceModule from '@/features/roster/rosterService';
import type * as shareServiceModule from '@/features/share/shareService';
import type { DocumentMemberListing, DocumentRow, LibraryTagRow, ManagedStudentRow } from '@/types/database';
import { indexCssHidesNativeSearchCancel } from '@/test/nativeSearchCancel';
import { effectiveBox, expectOwnTouchTargets, useViewport } from '@/test/touchLayout';

const toast = vi.hoisted(() => ({
    success: vi.fn(),
    saved: vi.fn(),
    shared: vi.fn(),
    error: vi.fn(),
    promise: vi.fn(<T,>(promise: Promise<T>) => promise),
}));
vi.mock('@/ui/toast', async (importOriginal) => ({ ...(await importOriginal<object>()), toast }));

const listDocuments = vi.fn();
const listFavoriteDocumentIds = vi.fn();
const setDocumentFavorite = vi.fn();
const renameDocument = vi.fn();
const deleteDocument = vi.fn();
const leaveSharedDocument = vi.fn();
const fetchLibraryPage = vi.fn();
const sweepPendingStorageCleanup = vi.fn();
const listLibraryTags = vi.fn();
const listDocumentTagMap = vi.fn();
const createLibraryTag = vi.fn();
const renameLibraryTag = vi.fn();
const deleteLibraryTag = vi.fn();
const setDocumentTag = vi.fn();
const fetchLibraryBootstrap = vi.fn();
const readCachedLibraryList = vi.fn();
const writeCachedLibraryList = vi.fn();
const prependCachedLibraryDocument = vi.fn();
const applyLibraryStarter = vi.fn();
const fetchDocumentsByIds = vi.fn();
const fetchCopyIndex = vi.fn();
const listRoster = vi.fn();
const assignCopies = vi.fn();
const countLiveMarks = vi.fn();
const listAssignmentsForStudents = vi.fn();
const listShareLinks = vi.fn();
const listDocumentMembers = vi.fn();
const removeMember = vi.fn();

vi.mock('@/features/roster/copyIndex', async (importActual) => ({
    ...(await importActual<typeof copyIndexModule>()),
    fetchCopyIndex: (...args: unknown[]) => fetchCopyIndex(...args),
}));

vi.mock('@/features/roster/rosterService', async (importActual) => ({
    ...(await importActual<typeof rosterServiceModule>()),
    listRoster: (...args: unknown[]) => listRoster(...args),
    assignCopies: (...args: unknown[]) => assignCopies(...args),
    countLiveMarks: (...args: unknown[]) => countLiveMarks(...args),
    listAssignmentsForStudents: (...args: unknown[]) => listAssignmentsForStudents(...args),
}));

vi.mock('@/features/library/documentsService', () => ({
    LIBRARY_PAGE_SIZE: 100,
    fetchLibraryPage: (...args: unknown[]) => fetchLibraryPage(...args),
    sweepPendingStorageCleanup: (...args: unknown[]) => sweepPendingStorageCleanup(...args),
    listDocuments: (...args: unknown[]) => listDocuments(...args),
    listFavoriteDocumentIds: (...args: unknown[]) => listFavoriteDocumentIds(...args),
    setDocumentFavorite: (...args: unknown[]) => setDocumentFavorite(...args),
    renameDocument: (...args: unknown[]) => renameDocument(...args),
    deleteDocument: (...args: unknown[]) => deleteDocument(...args),
    leaveSharedDocument: (...args: unknown[]) => leaveSharedDocument(...args),
    fetchDocumentsByIds: (...args: unknown[]) => fetchDocumentsByIds(...args),
}));

vi.mock('@/features/library/libraryBootstrap', () => ({
    fetchLibraryBootstrap: (...args: unknown[]) => fetchLibraryBootstrap(...args),
    readCachedLibraryList: (...args: unknown[]) => readCachedLibraryList(...args),
    writeCachedLibraryList: (...args: unknown[]) => writeCachedLibraryList(...args),
    prependCachedLibraryDocument: (...args: unknown[]) => prependCachedLibraryDocument(...args),
}));

vi.mock('@/features/library/libraryStarter', () => ({
    applyLibraryStarter: (...args: unknown[]) => applyLibraryStarter(...args),
}));

vi.mock('@/features/library/tagsService', () => ({
    listLibraryTags: (...args: unknown[]) => listLibraryTags(...args),
    listDocumentTagMap: (...args: unknown[]) => listDocumentTagMap(...args),
    createLibraryTag: (...args: unknown[]) => createLibraryTag(...args),
    renameLibraryTag: (...args: unknown[]) => renameLibraryTag(...args),
    deleteLibraryTag: (...args: unknown[]) => deleteLibraryTag(...args),
    setDocumentTag: (...args: unknown[]) => setDocumentTag(...args),
}));

// Covers are not what these tests are about; the real service would run
// every row's IndexedDB lookups through fake-indexeddb, one slice of rows at
// a time (ROWS_PER_TASK), and make the hundred-row tests crawl.
vi.mock('@/features/library/thumbnailService', () => ({
    getThumbnail: vi.fn(() => Promise.resolve(null)),
    readyCoverUrl: () => undefined,
    primeLibraryCovers: vi.fn(),
}));
vi.mock('@/features/share/shareService', async (importActual) => ({
    ...(await importActual<typeof shareServiceModule>()),
    listShareLinks: (...args: unknown[]) => listShareLinks(...args),
    listDocumentMembers: (...args: unknown[]) => listDocumentMembers(...args),
    removeMember: (...args: unknown[]) => removeMember(...args),
}));

const resolveInstallSurface = vi.fn((_canPromptInstall = false): InstallSurfaceModule.InstallSurface => 'other');

vi.mock('@/features/install/installSurface', async () => {
    const actual = await vi.importActual<typeof InstallSurfaceModule>('@/features/install/installSurface');
    return {
        ...actual,
        resolveInstallSurface: (canPromptInstall?: boolean) => resolveInstallSurface(canPromptInstall),
    };
});

const doc = (id: string, title: string): DocumentRow => ({
    id,
    owner_id: 'teacher-1',
    title,
    storage_path: `${id}/original.pdf`,
    page_count: 3,
    content_rev: 0,
    thumb_rev: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    archived_at: null,
});

const TOUCH_TARGET_PX = 44;
const STAR_ICON_PX = 16;
const ROW_GAP_PX = 2;

const tag = (id: string, name: string): LibraryTagRow => ({
    id,
    user_id: 'teacher-1',
    name,
    created_at: '2026-08-01T00:00:00Z',
});

const FREE_ENTITLEMENTS = {
    user_id: 'teacher-1',
    tier: 'free' as const,
    status: null,
    source: 'none' as const,
    current_period_end: null,
    limits: {
        cloud_scores: 3,
        omr_runs: 3,
        vision_reads: 5,
        smart_imports: 2,
        pdf_exports: 1,
        students: 0,
    },
};

const mockBootstrap = (
    overrides: {
        documents?: DocumentRow[];
        hasMore?: boolean;
        favoriteIds?: Set<string>;
        tags?: LibraryTagRow[];
        documentTags?: Map<string, string[]>;
    } = {},
) => {
    // Resolved lazily so fetchedAtEpoch is honest even for a test that bumps
    // the epoch before the page mounts.
    fetchLibraryBootstrap.mockImplementation(async () => ({
        documents: overrides.documents ?? [
            doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
            doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
        ],
        hasMore: overrides.hasMore ?? false,
        favoriteIds: overrides.favoriteIds ?? new Set(),
        tags: overrides.tags ?? [],
        documentTags: overrides.documentTags ?? new Map(),
        entitlements: FREE_ENTITLEMENTS,
        fetchedAtEpoch: libraryMutationEpoch(),
    }));
};

const outletContext: LibraryOutletContext = {
    userId: 'teacher-1',
    userLabel: 'Ada Teacher',
    uploadPct: null,
    uploading: false,
    onUpload: vi.fn(),
    onImportImslp: vi.fn(),
    clearUploadError: vi.fn(),
    uploadLimit: null,
    tier: 'free',
    canManageStudents: true,
    openPricing: vi.fn(),
};

/**
 * Node defines a `localStorage` global whose getter returns undefined unless
 * the process was started with --localstorage-file, and under vitest's jsdom
 * environment `window` IS globalThis — so that getter shadows the Storage jsdom
 * built and `window.localStorage` reads as undefined.
 *
 * The page survives that on its own (libraryPrefs treats a throwing store as
 * "nothing saved" and falls back to the shelf), but these tests need a store
 * they can seed, so they bring their own.
 */
const memoryStorage = (): Storage => {
    const entries = new Map<string, string>();
    return {
        get length() {
            return entries.size;
        },
        key: (i: number) => [...entries.keys()][i] ?? null,
        getItem: (k: string) => entries.get(k) ?? null,
        setItem: (k: string, v: string) => void entries.set(k, String(v)),
        removeItem: (k: string) => void entries.delete(k),
        clear: () => entries.clear(),
    };
};

vi.stubGlobal('localStorage', memoryStorage());

const ContextFrame = () => <Outlet context={outletContext} />;

const LocationProbe = () => {
    const location = useLocation();
    return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
};

const NavigateButton = ({ to }: { to: string }) => {
    const navigate = useNavigate();
    return (
        <button type="button" onClick={() => void navigate(to)}>
            Go elsewhere
        </button>
    );
};

const renderLibrary = (entry = '/library') =>
    render(
        <MemoryRouter initialEntries={[entry]}>
            <LocationProbe />
            <Routes>
                <Route element={<ContextFrame />}>
                    <Route path="/library" element={<LibraryPage />} />
                </Route>
            </Routes>
        </MemoryRouter>,
    );

/**
 * Open the `index`th score menu. The menu is a lazy chunk: until it has loaded,
 * its trigger is a stand-in that the real one replaces, and a press aimed at the
 * stand-in just as it goes is lost. So press again, on the trigger as it is now,
 * until the menu is up.
 */
/** Opens a row's score menu; the menu mounts once its lazy chunk is in (ui/Menu). */
const openScoreMenu = async (user: ReturnType<typeof userEvent.setup>, index = 0) => {
    await user.click(screen.getAllByRole('button', { name: 'Score actions' })[index] as HTMLElement);
    expect(await screen.findByRole('menu')).toBeInTheDocument();
};

beforeEach(() => {
    vi.clearAllMocks();
    // The page now defaults to the shelf. Every assertion below is about the
    // list — its rows, its stretched links, its per-row controls — so the tests
    // pin the view rather than being rewritten around cards. The grid has its
    // own describe block at the end of this file.
    window.localStorage.setItem('cleffy:library-view', 'list');
    window.localStorage.removeItem('cleffy:home-screen-prompt-dismissed');
    resolveInstallSurface.mockReturnValue('other');
    listDocuments.mockResolvedValue({
        documents: [
            doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
            doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
        ],
        hasMore: false,
    });
    readCachedLibraryList.mockResolvedValue(null);
    writeCachedLibraryList.mockResolvedValue(undefined);
    prependCachedLibraryDocument.mockResolvedValue(undefined);
    applyLibraryStarter.mockImplementation(async (_userId: string, documents: unknown[]) => documents);
    mockBootstrap();
    listFavoriteDocumentIds.mockResolvedValue(new Set());
    setDocumentFavorite.mockResolvedValue(undefined);
    listLibraryTags.mockResolvedValue([]);
    listDocumentTagMap.mockResolvedValue(new Map());
    setDocumentTag.mockResolvedValue(undefined);
    fetchLibraryPage.mockResolvedValue({ documents: [], hasMore: false });
    sweepPendingStorageCleanup.mockResolvedValue(undefined);
    listShareLinks.mockResolvedValue([]);
    listDocumentMembers.mockResolvedValue([]);
    listRoster.mockResolvedValue([]);
    fetchCopyIndex.mockResolvedValue(buildCopyIndex([], [], []));
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('LibraryPage', () => {
    it('renders rows with favorite stars, tag buttons, and action menus', async () => {
        renderLibrary();
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: 'Add to favorites' })).toHaveLength(2);
        expect(screen.getAllByRole('button', { name: 'Add tags' })).toHaveLength(2);
        expect(screen.getAllByRole('button', { name: 'Score actions' })).toHaveLength(2);
        expect(screen.getByRole('button', { name: 'Add a tag…' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { level: 1, name: 'Library' })).toBeInTheDocument();
        expect(screen.getByText('Ada Teacher · 2 scores')).toBeInTheDocument();
    });

    it('opens the Score actions menu on paper, as the viewer’s Export menu does', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');

        await openScoreMenu(user);

        const menu = screen.getByRole('menu');
        expect(menu).toHaveClass('bg-paper', 'rounded-[18px]');
        expect(menu).not.toHaveClass('bg-white');
    });

    it('gives each Favorites-row chip, even a one-letter tag, its own unclipped 44px target on a coarse phone', async () => {
        useViewport({ width: 390, coarse: true });
        const tags = [tag('t-i', 'i'), tag('t-l', 'l')];
        listLibraryTags.mockResolvedValue(tags);
        mockBootstrap({ tags, documentTags: new Map() });
        renderLibrary();
        await screen.findByRole('button', { name: 'l', pressed: false });
        const row = screen.getByRole('button', { name: 'Favorites' }).parentElement as HTMLElement;
        expect(Array.from(row.querySelectorAll('button'), (b) => b.textContent)).toEqual([
            'Favorites',
            'i',
            'l',
            'Add a tag…',
            'Manage',
        ]);
        expectOwnTouchTargets(row);
    });

    it('gives each row’s star a 44px touch target that stays clear of the title', async () => {
        useViewport({ width: 360, coarse: true });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        const stars = screen.getAllByRole('button', { name: 'Add to favorites' });
        expect(stars).toHaveLength(2);
        for (const star of stars) {
            const box = effectiveBox(star);
            expect(box.hit44).toBe(true);
            const overhang = (TOUCH_TARGET_PX - (box.paddingTop + STAR_ICON_PX + box.paddingBottom)) / 2;
            const textBlock = star.previousElementSibling as HTMLElement;
            expect(effectiveBox(textBlock).marginRight + ROW_GAP_PX).toBeGreaterThanOrEqual(overhang);
        }
    });

    it('leaves the row’s star and title spacing alone on a fine pointer', async () => {
        useViewport({ width: 1024, coarse: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        for (const star of screen.getAllByRole('button', { name: 'Add to favorites' })) {
            expect(effectiveBox(star).hit44).toBe(false);
            expect(effectiveBox(star.previousElementSibling as HTMLElement).marginRight).toBe(0);
        }
    });

    it('keeps the Favorites row compact on desktop', async () => {
        useViewport({ width: 1024, coarse: false });
        renderLibrary();
        const favorites = await screen.findByRole('button', { name: 'Favorites' });
        const row = favorites.parentElement as HTMLElement;
        expect(effectiveBox(row)).toMatchObject({ paddingTop: 2, paddingBottom: 2 });
        expect(effectiveBox(favorites)).toMatchObject({ height: 34, minWidth: 0 });
    });

    it('hides the native search clear button, which the Clear search button replaces', async () => {
        renderLibrary();
        const search = await screen.findByRole('searchbox', { name: 'Search scores' });
        expect(indexCssHidesNativeSearchCancel(search)).toBe(true);
    });

    it('clears the search on Escape, restores the full list, and keeps focus in the field', async () => {
        const user = userEvent.setup();
        renderLibrary();
        const search = await screen.findByRole('searchbox', { name: 'Search scores' });
        await screen.findByText('An Chloe (Mozart, Wolfgang Amadeus)');

        await user.type(search, 'bach');
        await waitFor(() => expect(screen.queryByText('An Chloe (Mozart, Wolfgang Amadeus)')).not.toBeInTheDocument());
        await user.keyboard('{Escape}');

        expect(search).toHaveValue('');
        expect(search).toHaveFocus();
        expect(await screen.findByText('An Chloe (Mozart, Wolfgang Amadeus)')).toBeInTheDocument();
        expect(screen.getByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
    });

    it('shows a Clear search button only while there is a query, and it clears and refocuses', async () => {
        const user = userEvent.setup();
        renderLibrary();
        const search = await screen.findByRole('searchbox', { name: 'Search scores' });

        expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();

        await user.type(search, 'mozart');
        await user.click(screen.getByRole('button', { name: 'Clear search' }));

        expect(search).toHaveValue('');
        expect(search).toHaveFocus();
        expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    });

    it('leaves Escape on an empty search to outer handlers and claims it on a non-empty one', async () => {
        const user = userEvent.setup();
        const prevented: boolean[] = [];
        const record = (e: KeyboardEvent) => {
            if (e.key === 'Escape') prevented.push(e.defaultPrevented);
        };
        document.addEventListener('keydown', record);
        try {
            renderLibrary();
            const search = await screen.findByRole('searchbox', { name: 'Search scores' });

            search.focus();
            await user.keyboard('{Escape}');
            expect(prevented).toEqual([false]);

            await user.type(search, 'bach');
            await user.keyboard('{Escape}');
            expect(prevented).toEqual([false, true]);
        } finally {
            document.removeEventListener('keydown', record);
        }
    });

    it('leaves Escape that ends an IME composition to the input method', async () => {
        const user = userEvent.setup();
        renderLibrary();
        const search = await screen.findByRole('searchbox', { name: 'Search scores' });
        await user.type(search, 'bach');

        const notPrevented = fireEvent.keyDown(search, { key: 'Escape', isComposing: true });

        expect(notPrevented).toBe(true);
        expect(search).toHaveValue('bach');
    });

    it('says “1 page”, not “1 pages”, for a single-page score', async () => {
        const docs = [{ ...doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'), page_count: 1 }];
        listDocuments.mockResolvedValue({ documents: docs, hasMore: false });
        mockBootstrap({ documents: docs });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        expect(screen.getByText(/1 page ·/)).toBeInTheDocument();
    });

    it('marks archived scores, which stay open but read-only', async () => {
        const docs = [
            doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
            { ...doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'), archived_at: '2026-08-01T00:00:00Z' },
        ];
        listDocuments.mockResolvedValue({ documents: docs, hasMore: false });
        mockBootstrap({ documents: docs });
        renderLibrary();

        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(screen.getAllByText('Archived')).toHaveLength(1);
        // Still a link — archived means read-only, never hidden or deleted.
        expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toHaveAttribute(
            'href',
            '/doc/d2',
        );
    });

    it('does not mark anything archived when nothing is', async () => {
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(screen.queryByText('Archived')).not.toBeInTheDocument();
    });

    it('shows the limit-reached notice with an upgrade action instead of red error text', async () => {
        const user = userEvent.setup();
        const { LimitReachedError } = await import('@/features/billing/limitErrors');
        const openPricing = vi.fn();
        const context: LibraryOutletContext = {
            ...outletContext,
            openPricing,
            limitNotice: new LimitReachedError({
                code: 'limit_reached',
                metric: 'cloud_scores',
                limit: 3,
                tier: 'free',
            }),
        };

        render(
            <MemoryRouter initialEntries={['/library']}>
                <Routes>
                    <Route element={<Outlet context={context} />}>
                        <Route path="/library" element={<LibraryPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        expect(await screen.findByText(/reached your 3 free cloud scores/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'See plans' }));
        expect(openPricing).toHaveBeenCalled();
    });

    it('shows a later failure alongside the limit notice instead of behind it', async () => {
        // The limit notice outlives the upload that raised it — nothing but the
        // next upload clears it — so rendering it INSTEAD of the status error hid
        // every later failure: the teacher deletes a score to make room, the
        // delete fails, and all they see is the same unchanged upgrade prompt.
        const user = userEvent.setup();
        const { LimitReachedError } = await import('@/features/billing/limitErrors');
        deleteDocument.mockRejectedValue(new Error('Network request failed'));
        const context: LibraryOutletContext = {
            ...outletContext,
            limitNotice: new LimitReachedError({
                code: 'limit_reached',
                metric: 'cloud_scores',
                limit: 3,
                tier: 'free',
            }),
        };

        render(
            <MemoryRouter initialEntries={['/library']}>
                <Routes>
                    <Route element={<Outlet context={context} />}>
                        <Route path="/library" element={<LibraryPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 1);
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete' }));

        // A toast: the failure blocks nothing, and the limit notice stays put.
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Network request failed'));
        expect(screen.getByText(/reached your 3 free cloud scores/)).toBeInTheDocument();
        // The score is still there, which is the thing the error has to explain.
        expect(screen.getByText('An Chloe (Mozart, Wolfgang Amadeus)')).toBeInTheDocument();
    });

    it('drops the limit notice once a delete frees a slot', async () => {
        const user = userEvent.setup();
        const { LimitReachedError } = await import('@/features/billing/limitErrors');
        const clearUploadError = vi.fn();
        deleteDocument.mockResolvedValue(undefined);
        const context: LibraryOutletContext = {
            ...outletContext,
            clearUploadError,
            limitNotice: new LimitReachedError({
                code: 'limit_reached',
                metric: 'cloud_scores',
                limit: 3,
                tier: 'free',
            }),
        };

        render(
            <MemoryRouter initialEntries={['/library']}>
                <Routes>
                    <Route element={<Outlet context={context} />}>
                        <Route path="/library" element={<LibraryPage />} />
                    </Route>
                </Routes>
            </MemoryRouter>,
        );

        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 1);
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete' }));

        await waitFor(() => expect(clearUploadError).toHaveBeenCalled());
    });

    it('toggles a favorite through the service', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        const stars = screen.getAllByRole('button', { name: 'Add to favorites' });
        await user.click(stars[0] as HTMLElement);
        expect(setDocumentFavorite).toHaveBeenCalledWith('d1', 'teacher-1', true);
        expect(screen.getAllByRole('button', { name: 'Remove from favorites' })).toHaveLength(1);
    });

    it('refetches instead of applying a bootstrap response that a favorite toggle outran', async () => {
        const user = userEvent.setup();
        // The Dexie snapshot paints an interactive grid while the network is out.
        readCachedLibraryList.mockResolvedValue({
            documents: [
                doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
            ],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
        });
        const bootFor = (favoriteIds: Set<string>) => ({
            // A deliberately different list from the snapshot: if the page ever
            // applied this stale payload, d2 would vanish from the grid.
            documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')],
            hasMore: false,
            favoriteIds,
            tags: [],
            documentTags: new Map<string, string[]>(),
            entitlements: FREE_ENTITLEMENTS,
            fetchedAtEpoch: libraryMutationEpoch(),
        });
        let resolveBootstrap: (boot: unknown) => void = () => undefined;
        // First request: deferred, dispatched before the click. Later requests
        // (the page's refetch) answer with the post-toggle server state.
        fetchLibraryBootstrap
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveBootstrap = resolve;
                    }),
            )
            .mockImplementation(async () => ({
                documents: [
                    doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                    doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
                ],
                hasMore: false,
                favoriteIds: new Set(['d1']),
                tags: [],
                documentTags: new Map<string, string[]>(),
                entitlements: FREE_ENTITLEMENTS,
                fetchedAtEpoch: libraryMutationEpoch(),
            }));
        // The real service bumps the mutation epoch before its write; the mock
        // must mirror that, or the page cannot tell the response is stale.
        setDocumentFavorite.mockImplementation(async () => {
            noteLibraryMutation();
        });

        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        const staleBoot = bootFor(new Set<string>());
        const stars = screen.getAllByRole('button', { name: 'Add to favorites' });
        await user.click(stars[0] as HTMLElement);
        expect(screen.getAllByRole('button', { name: 'Remove from favorites' })).toHaveLength(1);

        // The response — a snapshot taken before the click — arrives late. The
        // page must refetch rather than turn the star off or drop d2.
        resolveBootstrap(staleBoot);
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(fetchLibraryBootstrap.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(screen.getAllByRole('button', { name: 'Remove from favorites' })).toHaveLength(1);
        expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toBeInTheDocument();
    });

    it('keeps the painted, edit-bearing list when every refetch is outrun too', async () => {
        readCachedLibraryList.mockResolvedValue({
            documents: [
                doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
            ],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
        });
        // Every payload is permanently one epoch behind — the pathological
        // mutations-keep-racing case. The painted list already reflects the
        // user's edits, so the loop must exhaust WITHOUT applying any of them.
        fetchLibraryBootstrap.mockImplementation(async () => ({
            documents: [doc('d3', 'Etude (Chopin, Frederic)')],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
            entitlements: FREE_ENTITLEMENTS,
            fetchedAtEpoch: libraryMutationEpoch() - 1,
        }));

        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await waitFor(() => expect(fetchLibraryBootstrap).toHaveBeenCalledTimes(3));
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Etude (Chopin, Frederic)' })).not.toBeInTheDocument();
    });

    it('takes the last payload on an unpainted page even when every pass was outrun', async () => {
        // Nothing cached AND payloads permanently one epoch behind: the loop
        // must exhaust and still paint — anything beats no list at all.
        readCachedLibraryList.mockResolvedValue(null);
        fetchLibraryBootstrap.mockImplementation(async () => ({
            documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
            entitlements: FREE_ENTITLEMENTS,
            fetchedAtEpoch: libraryMutationEpoch() - 1,
        }));

        renderLibrary();
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(fetchLibraryBootstrap).toHaveBeenCalledTimes(3);
        expect(screen.queryByText('Loading scores…')).not.toBeInTheDocument();
    });

    it('still paints when a mutation raced the very first load and nothing was cached', async () => {
        // First visit / private mode: no snapshot, nothing painted yet — a
        // shell upload bumping the epoch mid-flight must not strand the page
        // on "Loading scores…".
        readCachedLibraryList.mockResolvedValue(null);
        let resolveBootstrap: (boot: unknown) => void = () => undefined;
        fetchLibraryBootstrap.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveBootstrap = resolve;
                }),
        );
        // Leave the beforeEach mockBootstrap() implementation for later calls.

        renderLibrary();
        expect(await screen.findByText('Loading scores…')).toBeInTheDocument();
        const staleEpoch = libraryMutationEpoch();
        noteLibraryMutation();
        resolveBootstrap({
            documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
            entitlements: FREE_ENTITLEMENTS,
            fetchedAtEpoch: staleEpoch,
        });

        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(screen.queryByText('Loading scores…')).not.toBeInTheDocument();
        expect(fetchLibraryBootstrap.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('refetches the four-GET fallback too when a toggle outran it', async () => {
        const user = userEvent.setup();
        readCachedLibraryList.mockResolvedValue({
            documents: [
                doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
            ],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
        });
        // The RPC is unavailable on this deployment: every pass falls back.
        fetchLibraryBootstrap.mockRejectedValue(new Error('rpc missing'));
        let resolveDocs: (value: unknown) => void = () => undefined;
        listDocuments
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        resolveDocs = resolve;
                    }),
            )
            .mockResolvedValue({
                documents: [
                    doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                    doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
                ],
                hasMore: false,
            });
        listFavoriteDocumentIds.mockResolvedValueOnce(new Set<string>()).mockResolvedValue(new Set(['d1']));
        setDocumentFavorite.mockImplementation(async () => {
            noteLibraryMutation();
        });

        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        const stars = screen.getAllByRole('button', { name: 'Add to favorites' });
        await user.click(stars[0] as HTMLElement);
        expect(screen.getAllByRole('button', { name: 'Remove from favorites' })).toHaveLength(1);

        resolveDocs({
            documents: [
                doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
                doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
            ],
            hasMore: false,
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
        await waitFor(() => expect(listDocuments.mock.calls.length).toBeGreaterThanOrEqual(2));
        expect(screen.getAllByRole('button', { name: 'Remove from favorites' })).toHaveLength(1);
    });

    it('groups by composer with headers when toggled', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(screen.getByRole('button', { name: 'Group by composer' }));
        expect(screen.getByRole('heading', { name: 'Bach, Johann Sebastian' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Mozart, Wolfgang Amadeus' })).toBeInTheDocument();
        // Grouped rows drop the composer suffix — the header carries it.
        expect(screen.getByText('An Chloe')).toBeInTheDocument();
    });

    it('opens the row menu and drives rename through the service', async () => {
        const user = userEvent.setup();
        renameDocument.mockResolvedValue(undefined);
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 0);
        await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
        const field = await screen.findByLabelText('Title');
        await user.clear(field);
        await user.type(field, 'BWV 855');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
        await waitFor(() => expect(renameDocument).toHaveBeenCalledWith('d1', 'BWV 855'));
        expect(await screen.findByText('BWV 855')).toBeInTheDocument();
    });

    it('swaps Save changes for Saving… in place while a rename saves', async () => {
        const user = userEvent.setup();
        renameDocument.mockReturnValue(new Promise(() => undefined));
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 0);
        await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
        await user.click(await screen.findByRole('button', { name: 'Save changes' }));

        const saving = await screen.findByRole('button', { name: 'Saving…' });
        expect(saving).toBeDisabled();
        expect(within(saving).getByText('Save changes')).toHaveAttribute('aria-hidden', 'true');
    });

    it('shows the starter score in place of an empty library', async () => {
        mockBootstrap({ documents: [] });
        const starter = doc('starter-1', 'Für Elise (Beethoven, Ludwig van)');
        applyLibraryStarter.mockResolvedValue([starter]);
        renderLibrary();

        expect(await screen.findByRole('link', { name: 'Für Elise (Beethoven, Ludwig van)' })).toBeInTheDocument();
        expect(screen.queryByText('No scores yet')).not.toBeInTheDocument();
        expect(screen.getByText('Ada Teacher · 1 score')).toBeInTheDocument();
        expect(applyLibraryStarter).toHaveBeenCalledWith('teacher-1', [], false);
        await waitFor(() =>
            expect(prependCachedLibraryDocument).toHaveBeenCalledWith(
                'teacher-1',
                expect.objectContaining({ documents: [] }),
                starter,
            ),
        );
    });

    it('swaps the empty library’s Upload score caption in place while a score uploads', async () => {
        mockBootstrap({ documents: [] });
        outletContext.uploading = true;
        try {
            renderLibrary();
            await screen.findByText('No scores yet');
            const input = screen.getByLabelText('Uploading…', { selector: 'input' });
            expect(input).toBeDisabled();
            const caption = screen.getByText('Uploading…', { selector: '[data-swap-active]' });
            expect(caption.parentElement).toHaveClass('swap-label');
            expect(screen.getByText('Upload score', { selector: 'span' })).toHaveAttribute('aria-hidden', 'true');
        } finally {
            outletContext.uploading = false;
        }
    });

    it('deletes after confirmation', async () => {
        const user = userEvent.setup();
        deleteDocument.mockResolvedValue(undefined);
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 1);
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        expect(await screen.findByRole('alertdialog', { name: 'Delete this score?' })).toBeInTheDocument();
        await user.click(await screen.findByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith(expect.objectContaining({ id: 'd2' })));
        await waitFor(() => expect(screen.queryByText('An Chloe (Mozart, Wolfgang Amadeus)')).not.toBeInTheDocument());
    });

    it('dispatches the bootstrap before the snapshot read resolves, and skips the paint a fresh answer beat', async () => {
        const order: string[] = [];
        let releaseCache: (value: unknown) => void = () => undefined;
        readCachedLibraryList.mockImplementation(
            () =>
                new Promise((resolve) => {
                    order.push('cache-read');
                    releaseCache = resolve;
                }),
        );
        fetchLibraryBootstrap.mockImplementation(async () => {
            order.push('bootstrap');
            return {
                documents: [doc('d1', 'Fresh from the server')],
                hasMore: false,
                favoriteIds: new Set<string>(),
                tags: [],
                documentTags: new Map<string, string[]>(),
                entitlements: FREE_ENTITLEMENTS,
                fetchedAtEpoch: libraryMutationEpoch(),
            };
        });
        renderLibrary();

        await waitFor(() => expect(order).toEqual(['bootstrap', 'cache-read']));
        // The network answered while IndexedDB was still opening.
        await new Promise((r) => setTimeout(r, 10));
        releaseCache({
            documents: [doc('d1', 'Stale snapshot title')],
            hasMore: false,
            favoriteIds: new Set<string>(),
            tags: [],
            documentTags: new Map<string, string[]>(),
        });

        // Flush the cache-paint microtask before waiting on the fresh title —
        // otherwise a reverted firstResolved guard can paint stale and then
        // overwrite it, and findByText still passes.
        await act(async () => {
            await Promise.resolve();
        });
        expect(screen.queryByText('Stale snapshot title')).not.toBeInTheDocument();
        expect(await screen.findByText('Fresh from the server')).toBeInTheDocument();
    });

    describe('snapshot write-through', () => {
        it('persists the post-edit list after a favorite lands, so the next visit paints it', async () => {
            const user = userEvent.setup();
            renderLibrary();
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
            expect(writeCachedLibraryList).not.toHaveBeenCalled();

            await user.click(screen.getAllByRole('button', { name: 'Add to favorites' })[0] as HTMLElement);

            await waitFor(() => expect(writeCachedLibraryList).toHaveBeenCalledTimes(1));
            const [userId, snapshot] = writeCachedLibraryList.mock.calls[0] as [string, { favoriteIds: Set<string> }];
            expect(userId).toBe('teacher-1');
            expect([...snapshot.favoriteIds]).toEqual(['d1']);
        });

        it('does not persist a favorite the server refused', async () => {
            const user = userEvent.setup();
            setDocumentFavorite.mockRejectedValue(new Error('offline'));
            renderLibrary();
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');

            await user.click(screen.getAllByRole('button', { name: 'Add to favorites' })[0] as HTMLElement);

            await waitFor(() => expect(toast.error).toHaveBeenCalledWith('offline'));
            // Rolled back, and nothing written.
            expect(screen.getAllByRole('button', { name: 'Add to favorites' })).toHaveLength(2);
            expect(writeCachedLibraryList).not.toHaveBeenCalled();
        });

        it('persists the list without a deleted score', async () => {
            const user = userEvent.setup();
            deleteDocument.mockResolvedValue(undefined);
            renderLibrary();
            await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
            await openScoreMenu(user, 1);
            await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
            await user.click(await screen.findByRole('button', { name: 'Delete' }));

            await waitFor(() => expect(writeCachedLibraryList).toHaveBeenCalledTimes(1));
            const [, snapshot] = writeCachedLibraryList.mock.calls[0] as [string, { documents: DocumentRow[] }];
            expect(snapshot.documents.map((d) => d.id)).toEqual(['d1']);
        });

        it('does not paint another account’s opened PDF when this user’s snapshot is empty', async () => {
            fetchLibraryBootstrap.mockRejectedValue(new Error('offline'));
            listDocuments.mockRejectedValue(new Error('offline'));
            renderLibrary();
            expect(await screen.findByText('Couldn’t load your scores')).toBeInTheDocument();
            expect(screen.queryByText('Someone else’s score')).not.toBeInTheDocument();
            expect(writeCachedLibraryList).not.toHaveBeenCalled();
        });

        it('leaves the score count out of the head when a never-loaded library cannot be reached', async () => {
            fetchLibraryBootstrap.mockRejectedValue(new Error('offline'));
            listDocuments.mockRejectedValue(new Error('offline'));
            renderLibrary();

            expect(await screen.findByText('Couldn’t load your scores')).toBeInTheDocument();
            expect(screen.getByText('Ada Teacher')).toBeInTheDocument();
            expect(screen.queryByText(/\d+ scores?$/)).not.toBeInTheDocument();
        });

        it('says it is offline, not empty, when a never-loaded library cannot be reached', async () => {
            vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
            listDocuments.mockRejectedValue(new TypeError('Failed to fetch'));
            renderLibrary();

            expect(await screen.findByText('You’re offline')).toBeInTheDocument();
            expect(screen.getByText('Your library will appear when you reconnect.')).toBeInTheDocument();
            expect(screen.queryByText('No scores yet')).not.toBeInTheDocument();
            expect(screen.queryByText(/TypeError|Failed to fetch/)).not.toBeInTheDocument();
        });

        it('loads the library by itself once the browser reconnects', async () => {
            const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
            listDocuments.mockRejectedValue(new TypeError('Failed to fetch'));
            renderLibrary();
            await screen.findByText('You’re offline');

            mockBootstrap({ documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')] });
            onLine.mockReturnValue(true);
            await act(async () => {
                window.dispatchEvent(new Event('online'));
            });

            expect(
                await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
            ).toBeInTheDocument();
            expect(screen.queryByText('You’re offline')).not.toBeInTheDocument();
        });

        it('does not claim to be offline when the browser is online but the server cannot be reached', async () => {
            const user = userEvent.setup();
            // DNS, an ad-blocker, an outage without CORS headers: no 'online' event will come.
            fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
            listDocuments.mockRejectedValue(new TypeError('Failed to fetch'));
            renderLibrary();

            expect(await screen.findByText('Couldn’t reach Cleffy')).toBeInTheDocument();
            expect(screen.queryByText('You’re offline')).not.toBeInTheDocument();
            expect(screen.queryByText(/TypeError|Failed to fetch/)).not.toBeInTheDocument();

            mockBootstrap({ documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')] });
            await user.click(screen.getByRole('button', { name: 'Try again' }));
            expect(
                await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
            ).toBeInTheDocument();
        });

        it('labels a cached library by why the server could not be reached', async () => {
            readCachedLibraryList.mockResolvedValue({
                documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')],
                hasMore: false,
                favoriteIds: new Set<string>(),
                tags: [],
                documentTags: new Map<string, string[]>(),
            });
            // Online, but the server never answered (DNS, a blocker, an outage).
            fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
            listDocuments.mockRejectedValue(new TypeError('Failed to fetch'));
            const { unmount } = renderLibrary();

            expect(
                await screen.findByText('Couldn’t reach Cleffy — showing scores cached on this device.'),
            ).toBeInTheDocument();
            expect(screen.queryByText(/Offline/)).not.toBeInTheDocument();
            expect(
                screen.getByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
            ).toBeInTheDocument();
            unmount();

            // Truly offline it still says so.
            const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            try {
                renderLibrary();
                expect(await screen.findByText('Offline — showing scores cached on this device.')).toBeInTheDocument();
            } finally {
                onLine.mockRestore();
            }
        });

        describe('opened while the browser is already offline (QA C6)', () => {
            const cachedList = {
                documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')],
                hasMore: false,
                favoriteIds: new Set<string>(),
                tags: [],
                documentTags: new Map<string, string[]>(),
            };
            let onLine: ReturnType<typeof vi.spyOn>;

            beforeEach(() => {
                onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
                // The bootstrap RPC is a POST and fails at once; the fallback
                // GETs are retried by postgrest-js for seconds before they give up.
                fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
                listDocuments.mockReturnValue(new Promise(() => undefined));
            });

            afterEach(() => {
                onLine.mockRestore();
            });

            it('says the cached library is offline at once, not when the requests give up', async () => {
                readCachedLibraryList.mockResolvedValue(cachedList);
                renderLibrary();

                expect(await screen.findByText('Offline — showing scores cached on this device.')).toBeInTheDocument();
                expect(
                    screen.getByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
                ).toBeInTheDocument();
            });

            it('says it is offline at once when nothing is cached either', async () => {
                renderLibrary();

                expect(await screen.findByText('You’re offline')).toBeInTheDocument();
                expect(screen.queryByText('Loading scores…')).not.toBeInTheDocument();
            });

            it('drops the notice when the library loads after all', async () => {
                readCachedLibraryList.mockResolvedValue(cachedList);
                let answer!: (value: unknown) => void;
                listDocuments.mockReturnValue(new Promise((resolve) => (answer = resolve)));
                renderLibrary();
                await screen.findByText('Offline — showing scores cached on this device.');

                await act(async () => {
                    answer({ documents: [doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)')], hasMore: false });
                });

                expect(
                    await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' }),
                ).toBeInTheDocument();
                expect(screen.queryByText(/showing scores cached/)).not.toBeInTheDocument();
                expect(screen.queryByText('You’re offline')).not.toBeInTheDocument();
            });

            it('loads the library afresh once the browser reconnects, keeping the cached list up meanwhile', async () => {
                readCachedLibraryList.mockResolvedValue(cachedList);
                renderLibrary();
                await screen.findByText('Offline — showing scores cached on this device.');

                mockBootstrap({ documents: [doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)')] });
                onLine.mockReturnValue(true);
                await act(async () => {
                    window.dispatchEvent(new Event('online'));
                });

                expect(
                    await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' }),
                ).toBeInTheDocument();
                expect(screen.queryByText(/showing scores cached/)).not.toBeInTheDocument();
            });

            /**
             * The browser reconnects after `shown` is painted but before the
             * page listens for 'online' (React runs that effect after the
             * paint, later still on a busy main thread): the event is gone by
             * the time anything listens for it.
             */
            const reconnectBeforeListening = (shown: string) => {
                const add = window.addEventListener.bind(window);
                return vi
                    .spyOn(window, 'addEventListener')
                    .mockImplementation((type: string, ...rest: [EventListenerOrEventListenerObject, unknown?]) => {
                        if (type === 'online' && screen.queryByText(shown)) {
                            onLine.mockReturnValue(true);
                        }
                        add(type, ...(rest as [EventListenerOrEventListenerObject]));
                    });
            };

            it('loads afresh when the browser reconnected before the cached list started listening', async () => {
                readCachedLibraryList.mockResolvedValue(cachedList);
                mockBootstrap({ documents: [doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)')] });
                // The first request left offline, and never answers.
                fetchLibraryBootstrap.mockReturnValueOnce(new Promise(() => undefined));
                const listen = reconnectBeforeListening('Offline — showing scores cached on this device.');
                try {
                    renderLibrary();

                    expect(
                        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' }),
                    ).toBeInTheDocument();
                    expect(screen.queryByText(/showing scores cached/)).not.toBeInTheDocument();
                } finally {
                    listen.mockRestore();
                }
            });

            it('loads afresh when the browser reconnected before the offline state started listening', async () => {
                mockBootstrap({ documents: [doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)')] });
                fetchLibraryBootstrap.mockReturnValueOnce(new Promise(() => undefined));
                const listen = reconnectBeforeListening('You’re offline');
                try {
                    renderLibrary();

                    expect(
                        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' }),
                    ).toBeInTheDocument();
                    expect(screen.queryByText('You’re offline')).not.toBeInTheDocument();
                } finally {
                    listen.mockRestore();
                }
            });
        });

        it('keeps retrying by itself while the server cannot be reached', async () => {
            const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
            fetchLibraryBootstrap.mockRejectedValue(new TypeError('Failed to fetch'));
            listDocuments.mockRejectedValue(new TypeError('Failed to fetch'));
            renderLibrary();
            await screen.findByText('Couldn’t reach Cleffy');

            // The retry is armed by an effect that can run just after the
            // notice paints.
            const retry = await waitFor(() => {
                const call = setTimeoutSpy.mock.calls.find(([, ms]) => ms === 5000);
                expect(call).toBeDefined();
                return call;
            });
            mockBootstrap({ documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')] });
            await act(async () => {
                (retry![0] as () => void)();
            });
            expect(
                await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
            ).toBeInTheDocument();
        });

        it('offers to try again when the server fails, without its raw error', async () => {
            const user = userEvent.setup();
            fetchLibraryBootstrap.mockRejectedValue(new Error('Could not load scores: 500 internal'));
            listDocuments.mockRejectedValue(new Error('Could not load documents: 500 internal'));
            renderLibrary();
            await screen.findByText('Couldn’t load your scores');
            expect(screen.queryByText(/500 internal/)).not.toBeInTheDocument();

            mockBootstrap({ documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)')] });
            await user.click(screen.getByRole('button', { name: 'Try again' }));
            expect(
                await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' }),
            ).toBeInTheDocument();
        });
    });

    describe('scores shared with you', () => {
        const shared = { ...doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'), owner_id: 'someone-else' };

        beforeEach(() => {
            mockBootstrap({
                documents: [doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'), shared],
                favoriteIds: new Set(['d2']),
                documentTags: new Map([['d2', ['t1']]]),
                tags: [tag('t1', 'Recital')],
            });
        });

        it('offers only “Remove from my library” in a shared score’s menu', async () => {
            const user = userEvent.setup();
            renderLibrary();
            await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

            await openScoreMenu(user, 1);
            expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([
                'Remove from my library',
            ]);
        });

        it('leaves after confirmation, then drops the score and persists the list without it', async () => {
            const user = userEvent.setup();
            leaveSharedDocument.mockResolvedValue(undefined);
            renderLibrary();
            await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

            await openScoreMenu(user, 1);
            await user.click(await screen.findByRole('menuitem', { name: 'Remove from my library' }));
            const dialog = await screen.findByRole('alertdialog', { name: 'Remove from your library?' });
            expect(dialog).toHaveTextContent('was shared with you');
            expect(leaveSharedDocument).not.toHaveBeenCalled();
            await user.click(within(dialog).getByRole('button', { name: 'Remove' }));

            await waitFor(() => expect(leaveSharedDocument).toHaveBeenCalledWith('d2'));
            await waitFor(() =>
                expect(screen.queryByText('An Chloe (Mozart, Wolfgang Amadeus)')).not.toBeInTheDocument(),
            );
            await waitFor(() => expect(writeCachedLibraryList).toHaveBeenCalledTimes(1));
            const [, snapshot] = writeCachedLibraryList.mock.calls[0] as [
                string,
                { documents: DocumentRow[]; favoriteIds: Set<string>; documentTags: Map<string, string[]> },
            ];
            expect(snapshot.documents.map((d) => d.id)).toEqual(['d1']);
            expect([...snapshot.favoriteIds]).toEqual([]);
            expect(snapshot.documentTags.has('d2')).toBe(false);
        });

        it('keeps the score and shows why when leaving fails', async () => {
            const user = userEvent.setup();
            leaveSharedDocument.mockRejectedValue(new Error('Could not leave this score: offline'));
            renderLibrary();
            await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

            await openScoreMenu(user, 1);
            await user.click(await screen.findByRole('menuitem', { name: 'Remove from my library' }));
            await user.click(await screen.findByRole('button', { name: 'Remove' }));

            await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not leave this score: offline'));
            expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toBeInTheDocument();
            expect(writeCachedLibraryList).not.toHaveBeenCalled();
        });

        it('offers the same action from a shelf card', async () => {
            const user = userEvent.setup();
            window.localStorage.setItem('cleffy:library-view', 'grid');
            leaveSharedDocument.mockResolvedValue(undefined);
            renderLibrary();
            await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

            await openScoreMenu(user, 1);
            await user.click(await screen.findByRole('menuitem', { name: 'Remove from my library' }));
            await user.click(await screen.findByRole('button', { name: 'Remove' }));

            await waitFor(() => expect(leaveSharedDocument).toHaveBeenCalledWith('d2'));
        });
    });

    it('opens the share dialog for a row', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await openScoreMenu(user, 0);
        await user.click(await screen.findByRole('menuitem', { name: 'Share…' }));
        expect(await screen.findByRole('dialog', { name: 'Share this score' })).toBeInTheDocument();
        await waitFor(() => expect(listDocumentMembers).toHaveBeenCalledWith('d1'));
    });

    it('opens manage tags from Add a tag… bootstrap', async () => {
        const user = userEvent.setup();
        createLibraryTag.mockResolvedValue(tag('t-concert', 'Concert'));
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(screen.getByRole('button', { name: 'Add a tag…' }));
        expect(await screen.findByRole('dialog', { name: 'Manage tags' })).toBeInTheDocument();
        await user.type(screen.getByLabelText('New tag name'), 'Concert');
        await user.click(screen.getByRole('button', { name: 'Create' }));
        await waitFor(() => expect(createLibraryTag).toHaveBeenCalledWith('teacher-1', 'Concert'));
        expect(setDocumentTag).not.toHaveBeenCalled();
    });

    it('creates a tag from the row tag button, assigns it, and filters the library', async () => {
        const user = userEvent.setup();
        const concert = tag('t-concert', 'Concert');
        createLibraryTag.mockResolvedValue(concert);
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        await user.click(screen.getAllByRole('button', { name: 'Add tags' })[0] as HTMLElement);
        expect(await screen.findByRole('dialog', { name: 'Tags' })).toBeInTheDocument();

        await user.type(screen.getByLabelText('New tag name'), 'Concert');
        await user.click(screen.getByRole('button', { name: 'Create' }));

        await waitFor(() => expect(createLibraryTag).toHaveBeenCalledWith('teacher-1', 'Concert'));
        await waitFor(() => expect(setDocumentTag).toHaveBeenCalledWith('d1', 't-concert', true));

        await user.click(screen.getByRole('button', { name: 'Done' }));

        // Filter-bar chip has aria-pressed; inline row label does not.
        const filterChip = await screen.findByRole('button', { name: 'Concert', pressed: false });
        await user.click(filterChip);

        expect(screen.getByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(screen.queryByText('An Chloe (Mozart, Wolfgang Amadeus)')).not.toBeInTheDocument();
    });

    it('assigns an existing tag from the row dialog and filters via the inline label', async () => {
        const user = userEvent.setup();
        const tags = [tag('t-lesson', 'Lesson')];
        listLibraryTags.mockResolvedValue(tags);
        listDocumentTagMap.mockResolvedValue(new Map());
        mockBootstrap({ tags, documentTags: new Map() });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(await screen.findByRole('button', { name: 'Lesson', pressed: false })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Manage' })).toBeInTheDocument();

        await user.click(screen.getAllByRole('button', { name: 'Add tags' })[1] as HTMLElement);
        await user.click(await screen.findByRole('checkbox', { name: 'Lesson' }));
        await waitFor(() => expect(setDocumentTag).toHaveBeenCalledWith('d2', 't-lesson', true));
        await user.click(screen.getByRole('button', { name: 'Done' }));

        // Inline label on the Mozart row (list item containing the title).
        const mozartRow = screen.getByText('An Chloe (Mozart, Wolfgang Amadeus)').closest('li');
        expect(mozartRow).not.toBeNull();
        await user.click(within(mozartRow as HTMLElement).getByRole('button', { name: 'Lesson' }));

        expect(screen.getByText('An Chloe (Mozart, Wolfgang Amadeus)')).toBeInTheDocument();
        expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument();
    });

    it('groups by tag when toggled', async () => {
        const user = userEvent.setup();
        const tags = [tag('t-concert', 'Concert')];
        const documentTags = new Map([['d1', ['t-concert']]]);
        listLibraryTags.mockResolvedValue(tags);
        listDocumentTagMap.mockResolvedValue(documentTags);
        mockBootstrap({ tags, documentTags });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(await screen.findByRole('button', { name: 'Group by tag' }));
        expect(screen.getByRole('heading', { name: 'Concert' })).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: 'Untagged' })).toBeInTheDocument();
    });
});

describe('pagination and server search', () => {
    const firstPage = [
        doc('d1', 'Prelude and Fugue (Bach, Johann Sebastian)'),
        doc('d2', 'An Chloe (Mozart, Wolfgang Amadeus)'),
    ];
    const olderScore = { ...doc('d3', 'Gymnopédie (Satie, Erik)'), updated_at: '2025-01-01T00:00:00.123456+00:00' };

    it('says the list is partial and appends the next keyset page on Load more', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage.mockResolvedValueOnce({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        expect(screen.getByText('Showing 2 most recent')).toBeInTheDocument();
        expect(screen.queryByText(/showing latest 100/)).not.toBeInTheDocument();
        expect(screen.getByText('Ada Teacher')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        // The cursor is the last row on screen, in the bootstrap's own order.
        expect(fetchLibraryPage).toHaveBeenCalledWith({ sort: 'recent', after: firstPage[1], viewerId: 'teacher-1' });
        expect(screen.getByText('3 scores')).toBeInTheDocument();
        expect(screen.getByText('Ada Teacher · 3 scores')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Load more scores' })).not.toBeInTheDocument();
    });

    it('never shows a score twice when it comes back on a later page', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage.mockResolvedValueOnce({ documents: [firstPage[1], olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        await screen.findByText('Gymnopédie (Satie, Erik)');
        expect(screen.getAllByText('An Chloe (Mozart, Wolfgang Amadeus)')).toHaveLength(1);
    });

    it('shows a failed page load and retries from the same place', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage
            .mockRejectedValueOnce(new Error('Could not load scores: offline'))
            .mockResolvedValueOnce({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        expect(
            await screen.findByText(/Couldn’t load more scores\. Could not load scores: offline/),
        ).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(fetchLibraryPage).toHaveBeenLastCalledWith({
            sort: 'recent',
            after: firstPage[1],
            viewerId: 'teacher-1',
        });
    });

    it('searches the server when not every score is loaded', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage.mockResolvedValue({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.type(screen.getByLabelText('Search scores'), 'gymno');
        // Found on the server although it was never in the loaded rows.
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(fetchLibraryPage).toHaveBeenLastCalledWith({
            sort: 'recent',
            query: 'gymno',
            tagId: null,
            favoritesOnly: false,
            viewerId: 'teacher-1',
        });
        // Debounced: one request for the settled query, not one per keystroke.
        expect(fetchLibraryPage).toHaveBeenCalledTimes(1);
        expect(screen.getByText('1 found')).toBeInTheDocument();
        expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument();
    });

    it('keeps searching in memory when the whole library is already loaded', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.type(screen.getByLabelText('Search scores'), 'chloe');
        expect(screen.getByText('1 of 2')).toBeInTheDocument();
        await new Promise((resolve) => setTimeout(resolve, 350));
        expect(fetchLibraryPage).not.toHaveBeenCalled();
    });

    it('filters by tag on the server beyond the first page', async () => {
        const user = userEvent.setup();
        const tags = [tag('t-recital', 'Recital')];
        mockBootstrap({ documents: firstPage, hasMore: true, tags, documentTags: new Map([['d3', ['t-recital']]]) });
        fetchLibraryPage.mockResolvedValue({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'Recital' }));
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(fetchLibraryPage).toHaveBeenCalledWith({
            sort: 'recent',
            query: '',
            tagId: 't-recital',
            favoritesOnly: false,
            viewerId: 'teacher-1',
        });
    });

    it('asks the server for A–Z and keeps its order when the library is partial', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        const zFirst = [doc('d7', 'zebra'), doc('d8', 'Apple')];
        fetchLibraryPage.mockResolvedValue({ documents: zFirst, hasMore: true });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'A–Z' }));
        await screen.findByText('zebra');
        expect(fetchLibraryPage).toHaveBeenCalledWith(expect.objectContaining({ sort: 'title' }));
        const links = screen.getAllByRole('link').map((a) => a.textContent);
        expect(links.indexOf('zebra')).toBeLessThan(links.indexOf('Apple'));
        expect(screen.getByText('2+ scores, A–Z')).toBeInTheDocument();

        fetchLibraryPage.mockResolvedValueOnce({ documents: [doc('d9', 'Zz last')], hasMore: false });
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        await screen.findByText('Zz last');
        expect(fetchLibraryPage).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'title', after: zFirst[1] }));
    });

    it('falls back to the loaded matches, says so, and can retry when the server search fails', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage
            .mockRejectedValueOnce(new Error('Could not load scores: offline'))
            .mockResolvedValueOnce({ documents: [firstPage[1], olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.type(screen.getByLabelText('Search scores'), 'a');
        expect(await screen.findByText(/Couldn’t search all of your scores/)).toBeInTheDocument();
        // Loaded rows that match are still shown.
        expect(screen.getByText('An Chloe (Mozart, Wolfgang Amadeus)')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(screen.queryByText(/Couldn’t search all of your scores/)).not.toBeInTheDocument();
    });

    it('ignores a server search that settles after the query was cleared', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        let failFirst!: (reason: Error) => void;
        fetchLibraryPage
            .mockReturnValueOnce(new Promise((_, reject) => (failFirst = reject)))
            .mockReturnValueOnce(new Promise(() => undefined));
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        const search = screen.getByLabelText('Search scores');
        await user.type(search, 'gymno');
        await waitFor(() => expect(fetchLibraryPage).toHaveBeenCalledTimes(1));
        expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Clear search' }));
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        await act(async () => failFirst(new Error('Could not load scores: offline')));

        await user.type(search, 'gymno');
        await waitFor(() => expect(fetchLibraryPage).toHaveBeenCalledTimes(2));
        expect(screen.queryByText(/Couldn’t search all of your scores/)).not.toBeInTheDocument();
    });

    it('drops a deleted score from server results too', async () => {
        const user = userEvent.setup();
        deleteDocument.mockResolvedValue(undefined);
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage.mockResolvedValue({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.type(screen.getByLabelText('Search scores'), 'gymno');
        await screen.findByText('Gymnopédie (Satie, Erik)');
        await openScoreMenu(user);
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(screen.queryByText('Gymnopédie (Satie, Erik)')).not.toBeInTheDocument());
    });

    it('snapshots only the first page so the next visit paints what the network will', async () => {
        const user = userEvent.setup();
        const many = Array.from({ length: 100 }, (_, i) => doc(`p${i}`, `Score ${i}`));
        mockBootstrap({ documents: many, hasMore: true });
        fetchLibraryPage.mockResolvedValueOnce({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Score 0');
        // A hundred rows render a slice per task (ROWS_PER_TASK), each slow
        // in jsdom (seconds, on a loaded CI runner); the button follows the
        // last of them.
        await screen.findByText('Score 99', undefined, { timeout: 15_000 });
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        await screen.findByText('Gymnopédie (Satie, Erik)');
        await user.click(screen.getAllByRole('button', { name: 'Add to favorites' })[0] as HTMLElement);
        await waitFor(() => expect(writeCachedLibraryList).toHaveBeenCalled());
        const snapshot = writeCachedLibraryList.mock.calls.at(-1)?.[1] as {
            documents: DocumentRow[];
            hasMore: boolean;
        };
        expect(snapshot.documents).toHaveLength(100);
        expect(snapshot.hasMore).toBe(true);
    }, 30_000);

    it('continues A–Z from the row the server sent, even after that row was renamed', async () => {
        const user = userEvent.setup();
        renameDocument.mockResolvedValue(undefined);
        mockBootstrap({ documents: firstPage, hasMore: true });
        const page = [doc('d7', 'Mazurka'), doc('d8', 'Nocturne')];
        fetchLibraryPage.mockResolvedValueOnce({ documents: page, hasMore: true });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'A–Z' }));
        await screen.findByText('Nocturne');

        // Rename the last loaded row to something that sorts first.
        await openScoreMenu(user, 1);
        await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
        const field = await screen.findByLabelText('Title');
        await user.clear(field);
        await user.type(field, 'Aaa');
        await user.click(screen.getByRole('button', { name: 'Save changes' }));
        await screen.findByText('Aaa');

        fetchLibraryPage.mockResolvedValueOnce({ documents: [doc('d9', 'Polonaise')], hasMore: false });
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        await screen.findByText('Polonaise');
        const lastCall = fetchLibraryPage.mock.calls.at(-1)?.[0] as { after: DocumentRow };
        expect(lastCall.after).toMatchObject({ id: 'd8', title: 'Nocturne' });
    });

    it('drops an old failure banner once the same search succeeds', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage
            .mockRejectedValueOnce(new Error('Could not load scores: offline'))
            .mockResolvedValueOnce({ documents: [olderScore], hasMore: false });
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        const box = screen.getByLabelText('Search scores');
        await user.type(box, 'gymno');
        expect(await screen.findByText(/Couldn’t search all of your scores/)).toBeInTheDocument();
        await user.clear(box);
        await user.type(box, 'gymno');
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(screen.queryByText(/Couldn’t search all of your scores/)).not.toBeInTheDocument();
        expect(screen.getByText('1 found')).toBeInTheDocument();
    });

    it('keeps a delete made while the next page was loading', async () => {
        const user = userEvent.setup();
        deleteDocument.mockResolvedValue({ storageCleanup: Promise.resolve(true) });
        mockBootstrap({ documents: firstPage, hasMore: true });
        let release: (value: unknown) => void = () => undefined;
        fetchLibraryPage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve;
                }),
        );
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'Load more scores' }));
        await openScoreMenu(user, 0);
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        await user.click(await screen.findByRole('button', { name: 'Delete' }));
        await waitFor(() =>
            expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument(),
        );
        await act(async () => {
            release({ documents: [olderScore], hasMore: false });
        });
        expect(await screen.findByText('Gymnopédie (Satie, Erik)')).toBeInTheDocument();
        expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument();
        expect(fetchLibraryPage).toHaveBeenCalledWith({ sort: 'recent', after: firstPage[1], viewerId: 'teacher-1' });
    });

    it('scrolls into the next page once the last slice of a long first page is on screen', async () => {
        // The sentinel only mounts with the last slice of rows (ROWS_PER_TASK);
        // the observer must attach to it then, not just when "more" first showed.
        const observed: Element[] = [];
        class FakeObserver {
            constructor(private callback: (entries: Array<{ isIntersecting: boolean; target: Element }>) => void) {}
            observe(target: Element) {
                observed.push(target);
                queueMicrotask(() => this.callback([{ isIntersecting: true, target }]));
            }
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal('IntersectionObserver', FakeObserver);
        try {
            const many = Array.from({ length: 60 }, (_, i) => doc(`s${i}`, `Study ${i}`));
            mockBootstrap({ documents: many, hasMore: true });
            fetchLibraryPage.mockResolvedValue({ documents: [olderScore], hasMore: false });
            renderLibrary();
            await screen.findByText('Study 0');
            await screen.findByText('Gymnopédie (Satie, Erik)', undefined, { timeout: 15_000 });
            expect(fetchLibraryPage).toHaveBeenCalledWith({ sort: 'recent', after: many[59], viewerId: 'teacher-1' });
        } finally {
            vi.unstubAllGlobals();
            vi.stubGlobal('localStorage', memoryStorage());
            window.localStorage.setItem('cleffy:library-view', 'list');
        }
    }, 30_000);

    it('stops scrolling into pages that add nothing new and leaves the button to the teacher', async () => {
        const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
        class FakeObserver {
            constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
                observers.push(callback);
            }
            observe() {
                // A sentinel already in view reports at once, as browsers do.
                queueMicrotask(() => observers.at(-1)?.([{ isIntersecting: true }]));
            }
            unobserve() {}
            disconnect() {}
        }
        vi.stubGlobal('IntersectionObserver', FakeObserver);
        try {
            mockBootstrap({ documents: firstPage, hasMore: true });
            // Only rows already on screen, while still claiming more.
            fetchLibraryPage.mockResolvedValue({ documents: [firstPage[1]], hasMore: true });
            renderLibrary();
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
            await waitFor(() => expect(fetchLibraryPage).toHaveBeenCalledTimes(1));
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(fetchLibraryPage).toHaveBeenCalledTimes(1);
            expect(screen.getByRole('button', { name: 'Load more scores' })).toBeEnabled();
        } finally {
            vi.unstubAllGlobals();
            vi.stubGlobal('localStorage', memoryStorage());
            window.localStorage.setItem('cleffy:library-view', 'list');
        }
    });

    it('searches and sorts the loaded rows offline instead of asking the server', async () => {
        const user = userEvent.setup();
        const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        try {
            mockBootstrap({ documents: firstPage, hasMore: true });
            renderLibrary();
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
            await user.click(screen.getByRole('button', { name: 'A–Z' }));
            expect(screen.getByText('2 loaded, A–Z')).toBeInTheDocument();
            expect(
                screen.getByText(/You’re offline, so only the 2 scores loaded here are sorted A–Z/),
            ).toBeInTheDocument();
            expect(screen.queryByText(/Couldn’t/)).not.toBeInTheDocument();
            const links = screen.getAllByRole('link').map((a) => a.textContent);
            expect(links.indexOf('An Chloe (Mozart, Wolfgang Amadeus)')).toBeLessThan(
                links.indexOf('Prelude and Fugue (Bach, Johann Sebastian)'),
            );
            await user.type(screen.getByLabelText('Search scores'), 'chloe');
            await new Promise((resolve) => setTimeout(resolve, 350));
            expect(screen.getByText('1 of 2 loaded')).toBeInTheDocument();
            expect(fetchLibraryPage).not.toHaveBeenCalled();
        } finally {
            onLine.mockRestore();
        }
    });

    it('says why the A–Z list is partial when the server could not sort it', async () => {
        const user = userEvent.setup();
        mockBootstrap({ documents: firstPage, hasMore: true });
        fetchLibraryPage.mockRejectedValueOnce(new Error('Could not load scores: timeout'));
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'A–Z' }));
        expect(await screen.findByText(/Couldn’t sort all of your scores A–Z/)).toBeInTheDocument();
        expect(screen.queryByText(/Couldn’t search/)).not.toBeInTheDocument();
        expect(screen.getByText('2 loaded, A–Z')).toBeInTheDocument();
    });

    it('starts the leftover-file sweep once the library is on screen', async () => {
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await waitFor(() => expect(sweepPendingStorageCleanup).toHaveBeenCalledWith('teacher-1'));
    });
});

describe('grid view', () => {
    // Nothing stored: these exercise the shipped default rather than a seed.
    beforeEach(() => {
        window.localStorage.removeItem('cleffy:library-view');
    });

    it('defaults to the shelf when nothing is stored', async () => {
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(screen.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'false');
        // Cards carry no inline tag button — that is the list row's job.
        expect(screen.queryAllByRole('button', { name: 'Add tags' })).toHaveLength(0);
    });

    it('gives every card a link named by the score, with the star and menu still reachable', async () => {
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        expect(screen.getByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' })).toHaveAttribute(
            'href',
            '/doc/d1',
        );
        expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toHaveAttribute(
            'href',
            '/doc/d2',
        );
        // Faded out until hover, but never removed: keyboard users tab to them.
        expect(screen.getAllByRole('button', { name: 'Add to favorites' })).toHaveLength(2);
        expect(screen.getAllByRole('button', { name: 'Score actions' })).toHaveLength(2);
    });

    it('gives each card’s star a 44px touch target only on a coarse pointer', async () => {
        useViewport({ width: 390, coarse: true });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        const stars = screen.getAllByRole('button', { name: 'Add to favorites' });
        expect(stars).toHaveLength(2);
        for (const star of stars) {
            expect(effectiveBox(star)).toMatchObject({ paddingTop: 4, paddingBottom: 4, hit44: true });
        }

        cleanup();
        useViewport({ width: 1024, coarse: false });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        for (const star of screen.getAllByRole('button', { name: 'Add to favorites' })) {
            expect(effectiveBox(star).hit44).toBe(false);
        }
    });

    it('does not set a native title tooltip on the grid card', async () => {
        renderLibrary();
        const link = await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(link.closest('.library-card')).not.toHaveAttribute('title');
    });

    it('drops the composer suffix from cards under a composer heading', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(screen.getByRole('button', { name: 'Group by composer' }));

        expect(screen.getByRole('heading', { name: 'Mozart, Wolfgang Amadeus' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'An Chloe' })).toBeInTheDocument();
    });

    it('offers the add-a-score tile only on an unfiltered, ungrouped shelf', async () => {
        const user = userEvent.setup();
        const tags = [tag('t-lesson', 'Lesson')];
        const documentTags = new Map([['d1', ['t-lesson']]]);
        listLibraryTags.mockResolvedValue(tags);
        listDocumentTagMap.mockResolvedValue(documentTags);
        mockBootstrap({ tags, documentTags });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        expect(screen.getByText('Add a score')).toBeInTheDocument();

        // A tag filter turns the shelf into a result set — no tile.
        await user.click(await screen.findByRole('button', { name: 'Lesson', pressed: false }));
        expect(screen.queryByText('Add a score')).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Lesson', pressed: true }));
        expect(screen.getByText('Add a score')).toBeInTheDocument();

        await user.type(screen.getByLabelText('Search scores'), 'chloe');
        expect(screen.queryByText('Add a score')).not.toBeInTheDocument();
    });

    it('lists each composer group as ruled rows, not cards, from the shelf', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(screen.getByRole('button', { name: 'Group by composer' }));

        const mozart = screen.getByRole('heading', { name: 'Mozart, Wolfgang Amadeus' }).closest('section')!;
        expect(within(mozart).getAllByRole('listitem')).toHaveLength(1);
        expect(mozart.querySelector('.library-card')).toBeNull();
        expect(screen.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
    });

    it('renders one filter chip per tag, however many tags there are', async () => {
        const tags = Array.from({ length: 9 }, (_, i) => tag(`t-${i}`, `Tag ${i + 1}`));
        listLibraryTags.mockResolvedValue(tags);
        mockBootstrap({ tags, documentTags: new Map() });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        for (const t of tags) {
            expect(await screen.findByRole('button', { name: t.name, pressed: false })).toBeInTheDocument();
        }
        expect(screen.queryByRole('combobox', { name: 'Filter by tag' })).not.toBeInTheDocument();
    });

    it('truncates a long tag inside its own chip, keeps its full name, and still filters by it', async () => {
        const user = userEvent.setup();
        const longName =
            'Advanced intermediate piano repertoire for the winter studio recital and regional music festival audition preparation and sight-reading practice';
        const tags = [...Array.from({ length: 8 }, (_, i) => tag(`t-${i}`, `Tag ${i + 1}`)), tag('t-long', longName)];
        listLibraryTags.mockResolvedValue(tags);
        mockBootstrap({ tags, documentTags: new Map([['d1', ['t-long']]]) });
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        const chip = await screen.findByRole('button', { name: longName, pressed: false });
        const row = screen.getByRole('button', { name: 'Favorites' }).parentElement as HTMLElement;
        expect(row).toContainElement(chip);
        expect(row).toHaveClass('min-w-0');
        expect(chip).toHaveAttribute('title', longName);
        expect(chip).toHaveClass('max-w-full');
        expect(screen.getByText(longName, { selector: 'button > span' })).toHaveClass('truncate');

        await user.click(chip);
        expect(screen.getByRole('button', { name: longName, pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' })).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).not.toBeInTheDocument();

        await user.click(chip);
        expect(screen.getByRole('button', { name: longName, pressed: false })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' })).toBeInTheDocument();
    });

    it('hides the tile under a grouping, where it would have to pick a group', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });
        await user.click(screen.getByRole('button', { name: 'Group by composer' }));
        expect(screen.queryByText('Add a score')).not.toBeInTheDocument();
    });

    it('swaps to rows and remembers the choice when List view is picked', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        await user.click(screen.getByRole('button', { name: 'List view' }));

        expect(window.localStorage.getItem('cleffy:library-view')).toBe('list');
        expect(screen.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getAllByRole('button', { name: 'Add tags' })).toHaveLength(2);
        expect(screen.getByText('An Chloe (Mozart, Wolfgang Amadeus)').closest('li')).not.toBeNull();
        expect(screen.queryByText('Add a score')).not.toBeInTheDocument();
    });
});

describe('plans without a roster', () => {
    beforeEach(() => {
        window.localStorage.setItem('cleffy:library-view', 'list');
        outletContext.canManageStudents = false;
    });
    afterEach(() => {
        outletContext.canManageStudents = true;
    });

    it('drops the assign action from the score menu', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByRole('link', { name: 'An Chloe (Mozart, Wolfgang Amadeus)' });

        await openScoreMenu(user, 0);

        // The rest of the menu is untouched — only the roster action goes.
        expect(await screen.findByRole('menuitem', { name: 'Rename' })).toBeInTheDocument();
        expect(await screen.findByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
        expect(screen.queryByRole('menuitem', { name: 'Assign to student…' })).not.toBeInTheDocument();
    });
});

describe('Home Screen banner', () => {
    it('shows on iOS Safari and opens the instruction dialog', async () => {
        const user = userEvent.setup();
        resolveInstallSurface.mockReturnValue('ios-safari');
        renderLibrary();

        expect(await screen.findByText(/Put your library on this Home Screen like an app/)).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Show me' }));
        expect(await screen.findByRole('dialog', { name: 'Add to Home Screen' })).toBeInTheDocument();
    });

    it('hides after Not now and stays hidden', async () => {
        const user = userEvent.setup();
        resolveInstallSurface.mockReturnValue('ios-safari');
        const { unmount } = renderLibrary();

        await user.click(await screen.findByRole('button', { name: 'Not now' }));
        expect(screen.queryByText(/Put your library on this Home Screen like an app/)).not.toBeInTheDocument();
        expect(window.localStorage.getItem('cleffy:home-screen-prompt-dismissed')).toBe('1');

        unmount();
        renderLibrary();
        expect(screen.queryByText(/Put your library on this Home Screen like an app/)).not.toBeInTheDocument();
    });

    it('does not show when the session is already standalone', async () => {
        resolveInstallSurface.mockReturnValue('standalone');
        renderLibrary();
        await screen.findByRole('heading', { level: 1, name: 'Library' });
        expect(screen.queryByText(/Put your library on this Home Screen like an app/)).not.toBeInTheDocument();
    });

    it('does not show off iOS', async () => {
        resolveInstallSurface.mockReturnValue('other');
        renderLibrary();
        await screen.findByRole('heading', { level: 1, name: 'Library' });
        expect(screen.queryByText(/Put your library on this Home Screen like an app/)).not.toBeInTheDocument();
    });
});

describe('trial ending banner', () => {
    const trialing = (endsInMs: number) => ({
        ...FREE_ENTITLEMENTS,
        tier: 'teacher' as const,
        status: 'trialing',
        source: 'subscription' as const,
        trial_end: new Date(Date.now() + endsInMs).toISOString(),
        trial_recorded: true,
    });

    afterEach(() => {
        outletContext.entitlements = undefined;
    });

    it('shows above the library two days before a Teacher trial ends', async () => {
        outletContext.entitlements = trialing(2 * 86_400_000 - 60_000);
        renderLibrary();

        expect(await screen.findByText(/^Your Teacher trial ends/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Account' })).toHaveAttribute('href', '/account');
    });

    it('does not show for a grant-deferred first charge cached from the RPC before trial_recorded', async () => {
        const { trial_recorded: _omitted, ...cached } = trialing(2 * 86_400_000);
        outletContext.entitlements = cached;
        renderLibrary();

        await screen.findByRole('heading', { level: 1, name: 'Library' });
        expect(screen.queryByText(/^Your Teacher trial ends/)).not.toBeInTheDocument();
    });

    it('does not show for an active subscription', async () => {
        outletContext.entitlements = { ...trialing(2 * 86_400_000), status: 'active' };
        renderLibrary();

        await screen.findByRole('heading', { level: 1, name: 'Library' });
        expect(screen.queryByText(/^Your Teacher trial ends/)).not.toBeInTheDocument();
    });
});

describe('LibraryPage student copies', () => {
    const student = (id: string, displayName: string): ManagedStudentRow => ({
        id,
        teacher_id: 'teacher-1',
        student_user_id: `${id}-user`,
        display_name: displayName,
        parent_email: null,
        auth_method: 'code',
        username: null,
        student_email: null,
        claimed_at: null,
        archived_at: null,
        created_at: '2026-08-01T00:00:00Z',
        updated_at: '2026-08-01T00:00:00Z',
        country: null,
        age_attested_at: null,
        age_attested_min_age: null,
    });

    const roster = [student('s-leo', 'Leo Martin'), student('s-chloe', 'Chloe Park')];
    const copyDocs = [
        { ...doc('c-leo-1', 'Gymnopédie No. 1 (Satie, Erik)'), copy_kind: 'student' as const },
        { ...doc('c-leo-2', 'Clair de lune (Debussy, Claude)'), copy_kind: 'student' as const },
        { ...doc('c-group', 'Canon in D (Pachelbel, Johann)'), copy_kind: 'group' as const },
        { ...doc('c-chloe', 'Arabesque (Debussy, Claude)'), copy_kind: 'student' as const },
    ];

    beforeEach(() => {
        listRoster.mockResolvedValue(roster);
        fetchCopyIndex.mockResolvedValue(
            buildCopyIndex(
                [
                    { document_id: 'c-leo-1', student_user_id: 's-leo-user' },
                    { document_id: 'c-leo-2', student_user_id: 's-leo-user' },
                    { document_id: 'c-group', student_user_id: 's-leo-user' },
                    { document_id: 'c-group', student_user_id: 's-chloe-user' },
                    { document_id: 'c-chloe', student_user_id: 's-chloe-user' },
                ],
                [
                    { id: 'c-leo-1', copy_of: 'd1', copy_kind: 'student' },
                    { id: 'c-leo-2', copy_of: 'd2', copy_kind: 'student' },
                    { id: 'c-group', copy_of: 'd1', copy_kind: 'group' },
                    { id: 'c-chloe', copy_of: 'd2', copy_kind: 'student' },
                ],
                roster,
            ),
        );
        fetchDocumentsByIds.mockImplementation(async (ids: string[]) => copyDocs.filter((row) => ids.includes(row.id)));
    });

    it('opens the shared chooser for a tile with multiple copies, showing each member once', async () => {
        const user = userEvent.setup();
        window.localStorage.setItem('cleffy:library-view', 'grid');
        renderLibrary();
        const trigger = await screen.findByRole('button', {
            name: '2 student copies of Prelude and Fugue (Bach, Johann Sebastian)',
        });
        expect(trigger).toHaveTextContent('2 copies');
        expect(within(trigger).getAllByText('LM')).toHaveLength(1);
        expect(within(trigger).getByText('CP')).toBeInTheDocument();

        await user.click(trigger);
        const menu = await screen.findByRole('menu', { name: 'Switch copy' });
        const rows = within(menu).getAllByRole('menuitem');
        expect(rows.map((row) => row.getAttribute('href'))).toEqual(['/doc/d1', '/doc/c-leo-1', '/doc/c-group']);
        expect(rows.every((row) => !row.hasAttribute('aria-current'))).toBe(true);
        await user.click(within(menu).getByRole('menuitem', { name: /Leo \+ Chloe/ }));
        expect(screen.getByTestId('location')).toHaveTextContent('/doc/c-group');
    });

    it('links straight to a single group copy and omits the row on unassigned or shared originals', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        mockBootstrap({
            documents: [doc('d1', 'Sonata'), doc('d2', 'Etude'), { ...doc('d3', 'Waltz'), owner_id: 'other' }],
        });
        fetchCopyIndex.mockResolvedValue(
            buildCopyIndex(
                [
                    { document_id: 'group', student_user_id: 's-leo-user' },
                    { document_id: 'group', student_user_id: 's-chloe-user' },
                    { document_id: 'other-copy', student_user_id: 's-leo-user' },
                ],
                [
                    { id: 'group', copy_of: 'd1', copy_kind: 'group' },
                    { id: 'other-copy', copy_of: 'd3', copy_kind: 'student' },
                ],
                roster,
            ),
        );
        renderLibrary();
        const copy = await screen.findByRole('link', { name: '1 student copy of Sonata' });
        expect(copy).toHaveAttribute('href', '/doc/group');
        expect(copy).toHaveTextContent('1 copy');
        expect(within(copy).getByText('LM')).toBeInTheDocument();
        expect(within(copy).getByText('CP')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /student cop.* of (Etude|Waltz)/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /student cop.* of (Etude|Waltz)/ })).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Sonata' })).toHaveAttribute('href', '/doc/d1');
    });

    it('shows how many more students share a group copy when its avatars fill the tile', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        const people = [...roster, student('s-ana', 'Ana Ruiz'), student('s-dev', 'Dev Patel')];
        fetchCopyIndex.mockResolvedValue(
            buildCopyIndex(
                people.map(({ student_user_id }) => ({ document_id: 'group', student_user_id })),
                [{ id: 'group', copy_of: 'd1', copy_kind: 'group' }],
                people,
            ),
        );
        renderLibrary();
        const row = await screen.findByRole('link', { name: /1 student copy of Prelude/ });
        expect(within(row).getByText('LM')).toBeInTheDocument();
        expect(within(row).getByText('CP')).toBeInTheDocument();
        expect(within(row).getByText('+2')).toBeInTheDocument();
        expect(within(row).queryByText('AR')).not.toBeInTheDocument();
    });

    it('updates the original tile when a student copy is deleted', async () => {
        const user = userEvent.setup();
        deleteDocument.mockImplementationOnce(async () => {
            fetchCopyIndex.mockResolvedValue(
                buildCopyIndex(
                    [{ document_id: 'c-leo-1', student_user_id: 's-leo-user' }],
                    [{ id: 'c-leo-1', copy_of: 'd1', copy_kind: 'student' }],
                    roster,
                ),
            );
        });
        renderLibrary('/library?copies=s-leo');
        const row = (await screen.findByText('Canon in D (Pachelbel, Johann)')).closest('li')!;
        await user.click(within(row).getByRole('button', { name: 'Score actions' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

        await screen.findByText('1 copy');
        await user.click(screen.getByRole('button', { name: 'My scores' }));
        await screen.findByRole('link', { name: /Prelude and Fugue/ });
        await user.click(screen.getByRole('button', { name: 'Grid view' }));
        expect(await screen.findByRole('link', { name: /1 student copy of Prelude/ })).toHaveAttribute(
            'href',
            '/doc/c-leo-1',
        );
    });

    const holdNextCopyIndex = () => {
        let fail!: () => void;
        fetchCopyIndex.mockImplementationOnce(
            () =>
                new Promise((_resolve, reject) => {
                    fail = () => reject(new Error('Copy lookup failed.'));
                }),
        );
        return () => fail();
    };

    it('keeps the student shelf up while the copy index reloads after a delete, and when that reload fails', async () => {
        const user = userEvent.setup();
        deleteDocument.mockResolvedValue(undefined);
        renderLibrary('/library?copies=s-leo');
        const row = (await screen.findByText('Gymnopédie No. 1 (Satie, Erik)')).closest('li')!;
        const failReload = holdNextCopyIndex();
        await user.click(within(row).getByRole('button', { name: 'Score actions' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
        await waitFor(() => expect(fetchCopyIndex).toHaveBeenCalledTimes(2));

        const shelfIsUp = () => {
            expect(screen.queryByText('Loading copies…')).not.toBeInTheDocument();
            expect(screen.getByRole('combobox', { name: 'Student' })).toHaveValue('s-leo');
            expect(screen.getByText('Clair de lune (Debussy, Claude)')).toBeInTheDocument();
            expect(screen.getByText('Canon in D (Pachelbel, Johann)')).toBeInTheDocument();
            expect(screen.queryByText('Gymnopédie No. 1 (Satie, Erik)')).not.toBeInTheDocument();
        };
        shelfIsUp();
        await act(async () => failReload());
        shelfIsUp();
        expect(screen.queryByText('Copy lookup failed.')).not.toBeInTheDocument();
    });

    it('leaves no link to a deleted copy in My scores when the copy index reload after the delete fails', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        const user = userEvent.setup();
        deleteDocument.mockResolvedValue(undefined);
        renderLibrary('/library?copies=s-leo');
        let tile: HTMLElement = await screen.findByRole('link', { name: /Gymnopédie/ });
        while (within(tile).queryAllByRole('button', { name: 'Score actions' }).length === 0) {
            tile = tile.parentElement!;
        }
        const failReload = holdNextCopyIndex();
        await user.click(within(tile).getByRole('button', { name: 'Score actions' }));
        await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
        await waitFor(() => expect(fetchCopyIndex).toHaveBeenCalledTimes(2));
        await act(async () => failReload());
        expect(screen.queryByRole('link', { name: /Gymnopédie/ })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'My scores' }));
        const groupCopy = await screen.findByRole('link', {
            name: '1 student copy of Prelude and Fugue (Bach, Johann Sebastian)',
        });
        expect(groupCopy).toHaveAttribute('href', '/doc/c-group');
        expect(document.querySelector('a[href="/doc/c-leo-1"]')).not.toBeInTheDocument();
    });

    it('keeps tile copy rows while the copy index reloads after an assign, and when that reload fails', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        const user = userEvent.setup();
        countLiveMarks.mockResolvedValue(0);
        listAssignmentsForStudents.mockResolvedValue(new Map());
        assignCopies.mockResolvedValue(['c-new']);
        renderLibrary();
        const tileRow = { name: '2 student copies of Prelude and Fugue (Bach, Johann Sebastian)' };
        await screen.findByRole('button', tileRow);
        const failReload = holdNextCopyIndex();
        await openScoreMenu(user, 1);
        await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
        const dialog = await screen.findByRole('dialog', { name: 'Assign to students' });
        await user.click(await within(dialog).findByRole('checkbox', { name: /Leo Martin/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        await waitFor(() => expect(fetchCopyIndex).toHaveBeenCalledTimes(2));

        expect(screen.getByRole('button', tileRow)).toBeInTheDocument();
        await act(async () => failReload());
        expect(screen.getByRole('button', tileRow)).toBeInTheDocument();
    });

    it('retries a failed tile lookup in My scores when the browser comes back online', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        fetchCopyIndex.mockRejectedValueOnce(new Error('Copy lookup failed.'));
        renderLibrary();
        await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' });
        await waitFor(() => expect(fetchCopyIndex).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('button', { name: /student copies of Prelude/ })).not.toBeInTheDocument();

        act(() => {
            window.dispatchEvent(new Event('online'));
        });
        expect(
            await screen.findByRole('button', {
                name: '2 student copies of Prelude and Fugue (Bach, Johann Sebastian)',
            }),
        ).toBeInTheDocument();
        expect(fetchCopyIndex).toHaveBeenCalledTimes(2);
    });

    it('opens on My scores, listing the originals', async () => {
        renderLibrary();
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        const mode = screen.getByRole('group', { name: 'Whose scores' });
        expect(within(mode).getByRole('button', { name: 'My scores' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(mode).getByRole('button', { name: 'Student copies' })).toHaveAttribute('aria-pressed', 'false');
        expect(screen.queryByRole('combobox', { name: 'Student' })).not.toBeInTheDocument();
        expect(screen.getByText('2 scores')).toBeInTheDocument();
        expect(fetchCopyIndex).not.toHaveBeenCalled();
    });

    it('loads the student shelf after a failed tile lookup', async () => {
        const user = userEvent.setup();
        window.localStorage.setItem('cleffy:library-view', 'grid');
        fetchCopyIndex.mockRejectedValueOnce(new Error('Copy lookup failed.'));
        renderLibrary();
        await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' });
        await user.click(screen.getByRole('button', { name: 'Student copies' }));
        expect(await screen.findByText('Leo + Chloe')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Student' })).toHaveValue('s-leo');
    });

    it('hides the mode control from a teacher who cannot manage students', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        outletContext.canManageStudents = false;
        try {
            renderLibrary();
            await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' });
            expect(screen.queryByRole('group', { name: 'Whose scores' })).not.toBeInTheDocument();
            expect(fetchCopyIndex).not.toHaveBeenCalled();
        } finally {
            outletContext.canManageStudents = true;
        }
    });

    it('lists only the chosen student’s copies, labelled, with their page linked', async () => {
        renderLibrary('/library?copies=s-leo');
        expect(await screen.findByText('Gymnopédie No. 1 (Satie, Erik)')).toBeInTheDocument();
        expect(screen.getByText('Clair de lune (Debussy, Claude)')).toBeInTheDocument();
        expect(screen.getByText('Canon in D (Pachelbel, Johann)')).toBeInTheDocument();
        expect(screen.queryByText('Arabesque (Debussy, Claude)')).not.toBeInTheDocument();
        expect(screen.queryByText('Prelude and Fugue (Bach, Johann Sebastian)')).not.toBeInTheDocument();

        expect(screen.getByRole('button', { name: 'Student copies' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('combobox', { name: 'Student' })).toHaveValue('s-leo');
        expect(screen.getAllByText('Leo’s copy')).toHaveLength(2);
        expect(screen.getByText('Leo + Chloe')).toBeInTheDocument();
        expect(screen.getByText('Student copies · Leo Martin')).toBeInTheDocument();
        expect(
            screen.getByText('Leo Martin’s copies. Marks you make here land on their page, not on your original.', {
                exact: false,
            }),
        ).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Open Leo’s page' })).toHaveAttribute('href', '/students/s-leo');
        expect(screen.getByText('3 copies')).toBeInTheDocument();
        expect(fetchDocumentsByIds).toHaveBeenCalledWith(expect.arrayContaining(['c-leo-1', 'c-leo-2', 'c-group']));
    });

    it.each([390, 320])('keeps the student picker inside a %ipx coarse phone’s column', async (width) => {
        useViewport({ width, coarse: true });
        renderLibrary('/library?copies=s-leo');
        const select = await screen.findByRole('combobox', { name: 'Student' });
        const label = select.closest('label') as HTMLElement;
        expect(effectiveBox(label)).toMatchObject({
            width: 'full',
            maxWidth: 'full',
            minWidth: 0,
            minWidthAuto: false,
        });
        expect(effectiveBox(select)).toMatchObject({ flex: '1', minWidth: 0, minWidthAuto: false });
    });

    it('leaves the student picker at its own width on desktop', async () => {
        useViewport({ width: 1024, coarse: false });
        renderLibrary('/library?copies=s-leo');
        const select = await screen.findByRole('combobox', { name: 'Student' });
        expect(effectiveBox(select.closest('label') as HTMLElement).width).toBe('auto');
        expect(effectiveBox(select).flex).toBe('initial');
    });

    it('gives the student page link a 44px-tall target only on a coarse pointer', async () => {
        useViewport({ width: 390, coarse: true });
        renderLibrary('/library?copies=s-leo');
        expect(effectiveBox(await screen.findByRole('link', { name: 'Open Leo’s page' })).hit44y).toBe(true);
        cleanup();

        useViewport({ width: 1024, coarse: false });
        renderLibrary('/library?copies=s-leo');
        expect(effectiveBox(await screen.findByRole('link', { name: 'Open Leo’s page' })).hit44y).toBe(false);
    });

    it('names a group copy from the picked student’s side', async () => {
        renderLibrary('/library?copies=s-chloe');
        expect(await screen.findByText('Chloe + Leo')).toBeInTheDocument();
        expect(screen.queryByText('Leo + Chloe')).not.toBeInTheDocument();
    });

    it('switches to a student’s copies and keeps the student in the URL', async () => {
        const user = userEvent.setup();
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');

        await user.click(screen.getByRole('button', { name: 'Student copies' }));
        expect(await screen.findByText('Gymnopédie No. 1 (Satie, Erik)')).toBeInTheDocument();
        expect(screen.getByTestId('location')).toHaveTextContent('/library?copies=s-leo');

        await user.selectOptions(screen.getByRole('combobox', { name: 'Student' }), 's-chloe');
        expect(await screen.findByText('Arabesque (Debussy, Claude)')).toBeInTheDocument();
        expect(screen.queryByText('Gymnopédie No. 1 (Satie, Erik)')).not.toBeInTheDocument();
        expect(screen.getByTestId('location')).toHaveTextContent('/library?copies=s-chloe');
        expect(screen.getByText('Student copies · Chloe Park')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'My scores' }));
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/library$/);
    });

    it('searches within the copies and counts them as copies', async () => {
        const user = userEvent.setup();
        renderLibrary('/library?copies=s-leo');
        await screen.findByText('Gymnopédie No. 1 (Satie, Erik)');

        await user.type(screen.getByRole('searchbox', { name: 'Search scores' }), 'debussy');
        expect(await screen.findByText('1 of 3')).toBeInTheDocument();
        expect(screen.getByText('Clair de lune (Debussy, Claude)')).toBeInTheDocument();
        expect(screen.queryByText('Gymnopédie No. 1 (Satie, Erik)')).not.toBeInTheDocument();
        expect(screen.queryByText('Arabesque (Debussy, Claude)')).not.toBeInTheDocument();
        expect(fetchLibraryPage).not.toHaveBeenCalled();
    });

    it('says so when the student has no copies yet', async () => {
        listRoster.mockResolvedValue([...roster, student('s-mia', 'Mia Lopez')]);
        renderLibrary('/library?copies=s-mia');
        expect(await screen.findByText('No copies for Mia yet.')).toBeInTheDocument();
        expect(screen.getByRole('combobox', { name: 'Student' })).toHaveValue('s-mia');
    });

    it('offers Student copies to a teacher whose originals are all gone', async () => {
        mockBootstrap({ documents: [] });
        renderLibrary();
        expect(await screen.findByText('Ada Teacher · 0 scores')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Student copies' })).toHaveAttribute('aria-pressed', 'false');
    });

    it('keeps the mode control when a student’s copies fail to load', async () => {
        const user = userEvent.setup();
        fetchDocumentsByIds.mockRejectedValue(new Error('no connection'));
        renderLibrary('/library?copies=s-leo');
        expect(await screen.findByText('no connection')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'My scores' }));
        expect(await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)')).toBeInTheDocument();
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/library$/);
    });

    it('keeps the student when the pressed mode is pressed again', async () => {
        const user = userEvent.setup();
        renderLibrary('/library?copies=s-chloe');
        await screen.findByText('Chloe + Leo');

        await user.click(screen.getByRole('button', { name: 'Student copies' }));
        expect(screen.getByTestId('location')).toHaveTextContent('/library?copies=s-chloe');
        expect(screen.getByText('Student copies · Chloe Park')).toBeInTheDocument();
    });

    it('shows a copy assigned from My scores on the tile and the student’s shelf', async () => {
        window.localStorage.setItem('cleffy:library-view', 'grid');
        const user = userEvent.setup();
        const mia = student('s-mia', 'Mia Lopez');
        const people = [...roster, mia];
        const links = [{ document_id: 'c-leo-1', student_user_id: 's-leo-user' }];
        const copies = [{ id: 'c-leo-1', copy_of: 'd1', copy_kind: 'student' as const }];
        const fresh = { ...doc('c-mia', 'Freshly assigned'), copy_kind: 'student' as const };
        listRoster.mockResolvedValue(people);
        fetchCopyIndex.mockImplementation(async () => buildCopyIndex(links, copies, people));
        fetchDocumentsByIds.mockImplementation(async (ids: string[]) =>
            [...copyDocs, fresh].filter((row) => ids.includes(row.id)),
        );
        countLiveMarks.mockResolvedValue(0);
        listAssignmentsForStudents.mockResolvedValue(new Map());
        assignCopies.mockImplementation(async () => {
            links.push({ document_id: 'c-mia', student_user_id: 's-mia-user' });
            copies.push({ id: 'c-mia', copy_of: 'd2', copy_kind: 'student' });
            return ['c-mia'];
        });

        renderLibrary('/library?copies=s-mia');
        expect(await screen.findByText('No copies for Mia yet.')).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'My scores' }));
        await screen.findByRole('link', { name: 'Prelude and Fugue (Bach, Johann Sebastian)' });
        await openScoreMenu(user, 1);
        await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
        const dialog = await screen.findByRole('dialog', { name: 'Assign to students' });
        await user.click(await within(dialog).findByRole('checkbox', { name: /Mia Lopez/ }));
        await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(
            await screen.findByRole('link', { name: '1 student copy of An Chloe (Mozart, Wolfgang Amadeus)' }),
        ).toHaveAttribute('href', '/doc/c-mia');

        await user.click(screen.getByRole('button', { name: 'Student copies' }));
        await screen.findByRole('link', { name: 'Gymnopédie No. 1 (Satie, Erik)' });
        await user.selectOptions(screen.getByRole('combobox', { name: 'Student' }), 's-mia');
        expect(await screen.findByRole('link', { name: 'Freshly assigned' })).toBeInTheDocument();
        expect(screen.queryByText('No copies for Mia yet.')).not.toBeInTheDocument();
    });

    describe('when Share withdraws a student', () => {
        const links = [
            { document_id: 'c-leo-1', student_user_id: 's-leo-user' },
            { document_id: 'c-group', student_user_id: 's-leo-user' },
            { document_id: 'c-group', student_user_id: 's-chloe-user' },
            { document_id: 'c-chloe', student_user_id: 's-chloe-user' },
        ];
        const copies = [
            { id: 'c-leo-1', copy_of: 'd1', copy_kind: 'student' as const },
            { id: 'c-group', copy_of: 'd1', copy_kind: 'group' as const },
            { id: 'c-chloe', copy_of: 'd2', copy_kind: 'student' as const },
        ];
        let assigned: typeof links;

        const memberOf = (student: ManagedStudentRow): DocumentMemberListing => ({
            user_id: student.student_user_id,
            role: 'viewer',
            display_name: student.display_name,
            email: null,
            is_anonymous: false,
            is_assigned: true,
            joined_via_link: null,
            joined_at: '2026-08-01T00:00:00Z',
        });

        beforeEach(() => {
            assigned = [...links];
            fetchCopyIndex.mockImplementation(async () => buildCopyIndex(assigned, copies, roster));
            listDocumentMembers.mockImplementation(async (docId: string) =>
                roster
                    .filter((s) =>
                        assigned.some((a) => a.document_id === docId && a.student_user_id === s.student_user_id),
                    )
                    .map(memberOf),
            );
            removeMember.mockImplementation(async (docId: string, userId: string) => {
                assigned = assigned.filter((a) => !(a.document_id === docId && a.student_user_id === userId));
            });
        });

        const removeFromShare = async (user: ReturnType<typeof userEvent.setup>, title: string, name: string) => {
            const row = screen.getByText(title).closest('li') as HTMLElement;
            await user.click(within(row).getByRole('button', { name: 'Score actions' }));
            await user.click(await screen.findByRole('menuitem', { name: 'Share…' }));
            const share = await screen.findByRole('dialog', { name: 'Share this score' });
            await user.click(await within(share).findByRole('button', { name: `Remove ${name}` }));
            await user.click(
                within(await screen.findByRole('alertdialog', { name: `Remove ${name}?` })).getByRole('button', {
                    name: 'Remove',
                }),
            );
            await waitFor(() =>
                expect(within(share).queryByRole('button', { name: `Remove ${name}` })).not.toBeInTheDocument(),
            );
            await user.click(within(share).getByRole('button', { name: 'Close' }));
        };

        it('drops the withdrawn copy from the student’s shelf', async () => {
            const user = userEvent.setup();
            renderLibrary('/library?copies=s-leo');
            await screen.findByText('Gymnopédie No. 1 (Satie, Erik)');

            await removeFromShare(user, 'Gymnopédie No. 1 (Satie, Erik)', 'Leo Martin');
            await user.click(screen.getByRole('button', { name: 'My scores' }));
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
            await user.click(screen.getByRole('button', { name: 'Student copies' }));
            await user.selectOptions(await screen.findByRole('combobox', { name: 'Student' }), 's-leo');

            expect(await screen.findByText('Canon in D (Pachelbel, Johann)')).toBeInTheDocument();
            expect(screen.queryByText('Gymnopédie No. 1 (Satie, Erik)')).not.toBeInTheDocument();
            expect(screen.getByText('1 copy')).toBeInTheDocument();
        });

        it('drops a group copy from the shelf of the member Share removed', async () => {
            const user = userEvent.setup();
            renderLibrary('/library?copies=s-chloe');
            await screen.findByText('Chloe + Leo');

            await removeFromShare(user, 'Canon in D (Pachelbel, Johann)', 'Leo Martin');
            await waitFor(() => expect(screen.queryByText('Chloe + Leo')).not.toBeInTheDocument());
            expect(await screen.findByText('Canon in D (Pachelbel, Johann)')).toBeInTheDocument();
            expect(screen.getByTestId('location')).toHaveTextContent('/library?copies=s-chloe');

            await user.selectOptions(screen.getByRole('combobox', { name: 'Student' }), 's-leo');
            expect(await screen.findByText('Gymnopédie No. 1 (Satie, Erik)')).toBeInTheDocument();
            expect(screen.queryByText('Canon in D (Pachelbel, Johann)')).not.toBeInTheDocument();
        });

        const closeShareMidRemoval = async (
            user: ReturnType<typeof userEvent.setup>,
            { title, name, docId, userId } = {
                title: 'Canon in D (Pachelbel, Johann)',
                name: 'Leo Martin',
                docId: 'c-group',
                userId: 's-leo-user',
            },
        ) => {
            const row = screen.getByText(title).closest('li') as HTMLElement;
            await user.click(within(row).getByRole('button', { name: 'Score actions' }));
            await user.click(await screen.findByRole('menuitem', { name: 'Share…' }));
            const share = await screen.findByRole('dialog', { name: 'Share this score' });
            await user.click(await within(share).findByRole('button', { name: `Remove ${name}` }));
            const confirm = await screen.findByRole('alertdialog', { name: `Remove ${name}?` });
            await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
            await waitFor(() => expect(removeMember).toHaveBeenCalledWith(docId, userId));
            await user.click(within(confirm).getByRole('button', { name: 'Close' }));
            await user.click(within(share).getByRole('button', { name: 'Close' }));
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await screen.findByText(title);
        };

        const revisitLeo = async (user: ReturnType<typeof userEvent.setup>) => {
            await user.click(screen.getByRole('button', { name: 'My scores' }));
            await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
            await user.click(screen.getByRole('button', { name: 'Student copies' }));
            await user.selectOptions(await screen.findByRole('combobox', { name: 'Student' }), 's-leo');
            await screen.findByText('Gymnopédie No. 1 (Satie, Erik)');
        };

        it('drops a group copy whose removal finishes after Share closed', async () => {
            const user = userEvent.setup();
            let finish!: () => void;
            removeMember.mockImplementation(
                (docId: string, userId: string) =>
                    new Promise<void>((resolve) => {
                        finish = () => {
                            assigned = assigned.filter(
                                (a) => !(a.document_id === docId && a.student_user_id === userId),
                            );
                            resolve();
                        };
                    }),
            );
            renderLibrary('/library?copies=s-leo');
            await screen.findByText('Leo + Chloe');

            await closeShareMidRemoval(user);
            await act(async () => finish());
            expect(assigned.filter((a) => a.document_id === 'c-group')).toEqual([
                { document_id: 'c-group', student_user_id: 's-chloe-user' },
            ]);

            await revisitLeo(user);
            await waitFor(() => expect(screen.getByText('1 copy')).toBeInTheDocument());
            expect(screen.queryByText('Canon in D (Pachelbel, Johann)')).not.toBeInTheDocument();
            expect(screen.queryByText('Leo + Chloe')).not.toBeInTheDocument();
        });

        it('drops a group copy when an older index read lands as its removal finishes', async () => {
            const user = userEvent.setup();
            const finishes = new Map<string, () => void>();
            removeMember.mockImplementation(
                (docId: string, userId: string) =>
                    new Promise<void>((resolve) => {
                        finishes.set(docId, () => {
                            assigned = assigned.filter(
                                (a) => !(a.document_id === docId && a.student_user_id === userId),
                            );
                            resolve();
                        });
                    }),
            );
            renderLibrary('/library?copies=s-leo');
            await screen.findByText('Leo + Chloe');

            await closeShareMidRemoval(user);
            await user.selectOptions(screen.getByRole('combobox', { name: 'Student' }), 's-chloe');
            await screen.findByText('Arabesque (Debussy, Claude)');
            await closeShareMidRemoval(user, {
                title: 'Arabesque (Debussy, Claude)',
                name: 'Chloe Park',
                docId: 'c-chloe',
                userId: 's-chloe-user',
            });

            let landStaleIndex!: () => void;
            fetchCopyIndex.mockImplementationOnce(() => {
                const snapshot = buildCopyIndex(assigned, copies, roster);
                return new Promise((resolve) => {
                    landStaleIndex = () => resolve(snapshot);
                });
            });
            await act(async () => finishes.get('c-chloe')!());
            await waitFor(() => expect(landStaleIndex).toBeDefined());
            await act(async () => {
                finishes.get('c-group')!();
                landStaleIndex();
            });
            expect(assigned.filter((a) => a.student_user_id === 's-leo-user')).toEqual([
                { document_id: 'c-leo-1', student_user_id: 's-leo-user' },
            ]);

            await revisitLeo(user);
            await waitFor(() => expect(screen.getByText('1 copy')).toBeInTheDocument());
            expect(screen.queryByText('Canon in D (Pachelbel, Johann)')).not.toBeInTheDocument();
            expect(screen.queryByText('Leo + Chloe')).not.toBeInTheDocument();
        });

        it('keeps the shelf as it was when the removal fails', async () => {
            const user = userEvent.setup();
            removeMember.mockRejectedValue(new Error('The network dropped.'));
            renderLibrary('/library?copies=s-leo');
            await screen.findByText('Leo + Chloe');

            const row = screen.getByText('Canon in D (Pachelbel, Johann)').closest('li') as HTMLElement;
            await user.click(within(row).getByRole('button', { name: 'Score actions' }));
            await user.click(await screen.findByRole('menuitem', { name: 'Share…' }));
            const share = await screen.findByRole('dialog', { name: 'Share this score' });
            await user.click(await within(share).findByRole('button', { name: 'Remove Leo Martin' }));
            const confirm = await screen.findByRole('alertdialog', { name: 'Remove Leo Martin?' });
            await user.click(within(confirm).getByRole('button', { name: 'Remove' }));
            expect(await within(share).findByText('The network dropped.')).toBeInTheDocument();
            await user.click(within(share).getByRole('button', { name: 'Close' }));

            await revisitLeo(user);
            expect(screen.getByText('2 copies')).toBeInTheDocument();
            expect(screen.getByText('Canon in D (Pachelbel, Johann)')).toBeInTheDocument();
            expect(screen.getByText('Leo + Chloe')).toBeInTheDocument();
        });
    });

    it('points to Students when there are none yet', async () => {
        const user = userEvent.setup();
        listRoster.mockResolvedValue([]);
        renderLibrary();
        await screen.findByText('Prelude and Fugue (Bach, Johann Sebastian)');
        await user.click(screen.getByRole('button', { name: 'Student copies' }));
        expect(await screen.findByText('No students yet')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /students/i })).toHaveAttribute('href', '/students');
    });

    describe('assign mode', () => {
        const preludeTitle = 'Prelude and Fugue (Bach, Johann Sebastian)';
        const chloeTitle = 'An Chloe (Mozart, Wolfgang Amadeus)';
        const location = () => screen.getByTestId('location').textContent;

        beforeEach(() => {
            countLiveMarks.mockResolvedValue(0);
            listAssignmentsForStudents.mockResolvedValue(new Map());
            assignCopies.mockResolvedValue(['c-new']);
            mockBootstrap({
                documents: [
                    doc('d1', preludeTitle),
                    doc('d2', chloeTitle),
                    { ...doc('d3', 'Waltz (Chopin, Frédéric)'), owner_id: 'other' },
                ],
            });
        });

        const assignDialog = () => screen.findByRole('dialog', { name: 'Assign to students' });

        const expectTicked = async (dialog: HTMLElement, name: RegExp, ticked: boolean) => {
            const box = await within(dialog).findByRole('checkbox', { name });
            await waitFor(() => (ticked ? expect(box).toBeChecked() : expect(box).not.toBeChecked()));
        };

        it.each(['grid', 'list'])(
            'shows the student and opens a %s score in the dialog with them ticked, then assigns it',
            async (view) => {
                window.localStorage.setItem('cleffy:library-view', view);
                const user = userEvent.setup();
                renderLibrary('/library?assign=s-chloe');

                const subtitle = await screen.findByText(/Pick a score to assign to Chloe Park\./);
                expect(within(subtitle).getByRole('link', { name: 'Back to Chloe’s page' })).toHaveAttribute(
                    'href',
                    '/students/s-chloe',
                );

                await user.click(await screen.findByRole('link', { name: chloeTitle }));
                const dialog = await assignDialog();
                expect(location()).toBe('/library?assign=s-chloe');
                await expectTicked(dialog, /Chloe Park/, true);
                await expectTicked(dialog, /Leo Martin/, false);

                await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
                await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
                expect(assignCopies).toHaveBeenCalledWith('d2', ['s-chloe-user'], expect.any(Object));
                expect(screen.getByText(/Pick a score to assign to Chloe Park\./)).toBeInTheDocument();
                expect(location()).toBe('/library?assign=s-chloe');
            },
        );

        it('still picks for the student when the copy index fails to load', async () => {
            fetchCopyIndex.mockRejectedValue(new Error('Could not load score copies: offline'));
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');

            await screen.findByText(/Pick a score to assign to Chloe Park\./);
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            const dialog = await assignDialog();
            expect(location()).toBe('/library?assign=s-chloe');
            await expectTicked(dialog, /Chloe Park/, true);
        });

        it('picks for the student while the copy index is still loading', async () => {
            fetchCopyIndex.mockReturnValue(new Promise(() => {}));
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');

            await screen.findByText(/Pick a score to assign to Chloe Park\./);
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            const dialog = await assignDialog();
            expect(location()).toBe('/library?assign=s-chloe');
            await expectTicked(dialog, /Chloe Park/, true);
        });

        it('opens a score shared with the teacher as usual', async () => {
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            await screen.findByText(/Pick a score to assign to Chloe Park\./);

            await user.click(screen.getByRole('link', { name: 'Waltz (Chopin, Frédéric)' }));
            expect(location()).toBe('/doc/d3');
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        });

        it('keeps the score menu’s Assign to student… with nobody ticked', async () => {
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            await screen.findByText(/Pick a score to assign to Chloe Park\./);

            await openScoreMenu(user, 1);
            await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
            const dialog = await assignDialog();
            await expectTicked(dialog, /Chloe Park/, false);
            await expectTicked(dialog, /Leo Martin/, false);
        });

        it.each([
            ['without the param', '/library'],
            ['for an unknown student', '/library?assign=s-nobody'],
        ])('opens scores and ticks nobody from the menu %s', async (_label, entry) => {
            const user = userEvent.setup();
            renderLibrary(entry);
            const link = await screen.findByRole('link', { name: chloeTitle });

            await openScoreMenu(user, 1);
            await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
            const dialog = await assignDialog();
            await expectTicked(dialog, /Chloe Park/, false);
            await expectTicked(dialog, /Leo Martin/, false);
            await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            expect(screen.queryByText(/Pick a score to assign/)).not.toBeInTheDocument();

            await user.click(link);
            expect(location()).toBe('/doc/d2');
        });

        const deferred = <T,>() => {
            let resolve!: (value: T) => void;
            let reject!: (reason: unknown) => void;
            const promise = new Promise<T>((res, rej) => {
                resolve = res;
                reject = rej;
            });
            return { promise, resolve, reject };
        };

        /** The page's own roster read waits on the returned gate; the dialog's read does not. */
        const holdRoster = () => {
            const gate = deferred<ManagedStudentRow[]>();
            listRoster.mockReturnValueOnce(gate.promise);
            return gate;
        };

        const holdScores = () => {
            const gate = deferred<void>();
            const load = fetchLibraryBootstrap.getMockImplementation();
            fetchLibraryBootstrap.mockImplementationOnce(async (...args: unknown[]) => {
                await gate.promise;
                return load?.(...args);
            });
            return gate;
        };

        const waitingStatus = () => screen.findByRole('status', { name: /Loading your students/ });

        it.each([
            ['grid', 'roster first'],
            ['grid', 'roster after the click'],
            ['list', 'roster first'],
            ['list', 'roster after the click'],
        ])('assigns an owned %s score to the intended student once, %s', async (view, order) => {
            window.localStorage.setItem('cleffy:library-view', view);
            const rosterGate = holdRoster();
            const scoresGate = holdScores();
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');

            if (order === 'roster first') {
                rosterGate.resolve(roster);
                await screen.findByText(/Pick a score to assign to Chloe Park\./);
                scoresGate.resolve();
                await user.click(await screen.findByRole('link', { name: chloeTitle }));
            } else {
                scoresGate.resolve();
                await user.click(await screen.findByRole('link', { name: chloeTitle }));
                expect(location()).toBe('/library?assign=s-chloe');
                expect(await waitingStatus()).toHaveTextContent(chloeTitle);
                expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
                rosterGate.resolve(roster);
            }

            const dialog = await assignDialog();
            expect(location()).toBe('/library?assign=s-chloe');
            expect(screen.getAllByRole('dialog')).toHaveLength(1);
            expect(dialog).toHaveTextContent(`“${chloeTitle}”`);
            await expectTicked(dialog, /Chloe Park/, true);
            await expectTicked(dialog, /Leo Martin/, false);
            expect(assignCopies).not.toHaveBeenCalled();

            await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            expect(assignCopies).toHaveBeenCalledTimes(1);
            expect(assignCopies).toHaveBeenCalledWith('d2', ['s-chloe-user'], expect.any(Object));
            expect(location()).toBe('/library?assign=s-chloe');
        });

        it.each(['grid', 'list'])(
            'lets the %s score menu replace a pending pick while the roster loads',
            async (view) => {
                window.localStorage.setItem('cleffy:library-view', view);
                const rosterGate = holdRoster();
                const user = userEvent.setup();
                renderLibrary('/library?assign=s-chloe');
                await user.click(await screen.findByRole('link', { name: chloeTitle }));
                await waitingStatus();

                await openScoreMenu(user, 0);
                await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
                const dialog = await assignDialog();
                expect(dialog).toHaveTextContent(`“${preludeTitle}”`);
                await user.click(await within(dialog).findByRole('checkbox', { name: /Leo Martin/ }));
                await act(async () => {
                    rosterGate.resolve(roster);
                    await rosterGate.promise;
                });

                expect(screen.getAllByRole('dialog')).toHaveLength(1);
                expect(dialog).toHaveTextContent(`“${preludeTitle}”`);
                await expectTicked(dialog, /Leo Martin/, true);
                await expectTicked(dialog, /Chloe Park/, false);
                await user.click(within(dialog).getByRole('button', { name: 'Assign' }));
                await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
                expect(assignCopies).toHaveBeenCalledTimes(1);
                expect(assignCopies).toHaveBeenCalledWith('d1', ['s-leo-user'], expect.any(Object));
            },
        );

        it('opens nothing when the score menu’s dialog is cancelled before the roster lands', async () => {
            const rosterGate = holdRoster();
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            await waitingStatus();

            await openScoreMenu(user, 0);
            await user.click(screen.getByRole('menuitem', { name: 'Assign to student…' }));
            const dialog = await assignDialog();
            await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await act(async () => {
                rosterGate.resolve(roster);
                await rosterGate.promise;
            });

            await screen.findByText(/Pick a score to assign to Chloe Park\./);
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(assignCopies).not.toHaveBeenCalled();
        });

        it('offers Retry when the roster read fails, then picks for the student', async () => {
            const rosterGate = holdRoster();
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            await screen.findByRole('link', { name: chloeTitle });
            rosterGate.reject(new Error('offline'));

            const failure = await screen.findByRole('status', { name: /Couldn’t load your students/ });
            expect(within(failure).getByRole('link', { name: 'Back to student’s page' })).toHaveAttribute(
                'href',
                '/students/s-chloe',
            );
            await user.click(within(failure).getByRole('button', { name: 'Retry' }));
            await screen.findByText(/Pick a score to assign to Chloe Park\./);
            await user.click(screen.getByRole('link', { name: chloeTitle }));
            const dialog = await assignDialog();
            await expectTicked(dialog, /Chloe Park/, true);
            expect(location()).toBe('/library?assign=s-chloe');
        });

        it('keeps a pick made while the roster failed and opens it once the retried read lands', async () => {
            const firstRead = holdRoster();
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            const link = await screen.findByRole('link', { name: chloeTitle });
            firstRead.reject(new Error('offline'));
            await screen.findByRole('button', { name: 'Retry' });

            const secondRead = holdRoster();
            await user.click(link);
            expect(await waitingStatus()).toHaveTextContent(chloeTitle);
            secondRead.resolve(roster);
            const dialog = await assignDialog();
            await expectTicked(dialog, /Chloe Park/, true);
            expect(location()).toBe('/library?assign=s-chloe');
        });

        it.each([
            ['another student', '/library?assign=s-leo'],
            ['plain browsing', '/library'],
            ['the student page', '/students/s-chloe'],
        ])('drops a pending pick when the teacher moves to %s before the roster lands', async (_label, next) => {
            const rosterGate = holdRoster();
            const user = userEvent.setup();
            render(
                <MemoryRouter initialEntries={['/library?assign=s-chloe']}>
                    <LocationProbe />
                    <NavigateButton to={next} />
                    <Routes>
                        <Route element={<ContextFrame />}>
                            <Route path="/library" element={<LibraryPage />} />
                        </Route>
                        <Route path="/students/:id" element={<p>Student page</p>} />
                    </Routes>
                </MemoryRouter>,
            );
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            await waitingStatus();

            await user.click(screen.getByRole('button', { name: 'Go elsewhere' }));
            expect(location()).toBe(next);
            rosterGate.resolve(roster);
            await waitFor(() => expect(listRoster).toHaveBeenCalledTimes(1));
            await act(async () => {
                await rosterGate.promise;
            });
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(screen.queryByRole('status', { name: /Loading your students/ })).not.toBeInTheDocument();
        });

        it('arms no assignment for a student who already holds the score after a pending pick', async () => {
            const rosterGate = holdRoster();
            listAssignmentsForStudents.mockResolvedValue(
                new Map([['s-chloe-user', [{ copyOf: 'd2', assignment: { document_id: 'c-chloe-d2' } }]]]),
            );
            const user = userEvent.setup();
            renderLibrary('/library?assign=s-chloe');
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            await waitingStatus();
            rosterGate.resolve(roster);

            const dialog = await assignDialog();
            const chloe = await within(dialog).findByRole('checkbox', { name: /Chloe Park/ });
            await waitFor(() => expect(chloe).toBeDisabled());
            expect(within(dialog).getByRole('button', { name: 'Assign' })).toBeDisabled();
        });

        it.each([
            [
                'archived',
                's-chloe',
                [
                    student('s-leo', 'Leo Martin'),
                    { ...student('s-chloe', 'Chloe Park'), archived_at: '2026-09-01T00:00:00Z' },
                ],
            ],
            ['unknown', 's-nobody', roster],
        ])('drops a pending pick for an %s student and then opens scores as usual', async (_label, id, people) => {
            const rosterGate = holdRoster();
            const user = userEvent.setup();
            renderLibrary(`/library?assign=${id}`);
            await user.click(await screen.findByRole('link', { name: chloeTitle }));
            await waitingStatus();
            rosterGate.resolve(people);

            await waitFor(() =>
                expect(screen.queryByRole('status', { name: /Loading your students/ })).not.toBeInTheDocument(),
            );
            expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
            expect(location()).toBe(`/library?assign=${id}`);
            await user.click(screen.getByRole('link', { name: chloeTitle }));
            expect(location()).toBe('/doc/d2');
        });

        it('lets copies win over assign', async () => {
            renderLibrary('/library?copies=s-leo&assign=s-chloe');
            expect(await screen.findByText(/Leo Martin’s copies\./)).toBeInTheDocument();
            expect(screen.queryByText(/Pick a score to assign/)).not.toBeInTheDocument();
        });
    });
});
