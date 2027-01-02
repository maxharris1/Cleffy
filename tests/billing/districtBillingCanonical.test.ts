import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const OPEN = '-- >>> canonical public.district_billing >>>';
const CLOSE = '-- <<< canonical public.district_billing <<<\n';

const read = (...segments: string[]): string => readFileSync(resolve(process.cwd(), ...segments), 'utf8');

/** Every canonical block in a file, markers included. */
const blocks = (source: string): string[] => {
    const found: string[] = [];
    let from = 0;
    for (;;) {
        const start = source.indexOf(OPEN, from);
        if (start < 0) {
            return found;
        }
        const end = source.indexOf(CLOSE, start);
        expect(end, 'closing marker').toBeGreaterThan(start);
        found.push(source.slice(start, end + CLOSE.length));
        from = end + CLOSE.length;
    }
};

const MIGRATION = read('supabase/migrations', '20261020180500_district_seat_cap_and_grace.sql');
const [BLOCK] = blocks(MIGRATION);

describe('the canonical district_billing definition', () => {
    it('is what the SQL proof runs, byte for byte, both times', () => {
        const proof = blocks(read('tests/sql', 'district_billing_canonical.sql'));
        expect(proof).toHaveLength(2);
        for (const copy of proof) {
            expect(copy).toBe(BLOCK);
        }
    });
});
