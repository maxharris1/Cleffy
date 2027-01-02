import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { POSTGREST_MAX_ROWS, readAllRows, type PageResponse, type RangeableQuery } from '@/lib/readAllRows';

const configMaxRows = (): number => {
    const config = readFileSync(resolve(process.cwd(), 'supabase/config.toml'), 'utf8');
    const match = /^max_rows\s*=\s*(\d+)\s*$/m.exec(config);
    if (!match?.[1]) {
        throw new Error('Keep max_rows in supabase/config.toml [api], then set POSTGREST_MAX_ROWS to that value.');
    }
    return Number(match[1]);
};

interface TestRow {
    id: number;
}

const makeRows = (count: number): TestRow[] => Array.from({ length: count }, (_, id) => ({ id }));

const makePagedQuery = (rows: TestRow[], failOnPage?: { pageIndex: number; error: { message: string } }) => {
    const ranges: [number, number][] = [];
    const builders: RangeableQuery<TestRow>[] = [];

    const buildQuery = vi.fn((): RangeableQuery<TestRow> => {
        const pageIndex = builders.length;
        let used = false;
        const builder: RangeableQuery<TestRow> = {
            range: (from: number, to: number): Promise<PageResponse<TestRow>> => {
                expect(used).toBe(false);
                used = true;
                ranges.push([from, to]);
                if (failOnPage && failOnPage.pageIndex === pageIndex) {
                    return Promise.resolve({ data: null, error: failOnPage.error });
                }
                return Promise.resolve({ data: rows.slice(from, to + 1), error: null });
            },
        };
        builders.push(builder);
        return builder;
    });

    return { buildQuery, ranges };
};

describe('readAllRows', () => {
    it('keeps POSTGREST_MAX_ROWS equal to supabase/config.toml max_rows', () => {
        const maxRows = configMaxRows();
        expect(
            POSTGREST_MAX_ROWS,
            `Set POSTGREST_MAX_ROWS in src/lib/readAllRows.ts to supabase/config.toml max_rows (${maxRows}).`,
        ).toBe(maxRows);
    });

    it.each([
        {
            count: 0,
            expectedRanges: [[0, 999]],
        },
        {
            count: 999,
            expectedRanges: [[0, 999]],
        },
        {
            count: 1000,
            expectedRanges: [
                [0, 999],
                [1000, 1999],
            ],
        },
        {
            count: 1001,
            expectedRanges: [
                [0, 999],
                [1000, 1999],
            ],
        },
        {
            count: 2000,
            expectedRanges: [
                [0, 999],
                [1000, 1999],
                [2000, 2999],
            ],
        },
    ])(
        'reads all $count rows across $expectedRanges.length page(s) with a fresh query per page',
        async ({ count, expectedRanges }) => {
            const expected = makeRows(count);
            const { buildQuery, ranges } = makePagedQuery(expected);

            const actual = await readAllRows(buildQuery);

            expect(actual).toEqual(expected);
            expect(ranges).toEqual(expectedRanges);
            expect(buildQuery).toHaveBeenCalledTimes(expectedRanges.length);
        },
    );

    it('treats a null data response without error as an empty short page', async () => {
        const range = vi.fn().mockResolvedValue({ data: null, error: null });
        const buildQuery = vi.fn(() => ({ range }));

        const rows = await readAllRows<TestRow>(buildQuery);

        expect(rows).toEqual([]);
        expect(range).toHaveBeenCalledTimes(1);
        expect(range).toHaveBeenCalledWith(0, 999);
    });

    it('throws the exact page error on page 1 when errorPrefix is omitted', async () => {
        const pageError = { message: 'permission denied', code: '42501' };
        const { buildQuery, ranges } = makePagedQuery(makeRows(1500), { pageIndex: 0, error: pageError });

        await expect(readAllRows(buildQuery)).rejects.toBe(pageError);
        expect(ranges).toEqual([[0, 999]]);
        expect(buildQuery).toHaveBeenCalledTimes(1);
    });

    it('wraps the page error with cause when errorPrefix is provided', async () => {
        const pageError = { message: 'connection reset', code: '08006' };
        const { buildQuery, ranges } = makePagedQuery(makeRows(1500), { pageIndex: 0, error: pageError });

        const caught = await readAllRows(buildQuery, 'Could not load items').catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe('Could not load items: connection reset');
        expect((caught as Error).cause).toBe(pageError);
        expect(ranges).toEqual([[0, 999]]);
    });

    it('throws the page 2 error instead of returning a partial list and stops paging', async () => {
        const pageError = { message: 'statement timeout', code: '57014' };
        const { buildQuery, ranges } = makePagedQuery(makeRows(2500), { pageIndex: 1, error: pageError });

        await expect(readAllRows(buildQuery)).rejects.toBe(pageError);
        expect(ranges).toEqual([
            [0, 999],
            [1000, 1999],
        ]);
        expect(buildQuery).toHaveBeenCalledTimes(2);
    });

    it('wraps the page 2 error with cause and stops paging when errorPrefix is provided', async () => {
        const pageError = { message: 'statement timeout', code: '57014' };
        const { buildQuery, ranges } = makePagedQuery(makeRows(2500), { pageIndex: 1, error: pageError });

        const caught = await readAllRows(buildQuery, 'Could not load roster').catch((error: unknown) => error);

        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toBe('Could not load roster: statement timeout');
        expect((caught as Error).cause).toBe(pageError);
        expect(ranges).toEqual([
            [0, 999],
            [1000, 1999],
        ]);
        expect(buildQuery).toHaveBeenCalledTimes(2);
    });
});
