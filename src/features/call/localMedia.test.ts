import { describe, expect, it, vi } from 'vitest';

import {
    acquireLocalMedia,
    createAudioLevelMeter,
    DEFAULT_MEDIA_PREFERENCES,
    enumerateCallDevices,
    getDeniedSettingsHelp,
    loadMediaPreferences,
    mapMediaError,
    type MediaPreferences,
    saveMediaPreferences,
    switchLocalMediaTrack,
} from '@/features/call/localMedia';
import {
    applyAudioTrackHint,
    buildAudioConstraints,
    DEFAULT_MUSIC_AUDIO_SETTINGS,
    formatAppliedAudioSettings,
    mungeOpusSdp,
    withMusicSenderPriority,
} from '@/features/call/musicAudio';
import {
    CallPeerEngine,
    type CallSignalingChannel,
    type PeerConnectionLike,
    type PeerConnectionTransceiverLike,
} from '@/features/call/peerConnection';

const CHROME_OFFER = [
    'v=0',
    'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=rtpmap:111 opus/48000/2',
    'a=rtcp-fb:111 transport-cc',
    'a=fmtp:111 minptime=10;useinbandfec=0;stereo=1',
    'a=rtpmap:63 red/48000/2',
    'a=fmtp:63 111/111',
    'a=rtpmap:9 G722/8000',
    'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'c=IN IP4 0.0.0.0',
    'a=mid:1',
    'a=rtpmap:96 VP8/90000',
    '',
].join('\r\n');

const PRIORITY_RANK: Record<RTCPriorityType, number> = { 'very-low': 0, low: 1, medium: 2, high: 3 };

function trackWithSettings(settings: MediaTrackSettings) {
    return { getSettings: () => settings };
}

describe('buildAudioConstraints', () => {
    it('turns all processing off for music sound with headphones', () => {
        expect(buildAudioConstraints({ musicSound: true, headphones: true })).toEqual({
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
        });
    });

    it('keeps echo cancellation on for music sound without headphones', () => {
        expect(buildAudioConstraints({ musicSound: true, headphones: false })).toEqual({
            echoCancellation: true,
            noiseSuppression: false,
            autoGainControl: false,
        });
    });

    it('leaves all three to browser defaults when music sound is off', () => {
        for (const headphones of [true, false]) {
            const constraints = buildAudioConstraints({ musicSound: false, headphones });
            expect(constraints).not.toHaveProperty('echoCancellation');
            expect(constraints).not.toHaveProperty('noiseSuppression');
            expect(constraints).not.toHaveProperty('autoGainControl');
        }
    });

    it('defaults to music sound on and headphones off', () => {
        expect(DEFAULT_MUSIC_AUDIO_SETTINGS).toEqual({ musicSound: true, headphones: false });
    });
});

describe('applyAudioTrackHint', () => {
    it("sets contentHint to 'music' while music sound is on", () => {
        const track = { contentHint: '' };
        applyAudioTrackHint(track, { musicSound: true, headphones: false });
        expect(track.contentHint).toBe('music');
    });

    it('clears the music hint when music sound is off', () => {
        const track = { contentHint: 'music' };
        applyAudioTrackHint(track, { musicSound: false, headphones: false });
        expect(track.contentHint).toBe('');
    });
});

describe('formatAppliedAudioSettings', () => {
    it('reports processing the browser turned off', () => {
        const track = trackWithSettings({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
        expect(formatAppliedAudioSettings(track)).toBe(
            'Your browser applied: echo control off, noise trimming off, volume levelling off.',
        );
    });

    it('reports what the browser applied even when it differs from the request', () => {
        const track = trackWithSettings({ echoCancellation: true, noiseSuppression: false, autoGainControl: true });
        expect(formatAppliedAudioSettings(track)).toBe(
            'Your browser applied: echo control on, noise trimming off, volume levelling on.',
        );
    });
});

describe('mungeOpusSdp', () => {
    it('sets the Opus music parameters on the existing fmtp line', () => {
        const munged = mungeOpusSdp(CHROME_OFFER);
        const opusFmtp = munged.split('\r\n').filter((line) => line.startsWith('a=fmtp:111 '));
        expect(opusFmtp).toEqual(['a=fmtp:111 minptime=10;maxaveragebitrate=128000;useinbandfec=1;usedtx=0;stereo=0']);
        expect(munged).toContain('maxaveragebitrate=128000;useinbandfec=1;usedtx=0');
    });

    it('leaves non-Opus lines and line endings untouched', () => {
        const munged = mungeOpusSdp(CHROME_OFFER);
        expect(munged).toContain('a=fmtp:63 111/111\r\n');
        expect(munged.replace(/^a=fmtp:111 .*$/m, '')).toBe(CHROME_OFFER.replace(/^a=fmtp:111 .*$/m, ''));
    });

    it('adds an fmtp line when Opus has none', () => {
        const sdp = ['m=audio 9 UDP/TLS/RTP/SAVPF 109', 'a=rtpmap:109 opus/48000/2', 'a=sendrecv', ''].join('\n');
        expect(mungeOpusSdp(sdp)).toBe(
            [
                'm=audio 9 UDP/TLS/RTP/SAVPF 109',
                'a=rtpmap:109 opus/48000/2',
                'a=fmtp:109 maxaveragebitrate=128000;useinbandfec=1;usedtx=0;stereo=0',
                'a=sendrecv',
                '',
            ].join('\n'),
        );
    });

    it('returns SDP without Opus unchanged', () => {
        const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\n';
        expect(mungeOpusSdp(sdp)).toBe(sdp);
    });
});

describe('withMusicSenderPriority', () => {
    it("ranks the audio sender's priority above video's", () => {
        const audio = withMusicSenderPriority('audio', { encodings: [{}] });
        const video = withMusicSenderPriority('video', { encodings: [{ maxBitrate: 1_500_000 }] });
        const audioEncoding = audio.encodings[0]!;
        const videoEncoding = video.encodings[0]!;

        expect(PRIORITY_RANK[audioEncoding.priority!]).toBeGreaterThan(PRIORITY_RANK[videoEncoding.priority!]);
        expect(PRIORITY_RANK[audioEncoding.networkPriority!]).toBeGreaterThan(
            PRIORITY_RANK[videoEncoding.networkPriority!],
        );
        expect(videoEncoding.maxBitrate).toBe(1_500_000);
    });

    it('makes video drop resolution before frame rate under load', () => {
        expect(withMusicSenderPriority('video', { encodings: [] }).degradationPreference).toBe('maintain-framerate');
        expect(withMusicSenderPriority('audio', { encodings: [] }).encodings).toHaveLength(1);
    });
});

describe('mapMediaError', () => {
    it.each([
        ['NotAllowedError', 'denied'],
        ['NotFoundError', 'no-device'],
        ['NotReadableError', 'in-use'],
    ])('maps %s to %s', (name, state) => {
        expect(mapMediaError(new DOMException('getUserMedia failed', name))).toBe(state);
    });

    it('treats an unrecognised failure as the device being unavailable', () => {
        expect(mapMediaError(new Error('boom'))).toBe('in-use');
        expect(mapMediaError(undefined)).toBe('in-use');
    });
});

describe('getDeniedSettingsHelp', () => {
    const AGENTS = {
        iosSafari:
            'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
        macSafari:
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
        chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
        firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0',
    };

    it('gives each browser its own plain-words path to the camera and microphone setting', () => {
        const help = Object.values(AGENTS).map(getDeniedSettingsHelp);
        expect(new Set(help).size).toBe(help.length);
        for (const text of help) {
            expect(text).toMatch(/camera/i);
            expect(text).toMatch(/microphone/i);
        }
        expect(getDeniedSettingsHelp(AGENTS.iosSafari)).toContain('Settings app');
        expect(getDeniedSettingsHelp(AGENTS.macSafari)).toContain('Settings for This Website');
        expect(getDeniedSettingsHelp(AGENTS.chrome)).toContain('Site settings');
    });

    it('falls back to general guidance for an unknown browser', () => {
        expect(getDeniedSettingsHelp('SomeBrowser/1.0')).toBe(
            "Open your browser's site settings for Cleffy, allow the camera and microphone, then reload the page.",
        );
    });
});

describe('enumerateCallDevices', () => {
    const device = (kind: MediaDeviceKind, deviceId: string, label = '') =>
        ({ kind, deviceId, label, groupId: '' }) as MediaDeviceInfo;

    it('partitions cameras, microphones and speakers', async () => {
        const mediaDevices = {
            enumerateDevices: async () => [
                device('audioinput', 'mic-1', 'Built-in Microphone'),
                device('videoinput', 'cam-1', 'FaceTime HD Camera'),
                device('audiooutput', 'out-1', 'Headphones'),
                device('audioinput', 'mic-2', 'USB Piano Mic'),
            ],
        };
        await expect(enumerateCallDevices(mediaDevices)).resolves.toEqual({
            cameras: [{ deviceId: 'cam-1', label: 'FaceTime HD Camera' }],
            microphones: [
                { deviceId: 'mic-1', label: 'Built-in Microphone' },
                { deviceId: 'mic-2', label: 'USB Piano Mic' },
            ],
            speakers: [{ deviceId: 'out-1', label: 'Headphones' }],
        });
    });

    it('skips pre-permission placeholders and names unlabelled devices', async () => {
        const mediaDevices = {
            enumerateDevices: async () => [
                device('videoinput', ''),
                device('videoinput', 'cam-1'),
                device('videoinput', 'cam-2'),
            ],
        };
        const { cameras } = await enumerateCallDevices(mediaDevices);
        expect(cameras).toEqual([
            { deviceId: 'cam-1', label: 'Camera 1' },
            { deviceId: 'cam-2', label: 'Camera 2' },
        ]);
    });
});

describe('media preferences', () => {
    function memoryStorage() {
        const items = new Map<string, string>();
        return {
            getItem: (key: string) => items.get(key) ?? null,
            setItem: (key: string, value: string) => void items.set(key, value),
        };
    }

    const chosen: MediaPreferences = {
        musicSound: false,
        headphones: true,
        cameraId: 'cam-2',
        microphoneId: 'mic-2',
        speakerId: 'out-1',
    };

    it('round-trips the chosen devices and music settings', () => {
        const storage = memoryStorage();
        saveMediaPreferences(chosen, storage);
        expect(loadMediaPreferences(storage)).toEqual(chosen);
    });

    it('defaults to music sound on, headphones off and no chosen devices', () => {
        expect(loadMediaPreferences(memoryStorage())).toEqual({
            musicSound: true,
            headphones: false,
            cameraId: null,
            microphoneId: null,
            speakerId: null,
        });
        expect(loadMediaPreferences(null)).toEqual(DEFAULT_MEDIA_PREFERENCES);
    });

    it('ignores corrupt or mistyped stored values', () => {
        const storage = memoryStorage();
        storage.setItem('cleffy:call-media', '{not json');
        expect(loadMediaPreferences(storage)).toEqual(DEFAULT_MEDIA_PREFERENCES);

        storage.setItem(
            'cleffy:call-media',
            JSON.stringify({ musicSound: 'yes', headphones: true, cameraId: 7, speakerId: 'out-1' }),
        );
        expect(loadMediaPreferences(storage)).toEqual({
            ...DEFAULT_MEDIA_PREFERENCES,
            headphones: true,
            speakerId: 'out-1',
        });
    });

    it('survives storage that throws', () => {
        const throwing = {
            getItem: () => {
                throw new DOMException('denied', 'SecurityError');
            },
            setItem: () => {
                throw new DOMException('full', 'QuotaExceededError');
            },
        };
        expect(() => saveMediaPreferences(chosen, throwing)).not.toThrow();
        expect(loadMediaPreferences(throwing)).toEqual(DEFAULT_MEDIA_PREFERENCES);
    });
});

describe('createAudioLevelMeter', () => {
    function fakeAudio(samplesPerFrame: number[][]) {
        const frames: FrameRequestCallback[] = [];
        let nextFrame = 0;
        const analyser = {
            fftSize: 0,
            getFloatTimeDomainData: vi.fn((target: Float32Array) => {
                const values = samplesPerFrame.shift() ?? [0];
                target.fill(0);
                values.forEach((value, index) => {
                    target[index] = value;
                });
                if (values.length < target.length) {
                    target.fill(values[0]!, values.length);
                }
            }),
        };
        const source = { connect: vi.fn(), disconnect: vi.fn() };
        const context = {
            createMediaStreamSource: vi.fn(() => source),
            createAnalyser: vi.fn(() => analyser),
            close: vi.fn(async () => undefined),
        };
        const cancelled: number[] = [];
        const options = {
            createAudioContext: () => context as unknown as AudioContext,
            requestFrame: (callback: FrameRequestCallback) => {
                frames.push(callback);
                return ++nextFrame;
            },
            cancelFrame: (handle: number) => void cancelled.push(handle),
        };
        const runFrame = () => frames.shift()?.(0);
        return { analyser, source, context, cancelled, frames, options, runFrame };
    }

    it('samples the analyser once per animation frame and reports a level in [0, 1]', () => {
        const audio = fakeAudio([[0], [0.5], [3]]);
        const levels: number[] = [];
        const stream = {} as MediaStream;

        createAudioLevelMeter(stream, { ...audio.options, onLevel: (level) => levels.push(level) });
        expect(audio.context.createMediaStreamSource).toHaveBeenCalledWith(stream);
        expect(audio.source.connect).toHaveBeenCalledWith(audio.analyser);
        expect(levels).toEqual([]);

        audio.runFrame();
        audio.runFrame();
        audio.runFrame();

        expect(audio.analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(3);
        expect(levels[0]).toBe(0);
        expect(levels[1]).toBeCloseTo(0.5);
        expect(levels[2]).toBe(1);
        expect(audio.frames).toHaveLength(1);
    });

    it('stops sampling and releases the audio graph when stopped', () => {
        const audio = fakeAudio([]);
        const onLevel = vi.fn();
        const meter = createAudioLevelMeter({} as MediaStream, { ...audio.options, onLevel });
        audio.runFrame();

        meter.stop();
        meter.stop();

        expect(audio.cancelled).toEqual([2]);
        expect(audio.source.disconnect).toHaveBeenCalledTimes(1);
        expect(audio.context.close).toHaveBeenCalledTimes(1);
    });

    it('schedules no further frame when stopped from inside a level callback', () => {
        const audio = fakeAudio([]);
        const meter = createAudioLevelMeter({} as MediaStream, { ...audio.options, onLevel: () => meter.stop() });
        audio.runFrame();
        expect(audio.frames).toHaveLength(0);
        expect(audio.context.close).toHaveBeenCalledTimes(1);
    });
});

function createFakeTrack(kind: 'audio' | 'video', id: string, ops?: string[]): MediaStreamTrack {
    let readyState: MediaStreamTrackState = 'live';
    const track = {
        kind,
        id,
        contentHint: '',
        get readyState() {
            return readyState;
        },
        stop: vi.fn(() => {
            if (readyState === 'ended') {
                return;
            }
            readyState = 'ended';
            ops?.push(`stop:${id}`);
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

function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function createStartedEngine(ops: string[]) {
    const sentMessages: unknown[] = [];
    const setLocalDescription = vi.fn(async () => {
        ops.push('setLocalDescription');
    });
    const addTransceiver = vi.fn((kind: MediaStreamTrack | string): PeerConnectionTransceiverLike => {
        const label = typeof kind === 'string' ? kind : kind.kind;
        ops.push(`addTransceiver:${label}`);
        return {
            sender: {
                replaceTrack: vi.fn(async (track: MediaStreamTrack | null) => {
                    ops.push(`replaceTrack:${label}:${track?.id ?? 'null'}`);
                }),
            },
        };
    });

    const pc: PeerConnectionLike = {
        signalingState: 'stable',
        localDescription: null,
        remoteDescription: null,
        iceConnectionState: 'connected',
        onnegotiationneeded: null,
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ontrack: null,
        addTransceiver,
        setLocalDescription,
        setRemoteDescription: vi.fn(async () => undefined),
        addIceCandidate: vi.fn(async () => undefined),
        restartIce: vi.fn(),
        setConfiguration: vi.fn(),
        getStats: vi.fn(async () => new Map()),
        close: vi.fn(),
    };

    const channel: CallSignalingChannel = {
        send: vi.fn(async (message) => {
            sentMessages.push(message);
            return true;
        }),
        setPresence: vi.fn(),
    };

    const engine = new CallPeerEngine({
        role: 'teacher',
        selfId: 'teacher-1',
        scoreId: 'score-1',
        studentId: 'student-1',
        channel,
        createPeerConnection: () => pc,
        fetchIce: async () => ({
            ok: true,
            iceServers: [{ urls: 'stun:stun.example.test:3478' }],
            ttlSeconds: 3600,
            relay: false,
        }),
    });

    await engine.start();
    return { engine, pc, sentMessages, addTransceiver, setLocalDescription };
}

describe('acquireLocalMedia', () => {
    it('passes music sound constraints with headphones and applies contentHint', async () => {
        const audio = createFakeTrack('audio', 'mic-1');
        const video = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn(async () => createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            settings: { musicSound: true, headphones: true },
        });

        expect(result.ok).toBe(true);
        expect(getUserMedia).toHaveBeenCalledWith({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            video: true,
        });
        expect(audio.contentHint).toBe('music');
    });

    it('keeps echo cancellation on without headphones and applies contentHint', async () => {
        const audio = createFakeTrack('audio', 'mic-1');
        const video = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn(async () => createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            settings: { musicSound: true, headphones: false },
        });

        expect(result.ok).toBe(true);
        expect(getUserMedia).toHaveBeenCalledWith({
            audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
            video: true,
        });
        expect(audio.contentHint).toBe('music');
    });

    it('uses browser defaults and clears contentHint when music sound is off', async () => {
        const audio = createFakeTrack('audio', 'mic-1');
        audio.contentHint = 'music';
        const video = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn(async () => createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            settings: { musicSound: false, headphones: true },
        });

        expect(result.ok).toBe(true);
        expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: true });
        expect(audio.contentHint).toBe('');
    });

    it('retries once without stale saved deviceIds on OverconstrainedError while keeping music constraints', async () => {
        const audio = createFakeTrack('audio', 'mic-fallback');
        const video = createFakeTrack('video', 'cam-fallback');
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValueOnce(new DOMException('stale device', 'OverconstrainedError'))
            .mockResolvedValueOnce(createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            settings: { musicSound: true, headphones: true },
            cameraId: 'stale-cam',
            microphoneId: 'stale-mic',
        });

        expect(result).toMatchObject({ ok: true, retriedWithoutDeviceId: true });
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(getUserMedia).toHaveBeenNthCalledWith(1, {
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                deviceId: { exact: 'stale-mic' },
            },
            video: { deviceId: { exact: 'stale-cam' } },
        });
        expect(getUserMedia).toHaveBeenNthCalledWith(2, {
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            video: true,
        });
        expect(audio.contentHint).toBe('music');
    });

    it('does not retry a second time or when no saved deviceId was supplied', async () => {
        const retryFails = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValue(new DOMException('still constrained', 'OverconstrainedError'));

        const withSaved = await acquireLocalMedia({
            mediaDevices: { getUserMedia: retryFails },
            cameraId: 'stale-cam',
        });
        expect(withSaved).toMatchObject({ ok: false, failure: 'no-device' });
        expect(retryFails).toHaveBeenCalledTimes(2);

        const withoutSaved = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValue(new DOMException('bad constraint', 'OverconstrainedError'));
        const noDevice = await acquireLocalMedia({ mediaDevices: { getUserMedia: withoutSaved } });
        expect(noDevice).toMatchObject({ ok: false, failure: 'no-device' });
        expect(withoutSaved).toHaveBeenCalledTimes(1);
    });

    it('stops acquired tracks when setLocalStream rejects', async () => {
        const audio = createFakeTrack('audio', 'mic-1');
        const video = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn(async () => createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            setLocalStream: async () => {
                throw new DOMException('sender failed', 'NotReadableError');
            },
        });

        expect(result).toMatchObject({ ok: false, failure: 'in-use' });
        expect(audio.stop).toHaveBeenCalledTimes(1);
        expect(video.stop).toHaveBeenCalledTimes(1);
    });
});

describe('switchLocalMediaTrack', () => {
    it('passes music sound constraints with and without headphones, applies contentHint, and retries without stale deviceId', async () => {
        const mic1 = createFakeTrack('audio', 'mic-1');
        const cam1 = createFakeTrack('video', 'cam-1');
        const mic2 = createFakeTrack('audio', 'mic-2');
        const mic3 = createFakeTrack('audio', 'mic-3');
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValueOnce(new DOMException('stale mic', 'OverconstrainedError'))
            .mockResolvedValueOnce(createFakeStream([mic2]))
            .mockResolvedValueOnce(createFakeStream([mic3]));

        const firstSwitch = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: createFakeStream([mic1, cam1]),
            deviceId: 'stale-mic',
            settings: { musicSound: true, headphones: true },
            mediaDevices: { getUserMedia },
            createMediaStream: createFakeStream,
        });

        expect(firstSwitch.ok).toBe(true);
        if (!firstSwitch.ok) throw new Error('expected ok');
        expect(firstSwitch.retriedWithoutDeviceId).toBe(true);
        expect(mic2.contentHint).toBe('music');
        expect(getUserMedia).toHaveBeenNthCalledWith(1, {
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                deviceId: { exact: 'stale-mic' },
            },
            video: false,
        });
        expect(getUserMedia).toHaveBeenNthCalledWith(2, {
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            video: false,
        });

        const secondSwitch = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: firstSwitch.stream,
            deviceId: 'mic-usb',
            settings: { musicSound: true, headphones: false },
            mediaDevices: { getUserMedia },
            createMediaStream: createFakeStream,
        });

        expect(secondSwitch.ok).toBe(true);
        expect(mic3.contentHint).toBe('music');
        expect(getUserMedia).toHaveBeenNthCalledWith(3, {
            audio: {
                echoCancellation: true,
                noiseSuppression: false,
                autoGainControl: false,
                deviceId: { exact: 'mic-usb' },
            },
            video: false,
        });
    });

    it('stops the old microphone before getUserMedia, calls replaceTrack via CallPeerEngine.setLocalStream, and does not renegotiate', async () => {
        const ops: string[] = [];
        const { engine, sentMessages, addTransceiver, setLocalDescription } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const mic2 = createFakeTrack('audio', 'mic-2', ops);

        const mediaDevices = {
            getUserMedia: vi.fn(async (constraints?: MediaStreamConstraints) => {
                ops.push(
                    `getUserMedia:${constraints?.audio ? 'audio' : 'none'}:${constraints?.video ? 'video' : 'none'}`,
                );
                return constraints?.video ? createFakeStream([mic1, cam1]) : createFakeStream([mic2]);
            }),
        };

        const acquired = await acquireLocalMedia({
            mediaDevices,
            settings: { musicSound: true, headphones: false },
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });
        expect(acquired.ok).toBe(true);
        if (!acquired.ok) throw new Error('expected ok');

        ops.length = 0;

        const switched = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: acquired.stream,
            deviceId: 'mic-2',
            settings: { musicSound: true, headphones: true },
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(switched.ok).toBe(true);
        expect(ops).toEqual([
            'stop:mic-1',
            'getUserMedia:audio:none',
            'replaceTrack:audio:mic-2',
            'replaceTrack:video:cam-1',
        ]);
        expect(cam1.stop).not.toHaveBeenCalled();
        expect(mic2.contentHint).toBe('music');
        expect(addTransceiver).toHaveBeenCalledTimes(2);
        expect(setLocalDescription).not.toHaveBeenCalled();
        expect(sentMessages).toEqual([]);
        engine.leave();
    });

    it('stops the old camera before getUserMedia, calls replaceTrack via CallPeerEngine.setLocalStream, and does not renegotiate', async () => {
        const ops: string[] = [];
        const { engine, sentMessages, addTransceiver, setLocalDescription } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const cam2 = createFakeTrack('video', 'cam-2', ops);

        const mediaDevices = {
            getUserMedia: vi.fn(async (constraints?: MediaStreamConstraints) => {
                ops.push(
                    `getUserMedia:${constraints?.audio ? 'audio' : 'none'}:${constraints?.video ? 'video' : 'none'}`,
                );
                return constraints?.audio ? createFakeStream([mic1, cam1]) : createFakeStream([cam2]);
            }),
        };

        const acquired = await acquireLocalMedia({
            mediaDevices,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });
        expect(acquired.ok).toBe(true);
        if (!acquired.ok) throw new Error('expected ok');

        ops.length = 0;

        const switched = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: acquired.stream,
            deviceId: 'cam-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(switched.ok).toBe(true);
        expect(ops).toEqual([
            'stop:cam-1',
            'getUserMedia:none:video',
            'replaceTrack:audio:mic-1',
            'replaceTrack:video:cam-2',
        ]);
        expect(mic1.stop).not.toHaveBeenCalled();
        expect(addTransceiver).toHaveBeenCalledTimes(2);
        expect(setLocalDescription).not.toHaveBeenCalled();
        expect(sentMessages).toEqual([]);
        engine.leave();
    });

    it('serializes concurrent getUserMedia calls on the same mediaDevices', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const mic2 = createFakeTrack('audio', 'mic-2', ops);
        const cam2 = createFakeTrack('video', 'cam-2', ops);

        const firstRequest = createDeferred<MediaStream>();
        const secondRequest = createDeferred<MediaStream>();
        let inFlight = 0;
        let maxConcurrent = 0;
        let callIndex = 0;

        const mediaDevices = {
            getUserMedia: vi.fn(async () => {
                inFlight += 1;
                maxConcurrent = Math.max(maxConcurrent, inFlight);
                callIndex += 1;
                const current = callIndex;
                ops.push(`start:${current}`);
                try {
                    return current === 1 ? await firstRequest.promise : await secondRequest.promise;
                } finally {
                    ops.push(`end:${current}`);
                    inFlight -= 1;
                }
            }),
        };

        let activeStream: MediaStream | null = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(activeStream);
        ops.length = 0;

        const micSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: () => activeStream,
            deviceId: 'mic-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        }).then((result) => {
            if (result.ok) activeStream = result.stream;
            return result;
        });

        const camSwitch = switchLocalMediaTrack({
            kind: 'video',
            currentStream: () => activeStream,
            deviceId: 'cam-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        }).then((result) => {
            if (result.ok) activeStream = result.stream;
            return result;
        });

        await Promise.resolve();
        expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
        expect(cam1.stop).not.toHaveBeenCalled();

        firstRequest.resolve(createFakeStream([mic2]));
        await micSwitch;
        expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);

        secondRequest.resolve(createFakeStream([cam2]));
        const camResult = await camSwitch;

        expect(maxConcurrent).toBe(1);
        expect(camResult.ok).toBe(true);
        expect(activeStream?.getTracks()).toEqual([mic2, cam2]);
        expect(ops.indexOf('end:1')).toBeLessThan(ops.indexOf('stop:cam-1'));
        expect(ops.indexOf('stop:cam-1')).toBeLessThan(ops.indexOf('start:2'));
        engine.leave();
    });

    it('chains queued switches against the preceding switch result even when given a snapshot stream', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const mic2 = createFakeTrack('audio', 'mic-2', ops);
        const cam2 = createFakeTrack('video', 'cam-2', ops);

        const firstRequest = createDeferred<MediaStream>();
        const secondRequest = createDeferred<MediaStream>();
        let callIndex = 0;

        const mediaDevices = {
            getUserMedia: vi.fn(async () => {
                callIndex += 1;
                const current = callIndex;
                ops.push(`start:${current}`);
                return current === 1 ? await firstRequest.promise : await secondRequest.promise;
            }),
        };

        const initialStream = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const micSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: initialStream,
            deviceId: 'mic-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        const camSwitch = switchLocalMediaTrack({
            kind: 'video',
            currentStream: initialStream,
            deviceId: 'cam-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        firstRequest.resolve(createFakeStream([mic2]));
        await micSwitch;

        secondRequest.resolve(createFakeStream([cam2]));
        const camResult = await camSwitch;

        expect(camResult.ok).toBe(true);
        if (!camResult.ok) throw new Error('expected ok');
        expect(camResult.stream.getTracks()).toEqual([mic2, cam2]);
        expect(mic2.readyState).toBe('live');
        expect(cam2.readyState).toBe('live');
        expect(mic1.readyState).toBe('ended');
        expect(cam1.readyState).toBe('ended');
        expect(ops).toContain('replaceTrack:audio:mic-2');
        expect(ops).not.toContain('replaceTrack:audio:mic-1');
        engine.leave();
    });

    it('stops the first replacement track before starting a second queued microphone switch with a snapshot stream', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const mic2 = createFakeTrack('audio', 'mic-2', ops);
        const mic3 = createFakeTrack('audio', 'mic-3', ops);

        const firstRequest = createDeferred<MediaStream>();
        const secondRequest = createDeferred<MediaStream>();
        let callIndex = 0;

        const mediaDevices = {
            getUserMedia: vi.fn(async () => {
                callIndex += 1;
                const current = callIndex;
                ops.push(`start:${current}`);
                return current === 1 ? await firstRequest.promise : await secondRequest.promise;
            }),
        };

        const initialStream = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const firstSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: initialStream,
            deviceId: 'mic-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        const secondSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: initialStream,
            deviceId: 'mic-3',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        firstRequest.resolve(createFakeStream([mic2]));
        await firstSwitch;
        await Promise.resolve();

        expect(mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
        expect(mic2.readyState).toBe('ended');
        expect(ops.indexOf('stop:mic-2')).toBeGreaterThan(-1);
        expect(ops.indexOf('stop:mic-2')).toBeLessThan(ops.indexOf('start:2'));

        secondRequest.resolve(createFakeStream([mic3]));
        const secondResult = await secondSwitch;

        expect(secondResult.ok).toBe(true);
        if (!secondResult.ok) throw new Error('expected ok');
        expect(secondResult.stream.getTracks()).toEqual([mic3, cam1]);
        expect(mic3.readyState).toBe('live');
        expect(cam1.readyState).toBe('live');
        expect(cam1.stop).not.toHaveBeenCalled();
        engine.leave();
    });

    it('propagates a detached stream to a queued switch after NotReadableError and stops an in-flight acquireLocalMedia track', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const cam2 = createFakeTrack('video', 'cam-2', ops);

        const firstRequest = createDeferred<MediaStream>();
        const secondRequest = createDeferred<MediaStream>();
        let callIndex = 0;

        const mediaDevices = {
            getUserMedia: vi.fn(async () => {
                callIndex += 1;
                const current = callIndex;
                ops.push(`start:${current}`);
                return current === 1 ? await firstRequest.promise : await secondRequest.promise;
            }),
        };

        const initialStream = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const failedMic = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: initialStream,
            deviceId: 'mic-busy',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        const queuedCam = switchLocalMediaTrack({
            kind: 'video',
            currentStream: initialStream,
            deviceId: 'cam-2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        firstRequest.reject(new DOMException('Mic in use', 'NotReadableError'));
        const failedResult = await failedMic;
        expect(failedResult).toMatchObject({ ok: false, failure: 'in-use' });

        secondRequest.resolve(createFakeStream([cam2]));
        const camResult = await queuedCam;
        expect(camResult.ok).toBe(true);
        if (!camResult.ok) throw new Error('expected ok');
        expect(camResult.stream.getTracks()).toEqual([cam2]);
        expect(ops).not.toContain('replaceTrack:audio:mic-1');

        const micA = createFakeTrack('audio', 'mic-a', ops);
        const camA = createFakeTrack('video', 'cam-a', ops);
        const micB = createFakeTrack('audio', 'mic-b', ops);
        const acquireDeferred = createDeferred<MediaStream>();
        const switchDeferred = createDeferred<MediaStream>();
        let burstCall = 0;
        const burstDevices = {
            getUserMedia: vi.fn(async () => {
                burstCall += 1;
                const current = burstCall;
                ops.push(`burst:${current}`);
                return current === 1 ? await acquireDeferred.promise : await switchDeferred.promise;
            }),
        };

        ops.length = 0;
        const setLocalStream = (stream: MediaStream | null) => engine.setLocalStream(stream);
        const acquirePromise = acquireLocalMedia({
            mediaDevices: burstDevices,
            setLocalStream,
        });
        const queuedMicSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: null,
            deviceId: 'mic-b',
            mediaDevices: burstDevices,
            createMediaStream: createFakeStream,
            setLocalStream,
        });

        acquireDeferred.resolve(createFakeStream([micA, camA]));
        await acquirePromise;
        await Promise.resolve();

        expect(micA.readyState).toBe('ended');
        expect(ops.indexOf('stop:mic-a')).toBeLessThan(ops.indexOf('burst:2'));

        switchDeferred.resolve(createFakeStream([micB]));
        const switchedAfterAcquire = await queuedMicSwitch;
        expect(switchedAfterAcquire.ok).toBe(true);
        if (!switchedAfterAcquire.ok) throw new Error('expected ok');
        expect(switchedAfterAcquire.stream.getTracks()).toEqual([micB, camA]);
        expect(camA.readyState).toBe('live');

        const micFresh = createFakeTrack('audio', 'mic-fresh', ops);
        const camFresh = createFakeTrack('video', 'cam-fresh', ops);
        const micNext = createFakeTrack('audio', 'mic-next', ops);
        burstDevices.getUserMedia.mockResolvedValueOnce(createFakeStream([micNext]));
        const freshResult = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: createFakeStream([micFresh, camFresh]),
            deviceId: 'mic-next',
            mediaDevices: burstDevices,
            createMediaStream: createFakeStream,
        });
        expect(freshResult.ok).toBe(true);
        if (!freshResult.ok) throw new Error('expected ok');
        expect(micFresh.readyState).toBe('ended');
        expect(micB.readyState).toBe('live');
        expect(freshResult.stream.getTracks()).toEqual([micNext, camFresh]);
        engine.leave();
    });

    it.each(['snapshot', 'getter'] as const)(
        'keeps a separate acquireLocalMedia serialized without overriding the active call stream (%s)',
        async (mode) => {
            const ops: string[] = [];
            const { engine, sentMessages, addTransceiver, setLocalDescription } = await createStartedEngine(ops);
            const mic1 = createFakeTrack('audio', 'mic-1', ops);
            const cam1 = createFakeTrack('video', 'cam-1', ops);
            const previewMic = createFakeTrack('audio', 'previewMic', ops);
            const previewCam = createFakeTrack('video', 'previewCam', ops);
            const mic2 = createFakeTrack('audio', 'mic-2', ops);
            const previewDeferred = createDeferred<MediaStream>();

            let inFlight = 0;
            let maxConcurrent = 0;
            let previewPending = false;
            const mediaDevices = {
                getUserMedia: vi.fn(async (constraints?: MediaStreamConstraints) => {
                    inFlight += 1;
                    maxConcurrent = Math.max(maxConcurrent, inFlight);
                    ops.push(
                        `getUserMedia:${constraints?.audio ? 'audio' : 'none'}:${constraints?.video ? 'video' : 'none'}`,
                    );
                    try {
                        if (previewPending) {
                            previewPending = false;
                            return await previewDeferred.promise;
                        }
                        return constraints?.video ? createFakeStream([mic1, cam1]) : createFakeStream([mic2]);
                    } finally {
                        inFlight -= 1;
                    }
                }),
            };

            const acquired = await acquireLocalMedia({
                mediaDevices,
                settings: { musicSound: true, headphones: false },
                setLocalStream: (stream) => engine.setLocalStream(stream),
            });
            expect(acquired.ok).toBe(true);
            if (!acquired.ok) throw new Error('expected ok');

            let activeStream: MediaStream | null = acquired.stream;
            ops.length = 0;

            previewPending = true;
            const pending = acquireLocalMedia({ mediaDevices });
            const switchPromise = switchLocalMediaTrack({
                kind: 'audio',
                currentStream: mode === 'snapshot' ? acquired.stream : () => activeStream,
                deviceId: 'mic-2',
                settings: { musicSound: true, headphones: true },
                mediaDevices,
                createMediaStream: createFakeStream,
                setLocalStream: (stream) => engine.setLocalStream(stream),
            });

            await Promise.resolve();
            expect(mic1.stop).not.toHaveBeenCalled();

            previewDeferred.resolve(createFakeStream([previewMic, previewCam]));
            const switched = await switchPromise;
            const previewResult = await pending;

            expect(previewResult.ok).toBe(true);
            expect(switched.ok).toBe(true);
            if (!switched.ok) throw new Error('expected ok');
            activeStream = switched.stream;

            expect(maxConcurrent).toBe(1);
            expect(ops).toEqual([
                'getUserMedia:audio:video',
                'stop:mic-1',
                'getUserMedia:audio:none',
                'replaceTrack:audio:mic-2',
                'replaceTrack:video:cam-1',
            ]);
            expect(switched.stream.getTracks()).toEqual([mic2, cam1]);
            expect(previewMic.stop).not.toHaveBeenCalled();
            expect(previewCam.stop).not.toHaveBeenCalled();
            expect(previewMic.readyState).toBe('live');
            expect(previewCam.readyState).toBe('live');
            expect(cam1.stop).not.toHaveBeenCalled();
            expect(addTransceiver).toHaveBeenCalledTimes(2);
            expect(setLocalDescription).not.toHaveBeenCalled();
            expect(sentMessages).toEqual([]);
            engine.leave();
        },
    );

    it('isolates stream updates across separate calls sharing mediaDevices while keeping getUserMedia serialized', async () => {
        const opsA: string[] = [];
        const opsB: string[] = [];
        const callA = await createStartedEngine(opsA);
        const callB = await createStartedEngine(opsB);

        const micA1 = createFakeTrack('audio', 'mic-a1', opsA);
        const camA1 = createFakeTrack('video', 'cam-a1', opsA);
        const micA2 = createFakeTrack('audio', 'mic-a2', opsA);
        const camA2 = createFakeTrack('video', 'cam-a2', opsA);
        const micB1 = createFakeTrack('audio', 'mic-b1', opsB);
        const camB1 = createFakeTrack('video', 'cam-b1', opsB);
        const micB2 = createFakeTrack('audio', 'mic-b2', opsB);

        const streamA = createFakeStream([micA1, camA1]);
        const streamB = createFakeStream([micB1, camB1]);
        await callA.engine.setLocalStream(streamA);
        await callB.engine.setLocalStream(streamB);
        opsA.length = 0;
        opsB.length = 0;

        const requests = [createDeferred<MediaStream>(), createDeferred<MediaStream>(), createDeferred<MediaStream>()];
        let inFlight = 0;
        let maxConcurrent = 0;
        let callIndex = 0;
        const mediaDevices = {
            getUserMedia: vi.fn(async () => {
                inFlight += 1;
                maxConcurrent = Math.max(maxConcurrent, inFlight);
                const deferred = requests[callIndex++]!;
                try {
                    return await deferred.promise;
                } finally {
                    inFlight -= 1;
                }
            }),
        };

        const switchA1 = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: streamA,
            deviceId: 'mic-a2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => callA.engine.setLocalStream(stream),
        });
        const switchB1 = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: streamB,
            deviceId: 'mic-b2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => callB.engine.setLocalStream(stream),
        });
        const switchA2 = switchLocalMediaTrack({
            kind: 'video',
            currentStream: streamA,
            deviceId: 'cam-a2',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => callA.engine.setLocalStream(stream),
        });

        requests[0]!.resolve(createFakeStream([micA2]));
        await switchA1;
        requests[1]!.resolve(createFakeStream([micB2]));
        await switchB1;
        requests[2]!.resolve(createFakeStream([camA2]));
        const resultA2 = await switchA2;
        const resultB1 = await switchB1;

        expect(maxConcurrent).toBe(1);
        expect(resultA2.ok).toBe(true);
        expect(resultB1.ok).toBe(true);
        if (!resultA2.ok || !resultB1.ok) throw new Error('expected ok');
        expect(resultA2.stream.getTracks()).toEqual([micA2, camA2]);
        expect(resultB1.stream.getTracks()).toEqual([micB2, camB1]);
        expect(opsA).toEqual([
            'stop:mic-a1',
            'replaceTrack:audio:mic-a2',
            'replaceTrack:video:cam-a1',
            'stop:cam-a1',
            'replaceTrack:audio:mic-a2',
            'replaceTrack:video:cam-a2',
        ]);
        expect(opsB).toEqual(['stop:mic-b1', 'replaceTrack:audio:mic-b2', 'replaceTrack:video:cam-b1']);

        const previewMic = createFakeTrack('audio', 'preview-mic');
        const previewCam = createFakeTrack('video', 'preview-cam');
        const recoveredMic = createFakeTrack('audio', 'recovered-mic');
        const previewOnlyDeferred = createDeferred<MediaStream>();
        const recoveredDeferred = createDeferred<MediaStream>();
        let secondWaveIndex = 0;
        const secondWaveDevices = {
            getUserMedia: vi.fn(async () => {
                secondWaveIndex += 1;
                return secondWaveIndex === 1 ? await previewOnlyDeferred.promise : await recoveredDeferred.promise;
            }),
        };

        const previewAcquire = acquireLocalMedia({ mediaDevices: secondWaveDevices });
        const nullSwitch = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: null,
            deviceId: 'recovered-mic',
            mediaDevices: secondWaveDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => callB.engine.setLocalStream(stream),
        });

        previewOnlyDeferred.resolve(createFakeStream([previewMic, previewCam]));
        await previewAcquire;
        recoveredDeferred.resolve(createFakeStream([recoveredMic]));
        const nullSwitchResult = await nullSwitch;

        expect(nullSwitchResult.ok).toBe(true);
        if (!nullSwitchResult.ok) throw new Error('expected ok');
        expect(nullSwitchResult.stream.getTracks()).toEqual([recoveredMic]);
        expect(previewMic.stop).not.toHaveBeenCalled();
        expect(previewCam.stop).not.toHaveBeenCalled();

        callA.engine.leave();
        callB.engine.leave();
    });

    it('cleans up on NotReadableError by detaching the dead track on CallPeerEngine and releasing the queue for retry', async () => {
        const ops: string[] = [];
        const { engine, sentMessages, setLocalDescription } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const cam3 = createFakeTrack('video', 'cam-3', ops);

        const mediaDevices = {
            getUserMedia: vi
                .fn<MediaDevices['getUserMedia']>()
                .mockRejectedValueOnce(new DOMException('Camera in use', 'NotReadableError'))
                .mockResolvedValueOnce(createFakeStream([cam3])),
        };

        const initialStream = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const failed = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: initialStream,
            deviceId: 'cam-busy',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(failed.ok).toBe(false);
        if (failed.ok) throw new Error('expected failure');
        expect(failed.failure).toBe('in-use');
        expect(failed.stream?.getTracks()).toEqual([mic1]);
        expect(ops).toEqual(['stop:cam-1', 'replaceTrack:audio:mic-1', 'replaceTrack:video:null']);
        expect(mic1.stop).not.toHaveBeenCalled();
        expect(setLocalDescription).not.toHaveBeenCalled();
        expect(sentMessages).toEqual([]);

        ops.length = 0;
        const recovered = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: failed.stream,
            deviceId: 'cam-3',
            mediaDevices,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(recovered.ok).toBe(true);
        if (!recovered.ok) throw new Error('expected recovery');
        expect(recovered.stream.getTracks()).toEqual([mic1, cam3]);
        expect(ops).toEqual(['replaceTrack:audio:mic-1', 'replaceTrack:video:cam-3']);
        engine.leave();
    });

    it('clears the engine local stream to null on NotReadableError when no live tracks remain', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const initialStream = createFakeStream([cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const result = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: initialStream,
            deviceId: 'cam-busy',
            mediaDevices: {
                getUserMedia: vi.fn().mockRejectedValue(new DOMException('Camera in use', 'NotReadableError')),
            },
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(result).toMatchObject({ ok: false, failure: 'in-use', stream: null });
        expect(ops).toEqual(['stop:cam-1', 'replaceTrack:audio:null', 'replaceTrack:video:null']);
        engine.leave();
    });

    it('retries camera switch once without stale deviceId on OverconstrainedError', async () => {
        const mic1 = createFakeTrack('audio', 'mic-1');
        const cam1 = createFakeTrack('video', 'cam-1');
        const camFallback = createFakeTrack('video', 'cam-fallback');
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValueOnce(new DOMException('stale camera', 'OverconstrainedError'))
            .mockResolvedValueOnce(createFakeStream([camFallback]));

        const result = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: createFakeStream([mic1, cam1]),
            deviceId: 'stale-cam',
            mediaDevices: { getUserMedia },
            createMediaStream: createFakeStream,
        });

        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('expected ok');
        expect(result.retriedWithoutDeviceId).toBe(true);
        expect(result.stream.getTracks()).toEqual([mic1, camFallback]);
        expect(getUserMedia).toHaveBeenNthCalledWith(1, { audio: false, video: { deviceId: { exact: 'stale-cam' } } });
        expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: false, video: true });
    });

    it('detaches a failed microphone switch on NotReadableError while keeping the live camera', async () => {
        const ops: string[] = [];
        const { engine, sentMessages, setLocalDescription } = await createStartedEngine(ops);
        const mic1 = createFakeTrack('audio', 'mic-1', ops);
        const cam1 = createFakeTrack('video', 'cam-1', ops);
        const initialStream = createFakeStream([mic1, cam1]);
        await engine.setLocalStream(initialStream);
        ops.length = 0;

        const result = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: initialStream,
            deviceId: 'mic-busy',
            mediaDevices: {
                getUserMedia: vi.fn().mockRejectedValue(new DOMException('Mic in use', 'NotReadableError')),
            },
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected failure');
        expect(result.failure).toBe('in-use');
        expect(result.stream?.getTracks()).toEqual([cam1]);
        expect(ops).toEqual(['stop:mic-1', 'replaceTrack:audio:null', 'replaceTrack:video:cam-1']);
        expect(cam1.stop).not.toHaveBeenCalled();
        expect(setLocalDescription).not.toHaveBeenCalled();
        expect(sentMessages).toEqual([]);
        engine.leave();
    });

    it('stops the replacement track and detaches the dead track when setLocalStream rejects', async () => {
        const mic1 = createFakeTrack('audio', 'mic-1');
        const cam1 = createFakeTrack('video', 'cam-1');
        const cam2 = createFakeTrack('video', 'cam-2');
        const setLocalStream = vi
            .fn<(stream: MediaStream | null) => Promise<void>>()
            .mockRejectedValueOnce(new DOMException('replaceTrack failed', 'NotReadableError'))
            .mockResolvedValueOnce(undefined);

        const result = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: createFakeStream([mic1, cam1]),
            deviceId: 'cam-2',
            mediaDevices: { getUserMedia: vi.fn(async () => createFakeStream([cam2])) },
            createMediaStream: createFakeStream,
            setLocalStream,
        });

        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('expected failure');
        expect(result.failure).toBe('in-use');
        expect(result.stream?.getTracks()).toEqual([mic1]);
        expect(cam1.stop).toHaveBeenCalledTimes(1);
        expect(cam2.stop).toHaveBeenCalledTimes(1);
        expect(mic1.stop).not.toHaveBeenCalled();
        expect(setLocalStream).toHaveBeenCalledTimes(2);
        expect(setLocalStream.mock.calls[1]?.[0]?.getTracks()).toEqual([mic1]);
    });
});
