import { useEffect, useMemo, useState, type ReactNode } from 'react';

import type { NotebookScore } from '@/features/notes/ExportNotebookDialog';
import { sharedWithStudent } from '@/features/notes/lessonAccess';
import { listLessonPages, listPageInk, localIsoDate, type PageInk } from '@/features/notes/lessonPagesService';
import { NewLessonPageDialog } from '@/features/notes/NewLessonPageDialog';
import { NotebookView, type NotebookDay } from '@/features/notes/NotebookView';
import { useNewLessonPage } from '@/features/notes/useNewLessonPage';
import {
    createNote,
    deleteNote,
    listNoteRecipients,
    listNotes,
    todayIsoDate,
    updateNote,
    type NoteRecipient,
} from '@/features/notes/notesService';
import { audienceName } from '@/features/viewer/lessonPage/lessonPageLabels';
import type { LessonPageRow, PracticeNoteRow, PracticeNoteUpdate } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { CheckboxRow } from '@/ui/CheckboxRow';
import { CloseButton } from '@/ui/CloseButton';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { fieldClassName, fieldLabelClassName } from '@/ui/classNames';
import { MoreVerticalIcon } from '@/ui/icons';

export type NotesRole = 'owner' | 'member';

export interface NotesPanelProps {
    documentId: string;
    scoreTitle: string;
    scoreExport?: NotebookScore;
    /** 'owner' opens the journal; every other member gets the shared notes, read-only. */
    role: NotesRole;
    docked?: boolean;
    /** The score refuses writes (archived, read-only seat): no new pages. */
    readOnly?: boolean;
    /** The signed-in member. When null, a student page's own addressee is used instead. */
    userId?: string | null;
    onOpenPage: (pageId: string) => void;
    onClose: () => void;
}

/** One lesson day's pages: the same book useLessonPage pages through ("page N of M"). */
interface PageBook {
    pages: LessonPageRow[];
    createdAt: string;
    lastWrittenAt: string | null;
}

type DayItem = { kind: 'note'; note: PracticeNoteRow; createdAt: string } | ({ kind: 'pages' } & PageBook);

interface Day {
    day: string;
    items: DayItem[];
}

const SOLO_LINE = 'Only you can see these. They stay with this score.';

/**
 * The practice journal for one score.
 *
 * Organized by lesson day rather than as a thread: typed notes and handwritten
 * pages share one list, each under the day it was written for. A page stays
 * under the day it was started however often it is written on later; only its
 * last-written date moves.
 *
 * A student (or any non-owner member) sees only what is shared with them,
 * read-only: the journal is the teacher's, and sharing a line from it is
 * always a deliberate act.
 */
export const NotesPanel = ({
    documentId,
    scoreTitle,
    scoreExport,
    role,
    docked = false,
    readOnly = false,
    userId = null,
    onOpenPage,
    onClose,
}: NotesPanelProps) => {
    const isOwner = role === 'owner';
    const today = todayIsoDate();

    const [notes, setNotes] = useState<PracticeNoteRow[] | null>(null);
    const [pages, setPages] = useState<LessonPageRow[]>([]);
    const [ink, setInk] = useState<Map<string, PageInk>>(new Map());
    const [recipients, setRecipients] = useState<NoteRecipient[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const [composing, setComposing] = useState(false);
    const [notebookDay, setNotebookDay] = useState<string | null>(null);
    const [newPageOpen, setNewPageOpen] = useState(false);
    const [draft, setDraft] = useState('');
    const [notedOn, setNotedOn] = useState(todayIsoDate);
    const [shareDraft, setShareDraft] = useState(false);
    const [recipientId, setRecipientId] = useState<string | null>(null);

    const [menuFor, setMenuFor] = useState<string | null>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editBody, setEditBody] = useState('');
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

    const pageForm = useNewLessonPage({
        documentId,
        recipients,
        onCreated: (page) => {
            setNewPageOpen(false);
            onOpenPage(page.id);
        },
    });
    const closeNewPage = () => {
        pageForm.abandon();
        setNewPageOpen(false);
    };
    if (readOnly && newPageOpen) {
        closeNewPage();
    }

    useEffect(() => {
        let mounted = true;
        void (async () => {
            try {
                const [rows, people, pageRows] = await Promise.all([
                    listNotes(documentId),
                    // Only the owner composes, and only the owner may read the roster.
                    isOwner ? listNoteRecipients(documentId) : Promise.resolve<NoteRecipient[]>([]),
                    listLessonPages(documentId),
                ]);
                if (mounted) {
                    setNotes(rows);
                    setRecipients(people);
                    setPages(pageRows);
                    setRecipientId(people[0]?.studentUserId ?? null);
                    setShareDraft(people.length > 0);
                }
            } catch (err) {
                if (mounted) {
                    setNotes([]);
                    setPages([]);
                    setError(err instanceof Error ? err.message : 'Could not load practice notes.');
                }
            }
        })();
        listPageInk(documentId).then(
            (strokes) => {
                if (mounted) {
                    setInk(strokes);
                }
            },
            () => {},
        );
        return () => {
            mounted = false;
        };
    }, [documentId, isOwner]);

    const solo = isOwner && recipients.length === 0;

    /**
     * The read-only mode shows what is shared with the reader, whoever is asking.
     * RLS already hands a student nothing else, but stating it here means the
     * mode's contract does not depend on which policy happened to match.
     */
    const visible = useMemo(
        () => (notes ?? []).filter((note) => isOwner || sharedWithStudent(note, userId)),
        [notes, isOwner, userId],
    );
    const books = useMemo(
        () => groupPages(isOwner ? pages : pages.filter((page) => sharedWithStudent(page, userId))),
        [pages, isOwner, userId],
    );
    const days = useMemo(() => groupByDay(visible, books), [visible, books]);
    const notebookOpen = notebookDay !== null;
    const notebookDays = useMemo(
        () => (notebookOpen ? days.map((day) => toNotebookDay(day, today, solo || !isOwner)) : []),
        [notebookOpen, days, today, solo, isOwner],
    );
    const running = solo ? runningPage(pages) : null;
    const runningBook = running ? books.find((book) => book.pages.includes(running)) : undefined;

    const todayItems = (days.find((day) => day.day === today)?.items ?? []).filter(
        (item) => item.kind === 'note' || item.pages.length > 1 || item.pages !== runningBook?.pages,
    );
    const olderDays = isOwner ? days.filter((day) => day.day !== today) : days;

    const save = async () => {
        const body = draft.trim();
        if (!body) {
            return;
        }
        setBusy(true);
        setError(null);
        try {
            const created = await createNote(documentId, body, notedOn, solo ? false : shareDraft, recipientId);
            setNotes((prev) => [created, ...(prev ?? [])]);
            if (notebookDay !== null) {
                setNotebookDay(created.noted_on);
            }
            setDraft('');
            setComposing(false);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not save that note.');
        } finally {
            setBusy(false);
        }
    };

    const patchNote = async (id: string, patch: PracticeNoteUpdate) => {
        setBusy(true);
        setError(null);
        try {
            const updated = await updateNote(id, patch);
            setNotes((prev) => (prev ?? []).map((note) => (note.id === id ? updated : note)));
            setEditingId((current) => (current === id ? null : current));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not update that note.');
        } finally {
            setBusy(false);
        }
    };

    const remove = async (id: string) => {
        setBusy(true);
        setError(null);
        try {
            await deleteNote(id);
            setNotes((prev) => (prev ?? []).filter((note) => note.id !== id));
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete that note.');
        } finally {
            setBusy(false);
            setConfirmDeleteId(null);
        }
    };

    const nameOf = (studentUserId: string | null): string => {
        const named = recipients.find((person) => person.studentUserId === studentUserId);
        if (named) {
            return named.displayName;
        }
        return recipients.length === 1 && !studentUserId ? recipients[0]!.displayName : 'the student';
    };

    const visibility = (shared: boolean, name: string): ReactNode =>
        solo || !isOwner ? null : shared ? (
            <Badge tone="ok" className="shrink-0 whitespace-nowrap">
                {`Visible to ${name}`}
            </Badge>
        ) : (
            <Badge className="shrink-0 whitespace-nowrap">Only you</Badge>
        );

    const pageLine = (book: PageBook): string => {
        const paper = book.pages[0]!.paper === 'staff' ? 'Staff paper' : 'Blank';
        if (!isOwner) {
            const youDrew = book.pages.some((page) => {
                const reader = userId ?? page.student_user_id;
                return reader !== null && ink.get(page.id)?.authors.has(reader);
            });
            return `${paper} · ${youDrew ? 'you drew on it too' : 'tap to open'}`;
        }
        const strokes = book.pages.map((page) => ink.get(page.id)).filter((entry) => entry !== undefined);
        if (solo) {
            const written = new Set(strokes.flatMap((entry) => [...entry.days]));
            const last = book.lastWrittenAt ? monthDay(localIsoDate(book.lastWrittenAt)) : null;
            if (written.size > 0) {
                return `${paper} · written on ${plural(written.size, 'day')}${last ? `, last ${last}` : ''}`;
            }
            return last ? `${paper} · last written ${last}` : paper;
        }
        const authors = new Set(strokes.flatMap((entry) => [...entry.authors]));
        const youDrew = [...authors].some((id) => !recipients.some((person) => person.studentUserId === id));
        const drew = [
            ...(youDrew ? ['You drew'] : []),
            ...recipients
                .filter((person) => authors.has(person.studentUserId))
                .map((person) => `${person.displayName} drew`),
        ];
        return drew.length > 0 ? `${paper} · ${drew.join(', ')}` : paper;
    };

    /** A shared page nobody is named on is readable by no student (lesson_pages_select). */
    const pageBadge = (page: LessonPageRow): ReactNode =>
        visibility(page.shared && page.student_user_id !== null, audienceName(page, recipients) ?? 'the student');
    const audienceKey = (page: LessonPageRow): string =>
        page.shared && page.student_user_id !== null ? `shared:${page.student_user_id}` : 'private';

    const renderPageRow = (book: PageBook) => {
        const first = book.pages[0]!;
        const title = first.title ?? (solo ? 'Practice page' : 'Lesson page');
        const oneAudience = new Set(book.pages.map(audienceKey)).size === 1;
        const badge = oneAudience ? pageBadge(first) : null;
        return (
            <li key={first.id}>
                <button
                    type="button"
                    onClick={() => onOpenPage(first.id)}
                    className="flex w-full items-center gap-3.5 rounded-[14px] border border-panel-line bg-white px-3 py-3 text-left transition-colors hover:border-button-line"
                >
                    <PageThumb staff={first.paper === 'staff'} size={isOwner ? 'lg' : 'md'} />
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="truncate text-[15px] font-semibold text-ink">
                            {isOwner || book.pages.length > 1
                                ? `${title} · ${plural(book.pages.length, 'page')}`
                                : title}
                        </span>
                        <span className="text-[13px] text-ink-muted">{pageLine(book)}</span>
                        {badge ? <span className="flex">{badge}</span> : null}
                    </span>
                </button>
                {isOwner && book.pages.length > 1 ? (
                    <div className="mt-1.5 flex flex-col gap-1 pl-3">
                        {book.pages.map((page, index) => (
                            <button
                                key={page.id}
                                type="button"
                                onClick={() => onOpenPage(page.id)}
                                className="flex min-h-11 items-center gap-2 rounded-lg px-2 text-left text-[13px] text-ink hover:bg-ink/5"
                            >
                                <span className="flex-1">{`Page ${index + 1} of ${book.pages.length}`}</span>
                                {oneAudience ? null : pageBadge(page)}
                            </button>
                        ))}
                    </div>
                ) : null}
            </li>
        );
    };

    const noteBadge = (note: PracticeNoteRow) => visibility(note.shared, nameOf(note.student_user_id));

    const renderNoteRow = (note: PracticeNoteRow) => {
        const badge = noteBadge(note);
        return (
            <li
                key={note.id}
                className={`rounded-[14px] border border-panel-line bg-white ${isOwner ? 'px-4 py-3.5' : 'px-3.5 py-3'}`}
            >
                <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                        {editingId === note.id ? (
                            <>
                                <label htmlFor={`practice-note-edit-${note.id}`} className="sr-only">
                                    Edit note
                                </label>
                                <textarea
                                    id={`practice-note-edit-${note.id}`}
                                    rows={3}
                                    value={editBody}
                                    disabled={busy}
                                    onChange={(event) => setEditBody(event.target.value)}
                                    className={fieldClassName('sm', 'resize-y')}
                                />
                                <div className="mt-2 flex justify-end gap-2">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        disabled={busy}
                                        onClick={() => setEditingId(null)}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        size="sm"
                                        disabled={busy || editBody.trim().length === 0}
                                        onClick={() => void patchNote(note.id, { body: editBody.trim() })}
                                    >
                                        Save
                                    </Button>
                                </div>
                            </>
                        ) : (
                            <p className="whitespace-pre-wrap text-[15px] leading-normal text-ink [overflow-wrap:anywhere]">
                                {note.body}
                            </p>
                        )}
                        {badge ? <div className="mt-2.5 flex items-center gap-1.5">{badge}</div> : null}
                    </div>
                    {isOwner ? (
                        <button
                            type="button"
                            aria-label="Note actions"
                            aria-expanded={menuFor === note.id}
                            onClick={() => setMenuFor((current) => (current === note.id ? null : note.id))}
                            className="-mt-1 -mr-1.5 rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-ink/5 pointer-coarse:-m-2 pointer-coarse:p-3.5"
                        >
                            <MoreVerticalIcon size={16} />
                        </button>
                    ) : null}
                </div>

                {/*
              The actions open inline rather than as a floating menu: the panel
              scrolls, and an absolutely-positioned popover would be clipped by
              its own overflow container.
            */}
                {isOwner && menuFor === note.id ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-hairline pt-2">
                        {note.student_user_id ? (
                            <Button
                                variant="ghost"
                                size="sm"
                                disabled={busy}
                                onClick={() => void patchNote(note.id, { shared: !note.shared })}
                            >
                                {note.shared ? 'Hide from student' : 'Make visible to student'}
                            </Button>
                        ) : solo ? null : (
                            // student_user_id is immutable by design, so a note written
                            // with nobody named can never be shared with anyone.
                            <span className="px-2.5 py-1 text-[13px] text-ink-muted">Not addressed to a student</span>
                        )}
                        <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                                setEditingId(note.id);
                                setEditBody(note.body);
                                setMenuFor(null);
                            }}
                        >
                            Edit
                        </Button>
                        <Button
                            variant="dangerGhost"
                            size="sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(note.id)}
                        >
                            Delete
                        </Button>
                    </div>
                ) : null}
            </li>
        );
    };

    const renderItems = (items: DayItem[]) => (
        <ul className={`flex flex-col ${isOwner ? 'gap-2.5' : 'gap-3.5'}`}>
            {items.map((item) => (item.kind === 'note' ? renderNoteRow(item.note) : renderPageRow(item)))}
        </ul>
    );

    const soleRecipient = recipients.length === 1 ? recipients[0] : undefined;

    const composer = (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                void save();
            }}
            className="mt-3 rounded-xl border border-panel-line bg-transparent p-3.5"
        >
            <label htmlFor="practice-note-body" className={fieldLabelClassName}>
                New note
            </label>
            <textarea
                id="practice-note-body"
                rows={3}
                value={draft}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="What to practise before the next lesson…"
                className={fieldClassName('md', 'mt-2 resize-y leading-[1.45] pointer-fine:text-[15px]')}
            />
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
                <div className="w-44">
                    <label htmlFor="practice-note-date" className="sr-only">
                        Lesson day
                    </label>
                    <input
                        id="practice-note-date"
                        type="date"
                        value={notedOn}
                        disabled={busy}
                        onChange={(event) => setNotedOn(event.target.value || todayIsoDate())}
                        className={fieldClassName('sm', 'min-h-11 pointer-fine:text-[15px]')}
                    />
                </div>
                <Button type="submit" disabled={busy || draft.trim().length === 0} className="ml-auto">
                    {busy ? 'Saving…' : 'Save'}
                </Button>
            </div>
            {/*
              Asked whether or not the note is being shared: who a note is
              about is fixed at write time and can never be changed after,
              so guessing it silently would decide, unasked, who could one
              day read the note.
            */}
            {recipients.length > 1 ? (
                <div className="mt-3">
                    <label htmlFor="practice-note-student" className={fieldLabelClassName}>
                        About
                    </label>
                    <select
                        id="practice-note-student"
                        value={recipientId ?? ''}
                        disabled={busy}
                        onChange={(event) => setRecipientId(event.target.value || null)}
                        className={fieldClassName('sm', 'mt-2 min-h-11')}
                    >
                        {recipients.map((person) => (
                            <option key={person.studentUserId} value={person.studentUserId}>
                                {person.displayName}
                            </option>
                        ))}
                    </select>
                </div>
            ) : null}
            {solo ? null : (
                <CheckboxRow
                    className={`mt-1.5 ${shareDraft ? 'bg-accent/7 font-semibold' : ''} ${
                        busy ? 'text-ink-muted' : 'cursor-pointer text-ink'
                    }`}
                    checked={shareDraft}
                    disabled={busy}
                    onChange={setShareDraft}
                >
                    <span>{soleRecipient ? `Visible to ${soleRecipient.displayName}` : 'Visible to student'}</span>
                </CheckboxRow>
            )}
        </form>
    );

    const selectDay = (day: string) => {
        setNotebookDay(day);
        setComposing(false);
    };
    const openNotebook =
        isOwner && notes !== null && (!error || days.length > 0) ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => selectDay(days[0]?.day ?? today)}>
                Open notebook
            </Button>
        ) : null;

    if (notebookOpen) {
        return (
            <NotebookView
                scoreTitle={scoreTitle}
                scoreExport={scoreExport}
                copy={
                    !isOwner
                        ? 'Your copy'
                        : solo
                          ? null
                          : soleRecipient
                            ? `${soleRecipient.displayName}'s copy`
                            : 'Group copy'
                }
                exportRole={isOwner ? (solo ? 'solo' : 'teacher') : 'student'}
                studentUserId={isOwner ? null : userId}
                days={notebookDays}
                today={today}
                selectedDate={notebookDay}
                onSelectDate={selectDay}
                noteBadge={noteBadge}
                composer={
                    isOwner && composing ? (
                        <>
                            {error ? <ErrorText>{error}</ErrorText> : null}
                            {composer}
                        </>
                    ) : null
                }
                onType={
                    isOwner
                        ? () => {
                              if (!draft) {
                                  setNotedOn(notebookDay);
                              }
                              setComposing(!composing);
                          }
                        : undefined
                }
                onOpenPage={onOpenPage}
                onClose={onClose}
                readOnly={readOnly || !isOwner}
            />
        );
    }

    const todayCard = (
        <section aria-label="Today" className="rounded-[18px] border border-panel-line bg-white px-4 pt-3.5 pb-4">
            <h3 className="text-[13px] font-semibold text-ink-muted">{`Today · ${weekdayMonthDay(today, today)}`}</h3>
            <div className="mt-3 grid grid-cols-2 gap-2.5">
                <ChoiceCard
                    title="Type a note"
                    line={solo ? "A few lines about today's practice" : 'A few lines to practise before next time'}
                    pressed={composing}
                    onClick={() => setComposing((open) => !open)}
                />
                {readOnly ? null : (
                    <ChoiceCard
                        title="New page"
                        line="Write or draw by hand, on blank or staff paper"
                        accent
                        onClick={() => {
                            pageForm.reset();
                            setNewPageOpen(true);
                        }}
                    />
                )}
            </div>
            {composing ? composer : null}
            {running ? (
                <div className="mt-3.5 flex items-center gap-3 border-t border-hairline pt-3.5">
                    <PageThumb staff={running.paper === 'staff'} size="sm" />
                    <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-semibold text-ink">
                            {running.title ?? 'Practice page'}
                        </p>
                        <p className="text-[13px] text-ink-muted">
                            {`Started ${monthDay(running.noted_on)}${
                                running.last_written_at
                                    ? ` · last written ${weekdayMonthDay(localIsoDate(running.last_written_at), today)}`
                                    : ''
                            }`}
                        </p>
                    </div>
                    <Button variant="secondary" size="sm" onClick={() => onOpenPage(running.id)}>
                        Keep writing
                    </Button>
                </div>
            ) : null}
            {todayItems.length > 0 ? (
                <div className="mt-3.5 border-t border-hairline pt-3.5">{renderItems(todayItems)}</div>
            ) : null}
        </section>
    );

    const body = (
        <>
            {isOwner ? (
                solo ? (
                    <p className="-mt-0.5 mb-4 text-[15px] leading-normal text-ink-muted">{SOLO_LINE}</p>
                ) : null
            ) : (
                <p className="-mt-0.5 text-[15px] leading-normal text-pretty text-ink-muted">
                    Notes your teacher has shared with you.
                </p>
            )}

            {error ? <ErrorText className="mb-3">{error}</ErrorText> : null}

            {notes === null ? (
                <LoadingText className="text-sm">Loading…</LoadingText>
            ) : (
                <>
                    {isOwner ? todayCard : null}
                    {!isOwner && days.length === 0 ? (
                        <EmptyState
                            title="No notes from your teacher yet."
                            body="Anything they write for you about this piece will show up here."
                            className="py-4"
                        />
                    ) : null}
                    {olderDays.map((day) => (
                        <section key={day.day} className="mt-5">
                            <h3 className="mb-2 text-[13px] font-semibold text-ink-muted">
                                {day.day === today ? 'Today' : weekdayMonthDay(day.day, today)}
                            </h3>
                            {renderItems(day.items)}
                        </section>
                    ))}
                    {isOwner ? null : (
                        <>
                            {days.length > 0 ? (
                                <Button
                                    variant="secondary"
                                    className="mt-3.5 w-full bg-white"
                                    disabled={busy}
                                    onClick={() => selectDay(days[0]!.day)}
                                >
                                    Open notebook
                                </Button>
                            ) : null}
                            <p className="mt-3.5 text-center text-xs text-ink-muted">
                                Pages and notes your teacher keeps private never show here.
                            </p>
                        </>
                    )}
                </>
            )}

            {newPageOpen ? (
                <NewLessonPageDialog
                    scoreTitle={scoreTitle}
                    recipients={recipients}
                    form={pageForm}
                    onClose={closeNewPage}
                />
            ) : null}

            {confirmDeleteId ? (
                <ConfirmDialog
                    title="Delete this note?"
                    body="It will be removed from the journal, and from the student's view if it was shared. This cannot be undone."
                    confirmLabel="Delete"
                    danger
                    busy={busy}
                    onConfirm={() => void remove(confirmDeleteId)}
                    onCancel={() => setConfirmDeleteId(null)}
                />
            ) : null}
        </>
    );

    if (docked) {
        return (
            <aside
                aria-label="Practice notes"
                className="flex min-h-0 max-w-[460px] flex-[1_1_400px] flex-col overflow-y-auto border-l border-panel-line bg-paper px-6 pt-5 pb-8"
            >
                <div className="mb-3 flex items-center gap-3">
                    <h2 className="flex-1 font-display text-[26px] leading-tight text-ink">Practice notes</h2>
                    {openNotebook}
                    <CloseButton onClick={onClose} />
                </div>
                {body}
            </aside>
        );
    }

    return (
        <Dialog label="Practice notes" onClose={onClose} sheet={isOwner ? true : 'flush'} maxWidth={480}>
            {openNotebook ? <div className="mb-3 flex justify-end">{openNotebook}</div> : null}
            {body}
        </Dialog>
    );
};

interface ChoiceCardProps {
    title: string;
    line: string;
    accent?: boolean;
    pressed?: boolean;
    onClick: () => void;
}

const ChoiceCard = ({ title, line, accent = false, pressed, onClick }: ChoiceCardProps) => (
    <button
        type="button"
        aria-pressed={pressed}
        onClick={onClick}
        className={`flex flex-col gap-1 rounded-xl border px-3.5 py-3 text-left transition-colors ${
            accent
                ? 'border-accent bg-accent-tint/50 hover:bg-accent-tint'
                : 'border-button-line bg-white hover:bg-ink/3 aria-pressed:border-ink'
        }`}
    >
        <span className={`text-[15px] font-bold ${accent ? 'text-accent' : 'text-ink'}`}>{title}</span>
        <span className="text-[13px] leading-snug text-ink-muted">{line}</span>
    </button>
);

const PageThumb = ({ staff, size }: { staff: boolean; size: 'sm' | 'md' | 'lg' }) => (
    <span
        aria-hidden="true"
        className={`flex shrink-0 flex-col justify-evenly rounded-sm bg-white px-1 ring-1 ring-field-line ${
            size === 'sm' ? 'h-14 w-11' : size === 'md' ? 'h-[72px] w-14' : 'h-20 w-16'
        }`}
    >
        {staff
            ? [0, 1, 2].map((staffIndex) => (
                  <span key={staffIndex} className="flex flex-col gap-[2px]">
                      {[0, 1, 2, 3, 4].map((line) => (
                          <span key={line} className="h-px bg-stone-400" />
                      ))}
                  </span>
              ))
            : null}
    </span>
);

const latest = (a: string | null, b: string | null): string | null => (a && b ? (a > b ? a : b) : (a ?? b));

const groupPages = (pages: LessonPageRow[]): PageBook[] => {
    const byDay = new Map<string, LessonPageRow[]>();
    for (const page of pages) {
        byDay.set(page.noted_on, [...(byDay.get(page.noted_on) ?? []), page]);
    }
    return [...byDay.values()].map((dayPages) => {
        const ordered = [...dayPages].sort((a, b) => a.position - b.position);
        return {
            pages: ordered,
            createdAt: ordered[0]!.created_at,
            lastWrittenAt: ordered.reduce<string | null>((last, page) => latest(last, page.last_written_at), null),
        };
    });
};

const touchedAt = (page: LessonPageRow): number =>
    Math.max(Date.parse(page.created_at), page.last_written_at ? Date.parse(page.last_written_at) : 0);

/** The page written in or started most recently: what the Today card names and Keep writing reopens. */
const runningPage = (pages: LessonPageRow[]): LessonPageRow | null =>
    pages.reduce<LessonPageRow | null>(
        (best, page) => (!best || touchedAt(page) > touchedAt(best) ? page : best),
        null,
    );

const groupByDay = (notes: PracticeNoteRow[], books: PageBook[]): Day[] => {
    const byDay = new Map<string, DayItem[]>();
    const add = (day: string, item: DayItem) => byDay.set(day, [...(byDay.get(day) ?? []), item]);
    for (const note of notes) {
        add(note.noted_on, { kind: 'note', note, createdAt: note.created_at });
    }
    for (const book of books) {
        add(book.pages[0]!.noted_on, { kind: 'pages', ...book });
    }
    return [...byDay.entries()]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([day, items]) => ({ day, items: items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) }));
};

const toNotebookDay = ({ day, items }: Day, today: string, solo: boolean): NotebookDay => {
    const notes = items.flatMap((item) => (item.kind === 'note' ? [item.note] : []));
    const pages = items.find((item) => item.kind === 'pages')?.pages ?? [];
    const privateDay = !notes.some((note) => note.shared) && !pages.some((page) => page.shared && page.student_user_id);
    const summary = [
        pages.length ? plural(pages.length, 'page') : null,
        notes.length ? plural(notes.length, 'typed note') : null,
        !solo && privateDay ? 'Only you' : null,
    ]
        .filter(Boolean)
        .join(' · ');
    return { date: day, label: weekdayMonthDay(day, today), notes, pages, summary };
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

const localDate = (isoDate: string): Date => {
    const [year, month, day] = isoDate.split('-').map(Number);
    return new Date(year!, month! - 1, day);
};

const monthDay = (isoDate: string): string =>
    localDate(isoDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

const weekdayMonthDay = (isoDate: string, today: string): string =>
    localDate(isoDate).toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        ...(isoDate.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    });
