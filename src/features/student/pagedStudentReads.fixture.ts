import { createClient } from '@supabase/supabase-js';
import { vi } from 'vitest';

import * as supabase from '@/lib/supabase';
import type { Database } from '@/types/database';

type Row = { id: string } & Record<string, string | null>;

const transport = vi.fn<(input: RequestInfo | URL) => Promise<Response>>();
const client = createClient<Database>('http://postgrest.test', 'anon-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: transport },
});

export const serveRows = (tables: Record<string, Row[]>) => {
    const documentBatches: string[][] = [];
    transport.mockImplementation(async (input) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const table = url.pathname.split('/').at(-1)!;
        const params = url.searchParams;
        let rows = [...tables[table]!];
        for (const [key, filter] of params) {
            if (filter.startsWith('eq.')) {
                rows = rows.filter((row) => row[key] === filter.slice(3));
            } else if (filter === 'is.null') {
                rows = rows.filter((row) => row[key] === null);
            } else if (filter === 'not.is.null') {
                rows = rows.filter((row) => row[key] !== null);
            } else if (table === 'documents' && key === 'id' && filter.startsWith('in.(')) {
                const ids = filter.slice(4, -1).split(',');
                documentBatches.push(ids);
                rows = rows.filter((row) => ids.includes(row.id));
            }
        }
        const offset = Number(params.get('offset'));
        const limit = Math.min(Number(params.get('limit') ?? 1000), 1000);
        const order = params.get('order')?.split(',') ?? [];
        // Postgres can return tied rows in a different order on the next page.
        if (offset) rows.reverse();
        rows.sort((a, b) => {
            for (const column of order) {
                const [key = '', direction] = column.split('.');
                const cmp = String(a[key]).localeCompare(String(b[key]));
                if (cmp) return direction === 'desc' ? -cmp : cmp;
            }
            return 0;
        });
        return Response.json(rows.slice(offset, offset + limit));
    });
    vi.spyOn(supabase, 'getSupabase').mockReturnValue(client);
    return documentBatches;
};

export const datedRows = (length: number) =>
    Array.from({ length }, (_, n) => ({
        id: String((n + 1) % length).padStart(4, '0'),
        created_at: new Date(Date.UTC(2026, 0, 1) - (n >= 990 && n < 1010 ? 990 : n) * 1000).toISOString(),
    }));
