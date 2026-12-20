import { DEFAULT_MUSIC_AUDIO_SETTINGS, type MusicAudioSettings } from '@/features/call/musicAudio';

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

/** Unrecognised failures read as `in-use`: the device exists but the browser could not start it. */
export function mapMediaError(error: unknown): MediaFailureState {
    const name = typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';
    return FAILURE_BY_ERROR_NAME[name] ?? 'in-use';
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
