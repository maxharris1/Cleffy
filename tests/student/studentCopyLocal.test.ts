import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { docDbTopic } from '@/sync/realtimeChannel';

/**
 * A student's assigned copy against the real local stack (#345): GoTrue
 * tokens, PostgREST under RLS, Storage and Realtime. A teacher uploads a score
 * and assigns "A copy each" to students A and B; then
 *   - A's home (fetchMyAssignments) opens A's copy, which reads the original's
 *     real PDF path, and A downloads that PDF through the copy;
 *   - A marks the copy, and A's second tab hears the mark on doc-db:{copy};
 *   - A's history snapshot and the teacher's shared practice note land on the
 *     copy, and A claims a PDF export of it;
 *   - B is refused A's copy everywhere, and B's copy and the original stay clean;
 *   - the teacher's library lists the original and none of the copies;
 *   - the teacher's copy index (fetchCopyIndex) reads both copies through its
 *     embedded documents read, and another teacher's comes back empty.
 *
 * Needs the local stack, so the root `npm run test` skips it unless the three
 * settings are there. CI runs it with CLEFFY_REQUIRE_LOCAL_DB=1:
 *
 *     CLEFFY_LOCAL_SUPABASE_URL=http://127.0.0.1:54421 \
 *     CLEFFY_LOCAL_ANON_KEY=<ANON_KEY from `npx supabase status -o env`> \
 *     CLEFFY_LOCAL_SERVICE_ROLE_KEY=<SERVICE_ROLE_KEY from the same> \
 *     npx vitest run tests/student/studentCopyLocal.test.ts
 *
 * It deletes the accounts and scores it creates.
 */

const URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const SERVICE_KEY = process.env.CLEFFY_LOCAL_SERVICE_ROLE_KEY ?? '';
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';

const state = vi.hoisted(() => ({ client: null as SupabaseClient | null }));
vi.mock('@/lib/supabase', () => ({ getSupabase: () => state.client }));

import { listNotes, createNote, todayIsoDate } from '@/features/notes/notesService';
import { fetchCopyIndex } from '@/features/roster/copyIndex';
import { fetchMyAssignments } from '@/features/student/studentApi';

const PDF_BYTES = new Uint8Array(readFileSync('e2e-fixtures/one-page-score.pdf'));
const ageGate = { country: 'US', min_age: 13, source: 'self', v: 1 };

const client = (key: string) => createClient(URL, key, { auth: { persistSession: false, autoRefreshToken: false } });

const waitFor = async (what: string, test: () => boolean, ms = 15_000): Promise<void> => {
    const until = Date.now() + ms;
    while (!test()) {
        if (Date.now() > until) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
};

const join = async (user: SupabaseClient, topic: string) => {
    const events: Array<{ event: string; payload: unknown }> = [];
    const channel: RealtimeChannel = user.channel(topic, {
        config: { private: true, broadcast: { self: false, ack: false } },
    });
    channel.on('broadcast', { event: '*' }, (msg) => events.push({ event: msg.event, payload: msg.payload }));
    const status = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('TIMED_OUT'), 10_000);
        channel.subscribe((s) => {
            if (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') {
                clearTimeout(timer);
                resolve(s);
            }
        });
    });
    return { channel, status, events };
};

describe.skipIf(!REQUIRED && (!URL || !ANON_KEY || !SERVICE_KEY))(
    "A student's assigned copy on the local stack",
    () => {
        let admin: SupabaseClient;
        const users: string[] = [];
        const docs: string[] = [];
        const channels: Array<{ user: SupabaseClient; channel: RealtimeChannel }> = [];

        let teacher: SupabaseClient;
        let teacherId = '';
        let studentA: SupabaseClient;
        let studentATab2: SupabaseClient;
        let studentAId = '';
        let studentB: SupabaseClient;
        let studentBId = '';
        let originalId = '';
        let copyA = '';
        let copyB = '';
        const markId = randomUUID();

        const signIn = async (email: string, password: string) => {
            const user = client(ANON_KEY);
            const { data, error } = await user.auth.signInWithPassword({ email, password });
            expect(error).toBeNull();
            await user.realtime.setAuth(data.session!.access_token);
            return user;
        };

        const createAccount = async (email: string, password: string, appMetadata: Record<string, unknown>) => {
            const { data, error } = await admin.auth.admin.createUser({
                email,
                password,
                email_confirm: true,
                app_metadata: appMetadata,
                user_metadata: { age_gate: ageGate },
            });
            expect(error).toBeNull();
            users.push(data.user!.id);
            return data.user!.id;
        };

        const createStudent = async (password: string) => {
            const tag = randomUUID().replaceAll('-', '').slice(0, 12);
            const email = `ce2e-${tag}@students.cleffy.app`;
            const id = await createAccount(email, password, { user_type: 'student' });
            const { error } = await admin.from('managed_students').insert({
                id: randomUUID(),
                teacher_id: teacherId,
                student_user_id: id,
                display_name: `Copy student ${tag}`,
                login_code_hash: null,
                auth_method: 'code',
                username: `ce2e_${tag}`,
                claimed_at: new Date().toISOString(),
            });
            expect(error).toBeNull();
            return { id, email };
        };

        const marksOn = async (documentId: string) => {
            const { data, error } = await admin.from('annotations').select('id').eq('document_id', documentId);
            expect(error).toBeNull();
            return (data ?? []).map((row) => row.id as string);
        };

        beforeAll(async () => {
            if (!URL || !ANON_KEY || !SERVICE_KEY) {
                throw new Error(
                    'CLEFFY_LOCAL_SUPABASE_URL, CLEFFY_LOCAL_ANON_KEY and CLEFFY_LOCAL_SERVICE_ROLE_KEY are required',
                );
            }
            admin = client(SERVICE_KEY);
            const password = `pw-${randomUUID()}`;

            const teacherEmail = `student-copy-teacher-${randomUUID()}@example.invalid`;
            teacherId = await createAccount(teacherEmail, password, {});
            const a = await createStudent(password);
            const b = await createStudent(password);
            studentAId = a.id;
            studentBId = b.id;

            teacher = await signIn(teacherEmail, password);
            studentA = await signIn(a.email, password);
            studentATab2 = await signIn(a.email, password);
            studentB = await signIn(b.email, password);

            originalId = randomUUID();
            docs.push(originalId);
            const inserted = await teacher.from('documents').insert({
                id: originalId,
                owner_id: teacherId,
                title: 'Student copy proof',
                storage_path: `${originalId}/original.pdf`,
            });
            expect(inserted.error).toBeNull();
            const uploaded = await teacher.storage
                .from('scores')
                .upload(`${originalId}/original.pdf`, new Blob([PDF_BYTES], { type: 'application/pdf' }));
            expect(uploaded.error).toBeNull();

            const assigned = await teacher.rpc('assign_copies', {
                p_document: originalId,
                p_students: [studentAId, studentBId],
            });
            expect(assigned.error).toBeNull();
            const copies = (assigned.data ?? []) as string[];
            expect(copies).toHaveLength(2);
            docs.push(...copies);

            const given = await admin
                .from('assignments')
                .select('document_id, student_user_id')
                .in('document_id', copies);
            expect(given.error).toBeNull();
            const copyOf = (student: string) =>
                given.data!.find((row) => row.student_user_id === student)?.document_id as string;
            copyA = copyOf(studentAId);
            copyB = copyOf(studentBId);
        });

        afterAll(async () => {
            if (!admin) {
                return;
            }
            for (const { user, channel } of channels) {
                await user.removeChannel(channel).catch(() => undefined);
            }
            await admin.from('practice_notes').delete().in('document_id', docs);
            await admin.from('annotation_snapshots').delete().in('document_id', docs);
            await admin.from('annotations').delete().in('document_id', docs);
            await admin.from('assignments').delete().in('document_id', docs);
            await admin.from('document_members').delete().in('document_id', docs);
            await admin.from('documents').delete().in('id', docs.slice().reverse());
            if (originalId) {
                await admin.storage.from('scores').remove([`${originalId}/original.pdf`]);
            }
            await admin.from('managed_students').delete().eq('teacher_id', teacherId);
            for (const id of users) {
                await admin.auth.admin.deleteUser(id);
            }
        });

        it("each student's home opens their own copy, which reads the original's real PDF path", async () => {
            state.client = studentA;
            const homeA = await fetchMyAssignments();
            expect(homeA).toHaveLength(1);
            expect(homeA[0]!.document.id).toBe(copyA);
            expect(homeA[0]!.assignment.document_id).toBe(copyA);
            expect(homeA[0]!.document.storage_path).toBe(`${originalId}/original.pdf`);

            state.client = studentB;
            const homeB = await fetchMyAssignments();
            expect(homeB).toHaveLength(1);
            expect(homeB[0]!.document.id).toBe(copyB);
            expect(new Set([copyA, copyB, originalId]).size).toBe(3);

            const { data: roleA } = await studentA.rpc('document_role', { doc: copyA });
            expect(roleA).toBe('editor');
            const { data: roleBonA } = await studentB.rpc('document_role', { doc: copyA });
            expect(roleBonA).toBeNull();
        });

        it("the student downloads the score's PDF through their copy, for offline and export", async () => {
            const downloaded = await studentA.storage.from('scores').download(`${originalId}/original.pdf`);
            expect(downloaded.error).toBeNull();
            expect(new Uint8Array(await downloaded.data!.arrayBuffer())).toEqual(PDF_BYTES);
        });

        it("a mark on the copy reaches the student's second tab over Realtime, and nobody else's score", async () => {
            const tab2 = await join(studentATab2, docDbTopic(copyA));
            channels.push({ user: studentATab2, channel: tab2.channel });
            expect(tab2.status).toBe('SUBSCRIBED');

            const outsider = await join(studentB, docDbTopic(copyA));
            channels.push({ user: studentB, channel: outsider.channel });
            expect(outsider.status).toBe('CHANNEL_ERROR');

            const { error } = await studentA.from('annotations').insert({
                id: markId,
                document_id: copyA,
                page: 0,
                kind: 'stroke',
                color: '#1f2937',
                payload: { pts: [0.1, 0.1, 0.5, 0.2, 0.2, 0.5], w: 0.005 },
                created_by: studentAId,
            });
            expect(error).toBeNull();

            await waitFor('the second tab to hear the committed mark', () =>
                tab2.events.some((e) => e.event === 'INSERT' && JSON.stringify(e.payload).includes(markId)),
            );

            const seenByTab2 = await studentATab2.from('annotations').select('id').eq('document_id', copyA);
            expect(seenByTab2.error).toBeNull();
            expect(seenByTab2.data!.map((row) => row.id)).toEqual([markId]);

            const refused = await studentB.from('annotations').insert({
                id: randomUUID(),
                document_id: copyA,
                page: 0,
                kind: 'stroke',
                color: '#1f2937',
                payload: { pts: [0.3, 0.3, 0.5], w: 0.005 },
                created_by: studentBId,
            });
            expect(refused.error).not.toBeNull();

            expect(await marksOn(copyA)).toEqual([markId]);
            expect(await marksOn(copyB)).toEqual([]);
            expect(await marksOn(originalId)).toEqual([]);
        }, 40_000);

        it("the copy keeps the student's history snapshot", async () => {
            const snapshot = await studentA
                .from('annotation_snapshots')
                .upsert(
                    {
                        id: randomUUID(),
                        document_id: copyA,
                        captured_on: todayIsoDate(),
                        label: null,
                        payload: [],
                        created_by: studentAId,
                    },
                    { onConflict: 'document_id,captured_on', ignoreDuplicates: true },
                )
                .select('id');
            expect(snapshot.error).toBeNull();
            expect(snapshot.data).toHaveLength(1);

            const listed = await studentA.from('annotation_snapshots').select('id').eq('document_id', copyA);
            expect(listed.data!.map((row) => row.id)).toEqual([snapshot.data![0]!.id]);

            const outsider = await studentB.from('annotation_snapshots').select('id').eq('document_id', copyA);
            expect(outsider.data).toEqual([]);
        });

        it("the teacher's shared practice note on the copy reaches its student only", async () => {
            state.client = teacher;
            const note = await createNote(copyA, 'Slow the left hand in bar 12', todayIsoDate(), true, studentAId);

            state.client = studentA;
            expect((await listNotes(copyA)).map((row) => row.id)).toEqual([note.id]);

            state.client = studentB;
            expect(await listNotes(copyA)).toEqual([]);
        });

        it('the student claims a PDF export of the copy', async () => {
            const claimed = await studentA.rpc('claim_pdf_export', { p_document: copyA });
            expect(claimed.error).toBeNull();
            expect((claimed.data as { ok: boolean }).ok).toBe(true);
        });

        it("the teacher's library lists the original and none of its copies", async () => {
            const { data, error } = await teacher.rpc('library_documents', {});
            expect(error).toBeNull();
            const ids = ((data as { documents: Array<{ id: string }> }).documents ?? []).map((row) => row.id);
            expect(ids).toEqual([originalId]);
        });

        it("the teacher's copy index reads each copy through the embedded document, and another teacher's is empty", async () => {
            const raw = await teacher
                .from('assignments')
                .select('document_id, documents(copy_of, copy_kind)')
                .in('document_id', [copyA, copyB]);
            expect(raw.error).toBeNull();
            const documents = { copy_of: originalId, copy_kind: 'student' };
            expect(new Map(raw.data!.map((row) => [row.document_id, row.documents]))).toEqual(
                new Map([
                    [copyA, documents],
                    [copyB, documents],
                ]),
            );

            state.client = teacher;
            const index = await fetchCopyIndex();
            expect(new Set(index.byCopy.keys())).toEqual(new Set([copyA, copyB]));
            expect(index.byCopy.get(copyA)).toMatchObject({
                originalId,
                kind: 'student',
                members: [{ studentUserId: studentAId }],
            });
            expect(new Set(index.byOriginal.get(originalId)!.map(({ id }) => id))).toEqual(new Set([copyA, copyB]));

            const password = `pw-${randomUUID()}`;
            const otherEmail = `student-copy-other-teacher-${randomUUID()}@example.invalid`;
            await createAccount(otherEmail, password, {});
            state.client = await signIn(otherEmail, password);
            const others = await fetchCopyIndex();
            expect(others.byCopy.size).toBe(0);
            expect(others.byOriginal.size).toBe(0);
        });
    },
);
