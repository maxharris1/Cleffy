import { lazy, Suspense, useState, type ReactNode } from 'react';

import {
    ExportNotebookDialog,
    type NotebookExportRole,
    type NotebookScore,
} from '@/features/notes/ExportNotebookDialog';
import { useLessonPageStore } from '@/features/viewer/lessonPage/useLessonPageStore';
import { ViewerHeader } from '@/features/viewer/ViewerHeader';
import type { LessonPageRow, PracticeNoteRow } from '@/types/database';
import { Button } from '@/ui/Button';
import { Dialog } from '@/ui/Dialog';
import { EmptyState } from '@/ui/EmptyState';

const LessonPageSurface = lazy(async () => ({
    default: (await import('@/features/viewer/lessonPage/LessonPageSurface')).LessonPageSurface,
}));

export interface NotebookDay {
    date: string;
    label: string;
    summary: string;
    notes: PracticeNoteRow[];
    pages: LessonPageRow[];
}

interface NotebookViewProps {
    scoreTitle: string;
    scoreExport?: NotebookScore;
    copy: string | null;
    exportRole: NotebookExportRole;
    studentUserId?: string | null;
    days: NotebookDay[];
    today: string;
    selectedDate: string;
    onSelectDate: (date: string) => void;
    noteBadge: (note: PracticeNoteRow) => ReactNode;
    composer?: ReactNode;
    onType?: () => void;
    onOpenPage: (id: string) => void;
    onClose: () => void;
    readOnly: boolean;
}

const PagePreview = ({ page }: { page: LessonPageRow }) => {
    const store = useLessonPageStore(page, null);
    return (
        <div role="img" aria-label="Handwritten lesson page" className="pointer-events-none aspect-[400/470] w-full">
            <Suspense fallback={null}>
                <LessonPageSurface page={page} store={store} handle={null} readOnly />
            </Suspense>
        </div>
    );
};

const DayPages = ({
    pages,
    onOpenPage,
    readOnly,
}: Pick<NotebookDay, 'pages'> & Pick<NotebookViewProps, 'onOpenPage' | 'readOnly'>) => {
    const [index, setIndex] = useState(0);
    const page = pages[index]!;
    return (
        <article className="flex min-w-0 flex-col gap-2 px-6 pt-[22px] pb-7">
            <div className="flex flex-wrap items-center gap-2 text-[13px] leading-tight">
                <p className="flex-auto text-ink-muted">
                    {`Lesson page ${index + 1} of ${pages.length} · ${page.paper === 'staff' ? 'Staff paper' : 'Blank'}`}
                </p>
                <button
                    type="button"
                    className="rounded-lg p-2 font-semibold text-accent hover:bg-accent/5 pointer-coarse:min-h-11"
                    onClick={() => onOpenPage(page.id)}
                >
                    {readOnly ? 'Open page' : 'Open to write'}
                </button>
            </div>
            <PagePreview key={page.id} page={page} />
            {pages.length > 1 ? (
                <div className="flex flex-wrap justify-center gap-2">
                    <Button variant="ghost" size="sm" disabled={index === 0} onClick={() => setIndex(index - 1)}>
                        Previous page
                    </Button>
                    <Button
                        variant="ghost"
                        size="sm"
                        disabled={index === pages.length - 1}
                        onClick={() => setIndex(index + 1)}
                    >
                        Next page
                    </Button>
                </div>
            ) : null}
        </article>
    );
};

export const NotebookView = ({
    scoreTitle,
    scoreExport,
    copy,
    exportRole,
    studentUserId = null,
    days,
    today,
    selectedDate,
    onSelectDate,
    noteBadge,
    composer,
    onType,
    onOpenPage,
    onClose,
    readOnly,
}: NotebookViewProps) => {
    const [exportOpen, setExportOpen] = useState(false);
    const unit = copy === null ? 'Day' : 'Lesson';
    const title = `Notebook · ${scoreTitle}`;
    const index = days.findIndex((day) => day.date === selectedDate);
    const current = days[index];
    return (
        <>
            <Dialog label={title} size="full" withHeader={false} onClose={onClose}>
                <div className="min-h-full bg-desk text-ink">
                    <ViewerHeader backTo={onClose} backLabel="‹ Back to score" title={title}>
                        <span className="flex items-center text-[13px] text-on-ink-muted [overflow-wrap:anywhere] lg:min-h-11">
                            {`${copy ?? 'Your copy'} · ${days.length} ${unit.toLowerCase()}${days.length === 1 ? '' : 's'}`}
                        </span>
                        {current ? (
                            <Button
                                variant="inkGhost"
                                size="sm"
                                className="rounded-xl! bg-paper/10! text-paper! hover:bg-paper/15!"
                                onClick={() => setExportOpen(true)}
                            >
                                Export PDF
                            </Button>
                        ) : null}
                    </ViewerHeader>
                    {current ? (
                        <div className="flex flex-col gap-6 p-4 pb-[max(1.5rem,var(--safe-bottom))] sm:flex-row sm:px-6 sm:pt-[18px]">
                            <nav
                                aria-label={`${unit}s`}
                                className="flex max-h-[40dvh] shrink-0 flex-col gap-1.5 overflow-y-auto sm:sticky sm:top-4 sm:max-h-[calc(100dvh-7rem)] sm:w-[220px]"
                            >
                                <h2 className="mb-1.5 text-[13px] font-semibold leading-tight text-ink-muted">{`${unit}s, newest first`}</h2>
                                {days.map((day) => (
                                    <button
                                        type="button"
                                        key={day.date}
                                        aria-current={current === day ? 'true' : undefined}
                                        onClick={() => onSelectDate(day.date)}
                                        className="flex flex-col gap-0.5 rounded-xl border-[1.5px] border-transparent px-3 py-2.5 text-left leading-tight hover:bg-ink/5 aria-[current=true]:border-accent aria-[current=true]:bg-[color-mix(in_srgb,var(--color-accent-tint)_40%,white)]"
                                    >
                                        <span
                                            className={`text-[15px] ${current === day ? 'font-bold text-accent' : 'font-semibold'}`}
                                        >
                                            {day.date === today ? `Today · ${day.label}` : day.label}
                                        </span>{' '}
                                        <span className="text-[13px] text-ink-muted">{day.summary}</span>
                                    </button>
                                ))}
                            </nav>
                            <section
                                aria-label={current.label}
                                className="flex min-w-0 flex-1 flex-col items-center gap-4"
                            >
                                <div
                                    className={`grid w-full max-w-[900px] rounded-md bg-white shadow-[0_0_0_1px_rgba(28,25,23,0.08),0_30px_50px_-30px_rgba(28,25,23,0.55)] ${current.pages.length ? 'lg:grid-cols-2' : ''}`}
                                >
                                    <article
                                        className={`flex min-w-0 flex-col gap-3.5 p-5 sm:px-[30px] sm:pt-[30px] sm:pb-9 lg:min-h-[520px] ${current.pages.length ? 'border-b border-hairline lg:border-r lg:border-b-0' : ''}`}
                                    >
                                        <h2 className="font-display text-[26px] leading-[1.4] font-semibold">
                                            {current.label}
                                        </h2>
                                        {current.notes.length > 0 || onType ? (
                                            <h3 className="text-[13px] leading-tight text-ink-muted">Typed notes</h3>
                                        ) : null}
                                        {current.notes.map((note) => (
                                            <div
                                                key={note.id}
                                                className="flex flex-col items-start gap-2 rounded-xl bg-paper px-4 py-3.5"
                                            >
                                                <p className="whitespace-pre-wrap text-[15px] leading-normal [overflow-wrap:anywhere]">
                                                    {note.body}
                                                </p>
                                                {noteBadge(note)}
                                            </div>
                                        ))}
                                        {onType ? (
                                            <Button
                                                variant="secondary"
                                                size="sm"
                                                className="self-start"
                                                aria-expanded={Boolean(composer)}
                                                onClick={onType}
                                            >
                                                Type a note
                                            </Button>
                                        ) : null}
                                        {composer}
                                    </article>
                                    {current.pages.length ? (
                                        <DayPages
                                            key={current.date}
                                            pages={current.pages}
                                            onOpenPage={onOpenPage}
                                            readOnly={readOnly}
                                        />
                                    ) : null}
                                </div>
                                <footer className="flex flex-wrap items-center justify-center gap-3.5">
                                    <Button
                                        variant="secondary"
                                        className="bg-white px-4! disabled:text-ink/40"
                                        disabled={index === 0}
                                        onClick={() => onSelectDate(days[index - 1]!.date)}
                                    >
                                        ‹ Newer
                                    </Button>
                                    <span
                                        aria-live="polite"
                                        className="text-sm text-ink-muted"
                                    >{`${unit} ${index + 1} of ${days.length}`}</span>
                                    <Button
                                        variant="secondary"
                                        className="bg-white px-4! disabled:text-ink/40"
                                        disabled={index === days.length - 1}
                                        onClick={() => onSelectDate(days[index + 1]!.date)}
                                    >
                                        Older ›
                                    </Button>
                                </footer>
                            </section>
                        </div>
                    ) : (
                        <EmptyState title="No notes yet" className="py-12" />
                    )}
                </div>
            </Dialog>
            {exportOpen && current ? (
                <ExportNotebookDialog
                    scoreTitle={scoreTitle}
                    scoreExport={scoreExport}
                    copy={copy}
                    exportRole={exportRole}
                    days={days}
                    currentDay={current}
                    today={today}
                    studentUserId={studentUserId}
                    onClose={() => setExportOpen(false)}
                />
            ) : null}
        </>
    );
};
