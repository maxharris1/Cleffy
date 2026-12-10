import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { GUEST_EMAIL_LIMITS } from '../../supabase/functions/_shared/guestEmail';
import {
    allocatedMailCaps,
    AUTH_MAIL_RESERVE,
    DEFAULT_MAIL_BUDGET,
    discretionaryMailBudget,
    LAUNCH_MAIL_SPLIT,
    MAIL_BUDGET_ENV,
    MAIL_CATEGORIES,
    MAIL_CATEGORY_CAPS,
    MAIL_WINDOW_MS,
    MAIL_WINDOWS,
    mailBudget,
    mailBudgetProblems,
    mailLimit,
    type EnvLookup,
} from '../../supabase/functions/_shared/mailBudget';

/**
 * The reserve held back for auth mail, and the invariant that keeps it whole.
 *
 * This file is the deliverable, not the numbers it checks. Password resets and
 * sign-up confirmations are mail somebody is locked out of their account
 * without; the guest-email code is mail nobody is waiting on. They leave
 * through one Resend account on one key from one domain, so the second kind can
 * eat the first kind's quota — and before mailBudget.ts existed, nothing said
 * how much of the budget was the first kind's. The failure mode is silent: a
 * raised ceiling or a newly added sender, and then a user who cannot reset
 * their password and no error anywhere that explains why.
 *
 * So the test that matters is the first one. An edit that over-allocates fails
 * CI instead.
 */

const env =
    (values: Record<string, string>): EnvLookup =>
    (name) =>
        values[name];

describe('the auth-mail reserve', () => {
    it('cannot be allocated to the senders we control', () => {
        // THE invariant. If this fails, the fix is to lower a cap in
        // MAIL_CATEGORY_CAPS or raise DEFAULT_MAIL_BUDGET to the plan's real
        // quota — never to shrink AUTH_MAIL_RESERVE to make room, which is
        // exactly the silent trade this module exists to prevent.
        expect(mailBudgetProblems()).toEqual([]);

        for (const window of MAIL_WINDOWS) {
            expect(allocatedMailCaps(window), window).toBeLessThanOrEqual(discretionaryMailBudget(window));
        }
    });

    it('says which window over-allocates and by how much, rather than just failing', () => {
        // Proving the guard really catches it — the assertion above only shows
        // today's numbers are fine. A budget of 50/hour leaves 10 after the
        // 40 reserved, and the launch split's 60 does not fit in 10.
        const tight = env({ [MAIL_BUDGET_ENV.hour]: '50' });
        const problems = mailBudgetProblems(tight);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('per hour');
        expect(problems[0]).toContain(String(allocatedMailCaps('hour')));
        expect(problems[0]).toContain(String(AUTH_MAIL_RESERVE.hour));
    });

    it('is kept whole by narrowing the discretionary senders, never the other way round', () => {
        // The clamp in mailLimit(). With a budget below the declared caps —
        // which is what a corrected, smaller Resend quota looks like — the
        // senders we control are cut down and the reserve still stands. The
        // alternative is the first sender to ask taking everything, and
        // password resets being the thing that stops working.
        const tight = env({ [MAIL_BUDGET_ENV.hour]: '50' });
        const allowed = MAIL_CATEGORIES.reduce(
            (total, category) => total + mailLimit(category, 'hour', tight).limit,
            0,
        );
        expect(allowed).toBeLessThanOrEqual(discretionaryMailBudget('hour', tight));
        expect(mailBudget('hour', tight) - allowed).toBeGreaterThanOrEqual(AUTH_MAIL_RESERVE.hour);
    });

    it('holds for a budget of any size, including one smaller than the reserve', () => {
        for (const budget of ['1', '5', '40', '41', '99', '100', '1000']) {
            const lookup = env({ [MAIL_BUDGET_ENV.hour]: budget });
            const allowed = MAIL_CATEGORIES.reduce(
                (total, category) => total + mailLimit(category, 'hour', lookup).limit,
                0,
            );
            // Never negative, never into the reserve, never above the cap.
            expect(allowed, budget).toBeGreaterThanOrEqual(0);
            expect(allowed, budget).toBeLessThanOrEqual(discretionaryMailBudget('hour', lookup));
            expect(allowed, budget).toBeLessThanOrEqual(allocatedMailCaps('hour'));
        }
    });

    it('reserves something in every window, or it is not a reserve', () => {
        for (const window of MAIL_WINDOWS) {
            expect(AUTH_MAIL_RESERVE[window], window).toBeGreaterThan(0);
            expect(AUTH_MAIL_RESERVE[window], window).toBeLessThan(DEFAULT_MAIL_BUDGET[window]);
        }
    });
});

describe('the budget override', () => {
    it('ignores a value that is not a positive whole number', () => {
        // A typo must not quietly become a ceiling of zero — which would stop
        // every guest upgrade — or of Infinity, which would make the reserve
        // decorative.
        for (const raw of ['', ' ', '0', '-10', 'lots', '12.5', 'NaN', 'Infinity', '1e3x']) {
            expect(mailBudget('hour', env({ [MAIL_BUDGET_ENV.hour]: raw })), raw).toBe(DEFAULT_MAIL_BUDGET.hour);
        }
        expect(mailBudget('hour', env({ [MAIL_BUDGET_ENV.hour]: '250' }))).toBe(250);
    });

    it('is per window, and names variables that do not collide with anything', () => {
        expect(new Set(Object.values(MAIL_BUDGET_ENV)).size).toBe(MAIL_WINDOWS.length);
        for (const name of Object.values(MAIL_BUDGET_ENV)) {
            expect(name).toMatch(/^MAIL_BUDGET_PER_(HOUR|DAY)$/);
        }
    });
});

describe('guest-email derives its ceilings from the budget', () => {
    it('no longer carries global literals of its own', () => {
        // The two keys that used to hold 60 and 300 are gone from
        // GUEST_EMAIL_LIMITS; the handler takes them through `deps.mailBudget`
        // instead, wired from mailLimit() in guest-email-start/index.ts.
        // (guestEmail.ts takes no runtime imports, so it cannot read
        // mailBudget.ts directly — see its note.)
        expect(GUEST_EMAIL_LIMITS).not.toHaveProperty('startGlobal');
        expect(GUEST_EMAIL_LIMITS).not.toHaveProperty('startGlobalDaily');
        // The limits that are genuinely this flow's — per IP, per guest, per
        // mailbox — stay where they were: they protect a person, not a quota.
        for (const key of ['startPerIp', 'startPerUser', 'startPerRecipient', 'startPerRecipientDaily'] as const) {
            expect(GUEST_EMAIL_LIMITS[key].limit).toBeGreaterThan(0);
        }
    });

    it('gets its declared cap in full: the clamp is inert at the declared budget', () => {
        expect(mailLimit('guestEmailCode', 'hour')).toEqual({ limit: 6, windowMs: MAIL_WINDOW_MS.hour });
        expect(mailLimit('guestEmailCode', 'day')).toEqual({ limit: 45, windowMs: MAIL_WINDOW_MS.day });
        expect(mailLimit('adminActivityAlert', 'hour')).toEqual({ limit: 6, windowMs: MAIL_WINDOW_MS.hour });
        expect(mailLimit('adminActivityAlert', 'day')).toEqual({ limit: 30, windowMs: MAIL_WINDOW_MS.day });
        for (const category of MAIL_CATEGORIES) {
            for (const window of MAIL_WINDOWS) {
                expect(mailLimit(category, window).limit, `${category}/${window}`).toBe(
                    LAUNCH_MAIL_SPLIT[category][window],
                );
            }
        }
    });

    it('counts over windows a rate limiter can actually use', () => {
        expect(MAIL_WINDOW_MS.hour).toBe(60 * 60_000);
        expect(MAIL_WINDOW_MS.day).toBe(24 * 60 * 60_000);
        for (const window of MAIL_WINDOWS) {
            for (const category of MAIL_CATEGORIES) {
                const limit = mailLimit(category, window);
                expect(limit.windowMs, `${category}/${window}`).toBe(MAIL_WINDOW_MS[window]);
                expect(Number.isInteger(limit.limit), `${category}/${window}`).toBe(true);
            }
        }
    });

    it('lets a day hold more than an hour, for every declared sender', () => {
        for (const category of MAIL_CATEGORIES) {
            expect(MAIL_CATEGORY_CAPS[category].day, category).toBeGreaterThan(MAIL_CATEGORY_CAPS[category].hour);
        }
    });
});

describe('the launch mail split', () => {
    it('is the binding split, category by category', () => {
        // Binding (Max, October 2026). Identical on #63, #62 and #64, so this
        // is also what the merged branches spend: every sender is registered
        // on every branch, whether or not its code has landed there yet.
        expect(LAUNCH_MAIL_SPLIT).toEqual({
            guestEmailCode: { hour: 6, day: 45 },
            contentReportAck: { hour: 6, day: 25 },
            moderationNotice: { hour: 4, day: 20 },
            billingCancelLink: { hour: 8, day: 40 },
            billingConfirmation: { hour: 7, day: 30 },
            retentionNotice: { hour: 5, day: 25 },
            // P3 fix round (decision 51): carved out of guestEmailCode.
            supportInbound: { hour: 6, day: 25 },
            studentAccountMail: { hour: 5, day: 25 },
            // Share v2 (#104): carved out of guestEmailCode, contentReportAck,
            // supportInbound and studentAccountMail.
            shareInvite: { hour: 7, day: 35 },
            // Admin activity alerts (#534): 3/15 each from guestEmailCode and shareInvite.
            adminActivityAlert: { hour: 6, day: 30 },
        });
        expect(MAIL_CATEGORY_CAPS).toBe(LAUNCH_MAIL_SPLIT);
    });

    it('adds up to exactly the discretionary 60/hour and 300/day', () => {
        // Derived from the shared constants, not restated per branch: the
        // registered total IS the merged total, so nothing is added here for a
        // sender another PR brings (the 75/360 a hypothetical addition gave).
        expect(discretionaryMailBudget('hour')).toBe(60);
        expect(discretionaryMailBudget('day')).toBe(300);
        expect(allocatedMailCaps('hour')).toBe(60);
        expect(allocatedMailCaps('day')).toBe(300);
        for (const window of MAIL_WINDOWS) {
            const sum = Object.values(LAUNCH_MAIL_SPLIT).reduce((total, caps) => total + caps[window], 0);
            expect(sum, window).toBe(DEFAULT_MAIL_BUDGET[window] - AUTH_MAIL_RESERVE[window]);
        }
    });
});

describe('the module stays loadable by the edge runtime', () => {
    it('takes no runtime imports, which is why env arrives as a function', () => {
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/mailBudget.ts'), 'utf8');
        expect((source.match(/^import .*$/gm) ?? []).filter((line) => !line.startsWith('import type'))).toEqual([]);
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        expect(code).not.toContain('Deno.');
    });

    it('states that the budget is an assumption, so nobody reads it as a measurement', () => {
        // The Resend plan's real quota is not visible from this repo. The
        // honest thing is to say so where the number lives, and the PR asks
        // Max to confirm it — the invariant above is what holds either way.
        const source = readFileSync(resolve(process.cwd(), 'supabase/functions/_shared/mailBudget.ts'), 'utf8');
        expect(source).toMatch(/ASSUMPTION/);
        expect(source).toContain('rate_limit_email_sent');
    });
});
