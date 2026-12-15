import '@/features/marketing/landing.css';

import { Link } from 'react-router';

import { isRegisteredSession, userTypeOf, useSession } from '@/features/auth/session';
import { LegalLinks } from '@/features/legal/LegalLinks';
import { SignedOutLinks } from '@/features/marketing/landingLinks';
import { PlansBand } from '@/features/marketing/PlansBand';
import { isSupabaseConfigured } from '@/lib/supabase';
import { Wordmark } from '@/ui/Wordmark';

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
            <PlansBand headingLevel={1} />
        </main>
        <footer className="safe-landing-gutter mx-auto w-full max-w-6xl pb-[max(2rem,var(--safe-bottom))]">
            <LegalLinks withContact className="justify-center border-t border-line pt-8" />
        </footer>
    </div>
);
