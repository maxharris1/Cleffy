import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GiftPage } from '@/features/billing/GiftPage';
import type { GiftPreview } from '@/features/billing/giftApi';

const previewGift = vi.hoisted(() => vi.fn<(token: string) => Promise<GiftPreview>>());

vi.mock('@/features/billing/giftApi', () => ({
    previewGift: (token: string) => previewGift(token),
}));

const TOKEN = 'not-a-real-token';
const NOTE = 'Not you? Ask Max for a new link by replying to his message.';
const PRICE_OR_CARD = /[$€£]\s*\d|\/month|card/i;

const renderGift = (hash = `#${TOKEN}`) =>
    render(
        <MemoryRouter initialEntries={[`/gift${hash}`]}>
            <Routes>
                <Route path="/gift" element={<GiftPage />} />
                <Route path="/login" element={<p>login page</p>} />
            </Routes>
        </MemoryRouter>,
    );

const expectDeadScreen = async (title: string) => {
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.getByText(NOTE)).toBeVisible();
    expect(document.body.textContent).not.toMatch(PRICE_OR_CARD);
};

beforeEach(() => {
    previewGift.mockResolvedValue({ kind: 'dead', state: 'invalid' });
});

afterEach(() => {
    cleanup();
    previewGift.mockReset();
});

describe('GiftPage', () => {
    it.each(['invalid', 'revoked'] as const)('shows the no-longer-active screen for a %s invite', async (state) => {
        previewGift.mockResolvedValue({ kind: 'dead', state });
        renderGift();
        await expectDeadScreen('This invite is no longer active.');
        expect(previewGift).toHaveBeenCalledWith(TOKEN);
    });

    it('sends Sign in to /login', async () => {
        renderGift();
        await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
        expect(await screen.findByText('login page')).toBeVisible();
    });

    it.each(['', '#', '#short'])(
        'treats the fragment %j as an invalid invite without asking the server',
        async (hash) => {
            renderGift(hash);
            await expectDeadScreen('This invite is no longer active.');
            expect(previewGift).not.toHaveBeenCalled();
        },
    );

    it('explains a used invite', async () => {
        previewGift.mockResolvedValue({ kind: 'dead', state: 'used' });
        renderGift();
        await expectDeadScreen('This invite has already been used');
        expect(
            screen.getByText('If you set up your account with it, sign in and your free access is there.'),
        ).toBeVisible();
    });

    it('shows an expired invite with no extra line', async () => {
        previewGift.mockResolvedValue({ kind: 'dead', state: 'expired' });
        renderGift();
        await expectDeadScreen('This invite has expired.');
        expect(screen.queryByText(/sign in and your free access/)).toBeNull();
    });

    it.each([{ kind: 'failed' }, { kind: 'rate_limited', retryAfterSec: 30 }] satisfies GiftPreview[])(
        'shows the error text when the preview is $kind',
        async (preview) => {
            previewGift.mockResolvedValue(preview);
            renderGift();
            expect(await screen.findByText('Could not open this invite. Try again in a moment.')).toBeVisible();
            expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
        },
    );

    it('shows the loading line while the preview is pending', () => {
        previewGift.mockReturnValue(new Promise(() => {}));
        renderGift();
        expect(screen.getByText('Opening your invite…')).toBeVisible();
    });

    it('shows the gift header for a valid Teacher invite', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'teacher', days: 180, email: null });
        renderGift();
        expect(await screen.findByRole('heading', { level: 1, name: '6 months of Teacher, free' })).toBeVisible();
        expect(screen.getByText('From Max')).toBeVisible();
        expect(screen.getByText('Unlimited scores, a student roster, and live marking. No card needed.')).toBeVisible();
    });

    it('names a Personal grant and a length in days', async () => {
        previewGift.mockResolvedValue({ kind: 'valid', tier: 'personal', days: 45, email: null });
        renderGift();
        expect(await screen.findByRole('heading', { level: 1, name: '45 days of Personal, free' })).toBeVisible();
    });

    describe('when the fragment changes in the same tab', () => {
        const VALID_TOKEN = 'qa-free-access-invite';
        const VALID_TITLE = '6 months of Teacher, free';

        const renderRouter = () => {
            const router = createMemoryRouter([{ path: '/gift', element: <GiftPage /> }], {
                initialEntries: [`/gift#${TOKEN}`],
            });
            render(<RouterProvider router={router} />);
            return router;
        };

        beforeEach(() => {
            previewGift.mockImplementation((token) =>
                Promise.resolve(
                    token === VALID_TOKEN
                        ? { kind: 'valid', tier: 'teacher', days: 180, email: null }
                        : { kind: 'dead', state: 'invalid' },
                ),
            );
        });

        it('previews the new invite instead of keeping the old rejection', async () => {
            const router = renderRouter();
            await expectDeadScreen('This invite is no longer active.');

            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));

            expect(await screen.findByRole('heading', { level: 1, name: VALID_TITLE })).toBeVisible();
            expect(previewGift).toHaveBeenLastCalledWith(VALID_TOKEN);
        });

        it('shows the old rejection again after Back from a valid invite', async () => {
            const router = renderRouter();
            await expectDeadScreen('This invite is no longer active.');
            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));
            await screen.findByRole('heading', { level: 1, name: VALID_TITLE });

            await act(() => router.navigate(-1));

            await expectDeadScreen('This invite is no longer active.');
            expect(screen.queryByRole('heading', { level: 1, name: VALID_TITLE })).toBeNull();
        });

        it('drops a valid invite when the fragment is cleared', async () => {
            const router = renderRouter();
            await act(() => router.navigate(`/gift#${VALID_TOKEN}`));
            await screen.findByRole('heading', { level: 1, name: VALID_TITLE });
            const calls = previewGift.mock.calls.length;

            await act(() => router.navigate('/gift'));

            await expectDeadScreen('This invite is no longer active.');
            expect(previewGift).toHaveBeenCalledTimes(calls);
        });
    });
});
