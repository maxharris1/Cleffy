import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CallIceResult } from '@/features/call/callIceApi';
import type * as PeerConnectionModule from '@/features/call/peerConnection';
import type { CallPeerEngine as RealCallPeerEngine, CallPeerEngineOptions } from '@/features/call/peerConnection';
import type { CallMessage } from '@/sync/wire';

import { useLessonCall, type UseLessonCallOptions } from './useLessonCall';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const getSupabase = vi.hoisted(() => vi.fn());
const fetchDocument = vi.hoisted(() => vi.fn());
const fetchCallIce = vi.hoisted(() => vi.fn());
const engineSpyState = vi.hoisted(() => ({
    instances: [] as Array<{
        engine: RealCallPeerEngine;
        options: CallPeerEngineOptions;
        leave: ReturnType<typeof vi.fn>;
        handleMessage: ReturnType<typeof vi.fn>;
    }>,
    onLeave: null as (() => void) | null,
}));

vi.mock('@/lib/features', () => ({ features: flags }));
vi.mock('@/lib/supabase', () => ({ getSupabase }));
vi.mock('@/features/library/documentsService', () => ({ fetchDocument }));
vi.mock('@/features/call/callIceApi', () => ({ fetchCallIce }));
vi.mock('./peerConnection', async (importOriginal) => {
    const actual = await importOriginal<typeof PeerConnectionModule>();
    class RecordingCallPeerEngine extends actual.CallPeerEngine {
        readonly leaveSpy = vi.fn();
        readonly handleMessageSpy = vi.fn();

        constructor(options: CallPeerEngineOptions) {
            super(options);
            engineSpyState.instances.push({
                engine: this,
                options,
                leave: this.leaveSpy,
                handleMessage: this.handleMessageSpy,
            });
        }

        override leave(): void {
            this.leaveSpy();
            engineSpyState.onLeave?.();
            super.leave();
        }

        override handleMessage(msg: CallMessage): Promise<void> {
            this.handleMessageSpy(msg);
            return super.handleMessage(msg);
        }
    }
    return { ...actual, CallPeerEngine: RecordingCallPeerEngine };
});

const IDLE = {
    state: { status: 'idle' },
    remoteStream: null,
    relay: false,
    teacherInCall: false,
} as const;

const teacherPresence = { userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false };
const openEpoch = (epoch: number) => ({ data: { status: 'open', epoch }, error: null });

class FakeChannel {
    sync?: () => void;
    broadcast?: (msg: { event: string; payload: unknown }) => void;
    status?: (status: string) => void;
    track = vi.fn(async () => 'ok');
    send = vi.fn(async () => 'ok');
    presenceState = vi.fn((): Record<string, unknown[]> => ({}));

    on(type: string, filter: { event?: string }, callback: (...args: unknown[]) => void) {
        if (type === 'presence' && filter.event === 'sync') {
            this.sync = callback as () => void;
        } else if (type === 'broadcast') {
            this.broadcast = callback as (msg: { event: string; payload: unknown }) => void;
        }
        return this;
    }

    subscribe(callback: (status: string) => void) {
        this.status = callback;
        return this;
    }

    publishPresence(state: Record<string, unknown[]>) {
        this.presenceState.mockReturnValue(state);
        act(() => this.sync?.());
    }

    deliverBroadcast(event: string, payload: unknown) {
        act(() => this.broadcast?.({ event, payload }));
    }
}

function setup(initialProps: UseLessonCallOptions = { scoreId: 'score', studentId: 'student', role: 'teacher' }) {
    const unsubscribe = vi.fn();
    const auth = { onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe } } }) };
    const rpc = vi.fn().mockResolvedValue(openEpoch(0));
    const channels: FakeChannel[] = [];
    const channel = vi.fn(() => {
        const fake = new FakeChannel();
        channels.push(fake);
        return fake;
    });
    const removeChannel = vi.fn(async () => 'ok');
    getSupabase.mockReturnValue({ auth, rpc, channel, removeChannel });

    const view = renderHook((props: UseLessonCallOptions) => useLessonCall(props), { initialProps });
    const identify = async (id: string | null) => {
        const listener = auth.onAuthStateChange.mock.lastCall?.[0];
        if (!listener) return;
        await act(async () => {
            listener(id ? 'INITIAL_SESSION' : 'SIGNED_OUT', id ? { user: { id } } : null);
        });
    };
    return { ...view, auth, rpc, channel, channels, removeChannel, unsubscribe, identify };
}

beforeEach(() => {
    flags.lessonCall = true;
    getSupabase.mockReset();
    fetchDocument.mockReset().mockResolvedValue({ owner_id: 'owner' });
    fetchCallIce.mockReset().mockResolvedValue({ ok: false, reason: 'plan' } satisfies CallIceResult);
    engineSpyState.instances.length = 0;
    engineSpyState.onLeave = null;
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

it('does nothing while features.lessonCall is off', async () => {
    flags.lessonCall = false;
    const { result, rerender, rpc, channel } = setup();
    rerender({ scoreId: 'score-2', studentId: 'student-2', role: 'student' });

    expect(result.current).toEqual(IDLE);
    expect(getSupabase).not.toHaveBeenCalled();
    expect(fetchDocument).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
});

it('tracks the auth session and tears the call down on sign-out', async () => {
    const { result, identify, channel, channels, removeChannel, unmount, unsubscribe } = setup();
    expect(result.current).toEqual(IDLE);
    expect(channel).not.toHaveBeenCalled();

    await identify('owner');
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith('call:score:0:student', expect.anything());
    expect(engineSpyState.instances).toHaveLength(1);

    const first = channels[0]!;
    first.status?.('SUBSCRIBED');
    first.publishPresence({ owner: [teacherPresence] });
    expect(result.current.teacherInCall).toBe(true);

    await identify(null);
    expect(engineSpyState.instances[0]!.leave).toHaveBeenCalledTimes(1);
    expect(removeChannel).toHaveBeenCalledWith(first);
    expect(result.current).toEqual(IDLE);

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('retries the owner lookup after a transient error', async () => {
    vi.useFakeTimers();

    fetchDocument.mockRejectedValueOnce(new Error('Could not load document: Failed to fetch'));
    const recovered = setup();
    await recovered.identify('owner');
    expect(recovered.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    await act(() => vi.runAllTimersAsync());
    expect(recovered.channel).toHaveBeenCalledTimes(1);
    expect(recovered.channel).toHaveBeenCalledWith('call:score:0:student', expect.anything());
    expect(engineSpyState.instances).toHaveLength(1);
    recovered.unmount();

    engineSpyState.instances.length = 0;
    fetchDocument.mockReset().mockRejectedValueOnce(new Error('Not found'));
    const permanent = setup();
    await permanent.identify('owner');
    await act(() => vi.runAllTimersAsync());
    expect(fetchDocument).toHaveBeenCalledTimes(1);
    expect(permanent.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    permanent.unmount();

    engineSpyState.instances.length = 0;
    fetchDocument.mockReset().mockRejectedValueOnce(new Error('Too many requests'));
    const cancelled = setup();
    await cancelled.identify('owner');
    cancelled.unmount();
    await act(() => vi.runAllTimersAsync());
    expect(fetchDocument).toHaveBeenCalledTimes(1);
    expect(cancelled.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
});

it('opens nothing when role and owner do not match', async () => {
    const wrongTeacher = setup({ scoreId: 'score', studentId: 'student', role: 'teacher' });
    await wrongTeacher.identify('other');
    expect(wrongTeacher.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    expect(wrongTeacher.result.current).toEqual(IDLE);
    wrongTeacher.unmount();

    const wrongStudent = setup({ scoreId: 'score', studentId: 'student', role: 'student' });
    await wrongStudent.identify('owner');
    expect(wrongStudent.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    expect(wrongStudent.result.current).toEqual(IDLE);
    wrongStudent.unmount();

    fetchDocument.mockResolvedValueOnce({ owner_id: 'student' });
    const selfOwned = setup({ scoreId: 'score', studentId: 'student', role: 'teacher' });
    await selfOwned.identify('student');
    expect(selfOwned.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    expect(selfOwned.result.current).toEqual(IDLE);
    selfOwned.unmount();

    const emptyStudent = setup({ scoreId: 'score', studentId: '', role: 'teacher' });
    expect(emptyStudent.auth.onAuthStateChange).not.toHaveBeenCalled();
    expect(emptyStudent.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    expect(emptyStudent.result.current).toEqual(IDLE);
    emptyStudent.rerender({ scoreId: 'score', studentId: null, role: 'teacher' });
    expect(emptyStudent.auth.onAuthStateChange).not.toHaveBeenCalled();
    expect(emptyStudent.channel).not.toHaveBeenCalled();
    expect(emptyStudent.result.current).toEqual(IDLE);
    emptyStudent.unmount();
});

it('opens a single CallChannel and reports teacherInCall from presence', async () => {
    const { result, identify, channel, channels } = setup({
        scoreId: 'score',
        studentId: 'student',
        role: 'student',
    });

    await identify('student');
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith('call:score:0:student', {
        config: { private: true, presence: { key: 'student' } },
    });

    const fake = channels[0]!;
    fake.status?.('SUBSCRIBED');
    expect(fake.track).toHaveBeenCalledWith({
        userId: 'student',
        role: 'student',
        inCall: false,
        muted: true,
        cameraOff: true,
    });

    fake.publishPresence({ owner: [teacherPresence] });
    expect(result.current.teacherInCall).toBe(true);

    fake.publishPresence({ owner: [{ ...teacherPresence, inCall: false }] });
    expect(result.current.teacherInCall).toBe(false);

    fake.publishPresence({ student: [{ ...teacherPresence, userId: 'student' }] });
    expect(result.current.teacherInCall).toBe(false);
});

it('binds one CallPeerEngine and forwards channel messages to it', async () => {
    const ice = Promise.withResolvers<CallIceResult>();
    fetchCallIce.mockReturnValueOnce(ice.promise);

    const { result, identify, channels } = setup({
        scoreId: 'score',
        studentId: 'student',
        role: 'teacher',
    });

    await identify('owner');
    expect(engineSpyState.instances).toHaveLength(1);
    const recorded = engineSpyState.instances[0]!;
    expect(recorded.options).toMatchObject({
        role: 'teacher',
        selfId: 'owner',
        scoreId: 'score',
        studentId: 'student',
    });

    const fake = channels[0]!;
    fake.status?.('SUBSCRIBED');

    fake.deliverBroadcast('call:hangup', { from: 'student', callId: 'call-1', reason: 'left' });
    expect(recorded.handleMessage).toHaveBeenCalledTimes(1);
    expect(recorded.handleMessage).toHaveBeenCalledWith({
        event: 'call:hangup',
        payload: { from: 'student', callId: 'call-1', reason: 'left' },
    });

    fake.deliverBroadcast('call:hangup', { from: 'owner', callId: 'call-1', reason: 'ended' });
    fake.deliverBroadcast('call:hangup', { from: 'student', reason: 'left' });
    expect(recorded.handleMessage).toHaveBeenCalledTimes(1);

    let startPromise!: Promise<void>;
    act(() => {
        startPromise = recorded.engine.start();
    });
    expect(result.current.state).toEqual({ status: 'starting' });

    await act(async () => {
        ice.resolve({ ok: false, reason: 'plan' });
        await startPromise;
    });
    expect(result.current.state).toEqual({ status: 'failed', reason: 'plan' });
});

it('leaves the engine before stopping the channel on unmount and score switch', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: string[] = [];
    engineSpyState.onLeave = () => events.push('leave');

    const firstIce = Promise.withResolvers<CallIceResult>();
    const thirdIce = Promise.withResolvers<CallIceResult>();
    fetchCallIce.mockReturnValueOnce(firstIce.promise).mockReturnValueOnce(thirdIce.promise);

    const { result, identify, rerender, unmount, channels, removeChannel } = setup({
        scoreId: 'score-1',
        studentId: 'student',
        role: 'teacher',
    });
    removeChannel.mockImplementation(async () => {
        events.push('removeChannel');
        return 'ok';
    });

    await identify('owner');
    const firstChannel = channels[0]!;
    firstChannel.status?.('SUBSCRIBED');
    firstChannel.publishPresence({ owner: [teacherPresence] });
    act(() => {
        void engineSpyState.instances[0]!.engine.start();
    });
    expect(result.current.state).toEqual({ status: 'starting' });
    expect(result.current.teacherInCall).toBe(true);

    await act(async () => {
        rerender({ scoreId: 'score-2', studentId: 'student', role: 'teacher' });
    });
    expect(events).toEqual(['leave', 'removeChannel']);
    expect(removeChannel).toHaveBeenCalledWith(firstChannel);
    expect(result.current).toEqual(IDLE);
    expect(channels).toHaveLength(2);
    expect(engineSpyState.instances).toHaveLength(2);

    await act(async () => {
        rerender({ scoreId: 'score-1', studentId: 'student', role: 'teacher' });
    });
    expect(result.current).toEqual(IDLE);
    expect(channels).toHaveLength(3);
    expect(engineSpyState.instances).toHaveLength(3);

    const thirdChannel = channels[2]!;
    thirdChannel.status?.('SUBSCRIBED');
    thirdChannel.publishPresence({ owner: [teacherPresence] });
    act(() => {
        void engineSpyState.instances[2]!.engine.start();
    });
    expect(result.current.state).toEqual({ status: 'starting' });

    events.length = 0;
    unmount();
    expect(events).toEqual(['leave', 'removeChannel']);
    expect(removeChannel).toHaveBeenLastCalledWith(thirdChannel);

    await act(async () => {
        firstIce.resolve({ ok: false, reason: 'plan' });
        thirdIce.resolve({ ok: false, reason: 'plan' });
        await Promise.resolve();
    });
    expect(consoleError).not.toHaveBeenCalled();
});
