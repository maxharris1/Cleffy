import { useEffect, useState } from 'react';

import { countEndedGrantLeftovers, type EndedGrantCounts } from '@/features/billing/endedGrantCounts';
import { formatShortPlanDate, grantDaysLeft, planPeriodOf } from '@/features/billing/planStatus';
import { PLAN_LABELS } from '@/features/billing/pricing';
import { localDateString } from '@/features/viewer/history/snapshotTypes';
import type { Entitlements } from '@/types/database';
import { Button } from '@/ui/Button';
import { Dialog } from '@/ui/Dialog';
import { dialogTitleClassName } from '@/ui/dialogTitle';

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
    teacherName?: string;
};

export const AccessGrantNotice = ({ userId, entitlements, loading, onKeepPlan, teacherName = '' }: NoticeProps) => {
    if (loading || entitlements?.user_id !== userId) return null;

    const grant = entitlements.access_grant;
    if (entitlements.tier === 'free' && grant?.state === 'ended') {
        const storageKey = `cleffy:grant-ended:${userId}:${grant.starts_at}:${grant.ends_at}`;
        return (
            <EndedGrantDialog
                key={storageKey}
                storageKey={storageKey}
                userId={userId}
                plan={PLAN_LABELS[grant.tier]}
                firstName={teacherName.trim().split(/\s+/)[0] ?? ''}
                scoreCap={entitlements.limits.cloud_scores}
                onKeepPlan={onKeepPlan}
            />
        );
    }

    const period = planPeriodOf(entitlements);
    if (period?.kind !== 'grant') return null;

    const storageKey = `cleffy:grant-banner:${userId}:${period.endsAt}`;
    return (
        <EndingSoonBanner
            key={storageKey}
            storageKey={storageKey}
            endsAt={period.endsAt}
            plan={PLAN_LABELS[grant?.tier ?? entitlements.tier]}
            onKeepPlan={onKeepPlan}
        />
    );
};

type EndedProps = {
    storageKey: string;
    userId: string;
    plan: string;
    firstName: string;
    scoreCap: number;
    onKeepPlan: () => void;
};

const readSeen = (key: string) => {
    try {
        return localStorage.getItem(key) === '1';
    } catch {
        return false;
    }
};

/** Rendered inside the dialog body, so it commits only once the panel is on screen. */
const MarkSeen = ({ storageKey }: { storageKey: string }) => {
    useEffect(() => {
        try {
            localStorage.setItem(storageKey, '1');
        } catch {
            return;
        }
    }, [storageKey]);
    return null;
};

const afterFreeArchival = ({ activeScores, archivedScores }: EndedGrantCounts, cap: number) => {
    const active = cap >= 0 ? Math.min(activeScores, cap) : activeScores;
    return { active, archived: archivedScores + activeScores - active };
};

const scoreSentence = (counts: EndedGrantCounts, cap: number) => {
    const { active, archived } = afterFreeArchival(counts, cap);
    if (active === 0 && archived === 0) return null;
    const archivedPart =
        archived === 1
            ? 'is archived: you can still open and export it.'
            : 'are archived: you can still open and export them.';
    if (active === 0) return `Your ${archived} ${archived === 1 ? 'score' : 'scores'} ${archivedPart}`;
    const kept = `Your ${active} most recent ${active === 1 ? 'score stays' : 'scores stay'} active.`;
    return archived > 0 ? `${kept} The other ${archived} ${archivedPart}` : kept;
};

const studentSentence = (students: number) =>
    students > 0
        ? `Your ${students} ${students === 1 ? 'student stays linked and keeps' : 'students stay linked and keep'} what you've shared. Adding new students needs Teacher.`
        : null;

const EndedGrantDialog = ({ storageKey, userId, plan, firstName, scoreCap, onKeepPlan }: EndedProps) => {
    const [open, setOpen] = useState(() => !readSeen(storageKey));
    const [counts, setCounts] = useState<EndedGrantCounts | null>(null);

    useEffect(() => {
        if (!open) return;
        let current = true;
        countEndedGrantLeftovers(userId).then(
            (next) => current && setCounts(next),
            () => undefined,
        );
        return () => {
            current = false;
        };
    }, [open, userId]);

    if (!open) return null;

    const dismiss = () => setOpen(false);
    const choosePlan = () => {
        dismiss();
        onKeepPlan();
    };

    const title = `Your free ${plan} access has ended`;
    const bullets = counts ? [scoreSentence(counts, scoreCap), studentSentence(counts.students)].filter(Boolean) : [];

    return (
        <Dialog label={title} onClose={dismiss} withHeader={false} maxWidth={520}>
            <MarkSeen storageKey={storageKey} />
            <div className="flex flex-col gap-3.5">
                <h2 className={dialogTitleClassName}>{title}</h2>
                <p className="text-[15px] leading-normal text-ink-soft">
                    {firstName ? `Thanks for trying Cleffy, ${firstName}.` : 'Thanks for trying Cleffy.'} You're on Free
                    now, and nothing was charged.
                </p>
                {bullets.length > 0 ? (
                    <ul className="list-disc pl-5 text-[15px] leading-relaxed text-ink-soft">
                        {bullets.map((bullet) => (
                            <li key={bullet}>{bullet}</li>
                        ))}
                    </ul>
                ) : null}
                <div className="flex flex-wrap justify-end gap-2.5 border-t border-hairline pt-4">
                    <Button variant="secondary" onClick={dismiss}>
                        Stay on Free
                    </Button>
                    <Button onClick={choosePlan}>Choose a plan</Button>
                </div>
            </div>
        </Dialog>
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
