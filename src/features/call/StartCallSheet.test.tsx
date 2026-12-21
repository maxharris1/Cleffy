import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IDLE_LESSON_CALL_CONTEXT, LessonCallContext } from '@/features/call/lessonCallContext';
import { loadMediaPreferences } from '@/features/call/localMedia';
import { StartCallSheet } from '@/features/call/StartCallSheet';

const track = (kind: 'audio' | 'video', deviceId: string) => ({
    kind,
    enabled: true,
    readyState: 'live',
    getSettings: () => ({ deviceId }),
    stop: vi.fn(),
});

class PreviewStream {
    constructor(private tracks = [track('video', 'cam'), track('audio', 'mic')]) {}
    getTracks = () => this.tracks;
    getAudioTracks = () => this.tracks.filter((item) => item.kind === 'audio');
    getVideoTracks = () => this.tracks.filter((item) => item.kind === 'video');
}

function openSheet(studentName = 'Ana Lopez', permissions?: Pick<Permissions, 'query'>) {
    const stream = new PreviewStream();
    const getUserMedia = vi.fn(async () => stream);
    const enumerateDevices = async () => [
        { kind: 'videoinput', deviceId: 'cam', label: 'Built-in camera' },
        { kind: 'videoinput', deviceId: 'usb', label: 'USB camera' },
        { kind: 'audioinput', deviceId: 'mic', label: 'Built-in microphone' },
        { kind: 'audioinput', deviceId: 'piano', label: 'Piano mic' },
        { kind: 'audiooutput', deviceId: 'out', label: 'Headset' },
    ];
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia, enumerateDevices }, permissions });
    vi.stubGlobal('MediaStream', PreviewStream);
    const start = vi.fn(IDLE_LESSON_CALL_CONTEXT.start);
    const end = vi.fn();
    const onClose = vi.fn((): void => view.unmount());
    const view = render(
        <LessonCallContext.Provider value={{ ...IDLE_LESSON_CALL_CONTEXT, start, end }}>
            <StartCallSheet rosterId="roster-1" studentName={studentName} onClose={onClose} />
        </LessonCallContext.Provider>,
    );
    return { start, end, stream, getUserMedia, onClose };
}

afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('StartCallSheet for a teacher', () => {
    it('shows Call Ana without a student picker and hands the mirrored preview stream to start for her roster ID', async () => {
        const { start, stream, getUserMedia, onClose } = openSheet();
        const dialog = await screen.findByRole('dialog', { name: 'Call Ana' });
        expect(within(dialog).getByRole('heading', { name: 'Call Ana' })).toBeVisible();
        expect(screen.getByText('Only Ana sees Join call.')).toBeVisible();
        expect(await screen.findByText('Allow your camera and microphone to start the call.')).toBeVisible();
        const call = screen.getByRole('button', { name: 'Call Ana' });
        expect(call).toBeDisabled();
        expect(getUserMedia).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Allow camera and microphone' }));
        expect(await screen.findByText('You · mirrored')).toBeVisible();
        const video = dialog.querySelector('video');
        await waitFor(() => expect(video?.srcObject).toBe(stream));
        expect(video?.muted).toBe(true);
        expect(video).toHaveClass('-scale-x-100');
        expect(dialog.querySelector('fieldset')).toBeNull();
        expect(screen.queryByRole('radio')).not.toBeInTheDocument();
        expect(screen.getAllByRole('combobox')).toHaveLength(3);
        expect(screen.getByRole('combobox', { name: 'Camera' })).toHaveDisplayValue('Built-in camera');
        expect(screen.getByRole('combobox', { name: 'Microphone' })).toHaveDisplayValue('Built-in microphone');
        expect(screen.getByRole('combobox', { name: 'Speakers' })).toBeEnabled();
        expect(screen.getByRole('meter', { name: 'Microphone level' })).toBeVisible();
        expect(screen.getByRole('checkbox', { name: "I'm wearing headphones" })).not.toBeChecked();
        expect(start).not.toHaveBeenCalled();

        const pending = Promise.withResolvers<void>();
        start.mockReturnValueOnce(pending.promise);
        fireEvent.click(call);
        expect(start).toHaveBeenCalledExactlyOnceWith('roster-1', stream);
        expect(start.mock.calls[0]?.[1]).toBe(stream);
        expect(call).toBeDisabled();
        expect(call).toHaveTextContent('Starting…');
        expect(onClose).not.toHaveBeenCalled();
        await act(async () => pending.resolve());
        expect(onClose).toHaveBeenCalledOnce();
        expect(getUserMedia).toHaveBeenCalledOnce();
        for (const item of stream.getTracks()) expect(item.stop).not.toHaveBeenCalled();
    });

    it('loads an already permitted preview and stops both tracks on Cancel', async () => {
        const permissions = { query: vi.fn().mockResolvedValue({ state: 'granted' }) };
        const { getUserMedia, stream, start, onClose } = openSheet('your student', permissions);
        const pending = Promise.withResolvers<PreviewStream>();
        getUserMedia.mockReturnValueOnce(pending.promise);
        expect(await screen.findByText('Loading devices…')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Call your student' })).toBeDisabled();
        await act(async () => pending.resolve(stream));
        expect(screen.getByText('You · mirrored')).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(onClose).toHaveBeenCalledOnce();
        expect(start).not.toHaveBeenCalled();
        for (const item of stream.getTracks()) expect(item.stop).toHaveBeenCalledOnce();
    });

    it('waits for a camera switch and passes the updated preview with the original microphone', async () => {
        const { getUserMedia, stream, start } = openSheet();
        fireEvent.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        await screen.findByText('You · mirrored');
        const pending = Promise.withResolvers<PreviewStream>();
        getUserMedia.mockReturnValueOnce(pending.promise);
        fireEvent.change(screen.getByRole('combobox', { name: 'Camera' }), { target: { value: 'usb' } });
        const call = screen.getByRole('button', { name: 'Call Ana' });
        expect(call).toBeDisabled();
        const usb = track('video', 'usb');
        await act(async () => pending.resolve(new PreviewStream([usb])));
        expect(screen.getByRole('combobox', { name: 'Camera' })).toHaveDisplayValue('USB camera');
        const preview = screen.getByRole('dialog').querySelector('video')?.srcObject;
        await act(async () => {
            fireEvent.click(call);
        });
        const passed = start.mock.calls[0]?.[1];
        expect(passed).toBe(preview);
        expect(passed?.getTracks()).toEqual([stream.getAudioTracks()[0], usb]);
        expect(usb.stop).not.toHaveBeenCalled();
    });

    it('asks when only the camera is permitted and applies microphone, speaker and headphone choices', async () => {
        const query = vi.fn().mockResolvedValueOnce({ state: 'granted' }).mockResolvedValueOnce({ state: 'prompt' });
        const { getUserMedia } = openSheet('Ana', { query });
        const allow = await screen.findByRole('button', { name: 'Allow camera and microphone' });
        expect(getUserMedia).not.toHaveBeenCalled();
        fireEvent.click(allow);
        await screen.findByText('You · mirrored');
        fireEvent.change(screen.getByRole('combobox', { name: 'Speakers' }), { target: { value: 'out' } });
        const mic = screen.getByRole('combobox', { name: 'Microphone' });
        getUserMedia.mockResolvedValue(new PreviewStream([track('audio', 'piano')]));
        fireEvent.change(mic, { target: { value: 'piano' } });
        await screen.findByText('You · mirrored');
        expect(mic).toHaveDisplayValue('Piano mic');
        fireEvent.click(screen.getByRole('checkbox', { name: "I'm wearing headphones" }));
        await screen.findByText('You · mirrored');
        expect(getUserMedia).toHaveBeenLastCalledWith({
            audio: expect.objectContaining({ deviceId: { exact: 'piano' }, echoCancellation: false }),
            video: false,
        });
        expect(loadMediaPreferences()).toMatchObject({ headphones: true, microphoneId: 'piano', speakerId: 'out' });
    });

    it('cancels a pending start through the provider and closes only once', async () => {
        const { start, end, onClose } = openSheet();
        fireEvent.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        await screen.findByText('You · mirrored');
        const pending = Promise.withResolvers<void>();
        start.mockReturnValueOnce(pending.promise);
        fireEvent.click(screen.getByRole('button', { name: 'Call Ana' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(end).toHaveBeenCalledOnce();
        await act(async () => pending.resolve());
        expect(onClose).toHaveBeenCalledOnce();
    });
});

describe('StartCallSheet media errors', () => {
    it.each([
        ['NotAllowedError', 'Your browser is blocking the camera. Allow it in the site settings, then try again.'],
        ['NotFoundError', 'No camera or microphone found. Connect one, then try again.'],
        ['NotReadableError', 'Another app is using your camera or microphone. Close it, then try again.'],
    ])('shows the %s message, keeps Call Ana disabled and retries on Try again', async (errorName, message) => {
        const { getUserMedia } = openSheet();
        getUserMedia.mockRejectedValueOnce(new DOMException('failed', errorName));
        fireEvent.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        expect(await screen.findByText(message)).toBeVisible();
        expect(screen.queryByText('Allow your camera and microphone to start the call.')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Call Ana' })).toBeDisabled();

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('You · mirrored')).toBeVisible();
        expect(screen.queryByText(message)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Call Ana' })).toBeEnabled();
    });
});
