import type { Session } from '@supabase/supabase-js';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';

import { isRegisteredSession, userTypeOf } from '@/features/auth/session';
import { isUnlimited, loadUsage } from '@/features/billing/entitlementsService';
import { LimitReachedNotice } from '@/features/billing/LimitReachedNotice';
import { limitHeadline, type LimitReachedError } from '@/features/billing/limitErrors';
import { isBillingConfigured } from '@/features/billing/pricing';
import { useEntitlements } from '@/features/billing/useEntitlements';
import {
    claimPdfExport,
    EXPORT_NOT_SENT_MESSAGE,
    exportAttemptKey,
    markExportDelivered,
} from '@/features/export/exportClaim';
import { exportNotebookPdf, type NotebookExportScope } from '@/features/export/exportNotebookPdf';
import { buildAnnotatedPdf, deliverPdf } from '@/features/export/exportPdf';
import { loadDocumentBytes } from '@/features/library/documentsService';
import type { NotebookDay } from '@/features/notes/NotebookView';
import { dayLabel, shortDay } from '@/features/viewer/lessonPage/lessonPageLabels';
import { isChunkLoadError, loadAsPrefetch } from '@/lib/staleChunk';
import { useOnline } from '@/lib/useOnline';
import type { DocumentRow, MemberRole } from '@/types/database';
import { Button } from '@/ui/Button';
import { CheckboxRow } from '@/ui/CheckboxRow';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { toast } from '@/ui/toast';

const PricingDialog = lazy(() =>
    import('@/features/billing/PricingDialog').then((m) => ({ default: m.SignedInPricingDialog })),
);

export interface NotebookScore {
    doc: DocumentRow;
    role: MemberRole | null;
    session: Session;
}

export type NotebookExportRole = 'teacher' | 'solo' | 'student';

export interface ExportNotebookDialogProps {
    scoreTitle: string;
    scoreExport?: NotebookScore;
    copy: string | null;
    exportRole: NotebookExportRole;
    days: readonly NotebookDay[];
    currentDay: NotebookDay;
    today: string;
    studentUserId?: string | null;
    onClose: () => void;
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

const localDate = (isoDate: string): Date => {
    const [year, month, day] = isoDate.split('-').map(Number);
    return new Date(year!, month! - 1, day);
};

const shortMonthDay = (isoDate: string, today: string): string =>
    localDate(isoDate).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        ...(isoDate.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    });

const wholeNotebookSummary = (days: readonly NotebookDay[], today: string, solo: boolean): string => {
    const countLabel = plural(days.length, solo ? 'day' : 'lesson');
    if (days.length === 0) {
        return countLabel;
    }
    const dates = days.map((day) => day.date).sort();
    const first = dates[0]!;
    const last = dates[dates.length - 1]!;
    if (first === last) {
        return `${countLabel}, ${shortMonthDay(first, today)}`;
    }
    return `${countLabel}, ${shortMonthDay(first, today)} to ${shortMonthDay(last, today)}`;
};

const singleDaySummary = (day: NotebookDay, today: string, solo: boolean): string => {
    const dateText = solo && day.date === today ? shortDay(day.date) : dayLabel(day.date, today);
    const counts = [
        day.pages.length ? plural(day.pages.length, 'page') : null,
        day.notes.length ? plural(day.notes.length, 'typed note') : null,
    ]
        .filter(Boolean)
        .join(', ');
    return counts ? `${dateText} · ${counts}` : dateText;
};

const usePdfAllowance = (session: Session | null, refused: boolean) => {
    const userId = isRegisteredSession(session) ? session.user.id : null;
    const { entitlements } = useEntitlements(userId);
    const online = useOnline();
    const limit = entitlements?.limits.pdf_exports;
    const unlimited = userTypeOf(session) === 'student' || (limit !== undefined && isUnlimited(limit));
    const [used, setUsed] = useState<number | null>(null);

    useEffect(() => {
        if (!userId || !online || unlimited) return;
        let active = true;
        void loadUsage().then(
            (usage) => {
                if (active) setUsed(usage.pdf_exports ?? 0);
            },
            () => {
                if (active) setUsed(null);
            },
        );
        return () => {
            active = false;
        };
    }, [userId, online, unlimited]);

    const left = online && !unlimited && limit !== undefined && used !== null ? limit - used : null;
    if (refused || (left !== null && left <= 0)) {
        return { exhausted: true, line: 'No PDF exports left this month' };
    }
    if (unlimited) return { exhausted: false, line: null };
    const cost = 'Counts as 1 PDF export';
    return { exhausted: false, line: left === null ? cost : `${cost} · ${left} of ${limit} left this month` };
};

const checkboxStyle = (disabled: boolean) =>
    `-mx-2.5 pointer-fine:min-h-0! gap-2! leading-tight ${disabled ? 'text-ink-muted' : 'cursor-pointer text-ink hover:bg-ink/5'}`;

export const ExportNotebookDialog = ({
    scoreTitle,
    scoreExport,
    copy,
    exportRole,
    days,
    currentDay,
    today,
    studentUserId = null,
    onClose,
}: ExportNotebookDialogProps) => {
    const [scope, setScope] = useState<NotebookExportScope>('all');
    const [includePrivate, setIncludePrivate] = useState(false);
    const [includeScore, setIncludeScore] = useState(false);
    const [limit, setLimit] = useState<LimitReachedError | null>(null);
    const [pricingOpen, setPricingOpen] = useState(false);
    const [status, setStatus] = useState<string | null>(null);
    const { exhausted, line } = usePdfAllowance(scoreExport?.session ?? null, limit !== null);
    const [exporting, setExporting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    // Warm the PDF library while the options are read, so Export PDF need not wait for it.
    useEffect(() => {
        void loadAsPrefetch(() => import('pdf-lib')).catch(() => undefined);
    }, []);

    const solo = exportRole === 'solo';
    const subtitle =
        exportRole === 'teacher' && copy
            ? `Notebook for ${copy} of ${scoreTitle}`
            : `Notebook for your copy of ${scoreTitle}`;
    const singleTitle = solo ? (currentDay.date === today ? 'Today only' : 'This day only') : 'This lesson only';

    const options: readonly { value: NotebookExportScope; title: string; body: string }[] = [
        {
            value: 'all',
            title: 'Whole notebook',
            body: wholeNotebookSummary(days, today, solo),
        },
        {
            value: 'day',
            title: singleTitle,
            body: singleDaySummary(currentDay, today, solo),
        },
    ];

    const handleExport = async () => {
        setExporting(true);
        setError(null);
        setStatus(null);
        try {
            const source = includeScore && !exhausted ? scoreExport : undefined;
            let score: File | undefined;
            if (source) {
                const userId = source.session.user.id;
                const bytes = await loadDocumentBytes(source.doc, { userId, role: source.role });
                score = await buildAnnotatedPdf(source.doc.id, bytes, scoreTitle, { userId, onNotice: toast.error });
            }
            const file = await exportNotebookPdf({
                title: scoreTitle,
                score,
                scope,
                days,
                selectedDate: currentDay.date,
                includePrivate: solo ? true : exportRole === 'teacher' ? includePrivate : false,
                studentUserId: exportRole === 'student' ? studentUserId : null,
            });
            if (!mountedRef.current) return;
            let attempt: string | undefined;
            if (source) {
                attempt = exportAttemptKey(source.session, source.doc.id);
                const claim = await claimPdfExport(source.session, source.doc.id, attempt);
                if (!mountedRef.current) return;
                if (!claim.ok) {
                    if ('limit' in claim) {
                        setLimit(claim.limit);
                        setIncludeScore(false);
                    } else {
                        setStatus(claim.message);
                    }
                    return;
                }
            }
            const outcome = await deliverPdf(file);
            if (outcome === 'cancelled') {
                if (attempt) setStatus(EXPORT_NOT_SENT_MESSAGE);
                return;
            }
            if (attempt) markExportDelivered(attempt);
            if (mountedRef.current) onClose();
        } catch (err) {
            if (mountedRef.current) {
                setError(
                    isChunkLoadError(err)
                        ? 'Part of Cleffy could not be loaded. Check your connection, then reload.'
                        : err instanceof Error
                          ? err.message
                          : 'Could not export notebook.',
                );
            }
        } finally {
            if (mountedRef.current) {
                setExporting(false);
            }
        }
    };

    return (
        <Dialog label="Export notes as PDF" onClose={onClose} sheet maxWidth={560}>
            <p className="-mt-0.5 text-[15px] leading-tight text-ink-muted">{subtitle}</p>

            <div className="mt-5 -mb-1 flex flex-col gap-5">
                <fieldset className="flex flex-col gap-2.5 leading-tight">
                    <legend className="mb-2.5 text-[13px] font-semibold text-ink-muted">What to export</legend>
                    {options.map((option) => (
                        <label
                            key={option.value}
                            className={`flex min-h-11 cursor-pointer items-center gap-2.5 rounded-[14px] border-[1.5px] px-3.5 py-3 transition-colors ${
                                scope === option.value
                                    ? 'border-accent bg-[#f6f5fe] forced-colors:border-[Highlight]'
                                    : 'border-field-line bg-white hover:border-button-line'
                            }`}
                        >
                            <input
                                type="radio"
                                name="notebook-export-scope"
                                value={option.value}
                                checked={scope === option.value}
                                disabled={exporting}
                                onChange={() => setScope(option.value)}
                                className="size-[18px] shrink-0 appearance-none forced-colors:appearance-auto rounded-full border-[1.5px] border-field-line bg-white checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3.5px_#fff]"
                            />
                            <span className="flex flex-col gap-0.5">
                                <span className="text-[15px] font-bold text-ink">{option.title}</span>
                                <span className="text-[13px] text-ink-muted">{option.body}</span>
                            </span>
                        </label>
                    ))}
                </fieldset>

                <div className="flex flex-col gap-1.5 empty:hidden">
                    {exportRole === 'teacher' ? (
                        <CheckboxRow
                            checked={includePrivate}
                            disabled={exporting}
                            onChange={setIncludePrivate}
                            className={checkboxStyle(exporting)}
                        >
                            <span>Include notes and pages only you can see</span>
                        </CheckboxRow>
                    ) : null}
                    {scoreExport ? (
                        <CheckboxRow
                            checked={includeScore && !exhausted}
                            disabled={exporting || exhausted}
                            onChange={setIncludeScore}
                            className={`${checkboxStyle(exporting || exhausted)} ${line ? 'items-start!' : ''}`}
                        >
                            <span className="flex flex-col gap-0.5">
                                <span>Put the marked-up score at the front</span>
                                {line ? <span className="text-[13px] text-ink-muted">{line}</span> : null}
                            </span>
                        </CheckboxRow>
                    ) : null}
                </div>

                <p className="text-[13px] leading-[1.45] text-ink-muted">
                    {solo
                        ? 'Each day starts on a new sheet under its date. Typed notes print as text, and pages print as they look.'
                        : 'Each lesson starts on a new sheet under its date. Typed notes print as text, and pages print as they look.'}
                </p>

                {limit ? (
                    <LimitReachedNotice
                        limit={limit}
                        onUpgrade={isBillingConfigured() ? () => setPricingOpen(true) : undefined}
                    />
                ) : null}
                {pricingOpen && limit ? (
                    <Suspense fallback={null}>
                        <PricingDialog
                            currentTier={limit.tier}
                            reason={limitHeadline(limit)}
                            onClose={() => setPricingOpen(false)}
                        />
                    </Suspense>
                ) : null}
                {status ? (
                    <p role="status" className="text-sm text-ink-soft">
                        {status}
                    </p>
                ) : null}
                {error ? <ErrorText>{error}</ErrorText> : null}

                <div className="flex flex-wrap justify-end gap-2.5">
                    <Button variant="secondary" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button disabled={exporting} onClick={() => void handleExport()}>
                        {exporting ? 'Exporting…' : 'Export PDF'}
                    </Button>
                </div>
            </div>
        </Dialog>
    );
};
