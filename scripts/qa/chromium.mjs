import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { chromium } from 'playwright';

/**
 * The browser binary to launch, or undefined to let Playwright use its own.
 *
 * `CLEFFY_UI_CHROMIUM` always wins, even when it names a missing file, so a
 * wrong override fails loudly. Claude's hosted containers preinstall one
 * Chromium behind a fixed `chromium` link, which need not be the build this
 * checkout's Playwright expects; it is used only when that build is absent.
 *
 * @param {{ env?: Record<string, string | undefined>, ownBuild?: string }} [options]
 * @returns {string | undefined}
 */
export const chromiumPath = ({ env = process.env, ownBuild = chromium.executablePath() } = {}) => {
    if (env.CLEFFY_UI_CHROMIUM) return env.CLEFFY_UI_CHROMIUM;
    const hosted = join(env.PLAYWRIGHT_BROWSERS_PATH || '/opt/pw-browsers', 'chromium');
    if (!existsSync(hosted)) return undefined;
    return existsSync(ownBuild) ? ownBuild : hosted;
};
