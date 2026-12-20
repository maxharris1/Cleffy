export type MusicAudioSettings = {
    musicSound: boolean;
    headphones: boolean;
};

export const DEFAULT_MUSIC_AUDIO_SETTINGS: MusicAudioSettings = { musicSound: true, headphones: false };

export type AudioProcessingConstraints = Pick<
    MediaTrackConstraints,
    'echoCancellation' | 'noiseSuppression' | 'autoGainControl'
>;

export function buildAudioConstraints(settings: MusicAudioSettings): AudioProcessingConstraints {
    if (!settings.musicSound) {
        return {};
    }
    return { echoCancellation: !settings.headphones, noiseSuppression: false, autoGainControl: false };
}

export function applyAudioTrackHint(track: Pick<MediaStreamTrack, 'contentHint'>, settings: MusicAudioSettings): void {
    track.contentHint = settings.musicSound ? 'music' : '';
}

const onOff = (value: MediaTrackSettings['echoCancellation']) => (value ? 'on' : 'off');

export function formatAppliedAudioSettings(track: Pick<MediaStreamTrack, 'getSettings'>): string {
    const applied = track.getSettings();
    return (
        `Your browser applied: echo control ${onOff(applied.echoCancellation)}, ` +
        `noise trimming ${onOff(applied.noiseSuppression)}, ` +
        `volume levelling ${onOff(applied.autoGainControl)}.`
    );
}

const OPUS_MUSIC_FMTP: ReadonlyArray<readonly [string, string]> = [
    ['maxaveragebitrate', '128000'],
    ['useinbandfec', '1'],
    ['usedtx', '0'],
    ['stereo', '0'],
];

function mergeFmtpParams(existing: string): string {
    const overridden = new Set(OPUS_MUSIC_FMTP.map(([key]) => key));
    const kept = existing
        .split(';')
        .map((param) => param.trim())
        .filter((param) => param !== '' && !overridden.has(param.split('=')[0]!.trim().toLowerCase()));
    return [...kept, ...OPUS_MUSIC_FMTP.map(([key, value]) => `${key}=${value}`)].join(';');
}

export function mungeOpusSdp(sdp: string): string {
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(eol);
    const opusPayloadTypes = new Set<string>();
    for (const line of lines) {
        const match = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
        if (match) {
            opusPayloadTypes.add(match[1]!);
        }
    }
    if (opusPayloadTypes.size === 0) {
        return sdp;
    }

    const withFmtp = new Set<string>();
    const munged = lines.map((line) => {
        const match = /^a=fmtp:(\d+) ?(.*)$/.exec(line);
        if (!match || !opusPayloadTypes.has(match[1]!)) {
            return line;
        }
        withFmtp.add(match[1]!);
        return `a=fmtp:${match[1]} ${mergeFmtpParams(match[2]!)}`;
    });

    return munged
        .flatMap((line) => {
            const match = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
            if (!match || withFmtp.has(match[1]!)) {
                return [line];
            }
            return [line, `a=fmtp:${match[1]} ${mergeFmtpParams('')}`];
        })
        .join(eol);
}

export type SenderPriorityParameters = {
    encodings: RTCRtpEncodingParameters[];
    degradationPreference?: 'balanced' | 'maintain-framerate' | 'maintain-resolution';
};

const SENDER_PRIORITY: Record<'audio' | 'video', RTCPriorityType> = { audio: 'high', video: 'low' };

export function withMusicSenderPriority<T extends SenderPriorityParameters>(
    kind: 'audio' | 'video',
    params: T,
): T & SenderPriorityParameters {
    const priority = SENDER_PRIORITY[kind];
    const encodings = (params.encodings.length > 0 ? params.encodings : [{}]).map((encoding) => ({
        ...encoding,
        priority,
        networkPriority: priority,
    }));
    return kind === 'video'
        ? { ...params, encodings, degradationPreference: 'maintain-framerate' }
        : { ...params, encodings };
}
