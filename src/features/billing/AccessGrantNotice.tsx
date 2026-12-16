import { useEffect, useState } from 'react';

import { formatShortPlanDate, grantDaysLeft, planPeriodOf } from '@/features/billing/planStatus';
import { PLAN_LABELS } from '@/features/billing/pricing';
import { localDateString } from '@/features/viewer/history/snapshotTypes';
import type { Entitlements } from '@/types/database';
import { Button } from '@/ui/Button';

type Dismissal = { until: 'window' } | { until: 'day'; day: string };

const DAILY_REMINDER_DAYS = 3;

const readDismissal = (key: string): Dismissal | null => {
    try {
        return JSON.parse(localStorage.getItem(key) ?? 'null');
    } catch {
        return null;
    }
};

const endingSoonVisible = (daysLeft: number, dismissal: Dismissal | null, today: string) => {
    if (!(daysLeft > 0 && daysLeft <= 14)) return false;
    if (dismissal?.until === 'window') return daysLeft <= DAILY_REMINDER_DAYS;
    return dismissal?.until !== 'day' || dismissal.day !== today;
};

type NoticeProps = {
    userId: string;
    entitlements: Entitlements | null;
    loading: boolean;
    onKeepPlan: () => void;
};

export const AccessGrantNotice = ({ userId, entitlements, loading, onKeepPlan }: NoticeProps) => {
    const period = planPeriodOf(entitlements);
    if (loading || entitlements?.user_id !== userId || period?.kind !== 'grant') return null;

    const storageKey = `cleffy:grant-banner:${userId}:${period.endsAt}`;
    return (
        <EndingSoonBanner
            key={storageKey}
            storageKey={storageKey}
            endsAt={period.endsAt}
            plan={PLAN_LABELS[entitlements.access_grant?.tier ?? entitlements.tier]}
            onKeepPlan={onKeepPlan}
        />
    );
};

type BannerProps = {
    storageKey: string;
    endsAt: string;
    plan: string;
    onKeepPlan: () => void;
};

const EndingSoonBanner = ({ storageKey, endsAt, plan, onKeepPlan }: BannerProps) => {
    const [dismissal, setDismissal] = useState(() => readDismissal(storageKey));
    const [now, setNow] = useState(() => new Date());
    const daysLeft = grantDaysLeft(endsAt, now.getTime());
    const today = localDateString(now);

    useEffect(() => {
        if (!(daysLeft > 0)) return;
        const nextCountdown = Date.parse(endsAt) - (daysLeft - 1) * 86_400_000;
        const midnight = new Date().setHours(24, 0, 0, 0);
        const wakeAt = daysLeft <= DAILY_REMINDER_DAYS ? Math.min(midnight, nextCountdown) : nextCountdown;
        const timer = window.setTimeout(() => setNow(new Date()), wakeAt - Date.now());
        return () => window.clearTimeout(timer);
    }, [daysLeft, endsAt, today]);

    if (!endingSoonVisible(daysLeft, dismissal, today)) return null;

    const dismiss = () => {
        const next: Dismissal = daysLeft > DAILY_REMINDER_DAYS ? { until: 'window' } : { until: 'day', day: today };
        setDismissal(next);
        try {
            localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
            return;
        }
    };

    return (
        <div role="status" className="border-b border-amber-300 bg-amber-100 text-amber-900">
            <div className="mx-auto flex max-w-[85rem] flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:gap-5 sm:px-6 lg:px-10">
                <p className="min-w-0 flex-1 text-[15px]">
                    <strong>
                        Your free {plan} access ends {formatShortPlanDate(endsAt)}.
                    </strong>{' '}
                    Keep your student roster and unlimited scores by choosing a plan.
                </p>
                <div className="flex gap-2">
                    <Button size="sm" onClick={onKeepPlan}>
                        Keep {plan}
                    </Button>
                    <Button size="sm" variant="ghost" className="text-inherit!" onClick={dismiss}>
                        Not now
                    </Button>
                </div>
            </div>
        </div>
    );
};
