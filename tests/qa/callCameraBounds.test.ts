import { existsSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const helper = '../../scripts/qa/check-call-camera-fit.mjs';
const { checkCallCameraFit } = await import(helper);
const chrome =
    process.env.CLEFFY_UI_CHROMIUM ||
    ['/usr/bin/google-chrome', '/usr/bin/chromium', chromium.executablePath()].find(existsSync);
const guidance = 'Your browser is blocking the camera. Allow it in the site settings, then try again.';

describe.skipIf(!chrome && !process.env.CI)('blocked camera preview in Chromium', () => {
    let browser: Browser;
    let page: Page;
    beforeAll(async () => {
        browser = await chromium.launch({ channel: 'chromium', executablePath: chrome });
    }, 60_000);
    afterAll(async () => browser?.close());

    beforeEach(async () => {
        page = await browser.newPage({ viewport: { width: 390, height: 844 } });
        await page.setContent(`
            <style>
                body { margin: 0; font: 16px/20px sans-serif }
                #preview { max-width: 440px; padding: 16px; text-align: center }
                p { margin: 0 0 12px }
                button { width: 104px; height: 40px }
            </style>
            <div role="dialog" aria-label="Call Ada">
                <div id="preview"><div>
                    <div role="alert"><p>${guidance}</p></div>
                    <button>Try again</button>
                </div></div>
                <button disabled>Call Ada</button>
            </div>
        `);
    });
    afterEach(async () => page.close());

    it.each([390, 1365])('measures wrapped guidance and the retry button at %i × 844', async (width) => {
        await page.setViewportSize({ width, height: 844 });
        const result = await checkCallCameraFit(page);
        expect(result).toMatchObject({ pass: true, callDisabled: true, message: { text: guidance } });
        expect(result.message.lines.length).toBeGreaterThan(1);
        expect(result.message.lines[1].top).toBeGreaterThan(result.message.lines[0].top);
        expect(result.retry.rect.right - result.retry.rect.left).toBe(104);
        expect(result.viewport.right).toBe(width);
    });

    it.each([390, 1365])('checks the optional browser guidance at %i × 844', async (width) => {
        await page.setViewportSize({ width, height: 844 });
        await page.getByRole('alert').evaluate((alert) => {
            const help = document.createElement('p');
            help.textContent =
                'Click the icon beside the address and open Site Settings to allow camera and microphone.';
            alert.append(help);
        });
        expect((await checkCallCameraFit(page)).pass).toBe(true);
        await page.addStyleTag({ content: '[role=alert] p + p { height: 3px; overflow: hidden }' });
        const result = await checkCallCameraFit(page);
        expect(result.message.fits).toBe(true);
        expect(result.retry.fits).toBe(true);
        expect(result.pass).toBe(false);
        expect(result.additionalGuidance[0].fits).toBe(false);
    });

    it('rejects text clipped inside its paragraph even when the paragraph fits', async () => {
        await page.addStyleTag({ content: 'p { height: 26px; overflow: hidden }' });
        const { pass, message, retry } = await checkCallCameraFit(page);
        expect(message.lines.at(-1).bottom).toBeGreaterThan(message.clip.bottom);
        expect(retry.fits).toBe(true);
        expect(pass).toBe(false);
    });

    it('rejects a retry button clipped by the scrollable dialog inside its border', async () => {
        await page.addStyleTag({
            content: '[role=dialog] { height: 100px; overflow-y: auto; border-block: 40px solid }',
        });
        const { pass, message, retry } = await checkCallCameraFit(page);
        expect(message.fits).toBe(true);
        expect(retry.rect.bottom).toBeGreaterThan(retry.clip.bottom);
        expect(pass).toBe(false);
    });

    it('rejects horizontal clipping of only the retry label', async () => {
        await page.addStyleTag({ content: '#preview button { width: 32px; overflow-x: clip; white-space: nowrap }' });
        const { pass, retry } = await checkCallCameraFit(page);
        expect(retry.rect.right).toBeLessThan(retry.clip.right);
        expect(retry.label.fits).toBe(false);
        expect(pass).toBe(false);
    });

    it('requires the action to stay inside the preview even with visible overflow', async () => {
        await page.addStyleTag({ content: '#preview { height: 60px }' });
        const result = await checkCallCameraFit(page);
        expect(result.retry.rect.bottom).toBeGreaterThan(result.preview.bottom);
        expect(result.pass).toBe(false);
    });

    it('rejects an offscreen line inside an otherwise unclipped preview', async () => {
        await page.addStyleTag({ content: '#preview { transform: translateX(-100px) }' });
        const { pass, message, retry } = await checkCallCameraFit(page);
        expect(message.lines[0].left).toBeLessThan(0);
        expect(retry.fits).toBe(true);
        expect(pass).toBe(false);
    });

    it.each(['Call Ada', 'Try again'])('rejects the wrong disabled state for %s', async (name) => {
        await page.getByRole('button', { name }).evaluate((button) => button.toggleAttribute('disabled'));
        expect(await checkCallCameraFit(page)).toMatchObject({ pass: false, retry: { fits: true } });
    });

    it('distinguishes a missing device from a blocked camera', async () => {
        await page.locator('p').evaluate((p) => (p.textContent = 'No camera or microphone found.'));
        expect(await checkCallCameraFit(page)).toMatchObject({ pass: false, message: { fits: true } });
    });
});
