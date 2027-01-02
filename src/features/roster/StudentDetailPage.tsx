import { useEffect, useState } from 'react';
import { Link, useNavigate, useOutletContext, useParams } from 'react-router';

import { initialsOf } from '@/features/account/initials';
import { isUnlimited } from '@/features/billing/entitlementsService';
import { LimitReachedNotice } from '@/features/billing/LimitReachedNotice';
import { isLimitReachedError, type LimitReachedError } from '@/features/billing/limitErrors';
import { StudentCallButton } from '@/features/call/StudentCallButton';
import { countryName } from '@/features/legal/countries';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { formatUpdated } from '@/features/library/libraryFormat';
import { ScoreThumb } from '@/features/library/ScoreThumb';
import { NotFoundPage } from '@/features/marketing/NotFoundPage';
import { AgeAttestationFields } from '@/features/roster/AgeAttestationFields';
import { InviteSentDialog, SetupCardDialog } from '@/features/roster/AccessIssuedDialogs';
import {
    OWN_COPY,
    copyMenuDetail,
    fetchCopyIndex,
    firstNameOf,
    type CopyIndex,
    type ScoreCopy,
} from '@/features/roster/copyIndex';
import { formatDue, nextDueOf } from '@/features/roster/nextDue';
import {
    persistAssignmentChange,
    persistAssignmentCount,
    persistRosterStudent,
    readRosterCacheBasis,
    type RosterCacheBasis,
} from '@/features/roster/rosterCache';
import {
    archiveStudent,
    attestationFor,
    attestationProblem,
    deleteStudent,
    documentThumbRevs,
    fetchStudentTimeline,
    findRosterStudent,
    listAssignmentsForStudent,
    resetStudentAccess,
    restoreStudent,
    setAssignmentAccess,
    unassignScore,
    type RosterAssignment,
    type TeacherAttestation,
    type ThumbRevs,
    type TimelineEntry,
} from '@/features/roster/rosterService';
import {
    archivePromptFor,
    deletePromptFor,
    resetLabelFor,
    resetPromptFor,
    type CodeCard,
    type ConfirmPrompt,
} from '@/features/roster/studentActions';
import { STUDENT_ADD_LIMIT, fetchAddedOriginals } from '@/features/student/teacherAddedScores';
import type { AssignmentAccess, AssignmentRow, Entitlements, ManagedStudentRow } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { LoadingText } from '@/ui/Loading';
import { Segmented } from '@/ui/Segmented';
import { buttonClassName } from '@/ui/classNames';
import { ArrowLeftIcon, PlusIcon } from '@/ui/icons';

type Scores =
    | {
          status: 'ready';
          assignments: RosterAssignment[];
          thumbs: Map<string, ThumbRevs>;
          copies: CopyIndex | null;
          added: Map<string, string>;
      }
    | { status: 'failed'; message: string };

/** The student row and their scores load apart, so a failed score read leaves the account actions reachable. */
type Loaded = {
    status: 'ready';
    student: ManagedStudentRow;
    scores: Scores;
    cacheBasis: RosterCacheBasis;
};

type PageState = { status: 'loading' } | { status: 'failed'; message: string } | { status: 'missing' } | Loaded;

type AccountAction = 'reset' | 'archive' | 'delete';

type AddedBy = { name: string; at: string };

/** One dialog at a time: Dialog neither portals nor ranks its scrims, so two open at once would stack unreadably. */
type AccountDialog =
    | { kind: 'confirm'; action: AccountAction }
    | { kind: 'restore' }
    | { kind: 'card'; card: CodeCard }
    | { kind: 'invite'; email: string };

const ACCESS_OPTIONS = [
    { value: 'edit', label: 'Edit' },
    { value: 'view', label: 'View' },
] as const;

const formatShortDate = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return '';
    }
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};

/** noted_on is a bare date; parsing it as UTC would shift the lesson a day west. */
const formatNoteDay = (isoDate: string): string => {
    const date = new Date(`${isoDate}T00:00:00`);
    if (Number.isNaN(date.getTime())) {
        return isoDate;
    }
    return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};

const possessive = (name: string): string => `${name}’s`;

/**
 * At 44px a phone fits about twelve letters to a line, so a name with a longer
 * word steps down with the viewport instead of breaking inside that word.
 */
const hasLongWord = (name: string): boolean => name.split(/[\s-]+/).some((word) => word.length > 12);

const signInFactsOf = (student: ManagedStudentRow): Array<{ label: string; value: string }> => {
    const signsInWith =
        student.auth_method === 'email'
            ? ['Email', student.student_email].filter(Boolean).join(' · ')
            : student.username
              ? `Username · @${student.username}`
              : 'Setup code';
    const facts: Array<{ label: string; value: string | null }> = [
        { label: 'Signs in with', value: signsInWith },
        { label: 'Set up', value: student.claimed_at ? `Yes, on ${formatShortDate(student.claimed_at)}` : 'Not yet' },
        { label: 'Parent email', value: student.parent_email },
        { label: 'Country', value: student.country ? countryName(student.country) : null },
    ];
    return facts.filter((fact): fact is { label: string; value: string } => Boolean(fact.value));
};

const ACCOUNT_PROMPTS: Record<AccountAction, (student: ManagedStudentRow) => ConfirmPrompt> = {
    reset: resetPromptFor,
    archive: archivePromptFor,
    delete: deletePromptFor,
};

const loadScores = async (student: ManagedStudentRow): Promise<Scores> => {
    try {
        const addedRead = fetchAddedOriginals(student.student_user_id).catch(() => new Map<string, string>());
        const assignments = await listAssignmentsForStudent(student.student_user_id);
        const [thumbs, copies, added] = await Promise.all([
            documentThumbRevs(assignments.map(({ assignment }) => assignment.document_id)).catch(
                () => new Map<string, ThumbRevs>(),
            ),
            assignments.length === 0 ? null : fetchCopyIndex().catch(() => null),
            addedRead,
        ]);
        return { status: 'ready', assignments, thumbs, copies, added };
    } catch (err) {
        return {
            status: 'failed',
            message: err instanceof Error ? err.message : 'Could not load this student’s scores.',
        };
    }
};

const loadStudent = async (userId: string, studentId: string): Promise<Loaded | null> => {
    const basisRead = readRosterCacheBasis(userId);
    const student = await findRosterStudent(studentId);
    const cacheBasis = await basisRead;
    return student ? { status: 'ready', student, scores: await loadScores(student), cacheBasis } : null;
};

export const StudentDetailPage = () => {
    const { studentId = '' } = useParams();
    return <StudentPage key={studentId} studentId={studentId} />;
};

const StudentPage = ({ studentId }: { studentId: string }) => {
    const { userId, teacherName, openPricing, entitlements = null } = useOutletContext<LibraryOutletContext>();
    const navigate = useNavigate();
    const [state, setState] = useState<PageState>({ status: 'loading' });
    const [busy, setBusy] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [accountError, setAccountError] = useState<string | null>(null);
    const [accountLimit, setAccountLimit] = useState<LimitReachedError | null>(null);
    const [dialog, setDialog] = useState<AccountDialog | null>(null);

    useEffect(() => {
        let mounted = true;
        loadStudent(userId, studentId).then(
            (loaded) => {
                if (mounted) {
                    setState(loaded ?? { status: 'missing' });
                }
            },
            (err: unknown) => {
                if (mounted) {
                    setState({
                        status: 'failed',
                        message: err instanceof Error ? err.message : 'Could not load this student.',
                    });
                }
            },
        );
        return () => {
            mounted = false;
        };
    }, [userId, studentId]);

    const commitThenRefresh = async (
        action: () => Promise<unknown>,
        apply: (rows: RosterAssignment[]) => RosterAssignment[],
    ) => {
        if (state.status !== 'ready' || state.scores.status !== 'ready') {
            return;
        }
        const scores = state.scores;
        const studentUserId = state.student.student_user_id;
        setActionError(null);
        setBusy(true);
        try {
            await action();
        } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Something went wrong.');
            setBusy(false);
            return;
        }
        const applied: Scores = { ...scores, assignments: apply(scores.assignments) };
        setState({ ...state, scores: applied });
        void persistAssignmentChange(userId, studentUserId, {
            basis: state.cacheBasis,
            from: scores.assignments.length,
            to: applied.assignments.length,
        });
        try {
            const loaded = await loadStudent(userId, studentId);
            if (!loaded) {
                setState({ status: 'missing' });
            } else if (loaded.scores.status === 'failed') {
                setState({ ...loaded, scores: applied });
                setActionError(loaded.scores.message);
            } else {
                setState(loaded);
                void persistAssignmentCount(userId, studentUserId, loaded.scores.assignments.length, loaded.cacheBasis);
            }
        } catch (err) {
            setActionError(err instanceof Error ? err.message : 'Something went wrong.');
        } finally {
            setBusy(false);
        }
    };

    /** Flips access on the student's existing copy; note and due date stay as they are. */
    const setAccess = (assignment: AssignmentRow, access: AssignmentAccess) =>
        commitThenRefresh(
            () => setAssignmentAccess(assignment.document_id, assignment.student_user_id, access),
            (rows) =>
                rows.map((row) =>
                    row.assignment.id === assignment.id ? { ...row, assignment: { ...row.assignment, access } } : row,
                ),
        );

    const unassign = (assignment: AssignmentRow) =>
        commitThenRefresh(
            () => unassignScore(assignment.document_id, assignment.student_user_id),
            (rows) => rows.filter((row) => row.assignment.id !== assignment.id),
        );

    const runAccountAction = async (action: AccountAction) => {
        if (state.status !== 'ready') {
            return;
        }
        const target = state.student;
        setAccountError(null);
        setBusy(true);
        try {
            if (action === 'reset') {
                const result = await resetStudentAccess(target.id);
                setDialog(
                    'loginCode' in result
                        ? {
                              kind: 'card',
                              card: {
                                  displayName: target.display_name,
                                  loginCode: result.loginCode,
                                  username: result.username,
                              },
                          }
                        : { kind: 'invite', email: result.studentEmail },
                );
            } else if (action === 'archive') {
                await archiveStudent(target.id);
                await persistRosterStudent(userId, target.id, { ...target, archived_at: new Date().toISOString() });
                void navigate('/students');
                return;
            } else {
                await deleteStudent(target.id);
                await persistRosterStudent(userId, target.id, null);
                void navigate('/students');
                return;
            }
        } catch (err) {
            setDialog(null);
            setAccountError(err instanceof Error ? err.message : 'Something went wrong.');
            setBusy(false);
            return;
        }
        await refreshAfterAccountChange(state, target);
    };

    const refreshAfterAccountChange = async (loaded: Loaded, target: ManagedStudentRow) => {
        try {
            const student = await findRosterStudent(studentId);
            if (!student) {
                setState({ status: 'missing' });
                await persistRosterStudent(userId, target.id, null);
                return;
            }
            setState({ ...loaded, student });
            await persistRosterStudent(userId, target.id, student);
            const scores = await loadScores(student);
            if (scores.status === 'failed' && loaded.scores.status === 'ready') {
                setAccountError(scores.message);
            } else {
                setState({ ...loaded, student, scores });
            }
        } catch (err) {
            setAccountError(err instanceof Error ? err.message : 'Something went wrong.');
        } finally {
            setBusy(false);
        }
    };

    /** A refused restore is the plan's seat limit, answered with the upgrade rather than an error. */
    const restore = async (attestation: TeacherAttestation) => {
        if (state.status !== 'ready') {
            return;
        }
        const target = state.student;
        setAccountError(null);
        setAccountLimit(null);
        setBusy(true);
        try {
            await restoreStudent(target.id, attestation);
        } catch (err) {
            if (isLimitReachedError(err)) {
                setAccountLimit(err);
            } else {
                setAccountError(err instanceof Error ? err.message : 'Something went wrong.');
            }
            setDialog(null);
            setBusy(false);
            return;
        }
        setDialog(null);
        await refreshAfterAccountChange(state, target);
    };

    if (state.status === 'missing') {
        return <NotFoundPage landmark="div" />;
    }

    return (
        <div className="mx-auto w-full max-w-[1200px]">
            <p className="-mt-[18px] mb-3.5 max-sm:mt-0">
                <Link
                    to="/students"
                    className="inline-flex min-h-11 items-center gap-1.5 text-[15px] font-medium text-ink-muted transition-colors hover:text-ink"
                >
                    <ArrowLeftIcon size={18} strokeWidth={1.7} />
                    Students
                </Link>
            </p>

            {state.status === 'loading' ? (
                <LoadingText className="mt-6">Loading student…</LoadingText>
            ) : state.status === 'failed' ? (
                <ErrorText className="mt-6">{state.message}</ErrorText>
            ) : state.status === 'ready' ? (
                <StudentDetail
                    {...state}
                    entitlements={entitlements}
                    busy={busy}
                    actionError={actionError}
                    accountError={accountError}
                    accountLimit={accountLimit}
                    onUpgrade={openPricing}
                    onSetAccess={(assignment, access) => void setAccess(assignment, access)}
                    onUnassign={(assignment) => void unassign(assignment)}
                    onAccountAction={(action) => setDialog({ kind: 'confirm', action })}
                    onRestore={() => setDialog({ kind: 'restore' })}
                />
            ) : null}

            {state.status === 'ready' && dialog?.kind === 'confirm' ? (
                <div className="contents [overflow-wrap:anywhere]">
                    <ConfirmDialog
                        {...ACCOUNT_PROMPTS[dialog.action](state.student)}
                        danger={dialog.action === 'delete'}
                        busy={busy}
                        onConfirm={() => void runAccountAction(dialog.action)}
                        onCancel={() => setDialog(null)}
                    />
                </div>
            ) : null}
            {state.status === 'ready' && dialog?.kind === 'restore' ? (
                <div className="contents [overflow-wrap:anywhere]">
                    <RestoreDialog
                        student={state.student}
                        busy={busy}
                        onConfirm={(attestation) => void restore(attestation)}
                        onCancel={() => setDialog(null)}
                    />
                </div>
            ) : null}
            {dialog?.kind === 'card' ? (
                <SetupCardDialog card={dialog.card} teacherName={teacherName} onClose={() => setDialog(null)} />
            ) : null}
            {dialog?.kind === 'invite' ? (
                <InviteSentDialog email={dialog.email} onClose={() => setDialog(null)} />
            ) : null}
        </div>
    );
};

const StudentDetail = ({
    student,
    scores,
    entitlements,
    busy,
    actionError,
    accountError,
    accountLimit,
    onUpgrade,
    onSetAccess,
    onUnassign,
    onAccountAction,
    onRestore,
}: Loaded & {
    entitlements: Entitlements | null;
    busy: boolean;
    actionError: string | null;
    accountError: string | null;
    accountLimit: LimitReachedError | null;
    onUpgrade: () => void;
    onSetAccess: (assignment: AssignmentRow, access: AssignmentAccess) => void;
    onUnassign: (assignment: AssignmentRow) => void;
    onAccountAction: (action: AccountAction) => void;
    onRestore: () => void;
}) => {
    const archived = student.archived_at !== null;
    const assignments = scores.status === 'ready' ? scores.assignments : null;
    const nextDue = assignments ? nextDueOf(assignments) : null;
    const count = assignments?.length ?? 0;
    const added = scores.status === 'ready' ? scores.added : new Map<string, string>();
    const firstName = firstNameOf(student.display_name);
    const addedByOf = (copyId: string): AddedBy | undefined => {
        const originalId = scores.status === 'ready' ? scores.copies?.byCopy.get(copyId)?.originalId : undefined;
        const at = originalId ? added.get(originalId) : undefined;
        return at ? { name: firstName, at } : undefined;
    };

    return (
        <>
            <header className="flex flex-wrap items-center justify-between gap-x-8 gap-y-[18px] border-b border-hairline pb-8">
                <div className="flex min-w-0 items-center gap-5 max-sm:flex-wrap max-sm:gap-4">
                    <span
                        aria-hidden="true"
                        className="grid size-20 shrink-0 place-items-center rounded-full bg-blue-600 text-[28px] font-semibold text-white shadow-[0_0_0_2px_var(--color-paper)]"
                    >
                        {initialsOf(student.display_name)}
                    </span>
                    <div className="min-w-0 [overflow-wrap:anywhere] max-sm:max-w-full max-sm:min-w-[auto] max-sm:flex-[1_1_0]">
                        <h1
                            className={`display-opsz text-balance max-sm:[overflow-wrap:break-word] font-display font-semibold leading-[1.02] tracking-[-0.02em] text-ink sm:text-[60px] ${
                                hasLongWord(student.display_name) ? 'text-[clamp(32px,9.5vw,44px)]' : 'text-[44px]'
                            }`}
                        >
                            {student.display_name}
                        </h1>
                        <p className="mt-3 text-base text-ink-soft">
                            {[
                                student.username ? `@${student.username}` : null,
                                assignments ? `${count} ${count === 1 ? 'score' : 'scores'}` : null,
                            ]
                                .filter(Boolean)
                                .join(' · ')}
                            {nextDue ? (
                                <>
                                    {' · next due '}
                                    <span className="text-ink shadow-[inset_0_-0.52em_0_var(--color-highlighter)]">
                                        {formatDue(nextDue)}
                                    </span>
                                </>
                            ) : null}
                        </p>
                    </div>
                </div>
                <div className="flex min-w-0 flex-wrap gap-2.5">
                    <StudentCallButton student={student} entitlements={entitlements} />
                    <Link to={`/library?assign=${student.id}`} className={buttonClassName('primary')}>
                        <PlusIcon size={17} strokeWidth={1.7} />
                        Assign a score
                    </Link>
                </div>
            </header>

            <div className="mt-10 flex flex-wrap items-start gap-x-16 gap-y-10">
                <section className="min-w-0 flex-[999_1_560px]">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h2 className="display-opsz text-balance font-display [overflow-wrap:anywhere] text-[30px] font-semibold leading-[1.15] tracking-[-0.01em] text-ink">
                            {possessive(student.display_name)} scores
                        </h2>
                        {scores.status === 'ready' && count > 0 ? (
                            <p className="text-sm leading-normal text-pretty text-ink-soft">
                                Each one is their copy. Your original stays clean.
                            </p>
                        ) : null}
                    </div>
                    {actionError ? <ErrorText className="mt-4">{actionError}</ErrorText> : null}
                    {scores.status === 'failed' ? (
                        <ErrorText className="mt-4">{scores.message}</ErrorText>
                    ) : count === 0 ? (
                        <p className="mt-4 text-sm text-ink-muted">
                            Nothing assigned yet. Use Assign a score to pick one from your library.
                        </p>
                    ) : (
                        <ul className="mt-[18px] border-b border-hairline">
                            {scores.assignments.map(({ assignment, documentTitle }) => (
                                <AssignmentItem
                                    key={assignment.id}
                                    assignment={assignment}
                                    title={documentTitle}
                                    thumb={scores.thumbs.get(assignment.document_id)}
                                    copy={scores.copies?.byCopy.get(assignment.document_id)}
                                    addedBy={addedByOf(assignment.document_id)}
                                    rosterId={student.id}
                                    disabled={busy || archived}
                                    busy={busy}
                                    onSetAccess={onSetAccess}
                                    onUnassign={onUnassign}
                                />
                            ))}
                        </ul>
                    )}
                </section>
                <div className="flex min-w-0 max-w-[420px] flex-[1_1_340px] flex-col gap-10">
                    {added.size > 0 ? (
                        <AddedScoresAside firstName={firstName} count={added.size} entitlements={entitlements} />
                    ) : null}
                    <PracticeNotes studentUserId={student.student_user_id} studentName={student.display_name} />
                    <SignInDetails
                        student={student}
                        busy={busy}
                        error={accountError}
                        limit={accountLimit}
                        onUpgrade={onUpgrade}
                        onAction={onAccountAction}
                        onRestore={onRestore}
                    />
                </div>
            </div>
        </>
    );
};

const asideHeadingClassName =
    'display-opsz text-balance font-display [overflow-wrap:anywhere] text-[26px] font-semibold leading-[1.15] tracking-[-0.01em] text-ink';

const AddedScoresAside = ({
    firstName,
    count,
    entitlements,
}: {
    firstName: string;
    count: number;
    entitlements: Entitlements | null;
}) => (
    <section>
        <h2 className={asideHeadingClassName}>Scores {firstName} added</h2>
        <p className="mt-4 text-sm leading-normal text-pretty text-ink-soft">
            {count} of {STUDENT_ADD_LIMIT}. They count toward your plan
            {entitlements && isUnlimited(entitlements.limits.cloud_scores) ? ', which has unlimited scores' : ''}. You
            can remove any of them from the score's menu.
        </p>
    </section>
);

/** formatUpdated's Today and Yesterday read mid-sentence; its dates keep their capital. */
const addedDay = (iso: string): string => {
    const day = formatUpdated(iso);
    return day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : day;
};

/** The teacher's practice journal for this student, newest lesson day first. */
const PracticeNotes = ({ studentUserId, studentName }: { studentUserId: string; studentName: string }) => {
    const [entries, setEntries] = useState<TimelineEntry[] | null>(null);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let mounted = true;
        fetchStudentTimeline(studentUserId).then(
            (rows) => {
                if (mounted) {
                    setEntries(rows);
                }
            },
            (err: unknown) => {
                if (mounted) {
                    setEntries([]);
                    setError(err instanceof Error ? err.message : 'Could not load practice notes.');
                }
            },
        );
        return () => {
            mounted = false;
        };
    }, [studentUserId]);

    return (
        <section>
            <h2 className={asideHeadingClassName}>Practice notes</h2>
            {entries === null ? (
                <LoadingText className="mt-4 text-sm">Loading notes…</LoadingText>
            ) : error ? (
                <ErrorText className="mt-4">{error}</ErrorText>
            ) : entries.length === 0 ? (
                <p className="mt-4 text-sm text-ink-muted">
                    No notes yet — write one from the score while you teach and it lands here.
                </p>
            ) : (
                <ul className="mt-4 border-b border-hairline">
                    {entries.map(({ note, documentTitle }) => (
                        <li key={note.id} className="min-w-0 border-t border-hairline py-4">
                            <p className="text-[13px] text-ink-muted [overflow-wrap:anywhere]">
                                <strong className="font-semibold text-ink">{formatNoteDay(note.noted_on)}</strong>
                                {' · '}
                                <Link
                                    to={`/doc/${note.document_id}`}
                                    className="transition-colors hover:text-ink hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                                >
                                    {documentTitle}
                                </Link>
                            </p>
                            <p className="mt-1.5 mb-2 whitespace-pre-wrap text-[15px] leading-normal text-pretty text-ink [overflow-wrap:anywhere]">
                                {note.body}
                            </p>
                            <Badge
                                tone={note.shared ? 'ok' : 'neutral'}
                                className="max-w-full [overflow-wrap:anywhere]"
                            >
                                {note.shared ? `Visible to ${firstNameOf(studentName)}` : 'Only you'}
                            </Badge>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};

const SignInDetails = ({
    student,
    busy,
    error,
    limit,
    onUpgrade,
    onAction,
    onRestore,
}: {
    student: ManagedStudentRow;
    busy: boolean;
    error: string | null;
    limit: LimitReachedError | null;
    onUpgrade: () => void;
    onAction: (action: AccountAction) => void;
    onRestore: () => void;
}) => {
    const archived = student.archived_at !== null;
    return (
        <section>
            <h2 className={asideHeadingClassName}>Sign-in and details</h2>
            <ul className="mt-4 border-b border-hairline">
                {signInFactsOf(student).map(({ label, value }) => (
                    <li key={label} className="flex justify-between gap-4 border-t border-hairline py-3 text-sm">
                        <span className="shrink-0 text-ink-muted">{label}</span>
                        <span className="min-w-0 text-right font-medium text-ink [overflow-wrap:anywhere]">
                            {value}
                        </span>
                    </li>
                ))}
            </ul>
            {error ? <ErrorText className="mt-4">{error}</ErrorText> : null}
            {limit ? <LimitReachedNotice limit={limit} onUpgrade={onUpgrade} className="mt-4" /> : null}
            <div className="mt-4 flex flex-wrap gap-2">
                {archived ? (
                    <Button variant="secondary" size="sm" disabled={busy} onClick={onRestore}>
                        Restore…
                    </Button>
                ) : (
                    <>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => onAction('reset')}>
                            {resetLabelFor(student)}
                        </Button>
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAction('archive')}>
                            Archive…
                        </Button>
                    </>
                )}
                <Button variant="dangerGhost" size="sm" disabled={busy} onClick={() => onAction('delete')}>
                    Delete student…
                </Button>
            </div>
        </section>
    );
};

/**
 * Restoring re-admits a student, so the teacher vouches for their age again,
 * with the country the row last had, where it has one (rows archived before
 * attestations existed have none).
 */
const RestoreDialog = ({
    student,
    busy,
    onConfirm,
    onCancel,
}: {
    student: ManagedStudentRow;
    busy: boolean;
    onConfirm: (attestation: TeacherAttestation) => void;
    onCancel: () => void;
}) => {
    const [country, setCountry] = useState(student.country ?? '');
    const [confirmed, setConfirmed] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const confirm = () => {
        const problem = attestationProblem(country, confirmed);
        if (problem) {
            setError(problem);
            return;
        }
        onConfirm(attestationFor(country, countryName(country)));
    };

    return (
        <Dialog label="Restore this student?" onClose={onCancel}>
            <p className="text-sm leading-relaxed text-ink-soft">
                {student.display_name} takes a seat again and can sign in as before, with their assignments, marks and
                notes as they were.
            </p>
            <div className="mt-4">
                <AgeAttestationFields
                    idPrefix="restore"
                    country={country}
                    onCountryChange={setCountry}
                    confirmed={confirmed}
                    onConfirmedChange={setConfirmed}
                    disabled={busy}
                />
            </div>
            {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}
            <div className="mt-5 flex justify-end gap-2">
                <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
                    Cancel
                </Button>
                <Button size="sm" onClick={confirm} disabled={busy}>
                    Restore
                </Button>
            </div>
        </Dialog>
    );
};

const AssignmentItem = ({
    assignment,
    title,
    thumb,
    copy,
    addedBy,
    rosterId,
    disabled,
    busy,
    onSetAccess,
    onUnassign,
}: {
    assignment: AssignmentRow;
    title: string;
    thumb: ThumbRevs | undefined;
    copy: ScoreCopy | undefined;
    addedBy: AddedBy | undefined;
    rosterId: string;
    disabled: boolean;
    busy: boolean;
    onSetAccess: (assignment: AssignmentRow, access: AssignmentAccess) => void;
    onUnassign: (assignment: AssignmentRow) => void;
}) => {
    const href = `/doc/${assignment.document_id}`;
    const copyDetail = copy ? copyMenuDetail(copy, rosterId) : null;
    return (
        <li
            className={`flex flex-wrap items-center gap-x-5 gap-y-3.5 border-t border-hairline py-4 ${
                addedBy ? 'rounded-lg px-3 ring-2 ring-tick/40 ring-inset' : ''
            }`}
        >
            <Link to={href} tabIndex={-1} aria-hidden="true" className="block w-[72px] shrink-0">
                <ScoreThumb
                    docId={assignment.document_id}
                    contentRev={thumb?.contentRev ?? 0}
                    thumbRev={thumb?.thumbRev ?? null}
                    frameClassName="aspect-[1275/1650] w-[72px] rounded-[3px] shadow-[0_0_0_1px_rgb(28_25_23/0.1)]"
                />
            </Link>
            <div className="min-w-0 flex-[1_1_260px]">
                <Link
                    to={href}
                    className="text-[17px] font-semibold text-ink [overflow-wrap:anywhere] transition-colors hover:text-accent-hover max-sm:inline-flex max-sm:min-h-11 max-sm:min-w-11 max-sm:items-center pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:items-center"
                >
                    {title}
                </Link>
                {addedBy || copyDetail || assignment.due_at ? (
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {addedBy ? (
                            <Badge tone="ok">
                                Added by {addedBy.name} · {addedDay(addedBy.at)}
                            </Badge>
                        ) : null}
                        {copyDetail ? (
                            <Badge tone={copyDetail === OWN_COPY ? 'neutral' : 'accent'}>{copyDetail}</Badge>
                        ) : null}
                        {assignment.due_at ? <Badge tone="warn">Due {formatDue(assignment.due_at)}</Badge> : null}
                    </div>
                ) : null}
                {assignment.note ? (
                    <p className="mt-2 text-sm leading-[1.45] text-ink-soft [overflow-wrap:anywhere]">
                        {assignment.note}
                    </p>
                ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <fieldset disabled={disabled} className="contents disabled:[&_button]:opacity-50">
                    <Segmented
                        label={`Access for ${title}`}
                        value={assignment.access}
                        options={ACCESS_OPTIONS}
                        onChange={(access) => onSetAccess(assignment, access)}
                    />
                </fieldset>
                <Link to={href} className={buttonClassName('secondary')}>
                    Open
                </Link>
                <Button variant="dangerGhost" disabled={busy} onClick={() => onUnassign(assignment)}>
                    Unassign
                </Button>
            </div>
        </li>
    );
};
