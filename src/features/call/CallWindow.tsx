import { useEffect, useState, type ReactNode } from 'react';

import type { CallRole, CallState } from '@/features/call/peerConnection';
import { loadMediaPreferences } from '@/features/call/localMedia';
import { useRightDock } from '@/features/call/rightDock';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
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

const useLocalMedia = (setLocalStream: UseLessonCallResult['setLocalStream']) => {
    const [stream, setStream] = useState<MediaStream | null>(null);
    useEffect(() => {
        const media = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
        if (!media?.getUserMedia) {
            return;
        }
        let cancelled = false;
        let acquired: MediaStream | null = null;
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
                acquired = granted;
                setStream(granted);
                void setLocalStream(granted);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
            acquired?.getTracks().forEach((track) => track.stop());
        };
    }, [setLocalStream]);
    return stream;
};

const useTrackToggle = (stream: MediaStream | null, kind: 'audio' | 'video') => {
    const [off, setOff] = useState(false);
    useEffect(() => {
        stream?.getTracks().forEach((track) => {
            if (track.kind === kind) {
                track.enabled = !off;
            }
        });
    }, [stream, kind, off]);
    return [off, () => setOff((was) => !was)] as const;
};

const OpenCallWindow = ({
    call,
    role,
    remoteName,
    remoteMuted = false,
    remoteCameraOff = false,
    status,
}: CallWindowProps & { status: OpenStatus }) => {
    const docked = useMediaQuery('(min-width: 1024px)');
    const dockRef = useRightDock();
    const localStream = useLocalMedia(call.setLocalStream);
    const [muted, toggleMute] = useTrackToggle(localStream, 'audio');
    const [cameraOff, toggleCamera] = useTrackToggle(localStream, 'video');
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
            ref={docked ? dockRef : undefined}
            aria-label="Lesson call"
            className={[
                'absolute right-4 z-30 w-80 overflow-hidden rounded-xl bg-stone-900 shadow-xl ring-1 ring-stone-900/10',
                docked ? 'top-4' : 'bottom-4',
            ].join(' ')}
        >
            <div className="flex h-8 items-center gap-1.5 px-2.5 text-xs text-stone-300">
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
                            muted={remoteMuted}
                            cameraOff={remoteCameraOff}
                            className="h-full w-full"
                        />
                        <VideoTile
                            stream={localStream}
                            name="You"
                            mirrored
                            muteAudio
                            cameraOff={cameraOff}
                            size="pip"
                            className="absolute top-2 right-2 h-12 w-16 rounded-md ring-2 ring-white/85"
                        />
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
                    <ControlButton label={muted ? 'Unmute' : 'Mute'} active={muted} onClick={toggleMute}>
                        {muted ? <MicOffIcon size={18} /> : <MicIcon size={18} />}
                    </ControlButton>
                    <ControlButton
                        label={cameraOff ? 'Turn camera on' : 'Turn camera off'}
                        active={cameraOff}
                        onClick={toggleCamera}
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
