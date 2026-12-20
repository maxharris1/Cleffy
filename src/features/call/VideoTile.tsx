import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

import { initialsOf } from '@/features/account/initials';

export interface VideoTileProps {
    stream: MediaStream | null;
    name: string | null;
    mirrored?: boolean;
    cameraOff?: boolean;
    muted?: boolean;
    muteAudio?: boolean;
    label?: string | null;
    size?: 'main' | 'pip';
    className?: string;
}

const hasLiveVideoTrack = (stream: MediaStream | null): boolean => {
    if (!stream || typeof stream.getVideoTracks !== 'function') {
        return false;
    }
    return stream.getVideoTracks().some((track) => track.readyState === 'live' && track.enabled && !track.muted);
};

const useLiveVideoTrack = (stream: MediaStream | null): boolean => {
    const subscribe = useCallback(
        (onChange: () => void) => {
            if (!stream) {
                return () => {};
            }
            let tracked: MediaStreamTrack[] = [];

            const detachTracks = () => {
                for (const track of tracked) {
                    track.removeEventListener?.('mute', onChange);
                    track.removeEventListener?.('unmute', onChange);
                    track.removeEventListener?.('ended', onChange);
                }
                tracked = [];
            };

            const attachTracks = () => {
                detachTracks();
                tracked = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : [];
                for (const track of tracked) {
                    track.addEventListener?.('mute', onChange);
                    track.addEventListener?.('unmute', onChange);
                    track.addEventListener?.('ended', onChange);
                }
            };

            const handleTrackListChange = () => {
                attachTracks();
                onChange();
            };

            attachTracks();
            stream.addEventListener?.('addtrack', handleTrackListChange);
            stream.addEventListener?.('removetrack', handleTrackListChange);

            return () => {
                stream.removeEventListener?.('addtrack', handleTrackListChange);
                stream.removeEventListener?.('removetrack', handleTrackListChange);
                detachTracks();
            };
        },
        [stream],
    );

    const getSnapshot = useCallback(() => hasLiveVideoTrack(stream), [stream]);
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};

const MicOffIcon = ({ size }: { size: number }) => (
    <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
    >
        <rect x="9" y="3" width="6" height="11" rx="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16" />
    </svg>
);

export const VideoTile = ({
    stream,
    name,
    mirrored = false,
    cameraOff = false,
    muted = false,
    muteAudio = false,
    label = null,
    size = 'main',
    className = '',
}: VideoTileProps) => {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const hasLiveVideo = useLiveVideoTrack(stream);
    const showVideo = !cameraOff && hasLiveVideo;
    const mountVideo = stream !== null && (!muteAudio || showVideo);

    useEffect(() => {
        const element = videoRef.current;
        if (element) {
            element.muted = muteAudio;
        }
    }, [muteAudio, mountVideo]);

    useEffect(() => {
        const element = videoRef.current;
        if (!element) {
            return;
        }
        element.srcObject = stream;
        return () => {
            element.srcObject = null;
        };
    }, [stream, mountVideo]);

    const trimmedLabel = label?.trim() ?? '';
    const trimmedName = name?.trim() ?? '';
    const micOffLabel = trimmedLabel ? `${trimmedLabel} is muted` : trimmedName ? `${trimmedName} is muted` : 'Muted';

    return (
        <div className={['relative overflow-hidden bg-stone-800', className].filter(Boolean).join(' ')}>
            {mountVideo ? (
                <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted={muteAudio}
                    aria-hidden={!showVideo || undefined}
                    className={[
                        'h-full w-full object-cover',
                        mirrored ? '-scale-x-100' : '',
                        showVideo ? '' : 'pointer-events-none opacity-0',
                    ]
                        .filter(Boolean)
                        .join(' ')}
                />
            ) : null}

            {!showVideo ? (
                <div className="absolute inset-0 flex items-center justify-center bg-stone-800 text-stone-200 select-none">
                    <span
                        className={
                            size === 'pip'
                                ? 'text-xs font-semibold tracking-wide text-stone-200'
                                : 'flex h-14 w-14 items-center justify-center rounded-full bg-stone-700 text-lg font-semibold tracking-wide text-stone-100'
                        }
                    >
                        {initialsOf(name ?? '')}
                    </span>
                </div>
            ) : null}

            {trimmedLabel || muted ? (
                <div
                    className={[
                        'pointer-events-none absolute flex items-center gap-1.5',
                        size === 'pip' ? 'left-1 top-1' : 'left-2.5 top-2.5',
                    ].join(' ')}
                >
                    {trimmedLabel ? (
                        <span className="max-w-36 truncate rounded-full bg-black/50 px-2 py-0.5 text-xs font-medium text-white">
                            {trimmedLabel}
                        </span>
                    ) : null}
                    {muted ? (
                        <span
                            role="img"
                            aria-label={micOffLabel}
                            title={micOffLabel}
                            className={[
                                'inline-flex items-center justify-center rounded-full bg-black/60 text-red-300',
                                size === 'pip' ? 'h-5 w-5' : 'h-6 w-6',
                            ].join(' ')}
                        >
                            <MicOffIcon size={size === 'pip' ? 12 : 14} />
                        </span>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
};
