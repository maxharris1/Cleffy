import { chromiumPath } from '#qa/chromium';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';
import { chromium, type Browser } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScoreCopy } from '@/features/roster/copyIndex';
import { CopySwitcherMenu } from '@/features/roster/CopySwitcherMenu';
import { ViewerHeader } from '@/features/viewer/ViewerHeader';
import { Button } from '@/ui/Button';

/**
 * The viewer's closed copy pill, laid out with the app's Tailwind CSS in a
 * real browser. Needs a Chromium:
 *
 *     CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/copySwitcherPillPhone.test.ts
 */

const CHROMIUM = chromiumPath() ?? '';
const ROOT = process.cwd();

const leo: ScoreCopy = {
    id: 'c-leo',
    originalId: 'orig',
    kind: 'student',
    members: [{ studentUserId: 'u-leo', rosterId: 'r-leo', name: 'Leo Park' }],
};
const group: ScoreCopy = {
    id: 'c-group',
    originalId: 'orig',
    kind: 'group',
    members: [
        { studentUserId: 'u-ana', rosterId: 'r-ana', name: 'Ana Ruiz' },
        { studentUserId: 'u-dev', rosterId: 'r-dev', name: 'Dev Patel' },
    ],
};

const pillMarkup = (current: ScoreCopy) =>
    renderToStaticMarkup(
        createElement(
            MemoryRouter,
            null,
            createElement(
                'header',
                { className: 'flex items-center bg-ink p-4' },
                createElement(CopySwitcherMenu, {
                    title: 'Chopin — Nocturne',
                    current: current.id,
                    originalId: 'orig',
                    copies: [leo, group],
                }),
            ),
        ),
    );

const PILLS = { student: pillMarkup(leo), group: pillMarkup(group) };

const quartet = (id: string, names: string[]): ScoreCopy => ({
    id,
    originalId: 'orig',
    kind: 'group',
    members: names.map((name, i) => ({ studentUserId: `u-${id}-${i}`, rosterId: `r-${id}-${i}`, name })),
});
// Same first names and last initials, so the open group's label is its members' full names.
const groupA = quartet('c-a', [
    'Alexandra Montgomery',
    'Benjamin Thompson',
    'Christopher Williams',
    'Isabella Rodriguez',
]);
const groupB = quartet('c-b', ['Alexandra Mitchell', 'Benjamin Taylor', 'Christopher Wilson', 'Isabella Robinson']);

const HEADER = renderToStaticMarkup(
    createElement(
        MemoryRouter,
        null,
        createElement(ViewerHeader, {
            backTo: '/library',
            backLabel: 'Back to library',
            title: 'Chopin — Nocturne',
            copy: createElement(CopySwitcherMenu, {
                title: 'Chopin — Nocturne',
                current: groupA.id,
                originalId: 'orig',
                copies: [groupA, groupB],
            }),
            primary: createElement(Button, { variant: 'inkPrimary', size: 'sm' }, 'Share'),
        }),
    ),
);
const MOBILE_AVATAR = ' max-sm:size-5 max-sm:text-[9px] max-sm:shadow-[0_0_0_1px_#1c1917]';

describe.skipIf(!CHROMIUM)('Copy pill on a phone', () => {
    let browser: Browser;
    let css: string;

    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: CHROMIUM });
        const src = resolve(ROOT, 'src');
        const compiler = await compile(readFileSync(resolve(src, 'index.css'), 'utf8'), {
            base: src,
            onDependency: () => {},
        });
        const candidates = new Scanner({ sources: [] }).scanFiles(
            [...Object.values(PILLS), HEADER].map((content) => ({ content, extension: 'html' })),
        );
        css = compiler.build(candidates);
    }, 60_000);

    afterAll(async () => {
        await browser?.close();
    });

    const measure = async (markup: string, width: number) => {
        const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
        try {
            await page.setContent(`<meta name="viewport" content="width=device-width"><style>${css}</style>${markup}`);
            return await page.evaluate(() => {
                const pill = document.querySelector('button')!;
                const avatar = pill.querySelector('span[aria-hidden="true"]')!;
                const box = pill.getBoundingClientRect();
                const border = parseFloat(getComputedStyle(pill).borderLeftWidth);
                const shadows = getComputedStyle(avatar).boxShadow.matchAll(
                    /(-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px (-?[\d.]+)px/g,
                );
                const ring = Math.max(0, ...[...shadows].map((shadow) => parseFloat(shadow[4]!)));
                const face = avatar.getBoundingClientRect();
                return {
                    pill: { width: box.width, height: box.height },
                    padding: {
                        left: box.left + border,
                        right: box.right - border,
                        top: box.top + border,
                        bottom: box.bottom - border,
                    },
                    ink: {
                        left: face.left - ring,
                        right: face.right + ring,
                        top: face.top - ring,
                        bottom: face.bottom + ring,
                    },
                };
            });
        } finally {
            await page.close();
        }
    };

    const inkInsideBorder = ({ padding, ink }: Awaited<ReturnType<typeof measure>>) =>
        ink.left >= padding.left &&
        ink.right <= padding.right &&
        ink.top >= padding.top &&
        ink.bottom <= padding.bottom;

    it.each(Object.entries(PILLS))(
        'keeps the %s avatar’s ring off a 44px pill’s border at 390px',
        async (_, markup) => {
            const layout = await measure(markup, 390);
            expect(layout.pill).toEqual({ width: 44, height: 44 });
            expect(layout.ink.left).toBeGreaterThanOrEqual(layout.padding.left);
            expect(layout.ink.right).toBeLessThanOrEqual(layout.padding.right);
            expect(layout.ink.top).toBeGreaterThanOrEqual(layout.padding.top);
            expect(layout.ink.bottom).toBeLessThanOrEqual(layout.padding.bottom);
        },
        30_000,
    );

    it.each(Object.entries(PILLS))(
        'catches the old 24px avatar with a 2px ring painting over the %s pill’s border',
        async (_, markup) => {
            expect(markup).toContain(MOBILE_AVATAR);
            expect(inkInsideBorder(await measure(markup.replace(MOBILE_AVATAR, ''), 390))).toBe(false);
        },
        30_000,
    );

    it.each(Object.entries(PILLS))(
        'keeps the %s avatar inside its labelled pill at 1024px',
        async (_, markup) => {
            const layout = await measure(markup, 1024);
            expect(layout.pill.width).toBeGreaterThan(44);
            expect(inkInsideBorder(layout)).toBe(true);
        },
        30_000,
    );

    it.each([640, 768, 1024, 1440])(
        'keeps a long group name’s pill, chevron and Share on screen in the viewer header at %ipx',
        async (width) => {
            const page = await browser.newPage({ viewport: { width, height: 900 } });
            try {
                await page.setContent(`<style>${css}</style>${HEADER}`);
                const layout = await page.evaluate(() => {
                    const pill = document.querySelector<HTMLElement>('button[aria-label^="Whose copy"]')!;
                    const right = (el: Element) => el.getBoundingClientRect().right;
                    return {
                        viewport: window.innerWidth,
                        title: document.querySelector('button[aria-expanded]')!.getBoundingClientRect().width,
                        scrollWidth: document.documentElement.scrollWidth,
                        label: pill.getAttribute('aria-label'),
                        pill: right(pill),
                        chevron: right(pill.querySelector('svg:last-child')!),
                        share: right([...document.querySelectorAll('button')].find((b) => b.textContent === 'Share')!),
                    };
                });
                expect(layout.label).toContain('Alexandra Montgomery');
                expect(layout.scrollWidth).toBeLessThanOrEqual(layout.viewport);
                expect(layout.pill).toBeLessThanOrEqual(layout.viewport);
                expect(layout.chevron).toBeLessThanOrEqual(layout.pill);
                expect(layout.share).toBeLessThanOrEqual(layout.viewport);
                expect(layout.title).toBeGreaterThan(0);
            } finally {
                await page.close();
            }
        },
        30_000,
    );
});
