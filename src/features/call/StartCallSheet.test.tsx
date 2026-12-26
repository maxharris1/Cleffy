import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LessonCallButton } from '@/features/call/LessonCallButton';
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

function stubPreview(permissions?: Pick<Permissions, 'query'>) {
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
    return { stream, getUserMedia };
}

function openSheet(studentName = 'Ana Lopez', permissions?: Pick<Permissions, 'query'>) {
    const { stream, getUserMedia } = stubPreview(permissions);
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

describe('StartCallSheet for a student', () => {
    function renderInvitation(teacherName: string | null, permissions?: Pick<Permissions, 'query'>) {
        const user = userEvent.setup();
        const { stream, getUserMedia } = stubPreview(permissions);
        const join = vi.fn(IDLE_LESSON_CALL_CONTEXT.join);
        const leave = vi.fn();
        const call = { ...IDLE_LESSON_CALL_CONTEXT.call, join, leave, teacherInCall: true };
        render(
            <LessonCallContext.Provider value={{ ...IDLE_LESSON_CALL_CONTEXT, call, join, leave }}>
                <LessonCallButton
                    entry={{ seat: 'student', running: false, remoteName: teacherName, call }}
                    studentName={null}
                />
            </LessonCallContext.Provider>,
        );
        const opener = screen.getByRole('button', { name: 'Join call' });
        return { user, opener, join, leave, stream, getUserMedia };
    }

    it("shows Join Ana's call, focuses Join call and returns focus to the opener on Escape", async () => {
        const { user, opener, stream, join } = renderInvitation('  Ana Silva ', {
            query: vi.fn().mockResolvedValue({ state: 'granted' }),
        });
        await user.click(opener);
        const dialog = await screen.findByRole('dialog', { name: "Join Ana's call" });
        expect(within(dialog).getByRole('heading', { name: "Join Ana's call" })).toBeVisible();
        expect(dialog.querySelector('fieldset')).toBeNull();
        expect(within(dialog).queryByText(/Only .* sees Join call/)).not.toBeInTheDocument();
        const primary = within(dialog).getByRole('button', { name: 'Join call' });
        await waitFor(() => expect(primary).toHaveFocus());
        await user.keyboard('{Escape}');
        expect(dialog).not.toBeInTheDocument();
        await waitFor(() => expect(opener).toHaveFocus());
        expect(join).not.toHaveBeenCalled();
        for (const item of stream.getTracks()) expect(item.stop).toHaveBeenCalledOnce();
    });

    it('keeps focus on Cancel if the student moves there while the preview loads', async () => {
        const { user, opener, getUserMedia, stream } = renderInvitation('Ana');
        const pending = Promise.withResolvers<PreviewStream>();
        getUserMedia.mockReturnValueOnce(pending.promise);
        await user.click(opener);
        await user.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        const cancel = screen.getByRole('button', { name: 'Cancel' });
        cancel.focus();
        await act(async () => pending.resolve(stream));
        expect(cancel).toHaveFocus();
    });

    it('leaves a pending join on Escape', async () => {
        const { user, opener, join, leave } = renderInvitation('Ana');
        const pending = Promise.withResolvers<void>();
        join.mockReturnValueOnce(pending.promise);
        await user.click(opener);
        await user.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        await user.keyboard('{Enter}');
        expect(screen.getByRole('button', { name: 'Joining…' })).toBeDisabled();
        await user.keyboard('{Escape}');
        expect(leave).toHaveBeenCalledOnce();
        await act(async () => pending.resolve());
        expect(opener).toHaveFocus();
    });

    it('waits for confirmation and hands the live preview to join once', async () => {
        const { user, opener, stream, join, getUserMedia } = renderInvitation(null);
        await user.click(opener);
        const dialog = await screen.findByRole('dialog', { name: "Join your teacher's call" });
        const primary = within(dialog).getByRole('button', { name: 'Join call' });
        expect(primary).toBeDisabled();
        await user.click(await screen.findByRole('button', { name: 'Allow camera and microphone' }));
        await waitFor(() => expect(primary).toHaveFocus());
        expect(join).not.toHaveBeenCalled();
        await user.keyboard('{Enter}');
        expect(join).toHaveBeenCalledExactlyOnceWith(stream);
        expect(join.mock.calls[0]?.[0]).toBe(stream);
        expect(getUserMedia).toHaveBeenCalledOnce();
        expect(dialog).not.toBeInTheDocument();
        for (const item of stream.getTracks()) expect(item.stop).not.toHaveBeenCalled();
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

    it.each([
        ['camera and microphone', ['denied', 'denied']],
        ['camera only', ['denied', 'granted']],
        ['microphone only', ['granted', 'denied']],
    ])('says the browser is blocking as soon as the sheet opens with %s already denied', async (_, states) => {
        const query = vi.fn(async ({ name }: PermissionDescriptor) => ({ state: states[name === 'camera' ? 0 : 1] }));
        const { stream, getUserMedia } = stubPreview({ query } as unknown as Pick<Permissions, 'query'>);
        getUserMedia.mockRejectedValueOnce(new DOMException('failed', 'NotAllowedError'));
        render(<StartCallSheet rosterId="roster-1" studentName="Ana Lopez" onClose={vi.fn()} />);

        expect(await screen.findByRole('alert')).toHaveTextContent(
            'Your browser is blocking the camera. Allow it in the site settings, then try again.',
        );
        expect(screen.queryByRole('button', { name: 'Allow camera and microphone' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(await screen.findByText('You · mirrored')).toBeVisible();
        await vi.waitFor(() => expect(screen.getByRole('dialog').querySelector('video')?.srcObject).toBe(stream));
    });

    it('never clips the blocked message on open or after Try again and keeps the live preview proportions', async () => {
        const { getUserMedia } = openSheet('Ana', { query: vi.fn().mockResolvedValue({ state: 'denied' }) });
        const denied = new DOMException('failed', 'NotAllowedError');
        getUserMedia.mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);

        const expectBlocked = async () => {
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent('Your browser is blocking the camera.');
            expect(alert.closest('.overflow-hidden')).toBeNull();
            expect(screen.getByRole('button', { name: 'Call Ana' })).toBeDisabled();
            for (const picker of screen.getAllByRole('combobox')) expect(picker).toBeDisabled();
        };

        await expectBlocked();
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(screen.getByRole('status')).toHaveTextContent('Loading devices…');
        await expectBlocked();
        expect(getUserMedia).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        const preview = (await screen.findByText('You · mirrored')).parentElement;
        expect(preview).toHaveClass('aspect-[472/222]', 'min-h-40', 'overflow-hidden');
        expect(screen.getByRole('button', { name: 'Call Ana' })).toBeEnabled();
    });
});
