import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { PDFDocument } from 'pdf-lib';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LessonCallProvider } from '@/features/call/LessonCallProvider';
import type * as DocumentsService from '@/features/library/documentsService';
import * as LessonPagesService from '@/features/notes/lessonPagesService';
import { tinyScore } from '@/features/playback/fixtures/tinyScore';
import { PlaybackEngine } from '@/features/playback/PlaybackEngine';
import type { ScoreAnalysisState } from '@/features/playback/useScoreAnalysis';
import type * as CopyIndexModule from '@/features/roster/copyIndex';
import { buildCopyIndex } from '@/features/roster/copyIndex';
import type * as RosterService from '@/features/roster/rosterService';
import { LOADING_VALUE, PdfContext } from '@/features/viewer/pdf/pdfContext';
import type { ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import { SyncDot, ViewerPage } from '@/features/viewer/ViewerPage';
import type * as Supabase from '@/lib/supabase';
import { perfReport } from '@/lib/perf';
import { AnnotationStore } from '@/sync/annotationStore';
import type { CallChannelOptions } from '@/sync/callChannel';
import { getDb, ScribblerDb } from '@/sync/db';
import { holdOps, resetInkRecoveryForTests } from '@/sync/inkRecovery';
import type { PresencePeer } from '@/sync/wire';
import { stubPeerConnections } from '@/test/stubPeerConnections';
import type { DocumentRow, LessonPageRow } from '@/types/database';

const fetchDocument = vi.fn();
const fetchMyRole = vi.fn();
const fetchSeatReadOnly = vi.fn();
const loadDocumentFile = vi.fn();
const loadDocumentSource = vi.fn();
const loadDocumentOffline = vi.fn();
const ensureDocumentPageCount = vi.fn();
const prefetchScoreUrl = vi.fn();
const cacheDocumentBytes = vi.fn();
const cacheStreamedDocument = vi.fn();
const purgeLocalDocument = vi.fn();
const removeCachedLibraryDocument = vi.fn();

vi.mock('@/features/library/libraryBootstrap', () => ({
    removeCachedLibraryDocument: (...args: unknown[]) => removeCachedLibraryDocument(...args),
}));

vi.mock('@/features/library/documentsService', () => ({
    purgeLocalDocument: (...args: unknown[]) => purgeLocalDocument(...args),
    isCloudDocId: (id: string) => /^[0-9a-f-]{36}$/i.test(id),
    fetchDocument: (...args: unknown[]) => fetchDocument(...args),
    fetchMyRole: (...args: unknown[]) => fetchMyRole(...args),
    fetchSeatReadOnly: (...args: unknown[]) => fetchSeatReadOnly(...args),
    loadDocumentFile: (...args: unknown[]) => loadDocumentFile(...args),
    loadDocumentSource: (...args: unknown[]) => loadDocumentSource(...args),
    loadDocumentOffline: (...args: unknown[]) => loadDocumentOffline(...args),
    ensureDocumentPageCount: (...args: unknown[]) => ensureDocumentPageCount(...args),
    prefetchScoreUrl: (...args: unknown[]) => prefetchScoreUrl(...args),
    cacheDocumentBytes: (...args: unknown[]) => cacheDocumentBytes(...args),
    cacheStreamedDocument: (...args: unknown[]) => cacheStreamedDocument(...args),
}));

const SESSION = {
    user: { id: 'teacher-1', email: 'teacher@example.com', is_anonymous: false, user_metadata: {} },
};

const sessionKind: { userType: 'student' | null } = { userType: null };

const signOutKeepingChanges = vi.fn();
const signOutDeletedAccount = vi.fn();
const fetchSignInStillValid = vi.fn();
const fetchAccountDeleted = vi.fn();
const fetchMyRosterProfile = vi.fn();
const findRosterStudent = vi.fn();

const supabase = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('@/lib/supabase', async (importOriginal) => {
    const actual = await importOriginal<typeof Supabase>();
    return {
        ...actual,
        getSupabase: () => supabase.client ?? actual.getSupabase(),
        isSupabaseConfigured: () => Boolean(supabase.client) || actual.isSupabaseConfigured(),
    };
});

vi.mock('@/features/auth/session', () => ({
    useSession: () => ({ session: SESSION, loading: false, lastEvent: null }),
    isRegisteredSession: () => !SESSION.user.is_anonymous,
    presenceNameOf: () => 'Teacher',
    userTypeOf: () => sessionKind.userType,
    signOutKeepingChanges: (...args: unknown[]) => signOutKeepingChanges(...args),
    signOutDeletedAccount: (...args: unknown[]) => signOutDeletedAccount(...args),
}));

vi.mock('@/features/student/studentApi', () => ({
    fetchSignInStillValid: (...args: unknown[]) => fetchSignInStillValid(...args),
    fetchAccountDeleted: (...args: unknown[]) => fetchAccountDeleted(...args),
    fetchMyRosterProfile: () => fetchMyRosterProfile(),
}));

vi.mock('@/features/roster/rosterService', async (importOriginal) => ({
    ...(await importOriginal<typeof RosterService>()),
    findRosterStudent: (rosterId: string) => findRosterStudent(rosterId),
}));

/** The sync wiring the viewer last handed the viewport, for driving realtime callbacks. */
const viewportSync: {
    current: { onMembershipChanged?: () => void; onPeers?: (peers: PresencePeer[]) => void } | undefined;
} = { current: undefined };

/** What the viewer last handed the PDF provider: the source, and the stream callbacks. */
const pdfProps = vi.hoisted(() => ({
    current: null as null | {
        data: ArrayBuffer | { url: string };
        onStreamComplete?: (source: { url: string }, bytes: ArrayBuffer, count: Promise<number | undefined>) => void;
        onStreamError?: (source: { url: string }, err: unknown) => void;
        onStreamAbandoned?: (source: { url: string }, download: unknown) => void;
    },
}));

vi.mock('@/features/viewer/pdf/PdfProvider', () => ({
    PdfProvider: (props: NonNullable<typeof pdfProps.current> & { children: ReactNode }) => {
        pdfProps.current = props;
        return <PdfContext.Provider value={LOADING_VALUE}>{props.children}</PdfContext.Provider>;
    },
}));
const warmPdfWorker = vi.hoisted(() => vi.fn());
vi.mock('@/features/viewer/pdf/pdfWorker', () => ({ warmPdfWorker }));

/** The sync props the viewer last handed the viewport (to drive its callbacks). */
const lastSync = vi.hoisted(() => ({
    current: null as null | { canWrite?: boolean; onRejected?: (r: unknown) => void; onHeld?: (h: unknown) => void },
}));

const viewportConnection = vi.hoisted(() => ({
    current: undefined as undefined | ((handle: ViewerSyncHandle | null) => void),
}));

const createLessonPageSpy = vi.hoisted(() => vi.fn());
vi.mock('@/features/notes/lessonPagesService', async (importOriginal) => {
    const actual = await importOriginal<typeof LessonPagesService>();
    return {
        ...actual,
        createLessonPage: (...args: Parameters<typeof actual.createLessonPage>) => {
            createLessonPageSpy(...args);
            return actual.createLessonPage(...args);
        },
    };
});

vi.mock('@/features/viewer/lessonPage/LessonPageSurface', () => ({
    LessonPageSurface: ({
        page,
        handle,
        readOnly,
    }: {
        page: LessonPageRow;
        handle: ViewerSyncHandle | null;
        readOnly?: boolean;
    }) => (
        <div
            data-testid="lesson-page-surface"
            data-page-id={page.id}
            data-has-handle={String(Boolean(handle))}
            data-readonly={String(Boolean(readOnly))}
        />
    ),
}));

/** What the viewport mock reports as its store: a stub, or a real AnnotationStore. */
const storeReady = vi.hoisted(() => {
    const stub = { subscribeMeta: () => () => undefined, persistFailureCount: 0, refusedEditCount: 0 };
    return { enabled: false, stub, store: stub as unknown };
});

vi.mock('@/features/viewer/PdfViewport', () => ({
    PdfViewport: ({
        docId,
        readOnly,
        authorId,
        sync,
        playback,
        onStoreReady,
        onConnection,
    }: {
        docId: string;
        readOnly?: boolean;
        authorId?: string | null;
        sync?: { onMembershipChanged?: () => void; onScoreAnalysis?: unknown } & NonNullable<typeof lastSync.current>;
        playback?: unknown;
        onStoreReady?: (store: unknown) => void;
        onConnection?: (handle: ViewerSyncHandle | null) => void;
    }) => {
        // The smart-import test needs a store to exist; nothing else reads it.
        if (storeReady.enabled) {
            queueMicrotask(() => onStoreReady?.(storeReady.store));
        }
        viewportSync.current = sync;
        lastSync.current = sync ?? null;
        viewportConnection.current = onConnection;
        return (
            <div
                data-testid="pdf-viewport"
                data-doc={docId}
                data-readonly={String(Boolean(readOnly))}
                data-author={authorId ?? ''}
                data-sync={sync ? 'on' : 'off'}
                data-sync-can-write={String(Boolean(sync?.canWrite))}
                data-playback={playback ? 'on' : 'off'}
                data-analysis-broadcasts={sync?.onScoreAnalysis ? 'on' : 'off'}
            />
        );
    },
}));

const fetchCopyIndex = vi.fn();
const fetchCopyStudent = vi.fn();
vi.mock('@/features/roster/copyIndex', async (importOriginal) => ({
    ...(await importOriginal<typeof CopyIndexModule>()),
    fetchCopyIndex: () => fetchCopyIndex(),
    fetchCopyStudent: (documentId: string) => fetchCopyStudent(documentId),
}));

vi.mock('@/features/viewer/presence/PresenceBar', () => ({
    PresenceBar: ({ peers, selfUserId }: { peers: PresencePeer[]; selfUserId: string }) => (
        <div>
            {peers
                .filter((peer) => peer.userId !== selfUserId)
                .map((peer) => (
                    <button key={peer.userId} type="button" aria-label={`${peer.name}, on page ${peer.page + 1}`}>
                        {peer.name}
                    </button>
                ))}
        </div>
    ),
}));
const historyCallbacks = vi.hoisted(() => ({
    current: null as null | { onRevealScore?: () => void; onRestore?: () => void },
}));
vi.mock('@/features/viewer/history/LessonHistoryButton', () => ({
    LessonHistoryButton: ({ onRevealScore, onRestore }: { onRevealScore?: () => void; onRestore?: () => void }) => {
        historyCallbacks.current = { onRevealScore, onRestore };
        return null;
    },
}));
vi.mock('@/features/export/ShareExportMenu', () => ({
    ShareExportMenu: ({
        openSignal = 0,
        docId,
        title,
        userId,
    }: {
        openSignal?: number;
        docId: string;
        title: string;
        userId?: string | null;
    }) => (
        <div
            data-testid="share-export-menu"
            data-open-signal={openSignal}
            data-doc={docId}
            data-title={title}
            data-user={userId ?? ''}
        />
    ),
}));
vi.mock('@/features/import/ImportScanButton', () => ({
    ImportScanButton: () => <div data-testid="import-scan-button" />,
}));
vi.mock('@/features/import/analyzeApi', () => ({ makeCloudClassifyFn: () => null }));
vi.mock('@/features/import/cleanReplace', () => ({ buildCleanFn: () => null }));
vi.mock('@/features/import/prepareUpload', () => ({ UPLOAD_ACCEPT: '', prepareUploadFile: vi.fn() }));
/** Stands in for the panel: its own draft state, and the page it reopens. */
vi.mock('@/features/notes/NotesPanel', async () => {
    const { useState } = await import('react');
    return {
        NotesPanel: ({
            docked,
            userId,
            readOnly,
            onOpenPage,
        }: {
            docked: boolean;
            userId: string | null;
            readOnly: boolean;
            onOpenPage: (id: string) => void;
        }) => {
            const [draft, setDraft] = useState('');
            return (
                <div
                    data-testid="notes-panel"
                    data-user-id={userId}
                    data-docked={String(docked)}
                    data-read-only={String(readOnly)}
                >
                    <textarea aria-label="Stub note" value={draft} onChange={(event) => setDraft(event.target.value)} />
                    <button type="button" onClick={() => onOpenPage(notesPanelOpens.id)}>
                        Stub open page
                    </button>
                </div>
            );
        },
    };
});
const notesPanelOpens = { id: '' };
vi.mock('@/features/share/ShareDialog', () => ({
    ShareDialog: ({ role, onLeft }: { role: string; onLeft?: () => void }) => (
        <div data-testid="share-dialog" data-role={role}>
            <button type="button" onClick={() => onLeft?.()}>
                mock leave
            </button>
        </div>
    ),
}));
vi.mock('@/features/auth/UpgradeBanner', () => ({ UpgradeBanner: () => null }));
const studioImports = vi.hoisted(() => vi.fn());
vi.mock('@/features/playback/studio/Studio', async (importOriginal) => {
    studioImports();
    return importOriginal();
});
vi.mock('pdfjs-dist', () => ({ RenderingCancelledException: class extends Error {} }));
const readyAnalysis = (warnings: string[] = []): ScoreAnalysisState => ({
    kind: 'ready',
    score: { ...tinyScore, warnings },
    bpmDefault: tinyScore.defaultBpm,
    bpmOverride: null,
    engineVersion: null,
});
const analysis: { state: ScoreAnalysisState } = { state: { kind: 'none' } };
const useScoreAnalysis = vi.fn((_docId: string, _enabled: boolean) => ({
    state: analysis.state,
    generate: vi.fn(),
    applyBroadcast: vi.fn(),
}));
vi.mock('@/features/playback/useScoreAnalysis', () => ({
    useScoreAnalysis: (docId: string, enabled: boolean) => useScoreAnalysis(docId, enabled),
}));
/** Release flags (src/lib/features.ts), flipped per test; read at render. */
const flags = vi.hoisted(() => ({
    playalong: false,
    fingering: false,
    printHandwriting: false,
    smartImport: false,
    lessonCall: false,
}));
vi.mock('@/lib/features', () => ({ features: flags }));

const plan = vi.hoisted(() => ({ askedFor: [] as (string | null)[] }));
vi.mock('@/features/billing/useEntitlements', () => ({
    useEntitlements: (userId: string | null) => {
        plan.askedFor.push(userId);
        return { entitlements: userId ? { user_id: userId, tier: 'teacher', source: 'subscription' } : null };
    },
}));

const fetchCallIce = vi.hoisted(() => vi.fn());
vi.mock('@/features/call/callIceApi', () => ({
    fetchCallIce: (...args: unknown[]) => fetchCallIce(...args),
}));

const callChannels = vi.hoisted(() => ({ opened: [] as CallChannelOptions[], send: vi.fn(async () => true) }));
vi.mock('@/sync/callChannel', () => ({
    CallChannel: class {
        constructor(options: CallChannelOptions) {
            callChannels.opened.push(options);
        }
        start = () => Promise.resolve();
        stop = () => undefined;
        setPresence = () => undefined;
        send = callChannels.send;
    },
}));

const DOC_ID = '11111111-2222-4333-8444-555555555555';

const serverDoc = (overrides: Partial<DocumentRow> = {}): DocumentRow => ({
    id: DOC_ID,
    owner_id: 'teacher-1',
    title: 'Nocturne (Chopin)',
    storage_path: `${DOC_ID}/original.pdf`,
    page_count: 2,
    content_rev: 0,
    thumb_rev: null,
    created_at: '2026-08-01T00:00:00Z',
    updated_at: '2026-08-01T00:00:00Z',
    archived_at: null,
    ...overrides,
});

const cachedOpen = (role: 'owner' | 'editor' | 'viewer' = 'owner') => ({
    doc: serverDoc({ owner_id: '', page_count: null, title: 'Nocturne (cached)' }),
    role,
    cachedRole: role,
    bytes: new ArrayBuffer(8),
});

/** A cache row written before the role was stored with it (see loadDocumentBytes). */
const cachedWithoutRole = () => ({ ...cachedOpen('viewer'), cachedRole: null });

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const pdfOfPages = async (pages: number): Promise<ArrayBuffer> => {
    const pdf = await PDFDocument.create();
    for (let page = 0; page < pages; page += 1) {
        pdf.addPage();
    }
    return (await pdf.save()).slice().buffer;
};

const copyOnSharedPdf = async (sharedPath = 'original-doc/original.pdf') => {
    const service = await vi.importActual<typeof DocumentsService>('@/features/library/documentsService');
    const ownPath = `${DOC_ID}/original.pdf`;
    const preserved = await pdfOfPages(2);
    const replacement = await pdfOfPages(3);
    const files = new Map([[sharedPath, preserved]]);
    let row: { storage_path: string; content_rev: number } | null = { storage_path: sharedPath, content_rev: 0 };
    const server = {
        onStorage: (_path: string): Promise<void> | void => undefined,
        replaceOriginalAndRepointCopy: () => {
            files.set(ownPath, preserved);
            files.set(sharedPath, replacement);
            row = { storage_path: ownPath, content_rev: 1 };
        },
        moveCopyOntoNewerOwnPdf: () => {
            files.set(ownPath, replacement);
            row = { storage_path: ownPath, content_rev: 1 };
        },
        revokeAccess: () => {
            row = null;
        },
        fetch: (url: string) => files.get(url.replace(/^signed:/, ''))!.slice(0),
        pageCountHandedToViewer: async () => {
            const data = pdfProps.current!.data;
            const bytes = 'url' in data ? server.fetch(data.url) : data;
            return (await PDFDocument.load(new Uint8Array(bytes))).getPageCount();
        },
    };
    const query = {
        select: () => query,
        eq: () => query,
        maybeSingle: () => Promise.resolve({ data: row, error: null }),
    };
    supabase.client = {
        from: () => query,
        storage: {
            from: () => ({
                download: async (path: string) => {
                    await server.onStorage(path);
                    const file = files.get(path);
                    return file
                        ? { data: new Blob([file]), error: null }
                        : { data: null, error: { message: 'Object not found' } };
                },
                createSignedUrl: async (path: string) => {
                    await server.onStorage(path);
                    return { data: { signedUrl: `signed:${path}` }, error: null };
                },
            }),
        },
    };
    await getDb().pdfCache.clear();
    await getDb().pdfMeta.clear();
    fetchDocument.mockImplementation(async () => row && serverDoc({ ...row, copy_kind: 'student' }));
    loadDocumentSource.mockImplementation(service.loadDocumentSource);
    loadDocumentFile.mockImplementation(service.loadDocumentFile);
    loadDocumentOffline.mockImplementation(service.loadDocumentOffline);
    cacheDocumentBytes.mockImplementation(service.cacheDocumentBytes);
    cacheStreamedDocument.mockImplementation(service.cacheStreamedDocument);
    return server;
};

const RouterPath = () => {
    const location = useLocation();
    return (
        <>
            <span data-testid="pathname">{location.pathname}</span>
            <span data-testid="search">{location.search}</span>
        </>
    );
};

const renderViewer = (entry = `/doc/${DOC_ID}`) =>
    render(
        <MemoryRouter initialEntries={[entry]}>
            <RouterPath />
            <LessonCallProvider>
                <Routes>
                    <Route path="/doc/:documentId" element={<ViewerPage />} />
                    <Route path="/" element={<div>home</div>} />
                    <Route path="/library" element={<div>library</div>} />
                    <Route path="/students" element={<div>roster</div>} />
                    <Route path="/students/:studentId" element={<Link to={`/doc/${DOC_ID}`}>Open score</Link>} />
                    <Route path="/student" element={<StudentLoginStub />} />
                </Routes>
            </LessonCallProvider>
        </MemoryRouter>,
    );

/** Stands in for the student sign-in page, showing what it was told. */
const StudentLoginStub = () => {
    const state = useLocation().state as {
        signedOutByTeacher?: boolean;
        keptChanges?: number;
        accountDeleted?: boolean;
        discardedChanges?: number;
    } | null;
    return (
        <div>
            {`student login: teacher ${String(state?.signedOutByTeacher)}, kept ${String(state?.keptChanges)}`}
            {state?.accountDeleted ? `, deleted, discarded ${String(state.discardedChanges)}` : null}
        </div>
    );
};

const viewport = () => screen.getByTestId('pdf-viewport');

beforeEach(() => {
    vi.clearAllMocks();
    analysis.state = { kind: 'none' };
    SESSION.user.is_anonymous = false;
    sessionKind.userType = null;
    viewportSync.current = undefined;
    viewportConnection.current = undefined;
    purgeLocalDocument.mockResolvedValue(undefined);
    fetchSeatReadOnly.mockResolvedValue(false);
    removeCachedLibraryDocument.mockResolvedValue(undefined);
    signOutKeepingChanges.mockResolvedValue(2);
    signOutDeletedAccount.mockResolvedValue(2);
    fetchSignInStillValid.mockResolvedValue(true);
    fetchAccountDeleted.mockResolvedValue(false);
    fetchMyRosterProfile.mockResolvedValue({
        id: 'r-self',
        teacher_id: 'owner',
        student_user_id: SESSION.user.id,
        archived_at: null,
    });
    findRosterStudent.mockImplementation(async (id: string) =>
        id === 'r-leo'
            ? { id, teacher_id: SESSION.user.id, student_user_id: 'u-leo', display_name: 'Leo Park', archived_at: null }
            : null,
    );
    flags.playalong = false;
    flags.smartImport = false;
    flags.lessonCall = false;
    plan.askedFor = [];
    callChannels.opened = [];
    fetchCallIce.mockResolvedValue({
        ok: true,
        iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
        ttlSeconds: 3600,
        relay: false,
    });
    storeReady.enabled = false;
    storeReady.store = storeReady.stub;
    pdfProps.current = null;
    supabase.client = null;
    loadDocumentFile.mockImplementation(async (doc: DocumentRow) => ({ doc, bytes: new ArrayBuffer(16) }));
    loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({ doc, bytes: new ArrayBuffer(16) }));
    cacheDocumentBytes.mockResolvedValue(undefined);
    ensureDocumentPageCount.mockImplementation(async (doc: DocumentRow) => doc);
    fetchMyRole.mockResolvedValue('owner');
    fetchCopyIndex.mockResolvedValue(buildCopyIndex([], [], []));
    fetchCopyStudent.mockResolvedValue(null);
    prefetchScoreUrl.mockImplementation((docId: string) => ({
        path: `${docId}/original.pdf`,
        url: Promise.resolve(null),
    }));
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    resetInkRecoveryForTests();
    performance.clearMarks();
});

describe('CloudViewer warm open', () => {
    it('drops the cached paint when the server answers that the score is not visible', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen());
        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);

        renderViewer();

        expect(await screen.findByText(/access was revoked/)).toBeInTheDocument();
        expect(screen.queryByTestId('pdf-viewport')).not.toBeInTheDocument();
        expect(screen.queryByText('Nocturne (cached)')).not.toBeInTheDocument();
        // This account's cached copy goes with it.
        await waitFor(() => expect(purgeLocalDocument).toHaveBeenCalledWith(DOC_ID));
        expect(removeCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', DOC_ID);
    });

    it('keeps the cached score, no longer provisional, when the server cannot be reached', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen());
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        expect(screen.getByText('Nocturne (cached)')).toBeInTheDocument();
        expect(screen.queryByText(/access was revoked/)).not.toBeInTheDocument();
    });

    it('stays read-only while confirm hangs when the cache stored no role', async () => {
        loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
        fetchDocument.mockReturnValue(new Promise(() => undefined));
        fetchMyRole.mockReturnValue(new Promise(() => undefined));

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(viewport()).toHaveAttribute('data-sync', 'off');
        // Not syncing, but whose queued marks to draw is known all the same.
        expect(viewport()).toHaveAttribute('data-author', 'teacher-1');
        expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('share-export-menu')).not.toBeInTheDocument();
        expect(screen.queryByTestId('import-scan-button')).not.toBeInTheDocument();

        vi.useFakeTimers();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });
        expect(viewport()).toHaveAttribute('data-readonly', 'true');
        expect(viewport()).toHaveAttribute('data-sync', 'off');
    });

    it('paints read-only without sync until a role is confirmed when none was stored', async () => {
        loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
        const docRequest = deferred<DocumentRow | null>();
        const roleRequest = deferred<'owner'>();
        fetchDocument.mockReturnValue(docRequest.promise);
        fetchMyRole.mockReturnValue(roleRequest.promise);

        renderViewer();

        await waitFor(() => expect(screen.getByTestId('pdf-viewport')).toBeInTheDocument());
        expect(viewport()).toHaveAttribute('data-readonly', 'true');
        expect(viewport()).toHaveAttribute('data-sync', 'off');
        expect(screen.getByText('view only')).toBeInTheDocument();

        docRequest.resolve(serverDoc());
        roleRequest.resolve('owner');

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        await waitFor(() => expect(screen.getByText('Nocturne (Chopin)')).toBeInTheDocument());
        expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
        expect(screen.getByTestId('share-export-menu')).toBeInTheDocument();
    });

    it('marks the viewer mounting before it paints from the cache and confirms', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen());
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() =>
            expect(perfReport().map((row) => row.mark)).toEqual([
                'viewer-mount',
                'viewer-cache-paint',
                'viewer-confirmed',
            ]),
        );
    });

    it('confirms the warm paint against the fresh archive flag, not the cached one', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen());
        fetchDocument.mockResolvedValue(serverDoc({ archived_at: '2026-08-30T00:00:00Z' }));
        fetchMyRole.mockResolvedValue('owner');

        renderViewer();

        await waitFor(() => expect(screen.getByText('Archived')).toBeInTheDocument());
        expect(viewport()).toHaveAttribute('data-readonly', 'true');
    });

    it('shows the IMSLP source to a view-only member, carried onto a warm paint even if the bytes reload fails', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('viewer'));
        fetchMyRole.mockResolvedValue('viewer');
        fetchDocument.mockResolvedValue(
            serverDoc({
                source_url: 'https://imslp.org/wiki/Nocturnes%2C_Op.9_(Chopin%2C_Fr%C3%A9d%C3%A9ric)',
                source_filename: 'nocturnes.pdf',
                source_license: 'Creative Commons Attribution 4.0',
                source_attribution: {
                    source: 'imslp',
                    work: 'Nocturnes, Op.9 (Chopin, Frédéric)',
                    composer: 'Chopin, Frédéric',
                    editor: 'A. Engraver',
                    arranger: null,
                    publisher: null,
                    year: null,
                },
            }),
        );
        loadDocumentSource.mockRejectedValue(new Error('offline'));

        renderViewer();

        await userEvent.click(await screen.findByRole('button', { name: 'Source' }));
        expect(await screen.findByRole('dialog', { name: 'About this score' })).toHaveTextContent('A. Engraver');
    });

    it('goes back to the student from a cached student copy whose bytes fall back to the cache', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('owner'));
        fetchDocument.mockResolvedValue(serverDoc({ copy_kind: 'student', copy_of: 'orig-1' }));
        fetchMyRole.mockResolvedValue('owner');
        loadDocumentSource.mockRejectedValue(new Error('offline'));
        fetchCopyStudent.mockResolvedValue({ studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' });

        renderViewer();

        expect(await screen.findByRole('link', { name: 'Back to Leo Park' })).toHaveAttribute(
            'href',
            '/students/r-leo',
        );
        expect(fetchCopyStudent).toHaveBeenCalledWith(DOC_ID);
        expect(screen.queryByRole('link', { name: 'Back to library' })).not.toBeInTheDocument();
    });

    it('offers no Source control for an uploaded score', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(viewport()).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Source' })).not.toBeInTheDocument();
    });

    it('hands the warm paint’s buffer to the bytes load and never prefetches over it', async () => {
        const cached = cachedOpen();
        loadDocumentOffline.mockResolvedValue(cached);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(loadDocumentSource).toHaveBeenCalled());
        expect(prefetchScoreUrl).toHaveBeenCalledWith(DOC_ID);
        const [, options] = loadDocumentSource.mock.calls[0] as [
            DocumentRow,
            { preloaded?: { bytes: ArrayBuffer }; prefetch?: unknown },
        ];
        expect(options.preloaded?.bytes).toBe(cached.bytes);
        expect(options.prefetch).toBeUndefined();
    });

    it('mints the score URL alongside the row on a cold open', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(loadDocumentSource).toHaveBeenCalled());
        expect(prefetchScoreUrl).toHaveBeenCalledWith(DOC_ID);
        const [, options] = loadDocumentSource.mock.calls[0] as [DocumentRow, { prefetch?: { path: string } }];
        expect(options.prefetch?.path).toBe(`${DOC_ID}/original.pdf`);
    });

    it('starts the pdf.js worker while the score is still being looked up', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockReturnValue(new Promise(() => undefined));

        renderViewer();

        await waitFor(() => expect(warmPdfWorker).toHaveBeenCalledTimes(1));
        expect(loadDocumentSource).not.toHaveBeenCalled();
    });

    it('streams a first open, then caches the whole file under the confirmed role when it lands', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: 'https://storage.example/signed/original.pdf',
        }));

        renderViewer();

        // Page 1 renders from the URL; nothing waits for the download.
        await waitFor(() => expect(pdfProps.current?.data).toMatchObject({ url: expect.stringContaining('signed') }));
        const stream = pdfProps.current!.data as { url: string };
        expect(viewport()).toHaveAttribute('data-readonly', 'false');
        expect(cacheDocumentBytes).not.toHaveBeenCalled();

        const bytes = new ArrayBuffer(32);
        act(() => pdfProps.current!.onStreamComplete!(stream, bytes, Promise.resolve(3)));

        expect(cacheDocumentBytes).toHaveBeenCalledWith(
            expect.objectContaining({ id: DOC_ID }),
            bytes,
            expect.objectContaining({ userId: 'teacher-1', role: 'owner' }),
        );
        // Same source: the finished download does not reload the document.
        expect(pdfProps.current!.data).toBe(stream);
    });

    it('persists the viewer count without reparsing the downloaded score', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ page_count: null }));
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: 'https://storage.example/signed',
        }));
        renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('url'));
        const stream = pdfProps.current!.data as { url: string };
        const bytes = new ArrayBuffer(64);
        let parsed = (_n: number) => {};
        const count = new Promise<number>((resolve) => {
            parsed = resolve;
        });
        act(() => pdfProps.current!.onStreamComplete!(stream, bytes, count));
        expect(cacheDocumentBytes).toHaveBeenCalled();
        expect(ensureDocumentPageCount).not.toHaveBeenCalled();
        await act(async () => {
            parsed(15);
            await count;
        });
        expect(ensureDocumentPageCount).toHaveBeenCalledWith(expect.objectContaining({ id: DOC_ID }), bytes, 15);
        expect(ensureDocumentPageCount).toHaveBeenCalledTimes(1);
    });

    it('still caches a first open left before its download ended', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: 'https://storage.example/signed/original.pdf',
        }));

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        const stream = pdfProps.current!.data as { url: string };
        const download = { complete: new Promise<ArrayBuffer>(() => undefined), abort: vi.fn() };
        // PdfProvider closing mid-download hands it over rather than aborting it.
        pdfProps.current!.onStreamAbandoned!(stream, download);

        expect(cacheStreamedDocument).toHaveBeenCalledWith(
            expect.objectContaining({ id: DOC_ID }),
            download,
            expect.objectContaining({ userId: 'teacher-1', role: 'owner' }),
        );
        expect(download.abort).not.toHaveBeenCalled();
    });

    it('keeps the editable first-open of a copy on its own 2-page PDF when the original is replaced mid-open', async () => {
        const server = await copyOnSharedPdf();
        server.onStorage = server.replaceOriginalAndRepointCopy;
        loadDocumentOffline.mockResolvedValue(null);

        renderViewer();

        await waitFor(() => expect(pdfProps.current).not.toBeNull());
        const data = pdfProps.current!.data;
        if ('url' in data) {
            act(() => pdfProps.current!.onStreamComplete!(data, server.fetch(data.url), Promise.resolve(3)));
        }
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        expect({
            viewportPages: await server.pageCountHandedToViewer(),
            readonly: viewport().getAttribute('data-readonly'),
        }).toEqual({ viewportPages: 2, readonly: 'false' });
    });

    describe('a copy streaming from its original’s PDF', () => {
        /** Opens the copy as a stream; `bytes` is the file its response was fixed to. */
        const openStreaming = async () => {
            const server = await copyOnSharedPdf();
            vi.stubGlobal(
                'fetch',
                vi.fn(async (url: string) => {
                    const file = server.fetch(url);
                    return new Response(new ReadableStream(), {
                        headers: { 'Content-Length': String(file.byteLength) },
                    });
                }),
            );
            const view = renderViewer();
            await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('claimDownload'));
            const props = pdfProps.current!;
            const stream = props.data as { url: string };
            return { server, view, props, stream, bytes: server.fetch(stream.url) };
        };
        afterEach(() => {
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        });

        it('reopens from the copy’s own PDF when the original was replaced by the time the stream ends', async () => {
            const { server, props, stream, bytes } = await openStreaming();
            server.replaceOriginalAndRepointCopy();

            act(() => props.onStreamComplete!(stream, bytes, Promise.resolve(2)));

            await waitFor(() => expect(pdfProps.current?.data).toBeInstanceOf(ArrayBuffer));
            expect(await server.pageCountHandedToViewer()).toBe(2);
            expect(await getDb().pdfMeta.get(DOC_ID)).toMatchObject({
                contentRev: 1,
                storagePath: `${DOC_ID}/original.pdf`,
                myRole: 'owner',
            });
        });

        it('closes the score, and keeps nothing, when access was revoked by the time the stream ends', async () => {
            const { server, props, stream, bytes } = await openStreaming();
            server.revokeAccess();

            act(() => props.onStreamComplete!(stream, bytes, Promise.resolve(2)));

            expect(await screen.findByText(/no longer available to you/)).toBeInTheDocument();
            expect(screen.queryByTestId('pdf-provider')).not.toBeInTheDocument();
            expect(await getDb().pdfMeta.get(DOC_ID)).toBeUndefined();
        });

        it('keeps the copy’s own PDF for offline when closed mid-stream while the original is replaced', async () => {
            const { server, view, props, stream, bytes } = await openStreaming();
            server.replaceOriginalAndRepointCopy();
            view.unmount();
            props.onStreamAbandoned!(stream, { complete: Promise.resolve(bytes), abort: vi.fn() });
            await waitFor(async () => expect(await getDb().pdfMeta.get(DOC_ID)).toMatchObject({ contentRev: 1 }));

            pdfProps.current = null;
            vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
            fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
            fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
            renderViewer();
            await waitFor(() => expect(pdfProps.current?.data).not.toHaveProperty('url'));
            expect(await server.pageCountHandedToViewer()).toBe(2);
        });
    });

    it('downloads the file whole when the stream fails', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: 'https://storage.example/signed/original.pdf',
        }));
        const whole = new ArrayBuffer(24);
        loadDocumentFile.mockImplementation(async (doc: DocumentRow) => ({ doc, bytes: whole }));

        renderViewer();

        await waitFor(() => expect(pdfProps.current?.data).toMatchObject({ url: expect.any(String) }));
        const stream = pdfProps.current!.data as { url: string };
        act(() => pdfProps.current!.onStreamError!(stream, new TypeError('network error')));

        await waitFor(() => expect(pdfProps.current?.data).toBe(whole));
        expect(loadDocumentFile).toHaveBeenCalledWith(
            expect.objectContaining({ id: DOC_ID }),
            expect.objectContaining({ userId: 'teacher-1', role: 'owner' }),
        );
    });

    it('says the score could not be reached when the stream and the whole download both fail', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: 'https://storage.example/signed/original.pdf',
        }));
        loadDocumentFile.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();

        await waitFor(() => expect(pdfProps.current?.data).toMatchObject({ url: expect.any(String) }));
        act(() => pdfProps.current!.onStreamError!(pdfProps.current!.data as { url: string }, new TypeError('x')));

        expect(await screen.findByText(/Couldn’t reach Cleffy to open this score/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('reports a cold open that finds nothing on the server without a fallback', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);

        renderViewer();

        expect(await screen.findByText(/access was revoked/)).toBeInTheDocument();
        expect(screen.queryByTestId('pdf-viewport')).not.toBeInTheDocument();
    });

    it('drops the cached paint when the document is gone even if the role request rejects', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen());
        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockRejectedValue(new Error('Could not load membership: JWT expired'));

        renderViewer();

        expect(await screen.findByText(/access was revoked/)).toBeInTheDocument();
        expect(screen.queryByTestId('pdf-viewport')).not.toBeInTheDocument();
        expect(screen.queryByText('Nocturne (cached)')).not.toBeInTheDocument();
    });

    it('ships no play-along with the feature switched off: no control, no analysis, no broadcasts', async () => {
        // A ready analysis on the server must not surface either — the flag, not
        // the analysis state, decides whether the feature exists in this build.
        analysis.state = readyAnalysis();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(screen.queryByRole('button', { name: 'Play-along' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
        expect(viewport()).toHaveAttribute('data-playback', 'off');
        expect(viewport()).toHaveAttribute('data-analysis-broadcasts', 'off');
        expect(screen.queryByRole('button', { name: 'Studio' })).not.toBeInTheDocument();
        expect(studioImports).not.toHaveBeenCalled();
        // Disabled analysis is what keeps status reads, polling and OMR runs off.
        expect(useScoreAnalysis).toHaveBeenCalled();
        expect(useScoreAnalysis.mock.calls.every(([, enabled]) => enabled === false)).toBe(true);
    });

    it('keeps the play-along panel and playhead hidden until asked for, and pauses on close', async () => {
        flags.playalong = true;
        analysis.state = readyAnalysis();
        const pause = vi.spyOn(PlaybackEngine.prototype, 'pause');
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
        expect(viewport()).toHaveAttribute('data-playback', 'off');

        const toggle = screen.getByRole('button', { name: 'Play-along' });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(viewport()).toHaveAttribute('data-analysis-broadcasts', 'on');
        expect(useScoreAnalysis).toHaveBeenLastCalledWith(DOC_ID, true);
        await user.click(toggle);
        // The transport is a lazy chunk, fetched on first open.
        expect(await screen.findByRole('button', { name: 'Play' })).toBeInTheDocument();
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(viewport()).toHaveAttribute('data-playback', 'on');
        expect(pause).not.toHaveBeenCalled();

        await user.click(toggle);
        expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
        expect(viewport()).toHaveAttribute('data-playback', 'off');
        expect(pause).toHaveBeenCalledTimes(1);
        pause.mockRestore();
    });

    describe('Studio', () => {
        beforeEach(() => {
            flags.playalong = true;
            analysis.state = readyAnalysis(['meter_suspect']);
            loadDocumentOffline.mockResolvedValue(null);
            fetchDocument.mockResolvedValue(serverDoc());
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    observe() {}
                    disconnect() {}
                },
            );
        });

        afterEach(() => {
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
        });

        const button = (name: string) => screen.getByRole('button', { name });
        const openTransport = async () => {
            const user = userEvent.setup();
            const view = renderViewer();
            await user.click(await screen.findByRole('button', { name: 'Play-along' }));
            await screen.findByRole('button', { name: 'Play' });
            return { user, view };
        };

        it('shares review approval with the score and resets it for a new analysis', async () => {
            const play = vi.spyOn(PlaybackEngine.prototype, 'play').mockResolvedValue();
            const { user } = await openTransport();
            expect(button('Play')).toBeDisabled();
            expect(studioImports).not.toHaveBeenCalled();
            await user.click(button('Studio'));
            const studio = await screen.findByRole('region', { name: 'Studio' });
            expect(studio).toHaveTextContent('Nocturne (Chopin)');
            expect(studio.closest('[inert]')).toBeNull();
            expect(viewport().closest('[inert]')).not.toBeNull();
            expect(viewport()).toHaveAttribute('data-readonly', 'true');
            expect(viewport()).toHaveAttribute('data-playback', 'off');
            expect(button('Play')).toBeDisabled();
            await user.click(button('Play'));
            expect(play).not.toHaveBeenCalled();

            await user.click(button('Preview anyway'));
            await user.click(button('Play'));
            expect(play).toHaveBeenCalledTimes(1);
            await user.keyboard('{Escape}');
            expect(button('Studio')).toHaveFocus();
            expect(button('Play')).toBeEnabled();
            expect(viewport()).toHaveAttribute('data-playback', 'on');
            expect(viewport()).toHaveAttribute('data-readonly', 'false');

            analysis.state = readyAnalysis(['meter_suspect']);
            await user.click(button('Studio'));
            expect(button('Play')).toBeDisabled();
            await user.click(button('Back to score'));
            expect(button('Play')).toBeDisabled();
            await user.click(button('Preview anyway'));
            await user.click(button('Studio'));
            expect(button('Play')).toBeEnabled();
        });

        it('keeps one engine across Studio and destroys it with the viewer', async () => {
            const destroy = vi.spyOn(PlaybackEngine.prototype, 'destroy');
            const pause = vi.spyOn(PlaybackEngine.prototype, 'pause');
            const { user, view } = await openTransport();
            await user.click(button('Next measure'));
            await user.click(button('Studio'));
            expect(await screen.findByRole('slider', { name: 'Seek position' })).toHaveValue('480');
            await user.click(button('Back to score'));
            expect(pause).not.toHaveBeenCalled();
            await user.click(button('Studio'));
            await user.click(button('Play-along'));
            expect(screen.queryByRole('region', { name: 'Studio' })).not.toBeInTheDocument();
            expect(pause).toHaveBeenCalledTimes(1);
            await user.click(button('Play-along'));
            vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
            await user.click(button('Studio'));
            expect(vi.getTimerCount()).toBeGreaterThan(0);
            expect(destroy).not.toHaveBeenCalled();
            view.unmount();
            expect(destroy).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0);
        });
    });

    it('offers no play-along control when analysis is unavailable', async () => {
        flags.playalong = true;
        analysis.state = { kind: 'unavailable' };
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(screen.queryByRole('button', { name: 'Play-along' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
    });

    it('stays read-only when confirm fails with a PostgREST error and no role was stored', async () => {
        loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
        fetchDocument.mockRejectedValue(new Error('Could not load document: JWT expired'));
        fetchMyRole.mockRejectedValue(new Error('Could not load membership: JWT expired'));

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(viewport()).toHaveAttribute('data-sync', 'off');
        expect(screen.getByText('Nocturne (cached)')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('share-export-menu')).not.toBeInTheDocument();
    });
});

describe('CloudViewer stored role and reconnects', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('edits and syncs at once under the stored role while the server is still being asked', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('owner'));
        fetchDocument.mockReturnValue(new Promise(() => undefined));
        fetchMyRole.mockReturnValue(new Promise(() => undefined));

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        expect(screen.queryByText('view only')).not.toBeInTheDocument();
        // Owner chrome still waits for the server's answer.
        expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('share-export-menu')).not.toBeInTheDocument();
        expect(screen.queryByTestId('import-scan-button')).not.toBeInTheDocument();
    });

    it('keeps the stored role in use when the confirm fails with a PostgREST error', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('editor'));
        fetchDocument.mockRejectedValue(new Error('Could not load document: JWT expired'));
        fetchMyRole.mockRejectedValue(new Error('Could not load membership: JWT expired'));

        renderViewer();

        await waitFor(() => expect(fetchMyRole).toHaveBeenCalled());
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        expect(screen.queryByTestId('share-export-menu')).not.toBeInTheDocument();
    });

    it('downgrades, and says so, when the server lowered the stored role', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('editor'));
        const roleRequest = deferred<'viewer'>();
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockReturnValue(roleRequest.promise);

        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));

        roleRequest.resolve('viewer');

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(screen.getByText('Your access changed: you can now only view this score.')).toBeInTheDocument();
    });

    it('stores the confirmed role with the bytes of a first open', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');

        renderViewer();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(loadDocumentSource).toHaveBeenCalledWith(
            expect.objectContaining({ id: DOC_ID }),
            expect.objectContaining({ userId: 'teacher-1', role: 'owner' }),
        );
    });

    it('asks the server again on reconnect, then edits and syncs what was queued offline', async () => {
        // A device whose cache never stored a role, opened offline.
        const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();

        await waitFor(() => expect(fetchMyRole).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(viewport()).toHaveAttribute('data-sync', 'off');
        // Not a "Syncing…" that never ends: there is no network to sync over.
        expect(screen.getByTitle('Offline — changes saved on this device')).toBeInTheDocument();

        onLine.mockReturnValue(true);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        // Same bytes on screen: the re-check does not reload the PDF from the cache.
        expect(loadDocumentOffline).toHaveBeenCalledTimes(1);
    });

    it('re-verifies a stored role used offline once back online, and downgrades if it changed', async () => {
        const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        loadDocumentOffline.mockResolvedValue(cachedOpen('editor'));
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();
        await waitFor(() => expect(fetchMyRole).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));

        onLine.mockReturnValue(true);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockResolvedValue('viewer');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(screen.getByText('Your access changed: you can now only view this score.')).toBeInTheDocument();
    });

    it('reopens offline on the copy’s own PDF after closing a stream during a reconnect that repointed the copy', async () => {
        const server = await copyOnSharedPdf();
        const onLine = vi.spyOn(navigator, 'onLine', 'get');
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        const { unmount } = renderViewer();
        await waitFor(() => expect(pdfProps.current).not.toBeNull());
        server.replaceOriginalAndRepointCopy();
        server.onStorage = () => new Promise<void>(() => undefined);
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        await waitFor(() => expect(fetchMyRole).toHaveBeenCalledTimes(2));
        await act(async () => undefined);
        unmount();

        const left = pdfProps.current!;
        if ('url' in left.data) {
            left.onStreamAbandoned!(left.data, {
                complete: Promise.resolve(server.fetch(left.data.url)),
                abort: vi.fn(),
            });
            await waitFor(async () => expect(await getDb().pdfMeta.get(DOC_ID)).toBeDefined());
        }

        pdfProps.current = null;
        onLine.mockReturnValue(false);
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
        renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).not.toHaveProperty('url'));

        expect(await server.pageCountHandedToViewer()).toBe(2);
    });

    it('reopens offline on the copy’s newer own PDF after leaving an old immutable IMSLP stream mid-download', async () => {
        const server = await copyOnSharedPdf(`00000000-0000-0000-0000-000000000000/${'c'.repeat(64)}.pdf`);
        const onLine = vi.spyOn(navigator, 'onLine', 'get');

        const first = renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('url'));
        const old = pdfProps.current!;
        first.unmount();
        const oldDownload = deferred<ArrayBuffer>();
        if ('url' in old.data) {
            old.onStreamAbandoned!(old.data, { complete: oldDownload.promise, abort: vi.fn() });
        }

        server.moveCopyOntoNewerOwnPdf();
        pdfProps.current = null;
        const second = renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('url'));
        const current = pdfProps.current!;
        const stream = current.data;
        if ('url' in stream) {
            act(() => current.onStreamComplete!(stream, server.fetch(stream.url), Promise.resolve(3)));
        }
        await waitFor(async () => expect((await getDb().pdfMeta.get(DOC_ID))?.contentRev).toBe(1));
        second.unmount();

        if ('url' in old.data) {
            oldDownload.resolve(server.fetch(old.data.url));
        }
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });

        pdfProps.current = null;
        onLine.mockReturnValue(false);
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
        renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).not.toHaveProperty('url'));
        const offline = await getDb().pdfMeta.get(DOC_ID);

        expect({
            pages: await server.pageCountHandedToViewer(),
            rev: offline?.contentRev,
            path: offline?.storagePath,
        }).toEqual({ pages: 3, rev: 1, path: `${DOC_ID}/original.pdf` });
    });

    it.each(['completed', 'abandoned'] as const)(
        'retains the private PDF a held IMSLP row moved onto before the open confirmed (stream %s)',
        async (end) => {
            const server = await copyOnSharedPdf(`00000000-0000-0000-0000-000000000000/${'d'.repeat(64)}.pdf`);
            const onLine = vi.spyOn(navigator, 'onLine', 'get');
            const role = deferred<string>();
            fetchMyRole.mockReturnValueOnce(role.promise);

            const { unmount } = renderViewer();
            await waitFor(() => expect(fetchMyRole).toHaveBeenCalled());
            server.moveCopyOntoNewerOwnPdf();
            role.resolve('owner');
            await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('url'));
            const opened = pdfProps.current!;
            const stream = opened.data;
            const onlinePages = await server.pageCountHandedToViewer();
            if ('url' in stream) {
                if (end === 'completed') {
                    act(() => opened.onStreamComplete!(stream, server.fetch(stream.url), Promise.resolve(3)));
                } else {
                    unmount();
                    opened.onStreamAbandoned!(stream, {
                        complete: Promise.resolve(server.fetch(stream.url)),
                        abort: vi.fn(),
                    });
                }
            }
            await waitFor(async () => expect(await getDb().pdfMeta.get(DOC_ID)).toBeDefined()).catch(() => undefined);
            const stamp = await getDb().pdfMeta.get(DOC_ID);
            if (end === 'completed') {
                unmount();
            }

            pdfProps.current = null;
            onLine.mockReturnValue(false);
            fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
            fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
            renderViewer();
            await waitFor(() =>
                expect(pdfProps.current?.data ?? screen.queryByText(/isn’t saved on this device/)).toBeTruthy(),
            );

            expect({
                onlinePages,
                stamp: { path: stamp?.storagePath, rev: stamp?.contentRev },
                offlinePages: pdfProps.current ? await server.pageCountHandedToViewer() : 'score not saved',
            }).toEqual({
                onlinePages: 3,
                stamp: { path: `${DOC_ID}/original.pdf`, rev: 1 },
                offlinePages: 3,
            });
        },
    );

    it('recovers the moved PDF after a temporary storage failure during warm open', async () => {
        const sharedPath = `00000000-0000-0000-0000-000000000000/${'e'.repeat(64)}.pdf`;
        const server = await copyOnSharedPdf(sharedPath);
        const service = await vi.importActual<typeof DocumentsService>('@/features/library/documentsService');
        await service.cacheDocumentBytes(
            serverDoc({ storage_path: sharedPath, content_rev: 0, copy_kind: 'student' }),
            await pdfOfPages(2),
            { userId: 'user-1', role: 'owner' },
        );
        const client = supabase.client as { storage: unknown };
        const storage = client.storage;
        const storageDown = async () => ({ data: null, error: { message: 'Failed to fetch' } });
        const role = deferred<string>();
        fetchMyRole.mockReturnValueOnce(role.promise);

        renderViewer();
        await waitFor(() => expect(fetchMyRole).toHaveBeenCalled());
        server.moveCopyOntoNewerOwnPdf();
        client.storage = { from: () => ({ download: storageDown, createSignedUrl: storageDown }) };
        role.reject(new TypeError('Failed to fetch'));
        await waitFor(() => expect(ensureDocumentPageCount).toHaveBeenCalled());
        const fallbackPages = await server.pageCountHandedToViewer();

        client.storage = storage;
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        await waitFor(() => expect(loadDocumentSource).toHaveBeenCalledTimes(2));
        await waitFor(async () => expect(await server.pageCountHandedToViewer()).toBe(3));

        expect(fallbackPages).toBe(2);
    });

    it("keeps a failed stream's stale fallback at its own revision through a reconnect", async () => {
        const sharedPath = `00000000-0000-0000-0000-000000000000/${'f'.repeat(64)}.pdf`;
        const server = await copyOnSharedPdf(sharedPath);
        const service = await vi.importActual<typeof DocumentsService>('@/features/library/documentsService');
        await service.cacheDocumentBytes(
            serverDoc({ storage_path: sharedPath, content_rev: 0, copy_kind: 'student' }),
            await pdfOfPages(2),
            { userId: 'user-1', role: 'owner' },
        );
        const client = supabase.client as { storage: { from: () => object } };
        const storage = client.storage;
        const role = deferred<string>();
        fetchMyRole.mockReturnValueOnce(role.promise);

        renderViewer();
        await waitFor(() => expect(fetchMyRole).toHaveBeenCalled());
        server.moveCopyOntoNewerOwnPdf();
        role.reject(new TypeError('Failed to fetch'));
        await waitFor(() => expect(pdfProps.current?.data).toHaveProperty('url'));
        const stream = pdfProps.current!.data as { url: string };
        client.storage = {
            from: () => ({
                ...storage.from(),
                download: async () => ({ data: null, error: { message: 'Failed to fetch' } }),
            }),
        };
        act(() => pdfProps.current!.onStreamError!(stream, new TypeError('network error')));
        await waitFor(() => expect(pdfProps.current?.data).not.toHaveProperty('url'));
        const fallbackPages = await server.pageCountHandedToViewer();

        client.storage = storage;
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        await waitFor(() => expect(loadDocumentSource).toHaveBeenCalledTimes(2));
        await waitFor(async () => expect(await server.pageCountHandedToViewer()).toBe(3)).catch(() => undefined);

        expect({
            fallbackPages,
            preloadRevision: loadDocumentSource.mock.calls[1]![1].preloaded?.contentRev,
            shownPages: await server.pageCountHandedToViewer(),
        }).toEqual({ fallbackPages: 2, preloadRevision: 0, shownPages: 3 });
    });

    it('keeps a stream left mid-download stamped with the file it reads after a reconnect moved the row', async () => {
        const streamPath = `${DOC_ID}/original.pdf`;
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ storage_path: streamPath }));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({
            doc,
            url: `https://storage.example/signed/${streamPath}`,
        }));

        const { unmount } = renderViewer();
        await waitFor(() => expect(pdfProps.current?.data).toMatchObject({ url: expect.any(String) }));
        const stream = pdfProps.current!.data as { url: string };

        fetchDocument.mockResolvedValue(serverDoc({ storage_path: `${DOC_ID}/moved.pdf` }));
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        await waitFor(() => expect(fetchMyRole).toHaveBeenCalledTimes(2));
        await act(async () => undefined);
        unmount();

        const download = { complete: new Promise<ArrayBuffer>(() => undefined), abort: vi.fn() };
        pdfProps.current!.onStreamAbandoned!(stream, download);

        expect(cacheStreamedDocument).toHaveBeenCalledWith(
            expect.objectContaining({ storage_path: streamPath }),
            download,
            expect.anything(),
        );
    });

    it('does not ask again on reconnect once the server has confirmed', async () => {
        loadDocumentOffline.mockResolvedValue(cachedOpen('owner'));
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');

        renderViewer();
        await waitFor(() => expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument());

        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });
        expect(fetchMyRole).toHaveBeenCalledTimes(1);
    });

    it('explains a first open with no network, and opens on reconnect', async () => {
        const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();

        expect(
            await screen.findByText(/You’re offline, and this score isn’t saved on this device yet/),
        ).toBeInTheDocument();
        expect(screen.queryByText(/TypeError|Failed to fetch/)).not.toBeInTheDocument();

        onLine.mockReturnValue(true);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            window.dispatchEvent(new Event('online'));
        });

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
    });
});

describe('CloudViewer when the server cannot be reached while online', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('does not claim a first open is offline when the browser is online, and offers to try again', async () => {
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        // DNS, an ad-blocker, an outage without CORS headers: no 'online' event will come.
        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));

        renderViewer();

        expect(await screen.findByText(/Couldn’t reach Cleffy to open this score/)).toBeInTheDocument();
        expect(screen.queryByText(/You’re offline/)).not.toBeInTheDocument();

        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        await user.click(screen.getByRole('button', { name: 'Try again' }));

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
    });

    it('shows a server failure on a first open without its raw text, with Try again', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockRejectedValue(new Error('Could not load document: 500 upstream'));
        fetchMyRole.mockRejectedValue(new Error('Could not load membership: 500 upstream'));

        renderViewer();

        expect(await screen.findByText('Couldn’t open this score. Try again in a moment.')).toBeInTheDocument();
        expect(screen.queryByText(/500 upstream/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    });

    it('says it is waiting for the server, not syncing, and asks again by itself', async () => {
        const setTimeoutSpy = vi.spyOn(window, 'setTimeout');
        loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
        fetchDocument.mockRejectedValue(new Error('Could not load document: JWT expired'));
        fetchMyRole.mockRejectedValue(new Error('Could not load membership: JWT expired'));

        renderViewer();

        await waitFor(() =>
            expect(
                screen.getByTitle('Waiting for the server to confirm this score — asking again shortly.'),
            ).toBeInTheDocument(),
        );
        expect(screen.queryByText('Syncing…', { selector: '[data-swap-active]' })).not.toBeInTheDocument();

        // The retry is armed by a passive effect, which React may flush in a
        // later task than the commit that showed the title.
        let retry: (typeof setTimeoutSpy.mock.calls)[number] | undefined;
        await waitFor(() => {
            retry = setTimeoutSpy.mock.calls.find(([, ms]) => ms === 5000);
            expect(retry).toBeDefined();
        });
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        await act(async () => {
            (retry![0] as () => void)();
        });

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(viewport()).toHaveAttribute('data-sync', 'on');
    });
});

describe('SyncDot', () => {
    const activeDot = () => document.querySelector('[data-sync-dot][data-active]');
    const activeLabel = () => document.querySelector('[data-swap-active]')?.textContent;

    afterEach(() => {
        vi.useRealTimers();
    });

    it('keeps no room for inactive words at any width, so the desktop header stays one row', () => {
        render(<SyncDot status="synced" />);
        const label = document.querySelector('.swap-label')!;
        expect(label).toHaveClass('[&>:not([data-swap-active])]:hidden');
        expect(label.className).not.toMatch(/\b(max-)?(sm|md|lg|xl):\[&>:not/);
        expect(activeLabel()).toBe('Synced');
    });

    it('shows a retryable failure calmly and keeps red for errors', () => {
        const { rerender } = render(<SyncDot status="retrying" />);
        expect(activeLabel()).toBe('Retrying…');
        expect(activeDot()).not.toHaveClass('bg-red-500');

        rerender(<SyncDot status="error" />);
        expect(activeDot()).toHaveClass('bg-red-500');
    });

    it('words a delay without claiming the server was unreachable, or that it will recover by itself', () => {
        const { rerender } = render(<SyncDot status="retrying" />);
        expect(screen.getByTitle('Sync delayed — retrying. Changes are saved on this device.')).toBeInTheDocument();

        rerender(<SyncDot status="error" />);
        expect(
            screen.getByTitle('Changes aren’t reaching the server yet. They’re saved on this device.'),
        ).toBeInTheDocument();
    });

    it('never leaves Synced for a round trip quicker than 600ms', () => {
        vi.useFakeTimers();
        const { rerender } = render(<SyncDot status="synced" />);
        rerender(<SyncDot status="syncing" />);
        act(() => vi.advanceTimersByTime(599));
        expect(activeLabel()).toBe('Synced');
        expect(activeDot()).toHaveAttribute('data-sync-dot', 'synced');
        rerender(<SyncDot status="synced" />);
        act(() => vi.advanceTimersByTime(1000));
        expect(activeLabel()).toBe('Synced');
    });

    it('says Syncing once a sync has lasted 600ms, with a static dot', () => {
        vi.useFakeTimers();
        const { rerender } = render(<SyncDot status="synced" />);
        rerender(<SyncDot status="syncing" />);
        act(() => vi.advanceTimersByTime(600));
        expect(activeLabel()).toBe('Syncing…');
        expect(activeDot()).toHaveAttribute('data-sync-dot', 'syncing');
        expect(document.querySelector('.animate-pulse')).toBeNull();
    });

    it('shows offline, retrying and errors at once', () => {
        vi.useFakeTimers();
        const { rerender } = render(<SyncDot status="synced" />);
        rerender(<SyncDot status="offline" />);
        expect(activeLabel()).toBe('Offline');
        rerender(<SyncDot status="error" />);
        expect(activeLabel()).toBe('Not syncing');
    });

    it('shows a first sync as itself', () => {
        render(<SyncDot status="syncing" />);
        expect(activeLabel()).toBe('Syncing…');
    });

    it('crossfades stacked dots on opacity, instantly under reduced motion', () => {
        const { rerender } = render(<SyncDot status="synced" />);
        const synced = document.querySelector('[data-sync-dot="synced"]');
        const offline = document.querySelector('[data-sync-dot="offline"]');
        expect(synced).toHaveClass(
            'opacity-100',
            'transition-opacity',
            'duration-(--duration-fade)',
            'motion-reduce:transition-none',
        );
        for (const dot of document.querySelectorAll('[data-sync-dot]')) {
            expect(dot).toHaveClass('duration-(--duration-fade)');
        }
        expect(offline).toHaveClass('opacity-0');
        rerender(<SyncDot status="offline" />);
        // The same nodes, so a quick flip back retargets mid-fade.
        expect(document.querySelector('[data-sync-dot="synced"]')).toBe(synced);
        expect(synced).toHaveClass('opacity-0');
        expect(offline).toHaveClass('opacity-100');
    });

    it('keeps the label at the widest wording, without announcing every change', () => {
        render(<SyncDot status="synced" />);
        const label = document.querySelector('.swap-label');
        expect(label).not.toBeNull();
        expect(label).not.toHaveAttribute('aria-live');
        expect(screen.getByText('Waiting for server')).toHaveAttribute('aria-hidden', 'true');
    });
});

describe('CloudViewer membership changes', () => {
    /** A cold open that settles as `role` on a score someone else owns. */
    const openAs = async (role: 'editor' | 'viewer') => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockResolvedValue(role);
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
    };

    const membershipChanged = async () => {
        await act(async () => {
            viewportSync.current?.onMembershipChanged?.();
            await Promise.resolve();
        });
    };

    it('turns read-only and says why when the owner lowers the role', async () => {
        await openAs('editor');
        expect(viewport()).toHaveAttribute('data-readonly', 'false');

        fetchMyRole.mockResolvedValue('viewer');
        await membershipChanged();

        // Two mocked reads and a commit: generous room on a loaded CI runner.
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'), { timeout: 5000 });
        expect(screen.getByRole('status')).toHaveTextContent('you can now only view this score');
        expect(purgeLocalDocument).not.toHaveBeenCalled();
    });

    it('opens for writing when the owner raises the role', async () => {
        await openAs('viewer');
        expect(viewport()).toHaveAttribute('data-readonly', 'true');

        fetchMyRole.mockResolvedValue('editor');
        await membershipChanged();

        // Two mocked reads and a commit: generous room on a loaded CI runner.
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'), { timeout: 5000 });
        expect(screen.getByRole('status')).toHaveTextContent('you can now edit this score');
    });

    it('leaves the score with a clear message, and purges it, once access is gone', async () => {
        await openAs('editor');

        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);
        await membershipChanged();

        expect(
            await screen.findByText(/no longer available to you — it was deleted, or your access was removed/),
        ).toBeInTheDocument();
        expect(screen.queryByTestId('pdf-viewport')).not.toBeInTheDocument();
        await waitFor(() => expect(purgeLocalDocument).toHaveBeenCalledWith(DOC_ID));
        expect(removeCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', DOC_ID);
    });

    it('does not drop a change that arrives while a re-check is still running', async () => {
        await openAs('editor');

        // The first check reads the role before the owner's second change
        // commits (editor, then viewer, in quick succession).
        let answerFirst: (role: string) => void = () => undefined;
        fetchMyRole.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answerFirst = resolve;
                }),
        );
        await membershipChanged();
        fetchMyRole.mockResolvedValue('viewer');
        await membershipChanged();
        expect(fetchMyRole).toHaveBeenCalledTimes(2); // load + the first check only

        await act(async () => {
            answerFirst('editor');
            await Promise.resolve();
        });

        // The second event was queued, not ignored: one more read, and the
        // viewer lands on the latest role.
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(fetchMyRole).toHaveBeenCalledTimes(3);
        expect(screen.getByRole('status')).toHaveTextContent('you can now only view this score');
    });

    it('follows a role change and then a removal in quick succession to the end', async () => {
        await openAs('editor');

        let answerFirst: (role: string) => void = () => undefined;
        fetchMyRole.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answerFirst = resolve;
                }),
        );
        await membershipChanged();
        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);
        await membershipChanged();
        await membershipChanged();

        await act(async () => {
            answerFirst('viewer');
            await Promise.resolve();
        });

        expect(await screen.findByText(/no longer available to you/)).toBeInTheDocument();
        expect(screen.queryByTestId('pdf-viewport')).not.toBeInTheDocument();
        // Two events mid-check still mean one follow-up, not two.
        expect(fetchMyRole).toHaveBeenCalledTimes(3);
        await waitFor(() => expect(purgeLocalDocument).toHaveBeenCalledWith(DOC_ID));
    });

    it('changes nothing when the re-check cannot reach the server', async () => {
        await openAs('editor');

        fetchDocument.mockRejectedValue(new TypeError('Failed to fetch'));
        fetchMyRole.mockRejectedValue(new TypeError('Failed to fetch'));
        await membershipChanged();

        expect(viewport()).toHaveAttribute('data-readonly', 'false');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(purgeLocalDocument).not.toHaveBeenCalled();
    });

    it('follows the score being archived and then restored while the role stays the same', async () => {
        // The realtime channel asks for a re-check on both (20261022120200).
        await openAs('editor');
        expect(viewport()).toHaveAttribute('data-readonly', 'false');
        expect(screen.queryByText('Archived')).not.toBeInTheDocument();

        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else', archived_at: '2026-10-22T08:00:00Z' }));
        await membershipChanged();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'), { timeout: 5000 });
        expect(screen.getByText('Archived')).toBeInTheDocument();
        // Still syncing (the channel keeps waiting for the restore), and no
        // "your access changed": the role did not change.
        expect(viewport()).toHaveAttribute('data-sync', 'on');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();

        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else', archived_at: null }));
        await membershipChanged();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'), { timeout: 5000 });
        expect(screen.queryByText('Archived')).not.toBeInTheDocument();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(purgeLocalDocument).not.toHaveBeenCalled();
    });

    it('offers members the sharing dialog, and leaving purges then returns to the library', async () => {
        const user = userEvent.setup();
        await openAs('viewer');

        expect(screen.queryByRole('button', { name: 'Share' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Sharing' }));
        expect(screen.getByTestId('share-dialog')).toHaveAttribute('data-role', 'viewer');

        await user.click(screen.getByRole('button', { name: 'mock leave' }));

        expect(await screen.findByText('library')).toBeInTheDocument();
        expect(purgeLocalDocument).toHaveBeenCalledWith(DOC_ID);
        expect(removeCachedLibraryDocument).toHaveBeenCalledWith('teacher-1', DOC_ID);
    });

    it('opens sharing for the owner from the button labelled Share', async () => {
        // "Share" is people and links; the export menu beside it is "Export".
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        expect(screen.queryByRole('button', { name: 'Invite' })).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Share' }));
        expect(screen.getByTestId('share-dialog')).toHaveAttribute('data-role', 'owner');
    });

    it('tabs through the header as before the restyle: Full screen, then the presence chips, then Share last', async () => {
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        act(() =>
            viewportSync.current?.onPeers?.([
                { userId: 'ada', name: 'Ada', color: '#000', page: 0, isAnonymous: false },
            ]),
        );
        expect(screen.getByRole('button', { name: 'Ada, on page 1' })).toBeInTheDocument();

        const visited: string[] = [];
        while (!visited.includes('Share') && visited.length < 20) {
            await user.tab();
            const focused = document.activeElement as HTMLElement;
            visited.push(focused.getAttribute('aria-label') ?? focused.textContent ?? '');
        }
        const at = (name: string) => visited.indexOf(name);
        expect(at('Full screen')).toBeGreaterThanOrEqual(0);
        expect(at('Full screen')).toBeLessThan(at('Ada, on page 1'));
        expect(at('Ada, on page 1')).toBeLessThan(at('Share'));
    });

    it('lays the owner header out as Flow-Viewer and Flow-Phone-Viewer: sync before Full screen, 15px actions and Share', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        expect(document.querySelector('[data-sync-dot]')?.closest('[title]')).toHaveClass(
            '-order-1',
            'grow',
            'basis-[min-content]',
            'lg:grow-0',
            'lg:basis-auto',
        );
        expect(screen.getByRole('button', { name: 'Full screen' }).className).not.toMatch(/-order-1/);
        expect(screen.getByRole('button', { name: 'Notes' })).toHaveClass('text-[15px]!', 'font-medium!');
        expect(screen.getByRole('button', { name: 'Share' })).toHaveClass(
            'lg:text-[15px]',
            'lg:px-[18px]',
            'lg:rounded-xl',
        );
    });

    it('offers the owner no smart import while the feature is off, even on the post-upload ?import=1', async () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        storeReady.enabled = true;
        renderViewer(`/doc/${DOC_ID}?import=1`);
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument();
        expect(screen.queryByTestId('import-scan-button')).not.toBeInTheDocument();
    });

    it('offers the owner smart import once the feature is on', async () => {
        flags.smartImport = true;
        storeReady.enabled = true;
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
        expect(await screen.findByTestId('import-scan-button')).toBeInTheDocument();
    });

    it('gives a roster student no way to leave an assigned score', async () => {
        sessionKind.userType = 'student';
        await openAs('editor');

        expect(screen.queryByRole('button', { name: 'Sharing' })).not.toBeInTheDocument();
    });

    it('keeps a student’s queued changes when the teacher ended the sign-in, not the assignment', async () => {
        // A reset or an archive: the score vanishes exactly as on an unassign,
        // but the server says the sign-in itself is what ended.
        sessionKind.userType = 'student';
        await openAs('editor');
        fetchSignInStillValid.mockResolvedValue(false);

        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);
        await membershipChanged();

        expect(await screen.findByText('student login: teacher true, kept 2')).toBeInTheDocument();
        expect(signOutKeepingChanges).toHaveBeenCalledTimes(1);
        expect(purgeLocalDocument).not.toHaveBeenCalled();
        expect(removeCachedLibraryDocument).not.toHaveBeenCalled();
    });

    it('still purges a score unassigned from a student whose sign-in stands', async () => {
        sessionKind.userType = 'student';
        await openAs('editor');

        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);
        await membershipChanged();

        expect(await screen.findByText(/no longer available to you/)).toBeInTheDocument();
        await waitFor(() => expect(purgeLocalDocument).toHaveBeenCalledWith(DOC_ID));
        expect(fetchSignInStillValid).toHaveBeenCalled();
        expect(signOutKeepingChanges).not.toHaveBeenCalled();
    });

    it('keeps everything when it cannot ask whether a student’s sign-in stands', async () => {
        sessionKind.userType = 'student';
        await openAs('editor');
        fetchSignInStillValid.mockResolvedValue(null);

        fetchDocument.mockResolvedValue(null);
        fetchMyRole.mockResolvedValue(null);
        await membershipChanged();

        expect(await screen.findByText(/no longer available to you/)).toBeInTheDocument();
        await waitFor(() => expect(fetchSignInStillValid).toHaveBeenCalled());
        expect(purgeLocalDocument).not.toHaveBeenCalled();
        expect(signOutKeepingChanges).not.toHaveBeenCalled();
    });
});

describe('CloudViewer sign-in ended under the sync engine', () => {
    it('signs out keeping the outbox when the engine holds it for an ended sign-in', async () => {
        sessionKind.userType = 'student';
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockResolvedValue('editor');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        act(() => {
            lastSync.current?.onHeld?.({ reason: 'signed-out', pendingMarks: 2 });
        });

        expect(await screen.findByText('student login: teacher true, kept 2')).toBeInTheDocument();
        expect(signOutKeepingChanges).toHaveBeenCalledTimes(1);
        expect(purgeLocalDocument).not.toHaveBeenCalled();
    });

    it('offers Export of ink this device could not store before signing out, and signs out when asked (new finding 1)', async () => {
        const user = userEvent.setup();
        sessionKind.userType = 'student';
        holdOps(new ScribblerDb(`viewer-held-${crypto.randomUUID()}`), DOC_ID, [
            {
                op: {
                    type: 'create',
                    annotation: {
                        id: 'unsaved-1',
                        docId: DOC_ID,
                        page: 0,
                        kind: 'stroke',
                        color: '#111111',
                        payload: { pts: [0.1, 0.1, 0.5], w: 0.005 },
                        createdBy: null,
                        createdAt: '2026-10-22T00:00:00.000Z',
                        updatedAt: '2026-10-22T00:00:00.000Z',
                        deletedAt: null,
                        seq: 0,
                    },
                },
                author: SESSION.user.id,
            },
        ]);
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockResolvedValue('editor');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        act(() => {
            lastSync.current?.onHeld?.({ reason: 'signed-out', pendingMarks: 2 });
        });

        expect(await screen.findByText(/Some marks you made couldn’t be saved on this device/)).toBeInTheDocument();
        const menu = screen.getByTestId('share-export-menu');
        expect(menu).toHaveAttribute('data-doc', DOC_ID);
        expect(menu).toHaveAttribute('data-user', SESSION.user.id);
        expect(menu.getAttribute('data-title')).toBe(serverDoc().title);
        // Nothing is signed out (or cleared) while the student can still export.
        expect(signOutKeepingChanges).not.toHaveBeenCalled();

        await user.click(screen.getByRole('button', { name: 'Sign out now' }));

        expect(await screen.findByText('student login: teacher true, kept 2')).toBeInTheDocument();
        expect(signOutKeepingChanges).toHaveBeenCalledTimes(1);
    });

    it('discards, and says so, the outbox of a student whose account was deleted with their teacher', async () => {
        // No next sign-in can upload them: the account is gone, not archived.
        sessionKind.userType = 'student';
        fetchAccountDeleted.mockResolvedValue(true);
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'someone-else' }));
        fetchMyRole.mockResolvedValue('editor');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));

        act(() => {
            lastSync.current?.onHeld?.({ reason: 'signed-out', pendingMarks: 2 });
        });

        expect(
            await screen.findByText('student login: teacher true, kept 0, deleted, discarded 2'),
        ).toBeInTheDocument();
        expect(signOutDeletedAccount).toHaveBeenCalledTimes(1);
        expect(signOutKeepingChanges).not.toHaveBeenCalled();
    });
});

describe('CloudViewer refused changes', () => {
    it('tells the user once per refused mark and can be dismissed', async () => {
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(screen.queryByText(/could not be saved/)).not.toBeInTheDocument();

        act(() => {
            lastSync.current?.onRejected?.({ annotationId: 'a1', opType: 'update', reason: 'rls' });
            lastSync.current?.onRejected?.({ annotationId: 'a1', opType: 'delete', reason: 'rls' });
            lastSync.current?.onRejected?.({ annotationId: 'a2', opType: 'create', reason: 'rls' });
        });

        expect(screen.getByText(/2 of your changes could not be saved/)).toBeInTheDocument();
        // Non-blocking: the score is still there and still editable.
        expect(viewport()).toHaveAttribute('data-readonly', 'false');

        await user.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(/could not be saved/)).not.toBeInTheDocument();
    });
});

describe('CloudViewer refused changes across scores', () => {
    const OTHER_DOC_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const GoToOther = () => {
        const navigate = useNavigate();
        return (
            <button type="button" onClick={() => navigate(`/doc/${OTHER_DOC_ID}`)}>
                open other score
            </button>
        );
    };

    it('does not carry one score’s notices over to the next score opened in place', async () => {
        const user = userEvent.setup();
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());

        render(
            <MemoryRouter initialEntries={[`/doc/${DOC_ID}`]}>
                <GoToOther />
                <Routes>
                    <Route path="/doc/:documentId" element={<ViewerPage />} />
                </Routes>
            </MemoryRouter>,
        );
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        act(() => {
            lastSync.current?.onRejected?.({ annotationId: 'a1', opType: 'update', reason: 'rls' });
            lastSync.current?.onHeld?.({ reason: 'archived', pendingMarks: 2 });
        });
        expect(screen.getByText(/One of your changes could not be saved/)).toBeInTheDocument();
        expect(screen.getByText(/2 changes you made to it are saved only on this device/)).toBeInTheDocument();

        fetchDocument.mockResolvedValue(serverDoc({ id: OTHER_DOC_ID }));
        await user.click(screen.getByRole('button', { name: 'open other score' }));

        expect(screen.queryByText(/could not be saved/)).not.toBeInTheDocument();
        expect(screen.queryByText(/saved only on this device/)).not.toBeInTheDocument();
    });
});

describe('CloudViewer on a read-only Academy seat', () => {
    // Codex round-3 review of #61: the server refuses a read-only seat's every
    // write and its live ink, but a channel opened while the seat was active
    // keeps Realtime's permission until it rejoins. The viewer drops to view
    // only, which restarts sync without the live-ink publisher and rejoins.
    const openAsOwner = () => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
    };

    it('opens view only when the seat is already read-only', async () => {
        fetchSeatReadOnly.mockResolvedValue(true);
        openAsOwner();

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(screen.getByTitle('View only — your Academy seat is read-only')).toHaveTextContent('view only');
        // Still syncing: it receives everyone else's marks, and keeps its own outbox.
        expect(viewport()).toHaveAttribute('data-sync', 'on');
    });

    it('drops to view only on the server’s hint when the seat turns read-only, and back when it is active', async () => {
        openAsOwner();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));

        fetchSeatReadOnly.mockResolvedValue(true);
        act(() => viewportSync.current?.onMembershipChanged?.());
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(screen.getByTitle('View only — your Academy seat is read-only')).toBeInTheDocument();

        fetchSeatReadOnly.mockResolvedValue(false);
        act(() => viewportSync.current?.onMembershipChanged?.());
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(screen.queryByText('view only')).not.toBeInTheDocument();
    });

    it('drops to view only as soon as sync holds a change the seat was refused', async () => {
        openAsOwner();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));

        act(() => lastSync.current?.onHeld?.({ reason: 'seat-read-only', pendingMarks: 1 }));

        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'true'));
        expect(screen.getByTitle('View only — your Academy seat is read-only')).toBeInTheDocument();
    });

    it('keeps the last answer when the seat cannot be asked', async () => {
        fetchSeatReadOnly.mockRejectedValue(new Error('Could not load seat: JWT expired'));
        openAsOwner();

        await waitFor(() => expect(fetchSeatReadOnly).toHaveBeenCalled());
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
    });
});

describe('CloudViewer: marks this device could not store (SF-1)', () => {
    const fullDiskStore = async () => {
        const db = new ScribblerDb(`viewer-${crypto.randomUUID()}`);
        const store = new AnnotationStore(db, DOC_ID);
        await store.load();
        const full = vi
            .spyOn(db.ops, 'bulkAdd')
            .mockRejectedValue(new DOMException('The quota has been exceeded.', 'QuotaExceededError'));
        await store
            .create({
                id: 'unsaved-1',
                docId: DOC_ID,
                page: 0,
                kind: 'stroke',
                color: '#111111',
                payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
                createdBy: null,
                createdAt: '2026-10-22T00:00:00.000Z',
                updatedAt: '2026-10-22T00:00:00.000Z',
                deletedAt: null,
                seq: 0,
            })
            .catch(() => undefined);
        return { store, full };
    };

    const openWith = async (store: AnnotationStore) => {
        storeReady.enabled = true;
        storeReady.store = store;
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue('owner');
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
    };

    it('shows one persistent banner with Retry and Export, and clears it once a retry saves them', async () => {
        const { store, full } = await fullDiskStore();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        await openWith(store);

        const banner = await screen.findByText('Some marks couldn’t be saved on this device.');
        expect(screen.getAllByText(/couldn’t be saved on this device/)).toHaveLength(1);
        expect(banner.closest('[role="status"]')).not.toBeNull();
        expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();

        // Export opens the viewer's existing Export menu.
        expect(screen.getByTestId('share-export-menu')).toHaveAttribute('data-open-signal', '0');
        await userEvent.click(screen.getByRole('button', { name: 'Export' }));
        expect(screen.getByTestId('share-export-menu')).toHaveAttribute('data-open-signal', '1');

        // Still full: the banner stays and says what to do instead.
        await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText(/Retrying didn’t work/)).toBeInTheDocument();
        expect(store.hasPersistFailure('unsaved-1')).toBe(true);

        full.mockRestore();
        await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await waitFor(() => expect(screen.queryByText(/couldn’t be saved on this device/)).not.toBeInTheDocument());
        expect(store.hasPersistFailure('unsaved-1')).toBe(false);
    });

    it('shows nothing while every mark is saved', async () => {
        const db = new ScribblerDb(`viewer-${crypto.randomUUID()}`);
        const store = new AnnotationStore(db, DOC_ID);
        await store.load();
        await openWith(store);
        expect(screen.queryByText(/couldn’t be saved/)).not.toBeInTheDocument();
    });
});

describe('CloudViewer on a score with copies', () => {
    const leosCopy = () =>
        buildCopyIndex(
            [{ document_id: DOC_ID, student_user_id: 'u-leo' }],
            [{ id: DOC_ID, copy_of: 'orig-1', copy_kind: 'student' }],
            [{ id: 'r-leo', student_user_id: 'u-leo', display_name: 'Leo Park' }],
        );
    const open = (role: 'owner' | 'editor' = 'owner') => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc());
        fetchMyRole.mockResolvedValue(role);
        renderViewer();
    };

    it('shows the teacher whose copy is open and goes back to that student', async () => {
        fetchCopyIndex.mockResolvedValue(leosCopy());
        open();

        expect(await screen.findByRole('button', { name: 'Whose copy: Leo’s copy. Switch copy' })).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Back to Leo Park' })).toHaveAttribute('href', '/students/r-leo');
    });

    it('goes back to the library from a score without copies, with no pill', async () => {
        open();

        await waitFor(() => expect(fetchCopyIndex).toHaveBeenCalled());
        expect(screen.queryByRole('button', { name: /^Whose copy/ })).not.toBeInTheDocument();
        await userEvent.click(screen.getByRole('link', { name: 'Back to library' }));
        expect(screen.getByTestId('pathname').textContent).toBe('/library');
    });

    it('never looks up copies for a student', async () => {
        sessionKind.userType = 'student';
        fetchCopyIndex.mockResolvedValue(leosCopy());
        open('editor');

        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        expect(fetchCopyIndex).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', { name: /^Whose copy/ })).not.toBeInTheDocument();
    });
});

describe('CloudViewer lesson call button', () => {
    const leosCopy = () =>
        buildCopyIndex(
            [{ document_id: DOC_ID, student_user_id: 'u-leo' }],
            [{ id: DOC_ID, copy_of: 'orig-1', copy_kind: 'student' }],
            [{ id: 'r-leo', student_user_id: 'u-leo', display_name: 'Leo Park' }],
        );
    beforeEach(() => {
        loadDocumentOffline.mockResolvedValue(null);
        supabase.client = {
            auth: {
                onAuthStateChange: (listener: (event: string, session: unknown) => void) => {
                    listener('INITIAL_SESSION', SESSION);
                    return { data: { subscription: { unsubscribe: () => undefined } } };
                },
            },
        };
    });

    const openLeosCopy = async () => {
        fetchCopyIndex.mockResolvedValue(leosCopy());
        fetchDocument.mockResolvedValue(serverDoc());
        renderViewer();
        await screen.findByRole('button', { name: 'Whose copy: Leo’s copy. Switch copy' });
    };

    const openSharedScore = async () => {
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'owner' }));
        fetchMyRole.mockResolvedValue('editor');
        renderViewer();
        await screen.findByTestId('pdf-viewport');
    };

    const scoreActions = () => within(screen.getByRole('navigation', { name: 'Score' }));

    const expectNoCall = () => {
        expect(screen.queryByRole('button', { name: /Lesson call|In call|Join call/ })).not.toBeInTheDocument();
        expect(screen.queryByText(/started a lesson call/)).not.toBeInTheDocument();
        expect(plan.askedFor.every((userId) => userId === null)).toBe(true);
        expect(callChannels.opened).toEqual([]);
    };

    it.each([
        { role: 'Teacher owner', open: openLeosCopy, actions: ['Full screen', 'Notes'] },
        { role: 'member', open: openSharedScore, actions: ['Full screen', 'Notes', 'Sharing'] },
    ])('keeps the $role header unchanged with lesson calls off', async ({ open, actions }) => {
        await open();

        const buttons = scoreActions().getAllByRole('button');
        expect(buttons).toHaveLength(actions.length);
        buttons.forEach((button, index) => expect(button).toHaveAccessibleName(actions[index]));
        expectNoCall();
    });

    it('opens no call channel for an anonymous edit-link guest', async () => {
        flags.lessonCall = true;
        SESSION.user.is_anonymous = true;
        await openSharedScore();

        expectNoCall();
    });

    it.each([
        ['Ana Silva', 'Ana'],
        ['', 'Your teacher'],
        ['ana@example.com', 'Your teacher'],
    ])('shows the picked member a call from "%s" only while the teacher is calling', async (name, label) => {
        flags.lessonCall = true;
        sessionKind.userType = 'student';
        await openSharedScore();
        await waitFor(() =>
            expect(callChannels.opened).toMatchObject([{ rosterId: 'r-self', studentId: SESSION.user.id }]),
        );
        const { onPeers } = callChannels.opened[0]!;
        expect(screen.queryByRole('button', { name: 'Join call' })).not.toBeInTheDocument();
        expect(screen.queryByText(/started a lesson call/)).not.toBeInTheDocument();

        const teacher = { userId: 'owner', role: 'teacher', name, muted: false, cameraOff: false } as const;
        act(() => onPeers([{ ...teacher, inCall: true }], true));
        expect(scoreActions().getByRole('button', { name: 'Join call' })).toHaveClass('min-h-11', 'bg-ink-cta');
        expect(screen.getByText(`${label} started a lesson call`)).toBeInTheDocument();

        act(() => onPeers([{ ...teacher, inCall: false }], true));
        expect(screen.queryByRole('button', { name: 'Join call' })).not.toBeInTheDocument();
        expect(screen.queryByText(/started a lesson call/)).not.toBeInTheDocument();
    });

    it('uses the calling teacher’s name when they are absent from score presence', async () => {
        flags.lessonCall = true;
        sessionKind.userType = 'student';
        await openSharedScore();
        await waitFor(() => expect(callChannels.opened).toHaveLength(1));
        act(() =>
            callChannels.opened[0]!.onPeers(
                [{ userId: 'owner', role: 'teacher', name: 'Ana Silva', inCall: true, muted: false, cameraOff: false }],
                true,
            ),
        );
        expect(screen.getByText('Ana started a lesson call')).toBeInTheDocument();
    });

    it('shows the owner who they can call without opening the channel', async () => {
        flags.lessonCall = true;
        await openLeosCopy();

        await userEvent.click(await screen.findByRole('button', { name: 'Lesson call' }));
        expect(await screen.findByRole('button', { name: 'Call Leo' })).toBeDisabled();
        expect(callChannels.opened).toHaveLength(0);
    });
});

describe('CloudViewer call window', () => {
    const publishedDock = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');

    const fakeTrack = (kind: 'audio' | 'video') =>
        Object.assign(new EventTarget(), {
            kind,
            enabled: true,
            readyState: 'live',
            muted: false,
            stop: vi.fn(),
        });

    const fakeStream = (tracks: ReturnType<typeof fakeTrack>[]) =>
        Object.assign(new EventTarget(), {
            getTracks: () => tracks,
            getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
            getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
        }) as unknown as MediaStream;

    const confirmPreview = async (action: string) => {
        const sheet = within(await screen.findByRole('dialog'));
        await userEvent.click(await sheet.findByRole('button', { name: 'Allow camera and microphone' }));
        await sheet.findByText('You · mirrored');
        await userEvent.click(sheet.getByRole('button', { name: action }));
    };

    const studentCopyIndex = (studentName = 'Leo Park') =>
        buildCopyIndex(
            [{ document_id: DOC_ID, student_user_id: 'u-leo' }],
            [{ id: DOC_ID, copy_of: 'orig-1', copy_kind: 'student' }],
            [{ id: 'r-leo', student_user_id: 'u-leo', display_name: studentName }],
        );

    let peers: ReturnType<typeof stubPeerConnections>;
    const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

    const stubMediaDevices = (getUserMedia: () => Promise<MediaStream>) => {
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: { getUserMedia },
        });
    };

    beforeEach(() => {
        loadDocumentOffline.mockResolvedValue(null);
        peers = stubPeerConnections();
        supabase.client = {
            auth: {
                onAuthStateChange: (listener: (event: string, session: unknown) => void) => {
                    listener('INITIAL_SESSION', SESSION);
                    return { data: { subscription: { unsubscribe: () => undefined } } };
                },
            },
        };
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: 1440 >= Number(/min-width: (\d+)px/.exec(query)?.[1] ?? Infinity),
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        }));
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            return DOMRect.fromRect({ width: this.getAttribute('aria-label') === 'Lesson call' ? 320 : 0 });
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        if (originalMediaDevices) {
            Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
        } else {
            Reflect.deleteProperty(navigator, 'mediaDevices');
        }
        document.documentElement.style.removeProperty('--viewer-right-dock');
    });

    it('docks CallWindow in the right margin on ringing, toggles local media tracks, and clears on leave', async () => {
        flags.lessonCall = true;
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        stubMediaDevices(vi.fn(async () => fakeStream([mic, camera])));
        fetchCopyIndex.mockResolvedValue(studentCopyIndex('Leo Park'));
        fetchDocument.mockResolvedValue(serverDoc({ copy_kind: 'student', copy_of: 'orig-1' }));

        renderViewer();
        await screen.findByRole('button', { name: 'Whose copy: Leo’s copy. Switch copy' });
        expect(screen.queryByRole('region', { name: 'Lesson call' })).not.toBeInTheDocument();
        expect(publishedDock()).toBe('');

        await userEvent.click(screen.getByRole('button', { name: 'Lesson call' }));
        await confirmPreview('Call Leo');

        const callRegion = await screen.findByRole('region', { name: 'Lesson call' });
        expect(callChannels.opened).toMatchObject([{ rosterId: 'r-leo', studentId: 'u-leo' }]);
        expect(screen.getByRole('main')).toContainElement(callRegion);
        expect(callRegion).toHaveClass('top-4', 'right-4');
        expect(callRegion).toHaveStyle({ width: '320px' });
        expect(within(callRegion).getByRole('status')).toHaveTextContent('Waiting for Leo Park to join');
        expect(within(callRegion).getByText('Ringing')).toBeInTheDocument();
        expect(publishedDock()).toBe('336px');
        await waitFor(() => expect(peers[0]!.replaceTrack).toHaveBeenCalledWith(mic));
        expect(peers[0]!.replaceTrack).toHaveBeenCalledWith(camera);

        await userEvent.click(within(callRegion).getByRole('button', { name: 'Mute' }));
        expect(mic.enabled).toBe(false);
        await userEvent.click(within(callRegion).getByRole('button', { name: 'Unmute' }));
        expect(mic.enabled).toBe(true);

        await userEvent.click(within(callRegion).getByRole('button', { name: 'Turn camera off' }));
        expect(camera.enabled).toBe(false);
        await userEvent.click(within(callRegion).getByRole('button', { name: 'Turn camera on' }));
        expect(camera.enabled).toBe(true);

        await userEvent.click(within(callRegion).getByRole('button', { name: 'Leave' }));
        expect(callRegion).toBeVisible();
        await userEvent.click(await screen.findByRole('menuitem', { name: 'Leave call' }));
        expect(screen.queryByRole('region', { name: 'Lesson call' })).not.toBeInTheDocument();
        expect(publishedDock()).toBe('');
        expect(mic.stop).toHaveBeenCalled();
        expect(camera.stop).toHaveBeenCalled();
    });

    it('keeps a connected call and its media while the window floats on the student page and re-docks on return', async () => {
        flags.lessonCall = true;
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const getUserMedia = vi.fn(async () => fakeStream([mic, camera]));
        stubMediaDevices(getUserMedia);
        fetchCopyIndex.mockResolvedValue(studentCopyIndex());
        fetchDocument.mockResolvedValue(serverDoc({ copy_kind: 'student', copy_of: 'orig-1' }));
        renderViewer();
        await screen.findByRole('link', { name: 'Back to Leo Park' });
        await userEvent.click(screen.getByRole('button', { name: 'Lesson call' }));
        await confirmPreview('Call Leo');
        await screen.findByRole('region', { name: 'Lesson call' });
        await waitFor(() => expect(peers[0]!.replaceTrack).toHaveBeenCalledWith(camera));

        await act(async () => {
            callChannels.opened[0]!.onMessage?.({
                event: 'call:offer',
                payload: { from: 'u-leo', callId: 'lesson-1', sdp: 'v=0\r\n' },
            });
        });
        expect(callChannels.send).toHaveBeenCalledWith(expect.objectContaining({ event: 'call:answer' }));
        act(() => peers[0]!.connect());

        const connectedWindow = () => {
            const region = screen.getByRole('region', { name: 'Lesson call' });
            expect(within(region).getByText('Good')).toBeInTheDocument();
            expect(callChannels.opened).toHaveLength(1);
            expect(callChannels.send).toHaveBeenCalledTimes(1);
            expect(peers).toHaveLength(1);
            expect(peers[0]!.close).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledTimes(1);
            expect(mic.stop).not.toHaveBeenCalled();
            expect(camera.stop).not.toHaveBeenCalled();
            return region;
        };
        const expectDocked = () => {
            const region = connectedWindow();
            expect(screen.getByRole('main')).toContainElement(region);
            expect(region).toHaveClass('absolute', 'top-4', 'right-4');
            expect(publishedDock()).toBe('336px');
        };
        expectDocked();

        await userEvent.click(screen.getByRole('link', { name: 'Back to Leo Park' }));
        expect(screen.getByTestId('pathname')).toHaveTextContent('/students/r-leo');
        const floating = connectedWindow();
        expect(floating.parentElement).toBe(document.body);
        expect(floating).toHaveClass('fixed', 'right-6', 'bottom-6');
        expect(publishedDock()).toBe('');

        await userEvent.click(screen.getByRole('link', { name: 'Open score' }));
        await screen.findByRole('button', { name: 'In call · 2' });
        expect(screen.getByTestId('pathname')).toHaveTextContent(`/doc/${DOC_ID}`);
        expectDocked();
        await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
        expectDocked();
        await userEvent.click(await screen.findByRole('menuitem', { name: 'End call for both' }));
        expect(screen.queryByRole('region', { name: 'Lesson call' })).toBeNull();
        expect(callChannels.send).toHaveBeenCalledWith({
            event: 'call:hangup',
            payload: expect.objectContaining({ callId: 'lesson-1', reason: 'ended' }),
        });
        expect(mic.stop).toHaveBeenCalled();
        expect(camera.stop).toHaveBeenCalled();
    });

    it('mounts CallWindow for an invited student on Join call and clears on Leave', async () => {
        flags.lessonCall = true;
        sessionKind.userType = 'student';
        const getUserMedia = vi.fn(async () => fakeStream([fakeTrack('audio'), fakeTrack('video')]));
        stubMediaDevices(getUserMedia);
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: 'owner' }));
        fetchMyRole.mockResolvedValue('editor');

        renderViewer();
        await screen.findByTestId('pdf-viewport');
        await waitFor(() =>
            expect(callChannels.opened).toMatchObject([{ rosterId: 'r-self', studentId: SESSION.user.id }]),
        );
        act(() => {
            viewportSync.current?.onPeers?.([
                { userId: 'owner', name: 'Ana Silva', color: '#000', page: 0, isAnonymous: false },
            ]);
            callChannels.opened[0]!.onPeers(
                [{ userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false }],
                true,
            );
        });
        expect(screen.queryByRole('region', { name: 'Lesson call' })).not.toBeInTheDocument();
        expect(publishedDock()).toBe('');

        await userEvent.click(
            within(screen.getByRole('navigation', { name: 'Score' })).getByRole('button', { name: 'Join call' }),
        );
        expect(await screen.findByRole('dialog', { name: "Join Ana's call" })).toBeVisible();
        await confirmPreview('Join call');

        const callRegion = await screen.findByRole('region', { name: 'Lesson call' });
        expect(getUserMedia).toHaveBeenCalledOnce();
        expect(within(callRegion).getByRole('status')).toHaveTextContent('Connecting…');
        expect(publishedDock()).toBe('336px');
        expect(screen.queryByRole('button', { name: 'Join call' })).not.toBeInTheDocument();

        await userEvent.click(within(callRegion).getByRole('button', { name: 'Leave' }));
        expect(screen.queryByRole('region', { name: 'Lesson call' })).not.toBeInTheDocument();
        expect(publishedDock()).toBe('');
    });

    it('keeps CallWindow unmounted and leaves the right dock unset when lessonCall is off', async () => {
        flags.lessonCall = false;
        fetchCopyIndex.mockResolvedValue(studentCopyIndex('Leo Park'));
        fetchDocument.mockResolvedValue(serverDoc({ copy_kind: 'student', copy_of: 'orig-1' }));

        renderViewer();
        await screen.findByRole('button', { name: 'Whose copy: Leo’s copy. Switch copy' });

        expect(screen.queryByRole('region', { name: 'Lesson call' })).not.toBeInTheDocument();
        expect(publishedDock()).toBe('');
    });

    it('falls back to "your student" when a student copy name is blank', async () => {
        flags.lessonCall = true;
        stubMediaDevices(async () => fakeStream([fakeTrack('audio'), fakeTrack('video')]));
        fetchCopyIndex.mockResolvedValue(studentCopyIndex('   '));
        fetchDocument.mockResolvedValue(serverDoc({ copy_kind: 'student', copy_of: 'orig-1' }));

        findRosterStudent.mockResolvedValue({
            id: 'r-leo',
            teacher_id: SESSION.user.id,
            student_user_id: 'u-leo',
            display_name: '   ',
            archived_at: null,
        });
        renderViewer();
        await userEvent.click(await screen.findByRole('button', { name: 'Lesson call' }));
        await confirmPreview('Call your student');

        const callRegion = await screen.findByRole('region', { name: 'Lesson call' });
        expect(within(callRegion).getByRole('status')).toHaveTextContent('Waiting for your student to join');
    });
});

describe('CloudViewer switching between copies of a score', () => {
    const LEO_ID = '22222222-2222-4222-8222-222222222222';
    const leo = { id: 'r-leo', student_user_id: 'u-leo', display_name: 'Leo Park' };
    const family = () =>
        buildCopyIndex(
            [{ document_id: LEO_ID, student_user_id: 'u-leo' }],
            [{ id: LEO_ID, copy_of: DOC_ID, copy_kind: 'student' }],
            [leo],
        );
    const leosDoc = () => serverDoc({ id: LEO_ID, title: 'Nocturne (Chopin)', copy_kind: 'student', copy_of: DOC_ID });
    const pdfOf: Record<string, ArrayBuffer> = { [DOC_ID]: new ArrayBuffer(8), [LEO_ID]: new ArrayBuffer(24) };
    const never = () => new Promise<never>(() => undefined);

    beforeEach(() => {
        loadDocumentOffline.mockResolvedValue(null);
        loadDocumentSource.mockImplementation(async (doc: DocumentRow) => ({ bytes: pdfOf[doc.id] }));
    });

    /** Which score the viewport edits, the pill names, and the PDF shows, if any. */
    const onScreen = () => ({
        editing: screen.queryByTestId('pdf-viewport')?.getAttribute('data-doc') ?? null,
        pill: screen.queryByRole('button', { name: /^Whose copy/ })?.getAttribute('aria-label') ?? null,
        pdf: screen.queryByTestId('pdf-viewport')
            ? (Object.entries(pdfOf).find(([, bytes]) => bytes === pdfProps.current?.data)?.[0] ?? null)
            : null,
    });

    const switchToLeo = async () => {
        await userEvent.click(await screen.findByRole('button', { name: 'Whose copy: Original. Switch copy' }));
        await userEvent.click(await screen.findByRole('menuitem', { name: /Leo Park/ }));
    };

    it('never pairs Leo’s copy with the original’s pages while his copy loads', async () => {
        let openLeo: (doc: DocumentRow) => void = () => undefined;
        fetchDocument.mockImplementation((id: string) =>
            id === LEO_ID ? new Promise<DocumentRow>((resolve) => (openLeo = resolve)) : Promise.resolve(serverDoc()),
        );
        fetchCopyIndex.mockResolvedValue(family());
        renderViewer();

        await switchToLeo();
        await waitFor(() => expect(fetchDocument).toHaveBeenCalledWith(LEO_ID));
        await act(async () => undefined);
        expect(onScreen().editing).not.toBe(LEO_ID);
        expect(onScreen().pill ?? '').not.toMatch(/Leo/);

        act(() => openLeo(leosDoc()));
        await waitFor(() =>
            expect(onScreen()).toEqual({
                editing: LEO_ID,
                pill: 'Whose copy: Leo’s copy. Switch copy',
                pdf: LEO_ID,
            }),
        );
    });

    it.each([
        ['family', 'pending'],
        ['assignment', 'pending'],
        ['family', 'rejected'],
        ['assignment', 'rejected'],
    ] as const)('holds Back until the %s lookup identifies Leo with the other lookup %s', async (source, other) => {
        const copyIndex = deferred<CopyIndexModule.CopyIndex>();
        const assignment = deferred<{ data: { student_user_id: string }; error: null }>();
        const readAssignment = vi.fn(() => assignment.promise);
        supabase.client = {
            from: (table: string) => {
                const query = {
                    select: () => query,
                    eq: () => query,
                    limit: () => query,
                    maybeSingle:
                        table === 'assignments' ? readAssignment : () => Promise.resolve({ data: leo, error: null }),
                };
                return query;
            },
        };
        const copyService = await vi.importActual<typeof CopyIndexModule>('@/features/roster/copyIndex');
        fetchCopyStudent.mockImplementation(copyService.fetchCopyStudent);
        fetchCopyIndex.mockReturnValue(copyIndex.promise);
        fetchDocument.mockResolvedValue(leosDoc());
        const path = `/doc/${LEO_ID}`;
        renderViewer(path);

        await waitFor(() => {
            expect(fetchCopyIndex).toHaveBeenCalled();
            expect(readAssignment).toHaveBeenCalled();
            expect(fetchCopyStudent).toHaveBeenCalledWith(LEO_ID);
            expect(onScreen().pdf).toBe(LEO_ID);
        });
        const back = screen.getByLabelText(/^Back to /);
        await userEvent.click(back);
        expect(screen.getByTestId('pathname').textContent).toBe(path);
        expect(onScreen().pdf).toBe(LEO_ID);
        expect(back).toBeDisabled();

        if (other === 'rejected') {
            await act(async () => (source === 'family' ? assignment : copyIndex).reject(new Error('offline')));
        }
        await act(async () => {
            if (source === 'family') {
                copyIndex.resolve(family());
            } else {
                assignment.resolve({ data: { student_user_id: leo.student_user_id }, error: null });
            }
        });

        const link = await screen.findByRole('link', { name: 'Back to Leo Park' });
        expect(screen.getByTestId('pathname').textContent).toBe(path);
        expect(onScreen().pdf).toBe(LEO_ID);
        await userEvent.click(link);
        expect(screen.getByTestId('pathname').textContent).toBe('/students/r-leo');
    });

    it.each(['empty', 'rejected'] as const)(
        'goes back to the roster when both student lookups are %s',
        async (outcome) => {
            const copyIndex = deferred<CopyIndexModule.CopyIndex>();
            const assignment = deferred<null>();
            fetchCopyIndex.mockReturnValue(copyIndex.promise);
            fetchCopyStudent.mockReturnValue(assignment.promise);
            fetchDocument.mockResolvedValue(leosDoc());
            renderViewer(`/doc/${LEO_ID}`);

            await waitFor(() => expect(onScreen().editing).toBe(LEO_ID));
            expect(screen.getByLabelText(/^Back to /)).toBeDisabled();
            if (outcome === 'empty') {
                await act(async () => assignment.resolve(null));
                expect(screen.getByLabelText(/^Back to /)).toBeDisabled();
                await act(async () => copyIndex.resolve(buildCopyIndex([], [], [])));
            } else {
                await act(async () => copyIndex.reject(new Error('offline')));
                expect(screen.getByLabelText(/^Back to /)).toBeDisabled();
                await act(async () => assignment.reject(new Error('offline')));
            }

            await userEvent.click(screen.getByRole('link', { name: 'Back to students' }));
            expect(screen.getByTestId('pathname').textContent).toBe('/students');
        },
    );

    it('waits for fresh student lookups after reopening a copy', async () => {
        const unnamedFamily = buildCopyIndex(
            [{ document_id: LEO_ID, student_user_id: leo.student_user_id }],
            [{ id: LEO_ID, copy_of: DOC_ID, copy_kind: 'student' }],
            [],
        );
        const freshIndex = deferred<CopyIndexModule.CopyIndex>();
        const freshAssignment = deferred<null>();
        fetchCopyIndex
            .mockResolvedValueOnce(unnamedFamily)
            .mockImplementationOnce(never)
            .mockReturnValue(freshIndex.promise);
        fetchCopyStudent.mockResolvedValueOnce(null).mockReturnValue(freshAssignment.promise);
        fetchDocument.mockImplementation(async (id: string) => (id === LEO_ID ? leosDoc() : serverDoc()));
        renderViewer(`/doc/${LEO_ID}`);

        expect(await screen.findByRole('link', { name: 'Back to students' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: /^Whose copy/ }));
        await userEvent.click(await screen.findByRole('menuitem', { name: /Original/ }));
        await userEvent.click(await screen.findByRole('button', { name: 'Whose copy: Original. Switch copy' }));
        await userEvent.click(await screen.findByRole('menuitem', { name: /A student’s copy/ }));

        await waitFor(() => expect(onScreen().editing).toBe(LEO_ID));
        expect(screen.getByLabelText(/^Back to /)).toBeDisabled();
        await act(async () => freshAssignment.resolve(null));
        expect(screen.getByLabelText(/^Back to /)).toBeDisabled();
        await act(async () => freshIndex.resolve(family()));
        await userEvent.click(screen.getByRole('link', { name: 'Back to Leo Park' }));
        expect(screen.getByTestId('pathname').textContent).toBe('/students/r-leo');
    });

    it('keeps the copy list it has when switching, so Back from Leo’s copy goes to Leo', async () => {
        fetchDocument.mockImplementation(async (id: string) => (id === LEO_ID ? leosDoc() : serverDoc()));
        fetchCopyIndex.mockResolvedValueOnce(family()).mockImplementation(never);
        fetchCopyStudent.mockImplementation(never);
        renderViewer();

        await switchToLeo();

        await waitFor(() => expect(onScreen().editing).toBe(LEO_ID));
        expect(fetchCopyIndex).toHaveBeenCalledTimes(2);
        expect(onScreen().pill).toBe('Whose copy: Leo’s copy. Switch copy');
        await userEvent.click(screen.getByRole('link', { name: 'Back to Leo Park' }));
        expect(screen.getByTestId('pathname').textContent).toBe('/students/r-leo');
    });
});

describe('CloudViewer lesson page beside the score', () => {
    const PAGE_ID = '22222222-3333-4444-8555-666666666666';

    const lessonPageRow = (overrides: Partial<LessonPageRow> = {}): LessonPageRow => ({
        id: PAGE_ID,
        document_id: DOC_ID,
        student_user_id: 'ana',
        author_id: 'teacher-1',
        noted_on: '2026-12-15',
        position: 1,
        paper: 'staff',
        student_can_draw: false,
        shared: true,
        title: null,
        last_written_at: null,
        created_at: new Date(0).toISOString(),
        updated_at: new Date(0).toISOString(),
        ...overrides,
    });

    const installLessonPageSupabase = (rows: LessonPageRow[]) => {
        const inserts: string[] = [];
        const makeQuery = (table: string) => {
            const response =
                table === 'lesson_pages'
                    ? { data: rows, error: null }
                    : table === 'assignments'
                      ? { data: [{ document_id: DOC_ID, student_user_id: 'ana' }], error: null }
                      : table === 'managed_students'
                        ? { data: [{ student_user_id: 'ana', display_name: 'Ana', archived_at: null }], error: null }
                        : { data: [], error: null };
            const chain = {
                select: () => chain,
                eq: () => chain,
                in: () => chain,
                order: () => chain,
                limit: () => chain,
                range: () => chain,
                insert: () => {
                    inserts.push(table);
                    return chain;
                },
                maybeSingle: () => Promise.resolve({ data: null, error: null }),
                single: () => Promise.resolve({ data: null, error: null }),
                then: (onFulfilled: (value: typeof response) => unknown, onRejected?: (err: unknown) => unknown) =>
                    Promise.resolve(response).then(onFulfilled, onRejected),
            };
            return chain;
        };
        supabase.client = { from: (table: string) => makeQuery(table) };
        return inserts;
    };

    const mockPhoneViewport = (phone: boolean) => {
        const original = window.matchMedia;
        Object.defineProperty(window, 'matchMedia', {
            configurable: true,
            writable: true,
            value: (query: string) => ({
                matches: query === '(max-width: 39.99rem)' ? phone : false,
                media: query,
                onchange: null,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
                addListener: () => undefined,
                removeListener: () => undefined,
                dispatchEvent: () => false,
            }),
        });
        return () => {
            Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: original });
        };
    };

    beforeEach(() => {
        loadDocumentOffline.mockResolvedValue(null);
        fetchDocument.mockResolvedValue(serverDoc({ page_count: 2 }));
    });

    const teacher = { userId: 'owner', name: 'Teacher', color: '#000', page: 0, isAnonymous: false };
    const writing = { ...teacher, lessonPageId: PAGE_ID };
    const shared = lessonPageRow({ student_user_id: SESSION.user.id, author_id: teacher.userId });
    const presence = (...peers: PresencePeer[]) => act(() => viewportSync.current?.onPeers?.(peers));
    const connectOwner = () => {
        const setLessonPage = vi.fn();
        act(() =>
            viewportConnection.current?.({ setPage: vi.fn(), setLessonPage, stop: vi.fn(), attachPage: vi.fn() }),
        );
        return setLessonPage;
    };

    it('advertises only shared student pages and clears presence on privacy changes', async () => {
        const rows = [lessonPageRow()];
        installLessonPageSupabase(rows);
        renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        await screen.findByTestId('lesson-page-surface');
        const announce = connectOwner();
        expect(announce).toHaveBeenLastCalledWith(PAGE_ID);
        rows[0] = lessonPageRow({ shared: false });
        presence();
        await waitFor(() => expect(announce).toHaveBeenLastCalledWith(null));
        expect(screen.getByText('Only you')).toBeInTheDocument();
        rows[0] = lessonPageRow({ student_user_id: null });
        presence();
        await waitFor(() => expect(screen.queryByText('Only you')).toBeNull());
        expect(announce.mock.calls.filter(([id]) => id)).toEqual([[PAGE_ID]]);
    });

    it.each(['warm', 'cold'])('keeps an owner’s private page link through a provisional %s open', async (open) => {
        const role = deferred<'owner'>();
        if (open === 'warm') {
            loadDocumentOffline.mockResolvedValue(cachedWithoutRole());
            fetchMyRole.mockReturnValueOnce(role.promise);
        } else {
            fetchMyRole.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        }
        installLessonPageSupabase([lessonPageRow({ shared: false, student_user_id: null })]);
        const search = `?lessonPage=${PAGE_ID}`;
        await act(async () => {
            renderViewer(`/doc/${DOC_ID}${search}`);
        });
        expect(viewport()).toHaveAttribute('data-sync', 'off');
        expect(screen.queryByTestId('lesson-page-surface')).toBeNull();
        expect(screen.getByTestId('search').textContent).toBe(search);

        act(() => {
            if (open === 'warm') {
                role.resolve('owner');
            } else {
                window.dispatchEvent(new Event('online'));
            }
        });
        expect(await screen.findByTestId('lesson-page-surface')).toHaveAttribute('data-page-id', PAGE_ID);
        expect(screen.getByTestId('search').textContent).toBe(search);
    });

    it('respects an explicit close until the teacher stops advertising the page', async () => {
        fetchDocument.mockResolvedValue(serverDoc({ owner_id: teacher.userId }));
        fetchMyRole.mockResolvedValue('viewer');
        installLessonPageSupabase([shared]);
        renderViewer();
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
        presence(writing);
        await userEvent.click(await screen.findByRole('button', { name: 'Close lesson page' }));
        await act(async () => {
            viewportSync.current?.onPeers?.([writing]);
        });
        expect(screen.queryByTestId('lesson-page-surface')).toBeNull();
        presence(teacher);
        presence(writing);
        expect(await screen.findByTestId('lesson-page-surface')).toBeVisible();
    });

    describe('student phone', () => {
        afterEach(() => vi.restoreAllMocks());
        const older = { ...shared, id: '33333333-4444-4555-8666-777777777777' };
        const openOlderPage = async () => {
            notesPanelOpens.id = older.id;
            await userEvent.click(await screen.findByRole('button', { name: 'Notes' }));
            await userEvent.click(screen.getByRole('button', { name: 'Stub open page' }));
            expect(await screen.findByTestId('lesson-page-surface')).toHaveAttribute('data-page-id', older.id);
        };
        beforeEach(() => {
            fetchDocument.mockResolvedValue(serverDoc({ owner_id: teacher.userId }));
            fetchMyRole.mockResolvedValue('viewer');
            return mockPhoneViewport(true);
        });

        it('verifies the teacher’s page before opening and keeps it without live indicators after close', async () => {
            installLessonPageSupabase([shared]);
            const pending = deferred<LessonPageRow[]>();
            const list = vi.spyOn(LessonPagesService, 'listLessonPages').mockReturnValueOnce(pending.promise);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            presence({ ...writing, userId: 'classmate' });
            expect(list).not.toHaveBeenCalled();
            presence(writing);
            expect(list).toHaveBeenCalledWith(DOC_ID);
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
            expect(screen.queryByTestId('lesson-page-surface')).toBeNull();
            pending.resolve([shared]);
            const page = await screen.findByTestId('lesson-page-surface');
            const tab = screen.getByRole('button', { name: 'Lesson page' });
            expect(tab).toHaveAttribute('aria-pressed', 'true');
            expect(tab.querySelector('[data-segmented-dot]')).toBeInTheDocument();
            expect(screen.getByText(/your teacher is writing/)).toBeInTheDocument();
            expect(screen.getByTestId('search').textContent).toBe('');
            expect(screen.queryByTestId('share-export-menu')).toBeNull();
            expect(screen.getByRole('region', { name: 'Lesson page' }).parentElement).toHaveClass('max-sm:pb-8');
            presence(teacher);
            expect(screen.queryByText(/your teacher is writing/)).toBeNull();
            expect(tab.querySelector('[data-segmented-dot]')).toBeNull();
            expect(page).toBeVisible();
            await userEvent.click(screen.getByRole('button', { name: 'Notes' }));
            expect(screen.getByTestId('notes-panel')).toHaveAttribute('data-user-id', SESSION.user.id);
        });

        it('follows a new verified live page from Score after opening an older page in Notes', async () => {
            const rows = [older, { ...shared, shared: false }];
            installLessonPageSupabase(rows);
            renderViewer(`/doc/${DOC_ID}?keep=1`);
            await openOlderPage();
            await userEvent.click(screen.getByRole('button', { name: 'Score' }));
            await act(async () => {
                viewportSync.current?.onPeers?.([writing]);
            });
            expect(screen.getByTestId('search').textContent).toBe(`?keep=1&lessonPage=${older.id}`);
            expect(screen.getByRole('button', { name: 'Score' })).toHaveAttribute('aria-pressed', 'true');

            rows[1] = shared;
            presence(writing);
            await waitFor(() =>
                expect(screen.getByTestId('lesson-page-surface')).toHaveAttribute('data-page-id', PAGE_ID),
            );
            const tab = screen.getByRole('button', { name: 'Lesson page' });
            expect(tab).toHaveAttribute('aria-pressed', 'true');
            expect(tab.querySelector('[data-segmented-dot]')).toBeInTheDocument();
            expect(screen.getByTestId('search').textContent).toBe('?keep=1');
        });

        it('keeps a deliberate Notes selection until the teacher advances', async () => {
            const next = { ...shared, id: '44444444-5555-4666-8777-888888888888' };
            installLessonPageSupabase([older, shared, next]);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            presence(writing);
            await screen.findByTestId('lesson-page-surface');
            await openOlderPage();
            await act(async () => {
                viewportSync.current?.onPeers?.([writing]);
            });
            expect(screen.getByTestId('lesson-page-surface')).toHaveAttribute('data-page-id', older.id);
            presence({ ...writing, lessonPageId: next.id });
            await waitFor(() =>
                expect(screen.getByTestId('lesson-page-surface')).toHaveAttribute('data-page-id', next.id),
            );
        });

        it('removes an inaccessible link once the stored viewer role is confirmed', async () => {
            const role = deferred<'viewer'>();
            loadDocumentOffline.mockResolvedValue(cachedOpen('viewer'));
            fetchMyRole.mockReturnValueOnce(role.promise);
            installLessonPageSupabase([]);
            await act(async () => {
                renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
            });
            expect(screen.getByTestId('search').textContent).toBe(`?lessonPage=${PAGE_ID}`);
            role.resolve('viewer');
            await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''));
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();
        });

        it('follows the confirmed owner while the score stays on cached bytes', async () => {
            loadDocumentOffline.mockResolvedValue(cachedOpen('viewer'));
            loadDocumentSource.mockRejectedValue(new Error('offline'));
            installLessonPageSupabase([shared]);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            presence(writing);
            expect(await screen.findByTestId('lesson-page-surface')).toBeVisible();
        });

        it('ignores a late verification after the teacher has stopped sharing the page', async () => {
            const pending = deferred<LessonPageRow[]>();
            const list = vi.spyOn(LessonPagesService, 'listLessonPages').mockReturnValueOnce(pending.promise);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            presence(writing);
            expect(list).toHaveBeenCalledWith(DOC_ID);
            presence(teacher);
            await act(async () => pending.resolve([shared]));
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
        });

        it('never offers a private or misaddressed page and retries on a new presence', async () => {
            const rows = [{ ...shared, shared: false }];
            installLessonPageSupabase(rows);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            await act(async () => {
                viewportSync.current?.onPeers?.([writing]);
            });
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
            rows[0] = { ...shared, student_user_id: 'someone-else' };
            await act(async () => {
                viewportSync.current?.onPeers?.([writing]);
            });
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
            rows[0] = { ...shared, student_can_draw: true };
            presence(writing);
            await screen.findByTestId('lesson-page-surface');
            expect(screen.getByRole('region', { name: 'Lesson page' }).parentElement).toHaveClass(
                'max-sm:pb-[5.25rem]',
            );
            expect(screen.getByText('Drawing here')).toBeInTheDocument();
            expect(screen.queryByText(/Only your teacher/)).toBeNull();
        });

        it('returns to the score on privacy revocation and follows a re-share under unchanged presence', async () => {
            const rows = [shared];
            installLessonPageSupabase(rows);
            renderViewer();
            await waitFor(() => expect(viewport()).toHaveAttribute('data-sync', 'on'));
            presence(writing);
            await screen.findByTestId('lesson-page-surface');
            rows[0] = { ...shared, shared: false };
            presence(writing);
            await waitFor(() => expect(screen.queryByTestId('lesson-page-surface')).toBeNull());
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();

            rows[0] = shared;
            presence(writing);
            expect(await screen.findByTestId('lesson-page-surface')).toBeVisible();
            expect(screen.getByText(/your teacher is writing/)).toBeInTheDocument();
        });

        it('removes an inaccessible deep link on focus even on the Score tab', async () => {
            const rows = [shared];
            installLessonPageSupabase(rows);
            renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
            await screen.findByTestId('lesson-page-surface');
            await userEvent.click(screen.getByRole('button', { name: 'Score' }));
            rows.pop();
            act(() => window.dispatchEvent(new Event('focus')));
            await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''));
            expect(screen.queryByTestId('lesson-page-surface')).toBeNull();
            expect(screen.queryByRole('group', { name: 'View' })).toBeNull();
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();
        });
    });

    it('opening the viewer creates no lesson page', async () => {
        const page = lessonPageRow();
        const inserts = installLessonPageSupabase([page]);

        const first = renderViewer(`/doc/${DOC_ID}`);
        await waitFor(() => expect(viewport()).toHaveAttribute('data-readonly', 'false'));
        expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();
        expect(createLessonPageSpy).not.toHaveBeenCalled();
        expect(inserts).toEqual([]);
        first.unmount();

        renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        const surface = await screen.findByTestId('lesson-page-surface');
        expect(surface).toHaveAttribute('data-page-id', PAGE_ID);
        expect(surface).toHaveAttribute('data-has-handle', 'false');
        expect(viewport()).toHaveAttribute('data-readonly', 'true');
        expect(viewport()).toHaveAttribute('data-sync-can-write', 'true');
        expect(screen.getByText('Score · page 1 of 2')).toBeInTheDocument();
        expect(screen.getByText('Only you draw')).toBeInTheDocument();
        expect(screen.getByText('Visible to Ana')).toBeInTheDocument();

        const handle: ViewerSyncHandle = { setPage: vi.fn(), stop: vi.fn(), attachPage: vi.fn(() => () => undefined) };
        act(() => viewportConnection.current?.(handle));
        expect(screen.getByTestId('lesson-page-surface')).toHaveAttribute('data-has-handle', 'true');

        expect(createLessonPageSpy).not.toHaveBeenCalled();
        expect(inserts.filter((table) => table === 'lesson_pages')).toEqual([]);
    });

    it('closing × removes the lessonPage param and leaves the score alone', async () => {
        installLessonPageSupabase([lessonPageRow()]);
        renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);

        await screen.findByTestId('lesson-page-surface');
        const announce = connectOwner();
        expect(announce).toHaveBeenLastCalledWith(PAGE_ID);
        const scoreBefore = viewport();
        expect(scoreBefore).toHaveAttribute('data-readonly', 'true');

        await userEvent.click(screen.getByRole('button', { name: 'Close lesson page' }));

        expect(announce).toHaveBeenLastCalledWith(null);
        expect(screen.getByTestId('search').textContent).toBe('');
        expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();
        expect(viewport()).toBe(scoreBefore);
        expect(viewport()).toHaveAttribute('data-readonly', 'false');
    });

    it('below sm shows a Segmented Score | Lesson page switch showing one pane at a time', async () => {
        const restoreMatchMedia = mockPhoneViewport(true);
        try {
            installLessonPageSupabase([lessonPageRow()]);
            renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);

            await screen.findByTestId('lesson-page-surface');
            const scoreBefore = viewport();
            const scoreTab = screen.getByRole('button', { name: 'Score' });
            const pageTab = screen.getByRole('button', { name: 'Lesson page' });
            expect(pageTab).toHaveAttribute('aria-pressed', 'true');
            expect(scoreTab).toHaveAttribute('aria-pressed', 'false');
            expect(screen.getByRole('region', { name: 'Lesson page' })).toBeVisible();
            expect(screen.queryByRole('region', { name: 'Score' })).not.toBeInTheDocument();

            await userEvent.click(scoreTab);
            expect(scoreTab).toHaveAttribute('aria-pressed', 'true');
            expect(pageTab).toHaveAttribute('aria-pressed', 'false');
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();
            expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();
            expect(viewport()).toBe(scoreBefore);

            await userEvent.click(pageTab);
            expect(pageTab).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('region', { name: 'Lesson page' })).toBeVisible();
            expect(screen.queryByRole('region', { name: 'Score' })).not.toBeInTheDocument();
        } finally {
            restoreMatchMedia();
        }
    });

    const mockSwitchableViewport = (phone: boolean) => {
        const original = window.matchMedia;
        const listeners = new Set<() => void>();
        Object.defineProperty(window, 'matchMedia', {
            configurable: true,
            writable: true,
            value: (query: string) => ({
                matches: query === '(max-width: 39.99rem)' ? phone : false,
                media: query,
                addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
                removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
            }),
        });
        return {
            setPhone: (next: boolean) => {
                phone = next;
                act(() => listeners.forEach((listener) => listener()));
            },
            restore: () =>
                Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: original }),
        };
    };

    it('keeps an unsaved note in Notes when the window narrows to a phone', async () => {
        const viewportSize = mockSwitchableViewport(false);
        try {
            installLessonPageSupabase([]);
            renderViewer(`/doc/${DOC_ID}`);
            await userEvent.click(await screen.findByRole('button', { name: 'Notes' }));
            expect(screen.getByTestId('notes-panel')).toHaveAttribute('data-docked', 'true');
            await userEvent.type(screen.getByLabelText('Stub note'), 'Keep this');

            viewportSize.setPhone(true);

            expect(screen.getByTestId('notes-panel')).toHaveAttribute('data-docked', 'false');
            expect(screen.getByLabelText('Stub note')).toHaveValue('Keep this');
        } finally {
            viewportSize.restore();
        }
    });

    it('on a phone, a page opened from Notes shows the Lesson page pane', async () => {
        const restoreMatchMedia = mockPhoneViewport(true);
        try {
            installLessonPageSupabase([lessonPageRow()]);
            renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
            await screen.findByTestId('lesson-page-surface');
            await userEvent.click(screen.getByRole('button', { name: 'Score' }));
            expect(screen.getByRole('button', { name: 'Lesson page' })).toHaveAttribute('aria-pressed', 'false');

            notesPanelOpens.id = PAGE_ID;
            await userEvent.click(screen.getByRole('button', { name: 'Notes' }));
            await userEvent.click(screen.getByRole('button', { name: 'Stub open page' }));

            expect(screen.getByRole('button', { name: 'Lesson page' })).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByRole('region', { name: 'Lesson page' })).toBeVisible();
        } finally {
            restoreMatchMedia();
        }
    });

    it('tells Notes the score is read-only when it is archived', async () => {
        fetchDocument.mockResolvedValueOnce(serverDoc({ page_count: 2, archived_at: '2026-12-01T00:00:00Z' }));
        installLessonPageSupabase([]);
        renderViewer(`/doc/${DOC_ID}`);
        await userEvent.click(await screen.findByRole('button', { name: 'Notes' }));

        expect(screen.getByTestId('notes-panel')).toHaveAttribute('data-read-only', 'true');
    });

    it('propagates read-only state to the lesson page when seat is read-only, score is archived, or student_can_draw is false', async () => {
        // 1. Read-only Academy seat
        fetchSeatReadOnly.mockResolvedValueOnce(true);
        installLessonPageSupabase([lessonPageRow()]);
        const seatView = renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        const seatSurface = await screen.findByTestId('lesson-page-surface');
        await waitFor(() => expect(viewport()).toHaveAttribute('data-sync-can-write', 'false'));
        expect(seatSurface).toHaveAttribute('data-readonly', 'true');
        expect(screen.queryByText('Drawing here')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
        seatView.unmount();

        // 2. Archived score
        fetchDocument.mockResolvedValueOnce(serverDoc({ page_count: 2, archived_at: '2026-12-01T00:00:00Z' }));
        installLessonPageSupabase([lessonPageRow()]);
        const archivedView = renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        const archivedSurface = await screen.findByTestId('lesson-page-surface');
        expect(viewport()).toHaveAttribute('data-sync-can-write', 'false');
        expect(archivedSurface).toHaveAttribute('data-readonly', 'true');
        expect(screen.queryByText('Drawing here')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
        archivedView.unmount();

        // 3. Student on a shared page with student_can_draw=false cannot draw
        fetchMyRole.mockResolvedValueOnce('editor');
        installLessonPageSupabase([lessonPageRow({ student_user_id: SESSION.user.id, student_can_draw: false })]);
        const lockedStudentView = renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        const lockedSurface = await screen.findByTestId('lesson-page-surface');
        expect(lockedSurface).toHaveAttribute('data-readonly', 'true');
        expect(screen.queryByText('Drawing here')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
        lockedStudentView.unmount();

        // 4. Nearby case: student on a shared page with student_can_draw=true CAN draw, still cannot Add page
        fetchMyRole.mockResolvedValueOnce('viewer');
        installLessonPageSupabase([lessonPageRow({ student_user_id: SESSION.user.id, student_can_draw: true })]);
        renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
        const drawableSurface = await screen.findByTestId('lesson-page-surface');
        expect(drawableSurface).toHaveAttribute('data-readonly', 'false');
        expect(screen.getByText('Drawing here')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '+ Add page' })).not.toBeInTheDocument();
    });

    it('shows rejected and held sync notices while the phone lesson page tab is active', async () => {
        const restoreMatchMedia = mockPhoneViewport(true);
        try {
            installLessonPageSupabase([lessonPageRow()]);
            renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
            await screen.findByTestId('lesson-page-surface');
            expect(screen.getByRole('region', { name: 'Lesson page' })).toBeVisible();

            act(() => {
                lastSync.current?.onRejected?.({ annotationId: 'p-1', opType: 'create', reason: 'no draw rights' });
                lastSync.current?.onHeld?.({ reason: 'archived', pendingMarks: 1 });
            });

            expect(screen.getByText(/One of your changes couldn’t be saved and was undone/i)).toBeVisible();
            expect(screen.getByText(/This score is archived: 1 change is saved only on this device/i)).toBeVisible();

            await userEvent.click(screen.getByRole('button', { name: 'Score' }));
            expect(screen.getByText(/One of your changes couldn’t be saved and was undone/i)).toBeVisible();
            expect(screen.getByText(/This score is archived: 1 change is saved only on this device/i)).toBeVisible();
        } finally {
            restoreMatchMedia();
        }
    });

    it('reveals the score on phone when acting on history and leaves the score editable after restore', async () => {
        const restoreMatchMedia = mockPhoneViewport(true);
        storeReady.enabled = true;
        try {
            installLessonPageSupabase([lessonPageRow()]);
            renderViewer(`/doc/${DOC_ID}?lessonPage=${PAGE_ID}`);
            await screen.findByTestId('lesson-page-surface');
            await waitFor(() => expect(historyCallbacks.current).not.toBeNull());
            expect(screen.getByRole('region', { name: 'Lesson page' })).toBeVisible();

            act(() => historyCallbacks.current?.onRevealScore?.());
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();
            expect(screen.queryByRole('region', { name: 'Lesson page' })).not.toBeInTheDocument();

            act(() => historyCallbacks.current?.onRestore?.());
            expect(screen.getByTestId('search').textContent).toBe('');
            expect(screen.getByRole('region', { name: 'Score' })).toBeVisible();
            expect(viewport()).toHaveAttribute('data-readonly', 'false');
        } finally {
            storeReady.enabled = false;
            restoreMatchMedia();
        }
    });
});
