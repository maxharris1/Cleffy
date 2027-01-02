import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('20261022130400 reruns and keeps the service role alone', () => {
    it('sorts right after 20261022130300', () => {
        const names = readdirSync(resolve(process.cwd(), 'supabase/migrations'))
            .filter((name) => name.startsWith('202610221'))
            .sort();
        expect(names.indexOf('20261022130400_district_retention_moveout_locks.sql')).toBe(
            names.indexOf('20261022130300_district_retention_late_students.sql') + 1,
        );
        // 20261022130200 stays dropped (decision 67(2)).
        expect(names.filter((name) => name.startsWith('20261022130200'))).toEqual([]);
    });
});
