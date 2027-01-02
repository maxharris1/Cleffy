import { chromiumPath } from '#qa/chromium';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';
import { chromium, type Browser, type Page } from 'playwright';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CopiesSubtitle, StudentPicker } from '@/features/library/LibraryPage';
import { PageHead } from '@/ui/PageHead';

/**
 * The Library's "Student copies" head and picker on a phone, laid out with the
 * app's Tailwind CSS and Instrument Sans in a real browser. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/libraryStudentCopiesPhone.test.ts
 */

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();
const MIN_TARGET = 44;

const ISABELLA = { id: 's-isabella', display_name: 'Isabella Jackson' };
const LONG_NAME = {
    id: 's-long',
    display_name: 'Maximiliana Alexandrina Featherstonehaugh-Montgomery-Abernathy',
};

const column = (children: ReactNode) =>
    renderToStaticMarkup(
        createElement(
            MemoryRouter,
            null,
            createElement(
                'div',
                { className: 'mx-auto w-full max-w-[100rem] px-4 sm:px-6 lg:px-10 py-8 lg:py-10', id: 'column' },
                createElement(
                    'div',
                    { className: 'library-shell min-w-0' },
                    createElement('div', { className: 'mx-auto max-w-[1280px]' }, children),
                ),
            ),
        ),
    );

const headMarkup = column(
    createElement(PageHead, {
        width: 'wide',
        eyebrow: `Student copies · ${ISABELLA.display_name}`,
        title: 'Library',
        subtitle: createElement(CopiesSubtitle, { student: ISABELLA }),
    }),
);

const pickerMarkup = column(
    createElement(
        'section',
        { className: 'mt-8' },
        createElement(
            'div',
            { className: 'flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-5' },
            createElement(
                'div',
                { className: 'flex min-w-0 flex-1 flex-wrap items-center gap-3' },
                createElement(StudentPicker, {
                    students: [LONG_NAME, ISABELLA],
                    value: LONG_NAME.id,
                    onChange: () => {},
                }),
            ),
        ),
    ),
);

const instrumentSans = () => {
    const file = resolve(
        ROOT,
        'node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2',
    );
    return `@font-face{font-family:'Instrument Sans Variable';font-weight:400 700;src:url(data:font/woff2;base64,${readFileSync(file).toString('base64')}) format('woff2')}`;
};

describe.skipIf(!CHROMIUM)('Library student copies on a phone', () => {
    let browser: Browser;
    let css: string;

    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: CHROMIUM });
        const src = resolve(ROOT, 'src');
        const compiler = await compile(readFileSync(resolve(src, 'index.css'), 'utf8'), {
            base: src,
            onDependency: () => {},
        });
        const candidates = new Scanner({ sources: [] }).scanFiles([
            { content: headMarkup, extension: 'html' },
            { content: pickerMarkup, extension: 'html' },
        ]);
        css = `${instrumentSans()}${compiler.build(candidates)}`;
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
    });

    const withPage = async <T>(markup: string, width: number, coarse: boolean, run: (page: Page) => Promise<T>) => {
        const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: coarse, isMobile: coarse });
        try {
            await page.setContent(`<meta name="viewport" content="width=device-width"><style>${css}</style>${markup}`);
            await page.evaluate(() => document.fonts.ready);
            expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(coarse);
            return await run(page);
        } finally {
            await page.close();
        }
    };

    /** For each line box of the link, how many vertical pixels at its middle hit the link. */
    const linkHits = (page: Page) =>
        page.evaluate(() => {
            const link = [...document.querySelectorAll('a')].find((a) => a.textContent === 'Open Isabella’s page')!;
            return [...link.getClientRects()].map((rect) => {
                const x = rect.left + rect.width / 2;
                let hits = 0;
                for (let y = Math.floor(rect.top) - 40; y <= Math.ceil(rect.bottom) + 40; y += 1) {
                    if (link.contains(document.elementFromPoint(x, y))) hits += 1;
                }
                return { width: rect.width, hits };
            });
        });

    it('wraps the student page link inline on a fine pointer at 390px, as on desktop', async () => {
        const lines = await withPage(headMarkup, 390, false, linkHits);
        expect(lines).toHaveLength(2);
    });

    it.each([390, 320])(
        'gives every part of the student page link a 44px-tall target on a %ipx touch phone',
        async (width) => {
            const lines = await withPage(headMarkup, width, true, linkHits);
            expect(lines.length).toBeGreaterThan(0);
            for (const line of lines) {
                expect(line.width).toBeGreaterThan(0);
                expect(line.hits).toBeGreaterThanOrEqual(MIN_TARGET);
            }
        },
        30_000,
    );

    it.each([390, 320])(
        'keeps the student picker with a long name inside a %ipx phone’s column',
        async (width) => {
            const layout = await withPage(pickerMarkup, width, true, (page) =>
                page.evaluate(() => {
                    const column = document.getElementById('column')!;
                    const style = getComputedStyle(column);
                    const box = column.getBoundingClientRect();
                    const select = document.querySelector('select')!;
                    const edges = (el: Element) => {
                        const { left, right } = el.getBoundingClientRect();
                        return { left, right };
                    };
                    return {
                        inner: {
                            left: box.left + parseFloat(style.paddingLeft),
                            right: box.right - parseFloat(style.paddingRight),
                        },
                        label: edges(select.closest('label')!),
                        select: edges(select),
                        scrollWidth: document.documentElement.scrollWidth,
                    };
                }),
            );
            expect(layout.scrollWidth).toBe(width);
            for (const part of [layout.label, layout.select]) {
                expect(part.left).toBeGreaterThanOrEqual(layout.inner.left);
                expect(part.right).toBeLessThanOrEqual(layout.inner.right);
            }
            expect(layout.select.right - layout.select.left).toBeGreaterThan(width / 2);
        },
        30_000,
    );
});
