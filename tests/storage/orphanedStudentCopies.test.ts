import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Proof for #1472 and #1473 that the repair in 20270109120000 leaves no copy
 * or file behind, through GoTrue, the app's own cleanup and the Storage API.
 *
 * Needs the local stack: run it with the settings storageLifecycle.test.ts
 * lists, but not beside that file, which lowers the stack's storage quota.
 */

const URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const SERVICE_KEY = process.env.CLEFFY_LOCAL_SERVICE_ROLE_KEY ?? '';
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';

const state = vi.hoisted(() => ({ client: null as SupabaseClient | null }));
vi.mock('@/lib/supabase', () => ({ getSupabase: () => state.client }));

import {
    deleteDocument,
    resetStorageCleanupSweep,
    sweepPendingStorageCleanup,
} from '@/features/library/documentsService';
import { unassignScore } from '@/features/roster/rosterService';
import type { DocumentRow } from '@/types/database';

const ORIGINAL_PDF = new Uint8Array(700).fill(1);
const PRIVATE_PDF = new Uint8Array(900).fill(2);
const COVER = new Uint8Array(64).fill(3);

const pdfPath = (id: string) => `${id}/original.pdf`;
const client = (key: string) => createClient(URL, key, { auth: { persistSession: false, autoRefreshToken: false } });

describe.skipIf(!REQUIRED && (!URL || !ANON_KEY || !SERVICE_KEY))(
    'Deleting a student and their original on the local stack',
    () => {
        let admin: SupabaseClient;
        let teacher: SupabaseClient;
        let teacherId = '';
        let documentIds: string[] = [];
        let studentIds: string[] = [];

        const createAccount = async (email: string, appMetadata: Record<string, unknown>) => {
            const password = `pw-${randomUUID()}`;
            const { data, error } = await admin.auth.admin.createUser({
                email,
                password,
                email_confirm: true,
                app_metadata: appMetadata,
                user_metadata: { age_gate: { country: 'US', min_age: 13, source: 'self', v: 1 } },
            });
            expect(error).toBeNull();
            const user = client(ANON_KEY);
            expect((await user.auth.signInWithPassword({ email, password })).error).toBeNull();
            return { id: data.user!.id, user };
        };

        const createStudent = async () => {
            const tag = randomUUID().replaceAll('-', '').slice(0, 12);
            const student = await createAccount(`ce2e-${tag}@students.cleffy.app`, { user_type: 'student' });
            studentIds.push(student.id);
            const { error } = await admin.from('managed_students').insert({
                id: randomUUID(),
                teacher_id: teacherId,
                student_user_id: student.id,
                display_name: `Orphan student ${tag}`,
                login_code_hash: null,
                auth_method: 'code',
                username: `ce2e_${tag}`,
                claimed_at: new Date().toISOString(),
            });
            expect(error).toBeNull();
            return student;
        };

        const uploadPdf = async (id: string, bytes: Uint8Array<ArrayBuffer>) => {
            const { error } = await teacher.storage
                .from('scores')
                .upload(pdfPath(id), new Blob([bytes], { type: 'application/pdf' }));
            expect(error).toBeNull();
        };

        const createOriginal = async (): Promise<DocumentRow> => {
            const id = randomUUID();
            documentIds.push(id);
            const inserted = await teacher
                .from('documents')
                .insert({ id, owner_id: teacherId, title: 'Orphaned copy proof', storage_path: pdfPath(id) });
            expect(inserted.error).toBeNull();
            await uploadPdf(id, ORIGINAL_PDF);
            const cover = await teacher.storage
                .from('thumbnails')
                .upload(`${id}/0.jpg`, new Blob([COVER], { type: 'image/jpeg' }), { contentType: 'image/jpeg' });
            expect(cover.error).toBeNull();
            const published = await teacher.from('documents').update({ thumb_rev: 0 }).eq('id', id).select().single();
            expect(published.error).toBeNull();
            return published.data as DocumentRow;
        };

        const assignCopy = async (originalId: string, studentIds: string[], kind = 'student') => {
            const { data, error } = await teacher.rpc('assign_copies', {
                p_document: originalId,
                p_students: studentIds,
                p_kind: kind,
            });
            expect(error).toBeNull();
            expect(data).toHaveLength(1);
            const copyId = (data as string[])[0]!;
            documentIds.push(copyId);
            return copyId;
        };

        const giveCopyPrivatePdf = async (copyId: string) => {
            await uploadPdf(copyId, PRIVATE_PDF);
            expect((await teacher.rpc('repoint_copy_pdf', { p_copy: copyId })).error).toBeNull();
        };

        // Only the archived_at and ban writes of student-provision/index.ts, since CI's
        // storage step has no functions server.
        const setArchived = async (id: string, archived: boolean) => {
            const { data, error } = await admin
                .from('managed_students')
                .update({ archived_at: archived ? new Date().toISOString() : null })
                .eq('student_user_id', id)
                .select('id');
            expect(error).toBeNull();
            expect(data).toHaveLength(1);
            const ban = await admin.auth.admin.updateUserById(id, { ban_duration: archived ? '876000h' : 'none' });
            expect(ban.error).toBeNull();
        };

        const deleteStudent = async (id: string) => {
            expect((await admin.auth.admin.deleteUser(id)).error).toBeNull();
        };

        const deleteOriginal = async (original: DocumentRow) => {
            const { storageCleanup } = await deleteDocument(original);
            expect(await storageCleanup).toBe(true);
        };

        const sweep = async () => {
            resetStorageCleanupSweep();
            await sweepPendingStorageCleanup(teacherId);
        };

        const usage = async () => {
            const { data, error } = await admin.rpc('storage_owner_bytes', { p_owner: teacherId });
            expect(error).toBeNull();
            return Number(data);
        };

        const listFolder = async (bucket: 'scores' | 'thumbnails', id: string) => {
            const { data, error } = await admin.storage.from(bucket).list(id);
            expect(error).toBeNull();
            return data!.map((object) => object.name);
        };

        const documentRow = async (id: string) => {
            const { data, error } = await admin
                .from('documents')
                .select('copy_of, copy_source, storage_path')
                .eq('id', id)
                .maybeSingle();
            expect(error).toBeNull();
            return data;
        };

        const pendingCleanups = async () => {
            const { data, error } = await admin
                .from('document_storage_cleanup')
                .select('document_id, held_by_copies')
                .eq('owner_id', teacherId);
            expect(error).toBeNull();
            return Object.fromEntries(data!.map((row) => [row.document_id, row.held_by_copies]));
        };

        const expectReads = async (user: SupabaseClient, id: string, bytes: Uint8Array) => {
            const { data, error } = await user.storage.from('scores').download(pdfPath(id));
            expect(error).toBeNull();
            expect(new Uint8Array(await data!.arrayBuffer())).toEqual(bytes);
        };

        const expectRefused = async (user: SupabaseClient, id: string) => {
            expect((await user.storage.from('scores').download(pdfPath(id))).data).toBeNull();
        };

        const expectHolders = async (copyId: string, ids: string[]) => {
            const assigned = await admin.from('assignments').select('student_user_id').eq('document_id', copyId);
            expect(assigned.error).toBeNull();
            expect(assigned.data!.map((row) => row.student_user_id)).toEqual(ids);
            const members = await admin
                .from('document_members')
                .select('user_id')
                .eq('document_id', copyId)
                .neq('role', 'owner');
            expect(members.error).toBeNull();
            expect(members.data!.map((row) => row.user_id)).toEqual(ids);
        };

        const createGroupCopy = async () => {
            const a = await createStudent();
            const b = await createStudent();
            const original = await createOriginal();
            const copyId = await assignCopy(original.id, [a.id, b.id], 'group');
            await expectReads(a.user, original.id, ORIGINAL_PDF);
            await expectReads(b.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);
            const attached = { copy_of: original.id, copy_source: original.id, storage_path: pdfPath(original.id) };
            return { a, b, original, copyId, attached, detached: { ...attached, copy_of: null } };
        };

        const expectNothingLeft = async (originalId: string, copyId: string) => {
            const ids = [originalId, copyId];
            const documents = await admin
                .from('documents')
                .select('id')
                .or(`id.in.(${ids.join()}),copy_of.eq.${originalId},copy_source.eq.${originalId}`);
            expect(documents).toMatchObject({ data: [], error: null });
            for (const table of ['assignments', 'document_members']) {
                const rows = await admin.from(table).select('document_id').in('document_id', ids);
                expect(rows).toMatchObject({ data: [], error: null });
            }
            expect(await pendingCleanups()).toEqual({});
            for (const id of ids) {
                expect(await listFolder('scores', id)).toEqual([]);
                expect(await listFolder('thumbnails', id)).toEqual([]);
                expect((await admin.storage.from('scores').download(pdfPath(id))).data).toBeNull();
            }
            expect(await usage()).toBe(0);
        };

        beforeAll(async () => {
            if (!URL || !ANON_KEY || !SERVICE_KEY) {
                throw new Error(
                    'CLEFFY_LOCAL_SUPABASE_URL, CLEFFY_LOCAL_ANON_KEY and CLEFFY_LOCAL_SERVICE_ROLE_KEY are required',
                );
            }
            admin = client(SERVICE_KEY);
            const account = await createAccount(`orphaned-copies-${randomUUID()}@example.invalid`, {});
            teacherId = account.id;
            teacher = account.user;
            state.client = teacher;
        });

        afterEach(async () => {
            for (const id of studentIds) {
                await admin.auth.admin.deleteUser(id);
            }
            await admin.from('managed_students').delete().eq('teacher_id', teacherId);
            await admin.from('documents').delete().in('id', documentIds);
            for (const id of documentIds) {
                await admin.storage.from('scores').remove([pdfPath(id)]);
                await admin.storage.from('thumbnails').remove([`${id}/0.jpg`]);
            }
            await admin.from('document_storage_cleanup').delete().eq('owner_id', teacherId);
            studentIds = [];
            documentIds = [];
        });

        afterAll(async () => {
            if (teacherId) {
                await admin.from('thumbnail_storage_cleanup').delete().eq('owner_id', teacherId);
                await admin.auth.admin.deleteUser(teacherId);
            }
        });

        it('shared PDF: student deleted first, then the original', async () => {
            const student = await createStudent();
            const original = await createOriginal();
            const copyId = await assignCopy(original.id, [student.id]);
            await expectReads(student.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await deleteStudent(student.id);
            expect(await documentRow(copyId)).toBeNull();
            expect(await documentRow(original.id)).not.toBeNull();
            await expectReads(teacher, original.id, ORIGINAL_PDF);

            await deleteOriginal(original);
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('shared PDF: original deleted first, then the student', async () => {
            const student = await createStudent();
            const original = await createOriginal();
            const copyId = await assignCopy(original.id, [student.id]);

            await deleteOriginal(original);
            expect(await documentRow(original.id)).toBeNull();
            expect(await documentRow(copyId)).toEqual({
                copy_of: null,
                copy_source: original.id,
                storage_path: pdfPath(original.id),
            });
            expect(await pendingCleanups()).toEqual({ [original.id]: true });
            await sweep();
            await expectReads(student.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(700);

            await deleteStudent(student.id);
            expect(await documentRow(copyId)).toBeNull();
            expect(await pendingCleanups()).toEqual({ [original.id]: false, [copyId]: false });
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('private PDF: student deleted first, then the original', async () => {
            const student = await createStudent();
            const original = await createOriginal();
            const copyId = await assignCopy(original.id, [student.id]);
            await giveCopyPrivatePdf(copyId);
            await expectReads(student.user, copyId, PRIVATE_PDF);
            expect(await usage()).toBe(1664);

            await deleteStudent(student.id);
            expect(await documentRow(copyId)).toBeNull();
            expect(await pendingCleanups()).toEqual({ [copyId]: false });
            await sweep();
            expect(await listFolder('scores', copyId)).toEqual([]);
            await expectReads(teacher, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await deleteOriginal(original);
            await expectNothingLeft(original.id, copyId);
        });

        it('private PDF: original deleted first, then the student', async () => {
            const student = await createStudent();
            const original = await createOriginal();
            const copyId = await assignCopy(original.id, [student.id]);
            await giveCopyPrivatePdf(copyId);

            await deleteOriginal(original);
            expect(await documentRow(original.id)).toBeNull();
            expect(await listFolder('scores', original.id)).toEqual([]);
            expect(await documentRow(copyId)).toEqual({
                copy_of: null,
                copy_source: original.id,
                storage_path: pdfPath(copyId),
            });
            await sweep();
            await expectReads(student.user, copyId, PRIVATE_PDF);
            expect(await usage()).toBe(900);

            await deleteStudent(student.id);
            expect(await documentRow(copyId)).toBeNull();
            expect(await pendingCleanups()).toEqual({ [copyId]: false });
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('group copy: original deleted first, then each student', async () => {
            const { a, b, original, copyId, detached } = await createGroupCopy();

            await deleteOriginal(original);
            expect(await documentRow(original.id)).toBeNull();
            expect(await documentRow(copyId)).toEqual(detached);
            expect(await pendingCleanups()).toEqual({ [original.id]: true });
            await sweep();
            await expectReads(a.user, original.id, ORIGINAL_PDF);
            await expectReads(b.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(700);

            await deleteStudent(a.id);
            await sweep();
            expect(await documentRow(copyId)).toEqual(detached);
            await expectReads(b.user, original.id, ORIGINAL_PDF);

            await deleteStudent(b.id);
            expect(await documentRow(copyId)).toBeNull();
            expect(await pendingCleanups()).toEqual({ [original.id]: false, [copyId]: false });
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('group copy: original deleted between the students', async () => {
            const { a, b, original, copyId, attached, detached } = await createGroupCopy();

            await deleteStudent(a.id);
            expect(await documentRow(copyId)).toEqual(attached);
            await expectReads(b.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await deleteOriginal(original);
            expect(await documentRow(original.id)).toBeNull();
            expect(await documentRow(copyId)).toEqual(detached);
            expect(await pendingCleanups()).toEqual({ [original.id]: true });
            await sweep();
            await expectReads(b.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(700);

            await deleteStudent(b.id);
            expect(await documentRow(copyId)).toBeNull();
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('group copy: original deleted last', async () => {
            const { a, b, original, copyId, attached } = await createGroupCopy();

            await deleteStudent(a.id);
            expect(await documentRow(copyId)).toEqual(attached);
            await expectReads(b.user, original.id, ORIGINAL_PDF);

            await deleteStudent(b.id);
            expect(await documentRow(copyId)).toBeNull();
            await expectReads(teacher, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await deleteOriginal(original);
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });

        it('group copy controls: unassign and archive with the original present keep the copy', async () => {
            const { a, b, original, copyId, attached } = await createGroupCopy();

            await unassignScore(copyId, a.id);
            await sweep();
            expect(await documentRow(copyId)).toEqual(attached);
            await expectHolders(copyId, [b.id]);
            await expectRefused(a.user, original.id);
            await expectReads(b.user, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await setArchived(b.id, true);
            await sweep();
            expect(await documentRow(copyId)).toEqual(attached);
            await expectHolders(copyId, [b.id]);
            await expectRefused(b.user, original.id);
            await expectReads(teacher, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await setArchived(b.id, false);
            await expectReads(b.user, original.id, ORIGINAL_PDF);

            await unassignScore(copyId, b.id);
            await sweep();
            await expectHolders(copyId, []);
            expect(await documentRow(copyId)).toEqual(attached);
            await expectRefused(b.user, original.id);
            await expectReads(teacher, original.id, ORIGINAL_PDF);
            expect(await usage()).toBe(764);

            await deleteOriginal(original);
            expect(await documentRow(copyId)).toBeNull();
            await sweep();
            await expectNothingLeft(original.id, copyId);
        });
    },
);
