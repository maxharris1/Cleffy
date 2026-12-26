import { describe, expect, it } from 'vitest';

import {
    readSubscriptionHistory,
    SUBSCRIPTION_HISTORY_MAX_PAGES,
    type SubscriptionPage,
    type SubscriptionPageLookup,
} from '../../supabase/functions/_shared/checkoutFlow';

const pagedSource = (pages: SubscriptionPage[] | ((cursor: string) => SubscriptionPageLookup)) => {
    const calls: string[] = [];
    const next = async (cursor: string): Promise<SubscriptionPageLookup> => {
        calls.push(cursor);
        if (typeof pages === 'function') return pages(cursor);
        const page = pages[calls.length - 1];
        if (!page) throw new Error(`Unexpected page request after ${cursor}`);
        return { ok: true, ...page };
    };
    return { calls, next };
};

const first: SubscriptionPage = {
    statuses: Array(100).fill('incomplete_expired'),
    lastId: 'sub_100',
    hasMore: true,
};

describe('readSubscriptionHistory', () => {
    it('retains a canceled subscription at position 101 after 100 abandoned sessions', async () => {
        const { calls, next } = pagedSource([{ statuses: ['canceled'], lastId: 'sub_101', hasMore: false }]);

        const history = await readSubscriptionHistory(first, next);

        expect(history).toEqual({
            complete: true,
            pages: 2,
            statuses: [...Array(100).fill('incomplete_expired'), 'canceled'],
        });
        expect(calls).toEqual(['sub_100']);
    });

    it('preserves all 150 abandoned statuses in page order', async () => {
        const second = { statuses: Array(50).fill('incomplete'), lastId: 'sub_150', hasMore: false };
        const { calls, next } = pagedSource([second]);
        const statuses = [...first.statuses, ...second.statuses];

        expect(await readSubscriptionHistory(first, next)).toEqual({ complete: true, pages: 2, statuses });
        expect(calls).toEqual(['sub_100']);
    });

    it('makes no requests when the first page is complete', async () => {
        const only = { statuses: ['incomplete'], lastId: 'sub_1', hasMore: false };
        const { calls, next } = pagedSource([]);

        expect(await readSubscriptionHistory(only, next)).toEqual({
            complete: true,
            pages: 1,
            statuses: ['incomplete'],
        });
        expect(calls).toEqual([]);
    });

    it('reports a failed second page without exposing partial history', async () => {
        const error = new Error('page unavailable');
        const { calls, next } = pagedSource(() => ({ ok: false, error }));

        expect(await readSubscriptionHistory(first, next)).toEqual({
            complete: false,
            reason: 'page_failed',
            pages: 1,
            error,
        });
        expect(calls).toEqual(['sub_100']);
    });

    it.each([
        { name: 'immediate repeat', ids: ['sub_100'], expected: ['sub_100'] },
        { name: 'non-adjacent repeat', ids: ['sub_200', 'sub_100'], expected: ['sub_100', 'sub_200'] },
        { name: 'missing second cursor', ids: [null], expected: ['sub_100'] },
    ])('stops on $name before requesting another page', async ({ ids, expected }) => {
        const { calls, next } = pagedSource(ids.map((lastId) => ({ ...first, lastId })));

        expect(await readSubscriptionHistory(first, next)).toEqual({
            complete: false,
            reason: 'repeated_cursor',
            pages: expected.length + 1,
        });
        expect(calls).toEqual(expected);
    });

    it('reports a missing first cursor even at the page limit', async () => {
        const { calls, next } = pagedSource([]);

        expect(await readSubscriptionHistory({ ...first, lastId: null }, next, 1)).toEqual({
            complete: false,
            reason: 'repeated_cursor',
            pages: 1,
        });
        expect(calls).toEqual([]);
    });

    it.each([
        { name: 'default', limit: undefined, pages: SUBSCRIPTION_HISTORY_MAX_PAGES },
        { name: 'custom', limit: 3, pages: 3 },
    ])('bounds an endless source at the $name limit of $pages pages', async ({ limit, pages }) => {
        const { calls, next } = pagedSource(() => {
            if (calls.length >= pages) throw new Error('Exceeded page limit');
            return { ok: true, ...first, lastId: `sub_${(calls.length + 1) * 100}` };
        });

        expect(await readSubscriptionHistory(first, next, limit)).toEqual({
            complete: false,
            reason: 'page_limit',
            pages,
        });
        expect(calls).toEqual(Array.from({ length: pages - 1 }, (_, index) => `sub_${(index + 1) * 100}`));
    });
});
