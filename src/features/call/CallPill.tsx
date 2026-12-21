import { useEffect, useState } from 'react';

import { VideoTile } from '@/features/call/VideoTile';
import { FullScreenIcon, MicIcon, MicOffIcon } from '@/ui/icons';

interface CallPillProps {
    stream: MediaStream | null;
    remoteName: string | null;
    cameraOff: boolean;
    connection: { dot: string; label: string; title: string };
    connectedAt: number | null;
    muted: boolean;
    micPaused?: boolean;
    onMute: () => void;
    onExpand: () => void;
    stand?: boolean;
    offScore?: boolean;
}

const CallTime = ({ start }: { start: number }) => {
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    const seconds = Math.max(0, Math.floor((now - start) / 1000));
    return (
        <>
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </>
    );
};

export const CallPill = ({
    stream,
    remoteName,
    cameraOff,
    connection,
    connectedAt,
    muted,
    micPaused = false,
    onMute,
    onExpand,
    stand,
    offScore,
}: CallPillProps) => (
    <div
        role="group"
        aria-label="Lesson call"
        data-ui-overlay
        className={[
            'z-30 w-max rounded-full bg-stone-900 text-[13px] text-white shadow-xl',
            stand
                ? 'absolute top-[calc(1rem+var(--safe-top))] left-1/2 max-w-[30%] -translate-x-1/2 max-sm:rounded-2xl'
                : offScore
                  ? 'fixed right-6 bottom-6 max-w-[calc(100%-3rem)]'
                  : 'absolute top-4 right-4 max-w-[calc(100%-2rem)]',
        ].join(' ')}
    >
        <button
            type="button"
            aria-label="Expand call window"
            onClick={onExpand}
            className={[
                'flex w-full items-center gap-2 rounded-[inherit] p-1.5 hover:bg-white/10',
                stand ? 'max-sm:flex-col' : '',
            ].join(' ')}
        >
            <div className={`flex min-w-0 items-center gap-2 ${stand ? 'max-sm:flex-wrap max-sm:justify-center' : ''}`}>
                <VideoTile
                    stream={stream}
                    name={remoteName}
                    cameraOff={cameraOff}
                    size="pip"
                    muteAudio
                    className="size-7 shrink-0 rounded-full ring-2 ring-green-400"
                />
                <span className="truncate font-semibold">{remoteName?.trim().split(/\s+/)[0]}</span>
                <span
                    role="img"
                    title={connection.title}
                    aria-label={connection.title}
                    className={`size-[7px] shrink-0 rounded-full ${connection.dot}`}
                />
                <span className="max-w-full truncate text-stone-300 tabular-nums">
                    {connectedAt === null ? connection.label : <CallTime start={connectedAt} />}
                </span>
            </div>
            <span className="ml-9 flex size-7 shrink-0 items-center justify-center rounded-full bg-white/15">
                <FullScreenIcon size={15} />
            </span>
        </button>
        <button
            type="button"
            aria-label={micPaused ? 'Mic paused, tap to restart' : muted ? 'Unmute' : 'Mute'}
            onClick={onMute}
            className={[
                'absolute right-[42px] bottom-1.5 flex size-7 items-center justify-center rounded-full hover:bg-white/25',
                stand ? 'max-sm:right-[calc(50%+4px)]' : '',
            ].join(' ')}
        >
            {micPaused ? (
                <MicOffIcon size={16} className="text-amber-300" />
            ) : muted ? (
                <MicOffIcon size={16} className="text-red-300" />
            ) : (
                <MicIcon size={16} />
            )}
        </button>
    </div>
);
