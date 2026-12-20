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

const PHONE = { width: 390, height: 844 };

const DEFERRED_CHARGE_DAYS = 30;
const deferredChargeAnswer = (nowMs: number) => ({
    status: 'trialing',
    trial_recorded: false,
    trial_end: null,
    current_period_end: new Date(nowMs + DEFERRED_CHARGE_DAYS * 24 * HOUR_MS).toISOString(),
    cancel_at_period_end: false,
    access_grant: null,
});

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
    const phoneSuffix = (size: typeof PHONE | null) => (size ? ` at ${size.width}x${size.height}` : '');
    const activeCases = [...ACTIVE.map((row) => [row, null] as const), [NEAR, PHONE] as const];
    for (const [row, size] of activeCases) {
        trial.case(
            `${row.name} shows its Teacher trial charge, end date and actions${phoneSuffix(size)}`,
            async ({ page, stack, policy, outcome }) => {
                if (size) await page.setViewportSize(size);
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
        `${NEAR.name} with a deferred-charge entitlement answer shows no trial at ${PHONE.width}x${PHONE.height}`,
        async ({ page, stack, policy, outcome }) => {
            await page.setViewportSize(PHONE);
            const override = deferredChargeAnswer(Date.now());
            let overridden = 0;
            let portalRequests = 0;
            page.on('request', (request) => {
                if (request.url().includes('/functions/v1/stripe-portal')) portalRequests += 1;
            });
            await page.route('**/rest/v1/rpc/get_entitlements', async (route) => {
                const response = await route.fetch();
                const real = (await response.json()) as Record<string, unknown>;
                overridden += 1;
                await route.fulfill({ response, json: { ...real, ...override } });
            });
            await fixLocaleAndTimezone(page);
            await signIn(page, stack, NEAR.email);
            const date = new Intl.DateTimeFormat(LOCALE, { timeZone: TIMEZONE }).format(
                new Date(override.current_period_end),
            );
            await goToAccount(page, stack);

            for (const pass of ['', ' after reload']) {
                if (pass) await reloadAccount(page);
                await expectLocaleAndTimezone(page);
                await page
                    .getByText(`Your first payment is due on ${date}.`, { exact: true })
                    .waitFor({ timeout: SETTLE_MS });
                outcome(`first payment date${pass}`);

                expect(await page.getByText('Current plan', { exact: true }).isVisible()).toBe(true);
                expect(await page.getByRole('button', { name: 'Change plan' }).isVisible()).toBe(true);
                expect(await page.getByRole('button', { name: 'Manage subscription' }).isVisible()).toBe(true);
                outcome(`plan and payment controls${pass}`);

                expect(await page.getByText(/^Trial · \d+ days? left$/).count()).toBe(0);
                expect(await trialNotice(page).count()).toBe(0);
                expect(await page.getByText('We’ll charge').count()).toBe(0);
                expect(await page.getByRole('link', { name: 'Cancel trial' }).count()).toBe(0);
                expect(await page.getByRole('button', { name: 'Manage billing' }).count()).toBe(0);
                outcome(`no trial badge, countdown or Cancel trial${pass}`);
            }

            expect(overridden).toBeGreaterThan(0);
            expect(portalRequests).toBe(0);
            expectNothingBlocked(policy);
        },
    );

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

    trial.case(
        `${NEAR.name} keeps its agreed charge after browsing UK prices at ${PHONE.width}x${PHONE.height}`,
        async ({ page, stack, policy, outcome }) => {
            await page.setViewportSize(PHONE);
            await fixLocaleAndTimezone(page);
            await signIn(page, stack, NEAR.email);
            const date = await seededEndDate(page, NEAR);
            const sentence = `Your free trial ends on ${date}. We’ll charge ${NEAR.charge} that day, unless you cancel first.`;
            await goToAccount(page, stack);

            await expectNotice(page, sentence);
            outcome('initial agreed charge shown');

            await page.getByRole('button', { name: 'Change plan' }).click();
            const dialog = page.getByRole('dialog', { name: 'Plans' });
            await dialog.waitFor({ timeout: SETTLE_MS });
            await dialog.getByLabel('Prices for').selectOption({ label: 'United Kingdom' });
            await dialog.getByRole('button', { name: 'Monthly' }).click();
            await dialog.getByText('£18', { exact: true }).waitFor({ timeout: SETTLE_MS });
            outcome('browsed UK monthly prices in Change plan');

            await dialog.getByRole('button', { name: 'Close' }).click();
            await dialog.waitFor({ state: 'hidden' });

            await reloadAccount(page);
            await expectLocaleAndTimezone(page);
            await expectAccountPlan(page, NEAR.email, 'Teacher · trial');
            await expect
                .poll(() => page.getByText(/^Trial · \d+ days? left$/).allTextContents(), { timeout: SETTLE_MS })
                .toEqual([`Trial · ${NEAR.days} days left`]);
            await expectNotice(page, sentence);
            expect((await trialNotice(page).textContent()) ?? '').not.toContain('£');
            expect(await page.evaluate(() => localStorage.getItem('cleffy.billingCountry'))).toBe('GB');
            outcome('agreed charge unchanged after reload with GB stored');

            expectNothingBlocked(policy);
        },
    );

    trial.case(
        `${NEAR.name} without agreed terms shows uncertainty at ${PHONE.width}x${PHONE.height}`,
        async ({ page, context, stack, policy, outcome }) => {
            expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
            await page.setViewportSize(PHONE);
            let stripped = 0;
            await page.route('**/rest/v1/rpc/get_entitlements', async (route) => {
                const response = await route.fetch();
                const real = (await response.json()) as Record<string, unknown>;
                const withoutQuote = { ...real };
                delete withoutQuote.quote;
                stripped += 1;
                await route.fulfill({ response, json: withoutQuote });
            });
            await fixLocaleAndTimezone(page);
            await signIn(page, stack, NEAR.email);
            const date = await seededEndDate(page, NEAR);
            await goToAccount(page, stack);

            await expectLocaleAndTimezone(page);
            await expectNotice(
                page,
                `Your free trial ends on ${date}. We couldn’t confirm the amount you agreed to, so Manage billing shows the charge. Cancel before then and you won’t be charged.`,
            );
            expect((await trialNotice(page).textContent()) ?? '').not.toMatch(/[$£€]|\d+ a (month|year)/);
            await expect
                .poll(() => page.getByText(/^Trial · \d+ days? left$/).allTextContents(), { timeout: SETTLE_MS })
                .toEqual([`Trial · ${NEAR.days} days left`]);
            outcome('Account shows uncertainty without guessed amount');

            await page.goto(new URL('/library', stack.base).href);
            await page.waitForURL(/\/library$/);
            const reminder = page.getByRole('status').filter({ hasText: /^Your Teacher trial ends/ });
            const reminderUnknown = `Your Teacher trial ends ${date}. We couldn’t confirm the amount you agreed to, so check Account before then, or cancel from Account.`;
            await expect
                .poll(
                    async () =>
                        (await reminder.locator('p').allTextContents()).map((text) => text.replace(/\s+/g, ' ').trim()),
                    { timeout: SETTLE_MS },
                )
                .toEqual([reminderUnknown]);
            expect((await reminder.textContent()) ?? '').not.toMatch(/[$£€]|\d+ a (month|year)/);
            outcome('Library reminder shows uncertainty without guessed amount');

            expect(stripped).toBeGreaterThan(0);
            expectNothingBlocked(policy);
        },
    );
});
