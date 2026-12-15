import { createRoot } from 'react-dom/client';
import '@/index.css';
import { PricingDialog } from '@/features/billing/PricingDialog';
import { NoRosterOnPlan } from '@/features/roster/RosterPage';
import { LimitReachedNotice } from '@/features/billing/LimitReachedNotice';
import { LimitReachedError } from '@/features/billing/limitErrors';

const state = new URLSearchParams(location.search).get('state');
const subscribed = state === 'subscribed';
const limit = new LimitReachedError({ code: 'limit_reached', metric: 'students', tier: 'free', limit: 0 });
createRoot(document.getElementById('root')!).render(
    state === 'roster' || state === 'notice' ? (
        <main className="mx-auto max-w-[1100px] bg-paper p-6">
            {state === 'roster' ? (
                <NoRosterOnPlan onSeePlans={() => {}} />
            ) : (
                <LimitReachedNotice limit={limit} onUpgrade={() => {}} className="mb-6" />
            )}
        </main>
    ) : (
        <PricingDialog
            onClose={() => {}}
            currentTier={subscribed ? 'personal' : 'free'}
            subscription={subscribed ? { cancelling: false, endsAt: null } : null}
            trialEligible={state === 'eligible'}
        />
    ),
);
