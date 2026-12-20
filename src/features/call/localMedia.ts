import {
    applyAudioTrackHint,
    buildAudioConstraints,
    DEFAULT_MUSIC_AUDIO_SETTINGS,
    type MusicAudioSettings,
} from '@/features/call/musicAudio';

export type MediaPermissionState = 'prompt' | 'granted' | 'denied' | 'no-device' | 'in-use';
export type MediaFailureState = Extract<MediaPermissionState, 'denied' | 'no-device' | 'in-use'>;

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

export type AcquireLocalMediaOptions = {
    mediaDevices?: LocalMediaDevices | null;
    settings?: MusicAudioSettings;
    cameraId?: string | null;
    microphoneId?: string | null;
    setLocalStream?: LocalMediaStreamSetter;
};

export type AcquireLocalMediaResult =
    | { ok: true; stream: MediaStream; retriedWithoutDeviceId: boolean }
    | { ok: false; failure: MediaFailureState; error: unknown };

export type SwitchLocalMediaTrackOptions = {
    kind: LocalMediaTrackKind;
    currentStream: MediaStream | null | (() => MediaStream | null);
    deviceId?: string | null;
    settings?: MusicAudioSettings;
    mediaDevices?: LocalMediaDevices | null;
    setLocalStream?: LocalMediaStreamSetter;
    createMediaStream?: LocalMediaStreamFactory;
};

export type SwitchLocalMediaTrackResult =
    | { ok: true; stream: MediaStream; retriedWithoutDeviceId: boolean }
    | { ok: false; failure: MediaFailureState; stream: MediaStream | null; error: unknown };

type StreamCell = {
    stream: MediaStream | null;
};

type MediaQueueState = {
    tail: Promise<void>;
    pending: number;
    streamBySetter: Map<LocalMediaStreamSetter, StreamCell>;
};

const mediaQueues = new WeakMap<LocalMediaDevices, MediaQueueState>();
const streamCells = new WeakMap<MediaStream, StreamCell>();

function recordStream(cell: StreamCell, stream: MediaStream | null): void {
    cell.stream = stream;
    if (stream) {
        streamCells.set(stream, cell);
    }
}

function resolveStreamCell(
    requested: MediaStream | null,
    queue: MediaQueueState,
    setLocalStream?: LocalMediaStreamSetter,
): StreamCell {
    if (requested) {
        let cell = streamCells.get(requested);
        if (!cell) {
            cell = { stream: requested };
            streamCells.set(requested, cell);
        }
        if (setLocalStream) {
            queue.streamBySetter.set(setLocalStream, cell);
        }
        return cell;
    }
    if (setLocalStream) {
        let cell = queue.streamBySetter.get(setLocalStream);
        if (!cell) {
            cell = { stream: null };
            queue.streamBySetter.set(setLocalStream, cell);
        }
        return cell;
    }
    return { stream: null };
}

function serializeMedia<T>(mediaDevices: LocalMediaDevices, task: (queue: MediaQueueState) => Promise<T>): Promise<T> {
    let state = mediaQueues.get(mediaDevices);
    if (!state) {
        state = { tail: Promise.resolve(), pending: 0, streamBySetter: new Map() };
        mediaQueues.set(mediaDevices, state);
    }
    const queueState = state;
    queueState.pending += 1;

    const result = queueState.tail.then(async () => {
        try {
            return await task(queueState);
        } finally {
            queueState.pending -= 1;
            if (queueState.pending === 0) {
                queueState.streamBySetter.clear();
                mediaQueues.delete(mediaDevices);
            }
        }
    });
    queueState.tail = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

const browserMediaDevices = (): LocalMediaDevices | null => globalThis.navigator?.mediaDevices ?? null;
const defaultCreateMediaStream: LocalMediaStreamFactory = (tracks) => new MediaStream([...tracks]);
const stopTracks = (tracks: readonly MediaStreamTrack[]): void => {
    for (const track of tracks) {
        track.stop();
    }
};

function buildAudioTrackConstraints(
    settings: MusicAudioSettings,
    microphoneId: string | null,
): MediaTrackConstraints | true {
    const constraints: MediaTrackConstraints = {
        ...buildAudioConstraints(settings),
        ...(microphoneId ? { deviceId: { exact: microphoneId } } : {}),
    };
    return Object.keys(constraints).length > 0 ? constraints : true;
}

function buildVideoTrackConstraints(cameraId: string | null): MediaTrackConstraints | true {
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

export function acquireLocalMedia(options: AcquireLocalMediaOptions = {}): Promise<AcquireLocalMediaResult> {
    const mediaDevices = options.mediaDevices === undefined ? browserMediaDevices() : options.mediaDevices;
    if (!mediaDevices) {
        const error = new DOMException('Media devices are not available', 'NotFoundError');
        return Promise.resolve({ ok: false, failure: mapMediaError(error), error });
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

    return serializeMedia(mediaDevices, async (queue) => {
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
            const cell: StreamCell = { stream: acquired.stream };
            streamCells.set(acquired.stream, cell);
            queue.streamBySetter.set(options.setLocalStream, cell);
        }

        return { ok: true, stream: acquired.stream, retriedWithoutDeviceId: acquired.retriedWithoutDeviceId };
    });
}

/**
 * Replaces a single track on `currentStream` and pushes the updated stream through `setLocalStream`.
 * Stops the replaced track before calling `getUserMedia` because iOS Safari only allows one live capture at a time.
 */
export function switchLocalMediaTrack(options: SwitchLocalMediaTrackOptions): Promise<SwitchLocalMediaTrackResult> {
    const mediaDevices = options.mediaDevices === undefined ? browserMediaDevices() : options.mediaDevices;
    const resolveStream = () =>
        typeof options.currentStream === 'function' ? options.currentStream() : options.currentStream;

    if (!mediaDevices) {
        const error = new DOMException('Media devices are not available', 'NotFoundError');
        return Promise.resolve({ ok: false, failure: mapMediaError(error), stream: resolveStream(), error });
    }

    const settings = options.settings ?? DEFAULT_MUSIC_AUDIO_SETTINGS;
    const deviceId = asDeviceId(options.deviceId);
    const createMediaStream = options.createMediaStream ?? defaultCreateMediaStream;
    const primary = buildSingleTrackConstraints(options.kind, settings, deviceId);
    const fallback = deviceId ? buildSingleTrackConstraints(options.kind, settings, null) : null;

    return serializeMedia(mediaDevices, async (queue) => {
        const cell = resolveStreamCell(resolveStream(), queue, options.setLocalStream);
        const currentStream = cell.stream;
        const existingTracks = currentStream?.getTracks() ?? [];
        const tracksToStop = existingTracks.filter((track) => track.kind === options.kind);
        const keptTracks = existingTracks.filter((track) => track.kind !== options.kind);

        stopTracks(tracksToStop);

        const detachDeadTrack = async (): Promise<MediaStream | null> => {
            const remainingStream = keptTracks.length > 0 ? createMediaStream(keptTracks) : null;
            recordStream(cell, remainingStream);
            if (options.setLocalStream) {
                await Promise.resolve()
                    .then(() => options.setLocalStream?.(remainingStream))
                    .catch(() => undefined);
            }
            return remainingStream;
        };

        let acquired: { stream: MediaStream; retriedWithoutDeviceId: boolean };
        try {
            acquired = await requestUserMedia(mediaDevices, primary, fallback);
        } catch (error) {
            const stream = await detachDeadTrack();
            return { ok: false, failure: mapMediaError(error), stream, error };
        }

        const replacementTracks =
            options.kind === 'audio' ? acquired.stream.getAudioTracks() : acquired.stream.getVideoTracks();
        const replacement = replacementTracks[0] ?? null;
        stopTracks(acquired.stream.getTracks().filter((track) => track !== replacement));

        if (!replacement) {
            const error = new DOMException(`No ${options.kind} track returned`, 'NotFoundError');
            const stream = await detachDeadTrack();
            return { ok: false, failure: mapMediaError(error), stream, error };
        }

        if (options.kind === 'audio') {
            applyAudioTrackHint(replacement, settings);
        }

        const nextTracks = options.kind === 'audio' ? [replacement, ...keptTracks] : [...keptTracks, replacement];
        const nextStream = createMediaStream(nextTracks);

        if (options.setLocalStream) {
            try {
                await options.setLocalStream(nextStream);
            } catch (error) {
                replacement.stop();
                const stream = await detachDeadTrack();
                return { ok: false, failure: mapMediaError(error), stream, error };
            }
        }

        recordStream(cell, nextStream);
        return { ok: true, stream: nextStream, retriedWithoutDeviceId: acquired.retriedWithoutDeviceId };
    });
}
