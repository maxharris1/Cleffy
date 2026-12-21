import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TypedSupabaseClient } from '@/lib/supabase';
import { CallChannel, lessonTopic } from '@/sync/callChannel';
import { rejoinDelayMs } from '@/sync/realtimeChannel';
import {
    CALL_LIMITS,
    callPresenceSchema,
    parseCallMessage,
    parseViewingMessage,
    type CallPresencePeer,
} from '@/sync/wire';

const participants = { ownerId: 'owner', studentId: 'student' };
const sender = { from: participants.ownerId, callId: 'lesson-1' };
const candidate = {
    candidate: 'candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host',
    sdpMid: '0',
    sdpMLineIndex: 0,
    usernameFragment: null,
};

describe('parseCallMessage', () => {
    describe.each([
        { event: 'call:offer', valid: { sdp: 'v=0\r\n' }, malformed: { sdp: 123 } },
        { event: 'call:answer', valid: { sdp: 'v=0\r\n' }, malformed: { sdp: '' } },
        { event: 'call:ice', valid: { candidate }, malformed: { candidate: [candidate] } },
        { event: 'call:hangup', valid: { reason: 'left' }, malformed: { reason: 'timeout' } },
        { event: 'call:state', valid: { muted: true, cameraOff: false }, malformed: { muted: 1, cameraOff: false } },
    ])('$event', ({ event, valid, malformed }) => {
        const payload = { ...sender, ...valid };
        const parse = (fields: object) => parseCallMessage(event, fields, participants);

        it('accepts either participant', () => {
            for (const from of [participants.ownerId, participants.studentId]) {
                const message = { ...payload, from };
                expect(parse(message)).toEqual({ event, payload: message });
            }
        });

        it('rejects malformed or extra fields', () => {
            expect(parse({ ...sender, ...malformed })).toBeNull();
            expect(parse({ ...payload, extra: true })).toBeNull();
        });

        it('rejects missing, blank and oversized call IDs', () => {
            expect(parse({ from: sender.from, ...valid })).toBeNull();
            for (const callId of ['', '   ', 'x'.repeat(CALL_LIMITS.maxIdLength + 1)]) {
                expect(parse({ ...payload, callId })).toBeNull();
            }
        });

        it('rejects missing, unexpected and oversized senders', () => {
            expect(parse({ callId: sender.callId, ...valid })).toBeNull();
            expect(parse({ ...payload, from: 'other' })).toBeNull();
            const ownerId = 'x'.repeat(CALL_LIMITS.maxIdLength + 1);
            expect(parseCallMessage(event, { ...payload, from: ownerId }, { ...participants, ownerId })).toBeNull();
        });
    });

    it.each(['ended', 'error'])('accepts a hangup with reason %s', (reason) => {
        expect(parseCallMessage('call:hangup', { ...sender, reason }, participants)).not.toBeNull();
    });

    it.each(['call:offer', 'call:answer'])('bounds the SDP in %s', (event) => {
        const sdp = 'x'.repeat(CALL_LIMITS.maxSdpLength);
        expect(parseCallMessage(event, { ...sender, sdp }, participants)).not.toBeNull();
        expect(parseCallMessage(event, { ...sender, sdp: sdp + 'x' }, participants)).toBeNull();
    });

    it('accepts one bounded ICE candidate or the end marker, never both', () => {
        const line = 'x'.repeat(CALL_LIMITS.maxCandidateLength);
        const parse = (fields: object) => parseCallMessage('call:ice', { ...sender, ...fields }, participants);
        expect(parse({ candidate: { ...candidate, candidate: line } })).not.toBeNull();
        expect(parse({ end: true })).toEqual({ event: 'call:ice', payload: { ...sender, end: true } });
        expect(parse({ end: false })).toBeNull();
        expect(parse({ candidate, end: true })).toBeNull();
        for (const invalid of [
            { candidate: line + 'x' },
            { candidate: '' },
            { sdpMLineIndex: -1 },
            { sdpMid: null, sdpMLineIndex: null },
            { sdpMid: line + 'x' },
            { usernameFragment: line + 'x' },
        ]) {
            expect(parse({ candidate: { ...candidate, ...invalid } })).toBeNull();
        }
    });

    it('rejects unknown events and non-object payloads', () => {
        expect(parseCallMessage('call:other', { ...sender, reason: 'left' }, participants)).toBeNull();
        expect(parseCallMessage('call:state', null, participants)).toBeNull();
    });
});

describe('parseViewingMessage', () => {
    const viewing = { from: 'owner', documentId: 'doc-1', lessonPageId: 'page-1', title: 'Gymnopédie No. 1' };

    it('accepts ids and a title only from the roster owner', () => {
        expect(parseViewingMessage('call:viewing', viewing, participants)).toEqual(viewing);
        expect(parseViewingMessage('call:viewing', { from: 'owner', documentId: null }, participants)).toEqual({
            from: 'owner',
            documentId: null,
        });
        expect(parseViewingMessage('call:viewing', { ...viewing, from: 'student' }, participants)).toBeNull();
        expect(parseViewingMessage('call:state', viewing, participants)).toBeNull();
    });

    it('rejects marks, score content or an oversized title', () => {
        expect(parseViewingMessage('call:viewing', { ...viewing, marks: [] }, participants)).toBeNull();
        expect(parseViewingMessage('call:viewing', { ...viewing, title: 'a'.repeat(201) }, participants)).toBeNull();
        expect(parseViewingMessage('call:viewing', { from: 'owner' }, participants)).toBeNull();
    });
});

describe('callPresenceSchema', () => {
    it.each(['teacher', 'student'])('reads %s presence without transport metadata', (role) => {
        const peer = { userId: 'peer', role, inCall: true, muted: false, cameraOff: true };
        expect(callPresenceSchema.parse({ ...peer, presence_ref: 'ref' })).toEqual(peer);
        expect(callPresenceSchema.parse({ ...peer, name: 'Ms. Clara', presence_ref: 'ref' })).toEqual({
            ...peer,
            name: 'Ms. Clara',
        });
        expect(callPresenceSchema.safeParse({ ...peer, role: 'viewer' }).success).toBe(false);
        expect(callPresenceSchema.safeParse({ ...peer, inCall: 'true' }).success).toBe(false);
        expect(callPresenceSchema.safeParse({ ...peer, name: '   ' }).success).toBe(false);
        expect(callPresenceSchema.safeParse({ ...peer, name: 'a'.repeat(CALL_LIMITS.maxNameLength + 1) }).success).toBe(
            false,
        );
        expect(callPresenceSchema.safeParse({ ...peer, name: 42 }).success).toBe(false);
    });
});

const flags = vi.hoisted(() => ({ lessonCall: true }));
vi.mock('@/lib/features', () => ({ features: flags }));

const teacher: CallPresencePeer = { userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: true };
const student: CallPresencePeer = { userId: 'student', role: 'student', inCall: false, muted: true, cameraOff: false };

class FakeChannel {
    private readonly handlers = new Map<string, (message: unknown) => void>();
    status!: (status: string, error?: Error) => void;
    track = vi.fn(async () => 'ok');
    send = vi.fn(async () => 'ok');
    presenceState = vi.fn();

    on(type: string, filter: { event?: string }, handler: (message: unknown) => void) {
        this.handlers.set(filter.event ?? type, handler);
        return this;
    }

    subscribe(callback: (status: string, error?: Error) => void) {
        this.status = callback;
        return this;
    }

    emit(event: string, message?: unknown) {
        this.handlers.get(event)?.(message);
    }
}

const activeRow = {
    id: 'roster-1',
    teacher_id: participants.ownerId,
    student_user_id: participants.studentId,
    archived_at: null as string | null,
};

function setup(self = student, rosterId = activeRow.id) {
    let latest: FakeChannel;
    const maybeSingle = vi.fn().mockResolvedValue({ data: activeRow, error: null });
    const eq = vi.fn(() => ({ maybeSingle }));
    const select = vi.fn(() => ({ eq }));
    const from = vi.fn(() => ({ select }));
    const rpc = vi.fn().mockResolvedValue({ data: false, error: null });
    const supabase = {
        from,
        rpc,
        channel: vi.fn(() => {
            latest = new FakeChannel();
            return latest;
        }),
        removeChannel: vi.fn(async () => 'ok'),
    };
    const onPeers = vi.fn();
    const onMessage = vi.fn();
    const onViewing = vi.fn();
    const call = new CallChannel({
        supabase: supabase as unknown as TypedSupabaseClient,
        rosterId,
        ...participants,
        self,
        onPeers,
        onMessage,
        onViewing,
    });
    return {
        call,
        supabase,
        from,
        select,
        eq,
        maybeSingle,
        rpc,
        current: () => latest,
        onPeers,
        onMessage,
        onViewing,
    };
}

describe('CallChannel', () => {
    beforeEach(() => {
        flags.lessonCall = true;
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('does no row read, RPC, or channel work with lessonCall off', async () => {
        flags.lessonCall = false;
        const { call, supabase } = setup();
        await call.start();
        expect(supabase.from).not.toHaveBeenCalled();
        expect(supabase.rpc).not.toHaveBeenCalled();
        expect(supabase.channel).not.toHaveBeenCalled();
    });

    it('opens only for the owner as teacher or the named student as student with a roster id', async () => {
        for (const [self, rosterId] of [
            [{ ...teacher, userId: 'other' }, activeRow.id],
            [{ ...teacher, userId: 'student' }, activeRow.id],
            [student, ''],
        ] as const) {
            const { call, supabase } = setup(self, rosterId);
            await call.start();
            expect(supabase.channel).not.toHaveBeenCalled();
        }
    });

    it('tracks local presence privately on lesson:{rosterId} and reports only parsed owner and student entries with matching roles', async () => {
        const { call, supabase, current, onPeers } = setup();
        await call.start();
        expect(supabase.from).not.toHaveBeenCalled();
        expect(supabase.rpc).not.toHaveBeenCalled();
        expect(supabase.channel).toHaveBeenCalledWith('lesson:roster-1', {
            config: expect.objectContaining({ private: true, presence: { key: 'student' } }),
        });
        const channel = current();
        channel.status('SUBSCRIBED');
        expect(channel.track).toHaveBeenCalledWith(student);
        channel.presenceState.mockReturnValue({
            owner: [
                { ...teacher, muted: 1 },
                { ...teacher, presence_ref: 'ref' },
            ],
            student: [{ ...student, role: 'teacher', inCall: true }, student],
            other: [{ ...teacher, userId: 'other' }],
        });
        channel.emit('sync');
        expect(onPeers).toHaveBeenLastCalledWith([teacher, student], true);
        channel.presenceState.mockReturnValue({
            owner: [{ ...teacher, role: 'student' }],
            student: [{ ...teacher, userId: 'student' }, teacher],
        });
        channel.emit('sync');
        expect(onPeers).toHaveBeenLastCalledWith([], true);
    });

    it.each(['CLOSED', 'CHANNEL_ERROR', 'TIMED_OUT'])(
        're-reads the roster row and rejoins lesson:{rosterId} after %s',
        async (status) => {
            const { call, supabase, from, eq, rpc, current, onPeers } = setup(teacher);
            await call.start();
            const first = current();
            first.status('SUBSCRIBED');
            first.presenceState.mockReturnValue({ student: [student] });
            first.emit('sync');
            expect(onPeers).toHaveBeenCalledWith([student], true);
            first.status(status);
            expect(supabase.removeChannel).toHaveBeenCalledWith(first);
            first.emit('sync');
            first.status('CLOSED');
            expect(onPeers).toHaveBeenLastCalledWith([], false);
            call.setPresence({ inCall: true, muted: true, cameraOff: false });
            await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false) - 1);
            expect(from).not.toHaveBeenCalled();
            expect(supabase.channel).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(from).toHaveBeenCalledExactlyOnceWith('managed_students');
            expect(eq).toHaveBeenCalledExactlyOnceWith('id', activeRow.id);
            expect(rpc).not.toHaveBeenCalled();
            expect(supabase.channel).toHaveBeenCalledTimes(2);
            expect(supabase.channel).toHaveBeenLastCalledWith(lessonTopic(activeRow.id), {
                config: expect.objectContaining({ private: true, presence: { key: 'owner' } }),
            });
            current().status('SUBSCRIBED');
            expect(current().track).toHaveBeenCalledWith({ ...teacher, muted: true, cameraOff: false });
        },
    );

    it.each(['system', 'subscribe'])('backs off on a %s rate limit and retries the same topic once', async (source) => {
        const { call, supabase, from, rpc, current } = setup();
        await call.start();
        const first = current();
        if (source === 'system') {
            first.emit('system', { status: 'error', message: 'Too many messages per second' });
            first.status('CLOSED');
        } else {
            first.status('CHANNEL_ERROR', new Error('RateLimitReached'));
        }
        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, true) - 1);
        expect(from).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(from).toHaveBeenCalledTimes(1);
        expect(rpc).toHaveBeenCalledExactlyOnceWith('student_access_revoked');
        expect(supabase.channel).toHaveBeenCalledTimes(2);
        expect(supabase.channel).toHaveBeenLastCalledWith(lessonTopic(activeRow.id), {
            config: expect.objectContaining({ private: true, presence: { key: 'student' } }),
        });
        expect(current()).not.toBe(first);
    });

    it.each([
        ['missing', null],
        ['archived', { ...activeRow, archived_at: '2026-12-01T00:00:00Z' }],
        ['wrong teacher', { ...activeRow, teacher_id: 'other' }],
        ['wrong student', { ...activeRow, student_user_id: 'other' }],
    ])('stops rejoining when the row is %s', async (_label, data) => {
        const { call, supabase, maybeSingle, rpc, current } = setup();
        await call.start();
        maybeSingle.mockResolvedValueOnce({ data, error: null });
        current().status('CLOSED');
        await vi.runAllTimersAsync();
        expect(maybeSingle).toHaveBeenCalledTimes(1);
        expect(rpc).not.toHaveBeenCalled();
        expect(supabase.channel).toHaveBeenCalledTimes(1);
    });

    it('stops a student rejoin when sign-in access is revoked', async () => {
        const { call, supabase, maybeSingle, rpc, current } = setup(student);
        await call.start();
        rpc.mockResolvedValueOnce({ data: true, error: null });
        current().status('CLOSED');
        await vi.runAllTimersAsync();
        expect(maybeSingle).toHaveBeenCalledTimes(1);
        expect(rpc).toHaveBeenCalledExactlyOnceWith('student_access_revoked');
        expect(supabase.channel).toHaveBeenCalledTimes(1);
    });

    it('retries after failed row or revocation reads and rejoins once reads recover', async () => {
        const { call, supabase, maybeSingle, rpc, current } = setup(student);
        await call.start();
        maybeSingle
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ data: null, error: { message: 'timeout' } });
        rpc.mockResolvedValueOnce({ data: null, error: { message: 'timeout' } }).mockResolvedValueOnce({
            data: 'unexpected',
            error: null,
        });
        current().status('CLOSED');

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false));
        expect(maybeSingle).toHaveBeenCalledTimes(1);
        expect(supabase.channel).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(1, false));
        expect(maybeSingle).toHaveBeenCalledTimes(2);
        expect(supabase.channel).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(2, false));
        expect(rpc).toHaveBeenCalledTimes(1);
        expect(supabase.channel).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(3, false));
        expect(rpc).toHaveBeenCalledTimes(2);
        expect(supabase.channel).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(4, false));
        expect(rpc).toHaveBeenCalledTimes(3);
        expect(supabase.channel).toHaveBeenCalledTimes(2);
        expect(supabase.channel).toHaveBeenLastCalledWith(lessonTopic(activeRow.id), expect.anything());
    });

    it('does not rejoin after stop during an access check', async () => {
        const { call, supabase, maybeSingle, current } = setup();
        await call.start();
        const check = Promise.withResolvers<{ data: typeof activeRow; error: null }>();
        maybeSingle.mockReturnValueOnce(check.promise);
        current().status('CLOSED');
        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false));
        call.stop();
        check.resolve({ data: activeRow, error: null });
        await vi.runAllTimersAsync();
        expect(supabase.channel).toHaveBeenCalledTimes(1);
    });

    it('cancels a pending rejoin during backoff', async () => {
        const { call, supabase, from, current } = setup();
        await call.start();
        current().status('CLOSED');
        call.stop();
        await vi.runAllTimersAsync();
        expect(from).not.toHaveBeenCalled();
        expect(supabase.channel).toHaveBeenCalledTimes(1);
    });

    it('reannounces the latest presence after a failed track', async () => {
        const { call, current, supabase } = setup();
        await call.start();
        const first = current();
        first.status('SUBSCRIBED');
        first.track.mockResolvedValueOnce('timed out');
        call.setPresence({ inCall: true, muted: false, cameraOff: false });
        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false));
        expect(supabase.removeChannel).toHaveBeenCalledWith(first);
        current().status('SUBSCRIBED');
        expect(current().track).toHaveBeenCalledExactlyOnceWith({ ...student, inCall: true, muted: false });
    });

    it('exchanges only validated signals with the other participant while joined', async () => {
        const { call, current, onMessage } = setup();
        await call.start();
        const channel = current();
        const offer = { event: 'call:offer', payload: { ...sender, sdp: 'v=0' } };
        const answer = { event: 'call:answer', payload: { ...sender, from: 'student', sdp: 'v=0' } } as const;
        channel.status('SUBSCRIBED');
        channel.emit('*', offer);
        channel.emit('*', answer);
        channel.emit('*', { ...offer, payload: { ...offer.payload, from: 'other' } });
        channel.emit('*', { ...offer, payload: { ...sender, sdp: '' } });
        expect(onMessage).toHaveBeenCalledExactlyOnceWith(offer);
        await call.send(answer);
        await call.send({ ...answer, payload: { ...answer.payload, from: 'owner' } });
        call.stop();
        channel.emit('*', offer);
        await call.send(answer);
        expect(onMessage).toHaveBeenCalledTimes(1);
        expect(channel.send).toHaveBeenCalledExactlyOnceWith({ type: 'broadcast', ...answer });
    });

    it('routes call:viewing to onViewing only from the owner and sends only its own', async () => {
        const { call, current, onMessage, onViewing } = setup();
        await call.start();
        const channel = current();
        channel.status('SUBSCRIBED');
        const viewing = { from: 'owner', documentId: 'doc-1', title: 'Clair de lune' };
        channel.emit('*', { event: 'call:viewing', payload: viewing });
        channel.emit('*', { event: 'call:viewing', payload: { ...viewing, from: 'student' } });
        channel.emit('*', { event: 'call:viewing', payload: { ...viewing, marks: ['x'] } });
        expect(onViewing).toHaveBeenCalledExactlyOnceWith(viewing);
        expect(onMessage).not.toHaveBeenCalled();
        expect(await call.sendViewing(viewing)).toBe(false);
        expect(channel.send).not.toHaveBeenCalled();
    });

    it('sends the teacher viewing message once joined', async () => {
        const { call, current } = setup(teacher);
        await call.start();
        const channel = current();
        const viewing = { from: 'owner', documentId: null };
        expect(await call.sendViewing(viewing)).toBe(false);
        channel.status('SUBSCRIBED');
        expect(await call.sendViewing(viewing)).toBe(true);
        expect(await call.sendViewing({ ...viewing, from: 'student' })).toBe(false);
        expect(channel.send).toHaveBeenCalledExactlyOnceWith({
            type: 'broadcast',
            event: 'call:viewing',
            payload: viewing,
        });
    });
});
