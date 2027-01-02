import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    DISTRICT_INVOICE_GRACE_DAYS,
    READ_ONLY_SEAT_LIMITS,
    STUDENT_LIMITS,
    TIER_LIMITS,
    resolveEntitlements,
    type SubscriptionLike,
} from '../../supabase/functions/_shared/entitlements';

/**
 * The district seat cap and invoice grace (migration
 * 20261020180500_district_seat_cap_and_grace.sql). Postgres is the authority and
 * tests/sql/district_seat_cap.sql proves it against a real database: the seats
 * past a studio's effective limit read-only after an override is lowered,
 * cleared or lapses, the owner's pick, payment restoring every seat, 30 days of
 * full access past due, an admin's extension, and contract_ends_at following
 * Stripe. What CI holds here, without a database: the executable specification
 * in entitlements.ts says the same thing, and the migration still has the shape
 * that proof relies on.
 *
 * Resolved from the project root: the jsdom test environment gives import.meta a
 * non-file URL, so fileURLToPath cannot be used here.
 */

const NOW = Date.parse('2026-11-01T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

const academy = (overrides: Partial<SubscriptionLike> = {}): SubscriptionLike => ({
    user_id: 'owner-1',
    tier: 'academy',
    status: 'active',
    current_period_end: iso(NOW + 300 * DAY),
    collection_method: 'send_invoice',
    ...overrides,
});

const teacher = (ownerSubscriptions: SubscriptionLike[], readOnlySeatOwnerIds?: string[]) =>
    resolveEntitlements(
        {
            userId: 'teacher-1',
            subscriptions: [],
            studioOwnerIds: ['owner-1'],
            ownerSubscriptions,
            readOnlySeatOwnerIds,
        },
        NOW,
    );

describe('resolveEntitlements enforces the seat cap', () => {
    it('an active seat in a paying academy is Academy', () => {
        const ent = teacher([academy()]);
        expect(ent.tier).toBe('academy');
        expect(ent.source).toBe('studio_member');
        expect(ent.seat_read_only).toBe(false);
    });

    it('a seat past the limit is read-only: free tier, nothing new, unlimited export', () => {
        const ent = teacher([academy()], ['owner-1']);
        expect(ent.tier).toBe('free');
        expect(ent.source).toBe('studio_member');
        expect(ent.seat_read_only).toBe(true);
        expect(ent.limits).toEqual(READ_ONLY_SEAT_LIMITS);
        expect(ent.limits.cloud_scores).toBe(0);
        expect(ent.limits.smart_imports).toBe(0);
        expect(ent.limits.students).toBe(0);
        expect(ent.limits.pdf_exports).toBe(-1);
    });

    it('is read-only even when the academy is not paying at all', () => {
        expect(teacher([academy({ status: 'canceled' })], ['owner-1']).seat_read_only).toBe(true);
    });

    it('an active seat elsewhere beats a read-only one', () => {
        const ent = resolveEntitlements(
            {
                userId: 'teacher-1',
                subscriptions: [],
                studioOwnerIds: ['owner-1', 'owner-2'],
                ownerSubscriptions: [
                    academy(),
                    academy({ user_id: 'owner-2', collection_method: 'charge_automatically' }),
                ],
                readOnlySeatOwnerIds: ['owner-1'],
            },
            NOW,
        );
        expect(ent.tier).toBe('academy');
        expect(ent.seat_read_only).toBe(false);
    });

    it('the teacher’s own plan beats a read-only seat', () => {
        const ent = resolveEntitlements(
            {
                userId: 'teacher-1',
                subscriptions: [academy({ user_id: 'teacher-1', tier: 'teacher', collection_method: null })],
                studioOwnerIds: ['owner-1'],
                ownerSubscriptions: [academy()],
                readOnlySeatOwnerIds: ['owner-1'],
            },
            NOW,
        );
        expect(ent.tier).toBe('teacher');
        expect(ent.source).toBe('subscription');
        expect(ent.seat_read_only).toBeUndefined();
    });

    it('reuses the student ceilings, which are exactly view and export', () => {
        expect(READ_ONLY_SEAT_LIMITS).toEqual(STUDENT_LIMITS);
    });
});

describe('an Academy subscription past due keeps full access through its grace period, card or invoiced', () => {
    const pastDue = (sinceDays: number, overrides: Partial<SubscriptionLike> = {}) =>
        academy({ status: 'past_due', past_due_since: iso(NOW - sinceDays * DAY), ...overrides });

    it('on day 29', () => {
        expect(teacher([pastDue(29)]).tier).toBe('academy');
    });

    it('not on day 31', () => {
        expect(teacher([pastDue(31)]).tier).toBe('free');
    });

    it('unpaid is not paying, even inside the 30 days (decision 25)', () => {
        expect(teacher([pastDue(10, { status: 'unpaid' })]).tier).toBe('free');
        expect(teacher([pastDue(10, { status: 'unpaid', collection_method: 'charge_automatically' })]).tier).toBe(
            'free',
        );
    });

    it('trialing pays', () => {
        expect(teacher([academy({ status: 'trialing', collection_method: 'charge_automatically' })]).tier).toBe(
            'academy',
        );
    });

    it('until an admin’s later extension', () => {
        expect(teacher([pastDue(45, { grace_extended_until: iso(NOW + DAY) })]).tier).toBe('academy');
        expect(teacher([pastDue(45, { grace_extended_until: iso(NOW - DAY) })]).tier).toBe('free');
    });

    it('for its owner too', () => {
        const ent = resolveEntitlements(
            { userId: 'owner-1', subscriptions: [pastDue(5)], studioOwnerIds: [], ownerSubscriptions: [] },
            NOW,
        );
        expect(ent.tier).toBe('academy');
        expect(ent.limits).toEqual(TIER_LIMITS.academy);
    });

    it('a card-paid Academy past due gets the same grace (decisions 21 and 25)', () => {
        expect(teacher([pastDue(29, { collection_method: 'charge_automatically' })]).tier).toBe('academy');
        expect(teacher([pastDue(31, { collection_method: 'charge_automatically' })]).tier).toBe('free');
        expect(
            teacher([pastDue(45, { collection_method: 'charge_automatically', grace_extended_until: iso(NOW + DAY) })])
                .tier,
        ).toBe('academy');
    });

    it('but a card Teacher plan past due gets none', () => {
        const ent = resolveEntitlements(
            {
                userId: 'owner-1',
                subscriptions: [pastDue(1, { tier: 'teacher', collection_method: 'charge_automatically' })],
                studioOwnerIds: [],
                ownerSubscriptions: [],
            },
            NOW,
        );
        expect(ent.tier).toBe('free');
    });
});

const MIGRATIONS_DIR = resolve(process.cwd(), 'supabase/migrations');
const MIGRATION = '20261020180500_district_seat_cap_and_grace.sql';
const read = (...segments: string[]): string => readFileSync(resolve(process.cwd(), ...segments), 'utf8');
const PAYING_MIGRATION = '20261020180900_district_paying_status.sql';
const CLAMP_MIGRATION = '20261020181000_district_contract_end_clamp.sql';
const RETRY_MIGRATION = '20261020181200_district_contract_end_automatic_retry.sql';
const ONE_STUDIO_MIGRATION = '20261022100300_one_studio_per_owner.sql';
const ACCESS_GRANTS_MIGRATION = '20261220120200_resolve_entitlements_access_grants.sql';

const latestDefining = (fn: string): string => {
    const pattern = new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${fn}\\s*\\(`, 'i');
    const latest = readdirSync(MIGRATIONS_DIR)
        .filter((name) => name.endsWith('.sql') && !/imslp_works_catalog/.test(name))
        .sort()
        .filter((name) => pattern.test(read('supabase/migrations', name)))
        .at(-1);
    if (!latest) {
        throw new Error(`no migration defines ${fn}()`);
    }
    return latest;
};

const definition = (sql: string, fn: string): string => {
    const start = sql.search(new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${fn}\\s*\\(`, 'i'));
    const bodyOpen = sql.indexOf('$$', start);
    return sql.slice(start, sql.indexOf('$$', bodyOpen + 2) + 2);
};

describe('the seat-cap migration', () => {
    it('is the resolve_entitlements() that counts, and gates seats on studio_seat_is_active', () => {
        const latest = latestDefining('resolve_entitlements');
        expect([MIGRATION, ONE_STUDIO_MIGRATION, ACCESS_GRANTS_MIGRATION]).toContain(latest);
        const def = definition(read('supabase/migrations', latest), 'resolve_entitlements');
        if (latest !== MIGRATION) {
            expect(def.match(/st\.superseded_at\s+is\s+null/gi)).toHaveLength(2);
        }
        expect(def).toMatch(/public\.studio_seat_is_active\s*\(sm\.studio_id,\s*v_user\)/i);
        expect(def).toMatch(/not\s+public\.studio_seat_is_active/i);
        expect(def).toMatch(/when\s+v_read_only\s+then\s+public\.tier_limits\s*\('student'\)/i);
        expect(def).toMatch(/'seat_read_only',\s*v_read_only/i);
    });

    // Decisions 21 and 25 (Codex round-4 review of #61, new major 1).
    it('pays on one status set, card and invoice alike: active, trialing, past_due inside grace; never unpaid', () => {
        const latest = latestDefining('subscription_is_live');
        expect(latest).toBe(PAYING_MIGRATION);
        const def = definition(read('supabase/migrations', latest), 'subscription_is_live');
        expect(def).toMatch(/s\.status in \('active', 'trialing'\)/);
        expect(def).toMatch(
            /s\.status = 'past_due'\s*and \(s\.tier = 'academy' or s\.collection_method = 'send_invoice'\)/,
        );
        expect(def).not.toMatch(/unpaid/);
    });

    // Decision 22 (Codex round-4 review of #61, new major 2): every path that
    // sets the contract end stores it no earlier than when Cleffy learned of it,
    // and keeps that learned-at time for the same reported date.
    it('clamps every contract end to when Cleffy learned of it', () => {
        expect(latestDefining('district_billing_rederive')).toBe(CLAMP_MIGRATION);
        expect(latestDefining('admin_set_district_contract_end')).toBe(RETRY_MIGRATION);
        const clamp = read('supabase/migrations', CLAMP_MIGRATION);
        const rederive = definition(clamp, 'district_billing_rederive');
        expect(rederive).toMatch(/v_stored := greatest\(v_end, v_learned\);/);
        expect(rederive).toMatch(
            /v_row\.contract_end_reported_at is not distinct from v_end\s+and v_row\.contract_end_learned_at is not null then\s+v_learned := v_row\.contract_end_learned_at;/,
        );
        expect(rederive).toMatch(/set contract_ends_at = v_stored,/);
        const admin = definition(read('supabase/migrations', RETRY_MIGRATION), 'admin_set_district_contract_end');
        expect(admin).toMatch(/set contract_ends_at = greatest\(p_contract_ends_at, v_learned\),/);
        expect(admin).not.toMatch(/set contract_ends_at = p_contract_ends_at,/);
    });

    it('counts the grace period the TypeScript specification does', () => {
        const latest = latestDefining('district_grace_ends_at');
        expect(latest).toBe(PAYING_MIGRATION);
        const def = definition(read('supabase/migrations', latest), 'district_grace_ends_at');
        expect(def).toContain(`p_past_due_since + interval '${DISTRICT_INVOICE_GRACE_DAYS} days'`);
        expect(def).toMatch(/max\(b\.grace_extended_until\)/i);
    });
});

describe('the webhook leaves the billing record to the database', () => {
    it('never names district_billing, a contract end or a grace extension', () => {
        for (const source of [
            read('supabase/functions/stripe-webhook/index.ts'),
            read('supabase/functions/_shared/stripeEvents.ts'),
        ]) {
            expect(source).not.toMatch(/district_billing|contract_ends_at|grace_extended_until/);
        }
    });
});
