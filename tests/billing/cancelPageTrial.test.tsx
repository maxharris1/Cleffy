import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { confirmCancel, peekCancel } from '@/features/billing/cancelApi';
import { CancelPage } from '@/features/billing/CancelPage';

vi.mock('@/features/billing/cancelApi', () => ({ peekCancel: vi.fn(), confirmCancel: vi.fn() }));

const renderTrial = (periodEnd: string | null, alreadyCancelling = false) => {
    vi.mocked(peekCancel).mockResolvedValue({
        email: null,
        plan: 'Teacher',
        status: 'trialing',
        periodEnd,
        alreadyCancelling,
        refundEligible: true,
    });
    render(
        <MemoryRouter initialEntries={['/cancel?token=trial-link']}>
            <CancelPage />
        </MemoryRouter>,
    );
};

describe('Cancel trial', () => {
    afterEach(cleanup);

    it('cancels without a refund and confirms the date the account moves to Free', async () => {
        const user = userEvent.setup();
        const endsAt = '2026-11-03T12:00:00Z';
        const date = new Date(endsAt).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' });
        vi.mocked(confirmCancel).mockResolvedValue({
            cancelled: true,
            cancelledAt: '2026-10-29T12:00:00Z',
            endsAt,
            refundRequested: false,
            refundRequestFailed: false,
        });
        renderTrial(endsAt);

        expect(
            await screen.findByText(
                `Free trial until ${date}. Cancel now and nothing will be charged. Your account returns to Free on ${date}.`,
            ),
        ).toBeInTheDocument();
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
        expect(screen.queryByText(/refund/i)).not.toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Cancel now' }));

        expect(confirmCancel).toHaveBeenCalledWith('trial-link', false);
        expect(await screen.findByText(/Cancelled .*\. You won’t be charged\.$/)).toBeInTheDocument();
        expect(screen.getByText(`Your account moves to Free on ${date}.`)).toBeInTheDocument();
    });

    it('still explains the move to Free when the trial is already set to end', async () => {
        renderTrial('2026-11-03T12:00:00Z', true);

        expect(
            await screen.findByText(/already set to end. Nothing will be charged. Your account returns to Free on/),
        ).toBeInTheDocument();
        expect(screen.queryByText(/refund/i)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Confirm cancellation' })).toBeInTheDocument();
    });

    it('omits the date if the trial end is unavailable', async () => {
        renderTrial(null);
        expect(await screen.findByText('Free trial. Cancel now and nothing will be charged.')).toBeInTheDocument();
    });
});
