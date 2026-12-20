import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import type { CallRole, CallState } from '@/features/call/peerConnection';
import { loadMediaPreferences } from '@/features/call/localMedia';
import { useRightDock } from '@/features/call/rightDock';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { useTrackSnapshot } from '@/features/call/useTrackSnapshot';
import { useWindowPlacement } from '@/features/call/useWindowPlacement';
import { VideoTile } from '@/features/call/VideoTile';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { MicIcon, MicOffIcon, PhoneOffIcon, SettingsIcon, VideoIcon, VideoOffIcon } from '@/ui/icons';

type OpenStatus = 'starting' | 'ringing' | 'connecting' | 'connected' | 'reconnecting';

const OPEN: ReadonlySet<CallState['status']> = new Set<OpenStatus>([
    'starting',
    'ringing',
    'connecting',
    'connected',
    'reconnecting',
]);

const CONNECTION: Record<OpenStatus, { dot: string; label: string }> = {
    starting: { dot: 'bg-amber-400', label: 'Connecting' },
    ringing: { dot: 'bg-amber-400', label: 'Ringing' },
    connecting: { dot: 'bg-amber-400', label: 'Connecting' },
    connected: { dot: 'bg-green-400', label: 'Good' },
    reconnecting: { dot: 'bg-red-400', label: 'Reconnecting' },
};

export interface CallWindowProps {
    call: UseLessonCallResult;
    role: CallRole;
    remoteName: string | null;
    remoteMuted?: boolean;
    remoteCameraOff?: boolean;
}

export const CallWindow = (props: CallWindowProps) =>
    OPEN.has(props.call.state.status) ? (
        <OpenCallWindow {...props} status={props.call.state.status as OpenStatus} />
    ) : null;

type TrackKind = 'audio' | 'video';

const setKindEnabled = (stream: MediaStream | null, kind: TrackKind, enabled: boolean) => {
    stream?.getTracks().forEach((track) => {
        if (track.kind === kind) {
            track.enabled = enabled;
        }
    });
};

const useLocalMedia = (setLocalStream: UseLessonCallResult['setLocalStream']) => {
    const [stream, setStream] = useState<MediaStream | null>(null);
    const [off, setOff] = useState<Record<TrackKind, boolean>>({ audio: false, video: false });
    const choices = useRef(off);
    const acquired = useRef<MediaStream | null>(null);

    useEffect(() => {
        const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
        if (!media?.getUserMedia) {
            return;
        }
        let cancelled = false;
        const { cameraId, microphoneId } = loadMediaPreferences();
        media
            .getUserMedia({
                audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
                video: cameraId ? { deviceId: { exact: cameraId } } : true,
            })
            .then((granted) => {
                if (cancelled) {
                    granted.getTracks().forEach((track) => track.stop());
                    return;
                }
                acquired.current = granted;
                setKindEnabled(granted, 'audio', !choices.current.audio);
                setKindEnabled(granted, 'video', !choices.current.video);
                setStream(granted);
                void setLocalStream(granted);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
            acquired.current?.getTracks().forEach((track) => track.stop());
            acquired.current = null;
        };
    }, [setLocalStream]);

    const toggle = (kind: TrackKind) => {
        const next = { ...choices.current, [kind]: !choices.current[kind] };
        choices.current = next;
        setKindEnabled(acquired.current, kind, !next[kind]);
        setOff(next);
    };

    return { stream, muted: off.audio, cameraOff: off.video, toggle };
};

const allMuted = (tracks: MediaStreamTrack[]) =>
    tracks.length > 0 && tracks.every((track) => track.muted || !track.enabled);

const OpenCallWindow = ({
    call,
    role,
    remoteName,
    remoteMuted,
    remoteCameraOff = false,
    status,
}: CallWindowProps & { status: OpenStatus }) => {
    const wide = useMediaQuery('(min-width: 1024px)');
    const dockRef = useRightDock();
    const { placement, measureRef, handleProps, resizeProps } = useWindowPlacement();
    const docked = placement.mode === 'docked';
    const reservesDock = wide && docked;
    const windowRef = useCallback(
        (node: HTMLElement | null) => {
            const unmeasure = measureRef(node);
            const undock = reservesDock ? dockRef(node) : undefined;
            return () => {
                unmeasure?.();
                undock?.();
            };
        },
        [measureRef, dockRef, reservesDock],
    );
    const { stream: localStream, muted, cameraOff, toggle } = useLocalMedia(call.setLocalStream);
    const remoteMicMuted = useTrackSnapshot(call.remoteStream, 'audio', allMuted);
    const waiting = role === 'teacher' && (status === 'starting' || status === 'ringing');
    const connection = CONNECTION[status];
    const overlay = waiting
        ? `Waiting for ${remoteName ?? 'your student'} to join`
        : status === 'reconnecting'
          ? 'Reconnecting…'
          : status === 'connected'
            ? null
            : 'Connecting…';

    return (
        <section
            ref={windowRef}
            aria-label="Lesson call"
            style={
                placement.mode === 'floating'
                    ? { width: placement.width, left: placement.x, top: placement.y }
                    : { width: placement.width }
            }
            className={[
                'absolute z-30 overflow-hidden rounded-xl bg-stone-900 shadow-xl ring-1 ring-stone-900/10',
                docked ? (wide ? 'top-4 right-4' : 'right-4 bottom-4') : '',
            ].join(' ')}
        >
            <div
                role="button"
                tabIndex={0}
                aria-label={`Call window, ${docked ? 'docked' : 'floating'}`}
                {...handleProps}
                className="flex h-8 cursor-grab touch-none items-center gap-1.5 px-2.5 text-xs text-stone-300 select-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-white active:cursor-grabbing"
            >
                <span className="font-semibold text-white">Lesson call</span>
                <span className="ml-1 inline-flex items-center gap-1">
                    <span aria-hidden="true" className={`h-[7px] w-[7px] rounded-full ${connection.dot}`} />
                    {connection.label}
                </span>
            </div>
            <div className="relative aspect-video">
                {waiting ? (
                    <VideoTile
                        stream={localStream}
                        name="You"
                        mirrored
                        muteAudio
                        cameraOff={cameraOff}
                        className="h-full w-full"
                    />
                ) : (
                    <>
                        <VideoTile
                            stream={call.remoteStream}
                            name={remoteName}
                            label={remoteName}
                            muted={remoteMuted ?? remoteMicMuted}
                            cameraOff={remoteCameraOff}
                            className="h-full w-full"
                        />
                        <div className="absolute top-2 right-2 h-12 w-16">
                            <VideoTile
                                stream={localStream}
                                name="You"
                                mirrored
                                muteAudio
                                cameraOff={cameraOff}
                                size="pip"
                                className="h-full w-full rounded-md ring-2 ring-white/85"
                            />
                        </div>
                    </>
                )}
                {overlay ? (
                    <div
                        role="status"
                        className="absolute inset-x-0 top-1/2 -translate-y-1/2 px-4 text-center text-sm font-medium text-white [text-shadow:0_1px_3px_rgb(0_0_0/0.6)]"
                    >
                        {overlay}
                    </div>
                ) : null}
                <div className="absolute inset-x-0 bottom-0 flex h-[52px] items-center justify-center gap-2 bg-gradient-to-b from-transparent to-black/55">
                    <ControlButton label={muted ? 'Unmute' : 'Mute'} active={muted} onClick={() => toggle('audio')}>
                        {muted ? <MicOffIcon size={18} /> : <MicIcon size={18} />}
                    </ControlButton>
                    <ControlButton
                        label={cameraOff ? 'Turn camera on' : 'Turn camera off'}
                        active={cameraOff}
                        onClick={() => toggle('video')}
                    >
                        {cameraOff ? <VideoOffIcon size={18} /> : <VideoIcon size={18} />}
                    </ControlButton>
                    <ControlButton label="Call settings">
                        <SettingsIcon size={18} />
                    </ControlButton>
                    <button
                        type="button"
                        onClick={() => (role === 'teacher' ? call.end() : call.leave())}
                        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-red-700 px-3 text-[13px] font-semibold text-white hover:bg-red-800"
                    >
                        <PhoneOffIcon size={16} />
                        Leave
                    </button>
                </div>
                <div
                    aria-hidden="true"
                    {...resizeProps}
                    className="absolute right-0 bottom-0 h-3.5 w-3.5 cursor-nwse-resize touch-none"
                >
                    <svg width="14" height="14" viewBox="0 0 14 14">
                        <path d="M13 5L5 13M13 9l-4 4" stroke="#fff" strokeWidth="1.4" opacity="0.7" />
                    </svg>
                </div>
            </div>
        </section>
    );
};

const ControlButton = ({
    label,
    active = false,
    onClick,
    children,
}: {
    label: string;
    active?: boolean;
    onClick?: () => void;
    children: ReactNode;
}) => (
    <button
        type="button"
        aria-label={label}
        title={label}
        onClick={onClick}
        className={[
            'inline-flex h-9 w-9 items-center justify-center rounded-full text-white',
            active ? 'bg-red-600 hover:bg-red-700' : 'bg-white/15 hover:bg-white/25',
        ].join(' ')}
    >
        {children}
    </button>
);
