import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccessGrantNotice } from '@/features/billing/AccessGrantNotice';
import { formatShortPlanDate } from '@/features/billing/planStatus';
import type { Entitlements } from '@/types/database';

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
