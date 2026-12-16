import { useEffect, useRef, useState } from 'react';
import { Link, useOutletContext } from 'react-router';

import { initialsOf } from '@/features/account/initials';
import { LimitReachedNotice } from '@/features/billing/LimitReachedNotice';
import { LimitReachedError, isLimitReachedError, TEACHER_TRIAL_CTA } from '@/features/billing/limitErrors';
import { countryName } from '@/features/legal/countries';
import type { LibraryOutletContext } from '@/features/library/LibraryShell';
import { useEntranceDelay } from '@/features/library/scoreRow';
import { AgeAttestationFields, UNDER_AGE_TEACHER_NOTE } from '@/features/roster/AgeAttestationFields';
import { InviteSentDialog, SetupCardDialog } from '@/features/roster/AccessIssuedDialogs';
import { formatDue, nextDueOf } from '@/features/roster/nextDue';
import {
    persistAssignmentCounts,
    persistRosterSnapshot,
    readRosterCacheBasis,
    type RosterCacheBasis,
} from '@/features/roster/rosterCache';
import {
    attestationFor,
    attestationProblem,
    listAssignmentsForStudents,
    listRoster,
    provisionStudent,
    type ProvisionOptions,
    type RosterAssignment,
} from '@/features/roster/rosterService';
import type { CodeCard } from '@/features/roster/studentActions';
import { getDb } from '@/sync/db';
import type { EffectiveTier, ManagedStudentRow } from '@/types/database';
import { Badge } from '@/ui/Badge';
import { Button } from '@/ui/Button';
import { Dialog } from '@/ui/Dialog';
import { EmptyState } from '@/ui/EmptyState';
import { ErrorText } from '@/ui/ErrorText';
import { PageHead } from '@/ui/PageHead';
import { RosterSkeleton } from '@/ui/Skeleton';
import { TextField } from '@/ui/TextField';
import { fieldLabelClassName } from '@/ui/classNames';
import { CheckIcon, ChevronRightIcon, PlusIcon } from '@/ui/icons';

const rosterEyebrow = (active: number, unclaimed: number): string =>
    `${active} ${active === 1 ? 'student' : 'students'} · ${unclaimed} still to set up`;

/**
 * The identifier a student actually types, or null while there is nothing to
 * type yet — an unclaimed code student has a card and no username.
 */
const identifierOf = (student: ManagedStudentRow): string | null => {
    if (student.auth_method === 'email') {
        return student.student_email;
    }
    return student.username ? `@${student.username}` : null;
};

/**
 * The refusal the server would give, said before it is asked.
 *
 * A teacher who downgrades keeps every student they provisioned, so the rows stay
 * reachable — but the plan behind them no longer carries a roster, and the
 * sentence saying so is already written, for the 402 an add comes back with.
 * Borrowing it leaves one wording where two could drift apart.
 */
const noRosterOnThisPlan = (tier: EffectiveTier): LimitReachedError =>
    new LimitReachedError({
        code: 'limit_reached',
        metric: 'students',
        limit: 0,
        // 'student' is provisioned rather than bought, so it is no BillingTier;
        // one who lands here is spending the free plan's limits.
        tier: tier === 'student' ? 'free' : tier,
    });

const countsOf = (grouped: Map<string, RosterAssignment[]>): Array<[string, number]> =>
    [...grouped.entries()].map(([id, rows]) => [id, rows.length]);

/** The newest counts known, with the cache basis they were read against. */
type NewestCounts = { counts: Array<[string, number]>; basis: Promise<RosterCacheBasis> };

const persistSnapshot = (userId: string, roster: ManagedStudentRow[], newest: NewestCounts | null) => {
    void (async () =>
        persistRosterSnapshot(userId, roster, newest?.counts ?? [], newest ? await newest.basis : null))();
};

const eyebrowClassName = 'text-[12px] font-semibold uppercase tracking-[0.08em] text-ink-muted';

/**
 * The teacher's roster: one link per student, each leading to that student's
 * page, where their scores, notes and account actions live.
 *
 * Renders inside LibraryShell, so it inherits the RequireRegistered gate and can
 * reach openPricing through the outlet context — which matters because the two
 * ways an add fails are "the server said no" and "your plan is full", and only
 * the second one is worth showing an upgrade for.
 *
 * The page never counts against the plan itself. A full roster is a 402 from
 * student-provision, arriving as LimitReachedError; anything the client decided
 * on its own would be a second, drifting copy of the limits.
 *
 * Whether the plan has a roster at all is a different question, and one the
 * client may answer: canManageStudents reads the server's own students limit, so
 * it cannot drift either. Personal and provisioned students get `students: 0`,
 * and for them the nav drops this page and Add student goes with it, because
 * the server would refuse every submission.
 *
 * It does not take the roster itself away. A downgrade bans nobody: the students
 * already provisioned keep signing in, and archiving one (on their page) is how a
 * teacher stops that. Hiding those rows would leave live student sign-ins with
 * no way left to reach the control that turns them off.
 */
export const RosterPage = () => {
    const { userId, teacherName, canManageStudents, tier, openPricing, trialEligible, openTeacherTrial } =
        useOutletContext<LibraryOutletContext>();

    const [students, setStudents] = useState<ManagedStudentRow[] | null>(null);
    const [assignments, setAssignments] = useState<Map<string, RosterAssignment[]>>(new Map());
    /**
     * Counts from the Dexie snapshot, shown until the network's assignments
     * arrive (then null). Without them every cached row would read "No scores"
     * — an affirmative claim the cache can't back.
     */
    const [cachedCounts, setCachedCounts] = useState<Map<string, number> | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [limit, setLimit] = useState<LimitReachedError | null>(null);
    const [rosterPromptDismissed, setRosterPromptDismissed] = useState(false);
    const [actionError, setActionError] = useState<string | null>(null);
    const [adding, setAdding] = useState(false);
    const [provisioning, setProvisioning] = useState(false);
    const provisioningRef = useRef(false);
    const [lastAddCountry, setLastAddCountry] = useState('');
    const [lastAddMethod, setLastAddMethod] = useState<SignInMethod>('code');
    const [codeCard, setCodeCard] = useState<CodeCard | null>(null);
    const [invitedEmail, setInvitedEmail] = useState<string | null>(null);
    const rosterGen = useRef(0);

    const newestCountsRef = useRef<NewestCounts | null>(null);

    useEffect(() => {
        let mounted = true;
        const gen = rosterGen.current;
        let rosterResolved = false;
        let assignmentsApplied = false;
        newestCountsRef.current = null;
        const rosterRead = listRoster();
        rosterRead.then(
            () => {
                rosterResolved = true;
            },
            () => undefined,
        );
        // Read before the request, so a count change acknowledged meanwhile outranks this batch.
        const batchBasis = readRosterCacheBasis(userId);
        // A refresh after an add re-reads only the roster, so this batch is the newest whatever the roster read did.
        listAssignmentsForStudents().then(
            (grouped) => {
                if (!mounted) {
                    return;
                }
                assignmentsApplied = true;
                const counts = countsOf(grouped);
                newestCountsRef.current = { counts, basis: batchBasis };
                setAssignments(grouped);
                setCachedCounts(null);
                void batchBasis.then((basis) => persistAssignmentCounts(userId, counts, basis));
            },
            () => {
                if (mounted) {
                    setAssignments(new Map());
                }
            },
        );
        void (async () => {
            const cached = await getDb()
                .rosterCache.get(userId)
                .catch(() => undefined);
            await Promise.resolve();
            if (mounted && cached) {
                newestCountsRef.current ??= {
                    counts: cached.assignmentCounts,
                    basis: Promise.resolve({ cachedAt: cached.cachedAt, revs: cached.assignmentRevs }),
                };
                if (!assignmentsApplied) {
                    setCachedCounts(new Map(cached.assignmentCounts));
                }
            }
            if (mounted && !rosterResolved && gen === rosterGen.current && cached && cached.students.length > 0) {
                setStudents(cached.students);
            }

            try {
                const roster = await rosterRead;
                if (!mounted || gen !== rosterGen.current) {
                    return;
                }
                setStudents(roster);
                setLoadError(null);
                persistSnapshot(userId, roster, newestCountsRef.current);
            } catch (err) {
                if (!mounted || gen !== rosterGen.current) {
                    return;
                }
                setStudents((prev) => prev ?? []);
                setLoadError(err instanceof Error ? err.message : 'Could not load your roster.');
            }
        })();
        return () => {
            mounted = false;
        };
    }, [userId]);

    /**
     * An add re-reads the server and rewrites the snapshot the mount effect
     * paints from, so a remount does not show the roster without the new row.
     */
    const reloadRoster = async () => {
        const gen = ++rosterGen.current;
        let roster: ManagedStudentRow[];
        try {
            roster = await listRoster();
        } catch (err) {
            if (gen === rosterGen.current) {
                setActionError(err instanceof Error ? err.message : 'Could not load your roster.');
            }
            return;
        }
        if (gen !== rosterGen.current) {
            return;
        }
        setStudents(roster);
        setLoadError(null);
        setActionError(null);
        persistSnapshot(userId, roster, newestCountsRef.current);
    };

    /**
     * Closes the dialog once the student exists. A refusal sets the typed notice
     * and leaves the dialog open, so the name the teacher typed survives an
     * upgrade; any other failure throws, for the dialog to show under its fields.
     *
     * Exclusive until provisionStudent settles: the dialog cannot be dismissed
     * meanwhile, and the ref holds even if the plan gate unmounts it.
     */
    const addStudent = async (displayName: string, opts: ProvisionOptions): Promise<void> => {
        if (provisioningRef.current) {
            return;
        }
        provisioningRef.current = true;
        setProvisioning(true);
        setLimit(null);
        setActionError(null);
        try {
            const result = await provisionStudent(displayName, opts);
            setAdding(false);
            if ('loginCode' in result) {
                setCodeCard({ displayName: result.student.displayName, loginCode: result.loginCode, username: null });
            } else {
                setInvitedEmail(result.studentEmail);
            }
        } catch (err) {
            if (isLimitReachedError(err)) {
                setLimit(err);
                return;
            }
            throw err;
        } finally {
            provisioningRef.current = false;
            setProvisioning(false);
        }
        await reloadRoster();
    };

    const activeCount = students?.filter((student) => student.archived_at === null).length ?? 0;
    const unclaimedCount =
        students?.filter((student) => student.archived_at === null && student.claimed_at === null).length ?? 0;
    const dialogOpen = adding && canManageStudents;
    const showNoRosterNotice = !canManageStudents && !rosterPromptDismissed && (students?.length ?? 0) > 0;
    const rosterLimit = limit ?? (showNoRosterNotice ? noRosterOnThisPlan(tier) : null);
    const tryTeacher = openTeacherTrial ?? openPricing;
    const rosterUnavailable = students === null || (loadError !== null && students.length === 0);
    const addButton = (
        <Button onClick={() => setAdding(true)}>
            <PlusIcon size={17} strokeWidth={1.7} />
            Add student
        </Button>
    );

    return (
        <div className="mx-auto w-full max-w-[1100px]">
            {/* The upgrade state below explains the roster in its own words —
                printing the pitch twice on the same screen just reads as noise. */}
            <PageHead
                width="narrow"
                eyebrow={rosterUnavailable ? undefined : rosterEyebrow(activeCount, unclaimedCount)}
                title="Students"
                subtitle={
                    canManageStudents
                        ? 'Each student gets their own sign-in and their own copy of every score you assign. Open a student to see their scores and notes.'
                        : undefined
                }
                action={canManageStudents ? addButton : undefined}
            />

            {rosterLimit && !dialogOpen ? (
                <LimitReachedNotice
                    limit={rosterLimit}
                    trialEligible={trialEligible}
                    onUpgrade={trialEligible ? tryTeacher : openPricing}
                    onDismiss={() => {
                        setLimit(null);
                        setRosterPromptDismissed(true);
                    }}
                    className="mb-6"
                />
            ) : null}
            {actionError ? <ErrorText className="mb-6">{actionError}</ErrorText> : null}

            {students === null ? (
                <RosterSkeleton label="Loading your roster…" />
            ) : rosterUnavailable ? (
                <ErrorText className="mt-8">{loadError}</ErrorText>
            ) : students.length === 0 ? (
                canManageStudents ? (
                    <EmptyState
                        className="mt-10"
                        title="No students yet"
                        body="Add one to print their setup card or send their invite."
                    >
                        {addButton}
                        <p className="text-[13px] leading-normal text-ink-muted">{UNDER_AGE_TEACHER_NOTE}</p>
                    </EmptyState>
                ) : (
                    <NoRosterOnPlan trialEligible={trialEligible} onTryTeacher={tryTeacher} onSeePlans={openPricing} />
                )
            ) : (
                <section>
                    {/* Above the list, not instead of it: the cached roster the
                        effect just painted is exactly what a teacher on a bad
                        connection came for. */}
                    {loadError ? <ErrorText className="mb-4">{loadError}</ErrorText> : null}
                    <div aria-hidden="true" className="flex items-center justify-between px-1 pb-3">
                        <p className={eyebrowClassName}>Student</p>
                        <p className={`${eyebrowClassName} pr-[34px]`}>Scores</p>
                    </div>
                    <ul className="border-b border-hairline">
                        {students.map((student, index) => (
                            <StudentRow
                                key={student.id}
                                student={student}
                                index={index}
                                assignments={assignments.get(student.student_user_id) ?? []}
                                cachedCount={cachedCounts?.get(student.student_user_id)}
                            />
                        ))}
                    </ul>
                    {canManageStudents ? (
                        <p className="mt-[18px] max-w-[760px] text-pretty text-[13px] leading-normal text-ink-muted">
                            {UNDER_AGE_TEACHER_NOTE}
                        </p>
                    ) : null}
                </section>
            )}

            {dialogOpen ? (
                <AddStudentDialog
                    limit={limit}
                    onUpgrade={openPricing}
                    country={lastAddCountry}
                    onCountryChange={setLastAddCountry}
                    method={lastAddMethod}
                    onMethodChange={setLastAddMethod}
                    submitting={provisioning}
                    onAdd={addStudent}
                    onClose={() => setAdding(false)}
                />
            ) : null}

            {codeCard ? (
                <SetupCardDialog card={codeCard} teacherName={teacherName} onClose={() => setCodeCard(null)} />
            ) : null}

            {invitedEmail ? <InviteSentDialog email={invitedEmail} onClose={() => setInvitedEmail(null)} /> : null}
        </div>
    );
};

export const NoRosterOnPlan = ({
    trialEligible,
    onSeePlans,
    onTryTeacher = onSeePlans,
}: {
    trialEligible?: boolean | null;
    onTryTeacher?: () => void;
    onSeePlans: () => void;
}) => (
    <EmptyState
        className="mt-10"
        title="Your plan doesn’t include students"
        body="Teacher and Academy add a roster: each student gets their own sign-in, and you assign scores straight from your library."
    >
        <Button onClick={trialEligible ? onTryTeacher : onSeePlans}>
            {trialEligible ? TEACHER_TRIAL_CTA : 'See plans'}
        </Button>
    </EmptyState>
);

type SignInMethod = 'code' | 'email';

const SIGN_IN_METHODS: ReadonlyArray<{ value: SignInMethod; label: string; hint: string }> = [
    { value: 'code', label: 'Setup code', hint: 'No email needed — a printed card they set up once' },
    { value: 'email', label: 'Email invite', hint: 'They’ll get a link to set their password' },
];

/**
 * Adds one student.
 *
 * Owns the fields that describe this student, so a refused add keeps them and
 * the next open starts blank. The method and country are likely the next
 * student's too, so the page keeps those; the age tick is asked again.
 */
const AddStudentDialog = ({
    limit,
    onUpgrade,
    country,
    onCountryChange,
    method,
    onMethodChange,
    submitting,
    onAdd,
    onClose,
}: {
    limit: LimitReachedError | null;
    onUpgrade: () => void;
    country: string;
    onCountryChange: (country: string) => void;
    method: SignInMethod;
    onMethodChange: (method: SignInMethod) => void;
    submitting: boolean;
    onAdd: (displayName: string, opts: ProvisionOptions) => Promise<void>;
    onClose: () => void;
}) => {
    const [name, setName] = useState('');
    const [email, setEmail] = useState('');
    const [studentEmail, setStudentEmail] = useState('');
    const [ageConfirmed, setAgeConfirmed] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const submit = async () => {
        const displayName = name.trim();
        if (!displayName) {
            setError('Enter the student’s name.');
            return;
        }
        const trimmedStudentEmail = studentEmail.trim();
        if (method === 'email' && !trimmedStudentEmail.includes('@')) {
            setError('Enter the student’s email address.');
            return;
        }
        const ageProblem = attestationProblem(country, ageConfirmed);
        if (ageProblem) {
            setError(ageProblem);
            return;
        }
        setError(null);
        const parentEmail = email.trim() || undefined;
        const attestation = attestationFor(country, countryName(country));
        try {
            const opts: ProvisionOptions =
                method === 'email'
                    ? { parentEmail, method: 'email', studentEmail: trimmedStudentEmail, attestation }
                    : { parentEmail, method: 'code', attestation };
            await onAdd(displayName, opts);
        } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not add that student.');
        }
    };
    const close = () => {
        if (!submitting) {
            onClose();
        }
    };

    return (
        <Dialog label="Add a student" onClose={close} maxWidth={540}>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void submit();
                }}
            >
                {limit ? <LimitReachedNotice limit={limit} onUpgrade={onUpgrade} className="mb-4" /> : null}
                <div className="flex flex-col gap-4">
                    <TextField
                        id="roster-name"
                        label="Student name"
                        value={name}
                        maxLength={80}
                        placeholder="Ada Lovelace"
                        disabled={submitting}
                        onChange={(event) => setName(event.target.value)}
                    />
                    <div>
                        <TextField
                            id="roster-parent-email"
                            label="Parent email (optional)"
                            type="email"
                            value={email}
                            placeholder="parent@example.com"
                            disabled={submitting}
                            onChange={(event) => setEmail(event.target.value)}
                        />
                        <p className="mt-1.5 text-[13px] leading-[1.45] text-ink-muted">
                            Parent email is for your records and for sending the card home — it is never a sign-in.
                        </p>
                    </div>

                    {/* Native radios: this is one choice out of two, the browser
                        already knows how to say that, and arrow keys move between
                        them for free. */}
                    <fieldset>
                        <legend className={`${fieldLabelClassName} mb-2`}>How will they sign in?</legend>
                        <div className="flex flex-wrap gap-2.5">
                            {SIGN_IN_METHODS.map((option) => (
                                <label
                                    key={option.value}
                                    className={`flex flex-[1_1_180px] cursor-pointer items-start gap-3 rounded-[14px] border-[1.5px] p-3.5 transition-colors ${
                                        method === option.value
                                            ? 'border-accent bg-[#f6f5fe]'
                                            : 'border-field-line bg-white hover:border-button-line'
                                    }`}
                                >
                                    <input
                                        type="radio"
                                        name="roster-method"
                                        value={option.value}
                                        checked={method === option.value}
                                        disabled={submitting}
                                        onChange={() => onMethodChange(option.value)}
                                        className="mt-0.5 size-5 shrink-0 accent-accent"
                                    />
                                    <span>
                                        <span className="block text-[15px] font-semibold text-ink">{option.label}</span>
                                        <span className="mt-0.5 block text-[13px] leading-[1.4] text-ink-muted">
                                            {option.hint}
                                        </span>
                                    </span>
                                </label>
                            ))}
                        </div>
                    </fieldset>

                    {method === 'email' ? (
                        <TextField
                            id="roster-student-email"
                            label="Student email"
                            type="email"
                            value={studentEmail}
                            placeholder="student@example.com"
                            disabled={submitting}
                            onChange={(event) => setStudentEmail(event.target.value)}
                        />
                    ) : null}

                    <AgeAttestationFields
                        idPrefix="roster"
                        country={country}
                        onCountryChange={onCountryChange}
                        confirmed={ageConfirmed}
                        onConfirmedChange={setAgeConfirmed}
                        disabled={submitting}
                    />
                </div>
                {error ? <ErrorText className="mt-3">{error}</ErrorText> : null}
                <div className="mt-[22px] flex justify-end gap-2">
                    <Button variant="ghost" onClick={onClose} disabled={submitting}>
                        Cancel
                    </Button>
                    <Button type="submit" disabled={submitting}>
                        {submitting ? 'Adding…' : 'Add student'}
                    </Button>
                </div>
            </form>
        </Dialog>
    );
};

const StudentStatus = ({ student }: { student: ManagedStudentRow }) => {
    if (student.archived_at !== null) {
        return <Badge>Archived</Badge>;
    }
    if (student.claimed_at === null) {
        return <Badge tone="warn">Invited</Badge>;
    }
    return (
        <Badge tone="ok" className="gap-1 pl-1.5">
            <CheckIcon size={13} strokeWidth={2.4} />
            Set up
        </Badge>
    );
};

const StudentRow = ({
    student,
    index,
    assignments,
    cachedCount,
}: {
    student: ManagedStudentRow;
    index: number;
    assignments: RosterAssignment[];
    /** Snapshot count while the network's assignments are still out (else undefined). */
    cachedCount?: number;
}) => {
    const identifier = identifierOf(student);
    const count = assignments.length > 0 ? assignments.length : (cachedCount ?? 0);
    const nextDue = nextDueOf(assignments);
    const entranceDelay = useEntranceDelay(index);

    return (
        <li
            className={`library-list-item border-t border-hairline${entranceDelay === null ? ' library-card-settled' : ''}`}
            style={entranceDelay === null ? undefined : { animationDelay: `${entranceDelay}ms` }}
        >
            <Link
                to={`/students/${student.id}`}
                className="group flex min-h-[76px] flex-wrap items-center gap-x-3.5 gap-y-1 px-1 py-2 text-ink transition-colors hover:bg-ink/[0.03]"
            >
                <span
                    aria-hidden="true"
                    className="grid size-[42px] shrink-0 place-items-center rounded-full bg-blue-600 text-[15px] font-semibold text-white shadow-[0_0_0_2px_var(--color-paper)]"
                >
                    {initialsOf(student.display_name)}
                </span>
                <span className="flex min-w-0 flex-[1_1_220px] flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span className="min-w-0 text-[17px] font-semibold [overflow-wrap:anywhere] group-hover:text-accent-hover">
                        {student.display_name}
                    </span>
                    {/* What they type to get in, beside the name the teacher
                        typed — the two are different strings on both paths. */}
                    {identifier ? (
                        <span className="min-w-0 text-[13px] text-ink-muted [overflow-wrap:anywhere]">
                            {identifier}
                        </span>
                    ) : null}
                    <StudentStatus student={student} />
                </span>
                <span className="flex items-center gap-x-3.5 max-sm:basis-full max-sm:pl-14">
                    {nextDue ? (
                        <span className="whitespace-nowrap text-[13px] text-ink-soft">
                            Next due{' '}
                            <span className="text-ink shadow-[inset_0_-0.52em_0_var(--color-highlighter)]">
                                {formatDue(nextDue)}
                            </span>
                        </span>
                    ) : null}
                    <span className="ml-auto shrink-0 basis-[84px] whitespace-nowrap text-right text-sm tabular-nums text-ink-muted">
                        {count === 0 ? 'No scores' : `${count} ${count === 1 ? 'score' : 'scores'}`}
                    </span>
                    <span aria-hidden="true" className="inline-flex text-ink-muted">
                        <ChevronRightIcon size={18} strokeWidth={1.7} />
                    </span>
                </span>
            </Link>
        </li>
    );
};
