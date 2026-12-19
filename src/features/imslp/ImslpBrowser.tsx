import { loadViewerPage } from '@/app/routePreload';
import { useEffect, useReducer, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';

import {
    cachedWork,
    fetchImslpWork,
    type ImslpDownloadStage,
    type ImslpEdition,
    type ImslpWorkDetail,
} from '@/features/imslp/imslpApi';
import { isEditionImportable, recommendEdition, suggestedPdfName } from '@/features/imslp/imslpDisplay';
import { ImslpSearchPanel } from '@/features/imslp/ImslpSearchPanel';
import { ImslpWorkPanel, type DownloadStatus } from '@/features/imslp/ImslpWorkPanel';
import type { LimitReachedError } from '@/features/billing/limitErrors';
import { prefetchNow } from '@/lib/idlePrefetch';
import { perfMark } from '@/lib/perf';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';

export interface ImslpBrowserProps {
    /** Local PDF hand-off (manual file pick / hybrid fallback upload). */
    onImportFile: (file: File) => Promise<void>;
    /**
     * Automated IMSLP import: Edge writes Storage; returns fallback info when
     * the proxy cannot fetch (bot check / disclaimer / restricted license).
     * Real failures are recorded by the shell (captureFailure) before the
     * rethrow, so this component reports only its own load errors.
     * `onStage` reports a pacing queue (IMSLP downloads are paced
     * deployment-wide) and the retry that ends it. `signal` is aborted when
     * the user cancels the queued import or this panel unmounts.
     */
    onImportImslp: (
        filename: string,
        workTitle: string,
        acceptedDisclaimer: boolean,
        onStage?: (stage: ImslpDownloadStage) => void,
        signal?: AbortSignal,
    ) => Promise<{ ok: true } | { ok: false; openUrl: string; message: string }>;
    /** True while the library is uploading / importing. */
    busy?: boolean;
    /** Free cloud-score quota is exhausted — disable the primary Add. */
    quotaExhausted?: boolean;
    /** This month's imports from Find a score are spent — disable the primary Add and say so. */
    importLimit?: LimitReachedError | null;
    /** False on student (limit 0): disabled copy, no upgrade CTA. */
    quotaUpgradeHint?: boolean;
    /** Opens the plans; the disabled Add's hint links to it. */
    onUpgrade?: () => void;
    /** When false, omit the panel title (e.g. page already has a heading). */
    showHeading?: boolean;
    className?: string;
}

type Flow =
    | { phase: 'search' }
    | { phase: 'loadingWork' }
    | {
          phase: 'work';
          work: ImslpWorkDetail;
          selected: ImslpEdition | null;
          download: DownloadStatus;
      };

type Action =
    | { type: 'search' }
    | { type: 'loadingWork' }
    | { type: 'workLoaded'; work: ImslpWorkDetail }
    | { type: 'select'; edition: ImslpEdition }
    | { type: 'download'; download: DownloadStatus };

const initial: Flow = { phase: 'search' };

const reduce = (state: Flow, action: Action): Flow => {
    switch (action.type) {
        case 'search':
            return { phase: 'search' };
        case 'loadingWork':
            return { phase: 'loadingWork' };
        case 'workLoaded': {
            const recommended = recommendEdition(action.work.editions);
            return {
                phase: 'work',
                work: action.work,
                selected: recommended,
                download: { kind: 'idle' },
            };
        }
        case 'select':
            if (state.phase !== 'work' || state.download.kind === 'downloading' || state.download.kind === 'queued') {
                return state;
            }
            return { ...state, selected: action.edition, download: { kind: 'idle' } };
        case 'download':
            if (state.phase !== 'work') {
                return state;
            }
            return { ...state, download: action.download };
        default: {
            const _exhaustive: never = action;
            return _exhaustive;
        }
    }
};

export const ImslpBrowser = ({
    onImportFile,
    onImportImslp,
    busy = false,
    quotaExhausted = false,
    importLimit = null,
    quotaUpgradeHint = true,
    onUpgrade,
    showHeading = true,
    className = '',
}: ImslpBrowserProps) => {
    const [flow, dispatch] = useReducer(reduce, initial);
    const [error, setError] = useState<string | null>(null);
    // The open work lives in the URL so the browser back button closes it
    // instead of leaving /search, and reloads restore it.
    const [searchParams, setSearchParams] = useSearchParams();
    const workParam = searchParams.get('work');
    const workSeqRef = useRef(0);
    const loadedTitleRef = useRef<string | null>(null);
    const importInFlightRef = useRef(false);
    // The running import's cancel handle. Leaving the page cancels a queued
    // import so it does not wait, retry and land after the user has moved on
    // (a request already sent still completes into the library).
    const importAbortRef = useRef<AbortController | null>(null);
    useEffect(() => () => importAbortRef.current?.abort(), []);

    const showWork = (title: string, work: ImslpWorkDetail) => {
        perfMark('imslp-work-ready');
        loadedTitleRef.current = title;
        dispatch({ type: 'workLoaded', work });
        prefetchNow('viewer', loadViewerPage);
        prefetchNow('pdf-worker', () => import('@/features/viewer/pdf/pdfWorker').then((m) => m.warmPdfWorker()), {
            repeat: true,
        });
    };

    const openWork = (title: string) => {
        // A settled prefetch can display the picker in the tap's own render.
        // Back, forward, reload and misses all use the URL effect below.
        const ready = cachedWork(title);
        if (ready) {
            workSeqRef.current++;
            setError(null);
            perfMark('imslp-work-click');
            showWork(title, ready);
        }
        setSearchParams({ work: title });
    };

    useEffect(() => {
        if (!workParam) {
            workSeqRef.current++;
            loadedTitleRef.current = null;
            dispatch({ type: 'search' });
            return;
        }
        if (loadedTitleRef.current === workParam) {
            return;
        }
        const seq = ++workSeqRef.current;
        setError(null);
        dispatch({ type: 'loadingWork' });
        perfMark('imslp-work-click');
        fetchImslpWork(workParam).then(
            (work) => {
                if (seq !== workSeqRef.current) {
                    return;
                }
                showWork(workParam, work);
            },
            (err: unknown) => {
                if (seq !== workSeqRef.current) {
                    return;
                }
                setError(err instanceof Error ? err.message : 'Could not load work');
                setSearchParams({}, { replace: true });
            },
        );
    }, [workParam, setSearchParams]);

    const closeWork = () => {
        setError(null);
        // Replace rather than push: the UI Back lands where browser back would.
        setSearchParams({}, { replace: true });
    };

    // Primary Add imports the selected edition. The IMSLP notice stays on
    // screen as static text, so the click is the acknowledgment the edge
    // function's `acceptedDisclaimer` flag records — no checkbox.
    const importSelected = async () => {
        if (flow.phase !== 'work' || !flow.selected) {
            return;
        }
        if (quotaExhausted || importLimit) {
            return;
        }
        if (flow.download.kind === 'downloading' || flow.download.kind === 'queued' || importInFlightRef.current) {
            return;
        }
        if (!isEditionImportable(flow.selected)) {
            return;
        }
        perfMark('imslp-add-click');
        // Ensure a spare PDF worker is booted while imslp-download runs on the server
        // (covers users who stayed on the work page past the 60s spare-worker TTL).
        prefetchNow('pdf-worker', () => import('@/features/viewer/pdf/pdfWorker').then((m) => m.warmPdfWorker()), {
            repeat: true,
        });
        importInFlightRef.current = true;
        const { work, selected } = flow;
        const controller = new AbortController();
        importAbortRef.current = controller;
        setError(null);
        dispatch({ type: 'download', download: { kind: 'downloading' } });
        try {
            const result = await onImportImslp(
                selected.filename,
                work.title,
                true,
                (stage) => dispatch({ type: 'download', download: { kind: stage } }),
                controller.signal,
            );
            if (!result.ok) {
                dispatch({
                    type: 'download',
                    download: { kind: 'fallback', openUrl: result.openUrl, message: result.message },
                });
                return;
            }
            dispatch({ type: 'download', download: { kind: 'idle' } });
        } catch {
            // Recorded by the shell as uploadError/uploadLimit — reporting it
            // here too rendered the same message twice on /search. A cancelled
            // queue wait lands here too, and is simply back to idle.
            dispatch({ type: 'download', download: { kind: 'idle' } });
        } finally {
            importInFlightRef.current = false;
            if (importAbortRef.current === controller) {
                importAbortRef.current = null;
            }
        }
    };

    const cancelQueuedImport = () => {
        importAbortRef.current?.abort();
    };

    const importLocalPdf = async (file: File) => {
        if (flow.phase !== 'work') {
            return;
        }
        setError(null);
        try {
            await onImportFile(
                new File([file], suggestedPdfName(flow.work.title, file.name), { type: 'application/pdf' }),
            );
        } catch {
            // Same contract as importEdition: the shell already recorded it.
        }
    };

    const blocked =
        busy ||
        flow.phase === 'loadingWork' ||
        (flow.phase === 'work' && (flow.download.kind === 'downloading' || flow.download.kind === 'queued'));

    return (
        <section className={className}>
            {showHeading ? (
                <div>
                    <h2 className="text-sm font-medium text-ink">Find a score</h2>
                    <p className="mt-0.5 text-[13px] text-ink-muted">Search thousands of public-domain scores.</p>
                </div>
            ) : null}

            {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

            {flow.phase === 'loadingWork' ? (
                <LoadingText className="mt-2 text-sm">Loading editions…</LoadingText>
            ) : null}

            {/* Kept mounted so query, facets and results survive opening a work. */}
            <div hidden={flow.phase !== 'search'}>
                <ImslpSearchPanel disabled={blocked || flow.phase !== 'search'} onSelectTitle={openWork} />
            </div>

            {flow.phase === 'work' ? (
                <ImslpWorkPanel
                    key={flow.work.title}
                    work={flow.work}
                    selected={flow.selected}
                    download={flow.download}
                    busy={busy}
                    importing={blocked}
                    quotaExhausted={quotaExhausted}
                    importLimit={importLimit}
                    quotaUpgradeHint={quotaUpgradeHint}
                    onUpgrade={onUpgrade}
                    onBack={closeWork}
                    onSelect={(edition) => dispatch({ type: 'select', edition })}
                    onImportSelected={() => void importSelected()}
                    onCancelQueued={cancelQueuedImport}
                    onImportLocalPdf={(file) => void importLocalPdf(file)}
                />
            ) : null}
        </section>
    );
};
