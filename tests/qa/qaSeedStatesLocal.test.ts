import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

/**
 * The QA seeded states (docs/qa-lane.md, "Seeded states") signed in with
 * GoTrue's password grant, the call LoginPage makes, then read back as that
 * user under RLS. tests/sql/qa_seed_states.sql proves the rows and the reseed; this proves
 * GoTrue accepts each account and the app sees the state the doc names.
 *
 * Needs a seeded local stack; CI runs it with
 * CLEFFY_REQUIRE_LOCAL_DB=1.
 *
 *     eval "$(npx supabase status -o env | grep -E '^(API_URL|ANON_KEY)=')"
 *     CLEFFY_LOCAL_SUPABASE_URL="$API_URL" CLEFFY_LOCAL_ANON_KEY="$ANON_KEY" \
 *         npx vitest run tests/qa/qaSeedStatesLocal.test.ts
 */

const URL = process.env.CLEFFY_LOCAL_SUPABASE_URL ?? '';
const ANON_KEY = process.env.CLEFFY_LOCAL_ANON_KEY ?? '';
const REQUIRED = process.env.CLEFFY_REQUIRE_LOCAL_DB === '1';
const CONFIGURED = Boolean(URL && ANON_KEY);

if (REQUIRED && !CONFIGURED) {
    throw new Error('CLEFFY_REQUIRE_LOCAL_DB=1 but the local Supabase URL or anon key is missing');
}

const PASSWORD = 'cleffy-local-test';

const STATES = [
    { email: 'qa-new@cleffy.test', tier: 'free', source: 'none', scores: [] },
    { email: 'qa-one-score@cleffy.test', tier: 'free', source: 'none', scores: ['Satie — Gymnopédie No. 1 (seed)'] },
    { email: 'qa-subscribed@cleffy.test', tier: 'personal', source: 'subscription', scores: [] },
    { email: 'qa-lapsed@cleffy.test', tier: 'free', source: 'none', scores: [] },
] as const;

const HOUR = 3_600_000;

const TRIALS = [
    {
        email: 'qa-trial-near@cleffy.test',
        price: 'price_qa_teacher_monthly',
        cancels: false,
        endsWithinHours: [24, 48],
    },
    {
        email: 'qa-trial-later@cleffy.test',
        price: 'price_qa_teacher_annual',
        cancels: false,
        endsWithinHours: [6 * 24, 7 * 24],
    },
    {
        email: 'qa-trial-ending@cleffy.test',
        price: 'price_qa_teacher_monthly',
        cancels: true,
        endsWithinHours: [24, 48],
    },
    {
        email: 'qa-trial-gbp@cleffy.test',
        price: 'price_qa_teacher_annual',
        cancels: false,
        endsWithinHours: [24, 48],
    },
] as const;

const client = (): SupabaseClient =>
    createClient(URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

describe.skipIf(!CONFIGURED)('QA seeded states sign in', () => {
    it.each(STATES)('$email lands on $tier with its scores', async (state) => {
        const user = client();
        const { data: auth, error: authError } = await user.auth.signInWithPassword({
            email: state.email,
            password: PASSWORD,
        });
        expect(authError).toBeNull();
        expect(auth.user?.email).toBe(state.email);

        const { data: ent, error: entError } = await user.rpc('get_entitlements');
        expect(entError).toBeNull();
        expect(ent).toMatchObject({ tier: state.tier, source: state.source, trial_end: null });

        const { data: docs, error: docsError } = await user
            .from('documents')
            .select('title, page_count, archived_at')
            .eq('owner_id', auth.user!.id);
        expect(docsError).toBeNull();
        expect((docs ?? []).map((d) => d.title)).toEqual(state.scores);
        for (const doc of docs ?? []) {
            expect(doc.page_count).toBeGreaterThan(0);
            expect(doc.archived_at).toBeNull();
        }
    });

    it.each(TRIALS)('$email reads its own recorded Teacher trial', async (trial) => {
        const user = client();
        const { data: auth, error: authError } = await user.auth.signInWithPassword({
            email: trial.email,
            password: PASSWORD,
        });
        expect(authError).toBeNull();
        expect(auth.user?.email).toBe(trial.email);

        const { data: ent, error: entError } = await user.rpc('get_entitlements');
        expect(entError).toBeNull();
        expect(ent).toMatchObject({
            user_id: auth.user!.id,
            tier: 'teacher',
            source: 'subscription',
            status: 'trialing',
            cancel_at_period_end: trial.cancels,
            trial_eligible: false,
        });
        expect(ent.trial_end).toBe(ent.current_period_end);
        expect([undefined, true]).toContain(ent.trial_recorded);
        const hoursLeft = (Date.parse(ent.current_period_end) - Date.now()) / HOUR;
        expect(hoursLeft).toBeGreaterThan(trial.endsWithinHours[0]);
        expect(hoursLeft).toBeLessThanOrEqual(trial.endsWithinHours[1]);

        const { data: sub, error: subError } = await user
            .from('subscriptions')
            .select('user_id, price_id, mode, status, cancel_at_period_end, current_period_end, created_at')
            .eq('user_id', auth.user!.id)
            .eq('status', 'trialing')
            .eq('mode', 'test')
            .maybeSingle();
        expect(subError).toBeNull();
        expect(sub).toMatchObject({
            user_id: auth.user!.id,
            price_id: trial.price,
            mode: 'test',
            status: 'trialing',
            cancel_at_period_end: trial.cancels,
        });
        expect(Date.parse(sub!.current_period_end)).toBe(Date.parse(ent.current_period_end));
        expect(Date.parse(sub!.current_period_end) - Date.parse(sub!.created_at)).toBe(336 * HOUR);
    });
});
