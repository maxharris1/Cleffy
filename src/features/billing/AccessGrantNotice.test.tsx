import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccessGrantNotice } from '@/features/billing/AccessGrantNotice';
import { formatShortPlanDate } from '@/features/billing/planStatus';
import type { Entitlements } from '@/types/database';
import { dialogPanelModule } from '@/ui/lazyPrimitives';

const leftovers = vi.hoisted(() => ({
    count: vi.fn(async (_userId: string) => ({ activeScores: 3, archivedScores: 24, students: 6 })),
}));
vi.mock('@/features/billing/endedGrantCounts', () => ({ countEndedGrantLeftovers: leftovers.count }));

const june = (day: number, hour = 12) => new Date(2027, 5, day, hour);
const endsAt = june(15).toISOString();
const grant: Entitlements = {
    user_id: 'teacher',
    tier: 'teacher',
    source: 'grant',
    status: 'granted',
    current_period_end: endsAt,
    limits: { cloud_scores: -1, omr_runs: -1, vision_reads: -1, smart_imports: -1, pdf_exports: -1, students: -1 },
};
const props = { userId: grant.user_id, entitlements: grant, loading: false, onKeepPlan: vi.fn() };
const notice = () => screen.queryByRole('status');
const dismiss = () => fireEvent.click(screen.getByRole('button', { name: 'Not now' }));

describe('AccessGrantNotice', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(june(5));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        localStorage.clear();
    });

    it('is hidden at 15 days and shows the short end date and pricing action at 14 days', () => {
        vi.setSystemTime(new Date(2027, 4, 31, 12));
        render(<AccessGrantNotice {...props} />);
        expect(notice()).toBeNull();

        act(() => {
            vi.advanceTimersByTime(86_400_000);
        });
        expect(notice()).toHaveTextContent(
            `Your free Teacher access ends ${formatShortPlanDate(endsAt)}. Keep your student roster and unlimited scores by choosing a plan.`,
        );
        fireEvent.click(screen.getByRole('button', { name: 'Keep Teacher' }));
        expect(props.onKeepPlan).toHaveBeenCalledOnce();
    });

    it('persists Not now at 10 days through 4 days and shows again at 3 days', () => {
        const first = render(<AccessGrantNotice {...props} />);
        dismiss();
        expect(notice()).toBeNull();
        first.unmount();

        vi.setSystemTime(june(11));
        const later = render(<AccessGrantNotice {...props} />);
        expect(notice()).toBeNull();
        later.unmount();

        vi.setSystemTime(june(12));
        render(<AccessGrantNotice {...props} />);
        expect(notice()).toBeVisible();
    });

    it('persists Not now at 3 days only until local midnight', () => {
        vi.setSystemTime(june(12));
        const first = render(<AccessGrantNotice {...props} />);
        dismiss();
        expect(notice()).toBeNull();
        first.unmount();

        vi.setSystemTime(june(12, 23));
        render(<AccessGrantNotice {...props} />);
        expect(notice()).toBeNull();
        act(() => {
            vi.advanceTimersByTime(3_600_000);
        });
        expect(notice()).toBeVisible();
    });

    it('uses the day of the click when the page stays open overnight', () => {
        vi.setSystemTime(june(12, 23));
        const first = render(<AccessGrantNotice {...props} />);
        act(() => {
            vi.advanceTimersByTime(2 * 3_600_000);
        });
        dismiss();
        first.unmount();

        render(<AccessGrantNotice {...props} />);
        expect(notice()).toBeNull();
    });

    it('keeps dismissals separate by account and end date', () => {
        const { rerender } = render(<AccessGrantNotice {...props} />);
        dismiss();
        rerender(<AccessGrantNotice {...props} userId="other" entitlements={{ ...grant, user_id: 'other' }} />);
        expect(notice()).toBeVisible();
        rerender(
            <AccessGrantNotice {...props} entitlements={{ ...grant, current_period_end: june(16).toISOString() }} />,
        );
        expect(notice()).toBeVisible();
        rerender(<AccessGrantNotice {...props} />);
        expect(notice()).toBeNull();
    });

    it('still dismisses for this visit with storage disabled', () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('disabled');
        });
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('disabled');
        });
        render(<AccessGrantNotice {...props} />);
        dismiss();
        expect(notice()).toBeNull();
    });

    it('hides while loading or without entitlements and disappears after choosing a plan', () => {
        const { rerender } = render(<AccessGrantNotice {...props} loading />);
        expect(notice()).toBeNull();
        rerender(<AccessGrantNotice {...props} entitlements={null} />);
        expect(notice()).toBeNull();
        rerender(<AccessGrantNotice {...props} />);
        expect(notice()).toBeVisible();
        rerender(<AccessGrantNotice {...props} entitlements={{ ...grant, source: 'subscription' }} />);
        expect(notice()).toBeNull();
    });

    it.each([
        { tier: 'student' },
        { user_id: 'previous-account' },
        { source: 'none' },
        { current_period_end: null },
        { current_period_end: june(5).toISOString() },
    ] as const)('hides for %o', (change) => {
        render(<AccessGrantNotice {...props} entitlements={{ ...grant, ...change }} />);
        expect(notice()).toBeNull();
    });
});

describe('AccessGrantNotice when free access has ended', () => {
    const ended: Entitlements = {
        user_id: 'teacher',
        tier: 'free',
        source: 'none',
        status: 'none',
        current_period_end: null,
        access_grant: {
            tier: 'teacher',
            starts_at: '2026-06-01T00:00:00Z',
            ends_at: '2026-12-01T00:00:00Z',
            state: 'ended',
        },
        limits: { cloud_scores: 3, omr_runs: 0, vision_reads: 0, smart_imports: 0, pdf_exports: 10, students: 0 },
    };
    const endedProps = { ...props, entitlements: ended, teacherName: 'Ana Lima' };
    const dialog = () => screen.queryByRole('dialog', { name: 'Your free Teacher access has ended' });

    beforeAll(async () => {
        await dialogPanelModule.load();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        leftovers.count.mockClear();
        localStorage.clear();
    });

    it('shows the mockup copy once, and not again for that grant after Stay on Free', async () => {
        const onKeepPlan = vi.fn();
        const first = render(<AccessGrantNotice {...endedProps} onKeepPlan={onKeepPlan} />);
        const shown = await screen.findByRole('dialog', { name: 'Your free Teacher access has ended' });
        expect(shown).toHaveTextContent('Your free Teacher access has ended');
        expect(shown).toHaveTextContent("Thanks for trying Cleffy, Ana. You're on Free now, and nothing was charged.");
        expect(
            await screen.findByText(
                'Your 3 most recent scores stay active. The other 24 are archived: you can still open and export them.',
            ),
        ).toBeVisible();
        expect(
            screen.getByText(
                "Your 6 students stay linked and keep what you've shared. Adding new students needs Teacher.",
            ),
        ).toBeVisible();
        expect(screen.getAllByRole('dialog')).toHaveLength(1);
        expect(leftovers.count).toHaveBeenCalledWith('teacher');

        fireEvent.click(screen.getByRole('button', { name: 'Stay on Free' }));
        expect(dialog()).toBeNull();
        expect(onKeepPlan).not.toHaveBeenCalled();
        first.unmount();

        render(<AccessGrantNotice {...endedProps} />);
        expect(dialog()).toBeNull();
    });

    it('shows once on reopening Cleffy even when the dialog was closed without a choice', async () => {
        const first = render(<AccessGrantNotice {...endedProps} />);
        expect(await screen.findByRole('dialog')).toBeVisible();
        await act(async () => undefined);
        expect(dialog()).toBeVisible();
        first.unmount();

        render(<AccessGrantNotice {...endedProps} />);
        await act(async () => undefined);
        expect(screen.queryAllByRole('dialog')).toHaveLength(0);
        expect(leftovers.count).toHaveBeenCalledOnce();
    });

    it('opens pricing from Choose a plan and does not show again', async () => {
        const onKeepPlan = vi.fn();
        const first = render(<AccessGrantNotice {...endedProps} onKeepPlan={onKeepPlan} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Choose a plan' }));
        expect(onKeepPlan).toHaveBeenCalledOnce();
        expect(dialog()).toBeNull();
        first.unmount();

        render(<AccessGrantNotice {...endedProps} />);
        expect(dialog()).toBeNull();
    });

    it('shows again for another account or a later grant', async () => {
        localStorage.setItem(
            `cleffy:grant-ended:teacher:${ended.access_grant!.starts_at}:${ended.access_grant!.ends_at}`,
            '1',
        );
        const { rerender } = render(<AccessGrantNotice {...endedProps} />);
        expect(dialog()).toBeNull();

        rerender(<AccessGrantNotice {...endedProps} userId="other" entitlements={{ ...ended, user_id: 'other' }} />);
        expect(await screen.findByRole('dialog')).toBeVisible();

        const later = { ...ended.access_grant!, starts_at: '2027-01-01T00:00:00Z', ends_at: '2027-04-01T00:00:00Z' };
        rerender(<AccessGrantNotice {...endedProps} entitlements={{ ...ended, access_grant: later }} />);
        expect(await screen.findByRole('dialog')).toBeVisible();
    });

    it('drops the name, the archived sentence and the student bullet when they do not apply', async () => {
        leftovers.count.mockResolvedValueOnce({ activeScores: 1, archivedScores: 0, students: 0 });
        render(<AccessGrantNotice {...endedProps} teacherName="  " />);
        const shown = await screen.findByRole('dialog');
        expect(shown).toHaveTextContent("Thanks for trying Cleffy. You're on Free now, and nothing was charged.");
        expect(await screen.findByText('Your 1 most recent score stays active.')).toBeVisible();
        expect(screen.getAllByRole('listitem')).toHaveLength(1);
    });

    it('counts over-limit scores the hourly job has not archived yet as archived', async () => {
        leftovers.count.mockResolvedValueOnce({ activeScores: 5, archivedScores: 0, students: 1 });
        render(<AccessGrantNotice {...endedProps} />);
        expect(
            await screen.findByText(
                'Your 3 most recent scores stay active. The other 2 are archived: you can still open and export them.',
            ),
        ).toBeVisible();
        expect(
            screen.getByText(
                "Your 1 student stays linked and keeps what you've shared. Adding new students needs Teacher.",
            ),
        ).toBeVisible();
    });

    it('still shows title and actions without bullets when the counts fail', async () => {
        leftovers.count.mockRejectedValueOnce(new Error('offline'));
        render(<AccessGrantNotice {...endedProps} />);
        expect(await screen.findByRole('button', { name: 'Stay on Free' })).toBeVisible();
        await act(async () => undefined);
        expect(screen.queryByRole('list')).toBeNull();
    });

    it('dismisses for this visit with storage disabled', async () => {
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('disabled');
        });
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('disabled');
        });
        render(<AccessGrantNotice {...endedProps} />);
        fireEvent.click(await screen.findByRole('button', { name: 'Stay on Free' }));
        expect(dialog()).toBeNull();
    });

    it.each([
        { name: 'loading', change: { loading: true } },
        { name: 'no entitlements', change: { entitlements: null } },
        { name: 'another account', change: { entitlements: { ...ended, user_id: 'previous-account' } } },
        { name: 'a paid tier', change: { entitlements: { ...ended, tier: 'teacher', source: 'subscription' } } },
        { name: 'a student', change: { entitlements: { ...ended, tier: 'student' } } },
        { name: 'no grant', change: { entitlements: { ...ended, access_grant: null } } },
        {
            name: 'a waiting grant',
            change: { entitlements: { ...ended, access_grant: { ...ended.access_grant!, state: 'waiting' } } },
        },
    ] as const)('stays hidden with $name', async ({ change }) => {
        render(<AccessGrantNotice {...endedProps} {...(change as Partial<typeof endedProps>)} />);
        await act(async () => undefined);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(leftovers.count).not.toHaveBeenCalled();
    });
});
