import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { loadMediaPreferences, saveMediaPreferences } from '@/features/call/localMedia';
import { CallPeerEngine, type PeerConnectionLike } from '@/features/call/peerConnection';
import { useLocalMedia, type UseLocalMediaDevices } from '@/features/call/useLocalMedia';

function createFakeTrack(
    kind: 'audio' | 'video',
    id: string,
    options: { settings?: MediaTrackSettings; ops?: string[] } = {},
): MediaStreamTrack {
    let readyState: MediaStreamTrackState = 'live';
    const track = {
        kind,
        id,
        contentHint: '',
        get readyState() {
            return readyState;
        },
        getSettings: () => options.settings ?? {},
        stop: vi.fn(() => {
            if (readyState === 'ended') {
                return;
            }
            readyState = 'ended';
            options.ops?.push(`stop:${id}`);
        }),
    };
    return track as unknown as MediaStreamTrack;
}

function createFakeStream(tracks: readonly MediaStreamTrack[]): MediaStream {
    const list = [...tracks];
    return {
        getTracks: () => [...list],
        getAudioTracks: () => list.filter((track) => track.kind === 'audio'),
        getVideoTracks: () => list.filter((track) => track.kind === 'video'),
    } as unknown as MediaStream;
}

function createMemoryStorage(): Storage {
    const data = new Map<string, string>();
    return {
        get length() {
            return data.size;
        },
        clear: () => data.clear(),
        key: (index) => [...data.keys()][index] ?? null,
        getItem: (key) => data.get(key) ?? null,
        removeItem: (key) => {
            data.delete(key);
        },
        setItem: (key, value) => {
            data.set(key, value);
        },
    };
}

function createFakeMediaDevices(getUserMedia: MediaDevices['getUserMedia'], initialDevices: MediaDeviceInfo[] = []) {
    let devices = initialDevices;
    const listeners = new Set<EventListener>();
    const mediaDevices: UseLocalMediaDevices = {
        getUserMedia,
        enumerateDevices: vi.fn(async () => devices),
        addEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'devicechange' && typeof listener === 'function') {
                listeners.add(listener);
            }
        }),
        removeEventListener: vi.fn((type: string, listener: EventListenerOrEventListenerObject) => {
            if (type === 'devicechange' && typeof listener === 'function') {
                listeners.delete(listener);
            }
        }),
    };
    return {
        mediaDevices,
        setDevices(next: MediaDeviceInfo[]) {
            devices = next;
        },
        emitDeviceChange() {
            for (const listener of listeners) {
                listener(new Event('devicechange'));
            }
        },
        listenerCount: () => listeners.size,
    };
}

function fakeDevice(kind: MediaDeviceKind, deviceId: string, label: string): MediaDeviceInfo {
    return { deviceId, groupId: '', kind, label, toJSON: () => ({}) };
}

function createFakeAudioHarness(sampleBatches: number[][]) {
    let batchIndex = 0;
    let nextFrameId = 1;
    const frames = new Map<number, FrameRequestCallback>();
    const cancelled: number[] = [];
    const contexts: Array<{
        source: { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
        close: ReturnType<typeof vi.fn>;
    }> = [];

    const createAudioContext = vi.fn(() => {
        const analyser = {
            fftSize: 1024,
            getFloatTimeDomainData: vi.fn((target: Float32Array) => {
                const values = sampleBatches[batchIndex++] ?? [];
                target.fill(0);
                for (let i = 0; i < target.length; i += 1) {
                    target[i] = values[i % values.length] ?? 0;
                }
            }),
        };
        const source = { connect: vi.fn(), disconnect: vi.fn() };
        const close = vi.fn(async () => undefined);
        contexts.push({ source, close });
        return {
            createMediaStreamSource: vi.fn(() => source as unknown as MediaStreamAudioSourceNode),
            createAnalyser: vi.fn(() => analyser as unknown as AnalyserNode),
            close,
        };
    });

    const requestFrame = (callback: FrameRequestCallback) => {
        const id = nextFrameId++;
        frames.set(id, callback);
        return id;
    };
    const cancelFrame = (id: number) => {
        cancelled.push(id);
        frames.delete(id);
    };
    const runNextFrame = () => {
        const first = frames.entries().next().value;
        if (!first) {
            throw new Error('No animation frame scheduled');
        }
        const [id, callback] = first;
        frames.delete(id);
        callback(0);
    };

    return {
        options: { createAudioContext, requestFrame, cancelFrame },
        createAudioContext,
        contexts,
        frames,
        cancelled,
        runNextFrame,
    };
}

async function createStartedEngine(ops: string[]) {
    const senders: Record<string, { replaceTrack: ReturnType<typeof vi.fn> }> = {};
    const pc: PeerConnectionLike = {
        signalingState: 'stable',
        localDescription: null,
        remoteDescription: null,
        iceConnectionState: 'connected',
        onnegotiationneeded: null,
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ontrack: null,
        addTransceiver: vi.fn((kind: MediaStreamTrack | string) => {
            const name = typeof kind === 'string' ? kind : kind.kind;
            const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
                ops.push(`replaceTrack:${name}:${track?.id ?? 'null'}`);
            });
            senders[name] = { replaceTrack };
            return { sender: { replaceTrack } };
        }),
        setLocalDescription: vi.fn(),
        setRemoteDescription: vi.fn(),
        addIceCandidate: vi.fn(),
        restartIce: vi.fn(),
        setConfiguration: vi.fn(),
        getStats: vi.fn(async () => new Map()),
        close: vi.fn(),
    };
    const send = vi.fn(async () => true);
    const engine = new CallPeerEngine({
        role: 'teacher',
        selfId: 'teacher-1',
        rosterId: 'roster-1',
        studentId: 'student-1',
        channel: { send, setPresence: vi.fn() },
        createPeerConnection: () => pc,
        fetchIce: async () => ({
            ok: true,
            iceServers: [{ urls: 'stun:stun.example.test:3478' }],
            ttlSeconds: 3600,
            relay: false,
        }),
    });

    await engine.start();
    onTestFinished(() => engine.leave());
    return { engine, pc, senders, send };
}

beforeEach(() => {
    vi.restoreAllMocks();
});

describe('useLocalMedia', () => {
    describe('music sound constraints and applied audio readout', () => {
        it('requests echo cancellation on without headphones and all three off with headphones', async () => {
            const storage = createMemoryStorage();
            const ops: string[] = [];
            const mic1 = createFakeTrack('audio', 'mic-1', {
                ops,
                settings: {
                    deviceId: 'mic-builtin',
                    echoCancellation: true,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
            });
            const cam1 = createFakeTrack('video', 'cam-1', { ops, settings: { deviceId: 'cam-builtin' } });
            const mic2 = createFakeTrack('audio', 'mic-2', {
                ops,
                settings: {
                    deviceId: 'mic-builtin',
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
            });
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockImplementationOnce(async () => {
                    ops.push('getUserMedia:initial');
                    return createFakeStream([mic1, cam1]);
                })
                .mockImplementationOnce(async () => {
                    ops.push('getUserMedia:headphones');
                    return createFakeStream([mic2]);
                });
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage,
                    createMediaStream: createFakeStream,
                }),
            );

            expect(result.current.permissionState).toBe('prompt');
            expect(result.current.musicSound).toBe(true);
            expect(result.current.headphones).toBe(false);
            expect(result.current.appliedAudio).toBeNull();
            expect(result.current.appliedSummary).toBeNull();

            await act(async () => {
                await result.current.start();
            });

            expect(getUserMedia).toHaveBeenNthCalledWith(1, {
                audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
                video: true,
            });
            expect(mic1.contentHint).toBe('music');
            expect(result.current.permissionState).toBe('granted');
            expect(result.current.appliedAudio).toEqual({
                echoCancellation: true,
                noiseSuppression: false,
                autoGainControl: false,
            });
            expect(result.current.appliedSummary).toBe(
                'Your browser applied: echo control on, noise trimming off, volume levelling off.',
            );

            await act(async () => {
                await result.current.setHeadphones(true);
            });

            expect(getUserMedia).toHaveBeenNthCalledWith(2, {
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
                video: false,
            });
            expect(ops).toEqual(['getUserMedia:initial', 'stop:mic-1', 'getUserMedia:headphones']);
            expect(mic2.contentHint).toBe('music');
            expect(result.current.headphones).toBe(true);
            expect(result.current.appliedAudio).toEqual({
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
            });
            expect(result.current.appliedSummary).toBe(
                'Your browser applied: echo control off, noise trimming off, volume levelling off.',
            );
            expect(loadMediaPreferences(storage)).toMatchObject({ musicSound: true, headphones: true });
        });

        it('honors saved headphones preference on initial start and uses browser defaults when music sound is off', async () => {
            const storage = createMemoryStorage();
            saveMediaPreferences(
                { musicSound: true, headphones: true, cameraId: null, microphoneId: null, speakerId: null },
                storage,
            );
            const mic1 = createFakeTrack('audio', 'mic-1', {
                settings: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            });
            const cam1 = createFakeTrack('video', 'cam-1');
            const mic2 = createFakeTrack('audio', 'mic-2', {
                settings: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            });
            mic2.contentHint = 'music';

            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockResolvedValueOnce(createFakeStream([mic1, cam1]))
                .mockResolvedValueOnce(createFakeStream([mic2]));
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage,
                    createMediaStream: createFakeStream,
                }),
            );

            expect(result.current.musicSound).toBe(true);
            expect(result.current.headphones).toBe(true);

            await act(async () => {
                await result.current.start();
            });

            expect(getUserMedia).toHaveBeenNthCalledWith(1, {
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
                video: true,
            });

            await act(async () => {
                await result.current.setMusicSound(false);
            });

            expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: true, video: false });
            expect(mic2.contentHint).toBe('');
            expect(result.current.appliedSummary).toBe(
                'Your browser applied: echo control on, noise trimming on, volume levelling on.',
            );
            expect(loadMediaPreferences(storage)).toMatchObject({ musicSound: false, headphones: true });

            await act(async () => {
                await result.current.setHeadphones(false);
            });
            expect(getUserMedia).toHaveBeenCalledTimes(2);
            expect(loadMediaPreferences(storage)).toMatchObject({ musicSound: false, headphones: false });
        });
    });

    describe('device switching via CallPeerEngine without renegotiation', () => {
        it('stops the old track before getUserMedia, calls replaceTrack on existing senders, and does not renegotiate', async () => {
            const ops: string[] = [];
            const { engine, pc, senders, send } = await createStartedEngine(ops);
            const storage = createMemoryStorage();
            const mic1 = createFakeTrack('audio', 'mic-1', { ops, settings: { deviceId: 'mic-1' } });
            const cam1 = createFakeTrack('video', 'cam-1', { ops, settings: { deviceId: 'cam-1' } });
            const mic2 = createFakeTrack('audio', 'mic-2', { ops, settings: { deviceId: 'mic-2' } });
            const cam2 = createFakeTrack('video', 'cam-2', { ops, settings: { deviceId: 'cam-2' } });

            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockImplementationOnce(async () => {
                    ops.push('getUserMedia:initial');
                    return createFakeStream([mic1, cam1]);
                })
                .mockImplementationOnce(async () => {
                    ops.push('getUserMedia:mic-2');
                    return createFakeStream([mic2]);
                })
                .mockImplementationOnce(async () => {
                    ops.push('getUserMedia:cam-2');
                    return createFakeStream([cam2]);
                });
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    setLocalStream: (stream) => engine.setLocalStream(stream),
                    mediaDevices: fake.mediaDevices,
                    storage,
                    createMediaStream: createFakeStream,
                }),
            );

            await act(async () => {
                const first = await result.current.start();
                const second = await result.current.start();
                expect(second).toBe(first);
            });
            expect(getUserMedia).toHaveBeenCalledTimes(1);

            const offersBefore = send.mock.calls.length;
            const setLocalDescBefore = vi.mocked(pc.setLocalDescription).mock.calls.length;

            await act(async () => {
                expect(await result.current.switchMicrophone('mic-2')).toBe(true);
            });

            await act(async () => {
                expect(await result.current.switchCamera('cam-2')).toBe(true);
            });

            expect(ops).toEqual([
                'getUserMedia:initial',
                'replaceTrack:audio:mic-1',
                'replaceTrack:video:cam-1',
                'stop:mic-1',
                'getUserMedia:mic-2',
                'replaceTrack:audio:mic-2',
                'replaceTrack:video:cam-1',
                'stop:cam-1',
                'getUserMedia:cam-2',
                'replaceTrack:audio:mic-2',
                'replaceTrack:video:cam-2',
            ]);
            expect(senders.audio!.replaceTrack).toHaveBeenCalledWith(mic2);
            expect(senders.video!.replaceTrack).toHaveBeenCalledWith(cam2);
            expect(pc.addTransceiver).toHaveBeenCalledTimes(2);
            expect(send.mock.calls.length).toBe(offersBefore);
            expect(vi.mocked(pc.setLocalDescription).mock.calls.length).toBe(setLocalDescBefore);

            expect(result.current.cameraId).toBe('cam-2');
            expect(result.current.microphoneId).toBe('mic-2');
            expect(loadMediaPreferences(storage)).toMatchObject({ cameraId: 'cam-2', microphoneId: 'mic-2' });

            act(() => {
                result.current.selectSpeaker('spk-2');
            });
            expect(result.current.speakerId).toBe('spk-2');
            expect(loadMediaPreferences(storage).speakerId).toBe('spk-2');
            expect(getUserMedia).toHaveBeenCalledTimes(3);
        });
    });

    describe('permission and hardware error mapping', () => {
        it.each([
            ['NotAllowedError', 'denied', true],
            ['NotFoundError', 'no-device', false],
            ['NotReadableError', 'in-use', false],
        ] as const)('maps %s to %s', async (errorName, expectedState, expectsHelp) => {
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockRejectedValueOnce(new DOMException(errorName, errorName));
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    userAgent: 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15',
                    createMediaStream: createFakeStream,
                }),
            );

            await act(async () => {
                expect(await result.current.start()).toBeNull();
            });

            expect(result.current.permissionState).toBe(expectedState);
            if (expectsHelp) {
                expect(result.current.deniedHelp).toContain('Settings for This Website');
            } else {
                expect(result.current.deniedHelp).toBeNull();
            }
        });

        it('keeps the live camera track and stops the meter when switching microphone fails with NotReadableError', async () => {
            const audio = createFakeAudioHarness([[0.4]]);
            const mic1 = createFakeTrack('audio', 'mic-1', {
                settings: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
            });
            const cam1 = createFakeTrack('video', 'cam-1');
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockResolvedValueOnce(createFakeStream([mic1, cam1]))
                .mockRejectedValueOnce(new DOMException('busy', 'NotReadableError'));
            const fake = createFakeMediaDevices(getUserMedia);
            const setLocalStream = vi.fn(async () => undefined);

            const { result } = renderHook(() =>
                useLocalMedia({
                    setLocalStream,
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    createMediaStream: createFakeStream,
                    ...audio.options,
                }),
            );

            await act(async () => {
                await result.current.start();
            });
            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.4);

            await act(async () => {
                expect(await result.current.switchMicrophone('busy-mic')).toBe(false);
            });

            expect(result.current.permissionState).toBe('in-use');
            expect(result.current.stream?.getTracks()).toEqual([cam1]);
            expect(cam1.readyState).toBe('live');
            expect(result.current.level).toBe(0);
            expect(result.current.appliedAudio).toBeNull();
            expect(result.current.appliedSummary).toBeNull();
            expect(audio.contexts[0]!.close).toHaveBeenCalledTimes(1);
        });
    });

    describe('device listing, stale preferences, level meter and teardown', () => {
        it('lists devices only after permission and refreshes on devicechange', async () => {
            const mic1 = createFakeTrack('audio', 'mic-1');
            const cam1 = createFakeTrack('video', 'cam-1');
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockResolvedValueOnce(createFakeStream([mic1, cam1]));
            const fake = createFakeMediaDevices(getUserMedia, [
                fakeDevice('videoinput', 'cam-1', 'Built-in Camera'),
                fakeDevice('audioinput', 'mic-1', 'Built-in Mic'),
                fakeDevice('audiooutput', 'spk-1', 'Built-in Speakers'),
            ]);

            const { result, unmount } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    createMediaStream: createFakeStream,
                }),
            );

            expect(fake.mediaDevices.enumerateDevices).not.toHaveBeenCalled();
            expect(result.current.devices).toEqual({ cameras: [], microphones: [], speakers: [] });

            await act(async () => {
                await result.current.start();
            });

            expect(result.current.devices).toEqual({
                cameras: [{ deviceId: 'cam-1', label: 'Built-in Camera' }],
                microphones: [{ deviceId: 'mic-1', label: 'Built-in Mic' }],
                speakers: [{ deviceId: 'spk-1', label: 'Built-in Speakers' }],
            });
            expect(fake.listenerCount()).toBe(1);

            fake.setDevices([
                fakeDevice('videoinput', 'cam-1', 'Built-in Camera'),
                fakeDevice('audioinput', 'mic-1', 'Built-in Mic'),
                fakeDevice('audioinput', 'mic-usb', 'USB Piano Mic'),
            ]);
            await act(async () => {
                fake.emitDeviceChange();
            });

            expect(result.current.devices.microphones).toEqual([
                { deviceId: 'mic-1', label: 'Built-in Mic' },
                { deviceId: 'mic-usb', label: 'USB Piano Mic' },
            ]);

            unmount();
            expect(fake.listenerCount()).toBe(0);
        });

        it('recovers from stale saved deviceIds on OverconstrainedError and updates localStorage', async () => {
            const storage = createMemoryStorage();
            saveMediaPreferences(
                {
                    musicSound: true,
                    headphones: false,
                    cameraId: 'unplugged-cam',
                    microphoneId: 'unplugged-mic',
                    speakerId: 'spk-1',
                },
                storage,
            );
            const mic = createFakeTrack('audio', 'mic-ok', { settings: { deviceId: 'mic-builtin' } });
            const cam = createFakeTrack('video', 'cam-ok', { settings: { deviceId: 'cam-builtin' } });
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockRejectedValueOnce(new DOMException('stale', 'OverconstrainedError'))
                .mockResolvedValueOnce(createFakeStream([mic, cam]));
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage,
                    createMediaStream: createFakeStream,
                }),
            );

            await act(async () => {
                expect(await result.current.start()).not.toBeNull();
            });

            expect(result.current.permissionState).toBe('granted');
            expect(loadMediaPreferences(storage)).toEqual({
                musicSound: true,
                headphones: false,
                cameraId: 'cam-builtin',
                microphoneId: 'mic-builtin',
                speakerId: 'spk-1',
            });
        });

        it('samples the audio level meter at animation-frame rate and stops tracks and meter on stop() and unmount', async () => {
            const audio = createFakeAudioHarness([[0.25], [0.75], [0.5]]);
            const mic1 = createFakeTrack('audio', 'mic-1');
            const cam1 = createFakeTrack('video', 'cam-1');
            const mic2 = createFakeTrack('audio', 'mic-2');
            const cam2 = createFakeTrack('video', 'cam-2');
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockResolvedValueOnce(createFakeStream([mic1, cam1]))
                .mockResolvedValueOnce(createFakeStream([mic2, cam2]));
            const fake = createFakeMediaDevices(getUserMedia);
            const setLocalStream = vi.fn(async () => undefined);

            const { result, unmount } = renderHook(() =>
                useLocalMedia({
                    setLocalStream,
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    createMediaStream: createFakeStream,
                    ...audio.options,
                }),
            );

            await act(async () => {
                await result.current.start();
            });

            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.25);
            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.75);

            act(() => {
                result.current.stop();
            });

            expect(mic1.readyState).toBe('ended');
            expect(cam1.readyState).toBe('ended');
            expect(result.current.stream).toBeNull();
            expect(result.current.level).toBe(0);
            expect(audio.contexts[0]!.source.disconnect).toHaveBeenCalledTimes(1);
            expect(audio.contexts[0]!.close).toHaveBeenCalledTimes(1);
            expect(setLocalStream).toHaveBeenLastCalledWith(null);

            await act(async () => {
                await result.current.start();
            });
            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.5);

            unmount();
            expect(mic2.readyState).toBe('ended');
            expect(cam2.readyState).toBe('ended');
            expect(audio.contexts[1]!.source.disconnect).toHaveBeenCalledTimes(1);
            expect(audio.contexts[1]!.close).toHaveBeenCalledTimes(1);
            expect(setLocalStream).toHaveBeenLastCalledWith(null);
        });

        it('stops late-arriving tracks without pushing to the engine if stop() runs during getUserMedia', async () => {
            let resolveCapture!: (stream: MediaStream) => void;
            let markCalled!: () => void;
            const captureCalled = new Promise<void>((resolve) => {
                markCalled = resolve;
            });
            const getUserMedia = vi.fn<MediaDevices['getUserMedia']>(
                () =>
                    new Promise<MediaStream>((resolve) => {
                        resolveCapture = resolve;
                        markCalled();
                    }),
            );
            const fake = createFakeMediaDevices(getUserMedia);
            const setLocalStream = vi.fn(async () => undefined);
            const mic = createFakeTrack('audio', 'late-mic');
            const cam = createFakeTrack('video', 'late-cam');

            const { result } = renderHook(() =>
                useLocalMedia({
                    setLocalStream,
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    createMediaStream: createFakeStream,
                }),
            );

            let pending!: Promise<MediaStream | null>;
            act(() => {
                pending = result.current.start();
            });
            await captureCalled;
            act(() => {
                result.current.stop();
            });
            await act(async () => {
                resolveCapture(createFakeStream([mic, cam]));
                expect(await pending).toBeNull();
            });

            expect(mic.readyState).toBe('ended');
            expect(cam.readyState).toBe('ended');
            expect(result.current.stream).toBeNull();
            expect(setLocalStream).toHaveBeenCalledTimes(1);
            expect(setLocalStream).toHaveBeenCalledWith(null);
        });

        it('deduplicates concurrent start() calls and keeps the audio meter across camera switches', async () => {
            const audio = createFakeAudioHarness([[0.3], [0.6]]);
            let resolveCapture!: (stream: MediaStream) => void;
            let markCalled!: () => void;
            const captureCalled = new Promise<void>((resolve) => {
                markCalled = resolve;
            });
            const mic1 = createFakeTrack('audio', 'mic-1', { settings: { deviceId: 'mic-1' } });
            const cam1 = createFakeTrack('video', 'cam-1', { settings: { deviceId: 'cam-1' } });
            const cam2 = createFakeTrack('video', 'cam-2', { settings: { deviceId: 'cam-2' } });
            const mic2 = createFakeTrack('audio', 'mic-2', { settings: { deviceId: 'mic-2' } });
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockImplementationOnce(
                    () =>
                        new Promise<MediaStream>((resolve) => {
                            resolveCapture = resolve;
                            markCalled();
                        }),
                )
                .mockResolvedValueOnce(createFakeStream([cam2]))
                .mockResolvedValueOnce(createFakeStream([mic2]));
            const fake = createFakeMediaDevices(getUserMedia);

            const { result } = renderHook(() =>
                useLocalMedia({
                    mediaDevices: fake.mediaDevices,
                    storage: createMemoryStorage(),
                    createMediaStream: createFakeStream,
                    ...audio.options,
                }),
            );

            let first!: Promise<MediaStream | null>;
            let second!: Promise<MediaStream | null>;
            act(() => {
                first = result.current.start();
                second = result.current.start();
            });
            await captureCalled;
            await act(async () => {
                resolveCapture(createFakeStream([mic1, cam1]));
                const [streamA, streamB] = await Promise.all([first, second]);
                expect(streamA).toBe(streamB);
            });
            expect(getUserMedia).toHaveBeenCalledTimes(1);
            expect(audio.createAudioContext).toHaveBeenCalledTimes(1);

            await act(async () => {
                expect(await result.current.switchCamera('cam-2')).toBe(true);
            });
            expect(audio.createAudioContext).toHaveBeenCalledTimes(1);
            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.3);

            await act(async () => {
                expect(await result.current.switchMicrophone('mic-2')).toBe(true);
            });
            expect(audio.contexts[0]!.close).toHaveBeenCalledTimes(1);
            expect(audio.createAudioContext).toHaveBeenCalledTimes(2);
            act(() => audio.runNextFrame());
            expect(result.current.level).toBeCloseTo(0.6);
        });

        it('works with zero arguments using navigator.mediaDevices', async () => {
            const mic = createFakeTrack('audio', 'mic-default', {
                settings: {
                    deviceId: 'mic-default',
                    echoCancellation: true,
                    noiseSuppression: false,
                    autoGainControl: false,
                },
            });
            const cam = createFakeTrack('video', 'cam-default', { settings: { deviceId: 'cam-default' } });
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockResolvedValueOnce(createFakeStream([mic, cam]));
            const fake = createFakeMediaDevices(getUserMedia, [
                fakeDevice('audioinput', 'mic-default', 'Default Mic'),
                fakeDevice('videoinput', 'cam-default', 'Default Cam'),
            ]);
            const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
            Object.defineProperty(navigator, 'mediaDevices', {
                value: fake.mediaDevices,
                configurable: true,
            });
            onTestFinished(() => {
                if (originalDescriptor) {
                    Object.defineProperty(navigator, 'mediaDevices', originalDescriptor);
                } else {
                    Reflect.deleteProperty(navigator, 'mediaDevices');
                }
                localStorage.clear();
            });
            localStorage.clear();

            const { result, unmount } = renderHook(() => useLocalMedia());

            await act(async () => {
                expect(await result.current.start()).not.toBeNull();
            });

            expect(result.current.permissionState).toBe('granted');
            expect(result.current.cameraId).toBe('cam-default');
            expect(result.current.microphoneId).toBe('mic-default');
            expect(result.current.devices.cameras).toEqual([{ deviceId: 'cam-default', label: 'Default Cam' }]);

            unmount();
            expect(mic.readyState).toBe('ended');
            expect(cam.readyState).toBe('ended');
        });
    });

    it('release() hands back the stream with live tracks, and a later stop or unmount leaves them running', async () => {
        const mic = createFakeTrack('audio', 'mic-1');
        const cam = createFakeTrack('video', 'cam-1');
        const acquired = createFakeStream([mic, cam]);
        const getUserMedia = vi.fn<MediaDevices['getUserMedia']>().mockResolvedValue(acquired);
        const fake = createFakeMediaDevices(getUserMedia);
        const audio = createFakeAudioHarness([[0.5]]);
        const setLocalStream = vi.fn(async () => undefined);

        const { result, unmount } = renderHook(() =>
            useLocalMedia({
                mediaDevices: fake.mediaDevices,
                storage: createMemoryStorage(),
                setLocalStream,
                ...audio.options,
            }),
        );

        await act(async () => {
            await result.current.start();
        });
        expect(result.current.stream).toBe(acquired);
        expect(audio.contexts).toHaveLength(1);
        setLocalStream.mockClear();

        let released: MediaStream | null = null;
        act(() => {
            released = result.current.release();
        });

        expect(released).toBe(acquired);
        expect(result.current.stream).toBeNull();
        expect(result.current.level).toBe(0);
        expect(audio.contexts[0]!.close).toHaveBeenCalled();

        act(() => result.current.stop());
        unmount();

        expect(mic.readyState).toBe('live');
        expect(cam.readyState).toBe('live');
        expect(mic.stop).not.toHaveBeenCalled();
        expect(cam.stop).not.toHaveBeenCalled();
        expect(setLocalStream).not.toHaveBeenCalled();
    });

    async function startThenDeferSwitch() {
        const mic = createFakeTrack('audio', 'mic-1');
        const cam = createFakeTrack('video', 'cam-1');
        let resolveSwitch!: (stream: MediaStream) => void;
        let rejectSwitch!: (error: unknown) => void;
        let markSwitchCalled!: () => void;
        const switchCalled = new Promise<void>((resolve) => {
            markSwitchCalled = resolve;
        });
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockResolvedValueOnce(createFakeStream([mic, cam]))
            .mockImplementationOnce(
                () =>
                    new Promise<MediaStream>((resolve, reject) => {
                        resolveSwitch = resolve;
                        rejectSwitch = reject;
                        markSwitchCalled();
                    }),
            );
        const fake = createFakeMediaDevices(getUserMedia);
        const setLocalStream = vi.fn(async () => undefined);
        const rendered = renderHook(() =>
            useLocalMedia({
                setLocalStream,
                mediaDevices: fake.mediaDevices,
                storage: createMemoryStorage(),
                createMediaStream: createFakeStream,
            }),
        );
        await act(async () => {
            await rendered.result.current.start();
        });
        let switching!: Promise<boolean>;
        act(() => {
            switching = rendered.result.current.switchCamera('new');
        });
        await switchCalled;
        return { ...rendered, mic, cam, switching, resolveSwitch, rejectSwitch, setLocalStream };
    }

    it('release() during an in-flight camera switch keeps the released mic live and stops the unused replacement', async () => {
        const { result, unmount, mic, cam, switching, resolveSwitch, setLocalStream } = await startThenDeferSwitch();
        let released: MediaStream | null = null;
        act(() => {
            released = result.current.release();
        });
        unmount();
        expect(released!.getTracks()).toContain(mic);
        expect(mic.readyState).toBe('live');

        const replacement = createFakeTrack('video', 'cam-new');
        await act(async () => {
            resolveSwitch(createFakeStream([replacement]));
            expect(await switching).toBe(false);
        });

        expect(mic.readyState).toBe('live');
        expect(mic.stop).not.toHaveBeenCalled();
        expect(cam.readyState).toBe('ended');
        expect(replacement.readyState).toBe('ended');
        expect(setLocalStream).toHaveBeenCalledTimes(1);
    });

    it('release() during a camera switch that then fails keeps the released mic live', async () => {
        const { result, unmount, mic, switching, rejectSwitch } = await startThenDeferSwitch();
        act(() => {
            result.current.release();
        });
        unmount();

        await act(async () => {
            rejectSwitch(new DOMException('busy', 'NotReadableError'));
            expect(await switching).toBe(false);
        });

        expect(mic.readyState).toBe('live');
        expect(mic.stop).not.toHaveBeenCalled();
    });

    it('release() with a mic switch queued behind a camera switch keeps the released mic live', async () => {
        const { result, unmount, mic, switching, resolveSwitch } = await startThenDeferSwitch();
        let queued!: Promise<boolean>;
        act(() => {
            queued = result.current.switchMicrophone('mic-2');
        });
        let released: MediaStream | null = null;
        act(() => {
            released = result.current.release();
        });
        unmount();

        await act(async () => {
            resolveSwitch(createFakeStream([createFakeTrack('video', 'cam-new')]));
            expect(await switching).toBe(false);
            expect(await queued).toBe(false);
        });

        expect(released!.getTracks()).toContain(mic);
        expect(mic.readyState).toBe('live');
        expect(mic.stop).not.toHaveBeenCalled();
    });

    it('stop() with a mic switch queued behind a camera switch still stops the mic', async () => {
        const { result, unmount, mic, switching, resolveSwitch } = await startThenDeferSwitch();
        let queued!: Promise<boolean>;
        act(() => {
            queued = result.current.switchMicrophone('mic-2');
        });
        act(() => {
            result.current.stop();
        });
        unmount();

        await act(async () => {
            resolveSwitch(createFakeStream([createFakeTrack('video', 'cam-new')]));
            expect(await switching).toBe(false);
            expect(await queued).toBe(false);
        });

        expect(mic.readyState).toBe('ended');
    });

    it('stop() during an in-flight camera switch still stops the mic and the late replacement', async () => {
        const { result, unmount, mic, switching, resolveSwitch } = await startThenDeferSwitch();
        act(() => {
            result.current.stop();
        });
        unmount();

        const replacement = createFakeTrack('video', 'cam-new');
        await act(async () => {
            resolveSwitch(createFakeStream([replacement]));
            expect(await switching).toBe(false);
        });

        expect(mic.readyState).toBe('ended');
        expect(replacement.readyState).toBe('ended');
    });

    it('stop() still stops the tracks when nothing was released', async () => {
        const mic = createFakeTrack('audio', 'mic-1');
        const cam = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn<MediaDevices['getUserMedia']>().mockResolvedValue(createFakeStream([mic, cam]));
        const fake = createFakeMediaDevices(getUserMedia);

        const { result, unmount } = renderHook(() =>
            useLocalMedia({ mediaDevices: fake.mediaDevices, storage: createMemoryStorage() }),
        );
        await act(async () => {
            await result.current.start();
        });
        unmount();

        expect(mic.readyState).toBe('ended');
        expect(cam.readyState).toBe('ended');
    });
});
