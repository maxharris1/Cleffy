import { useEffect, useState } from 'react';

import { firstNameOf } from '@/features/roster/copyIndex';
import { listRoster } from '@/features/roster/rosterService';
import { readAllRows } from '@/lib/readAllRows';
import { getSupabase } from '@/lib/supabase';

/** Mirrors documents_enforce_student_add_cap's limit. */
export const STUDENT_ADD_LIMIT = 20;

/** Filters on the cap trigger's three conditions, so the map's size is the count the server enforces. */
export const fetchAddedOriginals = async (studentUserId: string): Promise<Map<string, string>> => {
    const rows = await readAllRows(
        () =>
            getSupabase()
                .from('documents')
                .select('id, created_at')
                .eq('added_by_student', studentUserId)
                .is('copy_kind', null)
                .is('archived_at', null)
                .order('id'),
        'Could not load the scores this student added',
    );
    return new Map(rows.map((row) => [row.id, row.created_at]));
};

interface AddedByRead {
    startedAt: number;
    names: Promise<Map<string, string> | null>;
}

const addedByReads = new Map<string, AddedByRead>();

const readAddedBy = async (ownerId: string): Promise<Map<string, string>> => {
    const rows = await readAllRows(() =>
        getSupabase()
            .from('documents')
            .select('id, added_by_student')
            .eq('owner_id', ownerId)
            .not('added_by_student', 'is', null)
            .is('copy_kind', null)
            .order('id'),
    );
    if (rows.length === 0) {
        return new Map();
    }
    const firstNames = new Map(
        (await listRoster()).map((student) => [student.student_user_id, firstNameOf(student.display_name)]),
    );
    return new Map(
        rows.flatMap((row) => {
            const name = row.added_by_student ? firstNames.get(row.added_by_student) : undefined;
            return name ? [[row.id, name] as const] : [];
        }),
    );
};

const addedByNames = (ownerId: string, createdAt: string): Promise<Map<string, string> | null> => {
    const cached = addedByReads.get(ownerId);
    const created = Date.parse(createdAt);
    if (cached && !(created > cached.startedAt)) {
        return cached.names;
    }
    const read: AddedByRead = {
        startedAt: Math.max(Date.now(), Number.isNaN(created) ? 0 : created),
        names: readAddedBy(ownerId).catch(() => {
            if (addedByReads.get(ownerId) === read) {
                addedByReads.delete(ownerId);
            }
            return null;
        }),
    };
    addedByReads.set(ownerId, read);
    return read.names;
};

/**
 * The first name of the student who added this original; null for anything
 * else, or while the read fails. A failed read is tried again on reconnect,
 * since the library keeps its cached cards mounted through one.
 */
export const useAddedByFirstName = (ownerId: string | null, docId: string, createdAt: string): string | null => {
    const [found, setFound] = useState<{ docId: string; name: string | null; failed: boolean } | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!ownerId) {
            return;
        }
        let live = true;
        void addedByNames(ownerId, createdAt).then((names) => {
            if (live) {
                setFound({ docId, name: names?.get(docId) ?? null, failed: names === null });
            }
        });
        return () => {
            live = false;
        };
    }, [ownerId, docId, createdAt, attempt]);
    const failed = found?.failed === true;
    useEffect(() => {
        if (!failed) {
            return;
        }
        const retry = () => setAttempt((n) => n + 1);
        window.addEventListener('online', retry);
        return () => window.removeEventListener('online', retry);
    }, [failed]);
    return ownerId && found?.docId === docId ? found.name : null;
};
