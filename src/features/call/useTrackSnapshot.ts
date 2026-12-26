import { useCallback, useSyncExternalStore } from 'react';

const tracksOf = (stream: MediaStream, kind: 'audio' | 'video'): MediaStreamTrack[] =>
    (kind === 'video' ? stream.getVideoTracks?.() : stream.getAudioTracks?.()) ?? [];

export const useTrackSnapshot = (
    stream: MediaStream | null,
    kind: 'audio' | 'video',
    read: (tracks: MediaStreamTrack[]) => boolean,
): boolean => {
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
                tracked = tracksOf(stream, kind);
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
        [stream, kind],
    );

    const getSnapshot = useCallback(() => (stream ? read(tracksOf(stream, kind)) : false), [stream, kind, read]);
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};
