// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage']);
const TS_FORMULA = ['60_000', '2 **'].join(' * ');
const SQL_CURVE =
    /least\(interval '6 hours', interval '1 minute' \* power\(2, least\(greatest\([^)]+ - 1, 0\), 20\)\)\)/g;

const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (SKIP.has(entry.name)) return [];
        const path = join(dir, entry.name);
        return entry.isDirectory() ? filesUnder(path) : [path];
    });

describe('retryDelayMs', () => {
    it('starts at one minute, doubles, and stops at six hours', () => {
        expect(retryDelayMs(1)).toBe(60_000);
        expect(retryDelayMs(2)).toBe(2 * 60_000);
        expect(retryDelayMs(9)).toBe(256 * 60_000);
        expect(retryDelayMs(10)).toBe(6 * 60 * 60_000);
        expect(retryDelayMs(30)).toBe(6 * 60 * 60_000);
    });

    it('is the only TypeScript copy of the mail retry curve', () => {
        const copies = filesUnder(ROOT)
            .filter((file) => file.endsWith('.ts') || file.endsWith('.tsx'))
            .filter((file) => relative(ROOT, file) !== 'supabase/functions/_shared/retryDelay.ts')
            .filter((file) => readFileSync(file, 'utf8').includes(TS_FORMULA))
            .map((file) => relative(ROOT, file));
        expect(
            copies,
            'Call retryDelayMs from supabase/functions/_shared/retryDelay.ts. ' +
                'Copying the doubling formula drops the six-hour cap, which tests/support/resendInbound.test.ts did.',
        ).toEqual([]);
    });

    it('keeps every SQL copy on that same six-hour curve', () => {
        const drifted = filesUnder(ROOT)
            .filter((file) => file.endsWith('.sql'))
            .flatMap((file) => {
                const stripped = readFileSync(file, 'utf8').replace(SQL_CURVE, '');
                return stripped.includes('power(2,') ? [relative(ROOT, file)] : [];
            });
        expect(
            drifted,
            "SQL mail retry must be least(interval '6 hours', interval '1 minute' * power(2, least(greatest(<attempts> - 1, 0), 20))), " +
                'the same curve as retryDelayMs in supabase/functions/_shared/retryDelay.ts.',
        ).toEqual([]);
    });
});
