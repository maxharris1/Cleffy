import type { Page } from 'playwright';
import { expect } from 'vitest';
import { describeTrialBrowser, expectAccountPlan, signIn, type NetworkPolicy, type TrialStack } from './harness';

const TIMEZONE = 'America/New_York';
const LOCALE = 'en-US';
const HOUR_MS = 3_600_000;
const NONE_BLOCKED = { checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 0 };
const GENERIC_CHARGE = 'your plan price';
// Trial browser cases run under the harness's 60 s case limit, not vitest's 5 s default.
const SETTLE_MS = 20_000;

type SeededTrial = {
    name: string;
    email: string;
    priceId: string;
    termHours: number;
};

type ActiveTrial = SeededTrial & { days: number; charge: string };

// Hand-written literals, not the app's formatter, so an app regression cannot pass by sharing its output.
const NEAR: ActiveTrial = {
    name: 'qa-trial-near',
    email: 'qa-trial-near@cleffy.test',
    priceId: 'price_qa_teacher_monthly',
    termHours: 48,
    days: 2,
    charge: '$19 a month + tax',
};

const LATER: ActiveTrial = {
    name: 'qa-trial-later',
    email: 'qa-trial-later@cleffy.test',
    priceId: 'price_qa_teacher_annual',
    termHours: 168,
    days: 7,
    charge: '$190 a year + tax',
};

const ACTIVE: readonly ActiveTrial[] = [NEAR, LATER];

const ENDING: SeededTrial = {
    name: 'qa-trial-ending',
    email: 'qa-trial-ending@cleffy.test',
    priceId: 'price_qa_teacher_monthly',
    termHours: 48,
};

// A string, so vitest's transform leaves the import() for the Vite dev server to resolve in the page.
const OWN_TRIAL_ROWS = `import('/src/lib/supabase.ts').then(async (m) => {
    const { data, error } = await m.getSupabase()
        .from('subscriptions')
        .select('price_id, current_period_end')
        .eq('status', 'trialing');
    if (error) throw new Error(error.message);
    return data;
})`;

async function fixLocaleAndTimezone(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: TIMEZONE });
    await cdp.send('Emulation.setLocaleOverride', { locale: LOCALE });
    await cdp.send('Emulation.setUserAgentOverride', { userAgent, acceptLanguage: LOCALE });
}

async function expectLocaleAndTimezone(page: Page) {
    expect(
        await page.evaluate(() => ({
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            locale: Intl.DateTimeFormat().resolvedOptions().locale,
            language: navigator.languages[0],
        })),
    ).toEqual({ timeZone: TIMEZONE, locale: LOCALE, language: LOCALE });
}

async function seededEndDate(page: Page, trial: SeededTrial): Promise<string> {
    const rows = (await page.evaluate(OWN_TRIAL_ROWS)) as { price_id: string; current_period_end: string }[];
    expect(rows.map((row) => row.price_id)).toEqual([trial.priceId]);
    const end = new Date(rows[0]!.current_period_end);
    const left = end.getTime() - Date.now();
    expect(left).toBeGreaterThan((trial.termHours - 24) * HOUR_MS);
    expect(left).toBeLessThanOrEqual(trial.termHours * HOUR_MS);
    return new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric', timeZone: TIMEZONE }).format(end);
}

const trialNotice = (page: Page) => page.getByText(/^Your (free )?trial ends on /);

async function expectNotice(page: Page, sentence: string) {
    await expect.poll(() => trialNotice(page).allTextContents(), { timeout: SETTLE_MS }).toEqual([sentence]);
}

async function goToAccount(page: Page, stack: TrialStack) {
    await page.goto(new URL('/account', stack.base).href);
    await page.waitForURL(/\/account$/);
}

async function reloadAccount(page: Page) {
    await page.reload();
    await page.waitForURL(/\/account$/);
}

function expectNothingBlocked(policy: NetworkPolicy) {
    expect(policy.blocked()).toEqual(NONE_BLOCKED);
    expect(policy.blockedNames()).toEqual([]);
}

describeTrialBrowser('Teacher trial account', (trial) => {
    for (const row of ACTIVE) {
        trial.case(
            `${row.name} shows its Teacher trial charge, end date and actions`,
            async ({ page, stack, policy, outcome }) => {
                await fixLocaleAndTimezone(page);
                await signIn(page, stack, row.email);
                const date = await seededEndDate(page, row);
                const sentence = `Your free trial ends on ${date}. We’ll charge ${row.charge} that day, unless you cancel first.`;
                await goToAccount(page, stack);

                for (const pass of ['', ' after reload']) {
                    if (pass) await reloadAccount(page);
                    await expectLocaleAndTimezone(page);
                    await expectAccountPlan(page, row.email, 'Teacher · trial');
                    outcome(`menu badge${pass}`);

                    await expect
                        .poll(() => page.getByText(/^Trial · \d+ days? left$/).allTextContents(), {
                            timeout: SETTLE_MS,
                        })
                        .toEqual([`Trial · ${row.days} days left`]);
                    outcome(`days left${pass}`);

                    await expectNotice(page, sentence);
                    expect((await trialNotice(page).textContent()) ?? '').not.toContain(GENERIC_CHARGE);
                    outcome(`end date and charge with interval${pass}`);

                    expect(await page.getByRole('button', { name: 'Manage billing' }).isVisible()).toBe(true);
                    const cancel = page.getByRole('link', { name: 'Cancel trial' });
                    expect(await cancel.isVisible()).toBe(true);
                    expect(await cancel.getAttribute('href')).toBe('/cancel');
                    outcome(`actions${pass}`);
                }

                expectNothingBlocked(policy);
            },
        );
    }

    trial.case(
        `${NEAR.name} opens the cancel request form from Cancel trial`,
        async ({ page, stack, policy, outcome }) => {
            await fixLocaleAndTimezone(page);
            await signIn(page, stack, NEAR.email);
            await goToAccount(page, stack);

            await page.getByRole('link', { name: 'Cancel trial' }).click();
            await page.waitForURL(/\/cancel$/);
            const url = new URL(page.url());
            expect(url.pathname).toBe('/cancel');
            expect(url.searchParams.has('token')).toBe(false);
            outcome('Cancel trial opens the cancel page');

            await page.getByRole('heading', { name: 'Cancel your subscription' }).waitFor();
            expect(await page.getByLabel('Email').inputValue()).toBe('');
            const submit = page.getByRole('button', { name: 'Email me a cancel link' });
            expect(await submit.isVisible()).toBe(true);
            expect(await submit.isDisabled()).toBe(true);
            outcome('request form shown, not submitted');

            expectNothingBlocked(policy);
        },
    );

    trial.case(
        `${ENDING.name} shows no charge and a move to Free after reload in a fresh context`,
        async ({ page, context, stack, policy, outcome }) => {
            expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
            await fixLocaleAndTimezone(page);
            await signIn(page, stack, ENDING.email);
            const date = await seededEndDate(page, ENDING);
            await goToAccount(page, stack);

            for (const pass of ['', ' after reload']) {
                if (pass) await reloadAccount(page);
                await expectLocaleAndTimezone(page);
                await expectNotice(
                    page,
                    `Your trial ends on ${date}. You won’t be charged, and your account moves to Free that day.`,
                );
                outcome(`end date, no charge and move to Free${pass}`);

                expect(await page.getByText('We’ll charge').count()).toBe(0);
                expect(await page.getByRole('link', { name: 'Cancel trial' }).count()).toBe(0);
                outcome(`no charge and no Cancel trial${pass}`);
            }

            expectNothingBlocked(policy);
        },
    );
});
