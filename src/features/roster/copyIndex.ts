import { listRoster } from '@/features/roster/rosterService';
import { readAllRows } from '@/lib/readAllRows';
import { getSupabase } from '@/lib/supabase';
import type { AssignmentRow, CopyKind, DocumentRow, ManagedStudentRow } from '@/types/database';

export interface CopyMember {
    studentUserId: string;
    rosterId: string;
    name: string;
}

export interface ScoreCopy {
    id: string;
    originalId: string | null;
    kind: CopyKind;
    members: CopyMember[];
}

export interface CopyIndex {
    byOriginal: Map<string, ScoreCopy[]>;
    byStudent: Map<string, ScoreCopy[]>;
    byCopy: Map<string, ScoreCopy>;
}

export interface CopyRow {
    id: string;
    copy_of: string | null;
    copy_kind: CopyKind | null;
}

type RosterEntry = Pick<ManagedStudentRow, 'id' | 'student_user_id' | 'display_name'>;

export const ORIGINAL_LABEL = 'Original';
export const ORIGINAL_DETAIL = 'Your clean copy';
export const OWN_COPY = 'Own copy';

export const firstNameOf = (name: string): string => name.trim().split(/\s+/)[0] ?? name;

const listNames = (names: string[]): string =>
    names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

const push = <T>(map: Map<string, T[]>, key: string, value: T): void => {
    const list = map.get(key);
    if (list) {
        list.push(value);
    } else {
        map.set(key, [value]);
    }
};

/** `index` without the copy `copyId`, for a copy the library has just deleted. */
export const withoutCopy = (index: CopyIndex, copyId: string): CopyIndex => {
    if (!index.byCopy.has(copyId)) {
        return index;
    }
    const prune = (map: Map<string, ScoreCopy[]>): Map<string, ScoreCopy[]> => {
        const next = new Map<string, ScoreCopy[]>();
        for (const [key, copies] of map) {
            const kept = copies.filter((copy) => copy.id !== copyId);
            if (kept.length > 0) {
                next.set(key, kept);
            }
        }
        return next;
    };
    const byCopy = new Map(index.byCopy);
    byCopy.delete(copyId);
    return { byOriginal: prune(index.byOriginal), byStudent: prune(index.byStudent), byCopy };
};

export const buildCopyIndex = (
    assignments: Pick<AssignmentRow, 'document_id' | 'student_user_id'>[],
    copyRows: CopyRow[],
    roster: RosterEntry[],
): CopyIndex => {
    const rows = new Map(copyRows.map((row) => [row.id, row]));
    const studentsOf = new Map<string, Set<string>>();
    for (const { document_id, student_user_id } of assignments) {
        const students = studentsOf.get(document_id) ?? new Set<string>();
        students.add(student_user_id);
        studentsOf.set(document_id, students);
    }

    const index: CopyIndex = { byOriginal: new Map(), byStudent: new Map(), byCopy: new Map() };
    for (const [documentId, students] of studentsOf) {
        const row = rows.get(documentId);
        if (!row?.copy_kind) {
            continue;
        }
        const copy: ScoreCopy = {
            id: documentId,
            originalId: row.copy_of,
            kind: row.copy_kind,
            members: roster
                .filter((student) => students.has(student.student_user_id))
                .map((student) => ({
                    studentUserId: student.student_user_id,
                    rosterId: student.id,
                    name: student.display_name,
                })),
        };
        index.byCopy.set(copy.id, copy);
        if (copy.originalId !== null) {
            push(index.byOriginal, copy.originalId, copy);
        }
        for (const { rosterId } of copy.members) {
            push(index.byStudent, rosterId, copy);
        }
    }
    return index;
};

export interface ScoreCopies {
    originalId: string | null;
    /** The copy open now; null on the original. */
    current: ScoreCopy | null;
    /** Student copies first, then group copies. */
    copies: ScoreCopy[];
}

const KIND_ORDER: Record<CopyKind, number> = { student: 0, group: 1 };

export const copiesInMenuOrder = (copies: ScoreCopy[]): ScoreCopy[] =>
    [...copies].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);

/** The original and every copy of the score `docId` belongs to; null when it has none. */
export const copiesOfScore = (index: CopyIndex, docId: string): ScoreCopies | null => {
    const current = index.byCopy.get(docId) ?? null;
    if (current?.originalId === null) {
        return { originalId: null, current, copies: [current] };
    }
    const originalId = current?.originalId ?? docId;
    const copies = index.byOriginal.get(originalId) ?? [];
    if (copies.length === 0) {
        return null;
    }
    return {
        originalId,
        current,
        copies: copiesInMenuOrder(copies),
    };
};

const firstNames = (members: CopyMember[]): string[] => members.map(({ name }) => firstNameOf(name));

export const copyLabel = (copy: ScoreCopy): string => {
    const names = firstNames(copy.members);
    return copy.kind === 'student' ? `${names[0] ?? 'A student'}’s copy` : names.join(' + ');
};

export const copyMenuDetail = (copy: ScoreCopy, forRosterId?: string): string => {
    if (copy.kind === 'student') {
        return OWN_COPY;
    }
    if (forRosterId === undefined) {
        return `Shared by ${listNames(firstNames(copy.members))}`;
    }
    const others = copy.members.filter(({ rosterId }) => rosterId !== forRosterId);
    return others.length === 0 ? OWN_COPY : `Shared with ${listNames(firstNames(others))}`;
};

const withLastInitial = (name: string): string => {
    const words = name.trim().split(/\s+/);
    const last = words.length > 1 ? words[words.length - 1] : undefined;
    return last ? `${words[0]} ${last[0]}.` : (words[0] ?? name);
};

const GROUP_NAME_LEVELS: ((name: string) => string)[] = [firstNameOf, withLastInitial, (name) => name.trim()];

export interface GroupCopyName {
    label: string;
    detail: string;
}

/**
 * Menu names for the group copies among `copies`: first names, unless two
 * groups would share a label, in which case those groups add last initials,
 * then full names, and list their members by full name.
 */
export const groupCopyNames = (copies: ScoreCopy[]): Map<string, GroupCopyName> => {
    const names = new Map<string, GroupCopyName>();
    let pending = copies.filter(({ kind }) => kind === 'group');
    GROUP_NAME_LEVELS.forEach((nameOf, level) => {
        const labels = new Map(pending.map((copy) => [copy, copy.members.map(({ name }) => nameOf(name)).join(' + ')]));
        const counts = new Map<string, number>();
        for (const label of labels.values()) {
            counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        const last = level === GROUP_NAME_LEVELS.length - 1;
        pending = pending.filter((copy) => {
            const label = labels.get(copy)!;
            if (!last && counts.get(label)! > 1) {
                return true;
            }
            const detailNames = copy.members.map(({ name }) => (level === 0 ? firstNameOf(name) : name.trim()));
            names.set(copy.id, { label, detail: `Shared by ${listNames(detailNames)}` });
            return false;
        });
    });
    return names;
};

interface AssignedDocumentRow extends Pick<AssignmentRow, 'document_id' | 'student_user_id'> {
    /** Null when the caller cannot read the document. */
    documents: Pick<DocumentRow, 'copy_of' | 'copy_kind'> | null;
}

/** Every assignment with its document's copy columns, in one read instead of assignments and then documents. */
const readAssignedDocuments = (): Promise<AssignedDocumentRow[]> =>
    readAllRows<AssignedDocumentRow>(
        () =>
            getSupabase()
                .from('assignments')
                .select('document_id, student_user_id, documents(copy_of, copy_kind)')
                .order('created_at', { ascending: false })
                .order('id'),
        'Could not load score copies',
    );

export const fetchCopyIndex = async (rosterRequest = listRoster()): Promise<CopyIndex> => {
    const [assignments, roster] = await Promise.all([readAssignedDocuments(), rosterRequest]);
    const copyRows = assignments.flatMap(({ document_id, documents }): CopyRow[] =>
        documents
            ? [{ id: document_id, copy_of: documents.copy_of ?? null, copy_kind: documents.copy_kind ?? null }]
            : [],
    );
    return buildCopyIndex(assignments, copyRows, roster);
};

/** The student a student copy was made for, read from its assignment; null when none is on the roster. */
export const fetchCopyStudent = async (documentId: string): Promise<CopyMember | null> => {
    const { data: assignment, error } = await getSupabase()
        .from('assignments')
        .select('student_user_id')
        .eq('document_id', documentId)
        .limit(1)
        .maybeSingle();
    if (error) {
        throw new Error(`Could not load this copy’s student: ${error.message}`);
    }
    if (!assignment) {
        return null;
    }
    const { data: student, error: rosterError } = await getSupabase()
        .from('managed_students')
        .select('id, display_name')
        .eq('student_user_id', assignment.student_user_id)
        .maybeSingle();
    if (rosterError) {
        throw new Error(`Could not load this copy’s student: ${rosterError.message}`);
    }
    return student
        ? { studentUserId: assignment.student_user_id, rosterId: student.id, name: student.display_name }
        : null;
};
