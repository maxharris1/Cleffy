import type { BillingTier } from '@/types/database';

export type PendingPlan = Exclude<BillingTier, 'free'>;

const KEY = 'cleffy.pendingPlan';
const DAY_MS = 24 * 60 * 60 * 1000;

export const savePendingPlan = (tier: BillingTier) => {
    try {
        if (tier === 'free') {
            localStorage.removeItem(KEY);
        } else {
            localStorage.setItem(KEY, JSON.stringify({ tier, at: Date.now() }));
        }
    } catch {
        return;
    }
};

export const takePendingPlan = (): PendingPlan | null => {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw === null) return null;
        localStorage.removeItem(KEY);
        const { tier, at } = JSON.parse(raw);
        if (!Number.isFinite(at)) return null;
        const age = Date.now() - at;
        if (age < 0 || age > DAY_MS) return null;
        return tier === 'personal' || tier === 'teacher' || tier === 'academy' ? tier : null;
    } catch {
        return null;
    }
};
