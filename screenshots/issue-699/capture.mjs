// node capture.mjs <baseUrl> <outDir> <label> <states: paid|trial,...>
import { mkdirSync } from 'node:fs';
import { chromium, devices } from 'playwright';

const [baseUrl, outDir, label, statesArg] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const viewports = {
    desktop: { viewport: { width: 1440, height: 1100 } },
    iphone14: devices['iPhone 14'],
};
const browser = await chromium.launch({ executablePath: process.env.CAPTURE_CHROMIUM || undefined });
for (const [vpName, vp] of Object.entries(viewports)) {
    for (const mode of statesArg.split(',')) {
        for (const interval of ['Monthly', 'Annual']) {
            const context = await browser.newContext({ ...vp, locale: 'en-US', timezoneId: 'America/New_York' });
            await context.addInitScript(() => window.localStorage.setItem('cleffy.billingCountry', 'US'));
            const page = await context.newPage();
            await page.goto(`${baseUrl}/capture.html?trial=${mode === 'trial' ? 1 : 0}`);
            await page.getByRole('button', { name: interval, exact: true }).click();
            await page.getByRole('button', { name: 'Choose Teacher' }).click();
            await page.getByRole('heading', { level: 3 }).first().waitFor();
            const heading = await page.getByRole('heading', { level: 3 }).first().textContent();
            const button = await page.getByRole('button', { name: /^Continue/ }).textContent();
            await page.waitForTimeout(800);
            const file = `${outDir}/${label}-${mode}-${interval.toLowerCase()}-${vpName}.png`;
            await page.screenshot({ path: file, fullPage: true });
            console.log(`${file}\t${heading}\t${button}`);
            if (vpName !== 'desktop') {
                await page.getByRole('button', { name: /^Continue/ }).scrollIntoViewIfNeeded();
                const bottom = file.replace('.png', '-bottom.png');
                await page.screenshot({ path: bottom, fullPage: true });
                console.log(bottom);
            }
            await context.close();
        }
    }
}
await browser.close();
