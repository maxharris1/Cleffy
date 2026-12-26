import {
    applyAudioTrackHint,
    buildAudioConstraints,
    DEFAULT_MUSIC_AUDIO_SETTINGS,
    type MusicAudioSettings,
} from '@/features/call/musicAudio';

export type MediaPermissionState = 'prompt' | 'granted' | 'denied' | 'no-device' | 'in-use';
export type MediaFailureState = Extract<MediaPermissionState, 'denied' | 'no-device' | 'in-use'>;

export const FAILURE_MESSAGES: Record<MediaFailureState, string> = {
    denied: 'Your browser is blocking the camera. Allow it in the site settings, then try again.',
    'no-device': 'No camera or microphone found. Connect one, then try again.',
    'in-use': 'Another app is using your camera or microphone. Close it, then try again.',
};

const FAILURE_BY_ERROR_NAME: Record<string, MediaFailureState> = {
    NotAllowedError: 'denied',
    SecurityError: 'denied',
    NotFoundError: 'no-device',
    OverconstrainedError: 'no-device',
    NotReadableError: 'in-use',
    TrackStartError: 'in-use',
    AbortError: 'in-use',
};

const mediaErrorName = (error: unknown): string =>
    typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';

/** Unrecognised failures read as `in-use`: the device exists but the browser could not start it. */
export function mapMediaError(error: unknown): MediaFailureState {
    return FAILURE_BY_ERROR_NAME[mediaErrorName(error)] ?? 'in-use';
}

export function getDeniedSettingsHelp(userAgent: string): string {
    if (/iPhone|iPad|iPod/.test(userAgent)) {
        return 'Open the Settings app, scroll to Safari, tap Camera and Microphone, choose Allow, then reload Cleffy.';
    }
    if (/Edg\//.test(userAgent)) {
        return 'Click the lock icon to the left of the address bar, turn on Camera and Microphone, then reload the page.';
    }
    if (/Firefox\//.test(userAgent)) {
        return 'Click the camera icon in the address bar, clear the Blocked permissions for camera and microphone, then reload the page.';
    }
    if (/Chrome\//.test(userAgent)) {
        return 'Click the icon to the left of the address bar, open Site settings, set Camera and Microphone to Allow, then reload the page.';
    }
    if (/Safari\//.test(userAgent)) {
        return 'In the Safari menu choose Settings for This Website, set Camera and Microphone to Allow, then reload the page.';
    }
    return "Open your browser's site settings for Cleffy, allow the camera and microphone, then reload the page.";
}

export type CallDevice = { deviceId: string; label: string };
export type CallDevices = { cameras: CallDevice[]; microphones: CallDevice[]; speakers: CallDevice[] };

const DEVICE_GROUP: Partial<Record<MediaDeviceKind, { key: keyof CallDevices; fallbackLabel: string }>> = {
    videoinput: { key: 'cameras', fallbackLabel: 'Camera' },
    audioinput: { key: 'microphones', fallbackLabel: 'Microphone' },
    audiooutput: { key: 'speakers', fallbackLabel: 'Speakers' },
};

/** Before permission is granted browsers report devices with an empty ID; those are skipped. */
export async function enumerateCallDevices(mediaDevices: Pick<MediaDevices, 'enumerateDevices'>): Promise<CallDevices> {
    const devices: CallDevices = { cameras: [], microphones: [], speakers: [] };
    for (const device of await mediaDevices.enumerateDevices()) {
        const group = DEVICE_GROUP[device.kind];
        if (!group || device.deviceId === '') {
            continue;
        }
        const list = devices[group.key];
        list.push({ deviceId: device.deviceId, label: device.label || `${group.fallbackLabel} ${list.length + 1}` });
    }
    return devices;
}

export type MediaPreferences = MusicAudioSettings & {
    cameraId: string | null;
    microphoneId: string | null;
    speakerId: string | null;
};

export const DEFAULT_MEDIA_PREFERENCES: MediaPreferences = {
    ...DEFAULT_MUSIC_AUDIO_SETTINGS,
    cameraId: null,
    microphoneId: null,
    speakerId: null,
};

const PREFERENCES_KEY = 'cleffy:call-media';

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

/** Safari private mode and disabled site data throw on `localStorage` access itself. */
function browserStorage(): PreferenceStorage | null {
    try {
        return globalThis.localStorage ?? null;
    } catch {
        return null;
    }
}

const asDeviceId = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const asFlag = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);

export function loadMediaPreferences(storage: PreferenceStorage | null = browserStorage()): MediaPreferences {
    try {
        const stored: unknown = JSON.parse(storage?.getItem(PREFERENCES_KEY) ?? 'null');
        if (typeof stored !== 'object' || stored === null) {
            return DEFAULT_MEDIA_PREFERENCES;
        }
        const saved = stored as Record<string, unknown>;
        return {
            musicSound: asFlag(saved.musicSound, DEFAULT_MEDIA_PREFERENCES.musicSound),
            headphones: asFlag(saved.headphones, DEFAULT_MEDIA_PREFERENCES.headphones),
            cameraId: asDeviceId(saved.cameraId),
            microphoneId: asDeviceId(saved.microphoneId),
            speakerId: asDeviceId(saved.speakerId),
        };
    } catch {
        return DEFAULT_MEDIA_PREFERENCES;
    }
}

export function saveMediaPreferences(
    preferences: MediaPreferences,
    storage: PreferenceStorage | null = browserStorage(),
): void {
    try {
        storage?.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
        // Storage full or disabled: the choice still applies for this call.
    }
}

type LevelMeterAudioContext = Pick<AudioContext, 'createMediaStreamSource' | 'createAnalyser' | 'close'>;

export type AudioLevelMeterOptions = {
    onLevel: (level: number) => void;
    createAudioContext?: () => LevelMeterAudioContext;
    requestFrame?: (callback: FrameRequestCallback) => number;
    cancelFrame?: (handle: number) => void;
};

export type AudioLevelMeter = { stop: () => void };

/** Reports the microphone's RMS level in `[0, 1]` once per animation frame until `stop()`. */
export function createAudioLevelMeter(stream: MediaStream, options: AudioLevelMeterOptions): AudioLevelMeter {
    const {
        onLevel,
        createAudioContext = () => new AudioContext(),
        requestFrame = (callback) => requestAnimationFrame(callback),
        cancelFrame = (handle) => cancelAnimationFrame(handle),
    } = options;

    const context = createAudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);

    let stopped = false;
    let frame = 0;
    const sample = () => {
        analyser.getFloatTimeDomainData(samples);
        let sumOfSquares = 0;
        for (const value of samples) {
            sumOfSquares += value * value;
        }
        onLevel(Math.min(1, Math.sqrt(sumOfSquares / samples.length)));
        if (!stopped) {
            frame = requestFrame(sample);
        }
    };
    frame = requestFrame(sample);

    return {
        stop() {
            if (stopped) {
                return;
            }
            stopped = true;
            cancelFrame(frame);
            source.disconnect();
            void context.close();
        },
    };
}

export type LocalMediaDevices = Pick<MediaDevices, 'getUserMedia'>;
export type LocalMediaTrackKind = 'audio' | 'video';
export type LocalMediaStreamSetter = (stream: MediaStream | null) => Promise<void>;
export type LocalMediaStreamFactory = (tracks: readonly MediaStreamTrack[]) => MediaStream;

type LocalMediaTarget =
    { callKey: object; setLocalStream: LocalMediaStreamSetter } | { callKey?: never; setLocalStream?: never };

export type AcquireLocalMediaOptions = LocalMediaTarget & {
    mediaDevices?: LocalMediaDevices | null;
    settings?: MusicAudioSettings;
    cameraId?: string | null;
    microphoneId?: string | null;
};

export type AcquireLocalMediaResult =
    | { ok: true; stream: MediaStream; retriedWithoutDeviceId: boolean }
    | { ok: false; failure: MediaFailureState; error: unknown };

export type SwitchLocalMediaTrackOptions = LocalMediaTarget & {
    kind: LocalMediaTrackKind;
    currentStream: MediaStream | null | (() => MediaStream | null);
    deviceId?: string | null;
    settings?: MusicAudioSettings;
    mediaDevices?: LocalMediaDevices | null;
    createMediaStream?: LocalMediaStreamFactory;
    ownsStream?: () => boolean;
};

export type SwitchLocalMediaTrackResult =
    | { ok: true; stream: MediaStream; retriedWithoutDeviceId: boolean }
    | { ok: false; failure: MediaFailureState; stream: MediaStream | null; error: unknown };

type QueuedStreams = Map<object, MediaStream | null>;
type MediaQueue = { tail: Promise<void>; streams: QueuedStreams };

const mediaQueues = new WeakMap<LocalMediaDevices, MediaQueue>();

function serializeMedia<T>(mediaDevices: LocalMediaDevices, run: (streams: QueuedStreams) => Promise<T>): Promise<T> {
    const queue: MediaQueue = mediaQueues.get(mediaDevices) ?? { tail: Promise.resolve(), streams: new Map() };
    const result = queue.tail.then(() => run(queue.streams));
    const release = () => {
        if (queue.tail === tail) {
            mediaQueues.delete(mediaDevices);
        }
    };
    const tail = result.then(release, release);
    queue.tail = tail;
    mediaQueues.set(mediaDevices, queue);
    return result;
}

const browserMediaDevices = (): LocalMediaDevices | null => globalThis.navigator?.mediaDevices ?? null;
const defaultCreateMediaStream: LocalMediaStreamFactory = (tracks) => new MediaStream([...tracks]);
const stopTracks = (tracks: readonly MediaStreamTrack[]): void => {
    for (const track of tracks) {
        track.stop();
    }
};

export function buildAudioTrackConstraints(
    settings: MusicAudioSettings,
    microphoneId: string | null,
): MediaTrackConstraints | true {
    const constraints: MediaTrackConstraints = {
        ...buildAudioConstraints(settings),
        ...(microphoneId ? { deviceId: { exact: microphoneId } } : {}),
    };
    return Object.keys(constraints).length > 0 ? constraints : true;
}

export function buildVideoTrackConstraints(cameraId: string | null): MediaTrackConstraints | true {
    return cameraId ? { deviceId: { exact: cameraId } } : true;
}

function buildSingleTrackConstraints(
    kind: LocalMediaTrackKind,
    settings: MusicAudioSettings,
    deviceId: string | null,
): MediaStreamConstraints {
    return kind === 'audio'
        ? { audio: buildAudioTrackConstraints(settings, deviceId), video: false }
        : { audio: false, video: buildVideoTrackConstraints(deviceId) };
}

async function requestUserMedia(
    mediaDevices: LocalMediaDevices,
    primary: MediaStreamConstraints,
    fallback: MediaStreamConstraints | null,
): Promise<{ stream: MediaStream; retriedWithoutDeviceId: boolean }> {
    try {
        return { stream: await mediaDevices.getUserMedia(primary), retriedWithoutDeviceId: false };
    } catch (error) {
        if (!fallback || mediaErrorName(error) !== 'OverconstrainedError') {
            throw error;
        }
        return { stream: await mediaDevices.getUserMedia(fallback), retriedWithoutDeviceId: true };
    }
}

export async function acquireLocalMedia(options: AcquireLocalMediaOptions = {}): Promise<AcquireLocalMediaResult> {
    const mediaDevices = options.mediaDevices === undefined ? browserMediaDevices() : options.mediaDevices;
    if (!mediaDevices) {
        const error = new DOMException('Media devices are not available', 'NotFoundError');
        return { ok: false, failure: mapMediaError(error), error };
    }

    const settings = options.settings ?? DEFAULT_MUSIC_AUDIO_SETTINGS;
    const cameraId = asDeviceId(options.cameraId);
    const microphoneId = asDeviceId(options.microphoneId);
    const primary: MediaStreamConstraints = {
        audio: buildAudioTrackConstraints(settings, microphoneId),
        video: buildVideoTrackConstraints(cameraId),
    };
    const fallback: MediaStreamConstraints | null =
        cameraId || microphoneId ? { audio: buildAudioTrackConstraints(settings, null), video: true } : null;

    return serializeMedia<AcquireLocalMediaResult>(mediaDevices, async (streams) => {
        let acquired: { stream: MediaStream; retriedWithoutDeviceId: boolean };
        try {
            acquired = await requestUserMedia(mediaDevices, primary, fallback);
        } catch (error) {
            return { ok: false, failure: mapMediaError(error), error };
        }

        for (const track of acquired.stream.getAudioTracks()) {
            applyAudioTrackHint(track, settings);
        }

        if (options.setLocalStream) {
            try {
                await options.setLocalStream(acquired.stream);
            } catch (error) {
                stopTracks(acquired.stream.getTracks());
                return { ok: false, failure: mapMediaError(error), error };
            }
            streams.set(options.callKey, acquired.stream);
        }

        return { ok: true, ...acquired };
    });
}

export async function switchLocalMediaTrack(
    options: SwitchLocalMediaTrackOptions,
): Promise<SwitchLocalMediaTrackResult> {
    const mediaDevices = options.mediaDevices === undefined ? browserMediaDevices() : options.mediaDevices;
    const readStream = () =>
        typeof options.currentStream === 'function' ? options.currentStream() : options.currentStream;

    if (!mediaDevices) {
        const error = new DOMException('Media devices are not available', 'NotFoundError');
        return { ok: false, failure: mapMediaError(error), stream: readStream(), error };
    }

    const settings = options.settings ?? DEFAULT_MUSIC_AUDIO_SETTINGS;
    const deviceId = asDeviceId(options.deviceId);
    const createMediaStream = options.createMediaStream ?? defaultCreateMediaStream;
    const primary = buildSingleTrackConstraints(options.kind, settings, deviceId);
    const fallback = deviceId ? buildSingleTrackConstraints(options.kind, settings, null) : null;

    return serializeMedia<SwitchLocalMediaTrackResult>(mediaDevices, async (streams) => {
        if (options.ownsStream && !options.ownsStream()) {
            const error = new DOMException('The local stream changed owner', 'AbortError');
            return { ok: false, failure: mapMediaError(error), stream: null, error };
        }
        const requested = readStream();
        const key = options.callKey ?? requested;
        const currentStream = key && streams.has(key) ? streams.get(key) : requested;
        const tracks = currentStream?.getTracks() ?? [];
        const keptTracks = tracks.filter((track) => track.kind !== options.kind && track.readyState !== 'ended');
        stopTracks(tracks.filter((track) => track.kind === options.kind));

        let replacement: MediaStreamTrack | undefined;
        try {
            const acquired = await requestUserMedia(mediaDevices, primary, fallback);
            const captured = acquired.stream.getTracks();
            replacement = captured.find((track) => track.kind === options.kind);
            stopTracks(captured.filter((track) => track !== replacement));
            if (!replacement) {
                throw new DOMException(`No ${options.kind} track returned`, 'NotFoundError');
            }
            if (options.kind === 'audio') {
                applyAudioTrackHint(replacement, settings);
            }

            const nextTracks = options.kind === 'audio' ? [replacement, ...keptTracks] : [...keptTracks, replacement];
            const stream = createMediaStream(nextTracks);
            await options.setLocalStream?.(stream);
            if (key) streams.set(key, stream);
            return { ok: true, stream, retriedWithoutDeviceId: acquired.retriedWithoutDeviceId };
        } catch (error) {
            replacement?.stop();
            const stream = keptTracks.length ? createMediaStream(keptTracks) : null;
            if (key) streams.set(key, stream);
            await Promise.resolve()
                .then(() => options.setLocalStream?.(stream))
                .catch(() => undefined);
            return { ok: false, failure: mapMediaError(error), stream, error };
        }
    });
}
