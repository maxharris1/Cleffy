import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { chromiumPath } from '#qa/chromium';

describe('chromiumPath', () => {
    let browsers: string;
    let hosted: string;
    let ownBuild: string;

    beforeEach(() => {
        browsers = mkdtempSync(join(tmpdir(), 'chromium-path-'));
        hosted = join(browsers, 'chromium');
        ownBuild = join(browsers, 'chromium-1/chrome');
    });
    afterEach(() => rmSync(browsers, { recursive: true, force: true }));

    const install = (path: string) => {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, '');
    };
    const find = (override?: string) =>
        chromiumPath({ env: { PLAYWRIGHT_BROWSERS_PATH: browsers, CLEFFY_UI_CHROMIUM: override }, ownBuild });

    it('finds the hosted Chromium when Playwright’s own build is not installed', () => {
        install(hosted);
        expect(find()).toBe(hosted);
        expect(find('')).toBe(hosted);
    });

    it('prefers Playwright’s own build in a hosted container that has it', () => {
        install(hosted);
        install(ownBuild);
        expect(find()).toBe(ownBuild);
    });

    it('returns the explicit override unchanged, even when it is missing', () => {
        install(hosted);
        install(ownBuild);
        expect(find('/missing/chrome')).toBe('/missing/chrome');
    });

    it('leaves the choice to Playwright outside a hosted container', () => {
        expect(find()).toBeUndefined();
        install(ownBuild);
        expect(find()).toBeUndefined();
    });
});
