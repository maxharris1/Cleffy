import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ROOT = process.cwd();
const PAST_TEMPO_SAVE_MS = 700;
const SAME_STRIKE_S = 0.1;
const PAST_GLIDE_MS = 250;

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

    const withFixture = async (
        query: string,
        drive: (page: Page) => Promise<void>,
        options: {
            viewport?: { width: number; height: number };
            beforeLoad?: (page: Page) => Promise<void>;
            firstBar?: string;
        } = {},
    ) => {
        const page = await browser!.newPage({ viewport: options.viewport ?? { width: 1280, height: 800 } });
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
            if (options.beforeLoad) {
                await options.beforeLoad(page);
            }
            await page.goto(`${origin.href}tests/ui/fixtures/scorePractice.html${query}`);
            await page.getByText(options.firstBar ?? 'm. 0 / 14', { exact: true }).waitFor();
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

    it('offers Studio and names both passes of the repeated last bar', async () => {
        await withFixture('', async (page) => {
            await page.getByRole('button', { name: 'Studio', exact: true }).waitFor();
            const next = page.getByRole('button', { name: 'Next measure' });
            for (let n = 1; n <= 13; n++) {
                await next.click();
                await measureLabel(page, n).waitFor();
            }
            await next.click();
            await page.getByText('m. 14 (1st) / 14', { exact: true }).waitFor();
            await next.click();
            await page.getByText('m. 14 (2nd) / 14', { exact: true }).waitFor();
        });
    }, 60_000);

    it('plays without a page position or a review in the missing_anchor state', async () => {
        await withFixture('?state=missing_anchor', async (page) => {
            expect(await page.getByRole('button', { name: 'Play', exact: true }).isDisabled()).toBe(false);
            await page.getByRole('button', { name: 'Next measure' }).click();
            await measureLabel(page, 1).waitFor();
            expect(await page.locator('[data-render-scale] > .bg-accent\\/70').isVisible()).toBe(false);
        });
    }, 60_000);

    const waitForStrip = (page: Page, pageIndex: number) =>
        page.waitForFunction(
            (index) => {
                const canvas = document.querySelector<HTMLCanvasElement>(`canvas[data-strip-page="${index}"]`);
                if (!canvas?.width || getComputedStyle(canvas).visibility !== 'visible') {
                    return false;
                }
                const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
                return data.filter((value, i) => i % 4 === 0 && value < 128 && data[i + 3]! > 128).length > 1000;
            },
            pageIndex,
            { polling: 250, timeout: 20_000 },
        );

    const stripMarks = (page: Page) =>
        page.locator('canvas[data-strip-page]').evaluate((canvas) => {
            const rect = (element: Element) => element.getBoundingClientRect();
            const sheet = rect(canvas);
            const frame = rect(canvas.closest('[data-strip-frame]')!);
            const line = rect(document.querySelector('[data-strip-playhead]')!);
            const bar = rect(document.querySelector('[data-strip-highlight]')!);
            const room = rect(document.querySelector('[aria-label="Studio"]')!);
            const inside = (inner: DOMRect, outer: DOMRect) =>
                inner.left >= outer.left - 1 &&
                inner.right <= outer.right + 1 &&
                inner.top >= outer.top - 1 &&
                inner.bottom <= outer.bottom + 1;
            return {
                x: (line.x + line.width / 2 - sheet.x) / sheet.width,
                x0: (bar.left - sheet.x) / sheet.width,
                x1: (bar.right - sheet.x) / sheet.width,
                top: (bar.top - sheet.y) / sheet.height,
                bottom: (bar.bottom - sheet.y) / sheet.height,
                fits: inside(frame, room) && inside(bar, frame) && inside(line, frame),
            };
        });

    const watchStrip = (page: Page) =>
        page.evaluate(() => {
            const frames = { seen: 0, hidden: new Set<string>() };
            const sample = () => {
                const frame = document.querySelector('[data-strip-frame]')?.getBoundingClientRect();
                const marks = document.querySelectorAll('[data-strip-highlight], [data-strip-playhead]');
                if (frame && marks.length === 2) {
                    frames.seen += 1;
                    for (const mark of marks) {
                        const { top, bottom } = mark.getBoundingClientRect();
                        if (top < frame.top - 1 || bottom > frame.bottom + 1) {
                            const label = document.querySelector('[aria-label="Studio"]')!.textContent;
                            frames.hidden.add(/m\. \d+/.exec(label)?.[0] ?? label);
                        }
                    }
                }
                requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
            Object.assign(window, { __stripFrames: frames });
        });

    const watchedFrames = (page: Page) =>
        page.evaluate(() => {
            const { seen, hidden } = (window as unknown as { __stripFrames: { seen: number; hidden: Set<string> } })
                .__stripFrames;
            return { seen, hidden: [...hidden] };
        });

    const handGuide = (page: Page, name: 'Left' | 'Right') =>
        page.getByRole('group', { name: `${name} hand guide`, exact: true });

    const soundingNow = (page: Page, name: 'Left' | 'Right', pitch: string | RegExp) =>
        handGuide(page, name).getByRole('definition').first().getByText(pitch, { exact: true });

    type AudioLog = {
        contexts: number;
        destinationConnects: number;
        starts: { buffer: number; rate: number; at: number }[];
    };

    const recordAudio = async (page: Page) => {
        await page.addInitScript(() => {
            const log: AudioLog = { contexts: 0, destinationConnects: 0, starts: [] };
            const buffers: (AudioBuffer | null)[] = [];
            Object.assign(window, {
                __audioLog: log,
                AudioContext: new Proxy(AudioContext, {
                    construct(target, args, newTarget) {
                        log.contexts++;
                        return Reflect.construct(target, args, newTarget) as AudioContext;
                    },
                }),
            });
            AudioNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
                apply(target, node: AudioNode, args) {
                    if (args[0] === node.context.destination) {
                        log.destinationConnects++;
                    }
                    return Reflect.apply(target, node, args) as unknown;
                },
            });
            AudioBufferSourceNode.prototype.start = new Proxy(AudioBufferSourceNode.prototype.start, {
                apply(target, source: AudioBufferSourceNode, args) {
                    if (!buffers.includes(source.buffer)) {
                        buffers.push(source.buffer);
                    }
                    log.starts.push({
                        buffer: buffers.indexOf(source.buffer),
                        rate: source.playbackRate.value,
                        at: Number(args[0] ?? 0),
                    });
                    return Reflect.apply(target, source, args) as unknown;
                },
            });
        });
    };

    const probe = (page: Page) =>
        page.evaluate(() => ({
            ...(window as unknown as { __audioLog: AudioLog }).__audioLog,
            docOpens: performance.getEntriesByName('cleffy:pdf-doc-open').length,
        }));

    const waitForNewStart = (page: Page, startsBefore: number) =>
        page.waitForFunction(
            (count) => (window as unknown as { __audioLog: AudioLog }).__audioLog.starts.length > count,
            startsBefore,
            { timeout: 10_000 },
        );

    const duplicateStarts = (starts: AudioLog['starts']) =>
        starts.filter((a, i) =>
            starts
                .slice(i + 1)
                .some((b) => a.buffer === b.buffer && a.rate === b.rate && Math.abs(a.at - b.at) < SAME_STRIKE_S),
        );

    const expectOneSession = async (page: Page) =>
        expect(await probe(page)).toMatchObject({ contexts: 1, destinationConnects: 1, docOpens: 1 });

    it('keeps playing through the Studio page turn and returns paused on both Escape and Back', async () => {
        await withFixture(
            '',
            async (page) => {
                const studio = page.getByRole('button', { name: 'Studio', exact: true });
                const host = page.getByRole('region', { name: 'Studio', exact: true });
                const back = host.getByRole('button', { name: 'Back to score' });
                const seek = host.getByRole('slider', { name: 'Seek position' });
                const play = page.getByRole('button', { name: 'Play', exact: true });
                const pause = page.getByRole('button', { name: 'Pause', exact: true });
                const next = page.getByRole('button', { name: 'Next measure' });
                const previous = page.getByRole('button', { name: 'Previous measure' });
                for (let n = 1; n <= 7; n++) {
                    await next.click();
                    await measureLabel(page, n).waitFor();
                }
                await play.click();
                await page.getByRole('button', { name: 'Play', exact: true, pressed: true }).waitFor();
                await studio.click();
                await host.getByRole('heading', { name: 'Practice study' }).waitFor();
                await waitForStrip(page, 0);
                expect(await back.evaluate((button) => button === document.activeElement)).toBe(true);
                expect(await host.getByText('m. 7 / 14', { exact: true }).isVisible()).toBe(true);
                expect(await pause.getAttribute('aria-pressed')).toBe('true');
                await soundingNow(page, 'Left', /^(C2|G2)$/).waitFor();

                await host.getByText('m. 8 / 14', { exact: true }).waitFor();
                await soundingNow(page, 'Left', 'C3').waitFor();
                await waitForStrip(page, 1);
                await pause.click();
                await play.waitFor();
                await page.evaluate(
                    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
                );
                expect(await host.getByText('m. 8 / 14', { exact: true }).isVisible()).toBe(true);
                const pausedTick = await seek.inputValue();
                expect(Number(pausedTick)).toBeGreaterThanOrEqual(12000);
                expect(Number(pausedTick)).toBeLessThan(13440);
                const paused = await stripMarks(page);
                expect(paused.fits).toBe(true);
                expect(paused.x0).toBeCloseTo(0.0242, 2);
                expect(paused.x1).toBeCloseTo(0.2889, 2);
                expect(paused.x).toBeGreaterThanOrEqual(0.0894 - 0.001);
                expect(paused.x).toBeLessThan(paused.x1);

                const checkReturn = async (n: number, pageIndex: number, x: number) => {
                    await host.waitFor({ state: 'detached' });
                    expect(await studio.evaluate((button) => button === document.activeElement)).toBe(true);
                    expect(await measureLabel(page, n).isVisible()).toBe(true);
                    expect(await play.getAttribute('aria-pressed')).toBe('false');
                    expect(await pause.getAttribute('aria-pressed')).toBe('true');
                    await waitForNotation(page, pageIndex);
                    await expect.poll(async () => (await playheadOnPage(page, pageIndex)).x).toBeCloseTo(x, 2);
                    await expectOneSession(page);
                    const { starts } = await probe(page);
                    await page.waitForTimeout(500);
                    expect((await probe(page)).starts).toHaveLength(starts.length);
                };
                await page.keyboard.press('Escape');
                await checkReturn(8, 1, paused.x);
                await studio.click();
                await waitForStrip(page, 1);
                expect(await host.getByText('m. 8 / 14', { exact: true }).isVisible()).toBe(true);
                expect(await seek.inputValue()).toBe(pausedTick);
                expect(await play.getAttribute('aria-pressed')).toBe('false');

                await next.click();
                await measureLabel(page, 9).waitFor();
                await previous.click();
                await measureLabel(page, 8).waitFor();
                await previous.click();
                await measureLabel(page, 7).waitFor();
                await waitForStrip(page, 0);
                expect(await seek.inputValue()).toBe('10560');
                expect(await play.getAttribute('aria-pressed')).toBe('false');
                const turnedBack = await stripMarks(page);
                expect(turnedBack.fits).toBe(true);
                expect(turnedBack.x).toBeCloseTo(0.8046, 2);
                expect(turnedBack.x0).toBeCloseTo(0.7808, 2);
                expect(turnedBack.x1).toBeCloseTo(0.975, 2);
                await back.click();
                await checkReturn(7, 0, 0.8046);

                const startsBeforeResume = (await probe(page)).starts.length;
                expect(startsBeforeResume).toBeGreaterThan(0);
                await play.click();
                await waitForNewStart(page, startsBeforeResume);
                await pause.click();
                await expectOneSession(page);
                expect(duplicateStarts((await probe(page)).starts)).toEqual([]);
            },
            { beforeLoad: recordAudio },
        );
    }, 60_000);

    it.each([
        { width: 1280, height: 800 },
        { width: 390, height: 844 },
    ])(
        'follows the music in the Studio strip at $width px wide, then hands back to the score',
        async (viewport) => {
            const drive = async (page: Page) => {
                const studio = page.getByRole('button', { name: 'Studio', exact: true });
                const next = page.getByRole('button', { name: 'Next measure' });
                const host = page.getByRole('region', { name: 'Studio', exact: true });
                const back = host.getByRole('button', { name: 'Back to score' });

                await studio.click();
                await back.waitFor();
                await host.getByRole('heading', { name: 'Practice study' }).waitFor();
                await waitForStrip(page, 0);
                const first = await stripMarks(page);
                expect(first.x).toBeCloseTo(0.1761, 2);
                expect(first.fits).toBe(true);

                await watchStrip(page);
                for (let n = 1; n <= 8; n++) {
                    await next.click();
                    await measureLabel(page, n).waitFor();
                    await page.waitForTimeout(PAST_GLIDE_MS);
                }
                const watched = await watchedFrames(page);
                expect(watched.hidden).toEqual([]);
                expect(watched.seen).toBeGreaterThan(20);
                await waitForStrip(page, 1);
                expect(await host.getByText('m. 8 / 14', { exact: true }).isVisible()).toBe(true);
                const turned = await stripMarks(page);
                expect(turned.x).toBeCloseTo(0.0894, 2);
                expect(turned.x0).toBeCloseTo(0.0242, 2);
                expect(turned.x1).toBeCloseTo(0.2889, 2);
                expect(turned.top).toBeCloseTo(0.0715, 2);
                expect(turned.bottom).toBeCloseTo(0.4315, 2);
                expect(turned.fits).toBe(true);

                const sheet = (await page.locator('canvas[data-strip-page="1"]').boundingBox())!;
                await page.mouse.click(sheet.x + 0.8 * sheet.width, sheet.y + 0.25 * sheet.height);
                await measureLabel(page, 10).waitFor();

                await page.keyboard.press('Escape');
                expect(await host.count()).toBe(0);
                expect(await studio.evaluate((button) => button === document.activeElement)).toBe(true);
                await waitForNotation(page, 1);
                await expect.poll(async () => (await playheadOnPage(page, 1)).x).toBeCloseTo(0.6648, 2);

                await studio.click();
                await waitForStrip(page, 1);
                await back.click();
                expect(await host.count()).toBe(0);
                expect(await studio.evaluate((button) => button === document.activeElement)).toBe(true);
            };
            await withFixture('', drive, { viewport });
        },
        60_000,
    );

    describe('on a page of five uneven lines', () => {
        const LINES = [
            [0.015, 0.12],
            [0.235, 0.29],
            [0.302, 0.352],
            [0.422, 0.55],
            [0.697, 0.914],
        ] as const;
        const BAR_TICKS = 1920;
        const HALF_PIXEL = 0.5;

        interface Sample {
            at: 'commit' | 'frame';
            sheetTop: number;
            sheetHeight: number;
            stripWidth: number;
            marks: { top: number; bottom: number; overhang: number }[];
        }

        const printedLines = (page: Page) =>
            page.locator('canvas[data-strip-page="0"]').evaluate((element) => {
                const canvas = element as HTMLCanvasElement;
                const { data } = canvas
                    .getContext('2d')!
                    .getImageData(Math.round(0.1 * canvas.width), 0, 1, canvas.height);
                const dark = (y: number) => y >= 0 && y < canvas.height && data[y * 4]! < 128;
                const edges = Array.from({ length: canvas.height + 1 }, (_, y) => y).filter(
                    (y) => dark(y) !== dark(y - 1),
                );
                return { edges, height: canvas.height };
            });

        const recordStrip = (page: Page) =>
            page.evaluate(() => {
                const samples: Sample[] = [];
                const sample = (at: Sample['at']) => {
                    const strip = document.querySelector('[data-strip-frame]')!.getBoundingClientRect();
                    const sheet = document.querySelector('canvas[data-strip-page]')!.getBoundingClientRect();
                    const marks = ['[data-strip-highlight]', '[data-strip-playhead]'].map((mark) => {
                        const { top, bottom, left, right } = document.querySelector(mark)!.getBoundingClientRect();
                        return {
                            top: top - sheet.top,
                            bottom: bottom - sheet.top,
                            overhang: Math.max(
                                strip.top - top,
                                bottom - strip.bottom,
                                strip.left - left,
                                right - strip.right,
                            ),
                        };
                    });
                    samples.push({
                        at,
                        sheetTop: sheet.top - strip.top,
                        sheetHeight: sheet.height,
                        stripWidth: strip.width,
                        marks,
                    });
                };
                new MutationObserver(() => sample('commit')).observe(document.querySelector('[data-strip-frame]')!, {
                    attributes: true,
                    attributeFilter: ['style', 'class'],
                    subtree: true,
                });
                const everyFrame = () => {
                    sample('frame');
                    requestAnimationFrame(everyFrame);
                };
                requestAnimationFrame(everyFrame);
                Object.assign(window, { __stripSamples: samples });
            });

        const takeSamples = async (page: Page) => {
            await page.waitForTimeout(PAST_GLIDE_MS);
            return page.evaluate(() => (window as unknown as { __stripSamples: Sample[] }).__stripSamples.splice(0));
        };

        const lineMarked = ({ marks, sheetHeight }: Sample) =>
            1 +
            LINES.findIndex(([y0, y1]) =>
                marks.every(
                    ({ top, bottom }) =>
                        Math.abs(top - y0 * sheetHeight) <= HALF_PIXEL &&
                        Math.abs(bottom - y1 * sheetHeight) <= HALF_PIXEL,
                ),
            );

        const expectInView = (samples: readonly Sample[], lines: readonly number[]) => {
            const marked = samples.map(lineMarked);
            const changes = samples.filter((_, i) => i > 0 && marked[i] !== marked[i - 1]);
            expect(marked.filter((line, i) => line !== marked[i - 1])).toEqual(lines);
            expect(changes.every(({ at }) => at === 'commit')).toBe(true);
            const overhangs = samples.flatMap(({ marks }) => marks.map(({ overhang }) => overhang));
            expect(Math.max(...overhangs)).toBeLessThanOrEqual(HALF_PIXEL);
        };

        const offsetsOn = (samples: readonly Sample[], line: number) =>
            new Set(samples.filter((sample) => lineMarked(sample) === line).map(({ sheetTop }) => sheetTop)).size;

        it.each([
            { width: 1280, height: 800, resizedTo: 900 },
            { width: 390, height: 844, resizedTo: 340 },
        ])(
            'keeps both marks in the strip in every frame at $width px wide',
            async ({ width, height, resizedTo }) => {
                const drive = async (page: Page) => {
                    const host = page.getByRole('region', { name: 'Studio', exact: true });
                    const next = host.getByRole('button', { name: 'Next measure' });
                    const seek = host.getByRole('slider', { name: 'Seek position' });
                    await page.getByRole('button', { name: 'Studio', exact: true }).click();
                    await waitForStrip(page, 0);

                    const printed = await printedLines(page);
                    expect(printed.edges).toHaveLength(2 * LINES.length);
                    LINES.flat().forEach((y, i) => {
                        expect(Math.abs(printed.edges[i]! - y * printed.height)).toBeLessThanOrEqual(1);
                    });

                    await recordStrip(page);
                    expectInView(await takeSamples(page), [1]);

                    const step = async (from: number, to: number, motion: 'glide' | 'snap') => {
                        await next.click();
                        const samples = await takeSamples(page);
                        expectInView(samples, [from, to]);
                        const offsets = offsetsOn(samples, to);
                        if (motion === 'snap') {
                            expect(offsets).toBe(1);
                        } else {
                            expect(offsets).toBeGreaterThan(2);
                        }
                    };
                    await step(1, 2, 'snap');
                    await step(2, 3, 'glide');
                    await step(3, 4, 'snap');
                    await step(4, 5, 'snap');
                    await step(5, 2, 'snap');

                    await seek.fill('0');
                    expectInView(await takeSamples(page), [2, 1]);

                    for (const line of [1, 2]) {
                        await seek.fill(String(BAR_TICKS));
                        await takeSamples(page);
                        const caughtMoving = await seek.evaluate(
                            async (slider: HTMLInputElement, [glideTo, seekTo]) => {
                                const sheet = document.querySelector('canvas[data-strip-page]')!.parentElement!;
                                const moveTo = (tick: number) => {
                                    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
                                        slider,
                                        String(tick),
                                    );
                                    slider.dispatchEvent(new Event('input', { bubbles: true }));
                                };
                                const nextFrame = () => new Promise(requestAnimationFrame);
                                moveTo(glideTo!);
                                let glide: Animation | undefined;
                                for (let i = 0; i < 60 && !(Number(glide?.currentTime) > 0); i++) {
                                    await nextFrame();
                                    [glide] = sheet.getAnimations();
                                }
                                moveTo(seekTo!);
                                return glide?.playState === 'running';
                            },
                            [2 * BAR_TICKS, (line - 1) * BAR_TICKS],
                        );
                        expect(caughtMoving).toBe(true);
                        expectInView(await takeSamples(page), [2, 3, line]);
                    }

                    for (const newWidth of [resizedTo, width]) {
                        await page.setViewportSize({ width: newWidth, height });
                        const samples = await takeSamples(page);
                        expectInView(samples, [2]);
                        expect(new Set(samples.map(({ stripWidth }) => stripWidth)).size).toBe(2);
                    }
                };
                await withFixture('?state=five_lines', drive, {
                    viewport: { width, height },
                    firstBar: 'm. 1 / 5',
                });
            },
            60_000,
        );
    });

    it('keeps a muted hand, slower tempo and loop from Studio on a phone', async () => {
        await withFixture(
            '',
            async (page) => {
                const studio = page.getByRole('button', { name: 'Studio', exact: true });
                const host = page.getByRole('region', { name: 'Studio', exact: true });
                const next = page.getByRole('button', { name: 'Next measure' });
                const muteLeft = page.getByRole('button', { name: 'Mute left hand' });
                const rightLevel = page.getByLabel('Right hand volume');
                const tempo = page.getByLabel('Tempo in beats per minute');
                const loopEdges = page
                    .getByText('Looping bars')
                    .locator('..')
                    .getByText(/^m\. \d+$/);
                const overflows = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
                const playBriefly = async () => {
                    const { length } = (await probe(page)).starts;
                    await page.getByRole('button', { name: 'Play', exact: true }).click();
                    await waitForNewStart(page, length);
                    await page.getByRole('button', { name: 'Pause', exact: true }).click();
                };

                await studio.click();
                await waitForStrip(page, 0);
                await playBriefly();
                await page.getByRole('button', { name: 'Rewind to start' }).click();
                await measureLabel(page, 0).waitFor();
                await next.click();
                await measureLabel(page, 1).waitFor();
                await muteLeft.click();
                await rightLevel.fill('40');
                expect(await rightLevel.inputValue()).toBe('40');
                await tempo.fill('72');
                await tempo.press('Enter');
                await page.getByRole('button', { name: 'Loop a few bars' }).click();
                await page.getByRole('button', { name: 'Move loop end back one bar' }).click();
                const loop = await loopEdges.allInnerTexts();
                expect(loop).toHaveLength(2);

                await handGuide(page, 'Left').getByText('Muted', { exact: true }).waitFor();
                await soundingNow(page, 'Left', 'C3').waitFor();
                await soundingNow(page, 'Right', 'E5 G5').waitFor();
                expect(await overflows()).toBe(false);
                expect((await stripMarks(page)).fits).toBe(true);
                const outside = await host.evaluate((room) =>
                    [...room.querySelectorAll('button, input, [data-studio-guide]')]
                        .filter((element) => {
                            const box = element.getBoundingClientRect();
                            return (
                                box.left < 0 ||
                                box.top < 0 ||
                                box.right > window.innerWidth ||
                                box.bottom > window.innerHeight
                            );
                        })
                        .map((element) => element.getAttribute('aria-label') ?? element.textContent),
                );
                expect(outside).toEqual([]);

                await host.getByRole('button', { name: 'Back to score' }).click();
                await host.waitFor({ state: 'detached' });
                expect(await loopEdges.allInnerTexts()).toEqual(loop);
                await page.getByRole('button', { name: 'Show playback options' }).click();
                expect(await muteLeft.getAttribute('aria-pressed')).toBe('true');
                expect(await rightLevel.inputValue()).toBe('40');
                expect(await tempo.inputValue()).toBe('72');
                expect(await overflows()).toBe(false);

                await studio.click();
                await waitForStrip(page, 0);
                await handGuide(page, 'Left').getByText('Muted', { exact: true }).waitFor();
                await soundingNow(page, 'Left', 'C3').waitFor();
                expect(await muteLeft.getAttribute('aria-pressed')).toBe('true');
                expect(await rightLevel.inputValue()).toBe('40');
                expect(await tempo.inputValue()).toBe('72');
                expect(await loopEdges.allInnerTexts()).toEqual(loop);
                await page.keyboard.press('Escape');
                await host.waitFor({ state: 'detached' });
                await playBriefly();
                await expectOneSession(page);
            },
            { viewport: { width: 390, height: 844 }, beforeLoad: recordAudio },
        );
    }, 60_000);

    it('marks nothing on the Studio strip in the missing_anchor state', async () => {
        await withFixture('?state=missing_anchor', async (page) => {
            const host = page.getByRole('region', { name: 'Studio', exact: true });
            const marks = page.locator('[data-strip-playhead], [data-strip-highlight]');
            await page.getByRole('button', { name: 'Studio', exact: true }).click();
            await waitForStrip(page, 0);
            for (let n = 1; n <= 8; n++) {
                await page.getByRole('button', { name: 'Next measure' }).click();
                await measureLabel(page, n).waitFor();
                expect(await marks.count()).toBe(0);
            }
            await page.getByRole('button', { name: 'Previous measure' }).click();
            await measureLabel(page, 7).waitFor();
            expect(await marks.count()).toBe(0);

            await page.keyboard.press('Escape');
            await host.waitFor({ state: 'detached' });
            expect(await measureLabel(page, 7).isVisible()).toBe(true);
            expect(await page.locator('[data-render-scale] > .bg-accent\\/70').isVisible()).toBe(false);
            expect(await page.evaluate(() => performance.getEntriesByName('cleffy:pdf-doc-open').length)).toBe(1);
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
            await explanation.waitFor();
            const toggle = page.getByRole('button', { name: '1 thing to know about this play-along' });
            expect(await toggle.getAttribute('aria-expanded')).toBe('false');
            expect(await page.getByRole('list').count()).toBe(0);
            await toggle.click();
            expect(await toggle.getAttribute('aria-expanded')).toBe('true');
            await page.getByRole('list').getByText("Some bars don't match their time signature.").waitFor();
        });
    }, 60_000);

    it('holds Play for review on a phone until Preview anyway', async () => {
        await withFixture(
            '?state=meter_suspect',
            async (page) => {
                const hasOverflow = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

                const canvasBox = await page.locator('canvas[data-page-index="0"]').boundingBox();
                expect(canvasBox?.width ?? 0).toBeGreaterThan(200);
                expect(canvasBox?.height ?? 0).toBeGreaterThan(100);
                expect(await page.locator('[role="dialog"], [role="alertdialog"]').count()).toBe(0);

                const reason = page.getByText("Some bars don't match their time signature.");
                const preview = page.getByRole('button', { name: 'Preview anyway' });
                const play = page.getByRole('button', { name: 'Play', exact: true });
                await reason.waitFor();
                await preview.waitFor();
                expect(await play.isDisabled()).toBe(true);
                expect(await hasOverflow()).toBe(false);

                const previewBox = await preview.boundingBox();
                expect(previewBox).not.toBeNull();
                expect(previewBox!.x).toBeGreaterThanOrEqual(0);
                expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(390);

                await play.click({ force: true });
                await play.dispatchEvent('keydown', { key: 'Enter' });
                await play.dispatchEvent('keydown', { key: ' ' });
                await page.keyboard.press('Space');
                expect((await probe(page)).contexts).toBe(0);
                expect(await play.getAttribute('aria-pressed')).toBe('false');

                await preview.click();
                expect(await preview.count()).toBe(0);
                expect(await play.isDisabled()).toBe(false);
                expect(
                    await page
                        .getByRole('button', { name: '1 thing to know about this play-along' })
                        .getAttribute('aria-expanded'),
                ).toBe('false');
                expect(await hasOverflow()).toBe(false);

                await play.click();
                await page.waitForFunction(
                    () => (window as unknown as { __audioLog: AudioLog }).__audioLog.contexts > 0,
                    undefined,
                    { timeout: 10_000 },
                );
                await page.waitForFunction(
                    () => document.querySelector('button[aria-label="Play"]')?.getAttribute('aria-pressed') === 'true',
                    undefined,
                    { timeout: 10_000 },
                );
                await page.getByRole('button', { name: 'Pause', exact: true }).click();
            },
            {
                viewport: { width: 390, height: 844 },
                beforeLoad: recordAudio,
            },
        );
    }, 60_000);

    it.each([
        [1280, 800],
        [390, 844],
    ])(
        'explains a possible metronome misread before and after preview at %ix%i',
        async (width, height) => {
            await withFixture(
                '?state=check_pickup',
                async (page) => {
                    const advice =
                        'The metronome mark may have been read as a note. Check the pickup and tempo against the score.';
                    const hasOverflow = () =>
                        page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
                    const play = page.getByRole('button', { name: 'Play', exact: true });

                    await page.getByRole('status').getByText(advice, { exact: true }).waitFor();
                    expect(await play.isDisabled()).toBe(true);
                    expect(await hasOverflow()).toBe(false);

                    await page.getByRole('button', { name: 'Preview anyway' }).click();
                    expect(await page.getByText(advice, { exact: true }).count()).toBe(0);
                    expect(await play.isDisabled()).toBe(false);

                    const toggle = page.getByRole('button', { name: '1 thing to know about this play-along' });
                    const listed = page.getByRole('list').getByText(advice, { exact: true });
                    await toggle.click();
                    await listed.waitFor();
                    await toggle.click();
                    expect(await listed.count()).toBe(0);
                    await toggle.click();
                    await listed.waitFor();
                    expect(await hasOverflow()).toBe(false);
                },
                { viewport: { width, height } },
            );
        },
        60_000,
    );

    it('opens the ready state for an unknown state name', async () => {
        await withFixture('?state=nonsense', async (page) => {
            expect(await page.getByText(/to know about this play-along/).count()).toBe(0);
        });
    }, 60_000);
});
