import { Suspense, lazy, useEffect, useMemo, useState } from 'react';

import { limitAction, limitHeadline } from '@/features/billing/limitErrors';
import { isBillingConfigured } from '@/features/billing/pricing';
import { dropAlreadyImported } from '@/features/import/alreadyImported';
import { applyProposals } from '@/features/import/applyImport';
import { scanDocument } from '@/features/import/importPipeline';
import { recordImportStatus } from '@/features/import/importPromptService';
import { MAX_CLUSTERS_PER_PAGE } from '@/features/import/segmentation';
import { isCloudDocId } from '@/features/library/documentsService';
import type {
    ClassifyFn,
    CleanFn,
    ImportProposal,
    ImportStatus,
    PageProposal,
    ProposedItem,
} from '@/features/import/importTypes';
import type { AnnotationStore } from '@/sync/annotationStore';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { ProgressBar } from '@/ui/ProgressBar';

// Lazy for the same reason as the share menu's copy: pricing is a rare
// destination, and the viewer should not carry it in its first paint.
const PricingDialog = lazy(() =>
    import('@/features/billing/PricingDialog').then((m) => ({ default: m.SignedInPricingDialog })),
);

interface ImportReviewPanelProps {
    store: AnnotationStore;
    docId: string;
    bytes: ArrayBuffer;
    /** Null → strokes-only mode (no AI classification). */
    classify: ClassifyFn | null;
    /** Convert real PDF annotation objects (off for local docs). */
    includeBornDigital: boolean;
    /** Clean-and-replace step for owners of cloud docs; null hides the option. */
    clean: CleanFn | null;
    onClose: () => void;
}

/**
 * Drives the scan → review → accept flow. While reviewing, proposals render
 * through the real viewer pipeline via the store's history overlay (pixel-
 * identical preview, and the document is safely read-only meanwhile).
 */
export const ImportReviewPanel = ({
    store,
    docId,
    bytes,
    classify,
    includeBornDigital,
    clean,
    onClose,
}: ImportReviewPanelProps) => {
    const [status, setStatus] = useState<ImportStatus>({ kind: 'scanning', page: 0, pageCount: 1 });
    const [disabled, setDisabled] = useState<ReadonlySet<string>>(new Set());
    const [previewOn, setPreviewOn] = useState(true);
    const [cleanChecked, setCleanChecked] = useState(true);
    const [scanRun, setScanRun] = useState(0);
    const [pricingOpen, setPricingOpen] = useState(false);
    // Scan the bytes the panel was OPENED with — accepting with cleaning swaps
    // the viewer's bytes, and that must not restart the scan over the 'done' view.
    const [scanBytes] = useState(bytes);
    // The whole scan, and the items an earlier import already brought in. The
    // review shows neither those items nor their pages, but lifting the
    // original ink still covers them (see dropAlreadyImported).
    const [scanned, setScanned] = useState<{ full: ImportProposal; skipped: ProposedItem[] } | null>(null);

    useEffect(() => {
        const controller = new AbortController();
        scanDocument({
            docId,
            bytes: scanBytes,
            classify,
            includeBornDigital,
            signal: controller.signal,
            onStatus: (s) => {
                if (!controller.signal.aborted) {
                    setStatus(s);
                }
            },
        })
            .then((full) => {
                if (controller.signal.aborted) {
                    return;
                }
                // Running Import marks again must not import the same marks twice.
                const { proposal, skipped } = dropAlreadyImported(full, store.liveAnnotations());
                setScanned({ full, skipped });
                if (proposal.pages.length > 0) {
                    setStatus({ kind: 'review', proposal });
                } else if (skipped.length > 0) {
                    setStatus({ kind: 'already-imported', count: skipped.length });
                } else {
                    setStatus({
                        kind: 'nothing-found',
                        unreadablePages: proposal.unreadablePages,
                        tooColorfulPages: proposal.tooColorfulPages,
                    });
                }
            })
            .catch((err: unknown) => {
                if (controller.signal.aborted) {
                    return;
                }
                setStatus({
                    kind: 'error',
                    message: err instanceof Error ? err.message : 'Could not scan this score.',
                });
            });
        return () => controller.abort();
    }, [store, docId, scanBytes, classify, includeBornDigital, scanRun]);

    const proposal: ImportProposal | null = status.kind === 'review' ? status.proposal : null;
    const enabledItems: ProposedItem[] = useMemo(() => {
        if (!proposal) {
            return [];
        }
        return proposal.pages.flatMap((page) => page.items.filter((item) => !disabled.has(item.id)));
    }, [proposal, disabled]);

    // Live preview: proposals rendered over the real pages (read-only while shown).
    useEffect(() => {
        if (!proposal) {
            return;
        }
        if (previewOn) {
            store.setHistoryOverlay(
                [...store.liveAnnotations(), ...enabledItems.flatMap((item) => item.annotations)],
                'preview',
            );
        } else {
            store.setHistoryOverlay(null);
        }
    }, [store, proposal, enabledItems, previewOn]);

    // Any exit path must drop the overlay, or the doc stays read-only.
    useEffect(() => () => store.setHistoryOverlay(null), [store]);

    const rescan = () => {
        setDisabled(new Set());
        setScanned(null);
        setStatus({ kind: 'scanning', page: 0, pageCount: 1 });
        setScanRun((n) => n + 1);
    };

    const toggleItem = (id: string) => {
        setDisabled((prev) => {
            const next = new Set(prev);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    };

    const setPage = (items: ProposedItem[], enabled: boolean) => {
        setDisabled((prev) => {
            const next = new Set(prev);
            for (const item of items) {
                if (enabled) {
                    next.delete(item.id);
                } else {
                    next.add(item.id);
                }
            }
            return next;
        });
    };

    const accept = async () => {
        if (!proposal || enabledItems.length === 0) {
            return;
        }
        const wantClean = clean !== null && cleanChecked;
        setStatus({ kind: 'applying', step: 'annotations', done: 0, total: enabledItems.length });
        try {
            store.setHistoryOverlay(null);
            await applyProposals(store, enabledItems, (done, total) => {
                // Cheap render, but no need for one per mark on huge scores.
                if (done === total || done % 20 === 0) {
                    setStatus({ kind: 'applying', step: 'annotations', done, total });
                }
            });
            const created = enabledItems.length;
            let cleaned = false;
            if (wantClean && clean) {
                setStatus({ kind: 'applying', step: 'rebuild' });
                // The ink under marks imported before is lifted too: they are
                // already on the page as marks, and leaving their ink printed
                // under them is what the checkbox promises not to do.
                await clean(scanned?.full ?? proposal, [...enabledItems, ...(scanned?.skipped ?? [])], (step) =>
                    setStatus({ kind: 'applying', step }),
                );
                cleaned = true;
            } else if (isCloudDocId(docId)) {
                // Cleaning records 'imported' itself (with the backup path).
                void recordImportStatus(docId, 'imported');
            }
            setStatus({ kind: 'done', created, cleaned });
        } catch (err) {
            setStatus({
                kind: 'error',
                message: err instanceof Error ? err.message : 'Import failed.',
            });
        }
    };

    /** Everything found was imported before; only the ink under it can still go. */
    const liftOnly = async () => {
        if (!clean || !scanned || scanned.skipped.length === 0) {
            return;
        }
        setStatus({ kind: 'applying', step: 'rebuild' });
        try {
            await clean(scanned.full, scanned.skipped, (step) => setStatus({ kind: 'applying', step }));
            setStatus({ kind: 'done', created: 0, cleaned: true });
        } catch (err) {
            setStatus({
                kind: 'error',
                message: err instanceof Error ? err.message : 'Could not lift the original ink.',
            });
        }
    };

    const skippedCount = scanned?.skipped.length ?? 0;

    // Count reviewable marks (glyphs/runs), not the stroke paths inside them —
    // "Found 312" when the user sees ~120 digits reads as a bug.
    const foundCount = proposal ? proposal.pages.reduce((sum, page) => sum + page.items.length, 0) : 0;

    return (
        <>
            <Dialog label="Import existing marks" onClose={onClose} sheet>
                {status.kind === 'idle' || status.kind === 'scanning' || status.kind === 'classifying' ? (
                    <ScanProgress status={status} />
                ) : null}

                {status.kind === 'nothing-found' ? (
                    <div className="mt-2">
                        <p className="text-sm text-stone-700">
                            No importable marks found. Only <span className="font-medium">colored ink</span> (blue/red
                            pen, highlighter) and real PDF annotations can be detected — pencil and black-ink
                            handwriting can’t be separated from the printed music yet.
                        </p>
                        {status.unreadablePages.length > 0 ? (
                            <p className="mt-2 text-sm text-amber-800" role="status">
                                {status.unreadablePages.length} page(s) couldn’t be read (blank or undecodable scan).
                            </p>
                        ) : null}
                        {status.tooColorfulPages.length > 0 ? (
                            <p className="mt-2 text-sm text-amber-800" role="status">
                                {status.tooColorfulPages.length} page(s) look like color photos and were skipped.
                            </p>
                        ) : null}
                        <div className="mt-4 flex justify-end">
                            <Button size="sm" onClick={onClose}>
                                Close
                            </Button>
                        </div>
                    </div>
                ) : null}

                {status.kind === 'already-imported' ? (
                    <div className="mt-2">
                        <p className="text-sm text-stone-700" role="status">
                            {status.count === 1
                                ? 'The 1 mark found on this score was imported before'
                                : `All ${status.count} marks found on this score were imported before`}
                            , so there is nothing new to add.
                        </p>
                        <div className="mt-4 flex justify-end gap-2">
                            <Button variant={clean !== null ? 'ghost' : 'primary'} size="sm" onClick={onClose}>
                                Close
                            </Button>
                            {clean !== null ? (
                                <Button size="sm" onClick={() => void liftOnly()}>
                                    Lift the original ink
                                </Button>
                            ) : null}
                        </div>
                    </div>
                ) : null}

                {status.kind === 'error' ? (
                    <div className="mt-2">
                        <ErrorText>{status.message}</ErrorText>
                        <div className="mt-4 flex justify-end gap-2">
                            <Button variant="ghost" size="sm" onClick={onClose}>
                                Close
                            </Button>
                            <Button size="sm" onClick={rescan}>
                                Try again
                            </Button>
                        </div>
                    </div>
                ) : null}

                {proposal ? (
                    <div className="mt-1">
                        {proposal.aiDegraded && proposal.aiLimit ? (
                            // The plan's AI page reads ran out: "try again" would be
                            // refused the same way, so offer the plans instead.
                            <div
                                role="status"
                                className="mb-3 rounded-lg border border-amber-300/70 bg-amber-50/80 px-3 py-2.5"
                            >
                                <p className="text-sm font-medium text-amber-900">{limitHeadline(proposal.aiLimit)}</p>
                                <p className="mt-0.5 text-sm text-amber-900">
                                    Marks it couldn’t read will import as ink you can erase, not as editable text.{' '}
                                    {limitAction(proposal.aiLimit)}
                                </p>
                                {proposal.aiLimit.code !== 'fair_use_cap' && isBillingConfigured() ? (
                                    <Button size="sm" className="mt-2" onClick={() => setPricingOpen(true)}>
                                        See plans
                                    </Button>
                                ) : null}
                            </div>
                        ) : proposal.aiDegraded ? (
                            <div className="mb-3 rounded-lg border border-amber-300/70 bg-amber-50/80 px-3 py-2.5">
                                <p className="text-sm text-amber-900">
                                    Text recognition is unavailable right now — everything will import as ink you can
                                    erase, not as editable text.
                                </p>
                                <button
                                    type="button"
                                    onClick={rescan}
                                    className="mt-1.5 text-sm font-medium text-amber-900 underline underline-offset-2"
                                >
                                    Try recognition again
                                </button>
                            </div>
                        ) : null}

                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-sm text-stone-700">
                                Found <span className="font-medium">{foundCount}</span> marks on {proposal.pages.length}{' '}
                                page(s). Unchecked marks stay untouched on the page.
                                {skippedCount > 0
                                    ? ` ${skippedCount} ${skippedCount === 1 ? 'mark was' : 'marks were'} imported before and ${skippedCount === 1 ? 'is' : 'are'} left out.`
                                    : ''}
                            </p>
                            <label className="flex items-center gap-1.5 text-sm text-stone-600">
                                <input
                                    type="checkbox"
                                    checked={previewOn}
                                    onChange={(e) => setPreviewOn(e.target.checked)}
                                />
                                Preview on pages
                            </label>
                        </div>

                        <ul className="mt-3 flex max-h-72 flex-col gap-3 overflow-y-auto overscroll-contain pr-1">
                            {proposal.pages.map((page) => (
                                <PageSection
                                    key={page.pageIndex}
                                    page={page}
                                    disabled={disabled}
                                    onToggleItem={toggleItem}
                                    onSetPage={setPage}
                                />
                            ))}
                        </ul>

                        {clean !== null ? (
                            <label className="mt-3 flex items-start gap-2 text-sm text-stone-700">
                                <input
                                    type="checkbox"
                                    className="mt-0.5"
                                    checked={cleanChecked}
                                    onChange={(e) => setCleanChecked(e.target.checked)}
                                />
                                <span>
                                    Also lift the original ink off the page (the file is replaced; the untouched
                                    original is kept for recovery)
                                </span>
                            </label>
                        ) : (
                            <p className="mt-3 text-xs text-amber-800" role="note">
                                {isCloudDocId(docId)
                                    ? 'The original ink stays printed on the page here — imported marks sit on top of it.'
                                    : 'Heads-up: for scores opened without an account, the original handwriting stays ' +
                                      'printed on the page — imported marks sit on top of it, so erasing one reveals the ' +
                                      'ink underneath. Sign in and upload the score to also lift the original ink off ' +
                                      'the page.'}
                            </p>
                        )}

                        <div className="mt-4 flex justify-end gap-2">
                            <Button variant="ghost" size="sm" onClick={onClose}>
                                Cancel
                            </Button>
                            <Button size="sm" disabled={enabledItems.length === 0} onClick={() => void accept()}>
                                Import {enabledItems.length} marks
                            </Button>
                        </div>
                    </div>
                ) : null}

                {status.kind === 'applying' ? (
                    <div className="mt-2">
                        <p className="text-sm text-stone-700" role="status">
                            {status.step === 'annotations'
                                ? `Adding marks…${status.total ? ` ${status.done ?? 0} of ${status.total}` : ''}`
                                : status.step === 'rebuild'
                                  ? 'Lifting original ink off the page…'
                                  : 'Saving the cleaned score…'}
                        </p>
                        {status.step === 'annotations' && status.total ? (
                            <ProgressBar
                                value={Math.round(((status.done ?? 0) / status.total) * 100)}
                                label="Adding marks"
                                className="mt-2"
                            />
                        ) : null}
                    </div>
                ) : null}

                {status.kind === 'done' ? (
                    <div className="mt-2">
                        <p className="text-sm text-stone-700" role="status">
                            {status.created === 0 && status.cleaned
                                ? 'The original ink was lifted off the page; your imported marks stay as they were.'
                                : `Imported ${status.created} marks — they now behave exactly like marks made in Cleffy (edit with the text tool, erase, undo).`}
                            {status.cleaned ? ' The page was cleaned; the original file is kept for recovery.' : ''}
                        </p>
                        <div className="mt-4 flex justify-end">
                            <Button size="sm" onClick={onClose}>
                                Done
                            </Button>
                        </div>
                    </div>
                ) : null}
            </Dialog>
            {/* Stacked over the review rather than replacing it: the review is still
            there to accept as ink once the plans are closed. */}
            {pricingOpen && proposal?.aiLimit ? (
                <Suspense fallback={null}>
                    <PricingDialog
                        currentTier={proposal.aiLimit.tier}
                        reason={limitHeadline(proposal.aiLimit)}
                        onClose={() => setPricingOpen(false)}
                    />
                </Suspense>
            ) : null}
        </>
    );
};

/** Pages with more marks than this start collapsed — a 30-page score can carry 10k+ rows. */
const PAGE_COLLAPSE_THRESHOLD = 40;

const PageSection = ({
    page,
    disabled,
    onToggleItem,
    onSetPage,
}: {
    page: PageProposal;
    disabled: ReadonlySet<string>;
    onToggleItem: (id: string) => void;
    onSetPage: (items: ProposedItem[], enabled: boolean) => void;
}) => {
    const [open, setOpen] = useState(page.items.length <= PAGE_COLLAPSE_THRESHOLD);
    const enabledCount = page.items.reduce((sum, item) => sum + (disabled.has(item.id) ? 0 : 1), 0);
    return (
        <li>
            <div className="flex items-center justify-between gap-2">
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpen((o) => !o)}
                    className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-stone-800"
                >
                    <span aria-hidden="true" className="text-[10px] text-stone-400">
                        {open ? '▼' : '▶'}
                    </span>
                    Page {page.pageIndex + 1}
                    <span className="truncate font-normal text-stone-500">
                        ·{' '}
                        {enabledCount === page.items.length
                            ? page.items.length
                            : `${enabledCount}/${page.items.length}`}{' '}
                        marks
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => onSetPage(page.items, enabledCount !== page.items.length)}
                    className="shrink-0 text-xs text-accent underline-offset-2 hover:underline"
                >
                    {enabledCount === page.items.length ? 'Uncheck page' : 'Check page'}
                </button>
            </div>
            {page.segmentation.flags.dense ? (
                <p className="mt-1 text-xs text-amber-800" role="status">
                    This page is packed with ink — only the {MAX_CLUSTERS_PER_PAGE} most prominent marks were kept.
                </p>
            ) : null}
            {open ? (
                <ul className="mt-1.5 flex flex-col gap-1">
                    {page.items.map((item) => (
                        <li key={item.id}>
                            <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-sm text-stone-700 hover:bg-ink/5">
                                <input
                                    type="checkbox"
                                    checked={!disabled.has(item.id)}
                                    onChange={() => onToggleItem(item.id)}
                                />
                                <span
                                    aria-hidden="true"
                                    className="h-2.5 w-2.5 shrink-0 rounded-full border border-stone-300"
                                    style={{ backgroundColor: item.annotations[0]?.color }}
                                />
                                <span className="min-w-0 flex-1 truncate">
                                    {item.label}
                                    {item.isText ? '' : ' (ink)'}
                                </span>
                                {item.confidence === 'low' ? <Badge tone="warn">unsure</Badge> : null}
                            </label>
                        </li>
                    ))}
                </ul>
            ) : null}
        </li>
    );
};

const ScanProgress = ({ status }: { status: ImportStatus }) => {
    const page = status.kind === 'scanning' || status.kind === 'classifying' ? status.page : 0;
    const pageCount = status.kind === 'scanning' || status.kind === 'classifying' ? status.pageCount : 1;
    const pct = pageCount > 0 ? Math.round(((page + (status.kind === 'classifying' ? 0.5 : 0)) / pageCount) * 100) : 0;
    return (
        <div className="mt-2">
            <p className="text-sm text-stone-700" role="status">
                {status.kind === 'classifying'
                    ? `Recognizing marks on page ${page + 1} of ${pageCount}…`
                    : `Scanning page ${page + 1} of ${pageCount}…`}
            </p>
            <ProgressBar value={pct} label="Scanning score" className="mt-2" />
        </div>
    );
};
