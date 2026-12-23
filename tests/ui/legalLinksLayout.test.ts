import { chromiumPath } from '#qa/chromium';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium, type Browser, type Page } from 'playwright';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LegalLinks } from '@/features/legal/LegalLinks';
import { NotFoundPage } from '@/features/marketing/NotFoundPage';

/**
 * The legal footer line laid out with the production CSS in a real browser. Needs
 * `npm run build` and a Chromium:
 *
 *     npm run build && CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/legalLinksLayout.test.ts
 */

const CHROMIUM = chromiumPath() ?? '';
const ASSETS = resolve(process.cwd(), 'dist/assets');
const CSS = existsSync(ASSETS) ? readdirSync(ASSETS).find((name) => /^index-.*\.css$/.test(name)) : undefined;

const LABELS = ['Privacy', 'Children’s privacy', 'Terms', 'Refunds', 'Copyright', 'Report content'];

const REFERENCE = `<div style="position:absolute;left:0;top:0;width:max-content"><p id="reference" style="margin:0;font-size:13px;line-height:1.9;font-family:var(--font-sans)">${LABELS.map((label) => `<a href="#">${label}</a>`).join(' · ')}</p></div>`;

const routed = (element: ReactElement) =>
    renderToStaticMarkup(createElement(MemoryRouter, { initialEntries: ['/missing'] }, element));

const notFoundMarkup = () => routed(createElement(NotFoundPage));

const paperMarkup = (props: { withContact?: boolean; newTab?: boolean }) =>
    routed(createElement('div', { id: 'paper', style: { padding: '24px' } }, createElement(LegalLinks, props)));

type Setup = { width: number; height?: number; touch: boolean };

type LinkBox = { label: string; left: number; right: number; top: number; width: number; height: number };

const PAPER_LABELS = [...LABELS, 'support@cleffy.io'];

const PAPER_BASELINE = {
    coarse390: {
        rects: [
            [24, 24, 40, 16],
            [105.3, 24, 96.1, 16],
            [242.6, 24, 34.5, 16],
            [318.4, 24, 45.5, 16],
            [45.3, 68, 55.3, 16],
            [141.8, 68, 83.2, 16],
            [266.3, 68, 96.6, 16],
        ],
        hitWidths: [48, 104.1, 44, 53.5, 63.3, 91.2, 104.6],
    },
    fine1440: {
        rects: [
            [24, 24, 40, 16],
            [89.3, 24, 96.1, 16],
            [210.6, 24, 34.5, 16],
            [270.4, 24, 45.5, 16],
            [341.2, 24, 55.3, 16],
            [421.7, 24, 83.2, 16],
            [530.2, 24, 96.6, 16],
        ],
        hitWidths: PAPER_LABELS.map(() => null),
    },
};

const near = (value: number, tolerance: number) => expect.closeTo(value, -Math.log10(2 * tolerance));

const within = (value: number | null) => (value === null ? null : near(value, 0.5));

describe.skipIf(!CHROMIUM || !CSS)('Legal links layout', () => {
    let browser: Browser;
    let dir: string;
    let stylesheet: string;

    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: CHROMIUM });
        dir = mkdtempSync(join(tmpdir(), 'legal-links-'));
        stylesheet = join(dir, 'index.css');
        writeFileSync(
            stylesheet,
            readFileSync(join(ASSETS, CSS!), 'utf8').replaceAll('url(/assets/', `url(${pathToFileURL(ASSETS).href}/`),
        );
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const withPage = async <T>(markup: string, setup: Setup, run: (page: Page) => Promise<T>) => {
        const file = join(dir, `${Math.random().toString(36).slice(2)}.html`);
        writeFileSync(
            file,
            `<!doctype html><html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${pathToFileURL(stylesheet).href}"><style>*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body><div id="root">${markup}</div></body></html>`,
        );
        const page = await browser.newPage({
            viewport: { width: setup.width, height: setup.height ?? 844 },
            hasTouch: setup.touch,
        });
        try {
            await page.goto(pathToFileURL(file).href);
            await page.evaluate(async () => {
                await document.fonts.load('13px "Instrument Sans Variable"', 'Privacy');
                await document.fonts.ready;
            });
            return await run(page);
        } finally {
            await page.close();
        }
    };

    const linkBoxes = (page: Page, selector: string) =>
        page.evaluate(
            (selector) =>
                [...document.querySelectorAll<HTMLElement>(selector)].map((link) => {
                    const rect = link.getBoundingClientRect();
                    return {
                        label: link.textContent!,
                        left: rect.left,
                        right: rect.right,
                        top: rect.top,
                        width: rect.width,
                        height: rect.height,
                    };
                }),
            selector,
        );

    const sameRowGaps = (boxes: LinkBox[]) =>
        boxes.slice(1).flatMap((right, index) => {
            const left = boxes[index]!;
            return Math.abs(right.top - left.top) < 1
                ? [{ pair: `${left.label} → ${right.label}`, gap: right.left - left.right }]
                : [];
        });

    const missedTouches = (page: Page, selector: string) =>
        page.evaluate((selector) => {
            const missed: string[] = [];
            for (const link of document.querySelectorAll<HTMLElement>(selector)) {
                link.scrollIntoView({ block: 'center' });
                const rect = link.getBoundingClientRect();
                const left = rect.left + rect.width / 2 - 22;
                const top = rect.top + rect.height / 2 - 22;
                for (let x = 1; x < 44; x += 10.5) {
                    for (let y = 1; y < 44; y += 10.5) {
                        const hit = document.elementFromPoint(left + x, top + y);
                        if (!hit || !link.contains(hit)) {
                            missed.push(
                                `${link.textContent} ${x.toFixed(1)},${y.toFixed(1)} ${hit?.textContent ?? 'none'}`,
                            );
                        }
                    }
                }
            }
            return missed;
        }, selector);

    it('loads Instrument Sans from the built CSS', async () => {
        const loaded = await withPage(REFERENCE, { width: 390, touch: true }, (page) =>
            page.evaluate(() => document.fonts.check('13px "Instrument Sans Variable"', 'Privacy')),
        );
        expect(loaded).toBe(true);
    });

    it('spaces the 404 ink footer links like Flow-NotFound on a coarse-pointer phone', async () => {
        const layout = await withPage(notFoundMarkup() + REFERENCE, { width: 390, touch: true }, async (page) => ({
            coarse: await page.evaluate(() => matchMedia('(pointer: coarse)').matches),
            ours: await linkBoxes(page, 'main p:last-child a'),
            reference: await linkBoxes(page, '#reference a'),
            style: await page.evaluate(() => {
                const style = getComputedStyle(document.querySelector('main p:last-child a')!);
                return { fontSize: style.fontSize, fontFamily: style.fontFamily };
            }),
        }));
        expect(layout.coarse).toBe(true);
        expect(layout.ours.map((box) => box.label)).toEqual(LABELS);
        expect(layout.style.fontSize).toBe('13px');
        expect(layout.style.fontFamily).toMatch(/^"Instrument Sans Variable"/);
        for (const box of layout.ours) expect(box.height).toBeCloseTo(24.7, 1);

        const reference = new Map(sameRowGaps(layout.reference).map(({ pair, gap }) => [pair, gap]));
        const ours = sameRowGaps(layout.ours);
        expect(ours[0]).toEqual({ pair: 'Privacy → Children’s privacy', gap: near(7, 1) });
        expect(ours).toEqual(ours.map(({ pair }) => ({ pair, gap: near(reference.get(pair) ?? Number.NaN, 1) })));
    });

    it.each([
        ['the 404 ink footer', notFoundMarkup(), 'main p:last-child a'],
        ['the paper line', paperMarkup({}), '#paper a'],
        ['the paper line with contact', paperMarkup({ withContact: true }), '#paper a'],
        ['the paper line in a new tab', paperMarkup({ newTab: true }), '#paper a'],
    ])('lands every touch in the 44 px square around each link in %s', async (_name, markup, selector) => {
        const missed = await withPage(markup, { width: 390, touch: true }, (page) => missedTouches(page, selector));
        expect(missed).toEqual([]);
    });

    it.each([
        ['coarse390', { width: 390, touch: true }],
        ['fine1440', { width: 1440, touch: false }],
    ] as const)('keeps the paper line with contact where it was at %s', async (key, setup) => {
        const measured = await withPage(paperMarkup({ withContact: true }), setup, (page) =>
            page.evaluate(() =>
                [...document.querySelectorAll<HTMLElement>('#paper a')].map((link) => {
                    const rect = link.getBoundingClientRect();
                    const after = getComputedStyle(link, '::after');
                    const round = (value: number) => Math.round(value * 10) / 10;
                    return {
                        label: link.textContent!,
                        rect: [rect.left, rect.top, rect.width, rect.height].map(round),
                        hitWidth: after.content === 'none' ? null : round(Number.parseFloat(after.width)),
                    };
                }),
            ),
        );
        const { rects, hitWidths } = PAPER_BASELINE[key];
        expect(measured).toEqual(
            PAPER_LABELS.map((label, index) => ({
                label,
                rect: rects[index]!.map(within),
                hitWidth: within(hitWidths[index] ?? null),
            })),
        );
    });

    it.each([false, true])('keeps each paper link’s href, target and rel with newTab %s', async (newTab) => {
        const links = await withPage(paperMarkup({ withContact: true, newTab }), { width: 390, touch: true }, (page) =>
            page.evaluate(() =>
                [...document.querySelectorAll('#paper a')].map((link) => ({
                    href: link.getAttribute('href'),
                    target: link.getAttribute('target'),
                    rel: link.getAttribute('rel'),
                })),
            ),
        );
        const opened = newTab ? { target: '_blank', rel: 'noopener noreferrer' } : { target: null, rel: null };
        expect(links).toEqual([
            ...['/privacy', '/children-privacy', '/terms', '/refunds', '/copyright', '/report'].map((href) => ({
                href,
                ...opened,
            })),
            { href: expect.stringMatching(/^mailto:/), target: null, rel: null },
        ]);
    });
});
