import { useEffect, useRef, useState } from 'react';

import { getSnapshot, listSnapshotDays, SNAPSHOT_PULL_LIMIT } from '@/features/viewer/history/snapshotService';
import type { SnapshotDay } from '@/features/viewer/history/snapshotTypes';
import type { AnnotationStore } from '@/sync/annotationStore';
import { Button } from '@/ui/Button';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { toast } from '@/ui/toast';
import { buttonClassName } from '@/ui/classNames';
import { useGhostActionClassName } from '@/ui/onInk';

interface LessonHistoryButtonProps {
    store: AnnotationStore;
    canRestore: boolean;
    /** Reveals the score before viewing or replacing its marks (e.g. from the phone lesson tab). */
    onRevealScore?: () => void;
    /** Runs after a restore completes so the score's own toolbar and Undo are exposed. */
    onRestore?: () => void;
}

export const LessonHistoryButton = ({ store, canRestore, onRevealScore, onRestore }: LessonHistoryButtonProps) => {
    const [open, setOpen] = useState(false);
    const ghostClassName = useGhostActionClassName();

    return (
        <>
            <button
                type="button"
                title="Lesson history — starting points by day"
                onClick={() => {
                    onRevealScore?.();
                    setOpen(true);
                }}
                className={ghostClassName}
            >
                History
            </button>
            {open ? (
                <LessonHistoryDialog
                    store={store}
                    canRestore={canRestore}
                    onRevealScore={onRevealScore}
                    onRestore={onRestore}
                    onClose={() => setOpen(false)}
                />
            ) : null}
        </>
    );
};

const LessonHistoryDialog = ({
    store,
    canRestore,
    onRevealScore,
    onRestore,
    onClose,
}: {
    store: AnnotationStore;
    canRestore: boolean;
    onRevealScore?: () => void;
    onRestore?: () => void;
    onClose: () => void;
}) => {
    const [rows, setRows] = useState<SnapshotDay[] | null>(null);
    const [complete, setComplete] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [openingId, setOpeningId] = useState<string | null>(null);
    const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
    // A day takes time to download. Closed or cancelled meanwhile, it must not
    // change the score: whatever is in progress then is no longer the latest.
    const latestRef = useRef(0);
    const callOff = () => {
        latestRef.current += 1;
    };
    useEffect(() => callOff, []);
    // Only true history viewing counts — an import-preview overlay is not ours.
    const viewing = store.overlayMode === 'history';

    useEffect(() => {
        let cancelled = false;
        void listSnapshotDays(store.docId)
            .then((list) => {
                if (!cancelled) {
                    setRows(list.days);
                    setComplete(list.complete);
                }
            })
            .catch((err: unknown) => {
                if (!cancelled) {
                    setError(err instanceof Error ? err.message : 'Could not load history');
                }
            });
        return () => {
            cancelled = true;
        };
    }, [store.docId]);

    const viewDay = async (snapshotId: string) => {
        const request = ++latestRef.current;
        setBusy(true);
        setOpeningId(snapshotId);
        setError(null);
        try {
            const snap = await getSnapshot(store.docId, snapshotId);
            if (request !== latestRef.current) {
                return;
            }
            if (!snap) {
                setError('Snapshot not found');
                return;
            }
            onRevealScore?.();
            store.setHistoryOverlay(snap.payload);
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not load this day');
        } finally {
            setBusy(false);
            setOpeningId(null);
        }
    };

    const restoreDay = async (snapshotId: string) => {
        if (!canRestore) {
            return;
        }
        const request = ++latestRef.current;
        setBusy(true);
        setError(null);
        try {
            const snap = await getSnapshot(store.docId, snapshotId);
            if (request !== latestRef.current) {
                return;
            }
            if (!snap) {
                setError('Snapshot not found');
                return;
            }
            await store.restoreFromSnapshot(snap.payload);
            onRestore?.();
            // Fired with the close, so the dialog's exit and the toast's
            // entrance read as one hand-off.
            toast.success('Marks restored', {
                description: `To the starting point of ${formatDay(snap.capturedOn)}. Undo brings back what was there.`,
            });
            onClose();
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Restore failed');
        } finally {
            setBusy(false);
            setConfirmRestoreId(null);
        }
    };

    const exitView = () => {
        onRevealScore?.();
        store.setHistoryOverlay(null);
        onClose();
    };

    return (
        <Dialog label="Lesson history" onClose={onClose} sheet maxWidth={460}>
            <p className="-mt-0.5 text-[15px] leading-normal text-pretty text-ink-muted">
                Starting point captured on first edit each day
            </p>

            {viewing ? (
                <div className="mt-4 rounded-[14px] border border-amber-200 bg-amber-50 px-4 py-3.5">
                    <p className="text-[15px] leading-normal text-due">Viewing a past starting point (read-only).</p>
                    <button type="button" onClick={exitView} className={buttonClassName('secondary', 'sm', 'mt-2.5')}>
                        Back to current
                    </button>
                </div>
            ) : null}

            <div className="mt-4">
                {error ? <ErrorText className="mb-2">{error}</ErrorText> : null}
                {rows !== null && !complete ? (
                    <p className="mb-2 text-[13px] text-ink-muted">
                        Couldn&apos;t reach the server. Only days saved on this device are listed.
                    </p>
                ) : null}
                {rows === null ? (
                    <LoadingText className="text-sm">Loading…</LoadingText>
                ) : rows.length === 0 && !complete ? null : rows.length === 0 ? (
                    <p className="text-[15px] leading-normal text-ink-muted">
                        No daily starting points yet. The first mark you make each day freezes that morning&apos;s state
                        automatically.
                    </p>
                ) : (
                    <>
                        {rows.length >= SNAPSHOT_PULL_LIMIT ? (
                            <p className="mb-2 text-[13px] text-ink-muted">
                                Showing the latest {SNAPSHOT_PULL_LIMIT} starting points.
                            </p>
                        ) : null}
                        <ul className="border-b border-hairline">
                            {rows.map((row) => (
                                <li
                                    key={row.id}
                                    className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-hairline py-3"
                                >
                                    <div className="min-w-0 flex-[1_1_180px]">
                                        <p className="text-[15px] font-semibold text-ink">
                                            {formatDay(row.capturedOn)}
                                        </p>
                                        {row.markCount === null ? null : (
                                            <p className="text-[13px] text-ink-muted tabular-nums">
                                                {row.markCount} marks
                                            </p>
                                        )}
                                    </div>
                                    <div className="flex shrink-0 gap-2">
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => void viewDay(row.id)}
                                            className={buttonClassName('accentGhost', 'sm')}
                                        >
                                            {openingId === row.id ? 'Opening…' : 'View'}
                                        </button>
                                        {canRestore ? (
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => setConfirmRestoreId(row.id)}
                                            >
                                                Restore
                                            </Button>
                                        ) : null}
                                    </div>
                                </li>
                            ))}
                        </ul>
                    </>
                )}
            </div>

            {confirmRestoreId ? (
                <ConfirmDialog
                    title="Restore this day?"
                    body="Current marks will be replaced with this day's starting annotations. You can undo afterwards."
                    confirmLabel="Restore"
                    danger
                    busy={busy}
                    onConfirm={() => void restoreDay(confirmRestoreId)}
                    onCancel={() => {
                        callOff();
                        setConfirmRestoreId(null);
                    }}
                />
            ) : null}
        </Dialog>
    );
};

const formatDay = (isoDate: string): string => {
    const [y, m, d] = isoDate.split('-').map(Number);
    if (!y || !m || !d) {
        return isoDate;
    }
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
    });
};
