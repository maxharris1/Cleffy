// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

import { retryDelayMs } from '../../supabase/functions/_shared/retryDelay';

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', 'dist', '.git', 'coverage']);
const TS_FORMULA = /60_?000\s*\*\s*2\s*\*\*/;
const SQL_CURVE =
    /least\s*\(\s*interval\s+'6 hours'\s*,\s*interval\s+'1 minute'\s*\*\s*power\s*\(\s*2\s*,\s*least\s*\(\s*greatest\s*\([^)]+\s*-\s*1\s*,\s*0\s*\)\s*,\s*20\s*\)\s*\)\s*\)/gi;

const hasTsFormula = (source: string): boolean => TS_FORMULA.test(source);

const sqlDrift = (source: string): boolean => /power\s*\(\s*2\s*,/i.test(source.replace(SQL_CURVE, ''));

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
            .filter((file) => hasTsFormula(readFileSync(file, 'utf8')))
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
                return sqlDrift(readFileSync(file, 'utf8')) ? [relative(ROOT, file)] : [];
            });
        expect(
            drifted,
            "SQL mail retry must be least(interval '6 hours', interval '1 minute' * power(2, least(greatest(<attempts> - 1, 0), 20))), " +
                'the same curve as retryDelayMs in supabase/functions/_shared/retryDelay.ts.',
        ).toEqual([]);
    });

    it('flags a doubling copy that dropped the underscores or the spaces', () => {
        const sample = (digits: string, gap: string) => `${digits}${gap}*${gap}2${gap}**attempts`;
        expect(hasTsFormula(sample('60000', ' '))).toBe(true);
        expect(hasTsFormula(sample('60_000', ''))).toBe(true);
        expect(hasTsFormula(['60_000', '2 **'].join('", "'))).toBe(false);
    });

    it('flags an uppercase power curve and accepts the same curve wrapped across lines', () => {
        const droppedCap =
            "least(interval '6 hours', interval '1 minute' * POWER(2, least(greatest(attempts - 1, 0), 8)))";
        const wrapped = `least(
            interval '6 hours',
            interval '1 minute' * power(2, least(greatest(attempts - 1, 0), 20)))`;
        expect(sqlDrift(droppedCap)).toBe(true);
        expect(sqlDrift(wrapped)).toBe(false);
    });
});
