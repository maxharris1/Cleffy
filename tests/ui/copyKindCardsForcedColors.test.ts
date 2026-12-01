import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium, type Browser, type Page } from 'playwright';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CopyKindCards } from '@/features/roster/CopyKindCards';
import type { CopyKind } from '@/types/database';

/**
 * The Assign dialog's "What do they get?" cards with the production CSS in a real
 * browser, in default and forced colors. Needs `npm run build` and a Chromium:
 *
 *     npm run build && CLEFFY_UI_CHROMIUM=/usr/bin/google-chrome npx vitest run tests/ui/copyKindCardsForcedColors.test.ts
 */

const CHROMIUM = process.env.CLEFFY_UI_CHROMIUM ?? '';
const ASSETS = resolve(process.cwd(), 'dist/assets');
const CSS = existsSync(ASSETS) ? readdirSync(ASSETS).find((name) => /^index-.*\.css$/.test(name)) : undefined;

const markup = (kind: CopyKind) =>
    renderToStaticMarkup(createElement(CopyKindCards, { kind, disabled: false, onChange: () => {} }));

type Forced = 'none' | 'active';

describe.skipIf(!CHROMIUM || !CSS)('Copy-kind cards in forced colors', () => {
    let browser: Browser;
    let dir: string;
    let stylesheet: string;

    beforeAll(async () => {
        browser = await chromium.launch({ executablePath: CHROMIUM });
        dir = mkdtempSync(join(tmpdir(), 'copy-kind-cards-'));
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

    const withPage = async <T>(kind: CopyKind, forcedColors: Forced, run: (page: Page) => Promise<T>) => {
        const file = join(dir, `${kind}-${forcedColors}.html`);
        writeFileSync(
            file,
            `<!doctype html><html><head><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="${pathToFileURL(stylesheet).href}"><style>*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body><div id="root" style="width:472px;padding:24px">${markup(kind)}</div></body></html>`,
        );
        const page = await browser.newPage({ viewport: { width: 520, height: 400 }, forcedColors });
        try {
            await page.goto(pathToFileURL(file).href);
            await page.evaluate(() => document.fonts.ready);
            return await run(page);
        } finally {
            await page.close();
        }
    };

    const firstCardPixels = (kind: CopyKind, forcedColors: Forced) =>
        withPage(kind, forcedColors, async (page) => {
            const radio = page.getByRole('radio', { name: /^A copy each/ });
            expect(await radio.isChecked()).toBe(kind === 'student');
            const card = page.locator('label').first();
            return {
                radio: (await radio.screenshot()).toString('base64'),
                card: (await card.screenshot()).toString('base64'),
            };
        });

    it.each<Forced>(['none', 'active'])(
        'shows which card is picked with forced-colors: %s',
        async (forcedColors) => {
            const [checked, unchecked] = await Promise.all([
                firstCardPixels('student', forcedColors),
                firstCardPixels('group', forcedColors),
            ]);

            expect(checked.radio).not.toBe(unchecked.radio);
            expect(checked.card).not.toBe(unchecked.card);
        },
        30_000,
    );

    it('outlines the picked card, not the other, in the system highlight color under forced colors', async () => {
        const borders = await withPage('student', 'active', (page) =>
            page.evaluate(() => {
                const probe = document.createElement('div');
                probe.style.color = 'Highlight';
                document.body.append(probe);
                const highlight = getComputedStyle(probe).color;
                return {
                    highlight,
                    cards: [...document.querySelectorAll('label')].map((card) => getComputedStyle(card).borderTopColor),
                };
            }),
        );

        expect(borders.cards[0]).toBe(borders.highlight);
        expect(borders.cards[1]).not.toBe(borders.highlight);
    }, 30_000);

    it('keeps the designed radio in default colors', async () => {
        const paint = await withPage('student', 'none', (page) =>
            page.getByRole('radio', { name: /^A copy each/ }).evaluate((radio) => {
                const style = getComputedStyle(radio);
                return { appearance: style.appearance, width: style.width, background: style.backgroundColor };
            }),
        );

        expect(paint).toEqual({ appearance: 'none', width: '20px', background: 'rgb(67, 56, 202)' });
    }, 30_000);
});
