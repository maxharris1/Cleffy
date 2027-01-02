import { useEffect, useRef } from 'react';

import { initialsOf } from '@/features/account/initials';
import { useTrackSnapshot } from '@/features/call/useTrackSnapshot';

export interface VideoTileProps {
    stream: MediaStream | null;
    name: string | null;
    mirrored?: boolean;
    cameraOff?: boolean;
    muted?: boolean;
    micUnavailable?: boolean;
    muteAudio?: boolean;
    speakerId?: string | null;
    onSpeakerError?: (current: string | null) => void;
    label?: string | null;
    size?: 'main' | 'pip';
    className?: string;
}

const anyLiveVideo = (tracks: MediaStreamTrack[]) =>
    tracks.some((track) => track.readyState === 'live' && track.enabled && !track.muted);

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
    micUnavailable = false,
    muteAudio = false,
    speakerId,
    onSpeakerError,
    label = null,
    size = 'main',
    className = '',
}: VideoTileProps) => {
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const hasLiveVideo = useTrackSnapshot(stream, 'video', anyLiveVideo);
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

    useEffect(() => {
        const element = videoRef.current;
        if (!element?.setSinkId || speakerId === undefined || (element.sinkId || null) === speakerId) return;
        let active = true;
        void element.setSinkId(speakerId ?? '').catch(() => {
            if (active) onSpeakerError?.(element.sinkId || null);
        });
        return () => {
            active = false;
        };
    }, [speakerId, onSpeakerError, mountVideo]);

    const trimmedLabel = label?.trim() ?? '';
    const trimmedName = name?.trim() ?? '';
    const who = trimmedLabel || trimmedName;
    const micBadge = muted
        ? { label: who ? `${who} is muted` : 'Muted', tone: 'text-red-300' }
        : micUnavailable
          ? { label: who ? `${who}'s mic isn't coming through` : "Mic isn't coming through", tone: 'text-amber-300' }
          : null;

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

            {trimmedLabel || micBadge ? (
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
                    {micBadge ? (
                        <span
                            role="img"
                            aria-label={micBadge.label}
                            title={micBadge.label}
                            className={[
                                'inline-flex items-center justify-center rounded-full bg-black/60',
                                micBadge.tone,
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
