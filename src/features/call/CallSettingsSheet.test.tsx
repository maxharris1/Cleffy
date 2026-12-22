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
