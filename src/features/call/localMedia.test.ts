import { describe, expect, it } from 'vitest';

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
