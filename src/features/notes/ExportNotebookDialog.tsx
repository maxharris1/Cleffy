import { useEffect, useRef, useState } from 'react';

import { exportNotebookPdf, type NotebookExportScope } from '@/features/export/exportNotebookPdf';
import { deliverPdf } from '@/features/export/exportPdf';
import type { NotebookDay } from '@/features/notes/NotebookView';
import { dayLabel } from '@/features/viewer/lessonPage/lessonPageLabels';
import { Button } from '@/ui/Button';
import { CheckboxRow } from '@/ui/CheckboxRow';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';

export type NotebookExportRole = 'teacher' | 'solo' | 'student';

export interface ExportNotebookDialogProps {
    scoreTitle: string;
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

const singleDaySummary = (day: NotebookDay, today: string): string => {
    const dateText = dayLabel(day.date, today);
    const counts = [
        day.pages.length ? plural(day.pages.length, 'page') : null,
        day.notes.length ? plural(day.notes.length, 'typed note') : null,
    ]
        .filter(Boolean)
        .join(', ');
    return counts ? `${dateText} · ${counts}` : dateText;
};

export const ExportNotebookDialog = ({
    scoreTitle,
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
    const [exporting, setExporting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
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
            body: singleDaySummary(currentDay, today),
        },
    ];

    const handleExport = async () => {
        setExporting(true);
        setError(null);
        try {
            const file = await exportNotebookPdf({
                title: scoreTitle,
                scope,
                days,
                selectedDate: currentDay.date,
                includePrivate: solo ? true : exportRole === 'teacher' ? includePrivate : false,
                studentUserId: exportRole === 'student' ? studentUserId : null,
            });
            const outcome = await deliverPdf(file);
            if (!mountedRef.current) {
                return;
            }
            if (outcome === 'downloaded' || outcome === 'shared') {
                onClose();
            }
        } catch (err) {
            if (mountedRef.current) {
                setError(err instanceof Error ? err.message : 'Could not export notebook.');
            }
        } finally {
            if (mountedRef.current) {
                setExporting(false);
            }
        }
    };

    return (
        <Dialog label="Export notes as PDF" onClose={onClose} sheet maxWidth={540}>
            <p className="-mt-2 text-[15px] text-ink-muted">{subtitle}</p>

            <div className="mt-5 flex flex-col gap-5">
                <fieldset className="flex flex-col gap-2.5">
                    <legend className="mb-2.5 text-[13px] font-semibold text-ink-muted">What to export</legend>
                    {options.map((option) => (
                        <label
                            key={option.value}
                            className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-[14px] border-[1.5px] px-3.5 py-3 transition-colors ${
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
                                className="size-5 shrink-0 appearance-none forced-colors:appearance-auto rounded-full border-[1.5px] border-field-line bg-white checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3.5px_#fff]"
                            />
                            <span className="flex flex-col gap-0.5">
                                <span className="text-[15px] font-bold text-ink">{option.title}</span>
                                <span className="text-[13px] leading-[1.4] text-ink-muted">{option.body}</span>
                            </span>
                        </label>
                    ))}
                </fieldset>

                {exportRole === 'teacher' ? (
                    <CheckboxRow
                        checked={includePrivate}
                        disabled={exporting}
                        onChange={setIncludePrivate}
                        className={`-mx-2.5 ${exporting ? 'text-ink-muted' : 'cursor-pointer text-ink hover:bg-ink/5'}`}
                    >
                        <span>Include notes and pages only you can see</span>
                    </CheckboxRow>
                ) : null}

                <p className="text-[13px] leading-[1.45] text-ink-muted">
                    {solo
                        ? 'Each day starts on a new sheet under its date. Typed notes print as text, and pages print as they look.'
                        : 'Each lesson starts on a new sheet under its date. Typed notes print as text, and pages print as they look.'}
                </p>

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
