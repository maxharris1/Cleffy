import { useEffect, useRef, useState } from 'react';

import { DevicePicker, MicrophoneLevel } from '@/features/call/CallMediaControls';
import { useLessonCallContext } from '@/features/call/lessonCallContext';
import { FAILURE_MESSAGES } from '@/features/call/localMedia';
import { useLocalMedia } from '@/features/call/useLocalMedia';
import { VideoTile } from '@/features/call/VideoTile';
import { Button } from '@/ui/Button';
import { CheckboxRow } from '@/ui/CheckboxRow';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { Spinner } from '@/ui/Loading';
import { SkeletonBlock } from '@/ui/Skeleton';

type StartCallSheetProps = ({ rosterId: string; studentName: string | null } | { teacherName: string | null }) & {
    onClose: () => void;
};

async function canAskWithoutPrompt() {
    if (!navigator.permissions?.query) return false;
    try {
        const permissions = await Promise.all([
            navigator.permissions.query({ name: 'camera' }),
            navigator.permissions.query({ name: 'microphone' }),
        ]);
        const states = permissions.map(({ state }) => state);
        return states.includes('denied') || !states.includes('prompt');
    } catch {
        return false;
    }
}

export const StartCallSheet = (props: StartCallSheetProps) => {
    const { onClose } = props;
    const joining = 'teacherName' in props;
    const name = (joining ? props.teacherName : props.studentName)?.trim();
    const fallback = joining ? 'your teacher' : 'your student';
    const firstName = !name || name === fallback ? fallback : name.split(/\s+/)[0];
    const title = joining ? `Join ${firstName}'s call` : `Call ${firstName}`;
    const { start, end, join, leave } = useLessonCallContext();
    const media = useLocalMedia();
    const { start: startPreview } = media;
    const [loading, setLoading] = useState(true);
    const [startingStream, setStartingStream] = useState<MediaStream | null>(null);
    const [startFailed, setStartFailed] = useState(false);
    const cancelled = useRef(false);

    useEffect(() => {
        let active = true;
        void canAskWithoutPrompt().then(async (promptless) => {
            if (!active) return;
            if (promptless) await startPreview();
            setLoading(false);
        });
        return () => {
            active = false;
        };
    }, [startPreview]);

    const updatePreview = async (change: Promise<unknown>) => {
        setLoading(true);
        setStartFailed(false);
        await change;
        setLoading(false);
    };

    const cancel = () => {
        cancelled.current = true;
        const cancelPending = joining ? leave : end;
        if (startingStream) cancelPending();
        onClose();
    };

    const confirm = async () => {
        const stream = media.release();
        if (!stream) return;
        setStartingStream(stream);
        try {
            if (joining) await join(stream);
            else await start(props.rosterId, stream);
        } catch {
            setStartingStream(null);
            setStartFailed(true);
            return;
        }
        if (!cancelled.current) onClose();
    };

    const preview = media.permissionState === 'granted' ? (startingStream ?? media.stream) : null;
    const ready = !loading && !startingStream && !!preview;
    const primaryRef = useRef<HTMLButtonElement>(null);
    const initialFocusHandled = useRef(false);
    useEffect(() => {
        const primary = primaryRef.current;
        if (!ready || !primary || initialFocusHandled.current) return;
        initialFocusHandled.current = true;
        const dialog = primary.closest('[role="dialog"]');
        if (!dialog?.querySelector(':focus')) primary.focus();
    }, [ready]);

    const failure =
        media.permissionState === 'granted' || media.permissionState === 'prompt' ? null : media.permissionState;

    return (
        <Dialog label={title} onClose={cancel} initialFocus={ready ? primaryRef : undefined} sheet maxWidth={520}>
            <div className="flex flex-col gap-4">
                {!joining && (
                    <p className="-mt-2 text-sm text-ink-muted [overflow-wrap:anywhere]">
                        Only {firstName} sees Join call.
                    </p>
                )}
                <div
                    className={`relative w-full rounded-xl bg-paper-deep ${loading || preview ? 'aspect-[472/222] min-h-40 overflow-hidden' : ''}`}
                >
                    {loading ? (
                        <div role="status" className="h-full">
                            <SkeletonBlock className="h-full" />
                            <span className="sr-only">Loading devices…</span>
                        </div>
                    ) : preview ? (
                        <>
                            <VideoTile stream={preview} name="You" mirrored muteAudio className="h-full" />
                            <span className="absolute bottom-2.5 left-2.5 rounded-full bg-black/50 px-2 py-0.5 text-xs text-white">
                                You · mirrored
                            </span>
                        </>
                    ) : (
                        <div className="flex min-h-40 flex-col items-center justify-center gap-3 p-4 text-center text-sm sm:min-h-[218px]">
                            {failure ? (
                                <div role="alert" className="flex flex-col gap-1">
                                    <p>{FAILURE_MESSAGES[failure]}</p>
                                    {media.deniedHelp && <p className="text-ink-muted">{media.deniedHelp}</p>}
                                </div>
                            ) : (
                                <p>Allow your camera and microphone to {joining ? 'join' : 'start'} the call.</p>
                            )}
                            <Button
                                variant="secondary"
                                size="sm"
                                className="whitespace-normal"
                                onClick={() => void updatePreview(startPreview())}
                            >
                                {failure ? 'Try again' : 'Allow camera and microphone'}
                            </Button>
                        </div>
                    )}
                </div>
                <div className="grid grid-cols-2 gap-3">
                    <DevicePicker
                        label="Camera"
                        devices={media.devices.cameras}
                        value={media.cameraId}
                        disabled={!ready}
                        onChange={(id) => void updatePreview(media.switchCamera(id))}
                    />
                    <DevicePicker
                        label="Microphone"
                        devices={media.devices.microphones}
                        value={media.microphoneId}
                        disabled={!ready}
                        onChange={(id) => void updatePreview(media.switchMicrophone(id))}
                    />
                </div>
                <MicrophoneLevel level={media.level} />
                <DevicePicker
                    label="Speakers"
                    devices={media.devices.speakers}
                    value={media.speakerId}
                    disabled={!ready}
                    onChange={media.selectSpeaker}
                />
                <CheckboxRow
                    checked={media.headphones}
                    disabled={!ready}
                    onChange={(checked) => void updatePreview(media.setHeadphones(checked))}
                    className="border border-field-line bg-white text-ink has-enabled:cursor-pointer"
                >
                    I'm wearing headphones
                </CheckboxRow>
                {startFailed && <ErrorText>Couldn’t {joining ? 'join' : 'start'} the call. Try again.</ErrorText>}
                <div className="flex flex-wrap justify-end gap-2">
                    <Button variant="secondary" onClick={cancel}>
                        Cancel
                    </Button>
                    <Button
                        disabled={!ready}
                        ref={primaryRef}
                        aria-busy={!!startingStream}
                        onClick={() => void confirm()}
                        className="max-w-full"
                    >
                        {startingStream ? (
                            <>
                                <Spinner />
                                {joining ? 'Joining…' : 'Starting…'}
                            </>
                        ) : (
                            <span className="truncate">{joining ? 'Join call' : title}</span>
                        )}
                    </Button>
                </div>
            </div>
        </Dialog>
    );
};
