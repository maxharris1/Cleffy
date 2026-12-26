import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CallWindow } from '@/features/call/CallWindow';
import type { UseLessonCallResult } from '@/features/call/useLessonCall';
import { dialogPanelModule } from '@/ui/lazyPrimitives';

const fakeStream = () => {
    const track = Object.assign(new EventTarget(), {
        kind: 'audio',
        enabled: true,
        muted: false,
        readyState: 'live',
        stop: vi.fn(),
    });
    return Object.assign(new EventTarget(), {
        getTracks: () => [track],
        getAudioTracks: () => [track],
        getVideoTracks: () => [],
    }) as unknown as MediaStream;
};

const connectedCall = (): UseLessonCallResult => ({
    state: { status: 'connected' },
    remoteStream: fakeStream(),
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

const openSettings = async () => {
    render(<CallWindow role="teacher" remoteName="Ana" initialStream={fakeStream()} call={connectedCall()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Call settings' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Call settings' }));
    await sheet.findByRole('option', { name: 'Piano mic' });
    return sheet;
};

describe('CallSettingsSheet speakers', () => {
    beforeAll(() => dialogPanelModule.load());

    beforeEach(() => {
        localStorage.clear();
        vi.stubGlobal('navigator', {
            mediaDevices: {
                enumerateDevices: async () => [
                    { kind: 'audioinput', deviceId: 'mic', label: 'Piano mic' },
                    { kind: 'audiooutput', deviceId: 'usb', label: 'USB speaker' },
                ],
            },
        });
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(HTMLMediaElement.prototype, 'setSinkId');
    });

    it('hides the Speakers picker when the browser has no setSinkId', async () => {
        const sheet = await openSettings();

        expect(sheet.getByRole('combobox', { name: 'Camera' })).toBeVisible();
        expect(sheet.getByRole('combobox', { name: 'Microphone' })).toBeVisible();
        expect(sheet.queryByRole('combobox', { name: 'Speakers' })).toBeNull();
    });

    it("moves the other person's sound to the chosen speaker and back to the system default", async () => {
        const setSinkId = vi.fn(async function (this: HTMLMediaElement, sinkId: string) {
            Object.defineProperty(this, 'sinkId', { value: sinkId, configurable: true });
        });
        Object.defineProperty(HTMLMediaElement.prototype, 'setSinkId', { value: setSinkId, configurable: true });
        const sheet = await openSettings();
        const speakers = sheet.getByRole('combobox', { name: 'Speakers' });
        expect(speakers).toHaveDisplayValue('System default');
        expect(setSinkId).not.toHaveBeenCalled();

        fireEvent.change(speakers, { target: { value: 'usb' } });
        await vi.waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith('usb'));
        expect(speakers).toHaveDisplayValue('USB speaker');
        expect((setSinkId.mock.contexts[0] as HTMLMediaElement).muted).toBe(false);

        fireEvent.change(speakers, { target: { value: '' } });
        await vi.waitFor(() => expect(setSinkId).toHaveBeenLastCalledWith(''));
        expect(setSinkId).toHaveBeenCalledTimes(2);
    });
});

type Processing = Pick<MediaTrackSettings, 'echoCancellation' | 'noiseSuppression' | 'autoGainControl'>;

const fakeTrack = (kind: 'audio' | 'video', settings: Processing = {}) => {
    const track = Object.assign(new EventTarget(), {
        kind,
        enabled: true,
        muted: false,
        readyState: 'live',
        getSettings: () => settings,
        applyConstraints: vi.fn(async () => undefined),
        stop: () => {
            track.readyState = 'ended';
        },
    });
    return track;
};

type FakeTrack = ReturnType<typeof fakeTrack>;

class FakeMediaStream extends EventTarget {
    constructor(private readonly tracks: FakeTrack[]) {
        super();
    }
    getTracks = () => this.tracks;
    getAudioTracks = () => this.tracks.filter(({ kind }) => kind === 'audio');
    getVideoTracks = () => this.tracks.filter(({ kind }) => kind === 'video');
}

const MUSIC = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };
const BROWSER_DEFAULT = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const MUSIC_LINE = 'Your browser applied: echo control on, noise trimming off, volume levelling off.';
const DEFAULT_LINE = 'Your browser applied: echo control on, noise trimming on, volume levelling on.';

describe('CallSettingsSheet sound and video', () => {
    const getUserMedia = vi.fn();
    let camera: FakeTrack;

    beforeAll(() => dialogPanelModule.load());

    beforeEach(() => {
        localStorage.clear();
        let mic = fakeTrack('audio', MUSIC);
        camera = fakeTrack('video');
        // Chromium hands a second capture the live mic's processing.
        getUserMedia.mockReset().mockImplementation(async ({ audio }: MediaStreamConstraints) => {
            const asked = audio === true ? BROWSER_DEFAULT : (audio as Processing);
            mic = fakeTrack('audio', mic.readyState === 'live' ? mic.getSettings() : asked);
            return new FakeMediaStream([mic]);
        });
        vi.stubGlobal('MediaStream', FakeMediaStream);
        vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices: async () => [] } });
        const stream = new FakeMediaStream([mic, camera]) as unknown as MediaStream;
        render(<CallWindow role="teacher" remoteName="Ana" initialStream={stream} call={connectedCall()} />);
        fireEvent.click(screen.getByRole('button', { name: 'Call settings' }));
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it('shows what the browser applied after Music sound is turned off and on again', async () => {
        const music = await screen.findByRole('switch', { name: 'Music sound' });
        expect(music).toBeChecked();
        expect(screen.getByText(MUSIC_LINE)).toBeVisible();

        fireEvent.click(music);
        expect(await screen.findByText(DEFAULT_LINE)).toBeVisible();
        expect(music).not.toBeChecked();

        fireEvent.click(music);
        expect(await screen.findByText(MUSIC_LINE)).toBeVisible();
        expect(music).toBeChecked();
    });

    it('offers Try again when the microphone does not come back after a sound change', async () => {
        getUserMedia.mockRejectedValueOnce(new DOMException('Busy', 'NotReadableError'));
        const music = await screen.findByRole('switch', { name: 'Music sound' });

        fireEvent.click(music);
        fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

        expect(await screen.findByText(DEFAULT_LINE)).toBeVisible();
        expect(music).not.toBeChecked();
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it('asks for the usual picture size again when Video quality goes back to Auto', async () => {
        fireEvent.click(await screen.findByRole('button', { name: 'Low data' }));
        await screen.findByRole('button', { name: 'Low data', pressed: true });

        fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
        await screen.findByRole('button', { name: 'Auto', pressed: true });
        expect(camera.applyConstraints).toHaveBeenLastCalledWith({
            width: { ideal: 640 },
            height: { ideal: 480 },
            frameRate: { ideal: 30 },
        });
    });
});
