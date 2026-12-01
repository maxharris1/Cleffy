import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

import { assignCopies, countLiveMarks, listAssignmentsForStudents, listRoster } from '@/features/roster/rosterService';
import type { AssignmentAccess, CopyKind, ManagedStudentRow } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { CheckboxRow } from '@/ui/CheckboxRow';
import { Dialog } from '@/ui/Dialog';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { Segmented, type SegmentedOption } from '@/ui/Segmented';
import { SwapLabel } from '@/ui/SwapLabel';
import { TextField } from '@/ui/TextField';
import { toast } from '@/ui/toast';
import { buttonClassName, fieldLabelClassName } from '@/ui/classNames';

export interface AssignDialogProps {
    documentId: string;
    documentTitle: string;
    onClose: () => void;
    /** Fires after at least one assignment landed, so the caller can refresh counts. */
    onAssigned?: () => void;
}

/**
 * Hands a score to one or more students as copies, never the original: one
 * copy each, or one copy they all share.
 *
 * Students who already hold a copy of this score are shown ticked and disabled
 * rather than hidden: a teacher opening this wants to see the whole roster and
 * who is already on it, and assign_copies skips them anyway.
 *
 * Archived students are absent entirely. Their seat is freed and their login is
 * refused, and assign_copies would reject them anyway.
 */
export const AssignDialog = ({ documentId, documentTitle, onClose, onAssigned }: AssignDialogProps) => {
    const [roster, setRoster] = useState<ManagedStudentRow[] | null>(null);
    const [assigned, setAssigned] = useState<Set<string>>(new Set());
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [kind, setKind] = useState<CopyKind>('student');
    const [access, setAccess] = useState<AssignmentAccess>('edit');
    const [liveMarks, setLiveMarks] = useState(0);
    const [includeMarks, setIncludeMarks] = useState(false);
    const [note, setNote] = useState('');
    const [due, setDue] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const readAssigned = useRef(latestOnly(assignedStudentIds));

    const refreshAssigned = async () => {
        const ids = await readAssigned.current(documentId).catch(() => null);
        if (ids) {
            setAssigned(ids);
        }
    };

    useEffect(() => {
        let mounted = true;
        void (async () => {
            try {
                // All before any renders: with the roster alone, a student who
                // already holds a copy would show unticked and enabled.
                const [roster, already, marks] = await Promise.all([
                    listRoster(),
                    readAssigned.current(documentId),
                    countLiveMarks(documentId),
                ]);
                if (!mounted) {
                    return;
                }
                setRoster(roster.filter((student) => student.archived_at === null));
                if (already) {
                    setAssigned(already);
                }
                setLiveMarks(marks);
            } catch (err) {
                if (mounted) {
                    setError(err instanceof Error ? err.message : 'Could not load your roster.');
                }
            }
        })();
        return () => {
            mounted = false;
        };
    }, [documentId]);

    const toggle = (studentUserId: string) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(studentUserId)) {
                next.delete(studentUserId);
            } else {
                next.add(studentUserId);
            }
            return next;
        });
    };

    const targets = (roster ?? []).filter(
        (student) => selected.has(student.student_user_id) && !assigned.has(student.student_user_id),
    );

    const submit = async () => {
        if (targets.length === 0) {
            setError('Pick at least one student.');
            return;
        }

        setError(null);
        setBusy(true);
        let copies: string[];
        try {
            copies = await assignCopies(
                documentId,
                targets.map((student) => student.student_user_id),
                {
                    kind,
                    access,
                    includeMarks: liveMarks > 0 && includeMarks,
                    note: note.trim() || null,
                    dueAt: dueIsoFrom(due),
                },
            );
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Something went wrong.');
            setBusy(false);
            await refreshAssigned();
            return;
        }

        setBusy(false);
        if (copies.length === 0) {
            setError(`Nothing assigned: ${names(targets)} already ${targets.length === 1 ? 'has' : 'have'} a copy.`);
            await refreshAssigned();
            return;
        }

        const { headline, skipped } = receipt(kind, targets, copies);
        onAssigned?.();
        // In the same tick as the close, so the dialog's exit and the toast's
        // entrance overlap and read as one hand-off.
        toast.success(headline, {
            description: skipped > 0 ? `${documentTitle}. ${skipped} skipped.` : documentTitle,
        });
        onClose();
    };

    const pickedCount = targets.length;

    return (
        <Dialog label="Assign to students" onClose={onClose} sheet maxWidth={520}>
            <p className="text-[15px] leading-normal text-ink-muted">
                Give “{documentTitle}” to students on your roster. They will find it waiting the next time they sign in.
            </p>

            {roster === null && error ? (
                <ErrorText className="mt-4">{error}</ErrorText>
            ) : roster === null ? (
                <LoadingText className="mt-4 text-sm">Loading your roster…</LoadingText>
            ) : roster.length === 0 ? (
                <EmptyState
                    className="mt-6 mb-2"
                    title="No students yet"
                    body="Add a student and they get a printed setup code to choose their own sign-in — no email address needed."
                >
                    <Link to="/students" className={buttonClassName('primary', 'sm')}>
                        Add a student
                    </Link>
                </EmptyState>
            ) : (
                <>
                    <ul className="mt-3.5 flex max-h-60 flex-col gap-0.5 overflow-auto overscroll-contain">
                        {roster.map((student) => {
                            const already = assigned.has(student.student_user_id);
                            const picked = !already && selected.has(student.student_user_id);
                            return (
                                <li key={student.id}>
                                    <CheckboxRow
                                        className={
                                            already
                                                ? 'bg-accent/7 text-ink-muted'
                                                : picked
                                                  ? 'cursor-pointer bg-accent/7 font-semibold text-ink'
                                                  : 'cursor-pointer text-ink hover:bg-ink/5'
                                        }
                                        checked={already || picked}
                                        disabled={already || busy}
                                        onChange={() => toggle(student.student_user_id)}
                                    >
                                        <span className="min-w-0 flex-1 truncate">{student.display_name}</span>
                                        {already ? <Badge tone="accent">Assigned</Badge> : null}
                                    </CheckboxRow>
                                </li>
                            );
                        })}
                    </ul>

                    <fieldset className="mt-[18px]">
                        <legend className={`${fieldLabelClassName} mb-2`}>What do they get?</legend>
                        <div className="flex flex-wrap gap-2.5">
                            {COPY_KINDS.map((option) => (
                                <label
                                    key={option.kind}
                                    className={`flex min-h-11 flex-[1_1_180px] cursor-pointer items-start gap-3 rounded-[14px] border-[1.5px] p-3.5 transition-colors ${
                                        kind === option.kind
                                            ? 'border-accent bg-[#f6f5fe]'
                                            : 'border-field-line bg-white hover:border-button-line'
                                    }`}
                                >
                                    <input
                                        type="radio"
                                        name="assign-kind"
                                        value={option.kind}
                                        checked={kind === option.kind}
                                        disabled={busy}
                                        onChange={() => setKind(option.kind)}
                                        className="mt-0.5 size-5 shrink-0 appearance-none rounded-full border-[1.5px] border-field-line bg-white checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3.5px_#fff]"
                                    />
                                    <span>
                                        <span className="block text-[15px] font-semibold text-ink">{option.title}</span>
                                        <span className="mt-0.5 block text-[13px] leading-[1.4] text-ink-muted">
                                            {option.body}
                                        </span>
                                    </span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    {liveMarks > 0 ? (
                        <CheckboxRow
                            className="mt-2 cursor-pointer text-ink hover:bg-ink/5"
                            checked={includeMarks}
                            disabled={busy}
                            onChange={setIncludeMarks}
                        >
                            Include my marks
                        </CheckboxRow>
                    ) : null}

                    <div className="mt-[18px] flex flex-wrap items-center gap-3">
                        <span className={fieldLabelClassName}>Access</span>
                        <Segmented
                            label="Access"
                            size="md"
                            value={access}
                            options={ACCESS_OPTIONS}
                            onChange={setAccess}
                        />
                    </div>
                    <p className="mt-2 text-[13px] leading-normal text-ink-muted">{ACCESS_HINT[access][kind]}</p>

                    <div className="mt-[18px]">
                        <TextField
                            id="assign-note"
                            label="Note (optional)"
                            value={note}
                            maxLength={280}
                            placeholder="Bars 12–24, hands separately"
                            onChange={(event) => setNote(event.target.value)}
                        />
                    </div>
                    <div className="mt-4 max-w-[220px]">
                        <TextField
                            id="assign-due"
                            label="Due date (optional)"
                            type="date"
                            value={due}
                            onChange={(event) => setDue(event.target.value)}
                        />
                    </div>

                    {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}

                    {targets.length > 0 ? (
                        <p className="mt-4 text-[13px] leading-normal text-ink-muted">{copySummary(kind, targets)}</p>
                    ) : null}

                    <div className="mt-5 flex justify-end gap-2">
                        <Button variant="ghost" onClick={onClose} disabled={busy}>
                            Cancel
                        </Button>
                        <Button onClick={() => void submit()} disabled={busy || pickedCount === 0}>
                            <SwapLabel
                                labels={{
                                    idle: pickedCount > 1 ? `Assign to ${pickedCount} students` : 'Assign',
                                    busy: 'Assigning…',
                                }}
                                active={busy ? 'busy' : 'idle'}
                            />
                        </Button>
                    </div>
                </>
            )}
        </Dialog>
    );
};

const COPY_KINDS = [
    { kind: 'student', title: 'A copy each', body: 'Each student marks their own. Your original stays clean.' },
    { kind: 'group', title: 'One shared copy', body: 'A group lesson: everyone marks the same page.' },
] as const satisfies readonly { kind: CopyKind; title: string; body: string }[];

const firstName = (displayName: string): string => displayName.trim().split(/\s+/)[0] ?? displayName;

const copySummary = (kind: CopyKind, students: readonly ManagedStudentRow[]): string => {
    const n = students.length;
    if (kind === 'group') {
        return `Makes one copy shared by ${n} ${n === 1 ? 'student' : 'students'}.`;
    }
    const each = students.map((student) => `one for ${firstName(student.display_name)}`).join(', ');
    return `Makes ${n} ${n === 1 ? 'copy' : 'copies'}: ${each}.`;
};

/**
 * What each access level lets a student do, said where the teacher picks it.
 * A copy can carry the teacher's marks, so Edit reaches those too.
 */
const ACCESS_OPTIONS = [
    { value: 'edit', label: 'Can edit' },
    { value: 'view', label: 'View only' },
] as const satisfies readonly SegmentedOption<AssignmentAccess>[];

const ACCESS_HINT: Record<AssignmentAccess, Record<CopyKind, string>> = {
    edit: {
        student: 'Each of them can add, change and erase marks on their own copy, including yours.',
        group: 'Everyone can add, change and erase marks on the shared copy, including yours.',
    },
    view: {
        student: 'They can read and play from it, but not mark it up.',
        group: 'They can read and play from it, but not mark it up.',
    },
};

/**
 * The students who hold this score: through a copy of it, or through the score
 * itself for an assignment written before the copy model.
 *
 * Read from the teacher's whole assignment map rather than a per-document
 * query: it is the same call the roster page makes, rosters are dozens of rows
 * at most, and it keeps the service surface to the one grouped read.
 */
const assignedStudentIds = async (documentId: string): Promise<Set<string>> => {
    const held = new Set<string>();
    for (const [studentUserId, entries] of await listAssignmentsForStudents()) {
        if (entries.some((entry) => entry.copyOf === documentId || entry.assignment.document_id === documentId)) {
            held.add(studentUserId);
        }
    }
    return held;
};

/**
 * Wraps a read whose calls can land out of order: a result that lands after a
 * newer call's has resolves null, so an older read never overwrites a newer one.
 */
const latestOnly = <A extends unknown[], T>(read: (...args: A) => Promise<T>) => {
    let requested = 0;
    let applied = 0;
    return async (...args: A): Promise<T | null> => {
        const call = ++requested;
        const result = await read(...args);
        if (call < applied) {
            return null;
        }
        applied = call;
        return result;
    };
};

/**
 * What assign_copies' return proves, and nothing a later read could contradict.
 * It returns one id per copy made: one per assigned student for 'student', one
 * for the whole group for 'group', so a shared copy never says who it skipped.
 */
const receipt = (
    kind: CopyKind,
    targets: readonly ManagedStudentRow[],
    copies: readonly string[],
): { headline: string; skipped: number } => {
    const only = targets.length === 1 ? targets[0] : undefined;
    if (only) {
        return { headline: `Assigned to ${only.display_name}`, skipped: 0 };
    }
    if (kind === 'group') {
        return { headline: 'Shared copy assigned', skipped: 0 };
    }
    const n = copies.length;
    return { headline: `Assigned to ${n} ${n === 1 ? 'student' : 'students'}`, skipped: targets.length - n };
};

const names = (students: readonly ManagedStudentRow[]): string =>
    students.length === 1 && students[0] ? students[0].display_name : `${students.length} students`;

/** A date input yields a local calendar day; "due" means the end of that day. */
const dueIsoFrom = (day: string): string | null => {
    if (!day) {
        return null;
    }
    const at = new Date(`${day}T23:59:59`);
    return Number.isNaN(at.getTime()) ? null : at.toISOString();
};
