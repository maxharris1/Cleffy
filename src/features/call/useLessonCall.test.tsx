import { act, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CallIceResult } from '@/features/call/callIceApi';
import { CallWindow } from '@/features/call/CallWindow';
import type * as PeerConnectionModule from '@/features/call/peerConnection';
import type {
    CallPeerEngineOptions,
    PeerConnectionIceEventLike,
    PeerConnectionLike,
    PeerConnectionTrackEventLike,
    CallPeerEngine as RealCallPeerEngine,
} from '@/features/call/peerConnection';
import type { CallMessage } from '@/sync/wire';

import { useLessonCall, type LessonCallSeat, type UseLessonCallOptions } from './useLessonCall';

const flags = vi.hoisted(() => ({ lessonCall: true }));
const getSupabase = vi.hoisted(() => vi.fn());
const findRosterStudent = vi.hoisted(() => vi.fn());
const fetchMyRosterProfile = vi.hoisted(() => vi.fn());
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
vi.mock('@/features/roster/rosterService', () => ({ findRosterStudent }));
vi.mock('@/features/student/studentApi', () => ({ fetchMyRosterProfile }));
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
    remoteMuted: null,
    remoteCameraOff: null,
    start: expect.any(Function),
    join: expect.any(Function),
    leave: expect.any(Function),
    end: expect.any(Function),
    setLocalStream: expect.any(Function),
    setMediaState: expect.any(Function),
} as const;

const TEACHER: LessonCallSeat = { role: 'teacher', rosterId: 'roster-1' };
const STUDENT: LessonCallSeat = { role: 'student' };
const ROW = { id: 'roster-1', teacher_id: 'owner', student_user_id: 'student', archived_at: null };

const localStream = () => {
    const audio = { kind: 'audio', stop: vi.fn() };
    const video = { kind: 'video', stop: vi.fn() };
    return {
        getTracks: () => [audio, video],
        getAudioTracks: () => [audio],
        getVideoTracks: () => [video],
    } as unknown as MediaStream;
};

const expectStopped = (stream: MediaStream) => {
    for (const track of stream.getTracks()) expect(track.stop).toHaveBeenCalledTimes(1);
};

const teacherPresence = { userId: 'owner', role: 'teacher', inCall: true, muted: false, cameraOff: false };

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

function setup(initialProps: UseLessonCallOptions = { seat: TEACHER }) {
    const unsubscribe = vi.fn();
    const auth = { onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe } } }) };
    const channels: FakeChannel[] = [];
    const channel = vi.fn(() => {
        const fake = new FakeChannel();
        channels.push(fake);
        return fake;
    });
    const removeChannel = vi.fn(async () => 'ok');
    getSupabase.mockReturnValue({ auth, channel, removeChannel });

    const view = renderHook((props: UseLessonCallOptions) => useLessonCall(props), { initialProps });
    const identify = async (id: string | null) => {
        const listener = auth.onAuthStateChange.mock.lastCall?.[0];
        if (!listener) return;
        await act(async () => {
            listener(id ? 'INITIAL_SESSION' : 'SIGNED_OUT', id ? { user: { id } } : null);
        });
    };
    return { ...view, auth, channel, channels, removeChannel, unsubscribe, identify };
}

beforeEach(() => {
    flags.lessonCall = true;
    getSupabase.mockReset();
    findRosterStudent.mockReset().mockResolvedValue(ROW);
    fetchMyRosterProfile.mockReset().mockResolvedValue(ROW);
    fetchCallIce.mockReset().mockResolvedValue({ ok: false, reason: 'plan' } satisfies CallIceResult);
    engineSpyState.instances.length = 0;
    engineSpyState.onLeave = null;
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('does nothing while features.lessonCall is off', async () => {
    flags.lessonCall = false;
    const { result, rerender, channel } = setup();
    rerender({ seat: STUDENT });

    expect(result.current).toEqual(IDLE);
    expect(getSupabase).not.toHaveBeenCalled();
    expect(findRosterStudent).not.toHaveBeenCalled();
    expect(fetchMyRosterProfile).not.toHaveBeenCalled();
    expect(channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
});

it('tracks the auth session and tears the call down on sign-out', async () => {
    const { result, identify, channel, channels, removeChannel, unmount, unsubscribe } = setup();
    expect(result.current).toEqual(IDLE);
    expect(channel).not.toHaveBeenCalled();

    await identify('owner');
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything());
    expect(engineSpyState.instances).toHaveLength(1);

    const first = channels[0]!;
    first.status?.('SUBSCRIBED');
    first.publishPresence({ owner: [teacherPresence] });
    expect(result.current.teacherInCall).toBe(true);

    const stream = localStream();
    await result.current.setLocalStream(stream);
    await identify(null);
    expectStopped(stream);
    expect(engineSpyState.instances[0]!.leave).toHaveBeenCalledTimes(1);
    expect(removeChannel).toHaveBeenCalledWith(first);
    expect(result.current).toEqual(IDLE);

    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it('leave() and unmount release tracks even before an engine exists', async () => {
    const { result, unmount } = setup();
    const first = localStream();
    await result.current.setLocalStream(first);
    result.current.leave();
    expectStopped(first);

    const second = localStream();
    await result.current.setLocalStream(second);
    unmount();
    expectStopped(first);
    expectStopped(second);
});

it('hands an early stream to the engine when the session becomes available', async () => {
    const { result, identify, unmount } = setup();
    const stream = localStream();
    await result.current.setLocalStream(stream);
    await identify('owner');
    for (const track of stream.getTracks()) expect(track.stop).not.toHaveBeenCalled();
    engineSpyState.instances[0]!.engine.leave();
    expectStopped(stream);
    unmount();
    expectStopped(stream);
});

it('releases replaced and cleared streams before connection', async () => {
    const { result } = setup();
    const first = localStream();
    const second = localStream();
    await result.current.setLocalStream(first);
    await result.current.setLocalStream(second);
    expectStopped(first);
    await result.current.setLocalStream(null);
    expectStopped(second);
});

it('teacher end() releases buffered tracks while student end() keeps them', async () => {
    const teacher = setup();
    const student = setup({ seat: STUDENT });
    const teacherStream = localStream();
    const studentStream = localStream();
    await teacher.result.current.setLocalStream(teacherStream);
    await student.result.current.setLocalStream(studentStream);
    teacher.result.current.end();
    student.result.current.end();
    expectStopped(teacherStream);
    for (const track of studentStream.getTracks()) expect(track.stop).not.toHaveBeenCalled();
    student.unmount();
    expectStopped(studentStream);
});

it('retries the roster lookup after a transient error', async () => {
    vi.useFakeTimers();

    findRosterStudent.mockRejectedValueOnce(new Error('Could not load this student: Failed to fetch'));
    const recovered = setup();
    await recovered.identify('owner');
    expect(recovered.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    await act(() => vi.runAllTimersAsync());
    expect(recovered.channel).toHaveBeenCalledTimes(1);
    expect(recovered.channel).toHaveBeenCalledWith('lesson:roster-1', expect.anything());
    expect(engineSpyState.instances).toHaveLength(1);
    recovered.unmount();

    engineSpyState.instances.length = 0;
    findRosterStudent.mockReset().mockRejectedValueOnce(new Error('Not found'));
    const permanent = setup();
    await permanent.identify('owner');
    await act(() => vi.runAllTimersAsync());
    expect(findRosterStudent).toHaveBeenCalledTimes(1);
    expect(permanent.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
    permanent.unmount();

    engineSpyState.instances.length = 0;
    findRosterStudent.mockReset().mockRejectedValueOnce(new Error('Too many requests'));
    const cancelled = setup();
    await cancelled.identify('owner');
    cancelled.unmount();
    await act(() => vi.runAllTimersAsync());
    expect(findRosterStudent).toHaveBeenCalledTimes(1);
    expect(cancelled.channel).not.toHaveBeenCalled();
    expect(engineSpyState.instances).toHaveLength(0);
});

it("opens only for the row's teacher or student", async () => {
    const open = async (seat: LessonCallSeat | null, userId: string, row: object | null = ROW) => {
        engineSpyState.instances.length = 0;
        findRosterStudent.mockReset().mockResolvedValue(row);
        fetchMyRosterProfile.mockReset().mockResolvedValue(row);
        const view = setup({ seat });
        await view.identify(userId);
        const topics = view.channel.mock.calls.map(([topic]: unknown[]) => topic);
        expect(engineSpyState.instances).toHaveLength(topics.length);
        expect(view.result.current).toEqual(IDLE);
        view.unmount();
        return topics;
    };
    const archived = { ...ROW, archived_at: '2026-12-01T00:00:00Z' };

    expect(await open(TEACHER, 'owner')).toEqual(['lesson:roster-1']);
    expect(findRosterStudent).toHaveBeenCalledExactlyOnceWith('roster-1');
    expect(fetchMyRosterProfile).not.toHaveBeenCalled();

    expect(await open(STUDENT, 'student')).toEqual(['lesson:roster-1']);
    expect(engineSpyState.instances[0]?.options.rosterId).toBe(ROW.id);
    expect(fetchMyRosterProfile).toHaveBeenCalledExactlyOnceWith();
    expect(findRosterStudent).not.toHaveBeenCalled();

    for (const [seat, userId] of [
        [TEACHER, 'owner'],
        [STUDENT, 'student'],
    ] as const) {
        expect(await open(seat, userId, null)).toEqual([]);
        expect(await open(seat, userId, archived)).toEqual([]);
        expect(await open(seat, 'other')).toEqual([]);
    }
    expect(await open(TEACHER, 'student')).toEqual([]);
    expect(await open(STUDENT, 'owner')).toEqual([]);
    expect(await open(TEACHER, 'student', { ...ROW, teacher_id: 'student' })).toEqual([]);

    for (const seat of [null, { role: 'teacher', rosterId: '' } as const]) {
        const view = setup({ seat });
        expect(view.auth.onAuthStateChange).not.toHaveBeenCalled();
        expect(view.channel).not.toHaveBeenCalled();
        expect(view.result.current).toEqual(IDLE);
        view.unmount();
    }
});

it('opens a single CallChannel and reports teacherInCall from presence', async () => {
    const { result, identify, channel, channels } = setup({
        seat: STUDENT,
    });

    await identify('student');
    expect(channel).toHaveBeenCalledTimes(1);
    expect(channel).toHaveBeenCalledWith('lesson:roster-1', {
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
        seat: TEACHER,
    });

    await identify('owner');
    expect(engineSpyState.instances).toHaveLength(1);
    const recorded = engineSpyState.instances[0]!;
    expect(recorded.options).toMatchObject({
        role: 'teacher',
        selfId: 'owner',
        rosterId: ROW.id,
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

it('leaves the engine before stopping the channel on unmount and seat switch', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events: string[] = [];
    engineSpyState.onLeave = () => events.push('leave');
    findRosterStudent.mockImplementation(async (id: string) => ({ ...ROW, id }));

    const firstIce = Promise.withResolvers<CallIceResult>();
    const thirdIce = Promise.withResolvers<CallIceResult>();
    fetchCallIce.mockReturnValueOnce(firstIce.promise).mockReturnValueOnce(thirdIce.promise);

    const { result, identify, rerender, unmount, channels, removeChannel } = setup({
        seat: TEACHER,
    });
    removeChannel.mockImplementation(async () => {
        events.push('removeChannel');
        return 'ok';
    });

    await identify('owner');
    const firstChannel = channels[0]!;
    firstChannel.status?.('SUBSCRIBED');
    firstChannel.publishPresence({ owner: [teacherPresence] });
    const firstStream = localStream();
    await result.current.setLocalStream(firstStream);
    act(() => {
        void engineSpyState.instances[0]!.engine.start();
    });
    expect(result.current.state).toEqual({ status: 'starting' });
    expect(result.current.teacherInCall).toBe(true);

    await act(async () => {
        rerender({ seat: { role: 'teacher', rosterId: 'roster-2' } });
    });
    expect(events).toEqual(['leave', 'removeChannel']);
    expect(removeChannel).toHaveBeenCalledWith(firstChannel);
    expectStopped(firstStream);
    expect(result.current).toEqual(IDLE);
    expect(channels).toHaveLength(2);
    expect(engineSpyState.instances).toHaveLength(2);

    await act(async () => {
        rerender({ seat: TEACHER });
    });
    expect(result.current).toEqual(IDLE);
    expect(channels).toHaveLength(3);
    expect(engineSpyState.instances).toHaveLength(3);

    const thirdChannel = channels[2]!;
    thirdChannel.status?.('SUBSCRIBED');
    thirdChannel.publishPresence({ owner: [teacherPresence] });
    const thirdStream = localStream();
    await result.current.setLocalStream(thirdStream);
    act(() => {
        void engineSpyState.instances[2]!.engine.start();
    });
    expect(result.current.state).toEqual({ status: 'starting' });

    events.length = 0;
    unmount();
    expect(events).toEqual(['leave', 'removeChannel']);
    expect(removeChannel).toHaveBeenLastCalledWith(thirdChannel);
    expectStopped(firstStream);
    expectStopped(thirdStream);

    await act(async () => {
        firstIce.resolve({ ok: false, reason: 'plan' });
        thirdIce.resolve({ ok: false, reason: 'plan' });
        await Promise.resolve();
    });
    expect(consoleError).not.toHaveBeenCalled();
});

type Broadcast = { event: string; payload: { from?: string } & Record<string, unknown> };

const createTopicBus = () => {
    const channels: LinkedChannel[] = [];
    const presence = new Map<string, Record<string, unknown[]>>();
    const sent: Broadcast[] = [];
    const held: (() => void)[] = [];
    let holdWhen: ((message: Broadcast) => boolean) | null = null;
    let inFlight = 0;

    const later = (task: () => void) => {
        inFlight += 1;
        setTimeout(() => {
            inFlight -= 1;
            task();
        }, 0);
    };
    const live = (channel: LinkedChannel) => channels.includes(channel);
    const syncTopic = (topic: string) => {
        for (const channel of channels.filter((other) => other.topic === topic)) {
            later(() => {
                if (live(channel)) channel.sync?.();
            });
        }
    };

    class LinkedChannel {
        sync?: () => void;
        broadcast?: (message: Broadcast) => void;

        constructor(
            readonly topic: string,
            readonly key: string,
        ) {}

        on(type: string, filter: { event?: string }, callback: (...args: never[]) => void) {
            if (type === 'presence' && filter.event === 'sync') {
                this.sync = callback as () => void;
            } else if (type === 'broadcast') {
                this.broadcast = callback as (message: Broadcast) => void;
            }
            return this;
        }

        subscribe(callback: (status: string) => void) {
            later(() => {
                if (live(this)) callback('SUBSCRIBED');
            });
            return this;
        }

        presenceState() {
            return presence.get(this.topic) ?? {};
        }

        async track(state: unknown) {
            presence.set(this.topic, { ...this.presenceState(), [this.key]: [state] });
            syncTopic(this.topic);
            return 'ok';
        }

        async send({ event, payload }: Broadcast & { type: string }) {
            const message = { event, payload };
            sent.push(message);
            const deliver = () => {
                for (const other of channels.filter((c) => c.topic === this.topic && c !== this)) {
                    later(() => {
                        if (live(other)) other.broadcast?.(message);
                    });
                }
            };
            if (holdWhen?.(message)) held.push(deliver);
            else deliver();
            return 'ok';
        }
    }

    return {
        sent,
        client: {
            channel: vi.fn((topic: string, opts: { config: { presence: { key: string } } }) => {
                const channel = new LinkedChannel(topic, opts.config.presence.key);
                channels.push(channel);
                return channel;
            }),
            removeChannel: vi.fn(async (channel: LinkedChannel) => {
                channels.splice(channels.indexOf(channel), 1);
                const { [channel.key]: _removed, ...rest } = presence.get(channel.topic) ?? {};
                presence.set(channel.topic, rest);
                syncTopic(channel.topic);
                return 'ok';
            }),
        },
        hold: (predicate: (message: Broadcast) => boolean) => {
            holdWhen = predicate;
        },
        release: () => {
            holdWhen = null;
            for (const deliver of held.splice(0)) deliver();
        },
        get idle() {
            return inFlight === 0;
        },
    };
};

class FakePeerConnection implements PeerConnectionLike {
    static instances: FakePeerConnection[] = [];

    signalingState: RTCSignalingState = 'stable';
    iceConnectionState: RTCIceConnectionState = 'new';
    onnegotiationneeded: (() => void) | null = null;
    onicecandidate: ((event: PeerConnectionIceEventLike) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    ontrack: ((event: PeerConnectionTrackEventLike) => void) | null = null;

    readonly id = `pc${FakePeerConnection.instances.length}`;
    readonly remoteSdps: string[] = [];
    rolledBack = false;
    private currentLocal: RTCSessionDescriptionInit | null = null;
    private pendingLocal: RTCSessionDescriptionInit | null = null;
    private currentRemote: RTCSessionDescriptionInit | null = null;
    private pendingRemote: RTCSessionDescriptionInit | null = null;
    private remoteCandidates = 0;
    private negotiationNeeded = false;
    private negotiationQueued = false;
    private connectQueued = false;
    private seq = 0;
    private pendingTasks = 0;

    constructor() {
        FakePeerConnection.instances.push(this);
    }

    get localDescription() {
        return this.pendingLocal ?? this.currentLocal;
    }

    get remoteDescription() {
        return this.pendingRemote ?? this.currentRemote;
    }

    get idle() {
        return this.pendingTasks === 0;
    }

    addTransceiver() {
        this.needNegotiation();
        return { sender: { replaceTrack: async () => {} } };
    }

    restartIce() {
        this.needNegotiation();
    }

    async setLocalDescription() {
        this.seq += 1;
        if (this.signalingState === 'have-remote-offer') {
            this.currentLocal = { type: 'answer', sdp: `${this.id}-answer-${this.seq}` };
            this.currentRemote = this.pendingRemote;
            this.pendingRemote = null;
            this.signalingState = 'stable';
        } else {
            this.pendingLocal = { type: 'offer', sdp: `${this.id}-offer-${this.seq}` };
            this.signalingState = 'have-local-offer';
            this.negotiationNeeded = false;
        }
        const candidate = `candidate:${this.id}-${this.seq} 1 udp 2122260223 192.0.2.1 5000${this.seq} typ host`;
        this.later(() => {
            this.onicecandidate?.({ candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } });
            this.onicecandidate?.({ candidate: null });
        });
        this.stateChanged();
    }

    async setRemoteDescription(description: RTCSessionDescriptionInit) {
        this.remoteSdps.push(description.sdp ?? '');
        if (description.type === 'offer') {
            if (this.signalingState === 'have-local-offer') {
                this.pendingLocal = null;
                this.negotiationNeeded = true;
                this.rolledBack = true;
            }
            this.pendingRemote = description;
            this.signalingState = 'have-remote-offer';
        } else {
            if (this.signalingState !== 'have-local-offer') {
                throw new DOMException(`answer in ${this.signalingState}`, 'InvalidStateError');
            }
            this.currentLocal = this.pendingLocal;
            this.currentRemote = description;
            this.pendingLocal = null;
            this.signalingState = 'stable';
        }
        this.stateChanged();
    }

    async addIceCandidate(candidate?: RTCIceCandidateInit | null) {
        if (!this.remoteDescription) {
            throw new DOMException('no remote description', 'InvalidStateError');
        }
        if (candidate?.candidate) this.remoteCandidates += 1;
        this.stateChanged();
    }

    setConfiguration() {}

    async getStats() {
        return new Map<string, unknown>();
    }

    close() {}

    private later(task: () => void) {
        this.pendingTasks += 1;
        setTimeout(() => {
            this.pendingTasks -= 1;
            task();
        }, 0);
    }

    private needNegotiation() {
        this.negotiationNeeded = true;
        this.stateChanged();
    }

    private stateChanged() {
        if (this.signalingState === 'stable' && this.negotiationNeeded && !this.negotiationQueued) {
            this.negotiationQueued = true;
            this.later(() => {
                this.negotiationQueued = false;
                if (this.signalingState === 'stable' && this.negotiationNeeded) this.onnegotiationneeded?.();
            });
        }
        const canConnect =
            this.signalingState === 'stable' &&
            !!this.currentLocal &&
            !!this.currentRemote &&
            this.remoteCandidates > 0;
        if (canConnect && this.iceConnectionState !== 'connected' && !this.connectQueued) {
            this.connectQueued = true;
            this.later(() => {
                this.iceConnectionState = 'connected';
                this.oniceconnectionstatechange?.();
            });
        }
    }
}

async function setupLinkedCall() {
    FakePeerConnection.instances = [];
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    fetchCallIce.mockResolvedValue({
        ok: true,
        iceServers: [{ urls: 'turn:turn.example.test:3478', username: 'u', credential: 'c' }],
        ttlSeconds: 14_400,
        relay: true,
    } satisfies CallIceResult);

    const bus = createTopicBus();
    const auth = {
        onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } }),
    };
    getSupabase.mockReturnValue({ auth, ...bus.client });

    const settle = async () => {
        for (let turn = 0; turn < 200; turn += 1) {
            await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
            if (bus.idle && FakePeerConnection.instances.every((pc) => pc.idle)) return;
        }
        throw new Error('linked call did not settle');
    };

    const renderSide = async (seat: LessonCallSeat, userId: string) => {
        const history: string[] = [];
        const view = renderHook(() => {
            const call = useLessonCall({ seat });
            if (history.at(-1) !== call.state.status) history.push(call.state.status);
            return call;
        });
        const listener = auth.onAuthStateChange.mock.lastCall?.[0];
        await act(async () => listener('INITIAL_SESSION', { user: { id: userId } }));
        return { ...view, history };
    };

    const teacher = await renderSide(TEACHER, 'owner');
    const student = await renderSide(STUDENT, 'student');
    await settle();

    const run = async (action: () => Promise<void>) => {
        let pending!: Promise<void>;
        act(() => {
            pending = action();
        });
        await settle();
        await pending;
    };
    const teardown = async () => {
        act(() => {
            teacher.unmount();
            student.unmount();
        });
        await settle();
    };

    return { bus, teacher, student, settle, run, teardown };
}

const CONNECTED = { status: 'connected' };

async function connectedCall() {
    const call = await setupLinkedCall();
    await call.run(() => call.teacher.result.current.start());
    await call.run(() => call.student.result.current.join());
    expect(call.teacher.result.current.state).toEqual(CONNECTED);
    expect(call.student.result.current.state).toEqual(CONNECTED);
    return call;
}

it.each(['start', 'leave', 'end'] as const)('handles pending media presence before teacher %s', async (action) => {
    vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
    fetchCallIce.mockResolvedValue({ ok: true, iceServers: [], ttlSeconds: 600, relay: false } satisfies CallIceResult);
    const { result, identify, channels, unmount } = setup();
    result.current.setMediaState({ muted: false, cameraOff: false });
    if (action !== 'start') result.current[action]();
    await identify('owner');
    const channel = channels[0]!;
    channel.status?.('SUBSCRIBED');
    await act(() => result.current.start());

    expect(channel.track).toHaveBeenLastCalledWith({
        ...teacherPresence,
        muted: action !== 'start',
        cameraOff: action !== 'start',
    });
    unmount();
});

it('shares media presence in both directions and clears remote flags when the peer leaves', async () => {
    const { teacher, student, run, settle, teardown } = await setupLinkedCall();
    teacher.result.current.setMediaState({ muted: false, cameraOff: true });
    await run(() => teacher.result.current.start());
    expect(teacher.result.current).toMatchObject({ remoteMuted: null, remoteCameraOff: null });
    expect(student.result.current).toMatchObject({ remoteMuted: false, remoteCameraOff: true });

    student.result.current.setMediaState({ muted: true, cameraOff: false });
    await run(() => student.result.current.join());
    expect(teacher.result.current).toMatchObject({ remoteMuted: true, remoteCameraOff: false });

    student.result.current.setMediaState({ muted: false, cameraOff: false });
    await settle();
    expect(teacher.result.current).toMatchObject({ remoteMuted: false, remoteCameraOff: false });
    act(() => student.result.current.leave());
    await settle();
    expect(teacher.result.current).toMatchObject({ remoteMuted: null, remoteCameraOff: null });
    await teardown();
});

it('End call for both closes the teacher window, tells the student and clears teacher presence', async () => {
    const { bus, teacher, student, settle, teardown } = await connectedCall();
    const teacherStream = localStream();
    const studentStream = localStream();
    const windows = () => (
        <>
            <CallWindow role="teacher" call={teacher.result.current} remoteName="Ana" initialStream={teacherStream} />
            <CallWindow role="student" call={student.result.current} remoteName="Clara" initialStream={studentStream} />
        </>
    );
    const view = render(windows());
    await settle();
    expect(student.result.current.teacherInCall).toBe(true);
    const teacherWindow = screen.getByText('Ana').closest('section')!;
    await userEvent.click(within(teacherWindow).getByRole('button', { name: 'Leave' }));
    expect(screen.getAllByRole('region', { name: 'Lesson call' })).toHaveLength(2);
    expect(await screen.findByRole('menuitem', { name: 'Leave call' })).toBeVisible();
    await userEvent.click(screen.getByRole('menuitem', { name: 'End call for both' }));
    await settle();
    view.rerender(windows());
    const remaining = within(screen.getByRole('region', { name: 'Lesson call' }));
    expect(remaining.getByRole('alert')).toHaveTextContent('Clara ended the call.');
    expect(remaining.getAllByRole('button')).toHaveLength(1);

    expect(teacher.result.current.state).toEqual({ status: 'ended' });
    expect(student.result.current.state).toEqual({ status: 'ended' });
    expect(student.result.current.teacherInCall).toBe(false);
    expect(bus.sent.filter(({ event }) => event === 'call:hangup')).toMatchObject([
        { payload: { from: 'owner', reason: 'ended' } },
    ]);
    expectStopped(teacherStream);
    expectStopped(studentStream);
    await teardown();
});

it('student end() leaves both sides connected without sending a hangup', async () => {
    const { bus, teacher, student, settle, teardown } = await connectedCall();
    act(() => student.result.current.end());
    await settle();

    expect(teacher.result.current.state).toEqual(CONNECTED);
    expect(student.result.current.state).toEqual(CONNECTED);
    expect(bus.sent.map(({ event }) => event)).not.toContain('call:hangup');
    await teardown();
});

it('student leave() stops every local track and returns the teacher to ringing', async () => {
    const { teacher, student, run, settle, teardown } = await setupLinkedCall();
    const stream = localStream();
    await student.result.current.setLocalStream(stream);
    await run(() => teacher.result.current.start());
    await run(() => student.result.current.join());
    expect(student.result.current.state).toEqual(CONNECTED);
    for (const track of stream.getTracks()) expect(track.stop).not.toHaveBeenCalled();
    act(() => student.result.current.leave());
    await settle();

    expectStopped(stream);
    expect(student.result.current.state).toEqual({ status: 'ended' });
    expect(teacher.result.current.state).toEqual({ status: 'ringing' });
    await teardown();
    expectStopped(stream);
});

it('pagehide leaves the call and stops tracks, and unmount detaches the listener', async () => {
    const { teacher, teardown } = await connectedCall();
    const stream = localStream();
    await teacher.result.current.setLocalStream(stream);
    const { leave } = engineSpyState.instances[0]!;
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(teacher.result.current.state).toEqual({ status: 'ended' });
    expectStopped(stream);

    await teardown();
    leave.mockClear();
    window.dispatchEvent(new Event('pagehide'));
    expect(leave).not.toHaveBeenCalled();
    expectStopped(stream);
});

it('student join() is a no-op until the teacher is in the call', async () => {
    const { student, run, teardown } = await setupLinkedCall();
    expect(student.result.current.teacherInCall).toBe(false);

    await run(() => student.result.current.join());

    expect(student.result.current.state).toEqual({ status: 'idle' });
    expect(fetchCallIce).not.toHaveBeenCalled();
    expect(FakePeerConnection.instances).toHaveLength(0);
    await teardown();
});

it('teacher start() then student join() reach connected on both sides', async () => {
    const { bus, teacher, student, run, teardown } = await setupLinkedCall();

    await run(() => teacher.result.current.start());
    expect(teacher.result.current.state).toEqual({ status: 'ringing' });
    expect(student.result.current.teacherInCall).toBe(true);

    await run(() => student.result.current.join());

    expect(teacher.result.current.state).toEqual(CONNECTED);
    expect(student.result.current.state).toEqual(CONNECTED);
    expect(teacher.history).toEqual(['idle', 'starting', 'ringing', 'connecting', 'connected']);
    expect(student.history).toEqual(['idle', 'starting', 'connecting', 'connected']);
    for (const pc of FakePeerConnection.instances) {
        expect(pc.signalingState).toBe('stable');
        expect(pc.iceConnectionState).toBe('connected');
    }
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(bus.sent.map((message) => message.event)).not.toContain('call:hangup');
    await teardown();
});

it('offer collision through useLessonCall still reaches connected on both sides', async () => {
    const { bus, teacher, student, settle, run, teardown } = await setupLinkedCall();
    bus.hold(
        (message) =>
            message.event === 'call:ice' || (message.event === 'call:offer' && message.payload.from === 'owner'),
    );

    await run(() => teacher.result.current.start());
    await run(() => student.result.current.join());
    const [teacherPc, studentPc] = FakePeerConnection.instances;
    expect(teacherPc!.signalingState).toBe('have-local-offer');

    act(() => studentPc!.restartIce());
    await settle();
    expect(studentPc!.signalingState).toBe('have-local-offer');
    const collidingOffer = bus.sent
        .filter((message) => message.event === 'call:offer' && message.payload.from === 'student')
        .at(-1)!.payload.sdp;
    expect(teacher.result.current.state).toEqual({ status: 'connecting' });
    expect(student.result.current.state).toEqual({ status: 'connecting' });

    bus.release();
    await settle();

    expect(studentPc!.rolledBack).toBe(true);
    expect(teacherPc!.remoteSdps).not.toContain(collidingOffer);
    expect(teacher.result.current.state).toEqual(CONNECTED);
    expect(student.result.current.state).toEqual(CONNECTED);
    for (const history of [teacher.history, student.history]) {
        expect(history).not.toContain('failed');
        expect(history).not.toContain('ended');
    }
    expect(bus.sent.map((message) => message.event)).not.toContain('call:hangup');
    await teardown();
});

it('announces a cleaned teacher name in presence and omits emails or student names', async () => {
    const teacher = setup({ seat: TEACHER });
    const listener = teacher.auth.onAuthStateChange.mock.lastCall?.[0];
    await act(async () => {
        listener('INITIAL_SESSION', { user: { id: 'owner', user_metadata: { display_name: '  Ms. Clara  ' } } });
    });
    teacher.channels[0]!.status?.('SUBSCRIBED');
    expect(teacher.channels[0]!.track).toHaveBeenCalledWith({
        userId: 'owner',
        role: 'teacher',
        inCall: false,
        muted: true,
        cameraOff: true,
        name: 'Ms. Clara',
    });
    teacher.unmount();

    const emailTeacher = setup({ seat: TEACHER });
    const emailListener = emailTeacher.auth.onAuthStateChange.mock.lastCall?.[0];
    await act(async () => {
        emailListener('INITIAL_SESSION', {
            user: { id: 'owner', user_metadata: { display_name: 'clara@school.edu' } },
        });
    });
    emailTeacher.channels[0]!.status?.('SUBSCRIBED');
    expect(emailTeacher.channels[0]!.track).toHaveBeenCalledWith({
        userId: 'owner',
        role: 'teacher',
        inCall: false,
        muted: true,
        cameraOff: true,
    });
    emailTeacher.unmount();

    const student = setup({ seat: STUDENT });
    const studentListener = student.auth.onAuthStateChange.mock.lastCall?.[0];
    await act(async () => {
        studentListener('INITIAL_SESSION', { user: { id: 'student', user_metadata: { display_name: 'Ana' } } });
    });
    student.channels[0]!.status?.('SUBSCRIBED');
    expect(student.channels[0]!.track).toHaveBeenCalledWith({
        userId: 'student',
        role: 'student',
        inCall: false,
        muted: true,
        cameraOff: true,
    });
    student.unmount();
});
