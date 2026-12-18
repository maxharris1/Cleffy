import type { BrowserContext, Page } from 'playwright';
import { expect } from 'vitest';
import { describeTrialBrowser, expectAccountPlan, signIn, type NetworkPolicy } from './harness';

const TRIAL_NEAR = 'qa-trial-near@cleffy.test';
const TRIAL_LATER = 'qa-trial-later@cleffy.test';
const TRIAL_ENDING = 'qa-trial-ending@cleffy.test';
const GIFT_ENDING = 'qa-gift-ending@cleffy.test';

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

const trialReminders = (page: Page) => page.getByRole('status').filter({ hasText: /^Your Teacher trial ends/ });

async function settleLibrary(page: Page, email: string, plan: string) {
    await page.waitForURL(/\/library$/);
    await expect
        .poll(() => page.getByRole('heading', { name: 'Library', exact: true, level: 1 }).isVisible())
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
                .poll(() => page.getByRole('heading', { name: 'Account', exact: true, level: 1 }).isVisible())
                .toBe(true);
            const profile = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Profile' }) });
            await expect.poll(() => profile.getByText(TRIAL_NEAR).isVisible()).toBe(true);
            await expect
                .poll(() => page.getByText(`Your free trial ends on ${endDate}.`, { exact: false }).isVisible())
                .toBe(true);
            outcome('reminder link opened the signed-in account with its trial notice');

            await page.goBack();
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');
            expect(await reminders.count()).toBe(1);
            outcome('reminder still shown after returning');

            await reminders.getByRole('button', { name: 'Dismiss' }).click();
            await expect.poll(() => reminders.count()).toBe(0);
            outcome('reminder dismissed');

            await page.reload();
            await settleLibrary(page, TRIAL_NEAR, 'Teacher · trial');
            expect(await reminders.count()).toBe(0);
            outcome('reminder stays dismissed after reload while still on trial');

            expectNothingBlocked(policy);
        },
    );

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
            await expect.poll(() => grantNotice.count()).toBe(1);
            outcome('grant notice shown');

            await expectNoTrialReminderAcrossReload(page, GIFT_ENDING, 'Teacher', outcome);
            expectNothingBlocked(policy);
        },
    );
});
