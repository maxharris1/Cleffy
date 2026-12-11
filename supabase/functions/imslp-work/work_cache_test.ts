import { assertEquals, assertNotEquals } from 'jsr:@std/assert@1';
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

import { fileBlockKey, parseAllFileCredits } from '../_shared/imslpFileBlocks.ts';
import {
    purgeExpiredWorkEditionsCache,
    readCachedFileCredits,
    readWorkEditionsCache,
    WORK_CACHE_TTL_MS,
    workCacheKey,
    writeWorkEditionsCache,
} from '../_shared/imslpWorkCache.ts';

interface StoredRow {
    cache_key: string;
    canonical_title: string;
    editions: unknown;
    credits: unknown;
    fetched_at: string;
}

const postgrestThenable = <T>(run: () => T): PromiseLike<T> => ({
    then<TResult1 = T, TResult2 = never>(
        onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): PromiseLike<TResult1 | TResult2> {
        return Promise.resolve().then(run).then(onfulfilled, onrejected);
    },
});

const makeFakeAdmin = () => {
    const rows = new Map<string, StoredRow>();
    const client = {
        from: () => ({
            select: () => ({
                eq: (_col: string, key: string) => ({
                    maybeSingle: () => Promise.resolve({ data: rows.get(key) ?? null, error: null }),
                }),
            }),
            upsert: (items: StoredRow[]) => {
                for (const row of items) {
                    rows.set(row.cache_key, row);
                }
                return Promise.resolve({ error: null });
            },
            delete: () => ({
                // Real PostgREST PostgrestFilterBuilder implements PromiseLike
                // (has .then, no .catch); returning a pure thenable proves
                // imslpWorkCache never calls .catch() on it.
                eq: (_col: string, key: string) =>
                    postgrestThenable(() => {
                        rows.delete(key);
                        return { error: null };
                    }),
                lt: (_col: string, cutoffIso: string) =>
                    postgrestThenable(() => {
                        for (const [k, row] of rows.entries()) {
                            if (row.fetched_at < cutoffIso) {
                                rows.delete(k);
                            }
                        }
                        return { error: null };
                    }),
            }),
        }),
    };
    return { rows, client: client as unknown as SupabaseClient };
};

Deno.test('workCacheKey follows MediaWiki canonical normalization without colliding post-initial case', () => {
    assertEquals(workCacheKey('  fur_Elise  '), 'Fur Elise');
    assertEquals(workCacheKey('Fur Elise'), 'Fur Elise');
    assertEquals(workCacheKey('nocturnes,_Op.9_(Chopin)'), 'Nocturnes, Op.9 (Chopin)');
    assertNotEquals(workCacheKey('Prelude_in_C,_BWV_846a'), workCacheKey('Prelude_in_C,_BWV_846A'));
});

Deno.test('parseAllFileCredits extracts editor, arranger, publisher, and year per file block', () => {
    const wikitext = `
{{#fte:imslpfile
|File Name 1=PMLP02312-Chopin_Nocturnes_Mikuli.pdf
|Editor={{LinkEd|Carl|Mikuli|1821|1897}}
|Publisher Information={{P|Kistner|Leipzig||1879|5351}}
|Date Submitted=2008/01/01
}}
{{#fte:imslpfile
|File Name 1=PMLP02312-Arr_Liszt.pdf
|Arranger={{LinkArr|Franz|Liszt}}
|Publisher Information={{P|Schlesinger|Berlin||1882}}
}}
`;
    const credits = parseAllFileCredits(wikitext);
    const mikuli = credits[fileBlockKey('PMLP02312-Chopin_Nocturnes_Mikuli.pdf')];
    assertEquals(mikuli?.editor, 'Carl Mikuli');
    assertEquals(mikuli?.publisher, 'Kistner');
    assertEquals(mikuli?.year, 1879);

    const liszt = credits[fileBlockKey('PMLP02312-Arr_Liszt.pdf')];
    assertEquals(liszt?.arranger, 'Franz Liszt');
    assertEquals(liszt?.publisher, 'Schlesinger');
    assertEquals(liszt?.year, 1882);
});

Deno.test(
    'imslpWorkCache stores under both requested and canonical keys, deletes expired rows on read, and supports periodic purge',
    async () => {
        const { rows, client } = makeFakeAdmin();
        const editions = [
            {
                filename: 'PMLP02312-Chopin.pdf',
                size: 12345,
                mime: 'application/pdf',
                description: 'Complete Score',
                publisher: 'Breitkopf',
                year: 1880,
                plate: null,
                urtext: false,
                arrangement: false,
                editor: 'Mikuli',
                arranger: null,
                pages: 12,
            },
        ];
        const credits = {
            [fileBlockKey('PMLP02312-Chopin.pdf')]: {
                editor: 'Mikuli',
                arranger: null,
                publisher: 'Breitkopf',
                year: 1880,
            },
        };

        await writeWorkEditionsCache(
            client,
            'Nocturne_Op.9_(Chopin)',
            'Nocturnes,_Op.9_(Chopin,_Frédéric)',
            editions,
            credits,
        );

        assertEquals(rows.has(workCacheKey('Nocturne_Op.9_(Chopin)')), true);
        assertEquals(rows.has(workCacheKey('Nocturnes,_Op.9_(Chopin,_Frédéric)')), true);

        const hit = await readWorkEditionsCache(client, 'Nocturne_Op.9_(Chopin)');
        assertEquals(hit?.canonicalTitle, 'Nocturnes,_Op.9_(Chopin,_Frédéric)');
        assertEquals(hit?.editions.length, 1);

        const fileCredits = await readCachedFileCredits(client, 'Nocturne_Op.9_(Chopin)', 'PMLP02312-Chopin.pdf');
        assertEquals(fileCredits?.editor, 'Mikuli');

        // Past 7-day TTL returns null and deletes the expired row on read.
        const expired = await readWorkEditionsCache(
            client,
            'Nocturne_Op.9_(Chopin)',
            Date.now() + WORK_CACHE_TTL_MS + 1000,
        );
        assertEquals(expired, null);
        assertEquals(rows.has(workCacheKey('Nocturne_Op.9_(Chopin)')), false);

        // Periodic purge removes remaining expired rows while preserving fresh ones.
        const freshKey = workCacheKey('Fresh_Work_(Bach)');
        rows.set(freshKey, {
            cache_key: freshKey,
            canonical_title: 'Fresh_Work_(Bach)',
            editions,
            credits,
            fetched_at: new Date(Date.now() + WORK_CACHE_TTL_MS).toISOString(),
        });
        await purgeExpiredWorkEditionsCache(client, Date.now() + WORK_CACHE_TTL_MS + 1000);
        assertEquals(rows.has(workCacheKey('Nocturnes,_Op.9_(Chopin,_Frédéric)')), false);
        assertEquals(rows.has(freshKey), true);
    },
);
