import { afterEach, describe, expect, it, vi } from 'vitest';

import { CALL_ICE_TIMEOUT_MS, fetchCallIce, STUN_ONLY_ICE_SERVERS } from '@/features/call/callIceApi';
import {
    CallPeerEngine,
    type CallEngineSnapshot,
    type CallPresenceUpdate,
    type CallRole,
    type CallSignalingChannel,
    type FetchCallIceFn,
    type PeerConnectionLike,
    type PeerConnectionTransceiverLike,
} from '@/features/call/peerConnection';
import type { CallMessage } from '@/sync/wire';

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

const request = { scoreId: 'score-1', studentId: 'student-1' };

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

    it('posts the score and student to call-ice and returns a valid TURN answer', async () => {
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
}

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
        const pc: PeerConnectionLike = {
            signalingState: 'stable',
            localDescription: null,
            remoteDescription: null,
            iceConnectionState: 'new',
            onnegotiationneeded: null,
            onicecandidate: null,
            oniceconnectionstatechange: null,
            ontrack: null,
            addTransceiver: (trackOrKind, init): PeerConnectionTransceiverLike => {
                transceivers.push({ trackOrKind, init });
                return { sender: { replaceTrack: async () => undefined } };
            },
            setLocalDescription: async () => undefined,
            setRemoteDescription: async () => undefined,
            addIceCandidate: async () => undefined,
            restartIce: () => undefined,
            setConfiguration: () => undefined,
            getStats: async () => new Map(),
            close: () => undefined,
        };
        connections.push({ configuration, transceivers, pc });
        return pc;
    });
    return { createPeerConnection, connections };
};

const createEngine = (role: CallRole) => {
    const { channel, sent, presences } = createFakeChannel();
    const { createPeerConnection, connections } = createRecordingPeerConnectionFactory();
    const snapshots: CallEngineSnapshot[] = [];
    const engine = new CallPeerEngine({
        role,
        selfId: role === 'teacher' ? 'teacher-1' : 'student-1',
        scoreId: request.scoreId,
        studentId: request.studentId,
        channel,
        createPeerConnection,
        onChange: (snapshot) => snapshots.push(snapshot),
    });
    return { engine, channel, sent, presences, createPeerConnection, connections, snapshots };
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

    it('passes scoreId, studentId, and signal to an injected fetchIce and ignores late resolution after abort', async () => {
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
            scoreId: request.scoreId,
            studentId: request.studentId,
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
});
