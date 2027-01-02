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

import { callErrorFor, type CallStopReason } from '@/features/call/callErrors';
import { CallMenu } from '@/features/call/CallMenu';
import { CallPill } from '@/features/call/CallPill';
import { CallSettingsSheet } from '@/features/call/CallSettingsSheet';
import { useCallSurface } from '@/features/call/callSurface';
import type { CallRole, CallState } from '@/features/call/peerConnection';
import { useRightDock } from '@/features/call/rightDock';
import { isTrackPaused, useCallMedia } from '@/features/call/useCallMedia';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { useTrackSnapshot } from '@/features/call/useTrackSnapshot';
import { useWindowPlacement } from '@/features/call/useWindowPlacement';
import { VideoTile } from '@/features/call/VideoTile';
import { useBottomDockHeight } from '@/features/viewer/bottomDock';
import { useStandSurface } from '@/features/viewer/stand/standMode';
import { ViewerNotice } from '@/features/viewer/ViewerNotice';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { Button } from '@/ui/Button';
import { ChevronDownIcon, MicIcon, MicOffIcon, SettingsIcon, VideoIcon, VideoOffIcon } from '@/ui/icons';

type OpenStatus = Exclude<CallState['status'], 'idle' | 'failed' | 'ended'>;

const CONNECTION: Record<OpenStatus, { dot: string; label: string }> = {
    starting: { dot: 'bg-amber-400', label: 'Connecting' },
    ringing: { dot: 'bg-amber-400', label: 'Ringing' },
    connecting: { dot: 'bg-amber-400', label: 'Connecting' },
    connected: { dot: 'bg-green-400', label: 'Good' },
    reconnecting: { dot: 'bg-amber-400', label: 'Reconnecting' },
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

export const CallWindow = (props: CallWindowProps) => {
    const { state } = props.call;
    if (state.status === 'idle') return null;
    if (state.status === 'failed') return <StoppedCallWindow {...props} reason={state.reason} />;
    if (state.status === 'ended')
        return props.role === 'teacher' ? null : <StoppedCallWindow {...props} reason="ended" />;
    return <OpenCallWindow {...props} status={state.status} />;
};

const allMuted = (tracks: MediaStreamTrack[]) =>
    tracks.length > 0 && tracks.every((track) => track.muted || !track.enabled);

const FRAME = 'z-30 overflow-hidden rounded-xl bg-stone-900 shadow-xl ring-1 ring-stone-900/10';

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

const useWindowFrame = ({
    hidden = false,
    fitContent,
    phoneWidth,
}: {
    hidden?: boolean;
    fitContent?: boolean;
    phoneWidth: string;
}) => {
    const wide = useMediaQuery('(min-width: 1024px)');
    const phone = !useMediaQuery('(min-width: 640px)');
    const tile = usePhoneTile();
    const surface = useCallSurface();
    const standSurface = useStandSurface();
    const dockRef = useRightDock();
    const { placement, measureRef, handleProps, resizeProps } = useWindowPlacement({ fitContent });
    const docked = !phone && placement.mode === 'docked';
    const reservesDock = !!surface && wide && docked && !hidden && !standSurface;
    const ref = useCallback(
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
    const floating: CSSProperties =
        surface && placement.mode === 'floating' ? { left: placement.x, top: placement.y } : {};
    return {
        phone,
        surface,
        standSurface,
        docked,
        handleProps: phone ? tile.handleProps : handleProps,
        resizeProps,
        frame: {
            ref,
            'data-ui-overlay': true,
            'aria-label': 'Lesson call',
            style: phone ? (surface ? tile.style : undefined) : { width: placement.width, ...floating },
            className: [
                FRAME,
                surface ? 'absolute' : 'fixed right-6 bottom-6',
                phone ? phoneWidth : surface && docked ? (wide ? 'top-4 right-4' : 'right-4 bottom-4') : '',
            ].join(' '),
        },
    };
};

const SCROLL_TO_FIT: CSSProperties = { maxHeight: 'calc(100% - 2rem - var(--safe-top))', overflowY: 'auto' };

const StoppedCallWindow = ({ call, role, remoteName, reason }: CallWindowProps & { reason: CallStopReason }) => {
    const { surface, standSurface, frame } = useWindowFrame({ fitContent: true, phoneWidth: 'w-64' });
    const [closed, setClosed] = useState(false);
    const [retried, setRetried] = useState(false);
    if (closed) return null;
    const { message, action } = callErrorFor(reason, role, {
        teacherName: remoteName,
        teacherGone: role === 'student' && retried && !call.teacherInCall,
    });
    const retry = () => {
        setRetried(true);
        void (role === 'teacher' ? call.start() : call.join());
    };
    const standFrame = {
        className: `${FRAME} absolute top-[calc(1rem+var(--safe-top))] right-4 w-80 max-w-[calc(100%-2rem)]`,
    };
    return createPortal(
        <section
            {...frame}
            {...(standSurface && standFrame)}
            style={{ ...(!standSurface && frame.style), ...SCROLL_TO_FIT }}
        >
            <div className="flex h-8 items-center gap-2 px-2.5 text-xs font-semibold text-white select-none">
                Lesson call
                {reason !== 'ended' && (
                    <span
                        role="img"
                        title="Failed"
                        aria-label="Failed"
                        className="size-[7px] shrink-0 rounded-full bg-red-400"
                    />
                )}
            </div>
            <div className="px-2 pb-2">
                <ViewerNotice role="alert">
                    <p className="basis-full [overflow-wrap:anywhere]">{message}</p>
                    <div className="sticky bottom-0 basis-full bg-paper">
                        {action === 'plans' ? (
                            <a href="/pricing" className="font-semibold text-accent underline">
                                View plans
                            </a>
                        ) : action === 'retry' ? (
                            <Button size="sm" onClick={retry}>
                                Try again
                            </Button>
                        ) : (
                            <Button size="sm" variant="secondary" onClick={() => setClosed(true)}>
                                Close
                            </Button>
                        )}
                    </div>
                </ViewerNotice>
            </div>
        </section>,
        standSurface ?? surface ?? document.body,
    );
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
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [mirrored, setMirrored] = useState(true);
    const [collapsed, setCollapsed] = useState(false);
    const [connectedAt, setConnectedAt] = useState<number | null>(null);
    if (status === 'connected' && connectedAt === null) {
        setConnectedAt(Date.now);
    }
    const {
        stream: localStream,
        muted,
        cameraOff,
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
    } = useCallMedia(call.setLocalStream, initialStream);
    const [seenIssue, setSeenIssue] = useState(issue);
    if (issue !== seenIssue) {
        setSeenIssue(issue);
        if (issue) setCollapsed(false);
    }
    const { phone, surface, standSurface, docked, handleProps, resizeProps, frame } = useWindowFrame({
        hidden: collapsed,
        fitContent: !!issue,
        phoneWidth: 'w-40',
    });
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
    const connection = {
        ...CONNECTION[status],
        title:
            status === 'connected'
                ? call.relay
                    ? 'Connected through a relay'
                    : 'Connected directly'
                : CONNECTION[status].label,
    };
    const overlay = waiting
        ? `Waiting for ${remoteName ?? 'your student'} to join`
        : status === 'reconnecting'
          ? 'Reconnecting…'
          : status === 'connected'
            ? null
            : 'Connecting…';

    const micLabel = micPaused ? 'Mic paused, tap to restart' : muted ? 'Unmute' : 'Mute';
    const handleMicClick = micPaused ? restartAudio : () => toggle('audio');
    const hangUp = (action: () => void) => () => {
        endSession();
        action();
    };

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

    const error = issue && (
        <ViewerNotice role="alert" overlay>
            <p className="flex-1">{issue.message}</p>
            <Button size="sm" disabled={busy} onClick={issue.retry}>
                Try again
            </Button>
        </ViewerNotice>
    );

    const callWindow = (
        <section
            {...frame}
            style={{ ...frame.style, ...(issue && SCROLL_TO_FIT) }}
            hidden={collapsed || !!standSurface}
        >
            <div className="flex items-center">
                <div
                    {...(surface && {
                        role: 'button',
                        tabIndex: 0,
                        'aria-label': `Call window, ${docked ? 'docked' : 'floating'}`,
                        ...handleProps,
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
                        <span
                            role="img"
                            title={connection.title}
                            aria-label={connection.title}
                            className={`size-[7px] shrink-0 rounded-full ${connection.dot}`}
                        />
                        {!phone && connection.label}
                    </span>
                </div>
                <CollapseButton onClick={() => setCollapsed(true)} />
            </div>
            {!settingsOpen && !standSurface && error}
            <div className="relative">
                <div className={phone ? 'relative aspect-[4/3]' : 'relative aspect-video'}>
                    {waiting ? (
                        <VideoTile
                            stream={localStream}
                            name="You"
                            mirrored={mirrored}
                            muteAudio
                            cameraOff={cameraOff}
                            className="h-full w-full"
                        />
                    ) : (
                        <>
                            <VideoTile
                                stream={call.remoteStream}
                                speakerId={preferences.speakerId}
                                onSpeakerError={speakerFailed}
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
                                    mirrored={mirrored}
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
                    <ControlButton label="Call settings" onClick={() => setSettingsOpen(true)}>
                        <SettingsIcon size={18} />
                    </ControlButton>
                    <CallMenu
                        phone={phone}
                        onLeave={hangUp(call.leave)}
                        onEnd={role === 'teacher' ? hangUp(call.end) : undefined}
                    />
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
            {settingsOpen && (
                <CallSettingsSheet
                    name={remoteName ?? (role === 'teacher' ? 'your student' : 'your teacher')}
                    stream={localStream}
                    preferences={preferences}
                    onChange={change}
                    mirrored={mirrored}
                    onMirror={setMirrored}
                    lowData={lowData}
                    onLowData={changeQuality}
                    busy={busy || !localStream}
                    onClose={() => setSettingsOpen(false)}
                >
                    {error}
                </CallSettingsSheet>
            )}
            {standSurface
                ? createPortal(
                      <>
                          <StandCall {...pillProps} />
                          {!settingsOpen && error && (
                              <div className="absolute inset-x-4 bottom-[calc(5rem+var(--safe-bottom))] z-30">
                                  {error}
                              </div>
                          )}
                      </>,
                      standSurface,
                  )
                : null}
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
    onClick: () => void;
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
