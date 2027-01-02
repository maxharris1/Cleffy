import '@/features/marketing/landing.css';

import { useEffect } from 'react';
import { Link } from 'react-router';

import { isRegisteredSession, userTypeOf, useSession } from '@/features/auth/session';
import { trialSummary } from '@/features/billing/pricing';
import { trialEligibilityOf, useEntitlements } from '@/features/billing/useEntitlements';
import { LegalLinks } from '@/features/legal/LegalLinks';
import { hotEntitlementsKey } from '@/features/library/libraryHotCache';
import { SignedOutLinks, StartFreeLink } from '@/features/marketing/landingLinks';
import { savePendingPlan } from '@/features/marketing/pendingPlan';
import { PlansBand } from '@/features/marketing/PlansBand';
import { isSupabaseConfigured } from '@/lib/supabase';
import type { BillingTier } from '@/types/database';
import { Wordmark } from '@/ui/Wordmark';

import { purchaseTermsFor, type Currency } from '../../../supabase/functions/_shared/billingTerms';

const AccountLinks = () => {
    const { session } = useSession();
    if (!isRegisteredSession(session)) {
        return <SignedOutLinks />;
    }
    const student = userTypeOf(session) === 'student';
    return (
        <Link
            to={student ? '/assignments' : '/library'}
            className="inline-flex min-h-11 items-center font-semibold hover:underline"
        >
            {student ? 'Your assignments' : 'Open library'}
        </Link>
    );
};

const PLAN_BUTTON =
    'ink-button mt-4 inline-flex min-h-11 w-full items-center justify-center rounded-[10px] px-4 text-[15px] font-semibold sm:mt-6';

const LABELS: Record<BillingTier, string> = {
    free: 'Start free',
    personal: 'Choose Personal',
    teacher: 'Choose Teacher',
    academy: 'Choose Academy',
};

const planAction = (registered: boolean, trialEligible: boolean | null) => (tier: BillingTier, currency: Currency) => {
    if (registered && tier === 'free') {
        return null;
    }
    // No trial until the server answers, so the page never takes back a trial it offered.
    const trial = tier === 'teacher' && (!registered || trialEligible === true);
    const label = trial ? 'Start free trial' : LABELS[tier];
    const choosePlan = () => savePendingPlan(tier);
    const className = `${PLAN_BUTTON} ${tier === 'teacher' ? 'bg-ink-cta text-white' : 'bg-ink text-paper'}`;
    return (
        <>
            {registered ? (
                <Link to="/library" className={className} onClick={choosePlan}>
                    {label}
                </Link>
            ) : (
                <StartFreeLink className={className} onClick={choosePlan}>
                    {label}
                </StartFreeLink>
            )}
            {trial && (
                <p className="mt-2 text-sm text-stone-300">
                    {trialSummary(purchaseTermsFor('teacherMonthly', currency))}
                </p>
            )}
        </>
    );
};

const PricingBand = ({ action }: { action?: ReturnType<typeof planAction> }) => (
    <PlansBand headingLevel={1} variant="pricing" action={action} />
);

/** Mounted per teacher, so one account's answer never labels another's button. */
const TeacherPlans = ({ userId }: { userId: string }) => {
    const state = useEntitlements(userId);
    const { refresh } = state;

    // A trial started in another tab ends this teacher's eligibility.
    useEffect(() => {
        const recheck = () => void refresh().catch(() => {});
        const onVisible = () => document.visibilityState === 'visible' && recheck();
        const onStorage = (event: StorageEvent) => event.key === hotEntitlementsKey(userId) && recheck();
        window.addEventListener('focus', recheck);
        window.addEventListener('storage', onStorage);
        document.addEventListener('visibilitychange', onVisible);
        return () => {
            window.removeEventListener('focus', recheck);
            window.removeEventListener('storage', onStorage);
            document.removeEventListener('visibilitychange', onVisible);
        };
    }, [userId, refresh]);

    return <PricingBand action={planAction(true, trialEligibilityOf(state))} />;
};

const AccountPlans = () => {
    const { session } = useSession();
    if (!isRegisteredSession(session)) {
        return <PricingBand action={planAction(false, null)} />;
    }
    if (userTypeOf(session) === 'student') {
        return <PricingBand />;
    }
    return <TeacherPlans key={session.user.id} userId={session.user.id} />;
};

const Plans = () => (isSupabaseConfigured() ? <AccountPlans /> : <PricingBand />);

export const PricingPage = () => (
    <div className="display-opsz flex min-h-full flex-col bg-paper text-ink">
        <header className="ink-plain">
            <nav
                aria-label="Main"
                className="safe-landing-nav safe-landing-gutter mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 pb-4 sm:pb-6"
            >
                <Link to="/" className="inline-flex min-h-11 items-center text-2xl sm:text-[28px]">
                    <Wordmark tone="ink" />
                </Link>
                <div className="flex flex-wrap items-center gap-3 text-[15px] sm:gap-5">
                    <Link
                        to="/pricing"
                        aria-current="page"
                        className="inline-flex min-h-11 items-center underline underline-offset-2"
                    >
                        Plans
                    </Link>
                    {isSupabaseConfigured() && <AccountLinks />}
                </div>
            </nav>
        </header>
        <main className="safe-landing-gutter mx-auto w-full max-w-6xl flex-1">
            <Plans />
        </main>
        <footer className="safe-landing-gutter mx-auto w-full max-w-6xl pb-[max(2rem,var(--safe-bottom))]">
            <LegalLinks withContact className="justify-center border-t border-line pt-8" />
        </footer>
    </div>
);
