import { callEdgeFunction, limitErrorFrom } from '@/features/billing/billingApi';
import { TEACHER_ATTESTATION_VERSION, consentAgeFor, teacherAttestationText } from '@/features/legal/consentAge';
import { compareRosterStudents } from '@/features/roster/rosterOrder';
import { getSupabase } from '@/lib/supabase';
import type { AssignmentAccess, AssignmentRow, CopyKind, ManagedStudentRow, PracticeNoteRow } from '@/types/database';

/**
 * The teacher's side of the roster: provisioning, assignments, and the practice
 * journal read back as a per-student timeline.
 *
 * Two very different write paths meet here, and the split is deliberate:
 *  - Provisioning creates a real auth user, which no client may do, so
 *    create/reset/archive/restore all go through the student-provision Edge
 *    Function under the service role. managed_students has no client write
 *    policy at all.
 *  - Assigning writes document_members, which also has no client write policy,
 *    so it goes through the assign_copies / set_assignment_access /
 *    unassign_score SECURITY DEFINER RPCs.
 *
 * That leaves the reads, which are plain RLS-scoped selects: the policies in the
 * roster migration already answer "whose row is this?", so nothing below filters
 * by teacher id itself.
 *
 * Raw fetch rather than functions.invoke, for the reason billingApi documents:
 * invoke collapses a non-2xx into FunctionsHttpError and throws the body away,
 * and the 402 body is the entire point — a full roster is a pricing state, not
 * an error, and it has to reach the UI intact.
 */

/**
 * Every column of managed_students the client is granted, which is every column
 * except login_code_hash — `select('*')` would ask for that one too and be
 * refused outright. Shared so the three readers cannot drift from the grant, or
 * from each other, when a column is added.
 */
export const MANAGED_STUDENT_COLUMNS =
    'id, teacher_id, student_user_id, display_name, parent_email, auth_method, username, student_email, claimed_at, archived_at, created_at, updated_at, country, age_attested_at, age_attested_min_age';

/**
 * The teacher vouching for a student's age, as student-provision reads it
 * (readTeacherAttestation in supabase/functions/_shared/consentAge.ts): the
 * country, and the exact sentence the teacher ticked. The server recomputes
 * the age from the country and refuses wording that does not match it.
 */
export interface TeacherAttestation {
    country: string;
    countryName: string;
    confirmed: true;
    wording: string;
    version: string;
}

export const attestationFor = (country: string, countryName: string): TeacherAttestation => ({
    country,
    countryName,
    confirmed: true,
    wording: teacherAttestationText(consentAgeFor(country), countryName),
    version: TEACHER_ATTESTATION_VERSION,
});

/** What a form shows when the two fields are not both answered, or null when they are. */
export const attestationProblem = (country: string, confirmed: boolean): string | null => {
    if (!country) {
        return 'Choose the country the student lives in.';
    }
    if (!confirmed) {
        return 'Confirm the student meets the minimum age for their country.';
    }
    return null;
};

export interface ProvisionedStudent {
    id: string;
    studentUserId: string;
    displayName: string;
}

/**
 * How a new student will get in, and therefore what comes back.
 *
 * `parentEmail` is the PARENT's on both paths — for the teacher's records and
 * for sending the card home — and stays independent of `studentEmail`, which is
 * the student's own and exists only on the invite path. Conflating them would
 * mean a parent's address could be turned into a child's sign-in.
 */
export type ProvisionOptions = { attestation: TeacherAttestation } & (
    { parentEmail?: string; method: 'code' } | { parentEmail?: string; method: 'email'; studentEmail: string }
);

/** A printed card, or an invite already in flight — never both. */
export type ProvisionResult =
    | {
          student: ProvisionedStudent;
          /** Readable exactly once. Nothing can look it up again — only 'reset' replaces it. */
          loginCode: string;
      }
    | { student: ProvisionedStudent; invited: true; studentEmail: string };

/** The same two shapes after a reset, minus the row itself, which is unchanged. */
export type ResetResult =
    | {
          loginCode: string;
          /** The username the student already claimed, kept across the reset; null if they never did. */
          username: string | null;
      }
    | { invited: true; studentEmail: string };

/** An assignment paired with its copy's title and original, joined client-side. */
export interface RosterAssignment {
    assignment: AssignmentRow;
    documentTitle: string;
    copyOf: string | null;
}

/** One practice-journal entry with the score it was written against. */
export interface TimelineEntry {
    note: PracticeNoteRow;
    documentTitle: string;
}

const messageFrom = async (response: Response, fallback: string): Promise<string> => {
    try {
        const body = (await response.json()) as { error?: string; message?: string };
        return body.error || body.message || fallback;
    } catch {
        return fallback;
    }
};

/**
 * Turns any non-2xx from student-provision into the right kind of throw.
 *
 * A 402 is the roster stock being full, which the pricing UI renders as an
 * upgrade prompt rather than red error text, so it keeps its type all the way
 * up. Everything else is a plain Error carrying whatever the server said.
 */
const failFrom = async (response: Response, fallback: string): Promise<never> => {
    const limit = await limitErrorFrom(response);
    if (limit) {
        throw limit;
    }
    throw new Error(await messageFrom(response, fallback));
};

const provision = (payload: Record<string, unknown>): Promise<Response> =>
    callEdgeFunction('student-provision', payload);

/**
 * Where the invite and reset emails have to land. The function cannot work this
 * out for itself — it has no idea which origin the teacher is on — so every call
 * that could send mail carries it.
 */
const welcomeRedirect = (): string => `${window.location.origin}/student/welcome`;

interface ProvisionBody {
    student?: ProvisionedStudent;
    loginCode?: string;
    username?: string | null;
    invited?: boolean;
    studentEmail?: string;
}

/**
 * Creates the student account and the roster row that names it.
 *
 * Throws LimitReachedError when the seat would exceed the plan's roster, and a
 * plain Error carrying the server's own words for the rest — including the 409
 * that says this address is already somebody's sign-in, which is a sentence the
 * teacher has to read rather than a state the UI can resolve for them.
 */
export const provisionStudent = async (displayName: string, opts: ProvisionOptions): Promise<ProvisionResult> => {
    const trimmedEmail = opts.parentEmail?.trim();
    const response = await provision({
        action: 'create',
        displayName: displayName.trim(),
        method: opts.method,
        attestation: opts.attestation,
        ...(trimmedEmail ? { parentEmail: trimmedEmail } : {}),
        ...(opts.method === 'email' ? { studentEmail: opts.studentEmail.trim(), redirectTo: welcomeRedirect() } : {}),
    });
    if (!response.ok) {
        return failFrom(response, 'Could not add that student.');
    }

    const body = (await response.json()) as ProvisionBody;
    if (!body.student) {
        throw new Error('The student was created but the server did not say who — reload your roster.');
    }
    if (opts.method === 'email') {
        if (!body.invited || !body.studentEmail) {
            // The seat is spent either way, so this is not a retry prompt.
            throw new Error('The student was created but the invite did not go out — reset their access to send it.');
        }
        return { student: body.student, invited: true, studentEmail: body.studentEmail };
    }
    if (!body.loginCode) {
        // Same: reload the roster and reset access for whoever appeared.
        throw new Error('The student was created but no setup code came back — reset their access to get one.');
    }
    return { student: body.student, loginCode: body.loginCode };
};

/**
 * What the teacher reads when a reset fails part-way (decision 49 item 5): the
 * server holds the student's current card for up to 10 minutes, so that card
 * cannot be used to set up an account until the reset is retried or the hold
 * runs out.
 */
export const RESET_INCOMPLETE_MESSAGE =
    'The reset did not finish. The student’s current card is held for up to 10 minutes, so it cannot be used meanwhile. Try the reset again.';

/**
 * The same when the server could not tell whether the student's password was
 * changed (20261022110800_student_code_reset_quarantine.sql): the retry is held
 * off until that is settled, so it says to try again in a few minutes
 * (decision 60(a)).
 */
export const RESET_UNCONFIRMED_MESSAGE =
    'The reset did not finish, and we could not confirm whether the student’s password was changed. Their current card is held for up to 10 minutes. Try the reset again in a few minutes.';

/** The same two for an email-method student, who has no card (the answer says `method: 'email'`). */
export const EMAIL_RESET_INCOMPLETE_MESSAGE =
    'The reset did not finish and no new link was sent. The student’s account is held for up to 10 minutes, so another reset cannot start meanwhile. Try the reset again.';

export const EMAIL_RESET_UNCONFIRMED_MESSAGE =
    'The reset did not finish, and we could not confirm whether the student’s password was changed. No new link was sent. Try the reset again in a few minutes.';

/**
 * The hold a failed reset left, by student: sent with the next reset of that
 * student so it resumes its own hold (20261022110500_student_code_reset_holder.sql).
 * In memory only: after a reload the hold simply runs out.
 */
const pendingResetTokens = new Map<string, string>();

/**
 * Cuts off however the student gets in today and issues the replacement.
 *
 * One action for both paths because it is one intent — "they cannot get in, fix
 * it" — and the roster row already knows which door they use. A code student
 * gets a fresh card (keeping the username they claimed, if they ever did); an
 * invited student gets another link. Either way whatever they had stops working
 * the moment this returns, which is what makes it the answer to a lost card AND
 * to a password someone else now knows.
 */
export const resetStudentAccess = async (studentId: string): Promise<ResetResult> => {
    const resetToken = pendingResetTokens.get(studentId);
    const response = await provision({
        action: 'reset',
        studentId,
        redirectTo: welcomeRedirect(),
        ...(resetToken ? { resetToken } : {}),
    });
    if (!response.ok) {
        const failure = (await response
            .clone()
            .json()
            .catch(() => ({}))) as { code?: string; resetToken?: unknown; method?: unknown };
        const email = failure.method === 'email';
        // The server kept the reset's hold on the student's current card; the
        // token lets the teacher's next try resume it instead of waiting. Any
        // failure that hands one back is kept, not just reset_incomplete.
        if (typeof failure.resetToken === 'string') {
            pendingResetTokens.set(studentId, failure.resetToken);
        }
        if (failure.code === 'reset_incomplete') {
            throw new Error(email ? EMAIL_RESET_INCOMPLETE_MESSAGE : RESET_INCOMPLETE_MESSAGE);
        }
        if (failure.code === 'reset_unconfirmed') {
            throw new Error(email ? EMAIL_RESET_UNCONFIRMED_MESSAGE : RESET_UNCONFIRMED_MESSAGE);
        }
        if (failure.code === 'reset_lost') {
            pendingResetTokens.delete(studentId);
        }
        return failFrom(response, 'Could not reset that student’s access.');
    }
    pendingResetTokens.delete(studentId);
    const body = (await response.json()) as ProvisionBody;
    if (body.invited) {
        if (!body.studentEmail) {
            throw new Error('The server did not say where the link was sent.');
        }
        return { invited: true, studentEmail: body.studentEmail };
    }
    if (!body.loginCode) {
        throw new Error('The server did not return a new setup code.');
    }
    return { loginCode: body.loginCode, username: body.username ?? null };
};

/** Frees the seat and revokes the code. Deletes nothing — restore brings it all back. */
export const archiveStudent = async (studentId: string): Promise<void> => {
    const response = await provision({ action: 'archive', studentId });
    if (!response.ok) {
        await failFrom(response, 'Could not archive that student.');
    }
};

/**
 * Re-occupies a seat, so this can be refused with LimitReachedError exactly as
 * create is. Needs the teacher's attestation again, as create does.
 */
export const restoreStudent = async (studentId: string, attestation: TeacherAttestation): Promise<void> => {
    const response = await provision({ action: 'restore', studentId, attestation });
    if (!response.ok) {
        await failFrom(response, 'Could not restore that student.');
    }
};

/**
 * Deletes the student for good: their markings are scrubbed from every score
 * and lesson-history snapshot, then their account goes, and with it the
 * roster row, assignments and practice notes. Nothing brings it back.
 */
export const deleteStudent = async (studentId: string): Promise<void> => {
    const response = await provision({ action: 'delete', studentId });
    if (!response.ok) {
        await failFrom(response, 'Could not delete that student.');
    }
};

const POSTGREST_MAX_ROWS = 1000;

/**
 * The teacher's roster: active students first, then archived, each block
 * alphabetical.
 *
 * Sorted here rather than in the query because the ordering is two-level and the
 * first level is a predicate (archived or not), not a column — ordering by
 * archived_at would sort the archived block by when it was archived.
 */
export const listRoster = async (): Promise<ManagedStudentRow[]> => {
    const rows: ManagedStudentRow[] = [];
    for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
        const { data, error } = await getSupabase()
            .from('managed_students')
            .select(MANAGED_STUDENT_COLUMNS)
            .order('id')
            .range(from, from + POSTGREST_MAX_ROWS - 1);
        if (error) {
            throw new Error(`Could not load your roster: ${error.message}`);
        }
        const page = data ?? [];
        rows.push(...page);
        if (page.length < POSTGREST_MAX_ROWS) {
            return rows.sort(compareRosterStudents);
        }
    }
};

const isUuid = (value: string): boolean =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export const findRosterStudent = async (studentId: string): Promise<ManagedStudentRow | null> => {
    if (!isUuid(studentId)) {
        return null;
    }
    const { data, error } = await getSupabase()
        .from('managed_students')
        .select(MANAGED_STUDENT_COLUMNS)
        .eq('id', studentId)
        .maybeSingle();
    if (error) {
        throw new Error(`Could not load this student: ${error.message}`);
    }
    return data;
};

const DOCUMENT_ID_BATCH = 100;

/**
 * Splits score ids into batches small enough that neither the response row cap
 * nor the request URL length cuts a batch short.
 */
export const documentIdBatches = (documentIds: string[]): string[][] => {
    const unique = [...new Set(documentIds)];
    const batches: string[][] = [];
    for (let from = 0; from < unique.length; from += DOCUMENT_ID_BATCH) {
        batches.push(unique.slice(from, from + DOCUMENT_ID_BATCH));
    }
    return batches;
};

interface DocumentSummary {
    title: string;
    copyOf: string | null;
}

const documentSummaries = async (documentIds: string[]): Promise<Map<string, DocumentSummary>> => {
    const pages = await Promise.all(
        documentIdBatches(documentIds).map(async (ids) => {
            const { data, error } = await getSupabase().from('documents').select('id, title, copy_of').in('id', ids);
            if (error) {
                throw new Error(`Could not load score titles: ${error.message}`);
            }
            return data ?? [];
        }),
    );
    return new Map(pages.flat().map((row) => [row.id, { title: row.title, copyOf: row.copy_of ?? null }]));
};

const UNKNOWN_TITLE = 'Untitled score';

export interface ThumbRevs {
    contentRev: number;
    thumbRev: number | null;
}

export const documentThumbRevs = async (documentIds: string[]): Promise<Map<string, ThumbRevs>> => {
    const pages = await Promise.all(
        documentIdBatches(documentIds).map(async (ids) => {
            const { data, error } = await getSupabase()
                .from('documents')
                .select('id, content_rev, thumb_rev')
                .in('id', ids);
            if (error) {
                throw new Error(`Could not load score previews: ${error.message}`);
            }
            return data ?? [];
        }),
    );
    return new Map(
        pages.flat().map((row) => [row.id, { contentRev: row.content_rev ?? 0, thumbRev: row.thumb_rev ?? null }]),
    );
};

/**
 * Every assignment the teacher owns, grouped by the student it belongs to.
 *
 * No teacher filter: the assignments policy already resolves to "mine as the
 * score owner, or mine as the student", and a teacher is never the latter.
 */
export const listAssignmentsForStudents = async (): Promise<Map<string, RosterAssignment[]>> => {
    const grouped = new Map<string, RosterAssignment[]>();
    for (const row of await withTitles(await readAssignments())) {
        const forStudent = grouped.get(row.assignment.student_user_id) ?? [];
        forStudent.push(row);
        grouped.set(row.assignment.student_user_id, forStudent);
    }
    return grouped;
};

/** Every page, not just the first: PostgREST caps each response at max_rows. */
export const readAssignments = async (studentUserId?: string): Promise<AssignmentRow[]> => {
    const rows: AssignmentRow[] = [];
    for (let from = 0; ; from += POSTGREST_MAX_ROWS) {
        let query = getSupabase().from('assignments').select('*');
        if (studentUserId !== undefined) {
            query = query.eq('student_user_id', studentUserId);
        }
        const { data, error } = await query
            .order('created_at', { ascending: false })
            .order('id')
            .range(from, from + POSTGREST_MAX_ROWS - 1);
        if (error) {
            throw new Error(`Could not load assignments: ${error.message}`);
        }
        const page = data ?? [];
        rows.push(...page);
        if (page.length < POSTGREST_MAX_ROWS) {
            return rows;
        }
    }
};

const withTitles = async (rows: AssignmentRow[]): Promise<RosterAssignment[]> => {
    const summaries = await documentSummaries(rows.map((row) => row.document_id));
    return rows.map((assignment) => {
        const summary = summaries.get(assignment.document_id);
        return {
            assignment,
            documentTitle: summary?.title ?? UNKNOWN_TITLE,
            copyOf: summary?.copyOf ?? null,
        };
    });
};

export const listAssignmentsForStudent = async (studentUserId: string): Promise<RosterAssignment[]> =>
    withTitles(await readAssignments(studentUserId));

/** The RPCs raise structured errors; these are the ones a teacher can act on. */
const rpcMessage = (raw: string, fallback: string): string => {
    if (raw.includes('not on your roster')) {
        return 'That student is not on your active roster — restore them first.';
    }
    if (raw.includes('only the score owner')) {
        return 'Only the owner of a score can assign it.';
    }
    if (raw.includes('access must be')) {
        return 'Choose whether the student can edit or only view.';
    }
    if (raw.includes('not authenticated')) {
        return 'Your session expired. Sign in again and retry.';
    }
    return `${fallback} ${raw}`;
};

export interface AssignCopiesOptions {
    kind: CopyKind;
    access: AssignmentAccess;
    includeMarks: boolean;
    note?: string | null;
    dueAt?: string | null;
}

/**
 * Assigns an original as one copy per student ('student') or one copy they all
 * share ('group') and returns the new copy ids. A student who already holds a
 * copy of this original is skipped, so it may return fewer ids than students.
 */
export const assignCopies = async (
    documentId: string,
    studentUserIds: string[],
    { kind, access, includeMarks, note, dueAt }: AssignCopiesOptions,
): Promise<string[]> => {
    const { data, error } = await getSupabase().rpc('assign_copies', {
        p_document: documentId,
        p_students: studentUserIds,
        p_kind: kind,
        p_access: access,
        p_note: note ?? null,
        p_due_at: dueAt ?? null,
        p_include_marks: includeMarks,
    });
    if (error) {
        throw new Error(rpcMessage(error.message, 'Could not assign that score:'));
    }
    return data ?? [];
};

/**
 * Flips an existing assignment's access, and the membership role with it.
 * Note and due date are left as they are.
 */
export const setAssignmentAccess = async (
    documentId: string,
    studentUserId: string,
    access: AssignmentAccess,
): Promise<void> => {
    const { error } = await getSupabase().rpc('set_assignment_access', {
        p_document: documentId,
        p_student: studentUserId,
        p_access: access,
    });
    if (error) {
        throw new Error(rpcMessage(error.message, 'Could not change access:'));
    }
};

/** Live marks on a score, so the assign dialog offers to copy them only when there are some. */
export const countLiveMarks = async (documentId: string): Promise<number> => {
    const { count, error } = await getSupabase()
        .from('annotations')
        .select('id', { count: 'exact', head: true })
        .eq('document_id', documentId)
        .is('deleted_at', null);
    if (error) {
        throw new Error(`Could not count the marks on this score: ${error.message}`);
    }
    return count ?? 0;
};

/** Withdraws the assignment and the membership it granted. Annotations stay. */
export const unassignScore = async (documentId: string, studentUserId: string): Promise<void> => {
    const { error } = await getSupabase().rpc('unassign_score', {
        p_document: documentId,
        p_student: studentUserId,
    });
    if (error) {
        throw new Error(rpcMessage(error.message, 'Could not unassign that score:'));
    }
};

/**
 * One student's practice journal, newest lesson day first.
 *
 * No author filter: practice_notes' policy already limits a teacher to notes
 * they wrote, so this reads as "my notes about this student" — a note another
 * teacher wrote about the same account is invisible here by construction.
 */
export const fetchStudentTimeline = async (studentUserId: string): Promise<TimelineEntry[]> => {
    const { data, error } = await getSupabase()
        .from('practice_notes')
        .select('*')
        .eq('student_user_id', studentUserId)
        .order('noted_on', { ascending: false })
        .order('created_at', { ascending: false });
    if (error) {
        throw new Error(`Could not load practice notes: ${error.message}`);
    }

    const rows = data ?? [];
    const summaries = await documentSummaries(rows.map((row) => row.document_id));
    return rows.map((note) => ({ note, documentTitle: summaries.get(note.document_id)?.title ?? UNKNOWN_TITLE }));
};
