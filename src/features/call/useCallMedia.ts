import { useCallback, useEffect, useRef, useState } from 'react';

import {
    buildAudioTrackConstraints,
    buildVideoTrackConstraints,
    FAILURE_MESSAGES,
    loadMediaPreferences,
    mapMediaError,
    saveMediaPreferences,
    type LocalMediaStreamSetter,
    type LocalMediaTrackKind,
    type MediaPreferences,
} from '@/features/call/localMedia';
import { applyAudioTrackHint } from '@/features/call/musicAudio';

const LOW_DATA = { width: { max: 640 }, height: { max: 360 }, frameRate: { max: 15 } };
// Chromium keeps the reduced picture when constraints are cleared, so Auto names the getUserMedia default.
const AUTO_QUALITY = { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } };

export const isTrackPaused = (tracks: MediaStreamTrack[]) =>
    tracks.length > 0 && tracks.every((track) => track.muted || track.readyState === 'ended');

type CaptureKind = LocalMediaTrackKind | 'both';
type MediaIssue = { message: string; retry: () => void };

function constraints(kind: CaptureKind, prefs: MediaPreferences): MediaStreamConstraints {
    return {
        audio: kind === 'video' ? false : buildAudioTrackConstraints(prefs, prefs.microphoneId),
        video: kind === 'audio' ? false : buildVideoTrackConstraints(prefs.cameraId),
    };
}

export const useCallMedia = (setLocalStream: LocalMediaStreamSetter, initialStream: MediaStream | null) => {
    const [stream, setStream] = useState(initialStream);
    const [preferences, setPreferences] = useState(() => loadMediaPreferences());
    const [lowData, setLowData] = useState(false);
    const [busy, setBusy] = useState(false);
    const [issue, setIssue] = useState<MediaIssue | null>(null);
    const [off, setOff] = useState({ audio: false, video: false });
    const choices = useRef(off);
    const acquired = useRef(initialStream);
    const pending = useRef<MediaStream | null>(null);
    const active = useRef<AbortController | null>(null);
    const capturing = useRef(false);

    const save = useCallback((prefs: MediaPreferences) => {
        saveMediaPreferences(prefs);
        setPreferences(prefs);
    }, []);

    const capture = useCallback(
        async function capture(kind: CaptureKind, prefs: MediaPreferences, low: boolean) {
            const session = active.current;
            if (!session || capturing.current) return;
            const media = navigator.mediaDevices;
            capturing.current = true;
            setBusy(true);
            setIssue(null);
            let captured: MediaStream | undefined;
            try {
                if (!media?.getUserMedia) throw new DOMException('Media unavailable', 'NotFoundError');
                try {
                    captured = await media.getUserMedia(constraints(kind, prefs));
                } catch (error) {
                    const exact = (kind !== 'video' && prefs.microphoneId) || (kind !== 'audio' && prefs.cameraId);
                    if (session.signal.aborted || !exact || mapMediaError(error) !== 'no-device') throw error;
                    prefs = {
                        ...prefs,
                        cameraId: kind === 'audio' ? prefs.cameraId : null,
                        microphoneId: kind === 'video' ? prefs.microphoneId : null,
                    };
                    captured = await media.getUserMedia(constraints(kind, prefs));
                }
                session.signal.throwIfAborted();
                pending.current = captured;
                for (const track of captured.getTracks()) {
                    track.enabled = track.kind === 'audio' ? !choices.current.audio : !choices.current.video;
                    if (track.kind === 'audio') applyAudioTrackHint(track, prefs);
                    else if (low) await track.applyConstraints(LOW_DATA);
                }
                if (session.signal.aborted) return;
                const old = acquired.current?.getTracks() ?? [];
                let next = captured;
                if (kind !== 'both') {
                    const replacement = captured.getTracks().find((track) => track.kind === kind);
                    if (!replacement) throw new DOMException('Missing track', 'NotFoundError');
                    for (const track of captured.getTracks()) {
                        if (track !== replacement) track.stop();
                    }
                    const kept = old.filter((track) => track.kind !== kind && track.readyState !== 'ended');
                    next = new MediaStream([replacement, ...kept]);
                }
                await setLocalStream(next);
                if (session.signal.aborted) return;
                acquired.current = next;
                setStream(next);
                save(prefs);
                for (const track of old) {
                    if (kind === 'both' || track.kind === kind) track.stop();
                }
            } catch (error) {
                captured?.getTracks().forEach((track) => track.stop());
                if (!session.signal.aborted) {
                    setIssue({
                        message: FAILURE_MESSAGES[mapMediaError(error)],
                        retry: () => void capture(kind, prefs, low),
                    });
                }
            } finally {
                if (!session.signal.aborted) {
                    pending.current = null;
                    capturing.current = false;
                    setBusy(false);
                }
            }
        },
        [save, setLocalStream],
    );

    const endSession = useCallback(() => {
        active.current?.abort();
        active.current = null;
        pending.current?.getTracks().forEach((track) => track.stop());
        pending.current = null;
        capturing.current = false;
    }, []);

    useEffect(() => {
        const session = new AbortController();
        active.current = session;
        acquired.current = initialStream;
        if (initialStream) {
            const attach = async () => {
                try {
                    await setLocalStream(initialStream);
                } catch {
                    if (session.signal.aborted || acquired.current !== initialStream) return;
                    setIssue({
                        message: 'Couldn’t send your sound and video.',
                        retry: () => {
                            setIssue(null);
                            void attach();
                        },
                    });
                }
            };
            void attach();
        } else {
            void capture('both', loadMediaPreferences(), false);
        }
        return () => {
            endSession();
            const handedOff = new Set(initialStream?.getTracks());
            acquired.current?.getTracks().forEach((track) => {
                if (!handedOff.has(track)) track.stop();
            });
            acquired.current = null;
        };
    }, [capture, endSession, initialStream, setLocalStream]);

    const restartAudio = useCallback(
        () => void capture('audio', preferences, lowData),
        [capture, preferences, lowData],
    );
    useEffect(() => {
        const onVisibilityChange = () => {
            if (
                document.visibilityState === 'visible' &&
                !choices.current.audio &&
                isTrackPaused(acquired.current?.getAudioTracks() ?? [])
            ) {
                restartAudio();
            }
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => document.removeEventListener('visibilitychange', onVisibilityChange);
    }, [restartAudio]);

    const toggle = (kind: LocalMediaTrackKind) => {
        const next = { ...choices.current, [kind]: !choices.current[kind] };
        choices.current = next;
        for (const source of [acquired.current, pending.current]) {
            for (const track of source?.getTracks() ?? []) {
                if (track.kind === kind) track.enabled = !next[kind];
            }
        }
        setOff(next);
    };

    const speakerFailed = useCallback(
        (current: string | null) => {
            save({ ...preferences, speakerId: current });
            setIssue({
                message: 'Those speakers are unavailable.',
                retry: () => {
                    setIssue(null);
                    save(preferences);
                },
            });
        },
        [preferences, save],
    );

    const change = (patch: Partial<MediaPreferences>) => {
        const prefs = { ...preferences, ...patch };
        if ('speakerId' in patch || ('headphones' in patch && !prefs.musicSound)) {
            setIssue(null);
            save(prefs);
            return;
        }
        if (('musicSound' in patch || 'headphones' in patch) && !capturing.current) {
            // Chromium gives a new capture the processing of a microphone track that is still live.
            acquired.current?.getAudioTracks().forEach((track) => track.stop());
        }
        void capture('cameraId' in patch ? 'video' : 'audio', prefs, lowData);
    };

    const changeQuality = async (low: boolean) => {
        const camera = acquired.current?.getVideoTracks()[0];
        if (!camera) return;
        setBusy(true);
        setIssue(null);
        try {
            await camera.applyConstraints(low ? LOW_DATA : AUTO_QUALITY);
            setLowData(low);
        } catch {
            setIssue({ message: 'Your camera couldn’t change video quality.', retry: () => void changeQuality(low) });
        } finally {
            setBusy(false);
        }
    };

    return {
        stream,
        muted: off.audio,
        cameraOff: off.video,
        toggle,
        restartAudio,
        endSession,
        preferences,
        speakerFailed,
        change,
        lowData,
        changeQuality,
        busy,
        issue,
    };
};
