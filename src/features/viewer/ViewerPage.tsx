import {
    lazy,
    startTransition,
    Suspense,
    useCallback,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router';

import { isRegisteredSession, presenceNameOf, userTypeOf, useSession } from '@/features/auth/session';
import { UpgradeBanner } from '@/features/auth/UpgradeBanner';
import { CallStartedNotice } from '@/features/call/CallStartedNotice';
import { registerCallSurface } from '@/features/call/callSurface';
import { FollowNotice, ShareScoreNotice } from '@/features/call/FollowNotice';
import { LessonCallButton } from '@/features/call/LessonCallButton';
import { useLessonCallContext } from '@/features/call/lessonCallContext';
import { useLessonCallEntry } from '@/features/call/useLessonCallEntry';
import { ShareExportMenu } from '@/features/export/ShareExportMenu';
import { makeCloudClassifyFn } from '@/features/import/analyzeApi';
import { buildCleanFn } from '@/features/import/cleanReplace';
import { ImportScanButton } from '@/features/import/ImportScanButton';
import { UPLOAD_ACCEPT, prepareUploadFile } from '@/features/import/prepareUpload';
import {
    cacheDocumentBytes,
    cacheStreamedDocument,
    ensureDocumentPageCount,
    fetchDocument,
    fetchMyRole,
    fetchDocumentAndRole,
    fetchSeatReadOnly,
    isCloudDocId,
    loadDocumentFile,
    loadDocumentOffline,
    loadDocumentSource,
    prefetchScoreUrl,
    purgeLocalDocument,
} from '@/features/library/documentsService';
import { getMemoryThumbnailUrl } from '@/features/library/thumbnailService';
import { removeCachedLibraryDocument } from '@/features/library/libraryBootstrap';
import {
    consumeViewerHandoff,
    createOneShotDownloadClaim,
    discardPrefetchedDownload,
    type ViewerHandoff,
} from '@/features/viewer/viewerHandoff';
import { usePlayback } from '@/features/playback/usePlayback';
import { useScoreAnalysis } from '@/features/playback/useScoreAnalysis';
import { canDrawOnPage, sharedWithStudent } from '@/features/notes/lessonAccess';
import { listLessonPages } from '@/features/notes/lessonPagesService';
import { NotesPanel } from '@/features/notes/NotesPanel';
import { CopySwitcherMenu } from '@/features/roster/CopySwitcherMenu';
import { ShareDialog } from '@/features/share/ShareDialog';
import { EndedSignInInkPrompt } from '@/features/student/EndedSignInInkPrompt';
import { type KnownScore, useEndedSignInInkPrompt } from '@/features/student/useEndedSignInInkPrompt';
import { signOutEndedStudent } from '@/features/student/endedSignIn';
import { fetchAccountDeleted, fetchSignInStillValid } from '@/features/student/studentApi';
import { LessonHistoryButton } from '@/features/viewer/history/LessonHistoryButton';
import { LessonPagePane } from '@/features/viewer/lessonPage/LessonPagePane';
import { PlayAlongButton } from '@/features/viewer/PlayAlongButton';
import { LinkViewerCount, PresenceBar } from '@/features/viewer/presence/PresenceBar';
import { usePresenceMembers } from '@/features/viewer/presence/usePresenceMembers';
import { previewAllowed, usePublishedPreview } from './pdf/firstPagePreview';
import { PdfViewport } from '@/features/viewer/PdfViewport';
import { PdfProvider, type PdfSource, type StreamedPdfSource } from '@/features/viewer/pdf/PdfProvider';
import { warmPdfWorker } from '@/features/viewer/pdf/pdfWorker';
import type { ProgressiveDownload } from '@/features/viewer/pdf/progressiveDownload';
import { ScoreSourceButton } from '@/features/viewer/ScoreSourceButton';
import { StandModeButton } from '@/features/viewer/stand/StandOverlay';
import { InkSaveFailedNotice } from '@/features/viewer/InkSaveFailedNotice';
import { LocalViewerFrame } from '@/features/viewer/LocalViewerFrame';
import { ViewerNotice, ViewerNoticeRegion } from '@/features/viewer/ViewerNotice';
import { SyncHeldNotice, SyncRejectedNotice } from '@/features/viewer/SyncRejectedNotice';
import { ViewerHeader } from '@/features/viewer/ViewerHeader';
import type { ViewerSyncHandle } from '@/features/viewer/ViewerBackendContext';
import { backLinkFor, useCopyStudent, useScoreCopies } from '@/features/viewer/useScoreCopies';
import { features } from '@/lib/features';
import { getLocalDoc, localDocId, putLocalDoc } from '@/lib/localDocs';
import { recentPageKey } from '@/features/viewer/pdf/recentPage';
import { scoreTrial, trialTiming } from '@/lib/scoreTrial';
import { perfMark } from '@/lib/perf';
import { chosenPresenceName, linkViewerCount, presenceLabel } from '@/lib/presenceName';
import { useDelayedFlag } from '@/lib/useDelayedFlag';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { isTransportFailure, useOnline } from '@/lib/useOnline';
import { useViewerStore } from '@/state/store';
import type { AnnotationStore } from '@/sync/annotationStore';
import { rememberScoreSource } from '@/sync/inkRecovery';
import type { SyncHold, SyncRejection, SyncStatus } from '@/sync/syncEngine';
import { CALL_VIEWING_TITLE_MAX, type PresencePeer } from '@/sync/wire';
import type { DocumentRow, LessonPageRow, MemberRole } from '@/types/database';
import type { ScoreData } from '@/types/scoreData';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { Segmented } from '@/ui/Segmented';
import { ACTIVE_LABEL_ONLY, SwapLabel } from '@/ui/SwapLabel';
import { buttonClassName, linkClassName } from '@/ui/classNames';
import { INK_TEXT_ACTION } from '@/ui/onInk';

// Vite needs a static condition to drop both import trees. Tests switch features.playalong at runtime.
const PLAYALONG_SHIPPED = !import.meta.env.PROD || import.meta.env.VITE_FEATURE_PLAYALONG === '1';
const notShipped = () => Promise.reject(new Error('Play-along is not in this build'));
const TransportBar = lazy(() =>
    PLAYALONG_SHIPPED
        ? import('@/features/playback/TransportBar').then((m) => ({ default: m.TransportBar }))
        : notShipped(),
);
const Studio = lazy(() =>
    PLAYALONG_SHIPPED ? import('@/features/playback/studio/Studio').then((m) => ({ default: m.Studio })) : notShipped(),
);

const PHONE = '(max-width: 39.99rem)';
type PhonePane = 'score' | 'page';
type PageTarget = { docId: string; pageId: string };
const NO_PEERS: PresencePeer[] = [];

/**
 * What a confirmed row contributes to a cache-painted one before (or instead
 * of) the full swap: the archive state, and the provenance the offline row
 * cannot carry (the viewer's Source button reads it).
 */
const confirmedMeta = (doc: DocumentRow) => ({
    owner_id: doc.owner_id,
    storage_path: doc.storage_path,
    archived_at: doc.archived_at,
    copy_kind: doc.copy_kind ?? null,
    source_url: doc.source_url ?? null,
    source_filename: doc.source_filename ?? null,
    source_license: doc.source_license ?? null,
    source_attribution: doc.source_attribution ?? null,
});

export const ViewerPage = () => {
    const { documentId } = useParams<{ documentId: string }>();
    if (!documentId) {
        return null;
    }
    return isCloudDocId(documentId) ? <CloudViewer docId={documentId} /> : <LocalViewer docId={documentId} />;
};

// ---------------------------------------------------------------------------
// Cloud documents: auth-gated, role-aware, synced.

/**
 * A first open on this device: the score streams from a signed URL and shows
 * page 1 long before the file is in (PdfProvider). Carries what caching the
 * finished download needs.
 */
interface ScoreStream extends StreamedPdfSource {
    doc: DocumentRow;
    /** The role confirmed when the stream started, if any (see loadDocumentFile's `role`). */
    role: MemberRole | undefined;
}

interface CloudDocState {
    doc: DocumentRow;
    role: MemberRole | null;
    /** What the viewer renders: the bytes, or a ScoreStream still downloading. */
    pdf: PdfSource;
    /**
     * The whole file (import scan, clean-up). Null while a first open is
     * still streaming; set, and cached for offline use, when it finishes.
     */
    bytes: ArrayBuffer | null;
    /**
     * No role to go on: a warm Dexie paint whose cache row stored none (a
     * score cached by an older build, or by a share link). Read-only, and no
     * sync, until the server says what this account may do — a guessed role
     * must never grant writes. Cleared by the server's answer.
     */
    provisional?: boolean;
    /**
     * Painted with the role this device stored the last time the server
     * vouched for it, and not re-confirmed on this visit yet. That role
     * applies at once — editing and sync start without waiting on a network
     * that may be minutes away, or absent — and the server's answer, whenever
     * it comes, replaces it (a lowered role turns the viewer read-only, and
     * the engine rolls back anything the server then refuses, saying so).
     * Owner and export chrome still wait for the answer.
     */
    unconfirmed?: boolean;
}

/** A first open while the browser is offline: there is nothing on this device to show. */
const OFFLINE_NO_COPY_MESSAGE =
    'You’re offline, and this score isn’t saved on this device yet. It will open when you reconnect.';
/**
 * A first open that never got an answer although the browser says it is
 * online (DNS, a blocker, an outage) — no 'online' event will come, so it is
 * retried on a timer.
 */
const UNREACHABLE_NO_COPY_MESSAGE =
    'Couldn’t reach Cleffy to open this score. Check your connection — we’ll keep trying.';
/** A first open the server failed (its "no" is the not-found message instead). */
const OPEN_FAILED_MESSAGE = 'Couldn’t open this score. Try again in a moment.';
/** Load errors that asking again can fix: they get Try again, and a timer. */
const RETRYABLE_OPEN_MESSAGES: ReadonlySet<string> = new Set([
    OFFLINE_NO_COPY_MESSAGE,
    UNREACHABLE_NO_COPY_MESSAGE,
    OPEN_FAILED_MESSAGE,
]);
const CONFIRM_RETRY_BASE_MS = 5000;
const CONFIRM_RETRY_MAX_MS = 60_000;

/** What a first open (nothing on this device) says when it failed. The raw text goes to the console. */
const firstOpenFailure = (err: unknown): string => {
    console.warn('Could not open the score', err);
    if (!isTransportFailure(err)) {
        return OPEN_FAILED_MESSAGE;
    }
    return navigator.onLine === false ? OFFLINE_NO_COPY_MESSAGE : UNREACHABLE_NO_COPY_MESSAGE;
};

const accessChangedNotice = (role: MemberRole | null): string =>
    role === 'editor' || role === 'owner'
        ? 'Your access changed: you can now edit this score.'
        : features.shareV2
          ? 'Your access changed to view only.'
          : 'Your access changed: you can now only view this score.';

/**
 * Shown when the server says this account can no longer see the score. Neutral
 * on purpose: deleting a score ends every membership too (the same broadcast
 * reaches members and the owner's own other tabs), and the client cannot tell
 * which happened.
 */
const ACCESS_REVOKED_MESSAGE = 'This score is no longer available to you — it was deleted, or your access was removed.';

/** Shown for the moment it takes to sign out once the teacher ended this sign-in. */
const SIGN_IN_ENDED_MESSAGE = 'Your teacher changed your access. Signing you out…';

/**
 * Why this account just lost the score in the open viewer, which decides what
 * happens once the viewport (and its sync engine) has unmounted:
 *  - 'removed' / 'denied': the server says no — purge, then explain. For a
 *    roster student, asked once more first: their teacher archiving them or
 *    resetting their access reads exactly like an unassign here, and is 'ended'.
 *  - 'ended': the server ended this sign-in (a roster student's teacher) — sign
 *    out keeping what is queued on the device for the next sign-in, then say
 *    why on the student sign-in page. Nothing is purged. Unless the account
 *    was deleted with its teacher: then there is no next sign-in, and what it
 *    queued is discarded and said to be (endedSignIn.ts).
 *  - 'left': the user chose to leave — purge, then go back to the library.
 */
type AccessLoss = 'removed' | 'denied' | 'ended' | 'left';

const CloudViewer = ({ docId }: { docId: string }) => {
    const { session, loading } = useSession();
    const navigate = useNavigate();
    useEffect(() => {
        perfMark('viewer-mount');
    }, []);
    const [handoff] = useState<ViewerHandoff | null>(() => consumeViewerHandoff(docId));
    const activeHandoff = handoff?.doc.id === docId ? handoff : null;
    // Two matched dev settings model a device without a local copy. Neither
    // deletes local data or changes the ordinary viewer's offline behavior.
    const simulateColdOpen = scoreTrial === 'remote' || scoreTrial === 'cover';
    const previewSrc = simulateColdOpen ? undefined : getMemoryThumbnailUrl(docId);

    /**
     * CloudViewer is not keyed by docId: on a switch to another score, the
     * last one's state stands until the new one's loads. Nothing reads it
     * meanwhile, so its pages are never shown under the new score's ink.
     */
    const [loadedState, setState] = useState<CloudDocState | null>(() => {
        if (!activeHandoff) {
            return null;
        }
        if (activeHandoff.signedUrl) {
            const role = activeHandoff.role ?? 'owner';
            const claimDownload = activeHandoff.prefetchedDownload
                ? createOneShotDownloadClaim(activeHandoff.prefetchedDownload)
                : undefined;
            return {
                doc: activeHandoff.doc,
                role,
                pdf: { url: activeHandoff.signedUrl, claimDownload, doc: activeHandoff.doc, role },
                bytes: null,
                unconfirmed: true,
            };
        }
        if (activeHandoff.bytes) {
            const role = activeHandoff.role ?? 'owner';
            return {
                doc: activeHandoff.doc,
                role,
                pdf: activeHandoff.bytes,
                bytes: activeHandoff.bytes,
                unconfirmed: true,
            };
        }
        return null;
    });
    const state = loadedState?.doc.id === docId ? loadedState : null;
    const [loadError, setLoadError] = useState<string | null>(null);
    const [syncStatus, setSyncStatus] = useState<SyncStatus>('syncing');
    const online = useOnline();
    /**
     * Marks whose change the server refused for good (rolled back) since the
     * last dismiss, tagged with the score they belong to: CloudViewer is not
     * keyed by docId, so a client-side switch to another score must not carry
     * this one's notice over.
     */
    const [rejected, setRejected] = useState<{ docId: string; ids: ReadonlySet<string> } | null>(null);
    const rejectedCount = rejected?.docId === docId ? rejected.ids.size : 0;
    /** Changes kept on this device because the score is archived (see SyncHold). */
    const [held, setHeld] = useState<{
        docId: string;
        pendingMarks: number;
        reason: 'archived' | 'seat-read-only';
    } | null>(null);
    const heldCount = held?.docId === docId ? held.pendingMarks : 0;
    const [shareOpen, setShareOpen] = useState(false);
    const [notesOpen, setNotesOpen] = useState(false);
    // Play-along transport: hidden until the reader asks for it. Nothing about
    // the analysis starts on its own — Generate inside the panel is the only
    // thing that requests an OMR run.
    const [playAlongOpen, setPlayAlongOpen] = useState(false);
    const [presence, setPresence] = useState<{ docId: string; peers: PresencePeer[] } | null>(null);
    const peers = presence?.docId === docId ? presence.peers : NO_PEERS;
    const [pageRefreshKey, setPageRefreshKey] = useState(0);
    const refreshPage = useCallback(() => setPageRefreshKey((key) => key + 1), []);
    const [annotationStore, setAnnotationStore] = useState<AnnotationStore | null>(null);
    /** Bumped by the "couldn't be saved" banner's Export to open the Export menu. */
    const [exportSignal, setExportSignal] = useState(0);
    /** How far the notices over the score reach down it (ViewerNoticeRegion). */
    const [noticeInset, setNoticeInset] = useState(0);
    const [staleBytes, setStaleBytes] = useState(false);
    const [accessLoss, setAccessLoss] = useState<AccessLoss | null>(null);
    /** "Your access changed" banner after a live role change. */
    const [accessNotice, setAccessNotice] = useState<string | null>(null);
    /**
     * This account's Academy seat is read-only (its academy is over its seat
     * limit): the server refuses its every write and its live ink, on any
     * score, so the viewer is view only. Tagged with the account it was read
     * for. Asked on open, again whenever access is re-checked (the server
     * sends the membership hint when a seat changes either way), and set when
     * the sync engine holds a refused change for this reason.
     */
    const [seat, setSeat] = useState<{ userId: string; readOnly: boolean } | null>(null);
    const accessCheckInFlight = useRef(false);
    /** A change arrived while a check was running; that check may have read the role before it. */
    const accessRecheckPending = useRef(false);
    /**
     * Latest state for the access re-check, which runs outside render. Kept in
     * step with the commit (a layout effect, not a passive one): a membership
     * event that lands after the viewport is on screen but before passive
     * effects have run must not find the state from before it, or none at all,
     * and drop the re-check.
     */
    const stateRef = useRef(state);
    /** The score as last open, for the ended-sign-in prompt's Export after the viewer has closed. */
    const lastScoreRef = useRef<KnownScore | null>(null);
    const endedInk = useEndedSignInInkPrompt();
    useLayoutEffect(() => {
        stateRef.current = state;
        if (state) {
            lastScoreRef.current = { title: state.doc.title, doc: state.doc, role: state.role };
        }
    }, [state]);
    // The PDF and title, for Export of ink this account still holds here
    // after it signs out (SignedOutInkNotice), when sign-out has cleared the
    // device's copy. Kept by inkRecovery only while such ink is held.
    const sourceTitle = state?.doc.title;
    const sourceBytes = state?.bytes ?? undefined;
    useEffect(() => {
        if (!sourceTitle) {
            return;
        }
        return rememberScoreSource(docId, sourceTitle, sourceBytes);
    }, [docId, sourceTitle, sourceBytes]);

    const userId = session?.user.id;
    const previewStream =
        state && !(state.pdf instanceof ArrayBuffer) && state.pdf.url ? (state.pdf as ScoreStream).doc : undefined;
    const canPreview =
        (scoreTrial === 'cover' || scoreTrial === 'draft') &&
        state &&
        previewAllowed(
            userId,
            state.role,
            !state.provisional && !state.unconfirmed && !accessLoss && !staleBytes,
            state.doc,
            previewStream,
        );
    const publishedPreview = usePublishedPreview(scoreTrial === 'cover' && canPreview ? state.doc : null);

    /**
     * Re-read this account's role after the server said it may have changed
     * (membership broadcast, refused channel join, reconnect). The broadcast
     * payload is only a hint; PostgREST is checked per request, so its answer
     * is the truth. A transport failure changes nothing — the next event or
     * reconnect asks again.
     *
     * One check at a time, but an event that lands mid-check is never dropped:
     * the running check may have read the role just before that change
     * committed (editor, then viewer, in quick succession), so it is followed
     * by exactly one more.
     */
    const recheckAccess = useCallback(() => {
        refreshPage();
        if (!userId) {
            return;
        }
        if (accessCheckInFlight.current) {
            accessRecheckPending.current = true;
            return;
        }
        accessCheckInFlight.current = true;

        /** One read of the server's answer. Resolves true once access is gone (nothing left to re-check). */
        const checkOnce = async (): Promise<boolean> => {
            const [docResult, roleResult, seatResult] = await Promise.allSettled([
                fetchDocument(docId),
                fetchMyRole(docId, userId),
                fetchSeatReadOnly(),
            ]);
            // Unanswered: keep what is shown; the next hint or reconnect asks again.
            if (seatResult.status === 'fulfilled') {
                setSeat({ userId, readOnly: seatResult.value });
            }
            if (docResult.status !== 'fulfilled') {
                return false;
            }
            const doc = docResult.value;
            if (!doc) {
                setState(null);
                setShareOpen(false);
                setLoadError(ACCESS_REVOKED_MESSAGE);
                setAccessLoss('removed');
                return true;
            }
            if (roleResult.status !== 'fulfilled') {
                return false;
            }
            const role = roleResult.value;
            const current = stateRef.current;
            // A cache paint is confirmed by the load effect, not here.
            if (!current || current.provisional || current.unconfirmed) {
                return false;
            }
            // Archived or restored with the role unchanged (the realtime
            // channel asks after either, 20261022120200): the badge and
            // read-only follow the score, not only the role.
            const archiveChanged = (current.doc.archived_at === null) !== (doc.archived_at === null);
            if (current.role === role && !archiveChanged) {
                return false;
            }
            // Read-only follows from the new role or archive state, and the
            // viewport restarts sync with it — rejoining the channel, which is
            // when Realtime re-evaluates what this account may send.
            setState((prev) => (prev ? { ...prev, role, doc: { ...prev.doc, archived_at: doc.archived_at } } : prev));
            // A follow-up check compares against this, not what the ref holds
            // until the next commit.
            stateRef.current = { ...current, role, doc: { ...current.doc, archived_at: doc.archived_at } };
            if (current.role !== role) {
                setAccessNotice(accessChangedNotice(role));
            }
            return false;
        };

        void (async () => {
            try {
                for (;;) {
                    accessRecheckPending.current = false;
                    const gone = await checkOnce();
                    if (gone || !accessRecheckPending.current) {
                        break;
                    }
                }
            } finally {
                accessCheckInFlight.current = false;
                accessRecheckPending.current = false;
            }
        })();
    }, [refreshPage, docId, userId]);

    const settleAccessLoss = useEffectEvent((accountId: string, isCancelled: () => boolean) => {
        void (async () => {
            if (accessLoss === 'ended') {
                const accountDeleted = await fetchAccountDeleted().catch(() => false);
                const last = lastScoreRef.current;
                if (!(await endedInk.askFirst(accountId, accountDeleted, last ? { [docId]: last } : undefined))) {
                    return;
                }
                const state = await signOutEndedStudent(accountDeleted);
                navigate('/student', { replace: true, state });
                return;
            }
            if (accessLoss !== 'left' && userTypeOf(session) === 'student') {
                const stillValid = await fetchSignInStillValid(null).catch(() => null);
                if (isCancelled()) {
                    return;
                }
                if (stillValid === false) {
                    setLoadError(SIGN_IN_ENDED_MESSAGE);
                    setAccessLoss('ended');
                    return;
                }
                if (stillValid === null) {
                    return;
                }
            }
            await purgeLocalDocument(docId).catch(() => undefined);
            await removeCachedLibraryDocument(accountId, docId).catch(() => undefined);
            if (!isCancelled() && accessLoss === 'left') {
                navigate(isRegisteredSession(session) ? '/library' : '/', { replace: true });
            }
        })();
    });

    useEffect(() => {
        if (!accessLoss || !userId) {
            return;
        }
        let cancelled = false;
        settleAccessLoss(userId, () => cancelled);
        return () => {
            cancelled = true;
        };
    }, [accessLoss, docId, userId]);

    useEffect(() => {
        if (!userId) {
            return;
        }
        let cancelled = false;
        fetchSeatReadOnly()
            .then((readOnly) => {
                if (!cancelled) {
                    setSeat({ userId, readOnly });
                }
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [userId]);

    const onStoreReady = useCallback((store: AnnotationStore) => setAnnotationStore(store), []);

    /** Another member replaced the PDF (import cleanup) — offer a refresh. */
    const onDocReplaced = useCallback((contentRev: number) => {
        setState((prev) => {
            if (prev && contentRev > (prev.doc.content_rev ?? 0)) {
                setStaleBytes(true);
            }
            return prev;
        });
    }, []);

    const refreshBytes = useCallback(async () => {
        const doc = await fetchDocument(docId);
        if (!doc) {
            return;
        }
        const opened = await loadDocumentFile(doc, { userId });
        setState((prev) => (prev ? { ...prev, doc: opened.doc, pdf: opened.bytes, bytes: opened.bytes } : prev));
        setStaleBytes((opened.doc.content_rev ?? 0) < (doc.content_rev ?? 0));
    }, [docId, userId]);

    // Play-along: analysis lifecycle + the audio engine for this document.
    // Switched off for this release (src/lib/features.ts): a disabled analysis
    // stays 'unavailable' and never reads a status, polls, or requests an OMR
    // run, so usePlayback never has a score to build an engine (or fetch
    // samples) for.
    const playAlongEnabled = features.playalong;
    const { state: analysisState, generate, applyBroadcast } = useScoreAnalysis(docId, playAlongEnabled);
    const { playbackFeature, getEngine, warning, dismissWarning } = usePlayback(docId, analysisState);
    const [studioDocId, setStudioDocId] = useState<string | null>(null);
    const [approvedScore, setApprovedScore] = useState<ScoreData | null>(null);
    const studioButtonRef = useRef<HTMLButtonElement>(null);
    const score = playbackFeature?.score ?? null;
    if (studioDocId !== null && (studioDocId !== docId || !score)) {
        setStudioDocId(null);
    }
    if (approvedScore && approvedScore !== score) {
        setApprovedScore(null);
    }
    const studioOpen = playAlongEnabled && playAlongOpen && studioDocId === docId && score !== null;
    const showTransport = playAlongEnabled && playAlongOpen && !studioOpen;
    const reviewApproved = approvedScore !== null && approvedScore === score;
    const approveReview = () => setApprovedScore(score);
    const analysisInFlight = analysisState.kind === 'pending' || analysisState.kind === 'processing';

    const togglePlayAlong = () => {
        if (playAlongOpen) {
            // Closing the panel takes its controls away — never leave audio
            // running with nothing on screen to stop it.
            setStudioDocId(null);
            getEngine()?.pause();
        }
        setPlayAlongOpen(!playAlongOpen);
    };

    /** The server confirmed doc + role for this score on this visit (see the 'online' re-check). */
    const confirmedFor = useRef<string | null>(null);
    /** Bumped to ask the server again — the browser came back online before it had answered. */
    const [confirmAttempt, setConfirmAttempt] = useState(0);
    /**
     * The last attempt ended without the server confirming doc + role: the
     * score is painted under the stored role (or read-only, with none) and
     * is asked about again on a backoff while online — see the retry effect.
     */
    const [awaitingServer, setAwaitingServer] = useState(false);
    /** Timed retries since the server last answered, for their backoff. */
    const confirmRetries = useRef(0);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            // No session yet: on an SPA navigation the session is known
            // synchronously, and a cold start resolves it from local storage in
            // milliseconds — the effect re-runs then. Painting earlier would
            // show cached scores to a browser that turns out to be signed out.
            if (!userId) {
                return;
            }

            // A re-check after reconnecting keeps what is on screen: the same
            // bytes (a new buffer would reload the PDF) and the role in use.
            const current = stateRef.current?.doc.id === docId ? stateRef.current : null;

            // Warm open: paint from Dexie immediately with the role stored
            // there (see CloudDocState), then confirm in the background.
            // Start network metadata in parallel with Dexie so IDB open /
            // structured-clone latency never delays cold or warm confirmation.
            const handoffPath = activeHandoff?.doc.storage_path;
            const handoffUrlPrefetch = confirmAttempt === 0 ? activeHandoff?.scoreUrlPrefetch : undefined;
            const prefetch = current
                ? undefined
                : (handoffUrlPrefetch ??
                  (handoffPath ? prefetchScoreUrl(docId, handoffPath) : prefetchScoreUrl(docId)));
            if (!current) {
                // Its script loads alongside these lookups, not after them.
                warmPdfWorker();
            }
            trialTiming('confirm-start');
            const networkPromise =
                scoreTrial === 'join'
                    ? fetchDocumentAndRole(docId, userId)
                    : Promise.allSettled([fetchDocument(docId), fetchMyRole(docId, userId)]);
            const offline =
                current || simulateColdOpen ? null : await loadDocumentOffline(docId, userId).catch(() => null);
            if (!cancelled && offline) {
                setState({
                    doc: offline.doc,
                    role: offline.role,
                    pdf: offline.bytes,
                    bytes: offline.bytes,
                    ...(offline.cachedRole ? { unconfirmed: true } : { provisional: true }),
                });
                perfMark('viewer-cache-paint');
            }
            const held = current
                ? {
                      doc: current.doc,
                      bytes: current.bytes,
                      cachedRole: current.provisional ? null : current.role,
                  }
                : offline;

            const [docResult, roleResult] = await networkPromise;
            if (cancelled) {
                return;
            }

            if (docResult.status === 'fulfilled') {
                const confirmedDoc = docResult.value;
                if (!confirmedDoc) {
                    // The server ANSWERED, and the answer is no: deleted, or this
                    // account was never (or is no longer) a member. Drop the paint
                    // even if the role request rejected — a role throw must not
                    // keep another account's PDF on a shared device.
                    setState(null);
                    setLoadError('Score not found — it may have been deleted, or your access was revoked.');
                    // This account's own cached copy goes too: an owner who took
                    // the score back must not leave it readable offline. Only
                    // when the cache row was this account's — another account's
                    // copy on a shared device is not ours to throw away.
                    if (held) {
                        setAccessLoss('denied');
                    }
                    return;
                }
                const confirmedRole = roleResult.status === 'fulfilled' ? roleResult.value : null;
                if (roleResult.status === 'fulfilled') {
                    const before = stateRef.current;
                    if (
                        before?.doc.id === docId &&
                        confirmedFor.current !== docId &&
                        !before.provisional &&
                        before.role !== confirmedRole &&
                        (before.role === 'owner' || before.role === 'editor')
                    ) {
                        // The stored role was already in use (online or off);
                        // say why editing stopped.
                        setAccessNotice(accessChangedNotice(confirmedRole));
                    }
                    confirmedFor.current = docId;
                    confirmRetries.current = 0;
                    setAwaitingServer(false);
                    setState((prev) =>
                        prev?.doc.id === docId && (prev.provisional || prev.unconfirmed || prev.role !== confirmedRole)
                            ? {
                                  ...prev,
                                  doc: { ...prev.doc, ...confirmedMeta(confirmedDoc) },
                                  role: confirmedRole,
                                  provisional: undefined,
                                  unconfirmed: undefined,
                              }
                            : prev,
                    );
                    perfMark('viewer-confirmed');
                }
                // The role request failed: keep whatever role is in use (the
                // stored one, or none), still waiting on the server.
                if (roleResult.status === 'rejected') {
                    setAwaitingServer(true);
                }
                const pending = (prev: CloudDocState | null): Pick<CloudDocState, 'provisional' | 'unconfirmed'> =>
                    roleResult.status === 'fulfilled'
                        ? {}
                        : prev?.doc.id === docId && !prev.provisional
                          ? { unconfirmed: true }
                          : { provisional: true };
                // Stored with the bytes, so the next open without a network
                // knows what this account may do.
                const cacheRole = roleResult.status === 'fulfilled' ? (confirmedRole ?? undefined) : undefined;
                try {
                    // A re-check while this revision is still streaming in
                    // keeps that stream: there is nothing newer to load.
                    const streaming =
                        held !== null &&
                        held.bytes === null &&
                        (held.doc.content_rev ?? 0) >= (confirmedDoc.content_rev ?? 0);
                    const source = streaming
                        ? null
                        : await loadDocumentSource(confirmedDoc, {
                              preloaded: held?.bytes
                                  ? {
                                        bytes: held.bytes,
                                        contentRev: held.doc.content_rev ?? 0,
                                        archivedAt: held.doc.archived_at,
                                    }
                                  : undefined,
                              prefetch: held ? undefined : prefetch,
                              ...(simulateColdOpen ? { simulateColdOpen: true } : {}),
                              userId,
                              role: cacheRole,
                          });
                    // A streamed score's page count is backfilled when its
                    // download ends (onStreamComplete).
                    const opened = source?.doc ?? confirmedDoc;
                    const withPages = source?.bytes
                        ? await ensureDocumentPageCount(opened, source.bytes).catch(() => opened)
                        : opened;
                    if (!cancelled) {
                        const stream: ScoreStream | null = source?.url
                            ? {
                                  url: source.url,
                                  claimDownload: source.claimDownload,
                                  doc: withPages,
                                  role: cacheRole,
                              }
                            : null;
                        setState((prev) => {
                            const keep =
                                prev &&
                                prev.doc.id === withPages.id &&
                                (prev.doc.content_rev ?? 0) >= (withPages.content_rev ?? 0);
                            const next: Pick<CloudDocState, 'pdf' | 'bytes'> | null = keep
                                ? { pdf: prev.pdf, bytes: prev.bytes }
                                : source?.bytes
                                  ? { pdf: source.bytes, bytes: source.bytes }
                                  : stream
                                    ? { pdf: stream, bytes: null }
                                    : null;
                            if (!next) {
                                return prev;
                            }
                            return {
                                doc: withPages,
                                role: confirmedRole ?? prev?.role ?? 'viewer',
                                ...next,
                                ...pending(prev),
                            };
                        });
                        setLoadError(null);
                    } else if (source?.url) {
                        discardPrefetchedDownload(source.claimDownload?.());
                    }
                } catch (err) {
                    if (cancelled) {
                        return;
                    }
                    if (held) {
                        setState((prev) => {
                            // What is on screen stays: the cached paint, or a stream in flight.
                            const pdf = prev?.doc.id === docId ? prev.pdf : held.bytes;
                            if (!pdf) {
                                return prev;
                            }
                            return {
                                doc: { ...held.doc, ...confirmedMeta(confirmedDoc) },
                                role: confirmedRole ?? prev?.role ?? held.cachedRole ?? 'viewer',
                                pdf,
                                bytes: prev?.doc.id === docId ? prev.bytes : held.bytes,
                                ...pending(prev),
                            };
                        });
                        return;
                    }
                    setLoadError(firstOpenFailure(err));
                }
                return;
            }

            const bothTransport =
                isTransportFailure(docResult.reason) &&
                roleResult.status === 'rejected' &&
                isTransportFailure(roleResult.reason);
            if (held) {
                setAwaitingServer(true);
            }
            if (held && bothTransport && held.cachedRole) {
                // No server to ask: the last-known role is the best truth
                // there is. The 'online' re-check asks again on reconnect.
                setState((prev) =>
                    prev?.doc.id === docId ? { ...prev, provisional: undefined, unconfirmed: undefined } : prev,
                );
                return;
            }
            if (held) {
                // Stay as painted: a PostgREST throw is not "the server never
                // answered", and a missing stored role must not grant writes.
                return;
            }
            setLoadError(firstOpenFailure(docResult.reason));
        })();

        // Resist storage eviction — annotations and cached scores must survive
        // Safari's cleanup between rehearsals (plan §offline).
        void navigator.storage?.persist?.().catch(() => undefined);

        return () => {
            cancelled = true;
        };
    }, [
        docId,
        userId,
        confirmAttempt,
        simulateColdOpen,
        activeHandoff?.doc.storage_path,
        activeHandoff?.scoreUrlPrefetch,
    ]);

    // Back online before the server confirmed this score: ask it now. A role
    // read from the cache (or none at all) is re-verified, a provisional paint
    // can finally start syncing, and a first open that failed offline loads.
    useEffect(() => {
        const onOnline = () => {
            if (confirmedFor.current === docId) {
                return;
            }
            setLoadError((prev) => (prev !== null && RETRYABLE_OPEN_MESSAGES.has(prev) ? null : prev));
            setConfirmAttempt((n) => n + 1);
        };
        window.addEventListener('online', onOnline);
        return () => window.removeEventListener('online', onOnline);
    }, [docId]);

    // Online, and the server has not answered yet (a failed role confirm, a
    // first open that could not reach it): ask again on a backoff. Waiting for
    // an 'online' event would wait forever — the browser already is online.
    const retryOpen = loadError !== null && RETRYABLE_OPEN_MESSAGES.has(loadError);
    const askAgain = useCallback(() => {
        setLoadError((prev) => (prev !== null && RETRYABLE_OPEN_MESSAGES.has(prev) ? null : prev));
        setConfirmAttempt((n) => n + 1);
    }, []);
    useEffect(() => {
        if (!online || !(awaitingServer || retryOpen)) {
            return;
        }
        const attempt = confirmRetries.current;
        confirmRetries.current = attempt + 1;
        const timer = setTimeout(askAgain, Math.min(CONFIRM_RETRY_BASE_MS * 2 ** attempt, CONFIRM_RETRY_MAX_MS));
        return () => clearTimeout(timer);
    }, [online, awaitingServer, retryOpen, confirmAttempt, askAgain]);

    const streamStamp = useCallback((source: StreamedPdfSource) => {
        const stream = source as ScoreStream;
        const live = stateRef.current?.pdf === source ? stateRef.current : null;
        const doc =
            live && live.doc.storage_path === stream.doc.storage_path && live.doc.content_rev === stream.doc.content_rev
                ? live.doc
                : stream.doc;
        const role = live && !live.provisional && !live.unconfirmed ? (live.role ?? undefined) : stream.role;
        return { doc, role };
    }, []);

    /** Swap a stream still on screen for the whole file. */
    const replaceStream = useCallback(
        async (source: StreamedPdfSource, from: DocumentRow, role: MemberRole | undefined) => {
            const { doc, bytes } = await loadDocumentFile(from, { userId, role });
            setState((prev) =>
                prev?.pdf === source
                    ? {
                          ...prev,
                          doc: { ...prev.doc, content_rev: doc.content_rev, storage_path: doc.storage_path },
                          pdf: bytes,
                          bytes,
                      }
                    : prev,
            );
        },
        [userId],
    );

    /**
     * A first open finished streaming: this is the offline copy (and the
     * bytes the import tools need). A copy that moved onto its own file
     * meanwhile reopens from it; one whose row can no longer be read is not
     * kept, and the server is asked whether this account still has it.
     */
    const onStreamComplete = useCallback(
        (source: StreamedPdfSource, bytes: ArrayBuffer, count: Promise<number | undefined>) => {
            const { doc, role } = streamStamp(source);
            void (async () => {
                const current = await cacheDocumentBytes(doc, bytes, { userId, role });
                if (stateRef.current?.pdf !== source) {
                    return;
                }
                if (current && current !== doc) {
                    await replaceStream(source, current, role);
                } else if (current === null) {
                    recheckAccess();
                }
            })().catch((err: unknown) => console.warn('Could not keep the streamed score', err));
            setState((prev) => (prev?.pdf === source ? { ...prev, bytes } : prev));
            if (doc.page_count && doc.page_count > 0) return;
            void count
                .then((knownCount) => ensureDocumentPageCount(doc, bytes, knownCount))
                .then((withPages) => {
                    if (withPages.page_count !== doc.page_count) {
                        setState((prev) =>
                            prev?.pdf === source
                                ? { ...prev, doc: { ...prev.doc, page_count: withPages.page_count } }
                                : prev,
                        );
                    }
                })
                .catch(() => undefined);
        },
        [userId, streamStamp, recheckAccess, replaceStream],
    );

    /**
     * The viewer closed (or moved on) before a first open finished streaming:
     * the download carries on without it and still becomes the offline copy,
     * unless a copy of this revision or a newer one is cached by then (the
     * viewer moved on to a newer revision, or the score was reopened).
     */
    const onStreamAbandoned = useCallback(
        (source: StreamedPdfSource, download: ProgressiveDownload) => {
            const { doc, role } = streamStamp(source);
            cacheStreamedDocument(doc, download, { userId, role });
        },
        [userId, streamStamp],
    );

    /**
     * The stream failed (the signed URL refused, the connection dropped):
     * download the file whole instead, which also falls back to a stale
     * offline copy. Only if that fails too is the score unopenable.
     */
    const onStreamError = useCallback(
        (source: StreamedPdfSource, err: unknown) => {
            const stream = source as ScoreStream;
            console.warn('Streaming the score failed; downloading it whole', err);
            void replaceStream(source, stream.doc, stream.role).catch((fallbackErr: unknown) => {
                if (stateRef.current?.pdf !== source) {
                    return;
                }
                setState(null);
                setLoadError(firstOpenFailure(fallbackErr));
            });
        },
        [replaceStream],
    );

    const onStatus = useCallback((status: SyncStatus) => setSyncStatus(status), []);
    const onRejected = useCallback(
        (rejection: SyncRejection) =>
            setRejected((prev) => ({
                docId,
                ids: new Set(prev?.docId === docId ? prev.ids : []).add(rejection.annotationId),
            })),
        [docId],
    );
    const onHeld = useCallback(
        (hold: SyncHold) => {
            if (hold.reason === 'signed-out') {
                // Nothing more can be sent under this sign-in; the engine kept
                // the outbox, and the sign-out that follows keeps it too.
                setState(null);
                setShareOpen(false);
                setLoadError(SIGN_IN_ENDED_MESSAGE);
                setAccessLoss('ended');
                return;
            }
            setHeld({ docId, pendingMarks: hold.pendingMarks, reason: hold.reason });
            if (hold.reason === 'seat-read-only' && userId) {
                setSeat({ userId, readOnly: true });
            }
        },
        [docId, userId],
    );
    const [dismissedLivePage, setDismissedLivePage] = useState<PageTarget | null>(null);
    const onPeers = useCallback(
        (next: PresencePeer[]) => {
            setPresence({ docId, peers: next });
            setDismissedLivePage((target) =>
                target && next.some((peer) => peer.lessonPageId === target.pageId) ? target : null,
            );
            refreshPage();
        },
        [docId, refreshPage],
    );
    const presenceMembers = usePresenceMembers(docId, state?.role, peers, features.shareV2);
    // Referentially stable — the review panel's scan effect depends on it.
    const classify = useMemo(() => makeCloudClassifyFn(docId), [docId]);
    // Owner and export chrome waits for the server (or, offline, for the
    // stored role standing in for it); drawing and sync do not — see
    // CloudDocState.unconfirmed.
    const confirmed = state !== null && !state.provisional && !state.unconfirmed;
    const teachesCopies =
        confirmed && state.role === 'owner' && userTypeOf(session) !== 'student' && isRegisteredSession(session);
    const copyFamily = useScoreCopies(docId, teachesCopies);
    const scoreCopies = copyFamily.copies;
    const studentCopy = teachesCopies && state.doc.copy_kind === 'student';
    const copyStudent = useCopyStudent(docId, studentCopy, copyFamily);

    // ?import=1 (post-upload prompt) auto-opens the import panel once; the
    // param is consumed so a refresh doesn't rescan (the AI pass costs money).
    const [searchParams, setSearchParams] = useSearchParams();
    const [connection, setConnection] = useState<ViewerSyncHandle | null>(null);
    const isPhone = useMediaQuery(PHONE);
    const focusedPageIndex = useViewerStore((s) => s.focusedPageIndex);
    const standMode = useViewerStore((s) => s.standMode);
    const [phoneChoice, setPhoneChoice] = useState<{ pageId: string; pane: PhonePane } | null>(null);
    const [followedPage, setFollowedPage] = useState<PageTarget | null>(null);
    const [loadedPage, setLoadedPage] = useState<LessonPageRow | null>(null);
    const urlPageId = searchParams.get('lessonPage') || null;
    const setUrlPage = useCallback(
        (id: string | null) => {
            const next = new URLSearchParams(searchParams);
            if (id) {
                next.set('lessonPage', id);
            } else {
                next.delete('lessonPage');
            }
            setSearchParams(next, { replace: true });
        },
        [searchParams, setSearchParams],
    );
    const lessonPageId = urlPageId ?? (followedPage?.docId === docId ? followedPage.pageId : null);
    const openPage = loadedPage?.document_id === docId && loadedPage.id === lessonPageId ? loadedPage : null;
    const advertisedPageId = state?.role === 'owner' && openPage && sharedWithStudent(openPage) ? openPage.id : null;
    useEffect(() => {
        connection?.setLessonPage?.(advertisedPageId);
    }, [connection, advertisedPageId]);

    const { reportViewing } = useLessonCallContext();
    const viewingTitle = confirmed ? state.doc.title.slice(0, CALL_VIEWING_TITLE_MAX) : null;
    useEffect(() => {
        if (viewingTitle === null) return;
        reportViewing({
            documentId: docId,
            ...(viewingTitle.trim() ? { title: viewingTitle } : {}),
            ...(advertisedPageId ? { lessonPageId: advertisedPageId } : {}),
        });
        return () => reportViewing(null);
    }, [reportViewing, docId, viewingTitle, advertisedPageId]);

    const teacher = peers.find((peer) => peer.userId !== userId && peer.userId === state?.doc.owner_id);
    const teacherName =
        teacher && teacher.name !== 'Collaborator' && (!presenceMembers || presenceMembers.has(teacher.userId))
            ? chosenPresenceName(teacher.name)
            : null;
    const livePageId = confirmed && state.role && state.role !== 'owner' ? teacher?.lessonPageId : undefined;
    const dismissed = dismissedLivePage?.docId === docId && dismissedLivePage.pageId === livePageId;
    useEffect(() => {
        if (!livePageId || !userId || livePageId === lessonPageId || dismissed) {
            return;
        }
        let current = true;
        void listLessonPages(docId)
            .then((rows) => {
                if (current && rows.some((page) => page.id === livePageId && sharedWithStudent(page, userId))) {
                    setFollowedPage({ docId, pageId: livePageId });
                    setPhoneChoice(null);
                    if (urlPageId) {
                        setUrlPage(null);
                    }
                }
            })
            .catch(() => undefined);
        return () => {
            current = false;
        };
    }, [docId, userId, livePageId, lessonPageId, urlPageId, setUrlPage, dismissed, pageRefreshKey]);
    const pageOpen = lessonPageId !== null && !state?.provisional;
    useEffect(() => {
        if (!pageOpen) {
            return;
        }
        const onVisibility = () => {
            if (document.visibilityState === 'visible') {
                refreshPage();
            }
        };
        window.addEventListener('focus', refreshPage);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            window.removeEventListener('focus', refreshPage);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [pageOpen, refreshPage]);
    const activePhonePane: PhonePane = lessonPageId && phoneChoice?.pageId === lessonPageId ? phoneChoice.pane : 'page';
    const openLessonPage = useCallback(
        (id: string) => {
            setDismissedLivePage(livePageId && livePageId !== id ? { docId, pageId: livePageId } : null);
            setPhoneChoice(null);
            setUrlPage(id);
        },
        [docId, livePageId, setUrlPage],
    );
    const clearLessonPage = useCallback(() => {
        setFollowedPage(null);
        setLoadedPage(null);
        setPhoneChoice(null);
        if (urlPageId) {
            setUrlPage(null);
        }
    }, [urlPageId, setUrlPage]);
    const closeLessonPage = useCallback(() => {
        if (livePageId === lessonPageId) {
            setDismissedLivePage({ docId, pageId: livePageId });
        }
        clearLessonPage();
    }, [docId, lessonPageId, livePageId, clearLessonPage]);
    const revealScore = useCallback(() => {
        if (lessonPageId) {
            setPhoneChoice({ pageId: lessonPageId, pane: 'score' });
        }
    }, [lessonPageId]);
    const [autoOpenImport] = useState(() => features.smartImport && searchParams.get('import') === '1');
    useEffect(() => {
        if (searchParams.get('import') === '1') {
            const next = new URLSearchParams(searchParams);
            next.delete('import');
            setSearchParams(next, { replace: true });
        }
    }, [searchParams, setSearchParams]);

    const lessonCall = useLessonCallEntry({
        userId: confirmed && state.role ? (userId ?? null) : null,
        registered: isRegisteredSession(session),
        owner: teachesCopies,
        rosterId: copyStudent?.rosterId ?? null,
    });

    if (endedInk.prompt) {
        // Up until the sign-out completes, whatever the session does meanwhile.
        return (
            <EndedSignInInkPrompt
                prompt={endedInk.prompt}
                signingOut={endedInk.signingOut}
                onSignOut={endedInk.proceed}
            />
        );
    }
    if (!loading && !session) {
        // Mid sign-out after the teacher ended it: the student sign-in page is next.
        return accessLoss === 'ended' ? null : <Navigate to="/" replace />;
    }
    if (loadError) {
        const escapeTo = isRegisteredSession(session) ? '/library' : '/';
        const escapeLabel = isRegisteredSession(session) ? 'Back to library' : 'Back to home';
        return (
            <main className="paper-page flex min-h-full flex-col items-center justify-center gap-3 p-8">
                <ErrorText className="max-w-md text-center">{loadError}</ErrorText>
                {RETRYABLE_OPEN_MESSAGES.has(loadError) ? (
                    <Button size="sm" variant="secondary" onClick={askAgain}>
                        Try again
                    </Button>
                ) : null}
                <Link to={escapeTo} className={linkClassName}>
                    {escapeLabel}
                </Link>
            </main>
        );
    }
    if (!state) {
        if (previewSrc) {
            return (
                <div className="fixed inset-0 flex flex-col">
                    <ViewerHeader
                        backTo={userTypeOf(session) === 'student' ? '/assignments' : '/library'}
                        backLabel={userTypeOf(session) === 'student' ? 'Assignments' : 'Library'}
                        title={activeHandoff?.doc.title ?? 'Opening score…'}
                    />
                    <main className="flex min-h-0 flex-1 items-start justify-center overflow-hidden bg-desk p-4">
                        <img
                            src={previewSrc}
                            alt=""
                            aria-hidden="true"
                            className="max-h-full max-w-full bg-white object-contain shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_20px_40px_-24px_rgba(28,25,23,0.5)]"
                        />
                    </main>
                </div>
            );
        }
        return (
            <main className="paper-page flex min-h-full items-center justify-center p-8">
                <LoadingText className="text-[15px]">Opening score…</LoadingText>
            </main>
        );
    }

    // Session may still be resolving on a warm Dexie open — paint the PDF anyway.
    const resolvedUserId = userId ?? '';
    // Past the plan's score cap. RLS refuses every annotation write on an archived
    // score (annotations_insert/annotations_update both test document_is_archived),
    // and a refusal is not transient, so the sync engine discards the op — a whole
    // lesson's marks drawn and silently dropped. Role alone would say `owner` here:
    // the archive is a billing state, not a membership one. loadDocumentBytes keeps
    // CachedPdf.archivedAt current for exactly this, so the offline open (which
    // synthesizes its row from the cache) reads it too.
    const archived = state.doc.archived_at !== null;
    // A read-only Academy seat writes nothing anywhere (RLS, Storage, live ink).
    // Dropping to view only restarts sync without the live-ink publisher, and
    // rejoins the channel -- which is when Realtime asks again what it may send.
    const seatReadOnly = seat?.userId === resolvedUserId && seat.readOnly;
    const viewerReadOnly = archived || seatReadOnly || !resolvedUserId || state.provisional === true;
    const readOnly = viewerReadOnly || (state.role !== 'owner' && state.role !== 'editor');
    const syncing = Boolean(resolvedUserId) && !state.provisional;
    const back = backLinkFor(copyStudent, studentCopy, isRegisteredSession(session));
    // A roster student's scores are their teacher's to assign and withdraw
    // (leave_document refuses an assigned score), so they get no Leave.
    const canLeave = userTypeOf(session) !== 'student';
    const ownBytes = state.bytes;
    const pageCount = state.doc.page_count;
    const scoreHeader =
        pageCount && pageCount > 0
            ? `Score · page ${Math.min(focusedPageIndex + 1, pageCount)} of ${pageCount}`
            : 'Score';
    const pageCanDraw = openPage && canDrawOnPage(openPage, state.role, resolvedUserId, viewerReadOnly);
    const notesDocked = notesOpen && !isPhone;
    const notesPanel = (
        <NotesPanel
            userId={resolvedUserId || null}
            documentId={docId}
            scoreTitle={state.doc.title}
            scoreExport={confirmed && session ? { doc: state.doc, role: state.role, session } : undefined}
            role={state.role === 'owner' ? 'owner' : 'member'}
            docked={!isPhone}
            readOnly={viewerReadOnly}
            onOpenPage={(id) => {
                setNotesOpen(false);
                openLessonPage(id);
            }}
            onClose={() => setNotesOpen(false)}
        />
    );
    const hideScore = pageOpen && isPhone && activePhonePane !== 'score' && !standMode;
    const hidePage = isPhone && activePhonePane !== 'page';
    const compactHeader = hideScore && state.role !== 'owner';
    const callStudentName = copyStudent?.name.trim() || null;
    const notesButton = (
        <button
            type="button"
            title="Practice notes — a journal by lesson day"
            aria-pressed={notesOpen}
            onClick={() => setNotesOpen((open) => !open)}
            className={buttonClassName('inkGhost', 'sm', INK_TEXT_ACTION)}
        >
            Notes
        </button>
    );

    const viewer = (
        // Lifted over floating UI while the score is in stand mode (PdfViewport).
        <div inert={studioOpen} className="fixed inset-0 flex flex-col has-[[data-stand-mode]]:z-[60]">
            <ViewerHeader
                backTo={back.to}
                backLabel={back.label}
                title={state.doc.title}
                copy={
                    scoreCopies ? (
                        <CopySwitcherMenu
                            title={state.doc.title}
                            current={docId}
                            originalId={scoreCopies.originalId}
                            copies={scoreCopies.copies}
                        />
                    ) : null
                }
                compact={compactHeader}
                primary={
                    compactHeader ? (
                        notesButton
                    ) : confirmed && state.role === 'owner' ? (
                        // "Share" is sharing the score with people (links, who has
                        // access); sending a copy of it is "Export", beside it.
                        <Button
                            variant="inkPrimary"
                            size="sm"
                            className="lg:rounded-xl lg:px-[18px] lg:text-[15px]"
                            title="Share this score — links, and who has access"
                            onClick={() => setShareOpen(true)}
                        >
                            Share
                        </Button>
                    ) : null
                }
            >
                <LessonCallButton
                    entry={lessonCall}
                    teacherName={teacherName}
                    studentName={copyStudent ? (callStudentName ?? 'your student') : null}
                />
                <StandModeButton />
                <PresenceBar
                    peers={peers}
                    selfUserId={resolvedUserId}
                    labelOf={(peer) => presenceLabel(peer, presenceMembers)}
                />
                {features.shareV2 && state.role === 'owner' ? <LinkViewerCount peers={peers} /> : null}
                {/* No engine yet (no role to sync under): say whether that is the network, or the server not having answered. */}
                <SyncDot status={syncing ? syncStatus : !online ? 'offline' : awaitingServer ? 'waiting' : 'syncing'} />
                {archived ? (
                    <span title="Read-only — over your plan’s score limit">
                        <Badge tone="warn">Archived</Badge>
                    </span>
                ) : seatReadOnly ? (
                    <span title="View only — your Academy seat is read-only">
                        <Badge tone="ink">view only</Badge>
                    </span>
                ) : readOnly ? (
                    <Badge tone="ink">view only</Badge>
                ) : null}
                {/* Needs the whole file: a first open shows it once the stream ends. */}
                {/* Smart import is off at launch (features.smartImport). */}
                {features.smartImport && annotationStore && confirmed && state.role === 'owner' && ownBytes ? (
                    <ImportScanButton
                        store={annotationStore}
                        docId={docId}
                        bytes={ownBytes}
                        classify={classify}
                        includeBornDigital
                        clean={buildCleanFn(state.doc, ownBytes, (updated, newBytes) => {
                            setState((prev) =>
                                prev ? { ...prev, doc: updated, pdf: newBytes, bytes: newBytes } : prev,
                            );
                        })}
                        autoOpen={autoOpenImport}
                    />
                ) : null}
                {annotationStore ? (
                    <LessonHistoryButton
                        store={annotationStore}
                        canRestore={!readOnly}
                        onRevealScore={pageOpen ? revealScore : undefined}
                        onRestore={pageOpen ? closeLessonPage : undefined}
                    />
                ) : null}
                {notesButton}
                {playAlongEnabled && analysisState.kind !== 'unavailable' ? (
                    <PlayAlongButton open={playAlongOpen} analyzing={analysisInFlight} onToggle={togglePlayAlong} />
                ) : null}
                {/* IMSLP source, license and credits — for everyone on the score (CC-BY). */}
                <ScoreSourceButton doc={state.doc} />
                {/*
                  Export loads from Dexie on demand — no third live ArrayBuffer for
                  the menu. The row lets it download the PDF when the cache has none.
                */}
                {confirmed ? (
                    <ShareExportMenu
                        docId={docId}
                        doc={state.doc}
                        role={state.role}
                        title={state.doc.title}
                        openSignal={exportSignal}
                    />
                ) : null}
                {confirmed && state.role !== 'owner' && state.role && canLeave ? (
                    // Members get the same dialog, minus the owner's controls:
                    // who else is here (editors) and a way to leave.
                    <button
                        type="button"
                        title="Who this score is shared with, and leaving it"
                        onClick={() => setShareOpen(true)}
                        className={buttonClassName('inkGhost', 'sm', INK_TEXT_ACTION)}
                    >
                        Sharing
                    </button>
                ) : null}
            </ViewerHeader>
            {/* The landmark for everything below the header — notices, the score
                and its floating controls — so none of it sits outside one. */}
            <main className="flex min-h-0 flex-1 flex-col bg-desk">
                {pageOpen && isPhone ? (
                    <div className="shrink-0 px-4 pt-3 sm:hidden">
                        <Segmented<PhonePane>
                            label="View"
                            size="lg"
                            value={activePhonePane}
                            options={[
                                { value: 'score', label: 'Score' },
                                { value: 'page', label: 'Lesson page', dot: livePageId === lessonPageId },
                            ]}
                            onChange={(pane) => setPhoneChoice({ pageId: lessonPageId, pane })}
                            className="w-full"
                        />
                    </div>
                ) : null}
                <div
                    ref={registerCallSurface}
                    className={
                        pageOpen
                            ? 'relative flex min-h-0 flex-1 flex-col sm:flex-row sm:gap-5 sm:px-5 sm:pt-4 sm:pb-[5.5rem]'
                            : `relative flex min-h-0 flex-1 ${notesDocked ? 'flex-row' : 'flex-col'}`
                    }
                >
                    {/* Every notice floats over the active pane in one region, so one
                        coming or going never moves the music (ViewerNotice), and stays
                        visible on phones even while the score pane is hidden. */}
                    <ViewerNoticeRegion onInsetChange={setNoticeInset}>
                        <UpgradeBanner isGuest={Boolean(session?.user.is_anonymous)} role={state.role} />
                        <CallStartedNotice />
                        <FollowNotice />
                        {teachesCopies && !state.doc.copy_kind && !copyFamily.pending ? (
                            <ShareScoreNotice
                                documentId={docId}
                                documentTitle={state.doc.title}
                                copies={scoreCopies?.copies ?? []}
                            />
                        ) : null}
                        {accessNotice ? (
                            <ViewerNotice>
                                <p className="min-w-0 flex-1">{accessNotice}</p>
                                <Button size="sm" variant="ghost" onClick={() => setAccessNotice(null)}>
                                    Dismiss
                                </Button>
                            </ViewerNotice>
                        ) : null}
                        <SyncRejectedNotice count={rejectedCount} onDismiss={() => setRejected(null)} />
                        <SyncHeldNotice count={heldCount} reason={held?.reason} />
                        <InkSaveFailedNotice
                            store={annotationStore}
                            onExport={confirmed ? () => setExportSignal((n) => n + 1) : undefined}
                        />
                        {staleBytes ? (
                            <ViewerNotice>
                                <p className="min-w-0 flex-1">
                                    The score file was updated (existing marks were made editable).
                                </p>
                                <Button size="sm" variant="secondary" onClick={() => void refreshBytes()}>
                                    Show the cleaned pages
                                </Button>
                            </ViewerNotice>
                        ) : null}
                    </ViewerNoticeRegion>
                    <section
                        aria-label="Score"
                        hidden={hideScore}
                        className={
                            hideScore
                                ? 'hidden'
                                : `flex min-h-0 min-w-0 flex-1 flex-col${pageOpen && !isPhone ? ' gap-2.5' : ''}`
                        }
                    >
                        {pageOpen && !isPhone ? (
                            <p className="m-0 flex min-h-9 shrink-0 items-center text-[13px] font-semibold text-ink-muted">
                                {scoreHeader}
                            </p>
                        ) : null}
                        <div className="relative min-h-0 flex-1">
                            <PdfViewport
                                key={docId}
                                docId={docId}
                                readOnly={readOnly || pageOpen || studioOpen}
                                onStoreReady={onStoreReady}
                                onConnection={setConnection}
                                noticeInset={noticeInset}
                                previewSrc={publishedPreview ?? previewSrc}
                                draft={Boolean(canPreview && scoreTrial === 'draft' && !previewSrc)}
                                recentKey={recentPageKey(resolvedUserId, state.doc)}
                                // Playhead, loop tint and tap-to-seek live only while
                                // the transport is on screen to drive them.
                                playback={showTransport ? playbackFeature : undefined}
                                // Known before the score syncs (provisional): this
                                // account's own queued marks are drawn meanwhile.
                                authorId={resolvedUserId || null}
                                sync={
                                    // Not while provisional: with no role there is
                                    // nothing to sync under yet. A stored role syncs at
                                    // once; the engine restarts only if the server's
                                    // answer changes whether this account may write.
                                    syncing
                                        ? {
                                              userId: resolvedUserId,
                                              name: presenceNameOf(session),
                                              isAnonymous: Boolean(session?.user.is_anonymous),
                                              canWrite: !readOnly,
                                              isOwner: state.role === 'owner',
                                              onStatus,
                                              onRejected,
                                              onHeld,
                                              onPeers,
                                              onDocReplaced,
                                              // A broadcast from a build with play-along on
                                              // must not wake the analysis (a 'ready'
                                              // would fetch the ScoreData) in this one.
                                              onScoreAnalysis: playAlongEnabled ? applyBroadcast : undefined,
                                              onMembershipChanged: recheckAccess,
                                          }
                                        : undefined
                                }
                            />
                        </div>
                    </section>
                    {pageOpen ? (
                        <div
                            hidden={hidePage}
                            className={
                                hidePage
                                    ? 'hidden'
                                    : `flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto max-sm:px-4 max-sm:pt-2.5 ${pageCanDraw ? 'max-sm:pb-[5.25rem]' : 'max-sm:pb-8'}`
                            }
                        >
                            <LessonPagePane
                                documentId={docId}
                                lessonPageId={lessonPageId}
                                onOpenPage={openLessonPage}
                                onClose={closeLessonPage}
                                refreshKey={pageRefreshKey}
                                onUnavailable={confirmed ? clearLessonPage : undefined}
                                onPageLoaded={setLoadedPage}
                                handle={connection}
                                peers={state.role === 'owner' ? peers : teacher ? [teacher] : NO_PEERS}
                                authorId={resolvedUserId || null}
                                role={state.role}
                                readOnly={viewerReadOnly}
                            />
                        </div>
                    ) : null}
                    {/* One mount point for both shapes (the sheet portals out), so a resize keeps an unsaved note. */}
                    {notesOpen ? notesPanel : null}
                </div>
                {showTransport ? (
                    <div id="play-along-bar" className="flex-none">
                        <Suspense fallback={null}>
                            <TransportBar
                                state={analysisState}
                                role={state.role}
                                onGenerate={() => void generate()}
                                getEngine={getEngine}
                                pageCount={state.doc.page_count}
                                warning={warning}
                                onDismissWarning={dismissWarning}
                                reviewApproved={reviewApproved}
                                onApproveReview={approveReview}
                                onOpenStudio={() => startTransition(() => setStudioDocId(docId))}
                                studioButtonRef={studioButtonRef}
                            />
                        </Suspense>
                    </div>
                ) : null}
            </main>
            {shareOpen && resolvedUserId && state.role ? (
                <ShareDialog
                    docId={docId}
                    userId={resolvedUserId}
                    role={state.role}
                    canLeave={canLeave}
                    isGuest={Boolean(session?.user.is_anonymous)}
                    linkViewers={linkViewerCount(peers)}
                    onClose={() => setShareOpen(false)}
                    onLeft={() => {
                        setShareOpen(false);
                        setState(null);
                        setAccessLoss('left');
                    }}
                />
            ) : null}
        </div>
    );
    return (
        <PdfProvider
            data={state.pdf}
            onStreamComplete={onStreamComplete}
            onStreamError={onStreamError}
            onStreamAbandoned={onStreamAbandoned}
        >
            {viewer}
            <Suspense fallback={null}>
                {studioOpen ? (
                    <Studio
                        score={score}
                        title={state.doc.title}
                        getEngine={getEngine}
                        warning={warning}
                        onDismissWarning={dismissWarning}
                        reviewApproved={reviewApproved}
                        onApproveReview={approveReview}
                        returnFocusTo={studioButtonRef}
                        onClose={() => setStudioDocId(null)}
                    />
                ) : null}
            </Suspense>
        </PdfProvider>
    );
};

/**
 * 'waiting': no engine yet because the server has not confirmed this score
 * (and no role was stored to edit under meanwhile); it is being asked again.
 */
type SyncDotStatus = SyncStatus | 'waiting';

// Red is kept for what needs the user's attention: a refusal, or failures
// that have gone on for minutes. A throttled or briefly unreachable server
// is "retrying" — the marks are safe on this device either way.
const SYNC_DOT_STYLES: Record<SyncDotStatus, { dot: string; short: string; label: string }> = {
    synced: { dot: 'bg-tick-on-ink', short: 'Synced', label: 'Synced' },
    // Static, not pulsing: a loop in the corner of the eye all lesson, while
    // the teacher writes, is the wrong kind of motion.
    syncing: { dot: 'bg-amber-400', short: 'Syncing…', label: 'Syncing…' },
    offline: { dot: 'bg-stone-400', short: 'Offline', label: 'Offline — changes saved on this device' },
    retrying: {
        dot: 'bg-amber-400',
        short: 'Retrying…',
        label: 'Sync delayed — retrying. Changes are saved on this device.',
    },
    error: {
        dot: 'bg-red-500',
        short: 'Not syncing',
        label: 'Changes aren’t reaching the server yet. They’re saved on this device.',
    },
    waiting: {
        dot: 'bg-stone-400',
        short: 'Waiting for server',
        label: 'Waiting for the server to confirm this score — asking again shortly.',
    },
};
const SYNC_DOT_ORDER = Object.keys(SYNC_DOT_STYLES) as SyncDotStatus[];
const SYNC_DOT_SHORTS = Object.fromEntries(SYNC_DOT_ORDER.map((key) => [key, SYNC_DOT_STYLES[key].short])) as Record<
    SyncDotStatus,
    string
>;

/**
 * How long a sync has to last before the header says so. The engine flips to
 * syncing after every stroke and back within a few hundred ms; shown each
 * time, the corner of the header blinked amber all lesson.
 */
const SYNCING_SHOWN_AFTER_MS = 600;

/**
 * The header's sync state: a dot and a word, so no state rests on colour alone.
 *
 * Calm on purpose, because it changes on every stroke (100+ a lesson).
 * "Syncing" only shows once a sync has lasted 600ms: a quick round trip
 * never leaves "Synced". Offline, retrying and error show at once. A
 * change of colour is a 200ms opacity crossfade between stacked dots
 * (compositor-only, rather than transitioning one dot's background), instant
 * under reduced motion. The word takes only its own width, so the header keeps
 * the room "Waiting for server" would reserve for its actions.
 */
export const SyncDot = ({ status }: { status: SyncDotStatus }) => {
    // The last state that was not "syncing": what a quick round trip keeps
    // showing. Null until there has been one (a first sync shows as itself).
    const [settled, setSettled] = useState<SyncDotStatus | null>(status === 'syncing' ? null : status);
    if (status !== 'syncing' && status !== settled) {
        setSettled(status);
    }
    const longSync = useDelayedFlag(status === 'syncing', SYNCING_SHOWN_AFTER_MS);
    const shown: SyncDotStatus = status === 'syncing' && !longSync && settled !== null ? settled : status;
    return (
        <span
            title={SYNC_DOT_STYLES[shown].label}
            className="-order-1 flex grow basis-[min-content] items-center gap-[7px] text-[13px] text-on-ink-faint lg:mx-2.5 lg:grow-0 lg:basis-auto"
        >
            <span aria-hidden="true" className="grid h-2 w-2">
                {SYNC_DOT_ORDER.map((key) => (
                    <span
                        key={key}
                        data-sync-dot={key}
                        data-active={key === shown || undefined}
                        className={`h-2 w-2 rounded-full [grid-area:1/1] transition-opacity duration-(--duration-fade) ease-out motion-reduce:transition-none ${
                            SYNC_DOT_STYLES[key].dot
                        } ${key === shown ? 'opacity-100' : 'opacity-0'}`}
                    />
                ))}
            </span>
            <span>
                <SwapLabel
                    labels={SYNC_DOT_SHORTS}
                    active={shown}
                    live={false}
                    align="start"
                    className={`${ACTIVE_LABEL_ONLY} [&>*]:whitespace-normal! lg:[&>*]:whitespace-nowrap!`}
                />
            </span>
        </span>
    );
};

// ---------------------------------------------------------------------------
// Local documents: opened from disk, annotations on-device only.

const LocalViewer = ({ docId }: { docId: string }) => {
    const [, forceRender] = useState(0);
    const [annotationStore, setAnnotationStore] = useState<AnnotationStore | null>(null);
    /** Bumped by the "couldn't be saved" banner's Export to open the Export menu. */
    const [exportSignal, setExportSignal] = useState(0);
    const [reopenError, setReopenError] = useState<string | null>(null);
    const bytes = getLocalDoc(docId);

    const onStoreReady = useCallback((store: AnnotationStore) => setAnnotationStore(store), []);

    const reopenFile = useCallback(
        async (picked: File) => {
            setReopenError(null);
            try {
                // Image conversion is byte-deterministic, so re-opening the
                // same image file reproduces the same content-hash id.
                const { file } = await prepareUploadFile(picked);
                const buffer = await file.arrayBuffer();
                const id = await localDocId(buffer);
                putLocalDoc(id, buffer);
                if (id === docId) {
                    forceRender((n) => n + 1);
                } else {
                    // Different file than the one this URL refers to — open it under its own id.
                    window.location.assign(`/doc/${id}`);
                }
            } catch (err) {
                setReopenError(err instanceof Error ? err.message : 'Could not open that file.');
            }
        },
        [docId],
    );

    if (!bytes) {
        return (
            <main className="paper-page flex min-h-full flex-col items-center justify-center p-8">
                <EmptyState
                    title="Re-open this score"
                    body="This score isn't loaded in this session. Re-open the same file to continue — your annotations are saved on this device."
                >
                    <label className={buttonClassName('primary', 'md')}>
                        Re-open file
                        <input
                            type="file"
                            accept={UPLOAD_ACCEPT}
                            className="hidden"
                            onChange={(e) => {
                                const file = e.target.files?.[0];
                                if (file) {
                                    void reopenFile(file);
                                }
                            }}
                        />
                    </label>
                    {reopenError ? <ErrorText>{reopenError}</ErrorText> : null}
                    <Link to="/" className={linkClassName}>
                        Back to home
                    </Link>
                </EmptyState>
            </main>
        );
    }

    return (
        <LocalViewerFrame
            docId={docId}
            bytes={bytes}
            onStoreReady={onStoreReady}
            header={
                <ViewerHeader backTo="/" backLabel="Back to home" title="Local score">
                    <Badge tone="ink">this device only</Badge>
                    <StandModeButton />
                    {features.smartImport && annotationStore ? (
                        <ImportScanButton
                            store={annotationStore}
                            docId={docId}
                            bytes={bytes}
                            classify={null}
                            includeBornDigital={false}
                            clean={null}
                        />
                    ) : null}
                    {annotationStore ? <LessonHistoryButton store={annotationStore} canRestore /> : null}
                    <ShareExportMenu docId={docId} bytes={bytes} title="Score" localOnly openSignal={exportSignal} />
                </ViewerHeader>
            }
            notices={<InkSaveFailedNotice store={annotationStore} onExport={() => setExportSignal((n) => n + 1)} />}
        />
    );
};
