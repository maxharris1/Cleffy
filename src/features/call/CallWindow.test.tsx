import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallWindow } from '@/features/call/CallWindow';
import type { CallState } from '@/features/call/peerConnection';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';

const published = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');

const makeCall = (state: CallState, remoteStream: MediaStream | null = null): UseLessonCallResult => ({
    state,
    remoteStream,
    relay: false,
    teacherInCall: true,
    start: vi.fn(async () => undefined),
    join: vi.fn(async () => undefined),
    leave: vi.fn(),
    end: vi.fn(),
    setLocalStream: vi.fn(async () => undefined),
});

const fakeTrack = (kind: 'audio' | 'video') =>
    Object.assign(new EventTarget(), {
        kind,
        enabled: true,
        readyState: 'live',
        muted: false,
        stop: vi.fn(),
    });

type FakeTrack = ReturnType<typeof fakeTrack>;

const fakeStream = (tracks: FakeTrack[]) =>
    Object.assign(new EventTarget(), {
        getTracks: () => tracks,
        getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
        getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    }) as unknown as MediaStream;

const setTrackMuted = (track: FakeTrack, muted: boolean) => {
    track.muted = muted;
    act(() => {
        track.dispatchEvent(new Event(muted ? 'mute' : 'unmute'));
    });
};

const stubGetUserMedia = (result: Promise<MediaStream> | MediaStream) =>
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(() => Promise.resolve(result)) } });

const setViewerWidth = (width: number) => {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: width >= Number(/min-width: (\d+)px/.exec(query)?.[1] ?? Infinity),
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    }));
};

beforeEach(() => {
    setViewerWidth(1440);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return DOMRect.fromRect({ width: this.getAttribute('aria-label') === 'Lesson call' ? 320 : 0 });
    });
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('CallWindow', () => {
    it('docks in the right margin with an inset of its width plus gap, and clears it when the call ends', () => {
        const props = { role: 'teacher', remoteName: 'Ana Lopez' } as const;
        const { rerender } = render(<CallWindow {...props} call={makeCall({ status: 'connected' })} />);

        expect(screen.getByRole('region', { name: 'Lesson call' })).toHaveClass('top-4');
        expect(published()).toBe('336px');

        rerender(<CallWindow {...props} call={makeCall({ status: 'ended' })} />);
        expect(screen.queryByRole('region', { name: 'Lesson call' })).toBeNull();
        expect(published()).toBe('');
    });

    it('floats in the bottom right without an inset below 1024 px', () => {
        setViewerWidth(900);
        render(<CallWindow role="student" remoteName="Clara" call={makeCall({ status: 'connected' })} />);

        expect(screen.getByRole('region', { name: 'Lesson call' })).toHaveClass('bottom-4');
        expect(published()).toBe('');
    });

    it('renders the engine state: ringing, reconnecting, camera-off initials and muted badge', () => {
        const { rerender } = render(
            <CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'ringing' })} />,
        );
        expect(screen.getByRole('status')).toHaveTextContent('Waiting for Ana Lopez to join');

        rerender(<CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'reconnecting' })} />);
        expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');

        const remoteMic = fakeTrack('audio');
        remoteMic.muted = true;
        const audioOnly = fakeStream([remoteMic]);
        rerender(
            <CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'connected' }, audioOnly)} />,
        );
        expect(screen.queryByRole('status')).toBeNull();
        expect(screen.getByText('AL')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();
    });

    it('follows remote microphone mute changes without a prop override', () => {
        const remoteMic = fakeTrack('audio');
        render(
            <CallWindow
                role="student"
                remoteName="Ana Lopez"
                call={makeCall({ status: 'connected' }, fakeStream([remoteMic]))}
            />,
        );
        expect(screen.queryByRole('img', { name: 'Ana Lopez is muted' })).toBeNull();

        setTrackMuted(remoteMic, true);
        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();

        setTrackMuted(remoteMic, false);
        expect(screen.queryByRole('img', { name: 'Ana Lopez is muted' })).toBeNull();
    });

    it('applies mute and camera-off choices made before the camera resolves, before attaching the tracks', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const local = fakeStream([mic, camera]);
        let grant: (stream: MediaStream) => void = () => undefined;
        stubGetUserMedia(new Promise<MediaStream>((resolve) => (grant = resolve)));
        const call = makeCall({ status: 'connected' });
        const attached: { audio: boolean; video: boolean }[] = [];
        vi.mocked(call.setLocalStream).mockImplementation(async () => {
            attached.push({ audio: mic.enabled, video: camera.enabled });
        });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);

        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        await act(async () => grant(local));

        expect(attached).toEqual([{ audio: false, video: false }]);
    });

    it('disables the attached tracks when toggled after the grant but before the preview renders', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const local = fakeStream([mic, camera]);
        let grant: (stream: MediaStream) => void = () => undefined;
        stubGetUserMedia(new Promise<MediaStream>((resolve) => (grant = resolve)));
        const call = makeCall({ status: 'ringing' });
        render(<CallWindow role="teacher" remoteName="Ana Lopez" call={call} />);

        await act(async () => {
            grant(local);
            await Promise.resolve();
            expect(call.setLocalStream).toHaveBeenCalledWith(local);
            fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
            fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        });

        expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Turn camera on' })).toBeInTheDocument();
        expect([mic.enabled, camera.enabled]).toEqual([false, false]);
    });

    it('restores the self-view when the camera is turned back on', async () => {
        const local = fakeStream([fakeTrack('audio'), fakeTrack('video')]);
        stubGetUserMedia(local);
        const call = makeCall({ status: 'ringing' });
        const { container } = render(<CallWindow role="teacher" remoteName="Ana Lopez" call={call} />);
        await vi.waitFor(() => expect(container.querySelector('video')).not.toBeNull());

        fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        expect(container.querySelector('video')).toBeNull();

        fireEvent.click(screen.getByRole('button', { name: 'Turn camera on' }));
        expect(container.querySelector('video')).not.toBeNull();
        expect(container.querySelector('video')).not.toHaveClass('opacity-0');
    });

    it('positions the connected self-view with a single position class so it overlays the remote tile', async () => {
        const local = fakeStream([fakeTrack('audio'), fakeTrack('video')]);
        stubGetUserMedia(local);
        const remote = fakeStream([fakeTrack('audio'), fakeTrack('video')]);
        const { container } = render(
            <CallWindow role="student" remoteName="Clara" call={makeCall({ status: 'connected' }, remote)} />,
        );
        await vi.waitFor(() => expect(container.querySelectorAll('video')).toHaveLength(2));

        const selfView = [...container.querySelectorAll('video')].find((video) => video.muted)!;
        const tile = selfView.parentElement!;
        expect(tile.parentElement).toHaveClass('absolute');
        for (const element of container.querySelectorAll('*')) {
            expect(element.classList.contains('absolute') && element.classList.contains('relative')).toBe(false);
        }
    });

    it('toggles the local microphone and camera and leaves by role', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const local = fakeStream([mic, camera]);
        stubGetUserMedia(local);
        const call = makeCall({ status: 'connected' });
        const { rerender } = render(<CallWindow role="student" remoteName="Clara" call={call} />);

        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledWith(local));
        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        expect(mic.enabled).toBe(false);
        expect(camera.enabled).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        expect(mic.enabled).toBe(true);

        fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        expect(call.leave).toHaveBeenCalled();
        expect(call.end).not.toHaveBeenCalled();

        rerender(<CallWindow role="teacher" remoteName="Clara" call={call} />);
        fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        expect(call.end).toHaveBeenCalled();

        cleanup();
        expect(mic.stop).toHaveBeenCalled();
        expect(camera.stop).toHaveBeenCalled();
    });
});
