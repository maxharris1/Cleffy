import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type ReactNode,
    type PointerEvent,
    type KeyboardEvent,
    type CSSProperties,
    type ComponentProps,
} from 'react';
import { createPortal } from 'react-dom';

import { CallPill } from '@/features/call/CallPill';
import { useCallSurface } from '@/features/call/callSurface';
import type { CallRole, CallState } from '@/features/call/peerConnection';
import { loadMediaPreferences } from '@/features/call/localMedia';
import { useRightDock } from '@/features/call/rightDock';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { useTrackSnapshot } from '@/features/call/useTrackSnapshot';
import { useWindowPlacement } from '@/features/call/useWindowPlacement';
import { VideoTile } from '@/features/call/VideoTile';
import { useBottomDockHeight } from '@/features/viewer/bottomDock';
import { useStandSurface } from '@/features/viewer/stand/standMode';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { ChevronDownIcon, MicIcon, MicOffIcon, PhoneOffIcon, SettingsIcon, VideoIcon, VideoOffIcon } from '@/ui/icons';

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
    initialStream?: MediaStream | null;
    /** Student: where the teacher is while their scores differ. */
    follow?: { teacherName: string; title: string; onGo: () => void } | undefined;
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

const isTrackPaused = (tracks: MediaStreamTrack[]) =>
    tracks.length > 0 && tracks.every((track) => track.muted || track.readyState === 'ended');

const mediaErrorName = (error: unknown): string =>
    typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';

const requestAudioTrack = async (
    media: Pick<MediaDevices, 'getUserMedia'>,
    isActive: () => boolean,
): Promise<MediaStream | null> => {
    const { microphoneId } = loadMediaPreferences();
    if (!microphoneId) {
        return media.getUserMedia({ audio: true, video: false });
    }
    try {
        return await media.getUserMedia({ audio: { deviceId: { exact: microphoneId } }, video: false });
    } catch (error) {
        if (!isActive()) {
            return null;
        }
        const name = mediaErrorName(error);
        if (name !== 'OverconstrainedError' && name !== 'NotFoundError') {
            throw error;
        }
        return media.getUserMedia({ audio: true, video: false });
    }
};

const useLocalMedia = (setLocalStream: UseLessonCallResult['setLocalStream'], initialStream: MediaStream | null) => {
    const [stream, setStream] = useState<MediaStream | null>(initialStream);
    const [off, setOff] = useState<Record<TrackKind, boolean>>({ audio: false, video: false });
    const choices = useRef(off);
    const acquired = useRef<MediaStream | null>(null);
    const pendingAudio = useRef<MediaStreamTrack | null>(null);
    const sessionRef = useRef(0);
    const activeSession = useRef<number | null>(null);
    const restartingSession = useRef<number | null>(null);

    useEffect(() => {
        const session = sessionRef.current + 1;
        sessionRef.current = session;
        activeSession.current = session;
        const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
        if (initialStream) {
            acquired.current = initialStream;
            setKindEnabled(initialStream, 'audio', !choices.current.audio);
            setKindEnabled(initialStream, 'video', !choices.current.video);
            void setLocalStream(initialStream);
        } else if (media?.getUserMedia) {
            const { cameraId, microphoneId } = loadMediaPreferences();
            media
                .getUserMedia({
                    audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
                    video: cameraId ? { deviceId: { exact: cameraId } } : true,
                })
                .then((granted) => {
                    if (activeSession.current !== session) {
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
        }
        return () => {
            activeSession.current = null;
            pendingAudio.current = null;
            const handedOff = new Set(initialStream?.getTracks());
            acquired.current?.getTracks().forEach((track) => {
                if (!handedOff.has(track)) track.stop();
            });
            acquired.current = null;
        };
    }, [setLocalStream, initialStream]);

    const endSession = useCallback(() => {
        activeSession.current = null;
        pendingAudio.current = null;
    }, []);

    const restartAudio = useCallback(async () => {
        const session = activeSession.current;
        if (session === null || restartingSession.current === session) {
            return;
        }
        const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
        if (!media?.getUserMedia) {
            return;
        }
        const isActive = () => activeSession.current === session;
        restartingSession.current = session;
        let newAudio: MediaStreamTrack | undefined;
        let pending: MediaStreamTrack | undefined;
        try {
            const captured = await requestAudioTrack(media, isActive);
            if (!captured) {
                return;
            }
            const capturedTracks = captured.getTracks();
            if (!isActive()) {
                capturedTracks.forEach((track) => track.stop());
                return;
            }
            newAudio = captured.getAudioTracks?.()[0] ?? capturedTracks.find((track) => track.kind === 'audio');
            capturedTracks.forEach((track) => {
                if (track !== newAudio) {
                    track.stop();
                }
            });
            if (!newAudio) {
                return;
            }
            newAudio.enabled = !choices.current.audio;
            pending = newAudio;
            pendingAudio.current = pending;
            const previous = acquired.current;
            const oldAudio = previous?.getAudioTracks?.() ?? [];
            const keptVideo = (previous?.getVideoTracks?.() ?? []).filter((track) => track.readyState !== 'ended');
            const nextStream = new MediaStream([newAudio, ...keptVideo]);
            await setLocalStream(nextStream);
            if (!isActive()) {
                newAudio.stop();
                return;
            }
            newAudio = undefined;
            acquired.current = nextStream;
            setStream(nextStream);
            oldAudio.forEach((track) => track.stop());
        } catch {
            newAudio?.stop();
        } finally {
            if (pending && pendingAudio.current === pending) {
                pendingAudio.current = null;
            }
            if (restartingSession.current === session) {
                restartingSession.current = null;
            }
        }
    }, [setLocalStream]);

    useEffect(() => {
        if (typeof document === 'undefined') {
            return;
        }
        const onVisibilityChange = () => {
            if (
                document.visibilityState === 'visible' &&
                !choices.current.audio &&
                isTrackPaused(acquired.current?.getAudioTracks?.() ?? [])
            ) {
                void restartAudio();
            }
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => document.removeEventListener('visibilitychange', onVisibilityChange);
    }, [restartAudio]);

    const toggle = (kind: TrackKind) => {
        const next = { ...choices.current, [kind]: !choices.current[kind] };
        choices.current = next;
        setKindEnabled(acquired.current, kind, !next[kind]);
        if (kind === 'audio' && pendingAudio.current) {
            pendingAudio.current.enabled = !next.audio;
        }
        setOff(next);
    };

    return { stream, muted: off.audio, cameraOff: off.video, toggle, restartAudio, endSession };
};

const allMuted = (tracks: MediaStreamTrack[]) =>
    tracks.length > 0 && tracks.every((track) => track.muted || !track.enabled);

type Corner = 'br' | 'bl' | 'tr' | 'tl';

const usePhoneTile = () => {
    const bottom = 16 + useBottomDockHeight();
    const [corner, setCorner] = useState<Corner>('br');
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const start = useRef<{ x: number; y: number; id: number; viewer: DOMRect } | null>(null);
    const style: CSSProperties = {
        ...(corner.startsWith('b')
            ? { bottom, marginBottom: 'calc(var(--toolbar-bottom-clearance, var(--safe-bottom)) + 56px)' }
            : { top: 16 }),
        ...(corner.endsWith('r') ? { right: 16 } : { left: 16 }),
        transform: offset.x || offset.y ? `translate(${offset.x}px, ${offset.y}px)` : undefined,
    };

    const cancel = () => {
        start.current = null;
        setOffset({ x: 0, y: 0 });
    };

    const handleProps = {
        onPointerDown(event: PointerEvent<HTMLElement>) {
            const viewer = event.currentTarget.closest('section')?.parentElement;
            if (!viewer || event.button !== 0 || start.current) return;
            event.currentTarget.setPointerCapture?.(event.pointerId);
            start.current = {
                x: event.clientX,
                y: event.clientY,
                id: event.pointerId,
                viewer: viewer.getBoundingClientRect(),
            };
        },
        onPointerMove(event: PointerEvent<HTMLElement>) {
            const origin = start.current;
            if (!origin || origin.id !== event.pointerId) return;
            setOffset({ x: event.clientX - origin.x, y: event.clientY - origin.y });
        },
        onPointerUp(event: PointerEvent<HTMLElement>) {
            if (!start.current || start.current.id !== event.pointerId) return;
            const { viewer, x, y } = start.current;
            cancel();
            if (event.clientX === x && event.clientY === y) return;
            const row = event.clientY < viewer.top + viewer.height / 2 ? 't' : 'b';
            const column = event.clientX < viewer.left + viewer.width / 2 ? 'l' : 'r';
            setCorner(`${row}${column}`);
        },
        onPointerCancel: cancel,
        onKeyDown(event: KeyboardEvent<HTMLElement>) {
            const left = corner.endsWith('l');
            const top = corner.startsWith('t');
            const moves: Record<string, Corner> = {
                ArrowLeft: top ? 'tl' : 'bl',
                ArrowRight: top ? 'tr' : 'br',
                ArrowUp: left ? 'tl' : 'tr',
                ArrowDown: left ? 'bl' : 'br',
            };
            const next = moves[event.key];
            if (next) {
                event.preventDefault();
                setCorner(next);
            }
        },
    };
    return { style, handleProps };
};

const CollapseButton = ({ onClick }: { onClick: () => void }) => (
    <button
        type="button"
        aria-label="Collapse call window"
        onClick={onClick}
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-stone-300 hover:bg-white/15"
    >
        <ChevronDownIcon size={16} />
    </button>
);

const StandCall = (props: Omit<ComponentProps<typeof CallPill>, 'onExpand'>) => {
    const [view, setView] = useState<'pill' | 'video'>('pill');
    return view === 'pill' ? (
        <CallPill {...props} stand onExpand={() => setView('video')} />
    ) : (
        <div
            role="dialog"
            aria-label="Lesson call video"
            data-ui-overlay
            className="absolute top-[calc(1rem+var(--safe-top))] right-4 z-30 w-80 max-w-[calc(100%-2rem)] overflow-hidden rounded-xl bg-stone-900 shadow-xl"
        >
            <div className="flex items-center justify-between pl-3 text-xs font-semibold text-white">
                Lesson call
                <CollapseButton onClick={() => setView('pill')} />
            </div>
            <VideoTile
                stream={props.stream}
                name={props.remoteName}
                label={props.remoteName}
                cameraOff={props.cameraOff}
                muteAudio
                className="aspect-video"
            />
        </div>
    );
};

const OpenCallWindow = ({
    call,
    role,
    remoteName,
    remoteMuted,
    remoteCameraOff,
    initialStream = null,
    follow,
    status,
}: CallWindowProps & { status: OpenStatus }) => {
    const wide = useMediaQuery('(min-width: 1024px)');
    const phone = !useMediaQuery('(min-width: 640px)');
    const tile = usePhoneTile();
    const surface = useCallSurface();
    const standSurface = useStandSurface();
    const [collapsed, setCollapsed] = useState(false);
    const [connectedAt, setConnectedAt] = useState<number | null>(null);
    if (status === 'connected' && connectedAt === null) {
        setConnectedAt(Date.now);
    }
    const dockRef = useRightDock();
    const { placement, measureRef, handleProps, resizeProps } = useWindowPlacement();
    const docked = !phone && placement.mode === 'docked';
    const reservesDock = !!surface && wide && docked && !collapsed && !standSurface;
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
    const {
        stream: localStream,
        muted,
        cameraOff,
        toggle,
        restartAudio,
        endSession,
    } = useLocalMedia(call.setLocalStream, initialStream);
    const remoteMicMuted = useTrackSnapshot(call.remoteStream, 'audio', allMuted);
    const localAudioPaused = useTrackSnapshot(localStream, 'audio', isTrackPaused);
    const localVideoPaused = useTrackSnapshot(localStream, 'video', isTrackPaused);
    const micPaused = !muted && localAudioPaused;
    const reportedMuted = !localStream || muted || localAudioPaused;
    const reportedCameraOff = !localStream || cameraOff || localVideoPaused;
    const remotePresenceMuted = remoteMuted ?? call.remoteMuted;
    const remoteCameraHidden = remoteCameraOff ?? call.remoteCameraOff ?? false;
    const { setMediaState } = call;
    useEffect(() => {
        setMediaState({ muted: reportedMuted, cameraOff: reportedCameraOff });
    }, [setMediaState, reportedMuted, reportedCameraOff]);
    const waiting = role === 'teacher' && (status === 'starting' || status === 'ringing');
    const connection = CONNECTION[status];
    const overlay = waiting
        ? `Waiting for ${remoteName ?? 'your student'} to join`
        : status === 'reconnecting'
          ? 'Reconnecting…'
          : status === 'connected'
            ? null
            : 'Connecting…';

    const micLabel = micPaused ? 'Mic paused, tap to restart' : muted ? 'Unmute' : 'Mute';
    const handleMicClick = micPaused ? () => void restartAudio() : () => toggle('audio');

    const pillProps = {
        stream: call.remoteStream,
        remoteName,
        cameraOff: remoteCameraHidden,
        connection,
        connectedAt,
        muted,
        micPaused,
        onMute: handleMicClick,
    };

    const callWindow = (
        <section
            data-ui-overlay
            hidden={collapsed || !!standSurface}
            ref={windowRef}
            aria-label="Lesson call"
            style={
                phone
                    ? surface
                        ? tile.style
                        : undefined
                    : surface && placement.mode === 'floating'
                      ? { width: placement.width, left: placement.x, top: placement.y }
                      : { width: placement.width }
            }
            className={[
                'z-30 overflow-hidden rounded-xl bg-stone-900 shadow-xl ring-1 ring-stone-900/10',
                surface ? 'absolute' : 'fixed right-6 bottom-6',
                phone ? 'w-40' : surface && docked ? (wide ? 'top-4 right-4' : 'right-4 bottom-4') : '',
            ].join(' ')}
        >
            <div className="flex items-center">
                <div
                    {...(surface && {
                        role: 'button',
                        tabIndex: 0,
                        'aria-label': `Call window, ${docked ? 'docked' : 'floating'}`,
                        ...(phone ? tile.handleProps : handleProps),
                    })}
                    className={[
                        'flex h-8 min-w-0 flex-1 items-center gap-1.5 px-2.5 text-xs text-stone-300 select-none',
                        surface
                            ? 'cursor-grab touch-none focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-white active:cursor-grabbing'
                            : '',
                    ].join(' ')}
                >
                    <span className="font-semibold text-white">
                        {phone && status === 'connected' ? 'In call · 2' : 'Lesson call'}
                    </span>
                    <span className="ml-1 inline-flex items-center gap-1">
                        <span aria-hidden="true" className={`h-[7px] w-[7px] rounded-full ${connection.dot}`} />
                        {!phone && connection.label}
                    </span>
                </div>
                <CollapseButton onClick={() => setCollapsed(true)} />
            </div>
            <div className="relative">
                <div className={phone ? 'relative aspect-[4/3]' : 'relative aspect-video'}>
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
                                muted={remotePresenceMuted ?? remoteMicMuted}
                                micUnavailable={
                                    remotePresenceMuted === false && status === 'connected' && remoteMicMuted
                                }
                                cameraOff={remoteCameraHidden}
                                className="h-full w-full"
                            />
                            <div
                                className={
                                    phone ? 'absolute right-1 bottom-1 h-7 w-9' : 'absolute top-2 right-2 h-12 w-16'
                                }
                            >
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
                </div>
                <div
                    className={
                        phone
                            ? 'flex items-center justify-center gap-1 py-1'
                            : 'absolute inset-x-0 bottom-0 flex h-[52px] items-center justify-center gap-2 bg-gradient-to-b from-transparent to-black/55'
                    }
                >
                    <ControlButton
                        label={micLabel}
                        tone={micPaused ? 'warning' : muted ? 'active' : 'default'}
                        onClick={handleMicClick}
                    >
                        {micPaused || muted ? <MicOffIcon size={18} /> : <MicIcon size={18} />}
                    </ControlButton>
                    <ControlButton
                        label={cameraOff ? 'Turn camera on' : 'Turn camera off'}
                        tone={cameraOff ? 'active' : 'default'}
                        onClick={() => toggle('video')}
                    >
                        {cameraOff ? <VideoOffIcon size={18} /> : <VideoIcon size={18} />}
                    </ControlButton>
                    <ControlButton label="Call settings">
                        <SettingsIcon size={18} />
                    </ControlButton>
                    <button
                        type="button"
                        onClick={() => {
                            endSession();
                            if (role === 'teacher') call.end();
                            else call.leave();
                        }}
                        className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-full bg-red-700 text-[13px] font-semibold text-white hover:bg-red-800 ${phone ? 'w-9' : 'px-3'}`}
                    >
                        <PhoneOffIcon size={16} />
                        <span className={phone ? 'sr-only' : undefined}>Leave</span>
                    </button>
                </div>
            </div>
            {follow ? (
                <div className="flex items-center gap-2 border-t border-white/10 px-3 py-2 text-[13px] text-white">
                    <p className="min-w-0 flex-1 truncate">
                        {follow.teacherName} is on <span className="font-semibold">{follow.title}</span>
                    </p>
                    <button
                        type="button"
                        onClick={follow.onGo}
                        className="shrink-0 rounded-full bg-white px-3 py-1 text-[13px] font-semibold text-stone-900 hover:bg-white/90"
                    >
                        Go there
                    </button>
                </div>
            ) : null}
            {surface && !phone && (
                <div
                    aria-hidden="true"
                    {...resizeProps}
                    className="absolute right-0 bottom-0 h-3.5 w-3.5 cursor-nwse-resize touch-none"
                >
                    <svg width="14" height="14" viewBox="0 0 14 14">
                        <path d="M13 5L5 13M13 9l-4 4" stroke="#fff" strokeWidth="1.4" opacity="0.7" />
                    </svg>
                </div>
            )}
        </section>
    );

    return (
        <>
            {createPortal(
                <>
                    {callWindow}
                    {collapsed && !standSurface ? (
                        <CallPill {...pillProps} offScore={!surface} onExpand={() => setCollapsed(false)} />
                    ) : null}
                </>,
                surface ?? document.body,
            )}
            {standSurface ? createPortal(<StandCall {...pillProps} />, standSurface) : null}
        </>
    );
};

const CONTROL_TONES = {
    default: 'bg-white/15 hover:bg-white/25',
    active: 'bg-red-600 hover:bg-red-700',
    warning: 'bg-amber-600 hover:bg-amber-700',
} as const;

const ControlButton = ({
    label,
    tone = 'default',
    onClick,
    children,
}: {
    label: string;
    tone?: keyof typeof CONTROL_TONES;
    onClick?: () => void;
    children: ReactNode;
}) => (
    <button
        type="button"
        aria-label={label}
        title={label}
        onClick={onClick}
        className={`inline-flex h-9 w-9 items-center justify-center rounded-full text-white ${CONTROL_TONES[tone]}`}
    >
        {children}
    </button>
);
