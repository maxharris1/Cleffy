import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    CALL_ICE_TIMEOUT_MS,
    fetchCallIce,
    STUN_ONLY_ICE_SERVERS,
    type CallIceResult,
} from '@/features/call/callIceApi';
import {
    CallPeerEngine,
    type CallEngineSnapshot,
    type CallPresenceUpdate,
    type CallRole,
    type CallSignalingChannel,
    type CallState,
    type FetchCallIceFn,
    type PeerConnectionIceEventLike,
    type PeerConnectionLike,
    type PeerConnectionTrackEventLike,
    type PeerConnectionTransceiverLike,
} from '@/features/call/peerConnection';
import type { TypedSupabaseClient } from '@/lib/supabase';
import { CallChannel } from '@/sync/callChannel';
import { rejoinDelayMs } from '@/sync/realtimeChannel';
import { parseCallMessage, type CallMessage, type CallPresencePeer } from '@/sync/wire';

vi.mock('@/lib/features', () => ({ features: { lessonCall: true } }));

const session = vi.hoisted(() => ({ token: 'tok-abc' as string | null }));

vi.mock('@/lib/supabase', () => ({
    getSupabase: () => ({
        auth: {
            getSession: async () => ({
                data: { session: session.token ? { access_token: session.token } : null },
            }),
        },
    }),
    requireSupabaseConfig: () => ({ url: 'https://project.test', anonKey: 'anon-key' }),
}));

const request = { rosterId: 'roster-1' };

const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stunFallback = {
    ok: true,
    iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
    ttlSeconds: 14400,
    relay: false,
};

const turnAnswer = {
    iceServers: [
        {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
            username: 'user',
            credential: 'secret',
        },
    ],
    ttlSeconds: 14400,
    relay: true,
};

const abortableFetch = () =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_url, init) =>
            new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            }),
    );

describe('fetchCallIce', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        session.token = 'tok-abc';
    });

    it('posts the roster id to call-ice and returns a valid TURN answer', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: true, ...turnAnswer });

        const [url, init] = fetchSpy.mock.calls[0] ?? [];
        expect(url).toBe('https://project.test/functions/v1/call-ice');
        expect(init?.method).toBe('POST');
        expect(init?.headers).toEqual({
            Authorization: 'Bearer tok-abc',
            apikey: 'anon-key',
            'Content-Type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual(request);
    });

    it('returns a STUN-only 200 answer as given and drops unknown server fields', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            jsonResponse({ iceServers: [{ urls: 'stun:a.test:3478', extra: 1 }], ttlSeconds: 60, relay: false }),
        );

        await expect(fetchCallIce(request)).resolves.toEqual({
            ok: true,
            iceServers: [{ urls: 'stun:a.test:3478' }],
            ttlSeconds: 60,
            relay: false,
        });
    });

    it.each([
        [402, 'plan'],
        [403, 'access'],
        [401, 'access'],
        [404, 'disabled'],
    ] as const)('maps %i to reason %s', async (status, reason) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'x' }, status));

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: false, reason });
    });

    it('fails with access and never calls fetch when signed out', async () => {
        session.token = null;
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        await expect(fetchCallIce(request)).resolves.toEqual({ ok: false, reason: 'access' });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('falls back to STUN only on a network error', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it.each([429, 500, 503])('falls back to STUN only on a %i', async (status) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'x' }, status));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('aborts the request and falls back to STUN only after the default timeout', async () => {
        vi.useFakeTimers();
        const fetchSpy = abortableFetch();

        const result = fetchCallIce(request);
        await vi.advanceTimersByTimeAsync(CALL_ICE_TIMEOUT_MS - 1);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        await expect(result).resolves.toEqual(stunFallback);
        expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('honours a custom timeout', async () => {
        vi.useFakeTimers();
        abortableFetch();

        const result = fetchCallIce(request, { timeoutMs: 100 });
        await vi.advanceTimersByTimeAsync(100);

        await expect(result).resolves.toEqual(stunFallback);
    });

    it('rethrows when the caller aborts instead of falling back', async () => {
        abortableFetch();
        const caller = new AbortController();

        const result = fetchCallIce(request, { signal: caller.signal });
        caller.abort();

        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('rethrows when the caller signal is already aborted', async () => {
        const fetchSpy = abortableFetch();

        await expect(fetchCallIce(request, { signal: AbortSignal.abort() })).rejects.toMatchObject({
            name: 'AbortError',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('falls back to STUN only on a 200 that is not JSON', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>oops</html>', { status: 200 }));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it.each<[string, unknown]>([
        ['null', null],
        ['an array', [turnAnswer]],
        ['no iceServers', { ttlSeconds: 60, relay: true }],
        ['empty iceServers', { ...turnAnswer, iceServers: [] }],
        ['a null server', { ...turnAnswer, iceServers: [null] }],
        ['blank urls', { ...turnAnswer, iceServers: [{ urls: '  ' }] }],
        ['empty urls array', { ...turnAnswer, iceServers: [{ urls: [] }] }],
        ['a blank url in the array', { ...turnAnswer, iceServers: [{ urls: ['stun:a.test', ''] }] }],
        ['numeric urls', { ...turnAnswer, iceServers: [{ urls: 3478 }] }],
        ['a non-string username', { ...turnAnswer, iceServers: [{ urls: 'turn:a.test', username: 1 }] }],
        ['a non-string credential', { ...turnAnswer, iceServers: [{ urls: 'turn:a.test', credential: {} }] }],
        ['zero ttlSeconds', { ...turnAnswer, ttlSeconds: 0 }],
        ['negative ttlSeconds', { ...turnAnswer, ttlSeconds: -5 }],
        ['string ttlSeconds', { ...turnAnswer, ttlSeconds: '14400' }],
        ['a non-boolean relay', { ...turnAnswer, relay: 'yes' }],
        ['no relay', { iceServers: turnAnswer.iceServers, ttlSeconds: 60 }],
    ])('falls back to STUN only on a 200 with %s', async (_label, body) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(body));

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('falls back to STUN only on a 200 whose ttlSeconds overflows to Infinity', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response('{"iceServers":[{"urls":"stun:a.test"}],"ttlSeconds":1e999,"relay":false}', {
                status: 200,
            }),
        );

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
    });

    it('returns a fresh fallback each time so a caller cannot corrupt the shared list', async () => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('offline'));

        const first = await fetchCallIce(request);
        if (!first.ok) throw new Error('expected the fallback');
        first.iceServers.push({ urls: 'stun:evil.test' });
        (first.iceServers[0] as { urls: string }).urls = 'stun:evil.test';

        await expect(fetchCallIce(request)).resolves.toEqual(stunFallback);
        expect(STUN_ONLY_ICE_SERVERS).toEqual([{ urls: 'stun:stun.cloudflare.com:3478' }]);
    });
});

interface RecordedTransceiverCall {
    trackOrKind: MediaStreamTrack | string;
    init: RTCRtpTransceiverInit | undefined;
}

interface RecordedPeerConnection {
    configuration: RTCConfiguration;
    transceivers: RecordedTransceiverCall[];
    pc: PeerConnectionLike;
    localDescriptions: (RTCLocalSessionDescriptionInit | undefined)[];
    remoteDescriptions: RTCSessionDescriptionInit[];
    iceCandidates: (RTCIceCandidateInit | null | undefined)[];
    operations: string[];
    configurations: (RTCConfiguration | undefined)[];
    isClosed: () => boolean;
    getStatsCalls: () => number;
    getRestartIceCalls: () => number;
    setOnSetLocalDescription: (hook: ((description?: RTCLocalSessionDescriptionInit) => Promise<void>) | null) => void;
    setOnSetConfiguration: (hook: (() => void) | null) => void;
    setOnAddIceCandidate: (hook: ((candidate?: RTCIceCandidateInit | null) => Promise<void>) | null) => void;
    setIceConnectionState: (state: RTCIceConnectionState) => void;
    setStats: (stats: ReadonlyMap<string, unknown> | (() => Promise<ReadonlyMap<string, unknown>>)) => void;
    fireNegotiationNeeded: () => void;
    fireIceCandidate: (candidate: RTCIceCandidateInit | null) => void;
    fireIceConnectionState: (state: RTCIceConnectionState) => void;
    fireTrack: (event: PeerConnectionTrackEventLike) => void;
    appendLocalSdpLine: (line: string) => void;
}

interface RecordedMediaStream {
    stream: MediaStream;
    tracks: MediaStreamTrack[];
}

const createFakeMediaStream = (id = 'stream-1'): RecordedMediaStream => {
    const tracks: MediaStreamTrack[] = [];
    const stream = {
        id,
        addTrack: (track: MediaStreamTrack) => {
            tracks.push(track);
        },
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
        getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    } as unknown as MediaStream;
    return { stream, tracks };
};

const createFakeTrack = (kind: 'audio' | 'video', id: string): MediaStreamTrack =>
    ({ kind, id, stop: vi.fn() }) as unknown as MediaStreamTrack;

const createLocalStream = (id: string, ...tracks: MediaStreamTrack[]): MediaStream => {
    const fake = createFakeMediaStream(id);
    for (const track of tracks) {
        fake.stream.addTrack(track);
    }
    return fake.stream;
};

const recordingTransceiver = (kind: string, ops: string[]): PeerConnectionTransceiverLike => ({
    sender: {
        replaceTrack: async (track) => {
            ops.push(`replaceTrack:${kind}:${track?.id ?? 'null'}`);
        },
    },
});

const createFakeChannel = () => {
    const sent: CallMessage[] = [];
    const presences: CallPresenceUpdate[] = [];
    const channel: CallSignalingChannel = {
        send: async (message) => {
            sent.push(message);
            return true;
        },
        setPresence: (presence) => {
            presences.push(presence);
        },
    };
    return { channel, sent, presences };
};

const createRecordingPeerConnectionFactory = () => {
    const connections: RecordedPeerConnection[] = [];
    const createPeerConnection = vi.fn((configuration: RTCConfiguration): PeerConnectionLike => {
        const transceivers: RecordedTransceiverCall[] = [];
        const localDescriptions: (RTCLocalSessionDescriptionInit | undefined)[] = [];
        const remoteDescriptions: RTCSessionDescriptionInit[] = [];
        const iceCandidates: (RTCIceCandidateInit | null | undefined)[] = [];
        const operations: string[] = [];
        const configurations: (RTCConfiguration | undefined)[] = [];
        let onSetConfiguration: (() => void) | null = null;
        let signalingState: RTCSignalingState = 'stable';
        let localDescription: RTCSessionDescriptionInit | null = null;
        let remoteDescription: RTCSessionDescriptionInit | null = null;
        let iceConnectionState: RTCIceConnectionState = 'new';
        let negotiationHandler: (() => void) | null = null;
        let iceCandidateHandler: ((event: PeerConnectionIceEventLike) => void) | null = null;
        let iceConnectionStateHandler: (() => void) | null = null;
        let trackHandler: ((event: PeerConnectionTrackEventLike) => void) | null = null;
        let onSetLocalDescription: ((description?: RTCLocalSessionDescriptionInit) => Promise<void>) | null = null;
        let onAddIceCandidate: ((candidate?: RTCIceCandidateInit | null) => Promise<void>) | null = null;
        let statsProvider: () => Promise<ReadonlyMap<string, unknown>> = async () => new Map();
        let statsCalls = 0;
        let offerSeq = 0;
        let answerSeq = 0;
        let closed = false;

        const pc: PeerConnectionLike = {
            get signalingState() {
                return signalingState;
            },
            get localDescription() {
                return localDescription;
            },
            get remoteDescription() {
                return remoteDescription;
            },
            get iceConnectionState() {
                return iceConnectionState;
            },
            get onnegotiationneeded() {
                return negotiationHandler;
            },
            set onnegotiationneeded(handler) {
                negotiationHandler = handler;
            },
            get onicecandidate() {
                return iceCandidateHandler;
            },
            set onicecandidate(handler) {
                iceCandidateHandler = handler;
            },
            get oniceconnectionstatechange() {
                return iceConnectionStateHandler;
            },
            set oniceconnectionstatechange(handler) {
                iceConnectionStateHandler = handler;
            },
            get ontrack() {
                return trackHandler;
            },
            set ontrack(handler) {
                trackHandler = handler;
            },
            addTransceiver: (trackOrKind, init): PeerConnectionTransceiverLike => {
                operations.push(
                    `addTransceiver:${String(trackOrKind)}:handlers=${negotiationHandler && iceCandidateHandler && iceConnectionStateHandler && trackHandler ? 'attached' : 'missing'}`,
                );
                transceivers.push({ trackOrKind, init });
                return recordingTransceiver(String(trackOrKind), operations);
            },
            setLocalDescription: async (description) => {
                localDescriptions.push(description);
                operations.push('setLocalDescription');
                if (onSetLocalDescription) {
                    await onSetLocalDescription(description);
                }
                if (description) {
                    const type = description.type ?? (signalingState === 'have-remote-offer' ? 'answer' : 'offer');
                    localDescription = { type, sdp: description.sdp };
                    signalingState = type === 'offer' ? 'have-local-offer' : 'stable';
                    return;
                }
                if (signalingState === 'have-remote-offer') {
                    answerSeq += 1;
                    localDescription = { type: 'answer', sdp: `v=0\r\nanswer-${answerSeq}` };
                    signalingState = 'stable';
                } else {
                    offerSeq += 1;
                    localDescription = { type: 'offer', sdp: `v=0\r\noffer-${offerSeq}` };
                    signalingState = 'have-local-offer';
                }
            },
            setRemoteDescription: async (description) => {
                remoteDescriptions.push(description);
                operations.push(`setRemoteDescription:${description.type}`);
                remoteDescription = description;
                signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
            },
            addIceCandidate: async (candidate) => {
                iceCandidates.push(candidate);
                operations.push(
                    `addIceCandidate:${candidate === null ? 'end' : (candidate?.candidate ?? 'undefined')}`,
                );
                if (onAddIceCandidate) {
                    await onAddIceCandidate(candidate);
                }
            },
            restartIce: () => {
                operations.push('restartIce');
            },
            setConfiguration: (next) => {
                operations.push('setConfiguration');
                onSetConfiguration?.();
                configurations.push(next);
            },
            getStats: () => {
                statsCalls += 1;
                return statsProvider();
            },
            close: () => {
                closed = true;
                operations.push('close');
            },
        };
        connections.push({
            configuration,
            transceivers,
            pc,
            localDescriptions,
            remoteDescriptions,
            iceCandidates,
            operations,
            configurations,
            setOnSetConfiguration: (hook) => {
                onSetConfiguration = hook;
            },
            isClosed: () => closed,
            getStatsCalls: () => statsCalls,
            getRestartIceCalls: () => operations.filter((op) => op === 'restartIce').length,
            setOnSetLocalDescription: (hook) => {
                onSetLocalDescription = hook;
            },
            setOnAddIceCandidate: (hook) => {
                onAddIceCandidate = hook;
            },
            setIceConnectionState: (state) => {
                iceConnectionState = state;
            },
            setStats: (stats) => {
                statsProvider = typeof stats === 'function' ? stats : async () => stats;
            },
            fireNegotiationNeeded: () => {
                negotiationHandler?.();
            },
            fireIceCandidate: (candidate) => {
                iceCandidateHandler?.({ candidate });
            },
            fireIceConnectionState: (state) => {
                iceConnectionState = state;
                iceConnectionStateHandler?.();
            },
            fireTrack: (event) => {
                trackHandler?.(event);
            },
            appendLocalSdpLine: (line) => {
                if (localDescription?.sdp) {
                    localDescription = {
                        ...localDescription,
                        sdp: `${localDescription.sdp}\r\n${line}`,
                    };
                }
            },
        });
        return pc;
    });
    return { createPeerConnection, connections };
};

const wireIds = { ownerId: 'teacher-1', studentId: 'student-1' };

const expectAllSentValid = (sent: CallMessage[]) => {
    for (const msg of sent) {
        expect(parseCallMessage(msg.event, msg.payload, wireIds)).toEqual(msg);
    }
};

const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
    }
};

const expectOnlyRefreshTimers = (liveCalls = 1) => {
    expect(vi.getTimerCount()).toBe(liveCalls);
};

const createEngine = (role: CallRole, fetchIce?: FetchCallIceFn) => {
    const { channel, sent, presences } = createFakeChannel();
    const { createPeerConnection, connections } = createRecordingPeerConnectionFactory();
    const createdStreams: RecordedMediaStream[] = [];
    const createMediaStream = vi.fn(() => {
        const fake = createFakeMediaStream(`owned-${createdStreams.length + 1}`);
        createdStreams.push(fake);
        return fake.stream;
    });
    const snapshots: CallEngineSnapshot[] = [];
    const engine = new CallPeerEngine({
        role,
        selfId: role === 'teacher' ? 'teacher-1' : 'student-1',
        rosterId: request.rosterId,
        studentId: wireIds.studentId,
        channel,
        createPeerConnection,
        createMediaStream,
        fetchIce,
        onChange: (snapshot) => snapshots.push(snapshot),
    });
    return {
        engine,
        channel,
        sent,
        presences,
        createPeerConnection,
        connections,
        createMediaStream,
        createdStreams,
        snapshots,
    };
};

const createFakeCallChannelHarness = () => {
    type FakeRealtimeChannel = {
        status: (status: string, error?: Error) => void;
        track: ReturnType<typeof vi.fn>;
        send: ReturnType<typeof vi.fn>;
        presenceState: ReturnType<typeof vi.fn>;
        on: () => FakeRealtimeChannel;
        subscribe: (cb: (status: string, error?: Error) => void) => FakeRealtimeChannel;
    };

    const channels: FakeRealtimeChannel[] = [];
    const activeRow = {
        id: request.rosterId,
        teacher_id: 'teacher-1',
        student_user_id: 'student-1',
        archived_at: null,
    };
    const supabase = {
        from: vi.fn(() => ({
            select: vi.fn(() => ({
                eq: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({ data: activeRow, error: null }),
                })),
            })),
        })),
        rpc: vi.fn().mockResolvedValue({ data: false, error: null }),
        channel: vi.fn(() => {
            const ch: FakeRealtimeChannel = {
                status: () => undefined,
                track: vi.fn(async () => 'ok'),
                send: vi.fn(async () => 'ok'),
                presenceState: vi.fn(() => ({})),
                on() {
                    return ch;
                },
                subscribe(cb) {
                    ch.status = cb;
                    return ch;
                },
            };
            channels.push(ch);
            return ch;
        }),
        removeChannel: vi.fn(async () => 'ok'),
    };
    const selfPresence: CallPresencePeer = {
        userId: 'student-1',
        role: 'student',
        inCall: false,
        muted: true,
        cameraOff: true,
    };
    const callChannel = new CallChannel({
        supabase: supabase as unknown as TypedSupabaseClient,
        rosterId: request.rosterId,
        ownerId: 'teacher-1',
        studentId: 'student-1',
        self: selfPresence,
        onPeers: () => undefined,
    });
    return { callChannel, channels };
};

const beginForRole = (engine: CallPeerEngine, role: CallRole, signal?: AbortSignal) =>
    role === 'teacher' ? engine.start(signal ? { signal } : undefined) : engine.join(signal ? { signal } : undefined);

describe('CallPeerEngine', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
        session.token = 'tok-abc';
    });

    it('starts idle with no remote stream, relay false, and no side effects on construction', () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const { engine, createPeerConnection, presences, snapshots } = createEngine('teacher');

        expect(engine.getSnapshot()).toEqual({
            state: { status: 'idle' },
            remoteStream: null,
            relay: false,
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(createPeerConnection).not.toHaveBeenCalled();
        expect(presences).toEqual([]);
        expect(snapshots).toEqual([]);
    });

    it.each<CallRole>(['teacher', 'student'])(
        'stops %s startup with reason plan on 402 from call-ice without creating a PC or setting presence',
        async (role) => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'upgrade required' }, 402));
            const { engine, createPeerConnection, presences, snapshots } = createEngine(role);

            await beginForRole(engine, role);

            expect(snapshots.map((s) => s.state)).toEqual([
                { status: 'starting' },
                { status: 'failed', reason: 'plan' },
            ]);
            expect(engine.getSnapshot()).toEqual({
                state: { status: 'failed', reason: 'plan' },
                remoteStream: null,
                relay: false,
            });
            expect(createPeerConnection).not.toHaveBeenCalled();
            expect(presences).toEqual([]);
        },
    );

    it.each<[CallRole, number, 'access' | 'disabled']>([
        ['teacher', 403, 'access'],
        ['student', 403, 'access'],
        ['teacher', 401, 'access'],
        ['student', 401, 'access'],
        ['teacher', 404, 'disabled'],
        ['student', 404, 'disabled'],
    ])(
        'stops %s startup on %i with reason %s from call-ice without creating a PC or setting presence',
        async (role, status, reason) => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'denied' }, status));
            const { engine, createPeerConnection, presences, snapshots } = createEngine(role);

            await beginForRole(engine, role);

            expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }, { status: 'failed', reason }]);
            expect(engine.getSnapshot()).toEqual({
                state: { status: 'failed', reason },
                remoteStream: null,
                relay: false,
            });
            expect(createPeerConnection).not.toHaveBeenCalled();
            expect(presences).toEqual([]);
        },
    );

    it.each<CallRole>(['teacher', 'student'])(
        'stops %s startup with reason access when signed out without fetching or creating a PC',
        async (role) => {
            session.token = null;
            const fetchSpy = vi.spyOn(globalThis, 'fetch');
            const { engine, createPeerConnection, presences, snapshots } = createEngine(role);

            await beginForRole(engine, role);

            expect(snapshots.map((s) => s.state)).toEqual([
                { status: 'starting' },
                { status: 'failed', reason: 'access' },
            ]);
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(createPeerConnection).not.toHaveBeenCalled();
            expect(presences).toEqual([]);
        },
    );

    it.each<[CallRole, 'ringing' | 'connecting']>([
        ['teacher', 'ringing'],
        ['student', 'connecting'],
    ])('falls back to STUN-only on a network error for %s and transitions to %s', async (role, expectedStatus) => {
        vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
        const { engine, createPeerConnection, connections, presences, snapshots } = createEngine(role);

        await beginForRole(engine, role);

        expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }, { status: expectedStatus }]);
        expect(engine.getSnapshot()).toEqual({
            state: { status: expectedStatus },
            remoteStream: null,
            relay: false,
        });
        expect(createPeerConnection).toHaveBeenCalledTimes(1);
        expect(connections[0]?.configuration).toEqual({ iceServers: STUN_ONLY_ICE_SERVERS });
        expect(connections[0]?.transceivers).toEqual([
            { trackOrKind: 'audio', init: { direction: 'sendrecv' } },
            { trackOrKind: 'video', init: { direction: 'sendrecv' } },
        ]);
        expect(presences).toEqual([{ inCall: true, muted: true, cameraOff: true }]);
    });

    it.each<[CallRole, 'ringing' | 'connecting']>([
        ['teacher', 'ringing'],
        ['student', 'connecting'],
    ])(
        'passes returned TURN iceServers on 200 for %s, adds transceivers, sets presence, and keeps relay false',
        async (role, expectedStatus) => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
            const { engine, createPeerConnection, connections, presences, snapshots } = createEngine(role);

            await beginForRole(engine, role);

            expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }, { status: expectedStatus }]);
            expect(engine.getSnapshot()).toEqual({
                state: { status: expectedStatus },
                remoteStream: null,
                relay: false,
            });
            expect(createPeerConnection).toHaveBeenCalledTimes(1);
            expect(connections[0]?.configuration).toEqual({ iceServers: turnAnswer.iceServers });
            expect(connections[0]?.transceivers).toEqual([
                { trackOrKind: 'audio', init: { direction: 'sendrecv' } },
                { trackOrKind: 'video', init: { direction: 'sendrecv' } },
            ]);
            expect(presences).toEqual([{ inCall: true, muted: true, cameraOff: true }]);
        },
    );

    it('publishes media presence on join and changes, then resets both flags on leave', async () => {
        const { engine, presences } = createEngine('student', async () => ({ ok: true, ...turnAnswer }));
        engine.setMediaState({ muted: false, cameraOff: true });
        expect(presences).toEqual([]);

        await engine.join();
        engine.setMediaState({ muted: false, cameraOff: false });
        engine.setMediaState({ muted: false, cameraOff: false });
        engine.leave();
        await engine.join();
        expect(presences).toEqual([
            { inCall: true, muted: false, cameraOff: true },
            { inCall: true, muted: false, cameraOff: false },
            { inCall: false, muted: true, cameraOff: true },
            { inCall: true, muted: true, cameraOff: true },
        ]);
        engine.leave();
    });

    it('keeps teacher media presence live after rearm between offers', async () => {
        const { engine, presences } = createEngine('teacher', async () => ({ ok: true, ...turnAnswer }));
        engine.setMediaState({ muted: false, cameraOff: false });
        await engine.start();
        await engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-1', sdp: 'v=0\r\noffer' },
        });
        await engine.handleMessage({
            event: 'call:hangup',
            payload: { from: 'student-1', callId: 'call-1', reason: 'left' },
        });

        expect(engine.getSnapshot().state.status).toBe('ringing');
        engine.setMediaState({ muted: true, cameraOff: false });
        expect(presences).toEqual([
            { inCall: true, muted: false, cameraOff: false },
            { inCall: true, muted: true, cameraOff: false },
        ]);
        engine.end();
    });

    it('treats wrong-role start() and join() calls as no-ops', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');
        const student = createEngine('student');

        await teacher.engine.join();
        await student.engine.start();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'idle' });
        expect(student.engine.getSnapshot().state).toEqual({ status: 'idle' });
        expect(teacher.createPeerConnection).not.toHaveBeenCalled();
        expect(student.createPeerConnection).not.toHaveBeenCalled();
        expect(teacher.presences).toEqual([]);
        expect(student.presences).toEqual([]);
        expect(teacher.snapshots).toEqual([]);
        expect(student.snapshots).toEqual([]);
    });

    it.each<[CallRole, 'ringing' | 'connecting']>([
        ['teacher', 'ringing'],
        ['student', 'connecting'],
    ])('ignores duplicate in-flight and post-startup calls for %s', async (role, expectedStatus) => {
        let resolveFetch!: (response: Response) => void;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
            () =>
                new Promise<Response>((resolve) => {
                    resolveFetch = resolve;
                }),
        );
        const { engine, createPeerConnection, presences, snapshots } = createEngine(role);

        const first = beginForRole(engine, role);
        const duplicate = beginForRole(engine, role);
        await duplicate;

        expect(engine.getSnapshot().state).toEqual({ status: 'starting' });
        expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }]);

        resolveFetch(jsonResponse(turnAnswer));
        await first;
        await beginForRole(engine, role);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(createPeerConnection).toHaveBeenCalledTimes(1);
        expect(presences).toEqual([{ inCall: true, muted: true, cameraOff: true }]);
        expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }, { status: expectedStatus }]);
    });

    it('allows retrying after a failed startup', async () => {
        const fetchSpy = vi
            .spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(jsonResponse({ error: 'plan' }, 402))
            .mockResolvedValueOnce(jsonResponse(turnAnswer));
        const { engine, createPeerConnection, presences, snapshots } = createEngine('teacher');

        await engine.start();
        await engine.start();

        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(createPeerConnection).toHaveBeenCalledTimes(1);
        expect(presences).toEqual([{ inCall: true, muted: true, cameraOff: true }]);
        expect(snapshots.map((s) => s.state)).toEqual([
            { status: 'starting' },
            { status: 'failed', reason: 'plan' },
            { status: 'starting' },
            { status: 'ringing' },
        ]);
    });

    it('exits cleanly without creating a PC or emitting a stale state when aborted during call-ice', async () => {
        abortableFetch();
        const controller = new AbortController();
        const { engine, createPeerConnection, presences, snapshots } = createEngine('teacher');

        const pending = engine.start({ signal: controller.signal });
        controller.abort();
        await expect(pending).resolves.toBeUndefined();

        expect(createPeerConnection).not.toHaveBeenCalled();
        expect(presences).toEqual([]);
        expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }]);
    });

    it('passes rosterId and signal to an injected fetchIce and ignores late resolution after abort', async () => {
        let resolveIce!: (result: Awaited<ReturnType<typeof fetchCallIce>>) => void;
        const fetchIce = vi.fn<FetchCallIceFn>(
            () =>
                new Promise((resolve) => {
                    resolveIce = resolve;
                }),
        );
        const { channel, presences } = createFakeChannel();
        const { createPeerConnection } = createRecordingPeerConnectionFactory();
        const snapshots: CallEngineSnapshot[] = [];
        const engine = new CallPeerEngine({
            role: 'teacher',
            selfId: 'teacher-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel,
            createPeerConnection,
            fetchIce,
            onChange: (snapshot) => snapshots.push(snapshot),
        });

        await engine.start({ signal: AbortSignal.abort() });
        expect(fetchIce).not.toHaveBeenCalled();
        expect(snapshots).toEqual([]);

        const controller = new AbortController();
        const pending = engine.start({ signal: controller.signal });
        expect(fetchIce).toHaveBeenCalledTimes(1);
        expect(fetchIce.mock.calls[0]?.[0]).toEqual(request);
        expect(fetchIce.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

        controller.abort();
        resolveIce({ ok: true, ...turnAnswer });
        await expect(pending).resolves.toBeUndefined();

        expect(createPeerConnection).not.toHaveBeenCalled();
        expect(presences).toEqual([]);
        expect(snapshots.map((s) => s.state)).toEqual([{ status: 'starting' }]);
    });

    it('student join mints a callId and offers on negotiationneeded', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const conn = student.connections[0];
        expect(conn).toBeDefined();
        expect(conn!.operations).toEqual([
            'addTransceiver:audio:handlers=attached',
            'addTransceiver:video:handlers=attached',
        ]);
        expect(conn!.pc.onnegotiationneeded).toBeTypeOf('function');
        expect(conn!.pc.onicecandidate).toBeTypeOf('function');

        conn!.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(student.sent).toHaveLength(1);
        const offer = student.sent[0]!;
        expect(offer.event).toBe('call:offer');
        expect(offer.payload.from).toBe('student-1');
        expect(offer.payload.callId).toMatch(/^[0-9a-f-]{36}$/i);
        if (offer.event === 'call:offer') {
            expect(offer.payload.sdp).toBe('v=0\r\noffer-1');
        }
        expectAllSentValid(student.sent);
    });

    it("ringing teacher skips negotiationneeded, adopts the student's callId on call:offer, moves to connecting and answers", async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');

        await teacher.engine.start();
        const conn = teacher.connections[0]!;
        conn.fireNegotiationNeeded();
        conn.fireIceCandidate({ candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ host', sdpMid: '0' });
        await flushMicrotasks();

        expect(teacher.sent).toEqual([]);
        expect(conn.localDescriptions).toEqual([]);
        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'ringing' });

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-abc', sdp: 'v=0\r\nstudent-offer' },
        });

        expect(teacher.snapshots.map((s) => s.state)).toEqual([
            { status: 'starting' },
            { status: 'ringing' },
            { status: 'connecting' },
        ]);
        expect(conn.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'v=0\r\nstudent-offer' }]);
        expect(teacher.sent).toEqual([
            {
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: 'call-abc', sdp: 'v=0\r\nanswer-1' },
            },
        ]);
        expectAllSentValid(teacher.sent);
    });

    it('ringing teacher re-offers on the next negotiationneeded after adoption', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');

        await teacher.engine.start();
        const conn = teacher.connections[0]!;

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-adopted', sdp: 'v=0\r\nstudent-offer' },
        });
        expect(conn.pc.signalingState).toBe('stable');

        conn.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(teacher.sent).toEqual([
            {
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: 'call-adopted', sdp: 'v=0\r\nanswer-1' },
            },
            {
                event: 'call:offer',
                payload: { from: 'teacher-1', callId: 'call-adopted', sdp: 'v=0\r\noffer-1' },
            },
        ]);
        expectAllSentValid(teacher.sent);
    });

    it('drops own, wrong-sender, pre-adoption and mismatched-callId messages', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');
        const student = createEngine('student');

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-before-start', sdp: 'v=0\r\nignored' },
        });
        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'idle' });

        await teacher.engine.start();
        const teacherConn = teacher.connections[0]!;

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'teacher-1', callId: 'call-own', sdp: 'v=0\r\nown' },
        });
        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-2', callId: 'call-other', sdp: 'v=0\r\nwrong-peer' },
        });
        await teacher.engine.handleMessage({
            event: 'call:answer',
            payload: { from: 'student-1', callId: 'call-pre', sdp: 'v=0\r\npre-answer' },
        });
        await teacher.engine.handleMessage({
            event: 'call:ice',
            payload: {
                from: 'student-1',
                callId: 'call-pre',
                candidate: { candidate: 'candidate:1 1 udp 1 1.2.3.4 5000 typ host', sdpMid: '0' },
            },
        });
        await teacher.engine.handleMessage({
            event: 'call:hangup',
            payload: { from: 'student-1', callId: 'call-pre', reason: 'left' },
        });
        await teacher.engine.handleMessage({
            event: 'call:state',
            payload: { from: 'student-1', callId: 'call-pre', muted: false, cameraOff: false },
        });

        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'ringing' });
        expect(teacherConn.remoteDescriptions).toEqual([]);
        expect(teacherConn.iceCandidates).toEqual([]);
        expect(teacher.sent).toEqual([]);

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-live', sdp: 'v=0\r\nlive-offer' },
        });
        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-stale', sdp: 'v=0\r\nstale-offer' },
        });
        await teacher.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'student-1', callId: 'call-stale', end: true },
        });
        await teacher.engine.handleMessage({
            event: 'call:hangup',
            payload: { from: 'student-1', callId: 'call-stale', reason: 'left' },
        });

        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(teacherConn.isClosed()).toBe(false);
        expect(teacher.connections).toHaveLength(1);
        expect(teacherConn.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'v=0\r\nlive-offer' }]);
        expect(teacherConn.iceCandidates).toEqual([]);
        expect(teacher.sent).toHaveLength(1);
        expectAllSentValid(teacher.sent);

        await student.engine.join();
        const studentConn = student.connections[0]!;
        studentConn.fireNegotiationNeeded();
        await flushMicrotasks();
        const studentCallId = student.sent[0]!.payload.callId;

        await student.engine.handleMessage({
            event: 'call:answer',
            payload: { from: 'student-1', callId: studentCallId, sdp: 'v=0\r\nself-answer' },
        });
        await student.engine.handleMessage({
            event: 'call:answer',
            payload: { from: 'teacher-1', callId: 'wrong-call-id', sdp: 'v=0\r\nwrong-id' },
        });

        expect(studentConn.remoteDescriptions).toEqual([]);
        expectAllSentValid(student.sent);
    });

    it('impolite teacher ignores a colliding offer while making its own; polite student accepts a colliding offer and answers', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');
        await teacher.engine.start();
        const teacherConn = teacher.connections[0]!;

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-collide', sdp: 'v=0\r\ninitial-offer' },
        });
        expect(teacher.sent).toHaveLength(1);

        let releaseTeacherOffer!: () => void;
        teacherConn.setOnSetLocalDescription(
            () =>
                new Promise<void>((resolve) => {
                    releaseTeacherOffer = resolve;
                }),
        );
        teacherConn.setOnAddIceCandidate(async () => {
            throw new Error('stale ufrag');
        });

        teacherConn.fireNegotiationNeeded();

        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-collide', sdp: 'v=0\r\ncolliding-student-offer' },
        });
        await expect(
            teacher.engine.handleMessage({
                event: 'call:ice',
                payload: {
                    from: 'student-1',
                    callId: 'call-collide',
                    candidate: { candidate: 'candidate:9 1 udp 1 1.2.3.4 5009 typ host', sdpMid: '0' },
                },
            }),
        ).resolves.toBeUndefined();

        expect(teacherConn.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'v=0\r\ninitial-offer' }]);
        expect(teacher.sent).toHaveLength(1);

        releaseTeacherOffer();
        await flushMicrotasks();

        expect(teacher.sent).toEqual([
            {
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: 'call-collide', sdp: 'v=0\r\nanswer-1' },
            },
            {
                event: 'call:offer',
                payload: { from: 'teacher-1', callId: 'call-collide', sdp: 'v=0\r\noffer-1' },
            },
        ]);
        await teacher.engine.handleMessage({
            event: 'call:answer',
            payload: { from: 'student-1', callId: 'call-collide', sdp: 'v=0\r\nstudent-answer' },
        });
        await expect(
            teacher.engine.handleMessage({
                event: 'call:ice',
                payload: {
                    from: 'student-1',
                    callId: 'call-collide',
                    candidate: { candidate: 'candidate:10 1 udp 1 1.2.3.4 5010 typ host', sdpMid: '0' },
                },
            }),
        ).rejects.toThrow('stale ufrag');
        expectAllSentValid(teacher.sent);

        const student = createEngine('student');
        await student.engine.join();
        const studentConn = student.connections[0]!;
        studentConn.fireNegotiationNeeded();
        await flushMicrotasks();

        const studentCallId = student.sent[0]!.payload.callId;
        expect(studentConn.pc.signalingState).toBe('have-local-offer');

        await student.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'teacher-1', callId: studentCallId, sdp: 'v=0\r\ncolliding-teacher-offer' },
        });

        expect(studentConn.remoteDescriptions).toEqual([{ type: 'offer', sdp: 'v=0\r\ncolliding-teacher-offer' }]);
        expect(studentConn.pc.signalingState).toBe('stable');
        expect(student.sent).toEqual([
            {
                event: 'call:offer',
                payload: { from: 'student-1', callId: studentCallId, sdp: 'v=0\r\noffer-1' },
            },
            {
                event: 'call:answer',
                payload: { from: 'student-1', callId: studentCallId, sdp: 'v=0\r\nanswer-1' },
            },
        ]);
        expectAllSentValid(student.sent);
    });

    it('normalizes a browser candidate to the strict wire shape, sends end:true for null or blank, drops one without mid/mline', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');
        await student.engine.join();
        const conn = student.connections[0]!;

        const browserLike = {
            candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            usernameFragment: 'ufrag1',
            foundation: '1',
            address: '192.0.2.1',
            port: 5000,
            protocol: 'udp',
        } as RTCIceCandidateInit;

        conn.fireIceCandidate(browserLike);
        conn.fireIceCandidate({
            candidate: 'candidate:2 1 udp 100 192.0.2.2 5001 typ host',
            sdpMid: null,
            sdpMLineIndex: 0,
            usernameFragment: null,
        });
        conn.fireIceCandidate(null);
        conn.fireIceCandidate({ candidate: '', sdpMid: '0', sdpMLineIndex: 0 });
        conn.fireIceCandidate({ candidate: '   ', sdpMid: '0', sdpMLineIndex: 0 });
        conn.fireIceCandidate({
            candidate: 'candidate:3 1 udp 100 192.0.2.3 5002 typ host',
            sdpMid: null,
            sdpMLineIndex: null,
        });
        conn.fireIceCandidate({
            candidate: 'candidate:4 1 udp 100 192.0.2.4 5003 typ host',
            sdpMid: '  ',
        });
        await flushMicrotasks();

        expect(student.sent).toHaveLength(5);
        const callId = student.sent[0]!.payload.callId;
        expect(student.sent).toEqual([
            {
                event: 'call:ice',
                payload: {
                    from: 'student-1',
                    callId,
                    candidate: {
                        candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 5000 typ host',
                        sdpMid: '0',
                        sdpMLineIndex: 0,
                        usernameFragment: 'ufrag1',
                    },
                },
            },
            {
                event: 'call:ice',
                payload: {
                    from: 'student-1',
                    callId,
                    candidate: {
                        candidate: 'candidate:2 1 udp 100 192.0.2.2 5001 typ host',
                        sdpMLineIndex: 0,
                    },
                },
            },
            { event: 'call:ice', payload: { from: 'student-1', callId, end: true } },
            { event: 'call:ice', payload: { from: 'student-1', callId, end: true } },
            { event: 'call:ice', payload: { from: 'student-1', callId, end: true } },
        ]);
        expectAllSentValid(student.sent);
    });

    it('buffers remote candidates, including end:true as null, until remoteDescription is set and flushes them in order', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');
        await student.engine.join();
        const conn = student.connections[0]!;
        conn.fireNegotiationNeeded();
        await flushMicrotasks();

        const callId = student.sent[0]!.payload.callId;
        const first = { candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 };
        const second = { candidate: 'candidate:2 1 udp 1 192.0.2.2 5001 typ host', sdpMid: '1', sdpMLineIndex: 1 };
        const third = { candidate: 'candidate:3 1 udp 1 192.0.2.3 5002 typ host', sdpMid: '0', sdpMLineIndex: 0 };

        await student.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId, candidate: first },
        });
        await student.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId, candidate: second },
        });
        await student.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId, end: true },
        });

        expect(conn.iceCandidates).toEqual([]);

        await student.engine.handleMessage({
            event: 'call:answer',
            payload: { from: 'teacher-1', callId, sdp: 'v=0\r\nteacher-answer' },
        });

        expect(conn.iceCandidates).toEqual([first, second, null]);
        expect(conn.operations).toEqual([
            'addTransceiver:audio:handlers=attached',
            'addTransceiver:video:handlers=attached',
            'setLocalDescription',
            'setRemoteDescription:answer',
            `addIceCandidate:${first.candidate}`,
            `addIceCandidate:${second.candidate}`,
            'addIceCandidate:end',
        ]);

        conn.setOnAddIceCandidate(async (candidate) => {
            if (candidate && candidate.candidate === third.candidate) {
                throw new Error('bad candidate');
            }
        });
        await expect(
            student.engine.handleMessage({
                event: 'call:ice',
                payload: { from: 'teacher-1', callId, candidate: third },
            }),
        ).rejects.toThrow('bad candidate');

        const fourth = { candidate: 'candidate:4 1 udp 1 192.0.2.4 5003 typ host', sdpMid: '0', sdpMLineIndex: 0 };
        await student.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId, candidate: fourth },
        });
        expect(conn.iceCandidates).toEqual([first, second, null, third, fourth]);
        expectAllSentValid(student.sent);
    });

    it('isolates a buffered addIceCandidate OperationError so remaining candidates, end:true and any answer still flush', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        const stale = {
            candidate: 'candidate:1 1 udp 1 192.0.2.1 5000 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            usernameFragment: 'stale-ufrag',
        };
        const fresh = {
            candidate: 'candidate:2 1 udp 1 192.0.2.2 5001 typ host',
            sdpMid: '0',
            sdpMLineIndex: 0,
            usernameFragment: 'fresh-ufrag',
        };
        const throwOnStale = async (candidate?: RTCIceCandidateInit | null) => {
            if (candidate?.usernameFragment === 'stale-ufrag') {
                throw new DOMException('Unknown ufrag', 'OperationError');
            }
        };

        const answerStudent = createEngine('student');
        await answerStudent.engine.join();
        const answerConn = answerStudent.connections[0]!;
        answerConn.fireNegotiationNeeded();
        await flushMicrotasks();
        const answerCallId = answerStudent.sent[0]!.payload.callId;

        await answerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: answerCallId, candidate: stale },
        });
        await answerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: answerCallId, candidate: fresh },
        });
        await answerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: answerCallId, end: true },
        });
        answerConn.setOnAddIceCandidate(throwOnStale);

        await expect(
            answerStudent.engine.handleMessage({
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: answerCallId, sdp: 'v=0\r\nteacher-answer' },
            }),
        ).resolves.toBeUndefined();

        expect(answerConn.iceCandidates).toEqual([stale, fresh, null]);
        expect(answerConn.pc.signalingState).toBe('stable');

        const offerStudent = createEngine('student');
        await offerStudent.engine.join();
        const offerConn = offerStudent.connections[0]!;
        offerConn.fireNegotiationNeeded();
        await flushMicrotasks();
        const offerCallId = offerStudent.sent[0]!.payload.callId;

        await offerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: offerCallId, candidate: stale },
        });
        await offerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: offerCallId, candidate: fresh },
        });
        await offerStudent.engine.handleMessage({
            event: 'call:ice',
            payload: { from: 'teacher-1', callId: offerCallId, end: true },
        });
        offerConn.setOnAddIceCandidate(throwOnStale);

        await expect(
            offerStudent.engine.handleMessage({
                event: 'call:offer',
                payload: { from: 'teacher-1', callId: offerCallId, sdp: 'v=0\r\nteacher-offer' },
            }),
        ).resolves.toBeUndefined();

        expect(offerConn.iceCandidates).toEqual([stale, fresh, null]);
        expect(offerConn.pc.signalingState).toBe('stable');
        expect(offerStudent.sent).toEqual([
            {
                event: 'call:offer',
                payload: { from: 'student-1', callId: offerCallId, sdp: 'v=0\r\noffer-1' },
            },
            {
                event: 'call:answer',
                payload: { from: 'student-1', callId: offerCallId, sdp: 'v=0\r\nanswer-1' },
            },
        ]);
        expectAllSentValid(offerStudent.sent);
    });

    it('retries an initial offer dropped by CallChannel CHANNEL_ERROR once the channel resubscribes', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        const { callChannel, channels } = createFakeCallChannelHarness();
        await callChannel.start();
        channels[0]!.status('SUBSCRIBED');

        const { createPeerConnection, connections } = createRecordingPeerConnectionFactory();
        const engine = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: callChannel,
            createPeerConnection,
        });

        await engine.join();
        const conn = connections[0]!;

        channels[0]!.status('CHANNEL_ERROR');
        conn.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(channels[0]!.send).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false));
        expect(channels).toHaveLength(2);
        channels[1]!.status('SUBSCRIBED');

        await engine.join();
        await vi.advanceTimersByTimeAsync(31_000);

        expect(channels[1]!.send).toHaveBeenCalledTimes(1);
        const broadcast = channels[1]!.send.mock.calls[0]?.[0] as {
            type: string;
            event: string;
            payload: CallMessage['payload'];
        };
        expect(broadcast.type).toBe('broadcast');
        expect(broadcast.event).toBe('call:offer');
        expect(parseCallMessage(broadcast.event, broadcast.payload, wireIds)).toEqual({
            event: 'call:offer',
            payload: {
                from: 'student-1',
                callId: broadcast.payload.callId,
                sdp: 'v=0\r\noffer-1',
            },
        });
        expectOnlyRefreshTimers();
        callChannel.stop();
    });

    it('enters a recoverable failed state, clears presence and closes the PC when offer sends keep failing, then allows join() to retry', async () => {
        vi.useFakeTimers();
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        let sendAvailable = false;
        let failedAttempts = 0;
        const sent: CallMessage[] = [];
        const presences: CallPresenceUpdate[] = [];
        const channel: CallSignalingChannel = {
            send: async (message) => {
                if (!sendAvailable) {
                    failedAttempts += 1;
                    if (failedAttempts === 1) {
                        throw new Error('channel offline');
                    }
                    return false;
                }
                sent.push(message);
                return true;
            },
            setPresence: (presence) => {
                presences.push(presence);
            },
        };
        const { createPeerConnection, connections } = createRecordingPeerConnectionFactory();
        const snapshots: CallEngineSnapshot[] = [];
        const engine = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel,
            createPeerConnection,
            onChange: (snapshot) => snapshots.push(snapshot),
        });

        await engine.join();
        const firstConn = connections[0]!;
        firstConn.fireNegotiationNeeded();
        await vi.advanceTimersByTimeAsync(31_000);

        expect(sent).toEqual([]);
        expect(firstConn.isClosed()).toBe(true);
        expect(presences).toEqual([
            { inCall: true, muted: true, cameraOff: true },
            { inCall: false, muted: true, cameraOff: true },
        ]);
        expect(engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(vi.getTimerCount()).toBe(0);

        sendAvailable = true;
        await engine.join();
        expect(connections).toHaveLength(2);
        connections[1]!.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(sent).toHaveLength(1);
        expect(sent[0]!.event).toBe('call:offer');
        expect(snapshots.map((s) => s.state)).toEqual([
            { status: 'starting' },
            { status: 'connecting' },
            { status: 'failed', reason: 'connection' },
            { status: 'starting' },
            { status: 'connecting' },
        ]);
        expect(presences.at(-1)).toEqual({ inCall: true, muted: true, cameraOff: true });
        expectOnlyRefreshTimers();
        expectAllSentValid(sent);
    });

    it('retries a failed call:answer send and cancels pending offer retries once an answer arrives', async () => {
        vi.useFakeTimers();
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        let failAnswerSends = 1;
        const teacherSent: CallMessage[] = [];
        const teacherChannel: CallSignalingChannel = {
            send: async (message) => {
                if (message.event === 'call:answer' && failAnswerSends > 0) {
                    failAnswerSends -= 1;
                    return false;
                }
                teacherSent.push(message);
                return true;
            },
            setPresence: () => undefined,
        };
        const teacherPcFactory = createRecordingPeerConnectionFactory();
        const teacher = new CallPeerEngine({
            role: 'teacher',
            selfId: 'teacher-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: teacherChannel,
            createPeerConnection: teacherPcFactory.createPeerConnection,
        });

        await teacher.start();
        await teacher.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-ans-retry', sdp: 'v=0\r\nstudent-offer' },
        });
        expect(teacherSent).toEqual([]);

        await vi.advanceTimersByTimeAsync(1_000);
        expect(teacherSent).toEqual([
            {
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: 'call-ans-retry', sdp: 'v=0\r\nanswer-1' },
            },
        ]);
        expectOnlyRefreshTimers();
        expectAllSentValid(teacherSent);

        let sentCallId = '';
        const spySend = vi.fn(async (message: CallMessage) => {
            sentCallId = message.payload.callId;
            return false;
        });
        const studentChannel: CallSignalingChannel = {
            send: spySend,
            setPresence: () => undefined,
        };
        const studentPcFactory = createRecordingPeerConnectionFactory();
        const student = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: studentChannel,
            createPeerConnection: studentPcFactory.createPeerConnection,
        });

        await student.join();
        const studentConn = studentPcFactory.connections[0]!;
        studentConn.fireNegotiationNeeded();
        await flushMicrotasks();
        expect(spySend).toHaveBeenCalledTimes(1);

        await student.handleMessage({
            event: 'call:answer',
            payload: { from: 'teacher-1', callId: sentCallId, sdp: 'v=0\r\nteacher-answer' },
        });
        await vi.advanceTimersByTimeAsync(31_000);

        expect(spySend).toHaveBeenCalledTimes(1);
        expect(student.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(studentConn.isClosed()).toBe(false);
        expectOnlyRefreshTimers(2);
    });

    it('retries an initial offer with the updated SDP after ICE gathering mutates pending localDescription during CallChannel CHANNEL_ERROR', async () => {
        vi.useFakeTimers();
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        const { callChannel, channels } = createFakeCallChannelHarness();
        await callChannel.start();
        channels[0]!.status('SUBSCRIBED');

        const { createPeerConnection, connections } = createRecordingPeerConnectionFactory();
        const engine = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: callChannel,
            createPeerConnection,
        });

        await engine.join();
        const conn = connections[0]!;

        channels[0]!.status('CHANNEL_ERROR');
        conn.fireNegotiationNeeded();
        await flushMicrotasks();

        const candidateAttr = 'candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host';
        await vi.advanceTimersByTimeAsync(10);
        conn.appendLocalSdpLine(`a=${candidateAttr}`);
        conn.fireIceCandidate({ candidate: candidateAttr, sdpMid: '0' });
        await flushMicrotasks();

        await vi.advanceTimersByTimeAsync(rejoinDelayMs(0, false) - 10);
        expect(channels).toHaveLength(2);
        channels[1]!.status('SUBSCRIBED');

        await engine.join();
        await vi.advanceTimersByTimeAsync(31_000);

        expect(channels[1]!.send).toHaveBeenCalledTimes(1);
        const broadcast = channels[1]!.send.mock.calls[0]?.[0] as {
            type: string;
            event: string;
            payload: CallMessage['payload'];
        };
        expect(broadcast.type).toBe('broadcast');
        expect(broadcast.event).toBe('call:offer');
        expect(parseCallMessage(broadcast.event, broadcast.payload, wireIds)).toEqual({
            event: 'call:offer',
            payload: {
                from: 'student-1',
                callId: broadcast.payload.callId,
                sdp: `v=0\r\noffer-1\r\na=${candidateAttr}`,
            },
        });
        expectOnlyRefreshTimers();
        callChannel.stop();
    });

    it('enters recoverable failure when offer retries keep failing after ICE gathering mutates localDescription, and still retries answers or cancels superseded retries', async () => {
        vi.useFakeTimers();
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));

        const candidateAttr = 'candidate:1 1 UDP 2122260223 192.0.2.1 54400 typ host';
        const presences: CallPresenceUpdate[] = [];
        const studentSend = vi.fn(async (_message: CallMessage) => false);
        const studentPcFactory = createRecordingPeerConnectionFactory();
        const student = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: {
                send: studentSend,
                setPresence: (presence) => presences.push(presence),
            },
            createPeerConnection: studentPcFactory.createPeerConnection,
        });

        await student.join();
        const firstConn = studentPcFactory.connections[0]!;
        firstConn.fireNegotiationNeeded();
        await flushMicrotasks();

        await vi.advanceTimersByTimeAsync(10);
        firstConn.appendLocalSdpLine(`a=${candidateAttr}`);
        firstConn.fireIceCandidate({ candidate: candidateAttr, sdpMid: '0' });
        await vi.advanceTimersByTimeAsync(31_000);

        expect(studentSend.mock.calls.filter(([msg]) => msg.event === 'call:offer')).toHaveLength(6);
        expect(firstConn.isClosed()).toBe(true);
        expect(presences).toEqual([
            { inCall: true, muted: true, cameraOff: true },
            { inCall: false, muted: true, cameraOff: true },
        ]);
        expect(student.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(vi.getTimerCount()).toBe(0);

        let failAnswer = true;
        const teacherSent: CallMessage[] = [];
        const teacherPcFactory = createRecordingPeerConnectionFactory();
        const teacher = new CallPeerEngine({
            role: 'teacher',
            selfId: 'teacher-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: {
                send: async (message) => {
                    if (message.event === 'call:answer' && failAnswer) {
                        failAnswer = false;
                        return false;
                    }
                    teacherSent.push(message);
                    return true;
                },
                setPresence: () => undefined,
            },
            createPeerConnection: teacherPcFactory.createPeerConnection,
        });

        await teacher.start();
        const teacherConn = teacherPcFactory.connections[0]!;
        await teacher.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-ans-sdp', sdp: 'v=0\r\nstudent-offer' },
        });
        await vi.advanceTimersByTimeAsync(10);
        teacherConn.appendLocalSdpLine(`a=${candidateAttr}`);
        await vi.advanceTimersByTimeAsync(1_000);

        expect(teacherSent).toEqual([
            {
                event: 'call:answer',
                payload: { from: 'teacher-1', callId: 'call-ans-sdp', sdp: `v=0\r\nanswer-1\r\na=${candidateAttr}` },
            },
        ]);
        expectOnlyRefreshTimers();
        expectAllSentValid(teacherSent);

        let activeCallId = '';
        const cancelSpySend = vi.fn(async (message: CallMessage) => {
            if (message.event === 'call:offer') {
                activeCallId = message.payload.callId;
            }
            return false;
        });
        const cancelPcFactory = createRecordingPeerConnectionFactory();
        const cancelStudent = new CallPeerEngine({
            role: 'student',
            selfId: 'student-1',
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: { send: cancelSpySend, setPresence: () => undefined },
            createPeerConnection: cancelPcFactory.createPeerConnection,
        });

        await cancelStudent.join();
        const cancelConn = cancelPcFactory.connections[0]!;
        cancelConn.fireNegotiationNeeded();
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(10);
        cancelConn.appendLocalSdpLine(`a=${candidateAttr}`);

        await cancelStudent.handleMessage({
            event: 'call:answer',
            payload: { from: 'teacher-1', callId: activeCallId, sdp: 'v=0\r\nteacher-answer' },
        });
        await vi.advanceTimersByTimeAsync(31_000);

        expect(cancelSpySend.mock.calls.filter(([msg]) => msg.event === 'call:offer')).toHaveLength(1);
        expect(cancelStudent.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(cancelConn.isClosed()).toBe(false);
        expectOnlyRefreshTimers(2);
    });

    it('adopts event.streams[0] on ontrack and only emits when the stream identity changes', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const conn = student.connections[0]!;
        const streamA = createFakeMediaStream('remote-a').stream;
        const streamB = createFakeMediaStream('remote-b').stream;
        const audioTrack = createFakeTrack('audio', 'a1');
        const videoTrack = createFakeTrack('video', 'v1');
        const beforeSnapshots = student.snapshots.length;

        conn.fireTrack({ track: audioTrack, streams: [streamA] });
        expect(student.engine.getSnapshot().remoteStream).toBe(streamA);
        expect(student.snapshots).toHaveLength(beforeSnapshots + 1);
        expect(student.snapshots.at(-1)?.remoteStream).toBe(streamA);
        expect(student.createMediaStream).not.toHaveBeenCalled();

        conn.fireTrack({ track: videoTrack, streams: [streamA] });
        expect(student.engine.getSnapshot().remoteStream).toBe(streamA);
        expect(student.snapshots).toHaveLength(beforeSnapshots + 1);

        conn.fireTrack({ track: videoTrack, streams: [streamB] });
        expect(student.engine.getSnapshot().remoteStream).toBe(streamB);
        expect(student.snapshots).toHaveLength(beforeSnapshots + 2);
        expect(student.snapshots.at(-1)?.remoteStream).toBe(streamB);
        expect(student.createMediaStream).not.toHaveBeenCalled();
    });

    it('collects stream-less tracks into one engine-owned stream created once and emits on each track', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const conn = student.connections[0]!;
        const audioTrack = createFakeTrack('audio', 'a1');
        const videoTrack = createFakeTrack('video', 'v1');
        const beforeSnapshots = student.snapshots.length;

        conn.fireTrack({ track: audioTrack, streams: [] });
        expect(student.createMediaStream).toHaveBeenCalledTimes(1);
        const owned = student.createdStreams[0]!;
        expect(student.engine.getSnapshot().remoteStream).toBe(owned.stream);
        expect(owned.tracks).toEqual([audioTrack]);
        expect(student.snapshots).toHaveLength(beforeSnapshots + 1);

        conn.fireTrack({ track: videoTrack, streams: [] });
        expect(student.createMediaStream).toHaveBeenCalledTimes(1);
        expect(student.engine.getSnapshot().remoteStream).toBe(owned.stream);
        expect(owned.tracks).toEqual([audioTrack, videoTrack]);
        expect(student.snapshots).toHaveLength(beforeSnapshots + 2);
    });

    it('ignores ontrack from a failed or stale peer connection', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const firstConn = student.connections[0]!;
        const retainedOnTrack = firstConn.pc.ontrack as ((event: PeerConnectionTrackEventLike) => void) | null;
        expect(retainedOnTrack).toBeTypeOf('function');

        firstConn.setOnSetLocalDescription(async () => {
            throw new Error('local description failed');
        });
        firstConn.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(student.engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(firstConn.pc.ontrack).toBeNull();
        const afterFailSnapshots = student.snapshots.length;
        const staleStream = createFakeMediaStream('stale').stream;
        const staleTrack = createFakeTrack('audio', 'stale-a');

        firstConn.fireTrack({ track: staleTrack, streams: [staleStream] });
        retainedOnTrack?.({ track: staleTrack, streams: [staleStream] });
        retainedOnTrack?.({ track: staleTrack, streams: [] });

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'failed', reason: 'connection' },
            remoteStream: null,
            relay: false,
        });
        expect(student.snapshots).toHaveLength(afterFailSnapshots);
        expect(student.createMediaStream).not.toHaveBeenCalled();

        await student.engine.join();
        const afterRetrySnapshots = student.snapshots.length;
        retainedOnTrack?.({ track: staleTrack, streams: [staleStream] });
        retainedOnTrack?.({ track: staleTrack, streams: [] });

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'connecting' },
            remoteStream: null,
            relay: false,
        });
        expect(student.snapshots).toHaveLength(afterRetrySnapshots);
        expect(student.createMediaStream).not.toHaveBeenCalled();
    });

    it.each<RTCIceConnectionState>(['connected', 'completed'])(
        'transitions from connecting to connected on iceConnectionState %s without duplicating connected -> completed',
        async (initialConnectedState) => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
            const student = createEngine('student');

            await student.engine.join();
            const conn = student.connections[0]!;

            conn.fireIceConnectionState('checking');
            expect(student.engine.getSnapshot().state).toEqual({ status: 'connecting' });

            conn.fireIceConnectionState(initialConnectedState);
            await flushMicrotasks();

            expect(student.snapshots.map((s) => s.state)).toEqual([
                { status: 'starting' },
                { status: 'connecting' },
                { status: 'connected' },
            ]);
            expect(conn.getStatsCalls()).toBe(1);

            const nextState: RTCIceConnectionState = initialConnectedState === 'connected' ? 'completed' : 'connected';
            conn.fireIceConnectionState(nextState);
            await flushMicrotasks();

            expect(student.snapshots.map((s) => s.state)).toEqual([
                { status: 'starting' },
                { status: 'connecting' },
                { status: 'connected' },
            ]);
            expect(conn.getStatsCalls()).toBe(1);
        },
    );

    it('ignores iceConnectionState connected while ringing, failed, or on a stale peer connection', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const teacher = createEngine('teacher');

        await teacher.engine.start();
        const teacherConn = teacher.connections[0]!;
        teacherConn.fireIceConnectionState('connected');
        await flushMicrotasks();

        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'ringing' });
        expect(teacherConn.getStatsCalls()).toBe(0);

        const student = createEngine('student');
        await student.engine.join();
        const firstConn = student.connections[0]!;
        const retainedOnIce = firstConn.pc.oniceconnectionstatechange as (() => void) | null;
        expect(retainedOnIce).toBeTypeOf('function');

        firstConn.setOnSetLocalDescription(async () => {
            throw new Error('local description failed');
        });
        firstConn.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(student.engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(firstConn.pc.oniceconnectionstatechange).toBeNull();
        const afterFailSnapshots = student.snapshots.length;

        firstConn.setIceConnectionState('connected');
        retainedOnIce?.();
        await flushMicrotasks();

        expect(student.engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(student.snapshots).toHaveLength(afterFailSnapshots);
        expect(firstConn.getStatsCalls()).toBe(0);

        await student.engine.join();
        const afterRetrySnapshots = student.snapshots.length;
        retainedOnIce?.();
        await flushMicrotasks();

        expect(student.engine.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(student.snapshots).toHaveLength(afterRetrySnapshots);
        expect(firstConn.getStatsCalls()).toBe(0);
    });

    it.each<[string, boolean, ReadonlyMap<string, unknown>]>([
        [
            'transport.selectedCandidatePairId with local relay',
            true,
            new Map<string, unknown>([
                ['t1', { type: 'transport', selectedCandidatePairId: 'pair-1' }],
                ['pair-1', { type: 'candidate-pair', localCandidateId: 'lc-1', remoteCandidateId: 'rc-1' }],
                ['lc-1', { type: 'local-candidate', candidateType: 'relay' }],
                ['rc-1', { type: 'remote-candidate', candidateType: 'host' }],
            ]),
        ],
        [
            'transport.selectedCandidatePairId with remote relay',
            true,
            new Map<string, unknown>([
                ['t1', { type: 'transport', selectedCandidatePairId: 'pair-1' }],
                ['pair-1', { type: 'candidate-pair', localCandidateId: 'lc-1', remoteCandidateId: 'rc-1' }],
                ['lc-1', { type: 'local-candidate', candidateType: 'srflx' }],
                ['rc-1', { type: 'remote-candidate', candidateType: 'relay' }],
            ]),
        ],
        [
            'transport.selectedCandidatePairId pointing to host ignores an unselected relay pair',
            false,
            new Map<string, unknown>([
                ['t1', { type: 'transport', selectedCandidatePairId: 'pair-host' }],
                ['pair-host', { type: 'candidate-pair', localCandidateId: 'lc-h', remoteCandidateId: 'rc-h' }],
                [
                    'pair-relay',
                    {
                        type: 'candidate-pair',
                        nominated: true,
                        state: 'succeeded',
                        localCandidateId: 'lc-r',
                        remoteCandidateId: 'rc-h',
                    },
                ],
                ['lc-h', { type: 'local-candidate', candidateType: 'host' }],
                ['rc-h', { type: 'remote-candidate', candidateType: 'srflx' }],
                ['lc-r', { type: 'local-candidate', candidateType: 'relay' }],
            ]),
        ],
        [
            'selected candidate-pair fallback without transport',
            true,
            new Map<string, unknown>([
                [
                    'pair-1',
                    {
                        type: 'candidate-pair',
                        selected: true,
                        localCandidateId: 'lc-1',
                        remoteCandidateId: 'rc-1',
                    },
                ],
                ['lc-1', { type: 'local-candidate', candidateType: 'relay' }],
                ['rc-1', { type: 'remote-candidate', candidateType: 'host' }],
            ]),
        ],
        [
            'nominated and succeeded candidate-pair fallback without transport or selected',
            true,
            new Map<string, unknown>([
                [
                    'pair-1',
                    {
                        type: 'candidate-pair',
                        nominated: true,
                        state: 'succeeded',
                        localCandidateId: 'lc-1',
                        remoteCandidateId: 'rc-1',
                    },
                ],
                ['lc-1', { type: 'local-candidate', candidateType: 'host' }],
                ['rc-1', { type: 'remote-candidate', candidateType: 'relay' }],
            ]),
        ],
        [
            'host and srflx candidates only',
            false,
            new Map<string, unknown>([
                ['t1', { type: 'transport', selectedCandidatePairId: 'pair-1' }],
                ['pair-1', { type: 'candidate-pair', localCandidateId: 'lc-1', remoteCandidateId: 'rc-1' }],
                ['lc-1', { type: 'local-candidate', candidateType: 'host' }],
                ['rc-1', { type: 'remote-candidate', candidateType: 'srflx' }],
            ]),
        ],
        ['empty stats report', false, new Map<string, unknown>()],
    ])('detects %s -> relay=%s', async (_label, expectedRelay, stats) => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const conn = student.connections[0]!;
        conn.setStats(stats);

        conn.fireIceConnectionState('connected');
        await flushMicrotasks();

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: null,
            relay: expectedRelay,
        });
        if (expectedRelay) {
            expect(student.snapshots.map((s) => [s.state.status, s.relay])).toEqual([
                ['starting', false],
                ['connecting', false],
                ['connected', false],
                ['connected', true],
            ]);
        } else {
            expect(student.snapshots.map((s) => [s.state.status, s.relay])).toEqual([
                ['starting', false],
                ['connecting', false],
                ['connected', false],
            ]);
        }
    });

    it('keeps relay false and state connected when getStats rejects', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const student = createEngine('student');

        await student.engine.join();
        const conn = student.connections[0]!;
        conn.setStats(async () => {
            throw new Error('stats unavailable');
        });

        conn.fireIceConnectionState('connected');
        await flushMicrotasks();

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: null,
            relay: false,
        });
        expect(student.snapshots.map((s) => s.state)).toEqual([
            { status: 'starting' },
            { status: 'connecting' },
            { status: 'connected' },
        ]);
    });

    it('ignores a getStats resolution when the PC fails or is replaced before it settles', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const relayStats = new Map<string, unknown>([
            ['t1', { type: 'transport', selectedCandidatePairId: 'pair-1' }],
            ['pair-1', { type: 'candidate-pair', localCandidateId: 'lc-1', remoteCandidateId: 'rc-1' }],
            ['lc-1', { type: 'local-candidate', candidateType: 'relay' }],
            ['rc-1', { type: 'remote-candidate', candidateType: 'host' }],
        ]);

        const failedStudent = createEngine('student');
        await failedStudent.engine.join();
        const failingConn = failedStudent.connections[0]!;
        let resolveFailedStats!: (stats: ReadonlyMap<string, unknown>) => void;
        failingConn.setStats(
            () =>
                new Promise((resolve) => {
                    resolveFailedStats = resolve;
                }),
        );
        failingConn.fireIceConnectionState('connected');
        expect(failedStudent.engine.getSnapshot().state).toEqual({ status: 'connected' });

        failingConn.setOnSetLocalDescription(async () => {
            throw new Error('boom');
        });
        failingConn.fireNegotiationNeeded();
        await flushMicrotasks();
        expect(failedStudent.engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });

        const snapshotsAfterFail = failedStudent.snapshots.length;
        resolveFailedStats(relayStats);
        await flushMicrotasks();

        expect(failedStudent.engine.getSnapshot()).toEqual({
            state: { status: 'failed', reason: 'connection' },
            remoteStream: null,
            relay: false,
        });
        expect(failedStudent.snapshots).toHaveLength(snapshotsAfterFail);

        const replacedStudent = createEngine('student');
        await replacedStudent.engine.join();
        const oldConn = replacedStudent.connections[0]!;
        let resolveOldStats!: (stats: ReadonlyMap<string, unknown>) => void;
        oldConn.setStats(
            () =>
                new Promise((resolve) => {
                    resolveOldStats = resolve;
                }),
        );
        oldConn.fireIceConnectionState('connected');
        oldConn.setOnSetLocalDescription(async () => {
            throw new Error('boom');
        });
        oldConn.fireNegotiationNeeded();
        await flushMicrotasks();

        await replacedStudent.engine.join();
        const newConn = replacedStudent.connections[1]!;
        newConn.fireIceConnectionState('connected');
        await flushMicrotasks();
        expect(replacedStudent.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: null,
            relay: false,
        });

        const snapshotsBeforeOldResolve = replacedStudent.snapshots.length;
        resolveOldStats(relayStats);
        await flushMicrotasks();

        expect(replacedStudent.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: null,
            relay: false,
        });
        expect(replacedStudent.snapshots).toHaveLength(snapshotsBeforeOldResolve);
    });

    it('clears remoteStream, owned stream and relay on failure and lets a teacher connect after adopting callId', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(turnAnswer));
        const relayStats = new Map<string, unknown>([
            ['t1', { type: 'transport', selectedCandidatePairId: 'pair-1' }],
            ['pair-1', { type: 'candidate-pair', localCandidateId: 'lc-1', remoteCandidateId: 'rc-1' }],
            ['lc-1', { type: 'local-candidate', candidateType: 'relay' }],
            ['rc-1', { type: 'remote-candidate', candidateType: 'host' }],
        ]);

        const teacher = createEngine('teacher');
        await teacher.engine.start();
        const teacherConn = teacher.connections[0]!;
        teacherConn.setStats(relayStats);
        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-teacher-connect', sdp: 'v=0\r\nstudent-offer' },
        });
        const track1 = createFakeTrack('audio', 't-a1');
        teacherConn.fireTrack({ track: track1, streams: [] });
        teacherConn.fireIceConnectionState('connected');
        await flushMicrotasks();

        expect(teacher.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: teacher.createdStreams[0]!.stream,
            relay: true,
        });

        const student = createEngine('student');
        await student.engine.join();
        const firstConn = student.connections[0]!;
        firstConn.setStats(relayStats);
        firstConn.fireTrack({ track: createFakeTrack('audio', 's-a1'), streams: [] });
        firstConn.fireIceConnectionState('connected');
        await flushMicrotasks();

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'connected' },
            remoteStream: student.createdStreams[0]!.stream,
            relay: true,
        });

        firstConn.setOnSetLocalDescription(async () => {
            throw new Error('boom');
        });
        firstConn.fireNegotiationNeeded();
        await flushMicrotasks();

        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'failed', reason: 'connection' },
            remoteStream: null,
            relay: false,
        });

        await student.engine.join();
        const secondConn = student.connections[1]!;
        const retryTrack = createFakeTrack('audio', 's-a2');
        secondConn.fireTrack({ track: retryTrack, streams: [] });

        expect(student.createMediaStream).toHaveBeenCalledTimes(2);
        expect(student.engine.getSnapshot()).toEqual({
            state: { status: 'connecting' },
            remoteStream: student.createdStreams[1]!.stream,
            relay: false,
        });
        expect(student.createdStreams[1]!.tracks).toEqual([retryTrack]);
    });

    it('leave() before a call stops a pre-handed stream and sends nothing', async () => {
        const { engine, sent, presences, snapshots } = createEngine('student');
        const tracks = [createFakeTrack('audio', 'mic'), createFakeTrack('video', 'cam')];
        await engine.setLocalStream(createLocalStream('local', ...tracks));

        engine.leave();

        for (const track of tracks) {
            expect(track.stop).toHaveBeenCalledTimes(1);
        }
        expect(sent).toEqual([]);
        expect(presences).toEqual([]);
        expect(snapshots).toEqual([]);
        expect(engine.getSnapshot().state).toEqual({ status: 'idle' });
    });

    it('leave() and end() send call:hangup with the live callId, stop every track and clear every timer', async () => {
        vi.useFakeTimers();
        const fetchIce = vi.fn<FetchCallIceFn>().mockResolvedValue({ ok: true, ...turnAnswer });
        const student = createEngine('student', fetchIce);
        const tracks = [createFakeTrack('audio', 'mic'), createFakeTrack('video', 'cam')];
        await student.engine.setLocalStream(createLocalStream('local', ...tracks));
        await student.engine.join();
        const studentConn = student.connections[0]!;
        studentConn.fireNegotiationNeeded();
        await flushMicrotasks();
        const callId = student.sent[0]!.payload.callId;
        studentConn.fireIceConnectionState('connected');

        student.engine.end();
        expect(student.engine.getSnapshot().state).toEqual({ status: 'connected' });
        expect(tracks[0]!.stop).not.toHaveBeenCalled();

        student.engine.leave();

        expect(student.sent.at(-1)).toEqual({
            event: 'call:hangup',
            payload: { from: 'student-1', callId, reason: 'left' },
        });
        expectAllSentValid(student.sent);
        expect(student.engine.getSnapshot()).toEqual({ state: { status: 'ended' }, remoteStream: null, relay: false });
        expect(studentConn.isClosed()).toBe(true);
        expect(student.presences.at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
        for (const track of tracks) {
            expect(track.stop).toHaveBeenCalledTimes(1);
        }
        expect(vi.getTimerCount()).toBe(0);

        student.engine.leave();
        expect(student.sent.filter((msg) => msg.event === 'call:hangup')).toHaveLength(1);

        const teacher = createEngine('teacher', fetchIce);
        await teacher.engine.start();
        teacher.engine.end();

        expect(teacher.sent).toEqual([]);
        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'ended' });
        expect(teacher.connections[0]!.isClosed()).toBe(true);
        expect(teacher.presences.at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
        expect(vi.getTimerCount()).toBe(0);
    });

    it('leave() during call-ice aborts the fetch and ends without creating a PC', async () => {
        const fetchIce = vi.fn<FetchCallIceFn>(
            (_request, options) =>
                new Promise<CallIceResult>((_resolve, reject) => {
                    options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
                }),
        );
        const { engine, sent, createPeerConnection } = createEngine('student', fetchIce);

        const joining = engine.join();
        await flushMicrotasks();
        engine.leave();
        await joining;

        expect(fetchIce.mock.calls[0]![1]!.signal!.aborted).toBe(true);
        expect(engine.getSnapshot().state).toEqual({ status: 'ended' });
        expect(createPeerConnection).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
    });
});

describe('CallPeerEngine ICE recovery', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(turnAnswer));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const connectedStudent = async () => {
        const student = createEngine('student');
        await student.engine.join();
        const conn = student.connections[0]!;
        conn.fireIceConnectionState('connected');
        return { ...student, conn };
    };

    it('restarts ICE immediately and emits reconnecting just once for repeated failures', async () => {
        const { conn, engine, snapshots } = await connectedStudent();

        conn.fireIceConnectionState('failed');
        expect(conn.getRestartIceCalls()).toBe(1);
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });

        conn.fireIceConnectionState('checking');
        conn.fireIceConnectionState('failed');
        conn.fireIceConnectionState('disconnected');
        vi.advanceTimersByTime(3_000);
        expect(conn.getRestartIceCalls()).toBe(1);
        expect(snapshots.filter((s) => s.state.status === 'reconnecting')).toHaveLength(1);
    });

    it('ignores drops while ringing and restarts on failed initial ICE checks after adopting the call', async () => {
        const { engine, connections } = createEngine('teacher');
        await engine.start();
        const conn = connections[0]!;
        conn.fireIceConnectionState('disconnected');
        conn.fireIceConnectionState('failed');
        expect(engine.getSnapshot().state).toEqual({ status: 'ringing' });
        expect(conn.getRestartIceCalls()).toBe(0);
        expectOnlyRefreshTimers();

        await engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-1', sdp: 'v=0\r\nstudent-offer' },
        });
        conn.fireIceConnectionState('disconnected');
        expect(engine.getSnapshot().state).toEqual({ status: 'connecting' });
        conn.fireIceConnectionState('failed');
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
        expect(conn.getRestartIceCalls()).toBe(1);
    });

    it('waits 3 s from the first disconnection before restarting ICE once', async () => {
        const { conn, engine } = await connectedStudent();
        conn.fireIceConnectionState('disconnected');
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
        vi.advanceTimersByTime(2_999);
        conn.fireIceConnectionState('disconnected');
        expect(conn.getRestartIceCalls()).toBe(0);
        vi.advanceTimersByTime(1);
        expect(conn.getRestartIceCalls()).toBe(1);
        conn.fireIceConnectionState('failed');
        expect(conn.getRestartIceCalls()).toBe(1);
    });

    it('skips the restart and deadline when ICE reconnects within 3 s', async () => {
        const { conn, engine } = await connectedStudent();
        conn.fireIceConnectionState('disconnected');
        vi.advanceTimersByTime(2_999);
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
        conn.fireIceConnectionState('connected');
        expectOnlyRefreshTimers();
        vi.advanceTimersByTime(35_000);
        expect(conn.getRestartIceCalls()).toBe(0);
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });
    });

    it('restarts immediately if a disconnection escalates to failure without extending the deadline', async () => {
        const { conn, engine } = await connectedStudent();
        conn.fireIceConnectionState('disconnected');
        vi.advanceTimersByTime(1_000);
        conn.fireIceConnectionState('failed');
        expect(conn.getRestartIceCalls()).toBe(1);
        vi.advanceTimersByTime(28_999);
        expect(conn.getRestartIceCalls()).toBe(1);
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
        vi.advanceTimersByTime(1);
        expect(engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
    });

    it('cancels the deadline on recovery and permits a fresh restart on the next drop', async () => {
        const { conn, engine } = await connectedStudent();
        conn.fireIceConnectionState('failed');
        vi.advanceTimersByTime(29_999);
        conn.fireIceConnectionState('completed');
        expectOnlyRefreshTimers();
        vi.advanceTimersByTime(31_000);
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });
        expect(conn.getStatsCalls()).toBe(2);

        conn.fireIceConnectionState('failed');
        expect(conn.getRestartIceCalls()).toBe(2);
        conn.fireIceConnectionState('connected');
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });
        expectOnlyRefreshTimers();
    });

    it('clears the recovery deadline if signaling retries run out first', async () => {
        const { conn, engine, channel } = await connectedStudent();
        vi.spyOn(channel, 'send').mockResolvedValue(false);
        conn.fireIceConnectionState('failed');
        expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
        conn.fireNegotiationNeeded();
        await vi.advanceTimersByTimeAsync(15_500);
        expect(engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['failed', 'disconnected'] as const)(
        'fails 30 s after ICE becomes %s and allows rejoining',
        async (drop) => {
            const { conn, engine, presences, connections } = await connectedStudent();

            conn.fireIceConnectionState(drop);
            vi.advanceTimersByTime(29_999);
            expect(engine.getSnapshot().state).toEqual({ status: 'reconnecting' });
            expect(conn.isClosed()).toBe(false);
            expect(conn.getRestartIceCalls()).toBe(1);

            vi.advanceTimersByTime(1);
            expect(engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
            expect(conn.isClosed()).toBe(true);
            expect(presences.at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
            expect(vi.getTimerCount()).toBe(0);

            await engine.join();
            expect(engine.getSnapshot().state).toEqual({ status: 'connecting' });
            expect(connections).toHaveLength(2);
        },
    );
});

describe('CallPeerEngine ICE credential refresh', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    const turnServers = (credential: string): RTCIceServer[] => [
        { urls: 'turn:turn.cloudflare.com:3478?transport=udp', username: `user-${credential}`, credential },
    ];
    const turnIce = (credential: string, ttlSeconds: number): CallIceResult => ({
        ok: true,
        iceServers: turnServers(credential),
        ttlSeconds,
        relay: true,
    });
    const stunIce: CallIceResult = {
        ok: true,
        iceServers: [...STUN_ONLY_ICE_SERVERS],
        ttlSeconds: 14400,
        relay: false,
    };

    const connectedStudent = async (...answers: CallIceResult[]) => {
        const fetchIce = vi.fn<FetchCallIceFn>();
        for (const answer of answers) {
            fetchIce.mockResolvedValueOnce(answer);
        }
        const student = createEngine('student', fetchIce);
        await student.engine.join();
        const conn = student.connections[0]!;
        conn.fireIceConnectionState('connected');
        return { ...student, conn, fetchIce };
    };

    it.each<[CallRole, CallState]>([
        ['student', { status: 'connected' }],
        ['teacher', { status: 'ringing' }],
    ])('%s calls setConfiguration with fresh iceServers before ttlSeconds expires', async (role, expectedState) => {
        const fetchIce = vi
            .fn<FetchCallIceFn>()
            .mockResolvedValueOnce(turnIce('first', 600))
            .mockResolvedValueOnce(turnIce('second', 600));
        const { engine, connections } = createEngine(role, fetchIce);
        if (role === 'teacher') {
            await engine.start();
        } else {
            await engine.join();
        }
        const conn = connections[0]!;
        conn.fireIceConnectionState('connected');
        expect(conn.configuration).toEqual({ iceServers: turnServers('first') });

        await vi.advanceTimersByTimeAsync(539_999);
        expect(fetchIce).toHaveBeenCalledTimes(1);
        expect(fetchIce).toHaveBeenCalledWith(request, { signal: expect.any(AbortSignal) });
        expect(conn.configurations).toEqual([]);

        await vi.advanceTimersByTimeAsync(1);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        expect(fetchIce).toHaveBeenLastCalledWith(request, { signal: expect.any(AbortSignal) });
        expect(conn.configurations).toEqual([{ iceServers: turnServers('second') }]);
        expect(engine.getSnapshot().state).toEqual(expectedState);
        expect(conn.getRestartIceCalls()).toBe(0);
        expect(conn.localDescriptions).toEqual([]);
        expect(connections).toHaveLength(1);
    });

    it('keeps refreshing from each new ttlSeconds on a long call', async () => {
        const { conn, fetchIce } = await connectedStudent(
            turnIce('first', 600),
            turnIce('second', 300),
            turnIce('third', 600),
        );

        await vi.advanceTimersByTimeAsync(540_000);
        expect(conn.configurations).toEqual([{ iceServers: turnServers('second') }]);

        await vi.advanceTimersByTimeAsync(239_999);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchIce).toHaveBeenCalledTimes(3);
        expect(conn.configurations.at(-1)).toEqual({ iceServers: turnServers('third') });
        expectOnlyRefreshTimers();
    });

    it('refreshes a short TTL at half its lifetime', async () => {
        const { conn, fetchIce } = await connectedStudent(turnIce('first', 60), turnIce('second', 60));

        await vi.advanceTimersByTimeAsync(29_999);
        expect(fetchIce).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(conn.configurations).toEqual([{ iceServers: turnServers('second') }]);
    });

    it('keeps TURN over a STUN-only fallback or a thrown fetch and retries every 30 s', async () => {
        const { conn, engine, fetchIce } = await connectedStudent(turnIce('first', 600), stunIce);
        fetchIce.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(turnIce('second', 600));

        await vi.advanceTimersByTimeAsync(540_000);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        expect(conn.configurations).toEqual([]);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(fetchIce).toHaveBeenCalledTimes(3);
        expect(conn.configurations).toEqual([]);

        await vi.advanceTimersByTimeAsync(29_999);
        expect(fetchIce).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1);
        expect(fetchIce).toHaveBeenCalledTimes(4);
        expect(conn.configurations).toEqual([{ iceServers: turnServers('second') }]);
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });
    });

    it('applies a STUN-only refresh when the call started without TURN', async () => {
        const { conn } = await connectedStudent(stunIce, { ...stunIce, ttlSeconds: 600 });

        await vi.advanceTimersByTimeAsync(14_340_000);
        expect(conn.configurations).toEqual([{ iceServers: [...STUN_ONLY_ICE_SERVERS] }]);
    });

    it('keeps the call on its current credentials and stops refreshing on a mid-call refusal', async () => {
        const { conn, engine, fetchIce } = await connectedStudent(turnIce('first', 600), {
            ok: false,
            reason: 'plan',
        });

        await vi.advanceTimersByTimeAsync(540_000);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        expect(conn.configurations).toEqual([]);
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });
        expect(conn.isClosed()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('retries when setConfiguration throws, without leaving connected', async () => {
        const { conn, engine, fetchIce } = await connectedStudent(
            turnIce('first', 600),
            turnIce('second', 600),
            turnIce('third', 600),
        );
        conn.setOnSetConfiguration(() => {
            conn.setOnSetConfiguration(null);
            throw new DOMException('bad config', 'InvalidModificationError');
        });

        await vi.advanceTimersByTimeAsync(540_000);
        expect(conn.operations.filter((op) => op === 'setConfiguration')).toHaveLength(1);
        expect(conn.configurations).toEqual([]);
        expect(engine.getSnapshot().state).toEqual({ status: 'connected' });

        await vi.advanceTimersByTimeAsync(30_000);
        expect(fetchIce).toHaveBeenCalledTimes(3);
        expect(conn.configurations).toEqual([{ iceServers: turnServers('third') }]);
    });

    it('aborts and drops an in-flight refresh when the call fails', async () => {
        const { conn, engine, fetchIce } = await connectedStudent(turnIce('first', 600));
        let resolveRefresh: (result: CallIceResult) => void = () => undefined;
        fetchIce.mockImplementationOnce(
            () =>
                new Promise<CallIceResult>((resolve) => {
                    resolveRefresh = resolve;
                }),
        );

        await vi.advanceTimersByTimeAsync(540_000);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        const refreshSignal = fetchIce.mock.calls[1]![1]!.signal!;

        conn.fireIceConnectionState('failed');
        await vi.advanceTimersByTimeAsync(30_000);
        expect(engine.getSnapshot().state).toEqual({ status: 'failed', reason: 'connection' });
        expect(refreshSignal.aborted).toBe(true);

        resolveRefresh(turnIce('late', 600));
        await flushMicrotasks();
        expect(conn.configurations).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps refreshing onto the new PC after the teacher re-arms when the student leaves', async () => {
        const fetchIce = vi
            .fn<FetchCallIceFn>()
            .mockResolvedValueOnce(turnIce('first', 600))
            .mockResolvedValueOnce(turnIce('second', 600));
        const teacher = createEngine('teacher', fetchIce);
        await teacher.engine.start();
        await teacher.engine.handleMessage({
            event: 'call:offer',
            payload: { from: 'student-1', callId: 'call-1', sdp: 'v=0\r\noffer' },
        });
        await teacher.engine.handleMessage({
            event: 'call:hangup',
            payload: { from: 'student-1', callId: 'call-1', reason: 'left' },
        });

        const [oldConn, newConn] = teacher.connections;
        expect(teacher.engine.getSnapshot().state).toEqual({ status: 'ringing' });
        expect(oldConn!.isClosed()).toBe(true);
        expect(newConn!.isClosed()).toBe(false);
        expect(newConn!.configuration).toEqual({ iceServers: turnServers('first') });
        expect(teacher.presences).toEqual([{ inCall: true, muted: true, cameraOff: true }]);

        await vi.advanceTimersByTimeAsync(540_000);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        expect(oldConn!.configurations).toEqual([]);
        expect(newConn!.configurations).toEqual([{ iceServers: turnServers('second') }]);
    });

    it('clamps a huge ttlSeconds to the timer ceiling instead of refreshing at once', async () => {
        const { conn, fetchIce } = await connectedStudent(turnIce('first', 1e9), turnIce('second', 600));

        await vi.advanceTimersByTimeAsync(1_000);
        expect(fetchIce).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(2_147_483_647);
        expect(fetchIce).toHaveBeenCalledTimes(2);
        expect(conn.configurations).toEqual([{ iceServers: turnServers('second') }]);
    });
});

class FakePeerConnection implements PeerConnectionLike {
    signalingState: RTCSignalingState = 'stable';
    iceConnectionState: RTCIceConnectionState = 'new';
    onnegotiationneeded: (() => void) | null = null;
    onicecandidate: ((event: PeerConnectionIceEventLike) => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    ontrack: ((event: PeerConnectionTrackEventLike) => void) | null = null;

    readonly ops: string[] = [];
    private readonly replaceTrackFailures = new Map<string, Error>();
    private readonly replaceTrackDelays = new Map<string, number>();
    private closed = false;
    readonly remoteSdps: string[] = [];
    readonly remoteCandidates: string[] = [];

    private currentLocal: RTCSessionDescriptionInit | null = null;
    private pendingLocal: RTCSessionDescriptionInit | null = null;
    private currentRemote: RTCSessionDescriptionInit | null = null;
    private pendingRemote: RTCSessionDescriptionInit | null = null;
    private negotiationNeeded = false;
    private negotiationQueued = false;
    private connectQueued = false;
    private offerSeq = 0;
    private answerSeq = 0;
    private candidateSeq = 0;
    private pendingTasks = 0;

    constructor(readonly id: string) {}

    get localDescription(): RTCSessionDescriptionInit | null {
        return this.pendingLocal ?? this.currentLocal;
    }

    get remoteDescription(): RTCSessionDescriptionInit | null {
        return this.pendingRemote ?? this.currentRemote;
    }

    get idle(): boolean {
        return this.pendingTasks === 0;
    }

    addTransceiver(trackOrKind: MediaStreamTrack | string): PeerConnectionTransceiverLike {
        const kind = String(trackOrKind);
        this.ops.push(`addTransceiver:${kind}`);
        this.setNegotiationNeeded();
        const recording = recordingTransceiver(kind, this.ops);
        return {
            sender: {
                replaceTrack: async (track) => {
                    const failure = this.replaceTrackFailures.get(kind);
                    if (failure) {
                        this.replaceTrackFailures.delete(kind);
                        this.ops.push(`replaceTrackRejected:${kind}:${track?.id ?? 'null'}`);
                        throw failure;
                    }
                    const delay = this.replaceTrackDelays.get(kind);
                    if (delay !== undefined) {
                        this.replaceTrackDelays.delete(kind);
                        await new Promise((resolve) => setTimeout(resolve, delay));
                        if (this.closed) {
                            await new Promise(() => undefined);
                        }
                    }
                    await recording.sender.replaceTrack(track);
                },
            },
        };
    }

    failNextReplaceTrack(kind: 'audio' | 'video', error: Error): void {
        this.replaceTrackFailures.set(kind, error);
    }

    delayNextReplaceTrack(kind: 'audio' | 'video', ms: number): void {
        this.replaceTrackDelays.set(kind, ms);
    }

    restartIce(): void {
        this.ops.push('restartIce');
        this.setNegotiationNeeded();
    }

    async setLocalDescription(description?: RTCLocalSessionDescriptionInit): Promise<void> {
        const type = description?.type ?? (this.signalingState === 'have-remote-offer' ? 'answer' : 'offer');
        if (type === 'offer') {
            if (this.signalingState !== 'stable' && this.signalingState !== 'have-local-offer') {
                throw new DOMException(`offer in ${this.signalingState}`, 'InvalidStateError');
            }
            this.offerSeq += 1;
            this.pendingLocal = { type, sdp: `${this.id}-offer-${this.offerSeq}` };
            this.signalingState = 'have-local-offer';
            this.negotiationNeeded = false;
        } else {
            if (this.signalingState !== 'have-remote-offer') {
                throw new DOMException(`answer in ${this.signalingState}`, 'InvalidStateError');
            }
            this.answerSeq += 1;
            this.currentLocal = { type: 'answer', sdp: `${this.id}-answer-${this.answerSeq}` };
            this.currentRemote = this.pendingRemote;
            this.pendingLocal = null;
            this.pendingRemote = null;
            this.signalingState = 'stable';
        }
        this.ops.push(`setLocalDescription:${this.localDescription?.sdp}`);
        this.gatherCandidates();
        this.onStateChanged();
    }

    async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
        if (description.type === 'offer') {
            if (this.signalingState === 'have-local-offer') {
                this.pendingLocal = null;
                this.signalingState = 'stable';
                this.negotiationNeeded = true;
                this.ops.push('rollback');
            }
            if (this.signalingState !== 'stable') {
                throw new DOMException(`remote offer in ${this.signalingState}`, 'InvalidStateError');
            }
            this.pendingRemote = { type: 'offer', sdp: description.sdp };
            this.signalingState = 'have-remote-offer';
        } else {
            if (this.signalingState !== 'have-local-offer') {
                throw new DOMException(`remote answer in ${this.signalingState}`, 'InvalidStateError');
            }
            this.currentLocal = this.pendingLocal;
            this.currentRemote = { type: 'answer', sdp: description.sdp };
            this.pendingLocal = null;
            this.signalingState = 'stable';
        }
        this.remoteSdps.push(description.sdp ?? '');
        this.ops.push(`setRemoteDescription:${description.sdp}`);
        this.onStateChanged();
    }

    async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
        if (!this.remoteDescription) {
            throw new DOMException('no remote description', 'InvalidStateError');
        }
        if (candidate?.candidate) {
            this.remoteCandidates.push(candidate.candidate);
        }
        this.onStateChanged();
    }

    setConfiguration(): void {}

    async getStats(): Promise<ReadonlyMap<string, unknown>> {
        return new Map();
    }

    close(): void {
        this.closed = true;
        this.ops.push('close');
    }

    private later(task: () => void): void {
        this.pendingTasks += 1;
        setTimeout(() => {
            this.pendingTasks -= 1;
            task();
        }, 0);
    }

    private setNegotiationNeeded(): void {
        this.negotiationNeeded = true;
        this.onStateChanged();
    }

    private gatherCandidates(): void {
        this.candidateSeq += 1;
        const candidate = `candidate:${this.id}-${this.candidateSeq} 1 udp 2122260223 192.0.2.1 5000${this.candidateSeq} typ host`;
        this.later(() => {
            this.onicecandidate?.({ candidate: { candidate, sdpMid: '0', sdpMLineIndex: 0 } });
            this.onicecandidate?.({ candidate: null });
        });
    }

    private onStateChanged(): void {
        if (this.signalingState === 'stable' && this.negotiationNeeded && !this.negotiationQueued) {
            this.negotiationQueued = true;
            this.later(() => {
                this.negotiationQueued = false;
                if (this.signalingState === 'stable' && this.negotiationNeeded) {
                    this.onnegotiationneeded?.();
                }
            });
        }
        const canConnect =
            this.signalingState === 'stable' &&
            this.currentLocal !== null &&
            this.currentRemote !== null &&
            this.remoteCandidates.length > 0;
        if (canConnect && this.iceConnectionState !== 'connected' && !this.connectQueued) {
            this.connectQueued = true;
            this.later(() => {
                this.iceConnectionState = 'connected';
                this.oniceconnectionstatechange?.();
            });
        }
    }
}

const createSignalingBus = (engines: () => Record<CallRole, CallPeerEngine>) => {
    const sent: CallMessage[] = [];
    const errors: unknown[] = [];
    const presences: Record<CallRole, CallPresenceUpdate[]> = { teacher: [], student: [] };
    const held: { to: CallRole; message: CallMessage }[] = [];
    let holdWhen: ((message: CallMessage) => boolean) | null = null;
    let inFlight = 0;

    const deliver = (to: CallRole, message: CallMessage) => {
        inFlight += 1;
        setTimeout(() => {
            engines()
                [to].handleMessage(message)
                .catch((error: unknown) => errors.push(error))
                .finally(() => {
                    inFlight -= 1;
                });
        }, 0);
    };

    const channelFor = (from: CallRole): CallSignalingChannel => ({
        send: async (message) => {
            expect(parseCallMessage(message.event, message.payload, wireIds)).toEqual(message);
            sent.push(message);
            const to: CallRole = from === 'teacher' ? 'student' : 'teacher';
            if (holdWhen?.(message)) {
                held.push({ to, message });
            } else {
                deliver(to, message);
            }
            return true;
        },
        setPresence: (presence) => {
            presences[from].push(presence);
        },
    });

    return {
        sent,
        errors,
        presences,
        teacher: channelFor('teacher'),
        student: channelFor('student'),
        hold: (predicate: (message: CallMessage) => boolean) => {
            holdWhen = predicate;
        },
        release: () => {
            holdWhen = null;
            for (const { to, message } of held.splice(0)) {
                deliver(to, message);
            }
        },
        get idle() {
            return inFlight === 0;
        },
    };
};

const createLinkedCall = () => {
    const pcs = {} as Record<CallRole, FakePeerConnection>;
    const histories: Record<CallRole, CallState['status'][]> = { teacher: [], student: [] };
    const bus = createSignalingBus(() => engines);
    const fetchIce: FetchCallIceFn = async () => ({ ok: true, ...turnAnswer });
    const makeEngine = (role: CallRole) =>
        new CallPeerEngine({
            role,
            selfId: role === 'teacher' ? wireIds.ownerId : wireIds.studentId,
            rosterId: request.rosterId,
            studentId: wireIds.studentId,
            channel: bus[role],
            fetchIce,
            createPeerConnection: () => {
                pcs[role] = new FakePeerConnection(role);
                return pcs[role];
            },
            onChange: (snapshot) => histories[role].push(snapshot.state.status),
        });
    const engines: Record<CallRole, CallPeerEngine> = {
        teacher: makeEngine('teacher'),
        student: makeEngine('student'),
    };

    const settle = async () => {
        for (let turn = 0; turn < 200; turn += 1) {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (bus.idle && Object.values(pcs).every((pc) => pc.idle)) {
                return;
            }
        }
        throw new Error('linked call did not settle');
    };

    return { engines, pcs, histories, bus, settle };
};

const sdpsSentBy = (sent: CallMessage[], from: string, event: 'call:offer' | 'call:answer') =>
    sent.flatMap((msg) => (msg.event === event && msg.payload.from === from ? [msg.payload.sdp] : []));

describe('CallPeerEngine with linked FakePeerConnections', () => {
    it('teacher start() then student join() reach connected on both sides', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();

        await engines.teacher.start();
        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'ringing' });
        await engines.student.join();
        await settle();

        expect(histories.teacher).toEqual(['starting', 'ringing', 'connecting', 'connected']);
        expect(histories.student).toEqual(['starting', 'connecting', 'connected']);
        expect(bus.errors).toEqual([]);
        for (const [role, peer] of [
            ['teacher', 'student'],
            ['student', 'teacher'],
        ] as const) {
            const pc = pcs[role];
            expect(pc.signalingState).toBe('stable');
            expect(pc.iceConnectionState).toBe('connected');
            expect(pc.remoteDescription?.sdp).toMatch(new RegExp(`^${peer}-(offer|answer)-\\d+$`));
            expect(pc.remoteCandidates.length).toBeGreaterThan(0);
            expect(pc.remoteCandidates.every((candidate) => candidate.startsWith(`candidate:${peer}-`))).toBe(true);
        }
        expect(bus.sent.map((msg) => msg.event)).not.toContain('call:hangup');
    });

    it('negotiates an ICE restart over the existing call when the teacher detects a failure', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();
        await engines.teacher.start();
        await engines.student.join();
        await settle();

        const beforeRestart = bus.sent.length;
        pcs.teacher.iceConnectionState = 'failed';
        pcs.teacher.oniceconnectionstatechange?.();
        await settle();

        const restartMessages = bus.sent.slice(beforeRestart);
        expect(sdpsSentBy(restartMessages, wireIds.ownerId, 'call:offer')).toEqual([
            pcs.student.remoteDescription?.sdp,
        ]);
        expect(sdpsSentBy(restartMessages, wireIds.studentId, 'call:answer')).toEqual([
            pcs.teacher.remoteDescription?.sdp,
        ]);
        expect(bus.errors).toEqual([]);
        pcs.teacher.iceConnectionState = 'connected';
        pcs.teacher.oniceconnectionstatechange?.();
        expect(histories.teacher.slice(-3)).toEqual(['connected', 'reconnecting', 'connected']);
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });
    });

    it('offer collision resolves with the student polite and teacher impolite to reach connected', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();

        bus.hold(
            (msg) => msg.event === 'call:ice' || (msg.event === 'call:offer' && msg.payload.from === wireIds.ownerId),
        );
        await engines.teacher.start();
        await engines.student.join();
        await settle();

        expect(pcs.teacher.signalingState).toBe('have-local-offer');
        pcs.student.restartIce();
        await settle();
        expect(pcs.student.signalingState).toBe('have-local-offer');

        const [teacherOffer] = sdpsSentBy(bus.sent, wireIds.ownerId, 'call:offer');
        const collidingStudentOffer = sdpsSentBy(bus.sent, wireIds.studentId, 'call:offer').at(-1)!;
        expect(teacherOffer).toBeDefined();
        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connecting' });
        expect(pcs.teacher.iceConnectionState).not.toBe('connected');
        expect(pcs.student.iceConnectionState).not.toBe('connected');

        bus.release();
        await settle();

        expect(pcs.teacher.remoteSdps).not.toContain(collidingStudentOffer);

        const rollbackAt = pcs.student.ops.indexOf('rollback');
        expect(rollbackAt).toBeGreaterThan(-1);
        expect(pcs.student.ops.slice(rollbackAt, rollbackAt + 3)).toEqual([
            'rollback',
            `setRemoteDescription:${teacherOffer}`,
            expect.stringMatching(/^setLocalDescription:student-answer-\d+$/),
        ]);
        expect(bus.sent).toContainEqual(
            expect.objectContaining({
                event: 'call:answer',
                payload: expect.objectContaining({ from: wireIds.studentId }),
            }),
        );

        const reOffer = sdpsSentBy(bus.sent, wireIds.studentId, 'call:offer').at(-1)!;
        expect(reOffer).not.toBe(collidingStudentOffer);
        expect(pcs.teacher.remoteSdps).toContain(reOffer);
        expect(pcs.student.remoteDescription?.sdp).toMatch(/^teacher-answer-\d+$/);

        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });
        expect(pcs.teacher.signalingState).toBe('stable');
        expect(pcs.student.signalingState).toBe('stable');
        for (const history of [histories.teacher, histories.student]) {
            expect(history).not.toContain('failed');
            expect(history).not.toContain('ended');
        }
        expect(bus.sent.map((msg) => msg.event)).not.toContain('call:hangup');
        expect(bus.errors).toEqual([]);
    });

    it('teacher end() broadcasts call:hangup ended and moves both sides to ended', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();
        await engines.teacher.start();
        await engines.student.join();
        await settle();
        const callId = bus.sent.find((msg) => msg.event === 'call:offer')!.payload.callId;

        engines.student.end();
        await settle();
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });

        const before = bus.sent.length;
        engines.teacher.end();
        await settle();

        expect(bus.sent.slice(before)).toEqual([
            { event: 'call:hangup', payload: { from: wireIds.ownerId, callId, reason: 'ended' } },
        ]);
        for (const role of ['teacher', 'student'] as const) {
            expect(histories[role].slice(-2)).toEqual(['connected', 'ended']);
            expect(pcs[role].ops).toContain('close');
            expect(bus.presences[role].at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
        }
        expect(bus.errors).toEqual([]);
    });

    it('leave() stops every local track and sends call:hangup left', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();
        const teacherTracks = [createFakeTrack('audio', 't-mic'), createFakeTrack('video', 't-cam')];
        const studentTracks = [createFakeTrack('audio', 's-mic'), createFakeTrack('video', 's-cam')];
        await engines.teacher.setLocalStream(createLocalStream('teacher-local', ...teacherTracks));
        await engines.student.setLocalStream(createLocalStream('student-local', ...studentTracks));
        await engines.teacher.start();
        await engines.student.join();
        await settle();
        const firstTeacherPc = pcs.teacher;
        const callId = bus.sent.find((msg) => msg.event === 'call:offer')!.payload.callId;

        const before = bus.sent.length;
        engines.student.leave();
        await settle();

        for (const track of studentTracks) {
            expect(track.stop).toHaveBeenCalledTimes(1);
        }
        for (const track of teacherTracks) {
            expect(track.stop).not.toHaveBeenCalled();
        }
        expect(bus.sent.slice(before)).toEqual([
            { event: 'call:hangup', payload: { from: wireIds.studentId, callId, reason: 'left' } },
        ]);
        expect(histories.student.at(-1)).toBe('ended');
        expect(histories.teacher.slice(-2)).toEqual(['connected', 'ringing']);
        expect(firstTeacherPc.ops).toContain('close');
        expect(pcs.teacher).not.toBe(firstTeacherPc);
        expect(pcs.teacher.ops.filter((op) => op.startsWith('replaceTrack'))).toEqual([
            'replaceTrack:audio:t-mic',
            'replaceTrack:video:t-cam',
        ]);
        expect(bus.presences.teacher).toEqual([{ inCall: true, muted: true, cameraOff: true }]);

        await engines.student.join();
        await settle();

        const rejoinCallId = bus.sent.filter((msg) => msg.event === 'call:offer').at(-1)!.payload.callId;
        expect(rejoinCallId).not.toBe(callId);
        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });
        expect(bus.errors).toEqual([]);
    });

    it('setLocalStream swaps tracks via replaceTrack without renegotiation', async () => {
        const { engines, pcs, histories, bus, settle } = createLinkedCall();
        const mic = createFakeTrack('audio', 'mic-1');
        const firstCam = createFakeTrack('video', 'cam-1');
        const secondCam = createFakeTrack('video', 'cam-2');
        await engines.teacher.start();
        await engines.student.setLocalStream(createLocalStream('local-1', mic, firstCam));
        await engines.student.join();

        expect(pcs.student.ops.slice(0, 4)).toEqual([
            'addTransceiver:audio',
            'addTransceiver:video',
            'replaceTrack:audio:mic-1',
            'replaceTrack:video:cam-1',
        ]);
        await settle();
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });

        const sentBefore = bus.sent.length;
        const studentOpsBefore = pcs.student.ops.length;
        const teacherOpsBefore = pcs.teacher.ops.length;
        await engines.student.setLocalStream(createLocalStream('local-2', mic, secondCam));
        await settle();

        expect(pcs.student.ops.slice(studentOpsBefore)).toEqual([
            'replaceTrack:audio:mic-1',
            'replaceTrack:video:cam-2',
        ]);
        expect(pcs.teacher.ops.slice(teacherOpsBefore)).toEqual([]);
        expect(bus.sent.slice(sentBefore)).toEqual([]);
        expect(firstCam.stop).toHaveBeenCalledTimes(1);
        expect(mic.stop).not.toHaveBeenCalled();
        expect(secondCam.stop).not.toHaveBeenCalled();
        expect(histories.student).toEqual(['starting', 'connecting', 'connected']);
        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
        expect(bus.errors).toEqual([]);
    });

    it('teacher end() while a student offer is in flight still ends the student', async () => {
        vi.useFakeTimers();
        try {
            const { engines, pcs, histories, bus } = createLinkedCall();
            await engines.teacher.start();
            bus.hold((msg) => msg.payload.from === wireIds.studentId);
            const cam = createFakeTrack('video', 's-cam');
            await engines.student.setLocalStream(createLocalStream('student-local', cam));
            await engines.student.join();
            while (!bus.sent.some((msg) => msg.event === 'call:offer')) {
                await vi.advanceTimersByTimeAsync(10);
            }
            const callId = bus.sent.find((msg) => msg.event === 'call:offer')!.payload.callId;
            const teacherPcs = new Set([pcs.teacher]);

            engines.teacher.end();
            await vi.advanceTimersByTimeAsync(10);
            bus.release();
            await vi.advanceTimersByTimeAsync(60_000);

            expect(engines.teacher.getSnapshot().state).toEqual({ status: 'ended' });
            expect(engines.student.getSnapshot().state).toEqual({ status: 'ended' });
            expect(bus.presences.student.at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
            expect(cam.stop).toHaveBeenCalledTimes(1);
            expect(pcs.student.ops).toContain('close');
            expect(teacherPcs.has(pcs.teacher)).toBe(true);
            expect(histories.teacher).toEqual(['starting', 'ringing', 'ended']);
            expect(
                bus.sent.filter((msg) => msg.event === 'call:hangup' && msg.payload.from === wireIds.ownerId),
            ).toEqual([{ event: 'call:hangup', payload: { from: wireIds.ownerId, callId, reason: 'ended' } }]);
            expect(bus.errors).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('teacher left and restarted still accepts a fresh student join', async () => {
        const { engines, bus, settle } = createLinkedCall();
        await engines.teacher.start();
        engines.teacher.end();
        await engines.teacher.start();
        await engines.student.join();
        await settle();

        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
        expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });
        expect(bus.sent.map((msg) => msg.event)).not.toContain('call:hangup');
        expect(bus.errors).toEqual([]);
    });

    it('leave() stops a camera removed from the same stream object between setLocalStream calls', async () => {
        const { engines, pcs, settle } = createLinkedCall();
        const { stream, tracks } = createFakeMediaStream('student-local');
        const camA = createFakeTrack('video', 'cam-a');
        const camB = createFakeTrack('video', 'cam-b');
        stream.addTrack(camA);
        await engines.teacher.start();
        await engines.student.setLocalStream(stream);
        await engines.student.join();
        await settle();

        tracks.splice(0, 1);
        stream.addTrack(camB);
        await engines.student.setLocalStream(stream);
        expect(pcs.student.ops.filter((op) => op.startsWith('replaceTrack:video'))).toEqual([
            'replaceTrack:video:cam-a',
            'replaceTrack:video:cam-b',
        ]);
        expect(camA.stop).toHaveBeenCalledTimes(1);
        expect(camB.stop).not.toHaveBeenCalled();

        engines.student.leave();

        expect(camA.stop).toHaveBeenCalledTimes(1);
        expect(camB.stop).toHaveBeenCalledTimes(1);
        // Let the hangup reach the teacher here, or its re-arm starts a timer on the next test's fake clock.
        await settle();
    });

    it('leave() during a pending device switch stops the new tracks and frees the next call to switch', async () => {
        vi.useFakeTimers();
        try {
            const { engines, pcs, bus } = createLinkedCall();
            const camA = createFakeTrack('video', 'cam-a');
            const micB = createFakeTrack('audio', 'mic-b');
            const camB = createFakeTrack('video', 'cam-b');
            const camC = createFakeTrack('video', 'cam-c');
            const camD = createFakeTrack('video', 'cam-d');
            await engines.teacher.start();
            await engines.student.setLocalStream(createLocalStream('student-a', camA));
            await engines.student.join();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });

            const oldPc = pcs.student;
            oldPc.delayNextReplaceTrack('video', 10);
            const pendingSwitch = engines.student.setLocalStream(createLocalStream('student-b', micB, camB));
            const queuedSwitch = engines.student.setLocalStream(createLocalStream('student-d', camD));
            await vi.advanceTimersByTimeAsync(1);
            expect(oldPc.ops.slice(-1)).toEqual(['replaceTrack:audio:mic-b']);

            engines.student.leave();
            await vi.advanceTimersByTimeAsync(60_000);

            expect(engines.student.getSnapshot().state).toEqual({ status: 'ended' });
            expect(bus.presences.student.at(-1)).toEqual({ inCall: false, muted: true, cameraOff: true });
            expect(camA.stop).toHaveBeenCalledTimes(1);
            expect(micB.stop).toHaveBeenCalledTimes(1);
            expect(camB.stop).toHaveBeenCalledTimes(1);
            expect(camD.stop).toHaveBeenCalledTimes(1);
            await expect(pendingSwitch).resolves.toBeUndefined();
            await expect(queuedSwitch).resolves.toBeUndefined();
            expect(oldPc.ops).not.toContain('replaceTrack:video:cam-d');

            await engines.student.join();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(engines.student.getSnapshot().state).toEqual({ status: 'connected' });
            expect(pcs.student).not.toBe(oldPc);

            await engines.student.setLocalStream(createLocalStream('student-c', camC));
            expect(pcs.student.ops.filter((op) => op.startsWith('replaceTrack:video'))).toEqual([
                'replaceTrack:video:cam-c',
            ]);
            expect(camC.stop).not.toHaveBeenCalled();

            engines.student.leave();
            expect(camC.stop).toHaveBeenCalledTimes(1);
            expect(bus.errors).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('teacher rearm during a pending device switch moves the new tracks to the next peer', async () => {
        vi.useFakeTimers();
        try {
            const { engines, pcs, bus } = createLinkedCall();
            const camA = createFakeTrack('video', 'cam-a');
            const micB = createFakeTrack('audio', 't-mic-b');
            const camB = createFakeTrack('video', 'cam-b');
            const camC = createFakeTrack('video', 'cam-c');
            await engines.teacher.setLocalStream(createLocalStream('teacher-a', camA));
            await engines.teacher.start();
            await engines.student.join();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });

            const oldPc = pcs.teacher;
            oldPc.delayNextReplaceTrack('video', 10);
            const pendingSwitch = engines.teacher.setLocalStream(createLocalStream('teacher-b', micB, camB));
            await vi.advanceTimersByTimeAsync(1);
            expect(oldPc.ops.slice(-1)).toEqual(['replaceTrack:audio:t-mic-b']);

            engines.student.leave();
            await vi.advanceTimersByTimeAsync(60_000);

            expect(engines.teacher.getSnapshot().state).toEqual({ status: 'ringing' });
            expect(oldPc.ops).toContain('close');
            expect(pcs.teacher).not.toBe(oldPc);
            await expect(pendingSwitch).resolves.toBeUndefined();
            expect(camA.stop).toHaveBeenCalledTimes(1);
            expect(micB.stop).not.toHaveBeenCalled();
            expect(camB.stop).not.toHaveBeenCalled();

            await engines.student.join();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
            expect(pcs.teacher.ops.filter((op) => op.startsWith('replaceTrack'))).toEqual([
                'replaceTrack:audio:null',
                'replaceTrack:video:cam-a',
                'replaceTrack:audio:t-mic-b',
                'replaceTrack:video:cam-b',
            ]);

            await engines.teacher.setLocalStream(createLocalStream('teacher-c', micB, camC));
            expect(pcs.teacher.ops.filter((op) => op.startsWith('replaceTrack'))).toEqual([
                'replaceTrack:audio:null',
                'replaceTrack:video:cam-a',
                'replaceTrack:audio:t-mic-b',
                'replaceTrack:video:cam-b',
                'replaceTrack:audio:t-mic-b',
                'replaceTrack:video:cam-c',
            ]);
            expect(camB.stop).toHaveBeenCalledTimes(1);
            expect(micB.stop).not.toHaveBeenCalled();

            engines.teacher.end();
            expect(micB.stop).toHaveBeenCalledTimes(1);
            expect(camC.stop).toHaveBeenCalledTimes(1);
            expect(bus.errors).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('a rejected device switch keeps the old camera live and reapplies it on rejoin', async () => {
        const { engines, pcs, bus, settle } = createLinkedCall();
        const mic = createFakeTrack('audio', 't-mic');
        const camA = createFakeTrack('video', 'cam-a');
        const micB = createFakeTrack('audio', 't-mic-b');
        const camB = createFakeTrack('video', 'cam-b');
        await engines.teacher.setLocalStream(createLocalStream('teacher-a', mic, camA));
        await engines.teacher.start();
        await engines.student.join();
        await settle();

        const opsBefore = pcs.teacher.ops.length;
        const error = new DOMException('device switch rejected', 'InvalidModificationError');
        pcs.teacher.failNextReplaceTrack('video', error);
        await expect(engines.teacher.setLocalStream(createLocalStream('teacher-b', micB, camB))).rejects.toBe(error);

        expect(pcs.teacher.ops.slice(opsBefore)).toEqual([
            'replaceTrack:audio:t-mic-b',
            'replaceTrackRejected:video:cam-b',
            'replaceTrack:audio:t-mic',
            'replaceTrack:video:cam-a',
        ]);
        for (const track of [mic, camA, micB, camB]) {
            expect(track.stop).not.toHaveBeenCalled();
        }

        engines.student.leave();
        await settle();
        await engines.student.join();
        await settle();

        expect(engines.teacher.getSnapshot().state).toEqual({ status: 'connected' });
        expect(pcs.teacher.ops.filter((op) => op.startsWith('replaceTrack'))).toEqual([
            'replaceTrack:audio:t-mic',
            'replaceTrack:video:cam-a',
        ]);

        engines.teacher.end();
        await settle();
        expect(mic.stop).toHaveBeenCalledTimes(1);
        expect(camA.stop).toHaveBeenCalledTimes(1);
        expect(camB.stop).not.toHaveBeenCalled();
        expect(bus.errors).toEqual([]);
    });
});
