import { act, cleanup, fireEvent, render as renderWithoutSurface, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCallSurface } from '@/features/call/callSurface';
import { CallWindow } from '@/features/call/CallWindow';
import {
    CallPeerEngine,
    type CallPresenceUpdate,
    type CallRole,
    type CallState,
    type PeerConnectionLike,
} from '@/features/call/peerConnection';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { useBottomDock } from '@/features/viewer/bottomDock';

const musicAudio = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };

const DROPPED = 'The call dropped. Check your connection and try again.';
const UNAVAILABLE = 'This call is no longer available.';

const published = () => document.documentElement.style.getPropertyValue('--viewer-right-dock');

const Surface = ({ children }: { children: ReactNode }) => (
    <div ref={registerCallSurface} className="relative">
        {children}
    </div>
);

const render = (ui: ReactElement) => renderWithoutSurface(ui, { wrapper: Surface });

const makeCall = (state: CallState, remoteStream: MediaStream | null = null): UseLessonCallResult => ({
    state,
    remoteStream,
    relay: false,
    teacherInCall: true,
    remoteMuted: null,
    remoteCameraOff: null,
    start: vi.fn(async () => undefined),
    join: vi.fn(async () => undefined),
    leave: vi.fn(),
    end: vi.fn(),
    setLocalStream: vi.fn(async () => undefined),
    setMediaState: vi.fn(),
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

const endTrack = (track: FakeTrack) => {
    track.readyState = 'ended';
    act(() => {
        track.dispatchEvent(new Event('ended'));
    });
};

class FakeMediaStream extends EventTarget {
    private readonly tracks: FakeTrack[];
    constructor(tracks: FakeTrack[] = []) {
        super();
        this.tracks = [...tracks];
    }
    getTracks = () => [...this.tracks];
    getAudioTracks = () => this.tracks.filter((track) => track.kind === 'audio');
    getVideoTracks = () => this.tracks.filter((track) => track.kind === 'video');
}

const stubGetUserMedia = (result: Promise<MediaStream> | MediaStream) => {
    const getUserMedia = vi.fn(() => Promise.resolve(result));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    return getUserMedia;
};

const setVisibilityState = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
    });
};

const createDeferred = <T = void,>() => {
    let resolve: (value: T) => void = () => undefined;
    let reject: (reason?: unknown) => void = () => undefined;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

const createEngineCall = async (deferSecond?: 'audio' | 'video') => {
    const presence: CallPresenceUpdate[] = [];
    const senders: Record<'audio' | 'video', { track: MediaStreamTrack | null; calls: number }> = {
        audio: { track: null, calls: 0 },
        video: { track: null, calls: 0 },
    };
    let deferredSwap: ReturnType<typeof createDeferred> | null = null;

    const pc: PeerConnectionLike = {
        signalingState: 'stable',
        localDescription: null,
        remoteDescription: null,
        iceConnectionState: 'connected',
        onnegotiationneeded: null,
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ontrack: null,
        addTransceiver: (kind) => {
            const trackKind = kind === 'audio' ? 'audio' : 'video';
            return {
                sender: {
                    replaceTrack: vi.fn(async (track: MediaStreamTrack | null) => {
                        senders[trackKind].calls += 1;
                        senders[trackKind].track = track;
                        if (deferSecond === trackKind && senders[trackKind].calls === 2) {
                            deferredSwap = createDeferred();
                            await deferredSwap.promise;
                        }
                    }),
                },
            };
        },
        setLocalDescription: vi.fn(async () => undefined),
        setRemoteDescription: vi.fn(async () => undefined),
        addIceCandidate: vi.fn(async () => undefined),
        restartIce: vi.fn(),
        setConfiguration: vi.fn(),
        getStats: vi.fn(async () => new Map()),
        close: vi.fn(),
    };

    const engine = new CallPeerEngine({
        role: 'student',
        selfId: 'student-1',
        rosterId: 'roster-1',
        studentId: 'student-1',
        channel: {
            send: vi.fn(async () => true),
            setPresence: (update) => {
                presence.push(update);
            },
        },
        createPeerConnection: () => pc,
        fetchIce: async () => ({
            ok: true,
            iceServers: [{ urls: 'stun:stun.example:3478' }],
            ttlSeconds: 3600,
            relay: false,
        }),
    });
    await engine.join();

    const call: UseLessonCallResult = {
        ...makeCall({ status: 'connected' }),
        setLocalStream: vi.fn((stream) => engine.setLocalStream(stream)),
        setMediaState: vi.fn((media) => engine.setMediaState(media)),
        leave: vi.fn(() => engine.leave()),
    };

    return {
        call,
        presence,
        senders,
        resolveSwap: async () => {
            await act(async () => {
                deferredSwap?.resolve(undefined);
                await Promise.resolve();
            });
        },
    };
};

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
    delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    window.localStorage.clear();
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

    it('sits fixed in the bottom-right corner off a score', () => {
        window.localStorage.setItem(
            'cleffy:call-window',
            JSON.stringify({ mode: 'floating', width: 304, x: 100, y: 200 }),
        );
        renderWithoutSurface(
            <CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'connected' })} />,
        );

        const region = screen.getByRole('region', { name: 'Lesson call' });
        expect(region.parentElement).toBe(document.body);
        expect(region).toHaveClass('fixed', 'right-6', 'bottom-6');
        expect(region).not.toHaveClass('absolute', 'top-4');
        expect(region.style.left).toBe('');
        expect(region.style.top).toBe('');
        expect(published()).toBe('');
    });

    it('keeps the collapsed pill fixed in the bottom-right corner off a score, and top-right on one', () => {
        const callWindow = (
            <CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'connected' })} />
        );
        const collapsedPill = () => {
            fireEvent.click(screen.getByLabelText('Collapse call window'));
            return screen.getByLabelText('Lesson call', { selector: '[role="group"]' });
        };
        const { unmount } = renderWithoutSurface(callWindow);
        const offScore = collapsedPill();
        expect(offScore.parentElement).toBe(document.body);
        expect(offScore).toHaveClass('fixed', 'right-6', 'bottom-6');
        expect(offScore).not.toHaveClass('absolute');
        expect(offScore).not.toHaveClass('top-4');
        unmount();

        render(callWindow);
        const onScore = collapsedPill();
        expect(onScore).toHaveClass('absolute', 'top-4', 'right-4');
        expect(onScore).not.toHaveClass('fixed');
    });

    it.each([
        { name: 'a floating', placement: { mode: 'floating', width: 304, x: 100, y: 200 } },
        { name: 'a docked', placement: { mode: 'docked', width: 304 } },
    ])('cannot be moved or resized off a score, so $name score placement survives', ({ placement }) => {
        vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
            DOMRect.fromRect({ width: 1200, height: 800 }),
        );
        stubGetUserMedia(new Promise(() => undefined));
        const saved = JSON.stringify(placement);
        window.localStorage.setItem('cleffy:call-window', saved);
        const Page = ({ onScore }: { onScore: boolean }) => (
            <>
                {onScore ? <div ref={registerCallSurface} /> : null}
                <CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'connected' })} />
            </>
        );
        const { rerender } = renderWithoutSurface(<Page onScore={false} />);
        const region = screen.getByLabelText('Lesson call');
        const header = within(region).getByText('Lesson call').parentElement!;

        [header, ...region.querySelectorAll('[aria-hidden="true"]')].forEach((target) => {
            fireEvent.pointerDown(target, { button: 0, clientX: 600, clientY: 400 });
            fireEvent.pointerMove(target, { clientX: 500, clientY: 500 });
            fireEvent.pointerUp(target, { clientX: 500, clientY: 500 });
        });
        fireEvent.keyDown(header, { key: 'ArrowLeft' });
        fireEvent.keyDown(header, { key: 'ArrowLeft', shiftKey: true });

        expect(window.localStorage.getItem('cleffy:call-window')).toBe(saved);
        expect(region).toHaveStyle({ width: '304px' });
        expect(header).not.toHaveAttribute('role');
        expect(header).not.toHaveAttribute('tabindex');
        expect(header).not.toHaveClass('cursor-grab');
        expect(region.querySelector('.cursor-nwse-resize')).toBeNull();

        rerender(<Page onScore />);
        fireEvent.keyDown(screen.getByLabelText(`Call window, ${placement.mode}`), {
            key: 'ArrowLeft',
            shiftKey: true,
        });
        expect(JSON.parse(window.localStorage.getItem('cleffy:call-window')!)).toEqual({ ...placement, width: 288 });
    });

    it('keeps the phone tile in its score corner when arrowed off a score', () => {
        setViewerWidth(390);
        const Page = ({ onScore }: { onScore: boolean }) => (
            <>
                {onScore ? <div ref={registerCallSurface} /> : null}
                <CallWindow role="student" remoteName="Clara" call={makeCall({ status: 'connected' })} />
            </>
        );
        const { rerender } = renderWithoutSurface(<Page onScore={false} />);
        const header = screen.getByText('In call · 2').parentElement!;
        fireEvent.keyDown(header, { key: 'ArrowUp' });
        rerender(<Page onScore />);
        const region = screen.getByLabelText('Lesson call');
        expect(region).toHaveStyle({ right: '16px', bottom: '16px' });

        fireEvent.keyDown(screen.getByLabelText(/^Call window/), { key: 'ArrowUp' });
        expect(region).toHaveStyle({ right: '16px', top: '16px' });
    });

    it('keeps local media when the surface changes', async () => {
        const tracks = [fakeTrack('audio'), fakeTrack('video')];
        const getUserMedia = stubGetUserMedia(fakeStream(tracks));
        const call = makeCall({ status: 'connected' });
        const Page = ({ onScore }: { onScore: boolean }) => (
            <>
                {onScore ? <div ref={registerCallSurface} data-testid="score" /> : null}
                <CallWindow role="teacher" remoteName="Ana Lopez" call={call} />
            </>
        );
        const { rerender } = renderWithoutSurface(<Page onScore />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalled());
        expect(screen.getByTestId('score')).toContainElement(screen.getByRole('region', { name: 'Lesson call' }));
        expect(published()).toBe('336px');

        rerender(<Page onScore={false} />);
        expect(screen.getByRole('region', { name: 'Lesson call' })).toHaveClass('fixed');
        expect(published()).toBe('');

        rerender(<Page onScore />);
        expect(screen.getByTestId('score')).toContainElement(screen.getByRole('region', { name: 'Lesson call' }));
        expect(published()).toBe('336px');
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        tracks.forEach((track) => expect(track.stop).not.toHaveBeenCalled());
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

    it('renders the follow strip with Go there and omits it without follow', () => {
        const onGo = vi.fn();
        const call = makeCall({ status: 'connected' });
        const { rerender } = render(
            <CallWindow
                role="student"
                remoteName="Ms. Clara"
                call={call}
                follow={{ teacherName: 'Ms. Clara', title: 'Clair de lune', onGo }}
            />,
        );
        expect(screen.getByText(/Ms\. Clara is on/)).toHaveTextContent('Ms. Clara is on Clair de lune');
        fireEvent.click(screen.getByRole('button', { name: 'Go there' }));
        expect(onGo).toHaveBeenCalledTimes(1);

        rerender(<CallWindow role="student" remoteName="Ms. Clara" call={call} />);
        expect(screen.queryByText(/is on/)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Go there' })).not.toBeInTheDocument();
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

    it('sends presence muted on Mute and unmuted on Unmute once the microphone is granted', async () => {
        stubGetUserMedia(fakeStream([fakeTrack('audio'), fakeTrack('video')]));
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: true });

        await vi.waitFor(() => expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false }));
        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: false });
        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false });
        fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: true });
    });

    it("shows the other person's presence mute and camera state on the remote tile", () => {
        const remote = fakeStream([fakeTrack('audio'), fakeTrack('video')]);
        const call = { ...makeCall({ status: 'connected' }, remote), remoteMuted: true, remoteCameraOff: true };
        render(<CallWindow role="teacher" remoteName="Ana Lopez" call={call} />);

        expect(screen.getByRole('img', { name: 'Ana Lopez is muted' })).toBeInTheDocument();
        expect(screen.getByText('AL')).toBeInTheDocument();
    });

    it("shows the mic isn't coming through when presence is unmuted but every received audio track is muted", () => {
        const remoteMic = fakeTrack('audio');
        remoteMic.muted = true;
        const remote = fakeStream([remoteMic]);
        const props = { role: 'teacher', remoteName: 'Ana Lopez' } as const;
        const { rerender } = render(
            <CallWindow {...props} call={{ ...makeCall({ status: 'reconnecting' }, remote), remoteMuted: false }} />,
        );
        expect(screen.queryByRole('img', { name: /Ana Lopez/ })).toBeNull();

        rerender(<CallWindow {...props} call={{ ...makeCall({ status: 'connected' }, remote), remoteMuted: false }} />);
        expect(screen.getByRole('img', { name: "Ana Lopez's mic isn't coming through" })).toBeInTheDocument();
        expect(screen.queryByRole('img', { name: 'Ana Lopez is muted' })).toBeNull();

        setTrackMuted(remoteMic, false);
        expect(screen.queryByRole('img', { name: /Ana Lopez/ })).toBeNull();
    });

    it('shows amber paused mic button and sends muted presence when local audio pauses or ends while unmuted', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        stubGetUserMedia(fakeStream([mic, camera]));
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false }));

        setTrackMuted(mic, true);
        const pausedButton = screen.getByRole('button', { name: 'Mic paused, tap to restart' });
        expect(pausedButton).toHaveClass('bg-amber-600');
        expect(pausedButton).not.toHaveClass('bg-red-600');
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: false });

        fireEvent.click(screen.getByRole('button', { name: 'Collapse call window' }));
        const pillPausedButton = screen.getByRole('button', { name: 'Mic paused, tap to restart' });
        expect(pillPausedButton).toBeVisible();
        expect(pillPausedButton.querySelector('svg')).toHaveClass('text-amber-300');
        fireEvent.click(screen.getByRole('button', { name: 'Expand call window' }));

        setTrackMuted(mic, false);
        expect(screen.getByRole('button', { name: 'Mute' })).not.toHaveClass('bg-amber-600');
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false });

        setTrackMuted(camera, true);
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: true });
        expect(screen.getByRole('button', { name: 'Turn camera off' })).toBeInTheDocument();
        setTrackMuted(camera, false);

        endTrack(mic);
        expect(screen.getByRole('button', { name: 'Mic paused, tap to restart' })).toBeInTheDocument();
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: false });
    });

    it('keeps the red Unmute button when local audio pauses after the user chose Mute', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        stubGetUserMedia(fakeStream([mic, camera]));
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false }));

        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        setTrackMuted(mic, true);

        expect(screen.getByRole('button', { name: 'Unmute' })).toHaveClass('bg-red-600');
        expect(screen.queryByRole('button', { name: 'Mic paused, tap to restart' })).toBeNull();
    });

    it('restarts audio on tap with new audio track, kept video track, and stops the old audio track', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const newMic = fakeTrack('audio');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockResolvedValueOnce(fakeStream([newMic]));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));

        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(2));
        expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: musicAudio, video: false });
        const swapped = vi.mocked(call.setLocalStream).mock.calls[1]?.[0];
        expect(swapped?.getAudioTracks()).toEqual([newMic]);
        expect(swapped?.getVideoTracks()).toEqual([camera]);
        expect(oldMic.stop).toHaveBeenCalledTimes(1);
        expect(camera.stop).not.toHaveBeenCalled();
        expect(await screen.findByRole('button', { name: 'Mute' })).toBeInTheDocument();
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: false, cameraOff: false });
    });

    it('falls back once without deviceId when restarting audio hits OverconstrainedError', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        window.localStorage.setItem('cleffy:call-media', JSON.stringify({ microphoneId: 'saved-mic' }));
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const newMic = fakeTrack('audio');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockRejectedValueOnce(new DOMException('Missing mic', 'OverconstrainedError'))
            .mockResolvedValueOnce(fakeStream([newMic]));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));

        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(2));
        expect(getUserMedia).toHaveBeenNthCalledWith(2, {
            audio: { ...musicAudio, deviceId: { exact: 'saved-mic' } },
            video: false,
        });
        expect(getUserMedia).toHaveBeenNthCalledWith(3, { audio: musicAudio, video: false });
        expect(oldMic.stop).toHaveBeenCalledTimes(1);
    });

    it('leaves the paused state without retrying when restart getUserMedia rejects', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));

        await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
        await act(async () => {
            await Promise.resolve();
        });
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(call.setLocalStream).toHaveBeenCalledTimes(1);
        expect(oldMic.stop).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Mic paused, tap to restart' })).toBeInTheDocument();
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: false });
    });

    it('stops the newly captured audio track and keeps paused state if setLocalStream rejects', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const newMic = fakeTrack('audio');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockResolvedValueOnce(fakeStream([newMic]));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        vi.mocked(call.setLocalStream)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('replaceTrack failed'));
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));

        await vi.waitFor(() => expect(newMic.stop).toHaveBeenCalledTimes(1));
        expect(oldMic.stop).not.toHaveBeenCalled();
        expect(camera.stop).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: 'Mic paused, tap to restart' })).toBeInTheDocument();
        expect(call.setMediaState).toHaveBeenLastCalledWith({ muted: true, cameraOff: false });
    });

    it('restarts paused audio once when the page becomes visible if unmuted, and skips when muted', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const newMic = fakeTrack('audio');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockResolvedValueOnce(fakeStream([newMic]));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        setTrackMuted(oldMic, true);
        setVisibilityState('visible');
        expect(getUserMedia).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        setVisibilityState('hidden');
        expect(getUserMedia).toHaveBeenCalledTimes(1);

        setVisibilityState('visible');
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(2));
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(getUserMedia).toHaveBeenNthCalledWith(2, { audio: musicAudio, video: false });
        expect(oldMic.stop).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
    });

    it.each(['video', 'audio'] as const)(
        'applies Mute clicked while the %s sender is switching during restart, and still allows Unmute afterward',
        async (deferredSender) => {
            vi.stubGlobal('MediaStream', FakeMediaStream);
            const oldMic = fakeTrack('audio');
            const camera = fakeTrack('video');
            const newMic = fakeTrack('audio');
            const getUserMedia = vi
                .fn()
                .mockResolvedValueOnce(fakeStream([oldMic, camera]))
                .mockResolvedValueOnce(fakeStream([newMic]));
            vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
            const { call, presence, senders, resolveSwap } = await createEngineCall(deferredSender);
            render(<CallWindow role="student" remoteName="Clara" call={call} />);
            await vi.waitFor(() => expect(senders.audio.calls).toBe(1));

            setTrackMuted(oldMic, true);
            fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));
            await vi.waitFor(() => expect(senders[deferredSender].calls).toBe(2));

            setTrackMuted(oldMic, false);
            fireEvent.click(screen.getByRole('button', { name: 'Mute' }));

            expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
            expect(presence.at(-1)?.muted).toBe(true);
            expect(newMic.enabled).toBe(false);

            await resolveSwap();
            await vi.waitFor(() => expect(oldMic.stop).toHaveBeenCalled());

            expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
            expect(presence.at(-1)?.muted).toBe(true);
            expect(senders.audio.track).toBe(newMic);
            expect(senders.audio.track?.enabled).toBe(false);

            fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
            expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
            expect(presence.at(-1)?.muted).toBe(false);
            expect(senders.audio.track?.enabled).toBe(true);
        },
    );

    it('re-enables the pending audio track if the user toggles Mute then Unmute while a restart swap is pending', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const newMic = fakeTrack('audio');
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockResolvedValueOnce(fakeStream([newMic]));
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const { call, senders, resolveSwap } = await createEngineCall('video');
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(senders.audio.calls).toBe(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));
        await vi.waitFor(() => expect(senders.video.calls).toBe(2));

        setTrackMuted(oldMic, false);
        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        expect(newMic.enabled).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        expect(newMic.enabled).toBe(true);

        await resolveSwap();
        await vi.waitFor(() => expect(oldMic.stop).toHaveBeenCalled());
        expect(senders.audio.track).toBe(newMic);
        expect(senders.audio.track?.enabled).toBe(true);
    });

    it('does not start a fallback mic request when leaving and unmounting before exact-device capture rejects', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        window.localStorage.setItem('cleffy:call-media', JSON.stringify({ microphoneId: 'saved-mic' }));
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const exactCapture = createDeferred<MediaStream>();
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockReturnValueOnce(exactCapture.promise);
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        const { unmount } = render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));
        await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));

        fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        unmount();

        await act(async () => {
            exactCapture.reject(new DOMException('Missing mic', 'NotFoundError'));
            await Promise.resolve();
            await Promise.resolve();
        });

        expect(getUserMedia).toHaveBeenCalledTimes(2);
    });

    it('prevents fallback and visibility mic requests immediately after clicking Leave even before unmount', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        window.localStorage.setItem('cleffy:call-media', JSON.stringify({ microphoneId: 'saved-mic' }));
        const oldMic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const exactCapture = createDeferred<MediaStream>();
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([oldMic, camera]))
            .mockReturnValueOnce(exactCapture.promise);
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(1));

        setTrackMuted(oldMic, true);
        fireEvent.click(await screen.findByRole('button', { name: 'Mic paused, tap to restart' }));
        await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));

        fireEvent.click(screen.getByRole('button', { name: 'Leave' }));

        await act(async () => {
            exactCapture.reject(new DOMException('Missing mic', 'OverconstrainedError'));
            await Promise.resolve();
            await Promise.resolve();
        });

        setVisibilityState('visible');
        expect(getUserMedia).toHaveBeenCalledTimes(2);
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

    it.each([
        ['Leave call', 'leave'],
        ['End call for both', 'end'],
    ] as const)('lets the teacher choose %s from the Leave menu', async (label, action) => {
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="teacher" remoteName="Ana" call={call} />);

        await userEvent.click(screen.getByRole('button', { name: 'Leave' }));
        expect(call.end).not.toHaveBeenCalled();
        expect(call.leave).not.toHaveBeenCalled();
        const menu = within(await screen.findByRole('menu'));
        expect(menu.getByRole('menuitem', { name: 'Leave call' })).toBeVisible();
        expect(menu.getByRole('menuitem', { name: 'End call for both' })).toBeVisible();
        await userEvent.click(menu.getByRole('menuitem', { name: label }));
        expect(call[action]).toHaveBeenCalledOnce();
        expect(call[action === 'leave' ? 'end' : 'leave']).not.toHaveBeenCalled();
    });

    it('uses the live tracks in settings, updates the sound and preserves mute on device changes', async () => {
        vi.stubGlobal('MediaStream', FakeMediaStream);
        const mic = Object.assign(fakeTrack('audio'), {
            getSettings: () => ({ echoCancellation: true, noiseSuppression: false, autoGainControl: true }),
        });
        const secondMic = Object.assign(fakeTrack('audio'), {
            getSettings: () => ({ echoCancellation: false, noiseSuppression: false, autoGainControl: false }),
        });
        const camera = Object.assign(fakeTrack('video'), { applyConstraints: vi.fn().mockResolvedValue(undefined) });
        const secondCamera = Object.assign(fakeTrack('video'), {
            applyConstraints: vi.fn().mockResolvedValue(undefined),
        });
        const getUserMedia = vi
            .fn()
            .mockResolvedValueOnce(fakeStream([secondMic]))
            .mockResolvedValueOnce(fakeStream([secondCamera]));
        vi.stubGlobal('navigator', {
            mediaDevices: {
                getUserMedia,
                enumerateDevices: async () => [
                    { kind: 'videoinput', deviceId: 'camera-2', label: 'Piano camera' },
                    { kind: 'audioinput', deviceId: 'mic-2', label: 'Piano mic' },
                ],
            },
        });
        const call = makeCall({ status: 'connected' });
        const { container } = render(
            <CallWindow role="teacher" remoteName="Ana" initialStream={fakeStream([mic, camera])} call={call} />,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        fireEvent.click(screen.getByRole('button', { name: 'Call settings' }));
        const sheet = within(await screen.findByRole('dialog', { name: 'Call settings' }));
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(sheet.getByRole('combobox', { name: 'Microphone' })).toBeVisible();
        expect(sheet.queryByRole('combobox', { name: 'Speakers' })).toBeNull();
        expect(
            sheet.getByText("Video and sound go straight between you and Ana. Cleffy doesn't record calls."),
        ).toBeVisible();
        expect(
            sheet.getByText('Your browser applied: echo control on, noise trimming off, volume levelling on.'),
        ).toBeVisible();
        expect(sheet.getByRole('switch', { name: 'Music sound' })).toBeChecked();
        fireEvent.click(sheet.getByRole('switch', { name: "I'm wearing headphones" }));
        await sheet.findByText('Your browser applied: echo control off, noise trimming off, volume levelling off.');
        expect(getUserMedia).toHaveBeenCalledWith({
            audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
            video: false,
        });
        expect(secondMic.enabled).toBe(false);
        fireEvent.click(sheet.getByRole('switch', { name: 'Mirror my video' }));
        expect(container.querySelector('video')).not.toHaveClass('-scale-x-100');
        fireEvent.click(sheet.getByRole('button', { name: 'Low data' }));
        await sheet.findByRole('button', { name: 'Low data', pressed: true });
        expect(camera.applyConstraints).toHaveBeenCalledWith(expect.objectContaining({ width: { max: 640 } }));
        fireEvent.change(sheet.getByRole('combobox', { name: 'Camera' }), { target: { value: 'camera-2' } });
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(3));
        expect(secondCamera.applyConstraints).toHaveBeenCalledWith(expect.objectContaining({ width: { max: 640 } }));
        expect(getUserMedia).toHaveBeenLastCalledWith({ audio: false, video: { deviceId: { exact: 'camera-2' } } });
        expect(camera.stop).toHaveBeenCalled();
        expect(secondMic.stop).not.toHaveBeenCalled();
    });

    it('stops a replacement camera on hangup even while Low data constraints are pending', async () => {
        const constraints = createDeferred();
        const camera = Object.assign(fakeTrack('video'), { applyConstraints: vi.fn().mockResolvedValue(undefined) });
        const replacement = Object.assign(fakeTrack('video'), { applyConstraints: vi.fn(() => constraints.promise) });
        vi.stubGlobal('navigator', {
            mediaDevices: {
                enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'piano', label: 'Piano camera' }],
                getUserMedia: async () => fakeStream([replacement]),
            },
        });
        const call = makeCall({ status: 'connected' });
        const { rerender } = render(
            <CallWindow role="student" remoteName="Clara" initialStream={fakeStream([camera])} call={call} />,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Call settings' }));
        await screen.findByRole('option', { name: 'Piano camera' });
        fireEvent.click(screen.getByRole('button', { name: 'Low data' }));
        await screen.findByRole('button', { name: 'Low data', pressed: true });
        fireEvent.change(screen.getByRole('combobox', { name: 'Camera' }), { target: { value: 'piano' } });
        await vi.waitFor(() => expect(replacement.applyConstraints).toHaveBeenCalledOnce());

        rerender(<CallWindow role="student" remoteName="Clara" call={{ ...call, state: { status: 'ended' } }} />);
        expect(replacement.stop).toHaveBeenCalled();
        await act(async () => constraints.resolve());
        expect(call.setLocalStream).toHaveBeenCalledOnce();
    });

    it('routes the remote participant to the selected speaker when supported', async () => {
        const setSinkId = vi
            .fn()
            .mockRejectedValueOnce(new DOMException('Missing speaker', 'NotFoundError'))
            .mockResolvedValue(undefined);
        Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', { value: setSinkId, configurable: true });
        try {
            vi.stubGlobal('navigator', {
                mediaDevices: {
                    enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'usb', label: 'USB speaker' }],
                },
            });
            const call = makeCall({ status: 'connected' }, fakeStream([fakeTrack('audio')]));
            const { container } = render(
                <CallWindow
                    role="student"
                    remoteName="Clara"
                    initialStream={fakeStream([fakeTrack('video')])}
                    call={call}
                />,
            );
            fireEvent.click(screen.getByRole('button', { name: 'Call settings' }));
            await screen.findByRole('option', { name: 'USB speaker' });
            fireEvent.change(screen.getByRole('combobox', { name: 'Speakers' }), { target: { value: 'usb' } });
            expect(await screen.findByRole('alert')).toHaveTextContent('Those speakers are unavailable.');
            expect(screen.getByRole('combobox', { name: 'Speakers' })).toHaveValue('');
            fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
            await vi.waitFor(() => expect(setSinkId).toHaveBeenCalledTimes(2));
            expect(setSinkId).toHaveBeenLastCalledWith('usb');
            expect(setSinkId.mock.contexts.at(-1)).toBe(
                [...container.querySelectorAll('video')].find((video) => !video.muted),
            );
            expect(screen.queryByRole('alert')).toBeNull();
        } finally {
            Reflect.deleteProperty(HTMLMediaElement.prototype, 'setSinkId');
        }
    });

    describe.each([
        ['NotAllowedError', 'Your browser is blocking the camera. Allow it in the site settings, then try again.'],
        ['NotFoundError', 'No camera or microphone found. Connect one, then try again.'],
        ['NotReadableError', 'Another app is using your camera or microphone. Close it, then try again.'],
    ])('when the camera fails with %s', (name, message) => {
        it.each(['teacher', 'student'] as const)('tells the %s and sends the camera on Try again', async (role) => {
            const media = fakeStream([fakeTrack('video'), fakeTrack('audio')]);
            const getUserMedia = vi
                .fn()
                .mockRejectedValueOnce(new DOMException('Denied', name))
                .mockResolvedValueOnce(media);
            vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
            const call = makeCall({ status: 'connecting' });
            render(<CallWindow role={role} remoteName="Ana" call={call} />);
            const alert = await screen.findByRole('alert');
            expect(within(alert).getByText(message)).toBeVisible();
            const actions = [...within(alert).queryAllByRole('button'), ...within(alert).queryAllByRole('link')];
            expect(actions.map((element) => element.textContent)).toEqual(['Try again']);
            fireEvent.click(actions[0]!);
            await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledWith(media));
            expect(screen.queryByRole('alert')).toBeNull();
        });
    });

    it('opens a collapsed call to show a media failure, and lets it collapse again', async () => {
        const capture = createDeferred<MediaStream>();
        stubGetUserMedia(capture.promise);
        render(<CallWindow role="teacher" remoteName="Ana" call={makeCall({ status: 'connected' })} />);
        const collapse = screen.getByRole('button', { name: 'Collapse call window' });
        fireEvent.click(collapse);
        expect(collapse).not.toBeVisible();
        await act(async () => capture.reject(new DOMException('Busy', 'NotReadableError')));
        expect(screen.getByRole('alert')).toHaveTextContent('Another app is using your camera or microphone.');
        expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
        fireEvent.click(collapse);
        expect(screen.getByRole('button', { name: 'Expand call window' })).toBeVisible();
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('can retry attaching the pre-join stream without recapturing it', async () => {
        const local = fakeStream([fakeTrack('audio'), fakeTrack('video')]);
        const call = makeCall({ status: 'ringing' });
        vi.mocked(call.setLocalStream).mockRejectedValueOnce(new Error('replaceTrack failed'));
        render(<CallWindow role="teacher" remoteName="Ana" initialStream={local} call={call} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t send your sound and video.');
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledTimes(2));
        expect(call.setLocalStream).toHaveBeenLastCalledWith(local);
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('shows a failed dot and retries a dropped call without capturing while failed', () => {
        const getUserMedia = stubGetUserMedia(fakeStream([]));
        const call = makeCall({ status: 'failed', reason: 'connection' });
        render(<CallWindow role="teacher" remoteName="Ana" call={call} />);
        expect(screen.getByTitle('Failed')).toHaveClass('bg-red-400');
        expect(screen.getByRole('alert')).toHaveTextContent('The call dropped. Check your connection and try again.');
        expect(getUserMedia).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(call.start).toHaveBeenCalledOnce();
    });

    it.each([
        ['teacher', { status: 'failed', reason: 'connection' }, DROPPED, 'Try again'],
        ['student', { status: 'failed', reason: 'connection' }, DROPPED, 'Try again'],
        ['teacher', { status: 'failed', reason: 'plan' }, 'Lesson calls come with the Teacher plan.', 'View plans'],
        ['student', { status: 'failed', reason: 'plan' }, UNAVAILABLE, 'Close'],
        ['student', { status: 'failed', reason: 'access' }, UNAVAILABLE, 'Close'],
        ['teacher', { status: 'failed', reason: 'disabled' }, UNAVAILABLE, 'Close'],
        ['student', { status: 'ended' }, 'Clara ended the call.', 'Close'],
    ] as const)(
        'shows the %s one message and one action inside the call window for %o',
        (role, state, message, action) => {
            render(<CallWindow role={role} remoteName="Clara" call={makeCall(state)} />);
            const callWindow = within(screen.getByRole('region', { name: 'Lesson call' }));
            expect(callWindow.getByRole('alert')).toHaveTextContent(message);
            const actions = [...callWindow.queryAllByRole('button'), ...callWindow.queryAllByRole('link')];
            expect(actions.map((element) => element.textContent)).toEqual([action]);
        },
    );

    it('links teachers to the plans page', () => {
        render(<CallWindow role="teacher" remoteName="Ana" call={makeCall({ status: 'failed', reason: 'plan' })} />);
        expect(screen.getByRole('link', { name: 'View plans' })).toHaveAttribute('href', '/pricing');
    });

    it('closes the window once the student has read that the call ended', () => {
        render(<CallWindow role="student" remoteName="Clara" call={makeCall({ status: 'ended' })} />);
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(screen.queryByRole('region', { name: 'Lesson call' })).toBeNull();
    });

    it('rejoins a dropped call as the student, or says it is over when the teacher has gone', () => {
        const call = makeCall({ status: 'failed', reason: 'connection' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(call.join).toHaveBeenCalledOnce();
        expect(screen.getByRole('alert')).toHaveTextContent(DROPPED);

        cleanup();
        render(<CallWindow role="student" remoteName={null} call={{ ...call, teacherInCall: false }} />);
        expect(screen.getByRole('alert')).toHaveTextContent(DROPPED);
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE);
        expect(screen.getByRole('button', { name: 'Close' })).toBeVisible();
    });

    it('keeps the ended message where the docked window was', () => {
        const props = { role: 'student', remoteName: 'Clara' } as const;
        const { rerender } = render(<CallWindow {...props} call={makeCall({ status: 'connected' })} />);
        const { className, style } = screen.getByRole('region', { name: 'Lesson call' });
        const width = style.width;
        rerender(<CallWindow {...props} call={makeCall({ status: 'ended' })} />);
        expect(screen.getByRole('region', { name: 'Lesson call' })).toHaveClass(className, { exact: true });
        expect(screen.getByRole('region', { name: 'Lesson call' })).toHaveStyle({ width });
    });

    it('shows the connection route in the green dot tooltip and reconnects in amber', () => {
        const props = { role: 'student', remoteName: 'Clara' } as const;
        const call = makeCall({ status: 'connected' });
        const { rerender } = render(<CallWindow {...props} call={call} />);
        expect(screen.getByTitle('Connected directly')).toHaveClass('bg-green-400');
        rerender(<CallWindow {...props} call={{ ...call, relay: true }} />);
        expect(screen.getByTitle('Connected through a relay')).toHaveClass('bg-green-400');
        rerender(<CallWindow {...props} call={makeCall({ status: 'reconnecting' })} />);
        expect(screen.getByTitle('Reconnecting')).toHaveClass('bg-amber-400');
    });

    it('toggles the local microphone and camera and lets the student leave without a menu', async () => {
        const mic = fakeTrack('audio');
        const camera = fakeTrack('video');
        const local = fakeStream([mic, camera]);
        stubGetUserMedia(local);
        const call = makeCall({ status: 'connected' });
        render(<CallWindow role="student" remoteName="Clara" call={call} />);

        await vi.waitFor(() => expect(call.setLocalStream).toHaveBeenCalledWith(local));
        fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
        fireEvent.click(screen.getByRole('button', { name: 'Turn camera off' }));
        expect(mic.enabled).toBe(false);
        expect(camera.enabled).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
        expect(mic.enabled).toBe(true);

        fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
        expect(screen.queryByRole('menu')).toBeNull();
        expect(call.leave).toHaveBeenCalledOnce();
        expect(call.end).not.toHaveBeenCalled();

        cleanup();
        expect(mic.stop).toHaveBeenCalled();
        expect(camera.stop).toHaveBeenCalled();
    });
});

describe('CallWindow placement', () => {
    let viewer = { width: 1200, height: 800 };
    let observed: (() => void)[] = [];
    let messageHeight = 0;
    const region = () => screen.getByRole('region', { name: 'Lesson call' });
    const sizeOf = (element: HTMLElement) => {
        const width = parseFloat(element.style.width) || 320;
        const left = element.style.left ? parseFloat(element.style.left) : viewer.width - 16 - width;
        const top = element.style.top ? parseFloat(element.style.top) : 16;
        const height = within(element).queryByRole('alert') ? messageHeight : 32 + (width * 9) / 16;
        return DOMRect.fromRect({ x: left, y: top, width, height });
    };
    const renderCall = () =>
        render(<CallWindow role="teacher" remoteName="Ana Lopez" call={makeCall({ status: 'connected' })} />);
    const remeasure = () => act(() => observed.forEach((callback) => callback()));

    beforeEach(() => {
        viewer = { width: 1200, height: 800 };
        observed = [];
        stubGetUserMedia(new Promise(() => undefined));
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(callback: () => void) {
                    observed.push(callback);
                }
                observe() {}
                disconnect() {}
            },
        );
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            return this.getAttribute('aria-label') === 'Lesson call'
                ? sizeOf(this)
                : DOMRect.fromRect({ width: viewer.width, height: viewer.height });
        });
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('undocks on a drag past the snap distance and docks again on a drop near the right margin', () => {
        renderCall();
        const handle = screen.getByRole('button', { name: 'Call window, docked' });
        expect(published()).toBe('336px');

        fireEvent.pointerDown(handle, { button: 0, clientX: 1000, clientY: 30 });
        fireEvent.pointerMove(handle, { clientX: 700, clientY: 230 });
        fireEvent.pointerUp(handle, { clientX: 700, clientY: 230 });
        expect(screen.getByRole('button', { name: 'Call window, floating' })).toBeInTheDocument();
        expect(region()).toHaveStyle({ left: '564px', top: '216px' });
        expect(published()).toBe('');

        fireEvent.pointerDown(handle, { button: 0, clientX: 700, clientY: 230 });
        fireEvent.pointerMove(handle, { clientX: 970, clientY: 230 });
        fireEvent.pointerUp(handle, { clientX: 970, clientY: 230 });
        expect(screen.getByRole('button', { name: 'Call window, docked' })).toBeInTheDocument();
        expect(published()).toBe('336px');
    });

    it('resizes from the corner within 200..640 px and the docked inset follows', () => {
        const { container } = renderCall();
        const corner = container.querySelector<HTMLElement>('.cursor-nwse-resize')!;

        fireEvent.pointerDown(corner, { button: 0, clientX: 1184, clientY: 200 });
        fireEvent.pointerMove(corner, { clientX: 1184, clientY: 290 });
        fireEvent.pointerUp(corner, { clientX: 1184, clientY: 290 });
        remeasure();
        expect(region()).toHaveStyle({ width: '480px' });
        expect(published()).toBe('496px');

        fireEvent.pointerDown(corner, { button: 0, clientX: 1184, clientY: 290 });
        fireEvent.pointerMove(corner, { clientX: 1184, clientY: -500 });
        fireEvent.pointerUp(corner, { clientX: 1184, clientY: -500 });
        remeasure();
        expect(region()).toHaveStyle({ width: '200px' });
        expect(published()).toBe('216px');
    });

    it('moves with arrows, resizes with Shift+arrows, docks on D and stays inside a shrunken viewer', () => {
        renderCall();
        const handle = screen.getByRole('button', { name: 'Call window, docked' });

        fireEvent.keyDown(handle, { key: 'ArrowLeft' });
        expect(handle).toHaveAccessibleName('Call window, floating');
        expect(region()).toHaveStyle({ left: '848px', top: '16px' });
        expect(published()).toBe('');

        fireEvent.keyDown(handle, { key: 'ArrowDown' });
        fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true });
        expect(region()).toHaveStyle({ left: '848px', top: '32px', width: '336px' });

        viewer = { width: 700, height: 500 };
        act(() => window.dispatchEvent(new Event('resize')));
        expect(region()).toHaveStyle({ left: '364px', top: '32px', width: '336px' });

        fireEvent.keyDown(handle, { key: 'D' });
        expect(handle).toHaveAccessibleName('Call window, docked');
        remeasure();
        expect(published()).toBe('352px');
    });

    it('restores the saved placement on the next call', () => {
        const first = renderCall();
        const handle = screen.getByRole('button', { name: 'Call window, docked' });
        fireEvent.keyDown(handle, { key: 'ArrowLeft' });
        fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
        first.unmount();

        renderCall();
        expect(screen.getByRole('button', { name: 'Call window, floating' })).toBeInTheDocument();
        expect(region()).toHaveStyle({ left: '848px', top: '16px', width: '304px' });
        expect(published()).toBe('');
    });

    it('moves a window at the bottom of the score up while a media error makes it taller', async () => {
        messageHeight = 235;
        window.localStorage.setItem(
            'cleffy:call-window',
            JSON.stringify({ mode: 'floating', width: 200, x: 0, y: 655 }),
        );
        const media = fakeStream([fakeTrack('video'), fakeTrack('audio')]);
        const getUserMedia = vi
            .fn()
            .mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
            .mockResolvedValueOnce(media);
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
        renderCall();
        expect(region()).toHaveStyle({ top: '655px' });
        await screen.findByRole('alert');
        remeasure();
        expect(region()).toHaveStyle({ left: '0px', top: '565px', width: '200px' });
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
        expect(region()).toHaveStyle({ top: '655px' });
    });

    describe('when the call stops in a window at the bottom left', () => {
        const stopAt = (height: number, props: { role: CallRole; remoteName: string }, state: CallState) => {
            messageHeight = height;
            window.localStorage.setItem(
                'cleffy:call-window',
                JSON.stringify({ mode: 'floating', width: 200, x: 0, y: 655 }),
            );
            const { rerender } = render(<CallWindow {...props} call={makeCall({ status: 'connected' })} />);
            expect(region()).toHaveStyle({ left: '0px', top: '655px', width: '200px' });
            rerender(<CallWindow {...props} call={makeCall(state)} />);
        };
        const student = { role: 'student', remoteName: 'Dr. Alexandra Montgomery-Williams' } as const;

        it.each([
            ['the ended message', student, { status: 'ended' }],
            [
                'the teacher’s dropped message',
                { role: 'teacher', remoteName: 'Ana' },
                { status: 'failed', reason: 'connection' },
            ],
        ] as const)('moves up so %s and its button fit in the score', (_, props, state) => {
            stopAt(215, props, state);
            expect(region()).toHaveStyle({ left: '0px', top: '585px', width: '200px' });
        });

        it('stays put when the message is no taller than the video was', () => {
            stopAt(145, student, { status: 'ended' });
            expect(region()).toHaveStyle({ top: '655px' });
        });

        it('moves again when the message grows or the score shrinks', () => {
            stopAt(145, student, { status: 'ended' });
            messageHeight = 215;
            remeasure();
            expect(region()).toHaveStyle({ top: '585px' });
            viewer = { width: 1200, height: 436 };
            remeasure();
            expect(region()).toHaveStyle({ top: '221px' });
        });

        it('scrolls when the score is shorter than the message', () => {
            stopAt(215, student, { status: 'ended' });
            expect(region()).toHaveStyle({ overflowY: 'auto' });
        });
    });
});

describe('phone call tile', () => {
    const tile = () => screen.getByRole('region', { name: 'Lesson call' });
    const Dock = () => <div ref={useBottomDock()} data-testid="dock" />;
    const renderPhone = () =>
        render(
            <>
                <Dock />
                <CallWindow role="student" remoteName="Clara" call={makeCall({ status: 'connected' })} />
            </>,
        );

    beforeEach(() => {
        setViewerWidth(390);
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
            if (this.dataset.testid === 'dock') return DOMRect.fromRect({ width: 390, height: 56 });
            return DOMRect.fromRect({ width: 390, height: 844 });
        });
    });

    afterEach(() => window.localStorage.clear());

    it('below 640 px renders a corner tile raised by the bottom dock height', () => {
        renderPhone();
        expect(tile()).toHaveClass('w-40');
        expect(tile()).toHaveStyle({ bottom: '72px', right: '16px' });
        expect(tile()).toHaveTextContent('In call · 2');
        expect(published()).toBe('');
        fireEvent.click(screen.getByRole('button', { name: 'Collapse call window' }));
        fireEvent.click(screen.getByRole('button', { name: 'Expand call window' }));
        expect(tile()).toHaveStyle({ bottom: '72px', right: '16px' });
        expect(published()).toBe('');
    });

    it('ignores a saved floating placement and never reserves the right dock at 639 px', () => {
        setViewerWidth(639);
        window.localStorage.setItem(
            'cleffy:call-window',
            JSON.stringify({ mode: 'floating', x: 12, y: 42, width: 500 }),
        );
        renderPhone();
        expect(tile()).toHaveStyle({ bottom: '72px', right: '16px' });
        expect(published()).toBe('');
    });

    it('uses the normal placement again at 640 px', () => {
        setViewerWidth(640);
        renderPhone();
        expect(tile()).toHaveStyle({ width: '320px' });
        expect(tile()).toHaveClass('bottom-4');
        expect(published()).toBe('');
    });

    it('drags the phone tile to the top-left corner without changing desktop placement', () => {
        renderPhone();
        const handle = screen.getByRole('button', { name: 'Call window, floating' });
        fireEvent.pointerDown(handle, { button: 0, clientX: 250, clientY: 614 });
        fireEvent.pointerMove(handle, { clientX: 100, clientY: 120 });
        expect(tile()).toHaveStyle({ transform: 'translate(-150px, -494px)' });
        fireEvent.pointerUp(handle, { clientX: 100, clientY: 120 });
        expect(tile()).toHaveStyle({ left: '16px', top: '16px' });
        expect(published()).toBe('');
        expect(window.localStorage.getItem('cleffy:call-window')).toBeNull();
    });
});
