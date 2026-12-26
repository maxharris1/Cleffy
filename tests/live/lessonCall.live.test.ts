import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { TypedSupabaseClient } from '@/lib/supabase';
import { CallChannel, lessonTopic } from '@/sync/callChannel';
import type { CallMessage, CallPresencePeer } from '@/sync/wire';

import { LIVE_LOCAL, LIVE_SERVICE, LIVE_URL, signIn, type LiveUser } from './districtFixture';

vi.mock('@/lib/features', () => ({ features: { lessonCall: true } }));

describe.skipIf(!LIVE_LOCAL)('lesson calls on local Supabase Realtime', () => {
    const rosterId = crypto.randomUUID();
    const otherRosterId = crypto.randomUUID();
    const users: LiveUser[] = [];
    let admin: SupabaseClient;
    let teacher: LiveUser;
    let student: LiveUser;
    let other: LiveUser;

    const participant = (role: CallPresencePeer['role']) => {
        const user = role === 'teacher' ? teacher : student;
        const messages: CallMessage[] = [];
        let peers: CallPresencePeer[] = [];
        const channel = new CallChannel({
            supabase: user.client as TypedSupabaseClient,
            rosterId,
            ownerId: teacher.id,
            studentId: student.id,
            self: { userId: user.id, role, inCall: true, muted: false, cameraOff: false },
            onPeers: (current) => {
                peers = current;
            },
            onMessage: (message) => messages.push(message),
        });
        return { channel, messages, peers: () => peers };
    };

    let caller: ReturnType<typeof participant>;
    let recipient: ReturnType<typeof participant>;

    beforeAll(async () => {
        // The native Supabase gateway can stall WebSocket upgrades on Node's pooled HTTP connections.
        vi.stubGlobal('WebSocket', createRequire(import.meta.url)('ws'));
        admin = createClient(LIVE_URL, LIVE_SERVICE, { auth: { persistSession: false, autoRefreshToken: false } });
        const account = async (name: string) => {
            const user = await signIn(admin, `${name}-${rosterId}@lesson-call.test`);
            users.push(user);
            return user;
        };
        teacher = await account('teacher');
        student = await account('student');
        other = await account('other');

        const now = new Date().toISOString();
        const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
        await admin
            .from('access_grants')
            .insert({
                user_id: teacher.id,
                email: teacher.email,
                tier: 'teacher',
                duration_days: 1,
                granted_by: 'live test',
                token_hash: createHash('sha256').update(rosterId).digest('hex'),
                token_expires_at: tomorrow,
                accepted_at: now,
                starts_at: now,
                ends_at: tomorrow,
            })
            .throwOnError();
        const rosterRow = (id: string, user: LiveUser, displayName: string) => ({
            id,
            teacher_id: teacher.id,
            student_user_id: user.id,
            display_name: displayName,
            auth_method: 'email',
            student_email: user.email,
            claimed_at: now,
        });
        await admin
            .from('managed_students')
            .insert([rosterRow(rosterId, student, 'Student'), rosterRow(otherRosterId, other, 'Other student')])
            .throwOnError();

        caller = participant('teacher');
        recipient = participant('student');
        await Promise.all([caller.channel.start(), recipient.channel.start()]);
        await vi.waitFor(
            () => {
                expect(caller.peers()).toContainEqual(expect.objectContaining({ userId: student.id }));
                expect(recipient.peers()).toContainEqual(expect.objectContaining({ userId: teacher.id }));
            },
            { timeout: 4_000 },
        );
    }, 60_000);

    afterAll(async () => {
        vi.unstubAllGlobals();
        caller?.channel.stop();
        recipient?.channel.stop();
        const errors = [];
        for (const user of users) {
            await user.client.removeAllChannels();
            const { error } = await admin.auth.admin.deleteUser(user.id);
            if (error) errors.push(error);
        }
        expect(errors).toEqual([]);
    }, 60_000);

    it('the teacher and the roster student exchange call messages on lesson:{rosterId}', async () => {
        const callId = crypto.randomUUID();
        const offer: CallMessage = { event: 'call:offer', payload: { from: teacher.id, callId, sdp: 'offer' } };
        const answer: CallMessage = { event: 'call:answer', payload: { from: student.id, callId, sdp: 'answer' } };
        const hangup: CallMessage = { event: 'call:hangup', payload: { from: student.id, callId, reason: 'left' } };

        expect(await caller.channel.send(offer)).toBe(true);
        await expect.poll(() => recipient.messages, { timeout: 4_000 }).toContainEqual(offer);
        expect(await recipient.channel.send(answer)).toBe(true);
        await expect.poll(() => caller.messages, { timeout: 4_000 }).toContainEqual(answer);
        expect(await recipient.channel.send(hangup)).toBe(true);
        await expect.poll(() => caller.messages, { timeout: 4_000 }).toContainEqual(hangup);
    }, 40_000);

    it('refuses the other roster student the lesson topic', async () => {
        const heard: unknown[] = [];
        const join = (id: string) =>
            new Promise<{ status: string; error?: string }>((resolve) => {
                other.client
                    .channel(lessonTopic(id), { config: { private: true } })
                    .on('broadcast', { event: '*' }, (message) => heard.push(message))
                    .subscribe((status, error) => resolve({ status, error: error?.message }));
            });

        expect(await join(otherRosterId)).toMatchObject({ status: 'SUBSCRIBED' });
        expect(await join(rosterId)).toMatchObject({
            status: 'CHANNEL_ERROR',
            error: expect.stringMatching(/unauthorized|do not have permissions/i),
        });
        const offer: CallMessage = {
            event: 'call:offer',
            payload: { from: teacher.id, callId: crypto.randomUUID(), sdp: 'offer' },
        };
        expect(await caller.channel.send(offer)).toBe(true);
        await expect.poll(() => recipient.messages, { timeout: 4_000 }).toContainEqual(offer);
        expect(heard).toEqual([]);
    }, 40_000);
});
