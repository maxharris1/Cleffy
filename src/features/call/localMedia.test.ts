import { describe, expect, it, vi } from 'vitest';

import {
    createAudioLevelMeter,
    DEFAULT_MEDIA_PREFERENCES,
    enumerateCallDevices,
    getDeniedSettingsHelp,
    loadMediaPreferences,
    mapMediaError,
    type MediaPreferences,
    saveMediaPreferences,
} from '@/features/call/localMedia';
import {
    applyAudioTrackHint,
    buildAudioConstraints,
    DEFAULT_MUSIC_AUDIO_SETTINGS,
    formatAppliedAudioSettings,
    mungeOpusSdp,
    withMusicSenderPriority,
} from '@/features/call/musicAudio';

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
