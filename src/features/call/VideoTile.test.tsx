import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { VideoTile } from './VideoTile';

interface FakeTrackOptions {
    kind?: 'video' | 'audio';
    readyState?: MediaStreamTrackState;
    enabled?: boolean;
    muted?: boolean;
}

class FakeMediaStreamTrack extends EventTarget {
    kind: 'video' | 'audio';
    readyState: MediaStreamTrackState;
    enabled: boolean;
    muted: boolean;

    constructor({ kind = 'video', readyState = 'live', enabled = true, muted = false }: FakeTrackOptions = {}) {
        super();
        this.kind = kind;
        this.readyState = readyState;
        this.enabled = enabled;
        this.muted = muted;
    }

    setMuted(muted: boolean) {
        this.muted = muted;
        this.dispatchEvent(new Event(muted ? 'mute' : 'unmute'));
    }

    end() {
        this.readyState = 'ended';
        this.dispatchEvent(new Event('ended'));
    }
}

class FakeMediaStream extends EventTarget {
    private tracks: FakeMediaStreamTrack[];

    constructor(tracks: FakeMediaStreamTrack[] = []) {
        super();
        this.tracks = [...tracks];
    }

    getTracks(): MediaStreamTrack[] {
        return this.tracks as unknown as MediaStreamTrack[];
    }

    getVideoTracks(): MediaStreamTrack[] {
        return this.tracks.filter((track) => track.kind === 'video') as unknown as MediaStreamTrack[];
    }

    getAudioTracks(): MediaStreamTrack[] {
        return this.tracks.filter((track) => track.kind === 'audio') as unknown as MediaStreamTrack[];
    }

    addTrack(track: FakeMediaStreamTrack) {
        this.tracks.push(track);
        this.dispatchEvent(new Event('addtrack'));
    }

    removeTrack(track: FakeMediaStreamTrack) {
        this.tracks = this.tracks.filter((existing) => existing !== track);
        this.dispatchEvent(new Event('removetrack'));
    }
}

const asStream = (stream: FakeMediaStream): MediaStream => stream as unknown as MediaStream;

afterEach(cleanup);

describe('VideoTile', () => {
    it('attaches a live MediaStream with object-cover and optional mirroring', () => {
        const stream = new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video' })]);
        const { container, rerender } = render(
            <VideoTile stream={asStream(stream)} name="Ana Lopez" label="Ana" className="aspect-video" />,
        );

        const video = container.querySelector('video') as HTMLVideoElement;
        expect(video).not.toBeNull();
        expect(video.srcObject).toBe(stream);
        expect(video.autoplay).toBe(true);
        expect(video.playsInline).toBe(true);
        expect(video.muted).toBe(false);
        expect(video.className).toContain('object-cover');
        expect(video.className).not.toContain('-scale-x-100');
        expect(screen.queryByText('AL')).not.toBeInTheDocument();
        expect(screen.getByText('Ana')).toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name="Ana Lopez" mirrored muteAudio />);
        expect(video.className).toContain('-scale-x-100');
        expect(video.muted).toBe(true);
    });

    it('renders initials on a neutral tile when cameraOff is true while preserving remote audio', () => {
        const stream = new FakeMediaStream([
            new FakeMediaStreamTrack({ kind: 'video' }),
            new FakeMediaStreamTrack({ kind: 'audio' }),
        ]);
        const { container, rerender } = render(<VideoTile stream={asStream(stream)} name="Ana Lopez" cameraOff />);

        const initials = screen.getByText('AL');
        expect(initials).toBeInTheDocument();
        expect(initials.parentElement?.className).toContain('bg-stone-800');

        const remoteVideo = container.querySelector('video') as HTMLVideoElement;
        expect(remoteVideo).not.toBeNull();
        expect(remoteVideo.srcObject).toBe(stream);
        expect(remoteVideo).toHaveAttribute('aria-hidden', 'true');

        rerender(<VideoTile stream={asStream(stream)} name="Ana Lopez" cameraOff muteAudio size="pip" />);
        expect(container.querySelector('video')).toBeNull();
        expect(screen.getByText('AL')).toBeInTheDocument();
    });

    it.each([
        { label: 'null stream', makeStream: () => null },
        {
            label: 'audio-only stream',
            makeStream: () => asStream(new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'audio' })])),
        },
        {
            label: 'disabled video track',
            makeStream: () =>
                asStream(new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video', enabled: false })])),
        },
        {
            label: 'muted video track',
            makeStream: () => asStream(new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video', muted: true })])),
        },
        {
            label: 'ended video track',
            makeStream: () =>
                asStream(new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video', readyState: 'ended' })])),
        },
    ])('renders initials fallback when there is no live video track ($label)', ({ makeStream }) => {
        render(<VideoTile stream={makeStream()} name="Clara Schumann" />);

        const initials = screen.getByText('CS');
        expect(initials).toBeInTheDocument();
        expect(initials.parentElement?.className).toContain('bg-stone-800');
    });

    it('falls back to ? when name is missing or blank', () => {
        const { rerender } = render(<VideoTile stream={null} name={null} />);
        expect(screen.getByText('?')).toBeInTheDocument();

        rerender(<VideoTile stream={null} name="   " />);
        expect(screen.getByText('?')).toBeInTheDocument();
    });

    it('reacts to track mute/unmute, track ended, and stream addtrack/removetrack events', () => {
        const track = new FakeMediaStreamTrack({ kind: 'video' });
        const stream = new FakeMediaStream([track]);
        const { container } = render(<VideoTile stream={asStream(stream)} name="Ana Lopez" />);

        expect(screen.queryByText('AL')).not.toBeInTheDocument();

        act(() => track.setMuted(true));
        expect(screen.getByText('AL')).toBeInTheDocument();

        act(() => track.setMuted(false));
        expect(screen.queryByText('AL')).not.toBeInTheDocument();

        act(() => track.end());
        expect(screen.getByText('AL')).toBeInTheDocument();

        const replacement = new FakeMediaStreamTrack({ kind: 'video' });
        act(() => {
            stream.removeTrack(track);
            stream.addTrack(replacement);
        });
        expect(screen.queryByText('AL')).not.toBeInTheDocument();
        expect((container.querySelector('video') as HTMLVideoElement).srcObject).toBe(stream);

        act(() => stream.removeTrack(replacement));
        expect(screen.getByText('AL')).toBeInTheDocument();
    });

    it('switches srcObject when stream changes and detaches old track listeners', () => {
        const firstTrack = new FakeMediaStreamTrack({ kind: 'video' });
        const firstStream = new FakeMediaStream([firstTrack]);
        const secondTrack = new FakeMediaStreamTrack({ kind: 'video' });
        const secondStream = new FakeMediaStream([secondTrack]);
        const { container, rerender } = render(<VideoTile stream={asStream(firstStream)} name="Ana Lopez" />);

        const video = container.querySelector('video') as HTMLVideoElement;
        expect(video.srcObject).toBe(firstStream);

        rerender(<VideoTile stream={asStream(secondStream)} name="Ana Lopez" />);
        expect(video.srcObject).toBe(secondStream);

        act(() => firstTrack.end());
        expect(screen.queryByText('AL')).not.toBeInTheDocument();

        act(() => secondTrack.end());
        expect(screen.getByText('AL')).toBeInTheDocument();
    });

    it('clears srcObject on unmount', () => {
        const stream = new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video' })]);
        const { container, unmount } = render(<VideoTile stream={asStream(stream)} name="Ana Lopez" />);
        const video = container.querySelector('video') as HTMLVideoElement;

        expect(video.srcObject).toBe(stream);
        unmount();
        expect(video.srcObject).toBeNull();
    });

    it('renders a mic-off badge when muted and hides it when unmuted', () => {
        const stream = new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video' })]);
        const { rerender } = render(<VideoTile stream={asStream(stream)} name="Ana Lopez" label="Ana" muted />);

        expect(screen.getByRole('img', { name: 'Ana is muted' })).toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name="Ana Lopez" muted />);
        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name={null} muted />);
        expect(screen.getByRole('img', { name: 'Muted' })).toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name="Ana Lopez" label="Ana" muted={false} />);
        expect(screen.queryByRole('img', { name: /muted/i })).not.toBeInTheDocument();
    });

    it('renders a mic-not-coming-through badge instead of the muted badge', () => {
        const stream = new FakeMediaStream([new FakeMediaStreamTrack({ kind: 'video' })]);
        const { rerender } = render(
            <VideoTile stream={asStream(stream)} name="Ana Lopez" label="Ana" micUnavailable />,
        );

        expect(screen.getByRole('img', { name: "Ana's mic isn't coming through" })).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: /muted/i })).not.toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name={null} micUnavailable />);
        expect(screen.getByRole('img', { name: "Mic isn't coming through" })).toBeInTheDocument();

        rerender(<VideoTile stream={asStream(stream)} name="Ana Lopez" muted micUnavailable />);
        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: /coming through/ })).not.toBeInTheDocument();
    });
});
