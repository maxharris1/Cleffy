// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { expect, it } from 'vitest';

const ROOT = process.cwd();
const CANONICAL = 'src/lib/isoCountryCodes.ts';
/** Start of the ISO 3166-1 alpha-2 list copied into legal/countries and billingRegion. */
const LIST_START =
    'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ';

const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory() ? walk(path) : [path];
    });

it('defines the ISO country-code list in one module', () => {
    const hits = walk(resolve(ROOT, 'src'))
        .filter((file) => /\.tsx?$/.test(file))
        .filter((file) => readFileSync(file, 'utf8').includes(LIST_START))
        .map((file) => relative(ROOT, file))
        .sort();
    expect(
        hits,
        `Define the ISO 3166-1 alpha-2 list once in ${CANONICAL} and import COUNTRY_CODES from there. Do not copy the list into feature modules.`,
    ).toEqual([CANONICAL]);
});
