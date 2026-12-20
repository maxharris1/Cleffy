import { afterEach, describe, expect, it, vi } from 'vitest';

import { savePendingPlan, takePendingPlan } from '@/features/marketing/pendingPlan';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('pending plan', () => {
    it('returns the last selection only once', () => {
        savePendingPlan('personal');
        savePendingPlan('teacher');
        expect(takePendingPlan()).toBe('teacher');
        expect(takePendingPlan()).toBeNull();
    });

    it('a Free choice clears an earlier paid choice', () => {
        savePendingPlan('academy');
        savePendingPlan('free');
        expect(takePendingPlan()).toBeNull();
    });

    it('discards a selection older than 24 hours', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        savePendingPlan('academy');
        vi.setSystemTime(Date.now() + 86_400_001);
        expect(takePendingPlan()).toBeNull();
    });

    it.each(['', 'garbage', 'null', '{"tier":"academy"}', JSON.stringify({ tier: 'free', at: Date.now() })])(
        'clears invalid storage (%s)',
        (raw) => {
            localStorage.setItem('cleffy.pendingPlan', raw);
            expect(takePendingPlan()).toBeNull();
            expect(localStorage.getItem('cleffy.pendingPlan')).toBeNull();
        },
    );

    it('allows navigation when storage is unavailable', () => {
        vi.stubGlobal('localStorage', undefined);
        savePendingPlan('personal');
        expect(takePendingPlan()).toBeNull();
    });
});
