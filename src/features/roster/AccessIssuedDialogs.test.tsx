import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SetupCardDialog } from '@/features/roster/AccessIssuedDialogs';
import { setupCardMessage } from '@/features/roster/setupCardMessage';

describe('setupCardMessage', () => {
    const card = { displayName: 'Leo Martin', loginCode: 'K7QM-2HXP-9RTD', username: null };
    const origin = 'https://studio.example';

    it('gives a new student the teacher’s name and the exact code from the card', () => {
        expect(setupCardMessage({ card, teacherName: 'Ms. Davis', origin })).toEqual({
            subject: 'Your Cleffy setup card',
            body: [
                'Hi Leo Martin,',
                'Ms. Davis set up a Cleffy account for you.',
                '1. Go to https://studio.example/student/claim',
                '2. Type this setup code: K7QM-2HXP-9RTD',
                '3. Choose a username and a password.',
                'The code works once.',
            ].join('\n'),
        });
    });

    it('includes the existing username before the steps on a reset card', () => {
        const resetCard = { displayName: 'Zoë & Sam', loginCode: 'R3TN-7WHA-6XQP', username: 'duet42' };

        expect(setupCardMessage({ card: resetCard, teacherName: 'Mr. Li', origin: 'http://localhost:5173' })).toEqual({
            subject: 'Your Cleffy setup card',
            body: [
                'Hi Zoë & Sam,',
                'Mr. Li set up a Cleffy account for you.',
                'Your username: duet42',
                '1. Go to http://localhost:5173/student/claim',
                '2. Type this setup code: R3TN-7WHA-6XQP',
                '3. Choose a username and a password.',
                'The code works once.',
            ].join('\n'),
        });
    });

    it('goes straight to the steps when the teacher has no display name', () => {
        const { body } = setupCardMessage({ card, teacherName: undefined, origin });

        expect(body.split('\n').slice(0, 2)).toEqual([
            'Hi Leo Martin,',
            '1. Go to https://studio.example/student/claim',
        ]);
    });
});

describe('SetupCardDialog', () => {
    const card = { displayName: 'Leo Martin', loginCode: 'K7QM-2HXP-9RTD', username: 'leo7' };
    const message = setupCardMessage({ card, teacherName: 'Ms. Davis', origin: window.location.origin });

    const renderDialog = (onClose = vi.fn()) => {
        render(<SetupCardDialog card={card} teacherName="Ms. Davis" onClose={onClose} />);
        return screen.findByRole('dialog', { name: 'Setup card' });
    };

    const stubShare = (share: Navigator['share']) =>
        Object.defineProperty(navigator, 'share', { value: share, configurable: true });

    afterEach(() => {
        cleanup();
        Reflect.deleteProperty(navigator, 'share');
        vi.restoreAllMocks();
    });

    it('offers Done, Email, Text and Share in place of Print card', async () => {
        stubShare(vi.fn());
        const dialog = await renderDialog();

        expect(within(dialog).getByText(/^Send this to your student now, or write it down\./)).toBeInTheDocument();
        expect(within(dialog).queryByText(/Print this now/)).not.toBeInTheDocument();
        expect(within(dialog).queryByRole('button', { name: 'Print card' })).not.toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Done' })).toBeInTheDocument();
        expect(within(dialog).getByRole('link', { name: 'Email' })).toBeInTheDocument();
        expect(within(dialog).getByRole('link', { name: 'Text' })).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Share' })).toBeInTheDocument();
        expect(within(dialog).queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument();
    });

    it('opens mail and messages with the same message as the card, no recipient', async () => {
        const dialog = await renderDialog();

        const mailto = new URL(within(dialog).getByRole('link', { name: 'Email' }).getAttribute('href')!);
        expect(mailto.protocol).toBe('mailto:');
        expect(mailto.pathname).toBe('');
        expect(mailto.searchParams.get('subject')).toBe(message.subject);
        expect(mailto.searchParams.get('body')).toBe(message.body);

        const sms = within(dialog).getByRole('link', { name: 'Text' }).getAttribute('href')!;
        expect(sms.startsWith('sms:?&body=')).toBe(true);
        expect(decodeURIComponent(sms.slice('sms:?&body='.length))).toBe(message.body);
        expect(message.body).toContain(card.loginCode);
        expect(sms).not.toContain('/student/claim?');
    });

    it('shares the message, and a dismissed share sheet shows nothing and keeps the dialog open', async () => {
        const user = userEvent.setup();
        const share = vi.fn().mockRejectedValue(new DOMException('dismissed', 'AbortError'));
        stubShare(share);
        const onClose = vi.fn();
        const dialog = await renderDialog(onClose);

        await user.click(within(dialog).getByRole('button', { name: 'Share' }));

        expect(share).toHaveBeenCalledWith({ title: message.subject, text: message.body });
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog', { name: 'Setup card' })).toBeInTheDocument();
        expect(within(dialog).queryByText(/Could not/)).not.toBeInTheDocument();
    });

    it('copies the message when the device has no share sheet', async () => {
        const user = userEvent.setup();
        const dialog = await renderDialog();

        await user.click(within(dialog).getByRole('button', { name: 'Copy' }));

        expect(await navigator.clipboard.readText()).toBe(message.body);
        expect(within(dialog).getByRole('button', { name: 'Copied' })).toBeInTheDocument();
    });

    it('asks the teacher to write the code down when the clipboard write fails', async () => {
        const user = userEvent.setup();
        vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
        const dialog = await renderDialog();

        await user.click(within(dialog).getByRole('button', { name: 'Copy' }));

        expect(await within(dialog).findByText('Could not copy. Write the code down instead.')).toBeInTheDocument();
        expect(within(dialog).getByRole('button', { name: 'Copy' })).toBeInTheDocument();
    });
});
