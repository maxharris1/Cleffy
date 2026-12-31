import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ROOT = process.cwd();
const PAST_TEMPO_SAVE_MS = 700;

describe('the score practice fixture stays out of production', () => {
    it('is named by no app source, page entry or build config', () => {
        const sources = readdirSync(join(ROOT, 'src'), { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name));
        const naming = [...sources, join(ROOT, 'index.html'), join(ROOT, 'vite.config.ts')].filter((file) =>
            readFileSync(file, 'utf8').includes('scorePractice'),
        );
        expect(naming).toEqual([]);
    });
});

describe.skipIf(!CHROMIUM)('the score practice fixture in Chromium', () => {
    let browser: Browser | undefined;
    let server: ViteDevServer | undefined;

    beforeAll(async () => {
        server = await createServer({
            configFile: resolve(ROOT, 'vite.config.ts'),
            root: ROOT,
            mode: 'test',
            cacheDir: resolve(ROOT, 'node_modules/.vite-score-practice'),
            logLevel: 'error',
            server: { host: '127.0.0.1', port: 0, hmr: false },
        });
        await server.listen();
        browser = await chromium.launch({ executablePath: CHROMIUM });
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
        await server?.close();
    });

    const measureLabel = (page: Page, n: number) => page.getByText(`m. ${n} / 14`, { exact: true });

    const waitForNotation = (page: Page, pageIndex: number) =>
        page.waitForFunction(
            (index) => {
                const canvas = document.querySelector<HTMLCanvasElement>(`canvas[data-page-index="${index}"]`);
                if (!canvas?.width || !canvas.height) {
                    return false;
                }
                const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
                return data.filter((value, i) => i % 4 === 0 && value < 128 && data[i + 3]! > 128).length > 1000;
            },
            pageIndex,
            { polling: 250, timeout: 20_000 },
        );

    // One in-page read: the follow glide moves the page between two boundingBox() calls.
    const playheadOnPage = (page: Page, pageIndex: number) =>
        page.locator(`canvas[data-page-index="${pageIndex}"]`).evaluate((canvas) => {
            const line = document.querySelector('[data-render-scale] > .bg-accent\\/70')!.getBoundingClientRect();
            const sheet = canvas.getBoundingClientRect();
            return {
                x: (line.x + line.width / 2 - sheet.x) / sheet.width,
                top: (line.y - sheet.y) / sheet.height,
                bottom: (line.y + line.height - sheet.y) / sheet.height,
            };
        });

    const withFixture = async (query: string, drive: (page: Page) => Promise<void>) => {
        const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
        const problems: string[] = [];
        const hosts = new Set<string>();
        const visit = (url: string) => {
            if (!/^(blob|data):/.test(url)) {
                hosts.add(new URL(url).host);
            }
        };
        page.on('pageerror', (error) => problems.push(error.message));
        page.on('console', (message) => {
            if (message.type() === 'error') {
                problems.push(message.text());
            }
        });
        page.on('websocket', (socket) => visit(socket.url()));
        page.context().on('request', (request) => visit(request.url()));
        const origin = new URL(server!.resolvedUrls!.local[0]!);
        try {
            await page.goto(`${origin.href}tests/ui/fixtures/scorePractice.html${query}`);
            await measureLabel(page, 0).waitFor();
            await waitForNotation(page, 0);
            await drive(page);
            expect(problems).toEqual([]);
            expect([...hosts]).toEqual([origin.host]);
        } finally {
            await page.close();
        }
    };

    it('keeps a muted hand and a new tempo through measure steps and a rewind', async () => {
        await withFixture('', async (page) => {
            const muteLeft = page.getByRole('button', { name: 'Mute left hand' });
            const tempo = page.getByLabel('Tempo in beats per minute');
            const next = page.getByRole('button', { name: 'Next measure' });
            expect(await tempo.inputValue()).toBe('96');
            expect(await muteLeft.getAttribute('aria-pressed')).toBe('false');
            expect(await page.getByText(/to know about this play-along/).count()).toBe(0);
            expect(await page.getByText(/older version of the analysis/).count()).toBe(0);

            await muteLeft.click();
            await tempo.fill('108');
            await tempo.press('Enter');
            await page.waitForTimeout(PAST_TEMPO_SAVE_MS);

            for (let n = 1; n <= 8; n++) {
                await next.click();
                await measureLabel(page, n).waitFor();
            }
            await waitForNotation(page, 1);
            const playhead = await playheadOnPage(page, 1);
            expect(playhead.x).toBeCloseTo(0.0894, 2);
            expect(playhead.top).toBeCloseTo(0.0715, 2);
            expect(playhead.bottom).toBeCloseTo(0.4315, 2);

            await page.getByRole('button', { name: 'Rewind to start' }).click();
            await measureLabel(page, 0).waitFor();
            expect((await playheadOnPage(page, 0)).x).toBeCloseTo(0.1761, 2);
            const leftHand = page.getByRole('button', { name: /mute left hand/i });
            expect(await leftHand.getAttribute('aria-pressed')).toBe('true');
            expect(await tempo.inputValue()).toBe('108');
        });
    }, 60_000);

    it('measures the playhead against its page while the view moves', async () => {
        await withFixture('', async (page) => {
            await page.getByRole('region', { name: 'Score' }).evaluate((score) => {
                score.animate([{ transform: 'none' }, { transform: 'translateY(-2000px)' }], {
                    duration: 1000,
                    iterations: Infinity,
                });
            });
            for (let sample = 0; sample < 30; sample++) {
                const playhead = await playheadOnPage(page, 0);
                expect(playhead.x).toBeCloseTo(0.1761, 2);
                expect(playhead.top).toBeCloseTo(0.1023, 2);
                expect(playhead.bottom).toBeCloseTo(0.4615, 2);
            }
        });
    }, 60_000);

    // Chrome logs a missing icon as a console error; Playwright's headless shell never requests one.
    it('names an icon the dev server serves', async () => {
        await withFixture('', async (page) => {
            const type = await page.evaluate(async () => {
                const icon = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href ?? '/favicon.ico';
                return (await fetch(icon)).headers.get('content-type') ?? '';
            });
            expect(type).toMatch(/^image\//);
        });
    }, 60_000);

    it('explains suspect meters in the meter_suspect state', async () => {
        await withFixture('?state=meter_suspect', async (page) => {
            const explanation = page.getByText("Some bars don't match their time signature.");
            expect(await explanation.count()).toBe(0);
            await page.getByRole('button', { name: '1 thing to know about this play-along' }).click();
            await explanation.waitFor();
        });
    }, 60_000);

    it('opens the ready state for an unknown state name', async () => {
        await withFixture('?state=nonsense', async (page) => {
            expect(await page.getByText(/to know about this play-along/).count()).toBe(0);
        });
    }, 60_000);
});
