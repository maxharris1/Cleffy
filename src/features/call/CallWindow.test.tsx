import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

const fakeTrack = (kind: 'audio' | 'video') => ({
    kind,
    enabled: true,
    readyState: 'live',
    muted: false,
    stop: vi.fn(),
});

const fakeStream = (tracks: ReturnType<typeof fakeTrack>[]) =>
    ({
        getTracks: () => tracks,
        getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
        getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    }) as unknown as MediaStream;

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

        const audioOnly = fakeStream([fakeTrack('audio')]);
        rerender(
            <CallWindow
                role="teacher"
                remoteName="Ana Lopez"
                remoteMuted
                call={makeCall({ status: 'connected' }, audioOnly)}
            />,
        );
        expect(screen.queryByRole('status')).toBeNull();
        expect(screen.getByText('AL')).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();
    });

    it('toggles the local microphone and camera and leaves by role', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const local = fakeStream([mic, camera]);
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn(async () => local) } });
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
