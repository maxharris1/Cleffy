import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
    acquireLocalMedia,
    type AudioLevelMeter,
    type AudioLevelMeterOptions,
    type CallDevices,
    createAudioLevelMeter,
    enumerateCallDevices,
    getDeniedSettingsHelp,
    loadMediaPreferences,
    type LocalMediaStreamFactory,
    type LocalMediaStreamSetter,
    type LocalMediaTrackKind,
    type MediaPermissionState,
    type MediaPreferences,
    saveMediaPreferences,
    switchLocalMediaTrack,
} from '@/features/call/localMedia';
import { formatAppliedAudioSettings, type MusicAudioSettings } from '@/features/call/musicAudio';

export type AppliedAudioSettings = {
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
};

export type UseLocalMediaDevices = Pick<MediaDevices, 'getUserMedia' | 'enumerateDevices'> &
    Partial<Pick<MediaDevices, 'addEventListener' | 'removeEventListener'>>;

export type UseLocalMediaOptions = {
    setLocalStream?: LocalMediaStreamSetter;
    mediaDevices?: UseLocalMediaDevices | null;
    storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
    userAgent?: string;
    createMediaStream?: LocalMediaStreamFactory;
    createAudioContext?: AudioLevelMeterOptions['createAudioContext'];
    requestFrame?: AudioLevelMeterOptions['requestFrame'];
    cancelFrame?: AudioLevelMeterOptions['cancelFrame'];
};

export type UseLocalMediaResult = {
    stream: MediaStream | null;
    permissionState: MediaPermissionState;
    deniedHelp: string | null;
    devices: CallDevices;
    cameraId: string | null;
    microphoneId: string | null;
    speakerId: string | null;
    musicSound: boolean;
    headphones: boolean;
    appliedAudio: AppliedAudioSettings | null;
    appliedSummary: string | null;
    level: number;
    start: () => Promise<MediaStream | null>;
    stop: () => void;
    release: () => MediaStream | null;
    switchCamera: (deviceId: string | null) => Promise<boolean>;
    switchMicrophone: (deviceId: string | null) => Promise<boolean>;
    selectSpeaker: (deviceId: string | null) => void;
    setMusicSound: (enabled: boolean) => Promise<boolean>;
    setHeadphones: (enabled: boolean) => Promise<boolean>;
};

const EMPTY_DEVICES: CallDevices = { cameras: [], microphones: [], speakers: [] };

const browserMediaDevices = (): UseLocalMediaDevices | null => globalThis.navigator?.mediaDevices ?? null;

const resolveMediaDevices = (override: UseLocalMediaDevices | null | undefined): UseLocalMediaDevices | null =>
    override === undefined ? browserMediaDevices() : override;

const normalizeDeviceId = (deviceId: string | null | undefined): string | null =>
    typeof deviceId === 'string' && deviceId !== '' ? deviceId : null;

function stopStreamTracks(stream: MediaStream | null): void {
    if (!stream) {
        return;
    }
    for (const track of stream.getTracks()) {
        track.stop();
    }
}

function readTrackDeviceId(track: MediaStreamTrack | undefined): string | null {
    if (!track || typeof track.getSettings !== 'function') {
        return null;
    }
    return normalizeDeviceId(track.getSettings().deviceId);
}

function readAppliedAudio(stream: MediaStream | null): {
    appliedAudio: AppliedAudioSettings | null;
    appliedSummary: string | null;
} {
    const track = stream?.getAudioTracks()[0];
    if (!track || typeof track.getSettings !== 'function') {
        return { appliedAudio: null, appliedSummary: null };
    }
    const settings = track.getSettings();
    return {
        appliedAudio: {
            echoCancellation: Boolean(settings.echoCancellation),
            noiseSuppression: Boolean(settings.noiseSuppression),
            autoGainControl: Boolean(settings.autoGainControl),
        },
        appliedSummary: formatAppliedAudioSettings(track),
    };
}

export function useLocalMedia(options: UseLocalMediaOptions = {}): UseLocalMediaResult {
    const [preferences, setPreferences] = useState<MediaPreferences>(() => loadMediaPreferences(options.storage));
    const [stream, setStream] = useState<MediaStream | null>(null);
    const [permissionState, setPermissionState] = useState<MediaPermissionState>('prompt');
    const [hasPermission, setHasPermission] = useState(false);
    const [devices, setDevices] = useState<CallDevices>(EMPTY_DEVICES);
    const [level, setLevel] = useState(0);

    const optionsRef = useRef(options);
    const preferencesRef = useRef(preferences);
    const permissionStateRef = useRef(permissionState);
    const streamRef = useRef<MediaStream | null>(null);
    const startPromiseRef = useRef<Promise<MediaStream | null> | null>(null);
    const callKeyRef = useRef<object>({});
    const sessionEpochRef = useRef(0);
    const mountedRef = useRef(true);
    const meterRef = useRef<AudioLevelMeter | null>(null);
    const meterTrackRef = useRef<MediaStreamTrack | null>(null);
    const releasedTracksRef = useRef(new WeakSet<MediaStreamTrack>());

    useLayoutEffect(() => {
        optionsRef.current = options;
    });

    const updatePreferences = useCallback((patch: Partial<MediaPreferences>): MediaPreferences => {
        const next: MediaPreferences = { ...preferencesRef.current, ...patch };
        preferencesRef.current = next;
        if (mountedRef.current) {
            setPreferences(next);
        }
        saveMediaPreferences(next, optionsRef.current.storage);
        return next;
    }, []);

    const updatePermissionState = useCallback((next: MediaPermissionState) => {
        permissionStateRef.current = next;
        if (mountedRef.current) {
            setPermissionState(next);
        }
    }, []);

    const syncLevelMeter = useCallback((nextStream: MediaStream | null) => {
        const nextTrack = nextStream?.getAudioTracks().find((track) => track.readyState !== 'ended') ?? null;
        if (nextTrack && nextTrack === meterTrackRef.current && meterRef.current) {
            return;
        }
        meterRef.current?.stop();
        meterRef.current = null;
        meterTrackRef.current = nextTrack;
        if (!nextStream || !nextTrack) {
            if (mountedRef.current) {
                setLevel(0);
            }
            return;
        }
        const opts = optionsRef.current;
        const createAudioContext =
            opts.createAudioContext ??
            (typeof globalThis.AudioContext === 'function' ? () => new globalThis.AudioContext() : undefined);
        if (!createAudioContext) {
            return;
        }
        try {
            meterRef.current = createAudioLevelMeter(nextStream, {
                onLevel: (nextLevel) => {
                    if (mountedRef.current) {
                        setLevel(nextLevel);
                    }
                },
                createAudioContext,
                requestFrame: opts.requestFrame,
                cancelFrame: opts.cancelFrame,
            });
        } catch {
            meterRef.current = null;
            meterTrackRef.current = null;
            if (mountedRef.current) {
                setLevel(0);
            }
        }
    }, []);

    const refreshDevices = useCallback(async () => {
        const mediaDevices = resolveMediaDevices(optionsRef.current.mediaDevices);
        if (!mediaDevices) {
            return;
        }
        try {
            const next = await enumerateCallDevices(mediaDevices);
            if (mountedRef.current) {
                setDevices(next);
            }
        } catch {
            return;
        }
    }, []);

    const stopOwnedTracks = useCallback((stream: MediaStream | null) => {
        for (const track of stream?.getTracks() ?? []) {
            if (!releasedTracksRef.current.has(track)) {
                track.stop();
            }
        }
    }, []);

    const makeGuardedSetter = useCallback(
        (epoch: number): LocalMediaStreamSetter =>
            async (nextStream) => {
                if (!mountedRef.current || epoch !== sessionEpochRef.current) {
                    stopOwnedTracks(nextStream);
                    return;
                }
                await optionsRef.current.setLocalStream?.(nextStream);
            },
        [stopOwnedTracks],
    );

    const clearEngineStream = useCallback(() => {
        try {
            void Promise.resolve(optionsRef.current.setLocalStream?.(null)).catch(() => undefined);
        } catch {
            return;
        }
    }, []);

    const stop = useCallback(() => {
        const hadSession = streamRef.current !== null || startPromiseRef.current !== null;
        sessionEpochRef.current += 1;
        callKeyRef.current = {};
        startPromiseRef.current = null;
        syncLevelMeter(null);
        stopStreamTracks(streamRef.current);
        streamRef.current = null;
        if (mountedRef.current) {
            setStream(null);
            setLevel(0);
        }
        if (hadSession) {
            clearEngineStream();
        }
    }, [clearEngineStream, syncLevelMeter]);

    const release = useCallback((): MediaStream | null => {
        const released = streamRef.current;
        for (const track of released?.getTracks() ?? []) {
            releasedTracksRef.current.add(track);
        }
        sessionEpochRef.current += 1;
        callKeyRef.current = {};
        startPromiseRef.current = null;
        syncLevelMeter(null);
        streamRef.current = null;
        if (mountedRef.current) {
            setStream(null);
        }
        return released;
    }, [syncLevelMeter]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            stop();
        };
    }, [stop]);

    const resolvedMediaDevices = resolveMediaDevices(options.mediaDevices);
    useEffect(() => {
        if (!hasPermission || !resolvedMediaDevices?.addEventListener) {
            return;
        }
        let active = true;
        const handleDeviceChange = () => {
            void enumerateCallDevices(resolvedMediaDevices)
                .then((next) => {
                    if (active) {
                        setDevices(next);
                    }
                })
                .catch(() => undefined);
        };
        resolvedMediaDevices.addEventListener('devicechange', handleDeviceChange);
        return () => {
            active = false;
            resolvedMediaDevices.removeEventListener?.('devicechange', handleDeviceChange);
        };
    }, [hasPermission, resolvedMediaDevices]);

    const start = useCallback((): Promise<MediaStream | null> => {
        if (streamRef.current && permissionStateRef.current === 'granted') {
            return Promise.resolve(streamRef.current);
        }
        if (startPromiseRef.current) {
            return startPromiseRef.current;
        }

        if (streamRef.current) {
            syncLevelMeter(null);
            stopStreamTracks(streamRef.current);
            streamRef.current = null;
            if (mountedRef.current) {
                setStream(null);
            }
            clearEngineStream();
        }

        const epoch = sessionEpochRef.current;
        const callKey = callKeyRef.current;
        const prefs = preferencesRef.current;
        const mediaDevices = resolveMediaDevices(optionsRef.current.mediaDevices);

        const promise = acquireLocalMedia({
            mediaDevices,
            settings: { musicSound: prefs.musicSound, headphones: prefs.headphones },
            cameraId: prefs.cameraId,
            microphoneId: prefs.microphoneId,
            callKey,
            setLocalStream: makeGuardedSetter(epoch),
        }).then(async (result) => {
            if (startPromiseRef.current === promise) {
                startPromiseRef.current = null;
            }
            if (!mountedRef.current || epoch !== sessionEpochRef.current) {
                if (result.ok) {
                    stopStreamTracks(result.stream);
                }
                return null;
            }
            if (!result.ok) {
                updatePermissionState(result.failure);
                return null;
            }

            streamRef.current = result.stream;
            setStream(result.stream);
            setHasPermission(true);
            updatePermissionState('granted');
            syncLevelMeter(result.stream);

            if (result.retriedWithoutDeviceId) {
                const patch: Partial<MediaPreferences> = {};
                if (preferencesRef.current.cameraId !== null) {
                    patch.cameraId = readTrackDeviceId(result.stream.getVideoTracks()[0]);
                }
                if (preferencesRef.current.microphoneId !== null) {
                    patch.microphoneId = readTrackDeviceId(result.stream.getAudioTracks()[0]);
                }
                if (Object.keys(patch).length > 0) {
                    updatePreferences(patch);
                }
            }

            await refreshDevices();
            if (!mountedRef.current || epoch !== sessionEpochRef.current) {
                return null;
            }
            return result.stream;
        });

        startPromiseRef.current = promise;
        return promise;
    }, [
        clearEngineStream,
        makeGuardedSetter,
        refreshDevices,
        syncLevelMeter,
        updatePermissionState,
        updatePreferences,
    ]);

    const switchTrack = useCallback(
        async (
            kind: LocalMediaTrackKind,
            deviceId: string | null,
            settings: MusicAudioSettings,
            persistDeviceId: boolean,
        ): Promise<boolean> => {
            const epoch = sessionEpochRef.current;
            if (startPromiseRef.current) {
                await startPromiseRef.current;
            }
            if (!mountedRef.current || epoch !== sessionEpochRef.current || !streamRef.current) {
                return false;
            }

            const callKey = callKeyRef.current;
            const opts = optionsRef.current;
            const mediaDevices = resolveMediaDevices(opts.mediaDevices);

            const result = await switchLocalMediaTrack({
                kind,
                currentStream: () => streamRef.current,
                deviceId,
                settings,
                mediaDevices,
                createMediaStream: opts.createMediaStream,
                callKey,
                setLocalStream: makeGuardedSetter(epoch),
                ownsStream: () => mountedRef.current && epoch === sessionEpochRef.current,
            });

            if (!mountedRef.current || epoch !== sessionEpochRef.current) {
                stopOwnedTracks(result.stream);
                return false;
            }

            streamRef.current = result.stream;
            setStream(result.stream);
            syncLevelMeter(result.stream);

            if (!result.ok) {
                updatePermissionState(result.failure);
                return false;
            }

            updatePermissionState('granted');
            if (persistDeviceId) {
                const track = kind === 'audio' ? result.stream.getAudioTracks()[0] : result.stream.getVideoTracks()[0];
                const nextId = result.retriedWithoutDeviceId ? readTrackDeviceId(track) : deviceId;
                updatePreferences(kind === 'audio' ? { microphoneId: nextId } : { cameraId: nextId });
            } else if (result.retriedWithoutDeviceId && kind === 'audio') {
                updatePreferences({ microphoneId: readTrackDeviceId(result.stream.getAudioTracks()[0]) });
            }
            return true;
        },
        [makeGuardedSetter, stopOwnedTracks, syncLevelMeter, updatePermissionState, updatePreferences],
    );

    const switchCamera = useCallback(
        async (deviceId: string | null): Promise<boolean> => {
            const normalized = normalizeDeviceId(deviceId);
            if (!streamRef.current && !startPromiseRef.current) {
                updatePreferences({ cameraId: normalized });
                return true;
            }
            return switchTrack('video', normalized, preferencesRef.current, true);
        },
        [switchTrack, updatePreferences],
    );

    const switchMicrophone = useCallback(
        async (deviceId: string | null): Promise<boolean> => {
            const normalized = normalizeDeviceId(deviceId);
            if (!streamRef.current && !startPromiseRef.current) {
                updatePreferences({ microphoneId: normalized });
                return true;
            }
            return switchTrack('audio', normalized, preferencesRef.current, true);
        },
        [switchTrack, updatePreferences],
    );

    const selectSpeaker = useCallback(
        (deviceId: string | null) => {
            updatePreferences({ speakerId: normalizeDeviceId(deviceId) });
        },
        [updatePreferences],
    );

    const setMusicSound = useCallback(
        async (enabled: boolean): Promise<boolean> => {
            if (enabled === preferencesRef.current.musicSound) {
                return true;
            }
            const next = updatePreferences({ musicSound: enabled });
            if (!streamRef.current && !startPromiseRef.current) {
                return true;
            }
            return switchTrack('audio', next.microphoneId, next, false);
        },
        [switchTrack, updatePreferences],
    );

    const setHeadphones = useCallback(
        async (enabled: boolean): Promise<boolean> => {
            if (enabled === preferencesRef.current.headphones) {
                return true;
            }
            const next = updatePreferences({ headphones: enabled });
            if (!next.musicSound || (!streamRef.current && !startPromiseRef.current)) {
                return true;
            }
            return switchTrack('audio', next.microphoneId, next, false);
        },
        [switchTrack, updatePreferences],
    );

    const userAgent = options.userAgent ?? globalThis.navigator?.userAgent ?? '';
    const deniedHelp = permissionState === 'denied' ? getDeniedSettingsHelp(userAgent) : null;
    const { appliedAudio, appliedSummary } = readAppliedAudio(stream);
    const activeCameraId = readTrackDeviceId(stream?.getVideoTracks()[0]);
    const activeMicrophoneId = readTrackDeviceId(stream?.getAudioTracks()[0]);

    return {
        stream,
        permissionState,
        deniedHelp,
        devices,
        cameraId: preferences.cameraId ?? activeCameraId,
        microphoneId: preferences.microphoneId ?? activeMicrophoneId,
        speakerId: preferences.speakerId,
        musicSound: preferences.musicSound,
        headphones: preferences.headphones,
        appliedAudio,
        appliedSummary,
        level,
        start,
        stop,
        release,
        switchCamera,
        switchMicrophone,
        selectSpeaker,
        setMusicSound,
        setHeadphones,
    };
}
