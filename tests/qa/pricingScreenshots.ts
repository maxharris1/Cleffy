import type { Page } from 'playwright';
import { expect } from 'vitest';

const PASSWORD = 'cleffy-local-test';

export async function loginSeededUser(page: Page, BASE: string, state: { email: string }) {
    await page.goto(`${BASE}/login`);
    await page.getByLabel('Email').fill(state.email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: 'Log in' }).click();
    await page.waitForURL(/\/library$/, { timeout: 20_000 });
}

async function capturePricing(page: Page, base: string, evidence: string, account: 'signed-out' | 'qa-new') {
    const signedIn = account === 'qa-new';
    await page.goto(`${base}/pricing`);
    await page.getByRole('link', { name: signedIn ? 'Open library' : 'Log in' }).waitFor();
    await page.getByRole('link', { name: 'Start free trial' }).waitFor();
    const actions = page.locator('[data-tier] a');
    expect(await actions.evaluateAll((links) => links.map((link) => link.getAttribute('href')))).toEqual(
        Array(signedIn ? 3 : 4).fill(signedIn ? '/library' : '/register'),
    );
    for (const [width, height] of [
        [1280, 800],
        [390, 844],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForFunction(() =>
            [...document.querySelectorAll('#plans .ink-rise')].every((item) => getComputedStyle(item).opacity === '1'),
        );
        await page.evaluate(async () => {
            await document.fonts.ready;
        });
        await page.screenshot({ path: `${evidence}/pricing/${account}-${width}x${height}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
}

export async function pricingScreenshots(page: Page, base: string, evidence: string) {
    await capturePricing(page, base, evidence, 'signed-out');
    await loginSeededUser(page, base, { email: 'qa-new@cleffy.test' });
    await capturePricing(page, base, evidence, 'qa-new');
}
