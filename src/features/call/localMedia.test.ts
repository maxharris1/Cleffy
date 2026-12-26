import { describe, expect, it, onTestFinished, vi } from 'vitest';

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
import { CallPeerEngine, type PeerConnectionLike } from '@/features/call/peerConnection';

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

function pendingCapture() {
    let resolve!: (stream: MediaStream) => void;
    const promise = new Promise<MediaStream>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

async function createStartedEngine(ops: string[]) {
    const pc: PeerConnectionLike = {
        signalingState: 'stable',
        localDescription: null,
        remoteDescription: null,
        iceConnectionState: 'connected',
        onnegotiationneeded: null,
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ontrack: null,
        addTransceiver: vi.fn((kind: MediaStreamTrack | string) => ({
            sender: {
                async replaceTrack(track: MediaStreamTrack | null) {
                    ops.push(`replaceTrack:${kind}:${track?.id ?? 'null'}`);
                },
            },
        })),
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
    return { engine, pc, send };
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
        if (!result.ok) throw new Error('expected ok');
        expect(result.retriedWithoutDeviceId).toBe(false);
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

    it('does not retry a second time, without a saved deviceId, or on non-OverconstrainedError', async () => {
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

        const permissionDenied = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
        const denied = await acquireLocalMedia({
            mediaDevices: { getUserMedia: permissionDenied },
            microphoneId: 'saved-mic',
        });
        expect(denied).toMatchObject({ ok: false, failure: 'denied' });
        expect(permissionDenied).toHaveBeenCalledTimes(1);
    });

    it('returns no-device when mediaDevices is unavailable', async () => {
        const result = await acquireLocalMedia({ mediaDevices: null });
        expect(result).toMatchObject({ ok: false, failure: 'no-device' });
    });

    it('allows an independent mediaDevices to capture while a request is pending', async () => {
        const capture = pendingCapture();
        const first = acquireLocalMedia({ mediaDevices: { getUserMedia: () => capture.promise } });
        const getUserMedia = vi.fn(async () => createFakeStream([]));
        const second = acquireLocalMedia({ mediaDevices: { getUserMedia } });
        await Promise.resolve();
        expect(getUserMedia).toHaveBeenCalledOnce();
        capture.resolve(createFakeStream([]));
        await Promise.all([first, second]);
    });

    it('stops acquired tracks when setLocalStream rejects', async () => {
        const audio = createFakeTrack('audio', 'mic-1');
        const video = createFakeTrack('video', 'cam-1');
        const getUserMedia = vi.fn(async () => createFakeStream([audio, video]));

        const result = await acquireLocalMedia({
            mediaDevices: { getUserMedia },
            callKey: {},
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
    it('passes music sound constraints with and without headphones, applies contentHint, and retries once without stale deviceId', async () => {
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
        expect(firstSwitch.stream.getTracks()).toEqual([mic2, cam1]);
        expect(mic1.stop).toHaveBeenCalledTimes(1);
        expect(cam1.stop).not.toHaveBeenCalled();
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
        if (!secondSwitch.ok) throw new Error('expected ok');
        expect(secondSwitch.retriedWithoutDeviceId).toBe(false);
        expect(mic3.contentHint).toBe('music');
        expect(secondSwitch.stream.getTracks()).toEqual([mic3, cam1]);
        expect(mic2.stop).toHaveBeenCalledTimes(1);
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

    it('uses browser defaults and clears contentHint when music sound is off', async () => {
        const mic1 = createFakeTrack('audio', 'mic-1');
        const cam1 = createFakeTrack('video', 'cam-1');
        const mic2 = createFakeTrack('audio', 'mic-2');
        mic2.contentHint = 'music';
        const getUserMedia = vi.fn(async () => createFakeStream([mic2]));

        const result = await switchLocalMediaTrack({
            kind: 'audio',
            currentStream: createFakeStream([mic1, cam1]),
            settings: { musicSound: false, headphones: true },
            mediaDevices: { getUserMedia },
            createMediaStream: createFakeStream,
        });

        expect(result.ok).toBe(true);
        expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
        expect(mic2.contentHint).toBe('');
    });

    it('retries a video switch once without a stale deviceId and does not retry a second time', async () => {
        const mic1 = createFakeTrack('audio', 'mic-1');
        const cam1 = createFakeTrack('video', 'cam-1');
        const cam2 = createFakeTrack('video', 'cam-2');
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValueOnce(new DOMException('stale cam', 'OverconstrainedError'))
            .mockResolvedValueOnce(createFakeStream([cam2]));

        const switched = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: createFakeStream([mic1, cam1]),
            deviceId: 'stale-cam',
            mediaDevices: { getUserMedia },
            createMediaStream: createFakeStream,
        });

        expect(switched.ok).toBe(true);
        if (!switched.ok) throw new Error('expected ok');
        expect(switched.retriedWithoutDeviceId).toBe(true);
        expect(switched.stream.getTracks()).toEqual([mic1, cam2]);
        expect(cam1.stop).toHaveBeenCalledTimes(1);
        expect(mic1.stop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenNthCalledWith(1, {
            audio: false,
            video: { deviceId: { exact: 'stale-cam' } },
        });
        expect(getUserMedia).toHaveBeenNthCalledWith(2, {
            audio: false,
            video: true,
        });

        const alwaysFails = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValue(new DOMException('still constrained', 'OverconstrainedError'));
        const failed = await switchLocalMediaTrack({
            kind: 'video',
            currentStream: switched.stream,
            deviceId: 'stale-cam',
            mediaDevices: { getUserMedia: alwaysFails },
            createMediaStream: createFakeStream,
        });
        expect(failed).toMatchObject({ ok: false, failure: 'no-device' });
        expect(failed.stream?.getTracks()).toEqual([mic1]);
        expect(cam2.readyState).toBe('ended');
        expect(alwaysFails).toHaveBeenCalledTimes(2);
    });

    it.each(['throw', 'reject'])(
        'stops the replacement and keeps only the camera on sender failure (%s)',
        async (mode) => {
            const mic1 = createFakeTrack('audio', 'mic-1');
            const cam1 = createFakeTrack('video', 'cam-1');
            const mic2 = createFakeTrack('audio', 'mic-2');
            const currentStream = createFakeStream([mic1, cam1]);
            const getUserMedia = vi.fn(async () => createFakeStream([mic2]));

            const result = await switchLocalMediaTrack({
                kind: 'audio',
                currentStream,
                mediaDevices: { getUserMedia },
                createMediaStream: createFakeStream,
                callKey: {},
                setLocalStream: () => {
                    const error = new DOMException('sender failed', 'NotReadableError');
                    if (mode === 'throw') throw error;
                    return Promise.reject(error);
                },
            });

            expect(result).toMatchObject({ ok: false, failure: 'in-use' });
            expect(result.stream?.getTracks()).toEqual([cam1]);
            expect(mic2.stop).toHaveBeenCalledTimes(1);
            expect(mic1.stop).toHaveBeenCalledTimes(1);
            expect(cam1.stop).not.toHaveBeenCalled();
        },
    );
});

describe('switchLocalMediaTrack with CallPeerEngine', () => {
    it('queues a null snapshot behind acquisition with separate inline callbacks for the same call', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const micA = createFakeTrack('audio', 'mic-a', ops);
        const camA = createFakeTrack('video', 'cam-a', ops);
        const micB = createFakeTrack('audio', 'mic-b', ops);
        const capture = pendingCapture();
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockReturnValueOnce(capture.promise)
            .mockImplementationOnce(async () => {
                ops.push('getUserMedia:mic-b');
                return createFakeStream([micB]);
            });
        const mediaDevices = { getUserMedia };

        const acquire = acquireLocalMedia({
            mediaDevices,
            callKey: engine,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });
        await Promise.resolve();
        expect(getUserMedia).toHaveBeenCalledOnce();
        const queued = switchLocalMediaTrack({
            kind: 'audio',
            currentStream: null,
            deviceId: 'mic-b',
            mediaDevices,
            createMediaStream: createFakeStream,
            callKey: engine,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        capture.resolve(createFakeStream([micA, camA]));
        const [acquired, switched] = await Promise.all([acquire, queued]);
        expect(acquired.ok).toBe(true);
        expect(switched.ok).toBe(true);
        expect(ops).toEqual([
            'replaceTrack:audio:mic-a',
            'replaceTrack:video:cam-a',
            'stop:mic-a',
            'getUserMedia:mic-b',
            'replaceTrack:audio:mic-b',
            'replaceTrack:video:cam-a',
        ]);
        expect(switched.stream?.getTracks()).toEqual([micB, camA]);
        expect(micB.readyState).toBe('live');
        expect(camA.readyState).toBe('live');
    });

    it.each(['snapshot', 'getter'])(
        'serializes two mic switches and a camera switch on the original senders without renegotiating (%s)',
        async (mode) => {
            const ops: string[] = [];
            const { engine, pc, send } = await createStartedEngine(ops);
            const mic1 = createFakeTrack('audio', 'mic-1', ops);
            const mic2 = createFakeTrack('audio', 'mic-2', ops);
            const mic3 = createFakeTrack('audio', 'mic-3', ops);
            const cam1 = createFakeTrack('video', 'cam-1', ops);
            const cam2 = createFakeTrack('video', 'cam-2', ops);
            const initial = createFakeStream([mic1, cam1]);
            let active: MediaStream | null = initial;
            await engine.setLocalStream(initial);
            ops.length = 0;

            const capture = pendingCapture();
            const getUserMedia = vi
                .fn<MediaDevices['getUserMedia']>()
                .mockImplementationOnce(() => {
                    ops.push('capture:mic-2');
                    return capture.promise;
                })
                .mockImplementationOnce(async () => {
                    ops.push('capture:mic-3');
                    return createFakeStream([mic3]);
                })
                .mockImplementationOnce(async () => {
                    ops.push('capture:cam-2');
                    return createFakeStream([cam2]);
                });
            const options = {
                mediaDevices: { getUserMedia },
                callKey: engine,
                currentStream: mode === 'snapshot' ? initial : () => active,
                createMediaStream: createFakeStream,
                setLocalStream: async (stream: MediaStream | null) => {
                    await engine.setLocalStream(stream);
                    active = stream;
                },
            };
            const first = switchLocalMediaTrack({ ...options, kind: 'audio', deviceId: 'mic-2' });
            const second = switchLocalMediaTrack({ ...options, kind: 'audio', deviceId: 'mic-3' });
            const third = switchLocalMediaTrack({ ...options, kind: 'video', deviceId: 'cam-2' });

            await Promise.resolve();
            expect(ops).toEqual(['stop:mic-1', 'capture:mic-2']);
            capture.resolve(createFakeStream([mic2]));
            const results = await Promise.all([first, second, third]);
            expect(results.map((result) => result.ok)).toEqual([true, true, true]);
            expect(ops).toEqual([
                'stop:mic-1',
                'capture:mic-2',
                'replaceTrack:audio:mic-2',
                'replaceTrack:video:cam-1',
                'stop:mic-2',
                'capture:mic-3',
                'replaceTrack:audio:mic-3',
                'replaceTrack:video:cam-1',
                'stop:cam-1',
                'capture:cam-2',
                'replaceTrack:audio:mic-3',
                'replaceTrack:video:cam-2',
            ]);
            expect(getUserMedia).toHaveBeenNthCalledWith(1, {
                audio: expect.objectContaining({ deviceId: { exact: 'mic-2' } }),
                video: false,
            });
            expect(getUserMedia).toHaveBeenNthCalledWith(3, { audio: false, video: { deviceId: { exact: 'cam-2' } } });
            expect(active?.getTracks()).toEqual([mic3, cam2]);
            expect(mic3.readyState).toBe('live');
            expect(cam2.readyState).toBe('live');
            expect(pc.addTransceiver).toHaveBeenCalledTimes(2);
            expect(pc.setLocalDescription).not.toHaveBeenCalled();
            expect(send).not.toHaveBeenCalled();
        },
    );

    it.each([
        ['preview', 'snapshot'],
        ['preview', 'getter'],
        ['preview', 'null'],
        ['second call', 'snapshot'],
        ['second call', 'getter'],
        ['second call', 'null'],
    ])('serializes a %s without borrowing its tracks (%s)', async (source, mode) => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const otherOps: string[] = [];
        const other = source === 'second call' ? await createStartedEngine(otherOps) : null;
        const mic = createFakeTrack('audio', 'mic', ops);
        const cam = createFakeTrack('video', 'cam', ops);
        const nextMic = createFakeTrack('audio', 'next-mic', ops);
        const otherMic = createFakeTrack('audio', 'other-mic', ops);
        const otherCam = createFakeTrack('video', 'other-cam', ops);
        const initial = mode === 'null' ? null : createFakeStream([mic, cam]);
        let active: MediaStream | null = null;
        if (mode === 'snapshot') await engine.setLocalStream(initial);
        ops.length = 0;

        const capture = pendingCapture();
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockReturnValueOnce(capture.promise)
            .mockImplementationOnce(async () => {
                ops.push('capture:next-mic');
                return createFakeStream([nextMic]);
            });
        const mediaDevices = { getUserMedia };
        const pending = other
            ? acquireLocalMedia({
                  mediaDevices,
                  callKey: other.engine,
                  setLocalStream: (stream) => other.engine.setLocalStream(stream),
              })
            : acquireLocalMedia({ mediaDevices });
        const queued = switchLocalMediaTrack({
            kind: 'audio',
            mediaDevices,
            callKey: engine,
            currentStream: mode === 'getter' ? () => active : initial,
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        await Promise.resolve();
        expect(getUserMedia).toHaveBeenCalledOnce();
        expect(ops).toEqual([]);
        if (mode === 'getter') {
            active = initial;
            await engine.setLocalStream(active);
            ops.length = 0;
        }
        capture.resolve(createFakeStream([otherMic, otherCam]));
        const [acquired, switched] = await Promise.all([pending, queued]);
        expect(acquired.ok).toBe(true);
        expect(switched.ok).toBe(true);
        expect(ops).toEqual([
            ...(initial ? ['stop:mic'] : []),
            'capture:next-mic',
            'replaceTrack:audio:next-mic',
            initial ? 'replaceTrack:video:cam' : 'replaceTrack:video:null',
        ]);
        expect(switched.stream?.getTracks()).toEqual(initial ? [nextMic, cam] : [nextMic]);
        expect(otherOps).toEqual(other ? ['replaceTrack:audio:other-mic', 'replaceTrack:video:other-cam'] : []);
        expect(otherMic.readyState).toBe('live');
        expect(otherCam.readyState).toBe('live');
    });

    it('detaches the busy microphone on NotReadableError and keeps it out of a queued camera switch', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const mic = createFakeTrack('audio', 'mic', ops);
        const cam = createFakeTrack('video', 'cam', ops);
        const nextCam = createFakeTrack('video', 'next-cam', ops);
        const currentStream = createFakeStream([mic, cam]);
        await engine.setLocalStream(currentStream);
        ops.length = 0;
        const getUserMedia = vi
            .fn<MediaDevices['getUserMedia']>()
            .mockRejectedValueOnce(new DOMException('Mic busy', 'NotReadableError'))
            .mockResolvedValueOnce(createFakeStream([nextCam]));
        const options = {
            mediaDevices: { getUserMedia },
            currentStream,
            callKey: engine,
            createMediaStream: createFakeStream,
            setLocalStream: (stream: MediaStream | null) => engine.setLocalStream(stream),
        };
        const [failed, switched] = await Promise.all([
            switchLocalMediaTrack({ ...options, kind: 'audio' }),
            switchLocalMediaTrack({ ...options, kind: 'video' }),
        ]);
        expect(failed).toMatchObject({ ok: false, failure: 'in-use' });
        expect(failed.stream?.getTracks()).toEqual([cam]);
        expect(switched.ok).toBe(true);
        expect(switched.stream?.getTracks()).toEqual([nextCam]);
        expect(ops).toEqual([
            'stop:mic',
            'replaceTrack:audio:null',
            'replaceTrack:video:cam',
            'stop:cam',
            'replaceTrack:audio:null',
            'replaceTrack:video:next-cam',
        ]);
        expect(nextCam.readyState).toBe('live');
    });

    it('clears the engine on NotReadableError when the camera was the only track', async () => {
        const ops: string[] = [];
        const { engine } = await createStartedEngine(ops);
        const currentStream = createFakeStream([createFakeTrack('video', 'cam', ops)]);
        await engine.setLocalStream(currentStream);
        ops.length = 0;
        const result = await switchLocalMediaTrack({
            kind: 'video',
            currentStream,
            callKey: engine,
            mediaDevices: {
                getUserMedia: vi.fn().mockRejectedValue(new DOMException('Camera busy', 'NotReadableError')),
            },
            createMediaStream: createFakeStream,
            setLocalStream: (stream) => engine.setLocalStream(stream),
        });

        expect(result).toMatchObject({ ok: false, failure: 'in-use', stream: null });
        expect(ops).toEqual(['stop:cam', 'replaceTrack:audio:null', 'replaceTrack:video:null']);
    });
});
