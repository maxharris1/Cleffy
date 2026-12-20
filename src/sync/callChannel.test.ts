import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TypedSupabaseClient } from '@/lib/supabase';
import { CallChannel, callTopic } from '@/sync/callChannel';
import { rejoinDelayMs, rotationJitterMs } from '@/sync/realtimeChannel';
import { CALL_LIMITS, callPresenceSchema, parseCallMessage, type CallPresencePeer } from '@/sync/wire';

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

describe('callPresenceSchema', () => {
    it.each(['teacher', 'student'])('reads %s presence without transport metadata', (role) => {
        const peer = { userId: 'peer', role, inCall: true, muted: false, cameraOff: true };
        expect(callPresenceSchema.parse({ ...peer, presence_ref: 'ref' })).toEqual(peer);
        expect(callPresenceSchema.safeParse({ ...peer, role: 'viewer' }).success).toBe(false);
        expect(callPresenceSchema.safeParse({ ...peer, inCall: 'true' }).success).toBe(false);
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

const open = (epoch: number) => ({ data: { status: 'open', epoch }, error: null });

function setup(self = student) {
    let latest: FakeChannel;
    const supabase = {
        rpc: vi.fn().mockResolvedValue(open(0)),
        channel: vi.fn(() => {
            latest = new FakeChannel();
            return latest;
        }),
        removeChannel: vi.fn(async () => 'ok'),
    };
    const onPeers = vi.fn();
    const onMessage = vi.fn();
    const call = new CallChannel({
        supabase: supabase as unknown as TypedSupabaseClient,
        scoreId: 'score',
        ...participants,
        self,
        onPeers,
        onMessage,
    });
    return { call, supabase, current: () => latest, onPeers, onMessage };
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

    it('does no RPC or channel work with lessonCall off', async () => {
        flags.lessonCall = false;
        const { call, supabase } = setup();
        await call.start();
        expect(supabase.rpc).not.toHaveBeenCalled();
        expect(supabase.channel).not.toHaveBeenCalled();
    });

    it('opens only for the owner as teacher or the named student as student', async () => {
        for (const self of [
            { ...teacher, userId: 'other' },
            { ...teacher, userId: 'student' },
        ]) {
            const { call, supabase } = setup(self);
            await call.start();
            expect(supabase.channel).not.toHaveBeenCalled();
        }
    });

    it('tracks local presence privately and reports only parsed owner and student entries with matching roles', async () => {
        const { call, supabase, current, onPeers } = setup();
        await call.start();
        expect(supabase.rpc).toHaveBeenCalledWith('realtime_topic_access', { p_document: 'score' });
        expect(supabase.channel).toHaveBeenCalledWith('call:score:0:student', {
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
        expect(onPeers).toHaveBeenLastCalledWith([teacher, student]);
        channel.presenceState.mockReturnValue({
            owner: [{ ...teacher, role: 'student' }],
            student: [{ ...teacher, userId: 'student' }, teacher],
        });
        channel.emit('sync');
        expect(onPeers).toHaveBeenLastCalledWith([]);
    });

    it.each(['CLOSED', 'CHANNEL_ERROR', 'TIMED_OUT'])(
        'reads the new generation and rejoins after %s',
        async (status) => {
            const { call, supabase, current, onPeers } = setup(teacher);
            await call.start();
            const first = current();
            first.status('SUBSCRIBED');
            first.presenceState.mockReturnValue({ student: [student] });
            first.emit('sync');
            expect(onPeers).toHaveBeenCalledWith([student]);
            supabase.rpc.mockResolvedValue(open(7));
            first.status(status);
            expect(supabase.removeChannel).toHaveBeenCalledWith(first);
            first.emit('sync');
            first.status('CLOSED');
            expect(onPeers).toHaveBeenLastCalledWith([]);
            call.setPresence({ inCall: true, muted: true, cameraOff: false });
            await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false) - 1);
            expect(supabase.rpc).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(supabase.rpc).toHaveBeenCalledTimes(2);
            expect(supabase.channel).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(rotationJitterMs());
            expect(supabase.channel).toHaveBeenCalledTimes(2);
            expect(supabase.channel).toHaveBeenLastCalledWith(callTopic('score', 7, 'student'), {
                config: expect.objectContaining({ private: true, presence: { key: 'owner' } }),
            });
            current().status('SUBSCRIBED');
            expect(current().track).toHaveBeenCalledWith({ ...teacher, muted: true, cameraOff: false });
        },
    );

    it.each(['system', 'subscribe'])('backs off on a %s rate limit and retries the same topic once', async (source) => {
        const { call, supabase, current } = setup();
        await call.start();
        const first = current();
        if (source === 'system') {
            first.emit('system', { status: 'error', message: 'Too many messages per second' });
            first.status('CLOSED');
        } else {
            first.status('CHANNEL_ERROR', new Error('RateLimitReached'));
        }
        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, true) - 1);
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(supabase.rpc).toHaveBeenCalledTimes(2);
        expect(supabase.channel).toHaveBeenCalledTimes(2);
        expect(current()).not.toBe(first);
    });

    it.each([null, { status: 'archived' }])('retries a failed read but stops on %j', async (data) => {
        const { call, supabase } = setup();
        supabase.rpc.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data, error: null });
        await call.start();
        await vi.runAllTimersAsync();
        expect(supabase.rpc).toHaveBeenCalledTimes(2);
        expect(supabase.channel).not.toHaveBeenCalled();
    });

    it('does not join after stop during an epoch read', async () => {
        const { call, supabase } = setup();
        const starting = call.start();
        call.stop();
        await starting;
        expect(supabase.channel).not.toHaveBeenCalled();
    });

    it.each(['backoff', 'rotation jitter'])('cancels a pending rejoin during %s', async (phase) => {
        const { call, supabase, current } = setup();
        await call.start();
        supabase.rpc.mockResolvedValue(open(1));
        current().status('CLOSED');
        await vi.advanceTimersByTimeAsync(phase === 'backoff' ? 0 : rejoinDelayMs(0, false));
        call.stop();
        await vi.runAllTimersAsync();
        expect(supabase.rpc).toHaveBeenCalledTimes(phase === 'backoff' ? 1 : 2);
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
});
