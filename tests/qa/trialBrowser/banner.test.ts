import type { BrowserContext, Page } from 'playwright';
import { expect } from 'vitest';
import { describeTrialBrowser, expectAccountPlan, signIn, type NetworkPolicy } from './harness';

const TRIAL_NEAR = 'qa-trial-near@cleffy.test';
const TRIAL_LATER = 'qa-trial-later@cleffy.test';
const TRIAL_ENDING = 'qa-trial-ending@cleffy.test';
const TRIAL_GBP = 'qa-trial-gbp@cleffy.test';
const GIFT_ENDING = 'qa-gift-ending@cleffy.test';
/** Vitest's default poll waits 1 s, about as long as the first Account page takes to load. */
const SETTLE_MS = 20_000;

type ReminderRegionChange = {
    label: string;
    email: string;
    charge: string;
    stored: { amount_minor: number; currency: string; renewal_interval: string; tax_inclusive: boolean };
    browse: { country: string; code: string; interval: 'Monthly' | 'Annual'; price: string; symbol: string };
};

// Hand-written literals, not the app's formatter. £150 matches no catalog price in any region.
const REMINDER_REGION_CHANGES: readonly ReminderRegionChange[] = [
    {
        label: 'monthly USD',
        email: TRIAL_NEAR,
        charge: '$19 a month + tax',
        stored: { amount_minor: 1900, currency: 'usd', renewal_interval: 'month', tax_inclusive: false },
        browse: { country: 'United Kingdom', code: 'GB', interval: 'Monthly', price: '£18', symbol: '£' },
    },
    {
        label: 'annual GBP',
        email: TRIAL_GBP,
        charge: '£150 a year (VAT included)',
        stored: { amount_minor: 15000, currency: 'gbp', renewal_interval: 'year', tax_inclusive: true },
        browse: { country: 'Germany', code: 'DE', interval: 'Annual', price: '€210', symbol: '€' },
    },
];

const NOTHING_BLOCKED = { checkout: 0, portal: 0, billing: 0, mail: 0, function: 0, external: 0 };

/** Read over owner REST, not get_entitlements, so the expected date does not come from the code under test. */
const SEEDED_TRIAL_ENDS = `import('/src/lib/supabase.ts').then(async ({ getSupabase }) => {
    const { data, error } = await getSupabase()
        .from('subscriptions')
        .select('current_period_end')
        .eq('status', 'trialing');
    if (error) throw new Error(error.message);
    return data.map((row) =>
        new Date(row.current_period_end).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    );
})`;

const SEEDED_TRIAL_TERMS = `import('/src/lib/supabase.ts').then(async ({ getSupabase }) => {
    const { data, error } = await getSupabase()
        .from('subscriptions')
        .select('amount_minor, currency, renewal_interval, tax_inclusive')
        .eq('status', 'trialing');
    if (error) throw new Error(error.message);
    return data;
})`;

const trialReminders = (page: Page) => page.getByRole('status').filter({ hasText: /^Your Teacher trial ends/ });

const reminderText = async (page: Page) =>
    (await trialReminders(page).locator('p').allTextContents()).map((text) => text.replace(/\s+/g, ' ').trim());

async function settleLibrary(page: Page, email: string, plan: string) {
    await page.waitForURL(/\/library$/);
    await expect
        .poll(() => page.getByRole('heading', { name: 'Library', exact: true, level: 1 }).isVisible(), {
            timeout: SETTLE_MS,
        })
        .toBe(true);
    await expectAccountPlan(page, email, plan);
}

async function seededTrialEnd(page: Page): Promise<string> {
    const ends = (await page.evaluate(SEEDED_TRIAL_ENDS)) as string[];
    expect(ends).toHaveLength(1);
    return ends[0]!;
}

async function expectCleanContext(context: BrowserContext) {
    expect(await context.storageState()).toEqual({ cookies: [], origins: [] });
}

async function expectNoTrialReminderAcrossReload(
    page: Page,
    email: string,
    plan: string,
    outcome: (text: string) => void,
) {
    await settleLibrary(page, email, plan);
    expect(await trialReminders(page).count()).toBe(0);
    outcome('no trial reminder before reload');

    await page.reload();
    await settleLibrary(page, email, plan);
    expect(await trialReminders(page).count()).toBe(0);
    outcome('no trial reminder after reload');
}

function expectNothingBlocked(policy: NetworkPolicy) {
    expect(policy.blocked()).toEqual(NOTHING_BLOCKED);
}

describeTrialBrowser('Teacher trial reminder', (trial) => {
    trial.case(
        'qa-trial-near shows one trial reminder, opens Account, and stays dismissed after reload',
        async ({ page, context, stack, policy, outcome }) => {
            await expectCleanContext(context);
            await signIn(page, stack, TRIAL_NEAR);
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');

            const endDate = await seededTrialEnd(page);
            const reminders = trialReminders(page);
            expect(await reminders.count()).toBe(1);
            expect(await reminders.textContent()).toContain(`Your Teacher trial ends ${endDate}.`);
            outcome('one trial reminder with the seeded end date');

            await reminders.getByRole('link', { name: 'Account', exact: true }).click();
            await page.waitForURL(/\/account$/);
            await expect
                .poll(() => page.getByRole('heading', { name: 'Account', exact: true, level: 1 }).isVisible(), {
                    timeout: SETTLE_MS,
                })
                .toBe(true);
            const profile = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Profile' }) });
            await expect.poll(() => profile.getByText(TRIAL_NEAR).isVisible(), { timeout: SETTLE_MS }).toBe(true);
            await expect
                .poll(() => page.getByText(`Your free trial ends on ${endDate}.`, { exact: false }).isVisible(), {
                    timeout: SETTLE_MS,
                })
                .toBe(true);
            outcome('reminder link opened the signed-in account with its trial notice');

            await page.goBack();
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');
            expect(await reminders.count()).toBe(1);
            outcome('reminder still shown after returning');

            await reminders.getByRole('button', { name: 'Dismiss' }).click();
            await expect.poll(() => reminders.count(), { timeout: SETTLE_MS }).toBe(0);
            outcome('reminder dismissed');

            await page.reload();
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');
            expect(await reminders.count()).toBe(0);
            outcome('reminder stays dismissed after reload while still on trial');

            expectNothingBlocked(policy);
        },
    );

    for (const fixture of REMINDER_REGION_CHANGES) {
        trial.case(
            `${fixture.email.split('@')[0]} keeps its agreed ${fixture.label} reminder charge after browsing ${fixture.browse.country} prices`,
            async ({ page, context, stack, policy, outcome }) => {
                await expectCleanContext(context);
                await signIn(page, stack, fixture.email);
                await settleLibrary(page, fixture.email, 'Teacher · trial');
                const endDate = await seededTrialEnd(page);
                expect(await page.evaluate(SEEDED_TRIAL_TERMS)).toEqual([fixture.stored]);
                const sentence = `Your Teacher trial ends ${endDate}. Keep it and you’ll pay ${fixture.charge} then, or cancel from Account.`;
                await expect.poll(() => reminderText(page), { timeout: SETTLE_MS }).toEqual([sentence]);
                outcome('reminder names the agreed charge');

                await trialReminders(page).getByRole('link', { name: 'Account', exact: true }).click();
                await page.waitForURL(/\/account$/);
                await page.getByRole('button', { name: 'Change plan' }).click();
                const dialog = page.getByRole('dialog', { name: 'Plans' });
                await dialog.waitFor();
                await dialog.getByLabel('Prices for').selectOption({ label: fixture.browse.country });
                await dialog.getByRole('button', { name: fixture.browse.interval }).click();
                await dialog.getByText(fixture.browse.price, { exact: true }).waitFor();
                await dialog.getByRole('button', { name: 'Close' }).click();
                await dialog.waitFor({ state: 'hidden' });
                outcome(`browsed ${fixture.browse.country} ${fixture.browse.interval} prices and closed Change plan`);

                await page.reload();
                await page.waitForURL(/\/account$/);
                await page.goto(new URL('/library', stack.base).href);
                await settleLibrary(page, fixture.email, 'Teacher · trial');
                await expect.poll(() => reminderText(page), { timeout: SETTLE_MS }).toEqual([sentence]);
                expect((await trialReminders(page).textContent()) ?? '').not.toContain(fixture.browse.symbol);
                expect(await page.evaluate(() => localStorage.getItem('cleffy.billingCountry'))).toBe(
                    fixture.browse.code,
                );
                outcome(`reminder charge unchanged after reload with ${fixture.browse.code} stored`);

                await trialReminders(page).getByRole('button', { name: 'Dismiss' }).click();
                await expect.poll(() => trialReminders(page).count(), { timeout: SETTLE_MS }).toBe(0);
                await page.reload();
                await settleLibrary(page, fixture.email, 'Teacher · trial');
                expect(await trialReminders(page).count()).toBe(0);
                outcome('reminder stays dismissed after reload');

                expectNothingBlocked(policy);
            },
        );
    }

    trial.case(
        'qa-trial-near shows the reminder again in a clean context',
        async ({ page, context, stack, policy, outcome }) => {
            await expectCleanContext(context);
            await signIn(page, stack, TRIAL_NEAR);
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');

            const endDate = await seededTrialEnd(page);
            const reminders = trialReminders(page);
            expect(await reminders.count()).toBe(1);
            expect(await reminders.textContent()).toContain(`Your Teacher trial ends ${endDate}.`);
            outcome('one trial reminder in a clean context');

            expectNothingBlocked(policy);
        },
    );

    trial.case(
        'qa-trial-later (annual, 7 days left) has no trial reminder before or after reload',
        async ({ page, context, stack, policy, outcome }) => {
            await expectCleanContext(context);
            await signIn(page, stack, TRIAL_LATER);
            await expectNoTrialReminderAcrossReload(page, TRIAL_LATER, 'Teacher · trial', outcome);
            expectNothingBlocked(policy);
        },
    );

    trial.case(
        'qa-trial-ending (cancelling) has no trial reminder before or after reload',
        async ({ page, context, stack, policy, outcome }) => {
            await expectCleanContext(context);
            await signIn(page, stack, TRIAL_ENDING);
            await expectNoTrialReminderAcrossReload(page, TRIAL_ENDING, 'Teacher · trial', outcome);
            expectNothingBlocked(policy);
        },
    );

    trial.case(
        'qa-gift-ending shows its grant notice but no trial reminder before or after reload',
        async ({ page, context, stack, policy, outcome }) => {
            await expectCleanContext(context);
            await signIn(page, stack, GIFT_ENDING);
            await settleLibrary(page, GIFT_ENDING, 'Teacher');
            const grantNotice = page.getByRole('status').filter({ hasText: 'Your free Teacher access ends' });
            await expect.poll(() => grantNotice.count(), { timeout: SETTLE_MS }).toBe(1);
            outcome('grant notice shown');

            await expectNoTrialReminderAcrossReload(page, GIFT_ENDING, 'Teacher', outcome);
            expectNothingBlocked(policy);
        },
    );
});
