import { describe, expect, it } from 'vitest';

import { selectTests } from '../scripts/testChangedRules.mjs';

const TESTS = [
    { path: 'src/app/plain.test.ts', text: "import { plain } from './plain';" },
    { path: 'src/ui/scan.test.ts', text: "readdirSync('src')" },
    { path: 'tests/billing/sql.test.ts', text: "readFileSync('supabase/seed.sql')" },
    { path: 'tests/billing/hook.test.ts', text: "readFileSync('supabase/functions/stripe-webhook/index.ts')" },
    { path: 'tests/qa/lane.test.ts', text: 'readdirSync(dir)' },
];

describe('selectTests', () => {
    it('passes changed files on, for vitest to add the tests that import them, with the tests that walk the repo', () => {
        expect(selectTests(['src/app/plain.ts'], TESTS)).toEqual(['src/app/plain.ts', 'src/ui/scan.test.ts']);
    });

    it('adds tests that name a changed file, by folder too when the file name is common', () => {
        expect(selectTests(['supabase/seed.sql'], TESTS)).toContain('tests/billing/sql.test.ts');
        expect(selectTests(['supabase/functions/stripe-webhook/index.ts'], TESTS)).toContain(
            'tests/billing/hook.test.ts',
        );
        expect(selectTests(['supabase/functions/other/index.ts'], TESTS)).not.toContain('tests/billing/hook.test.ts');
    });

    it('runs every lane test when a lane script changes, and only then', () => {
        expect(selectTests(['scripts/qa/lane-lib.sh'], TESTS)).toContain('tests/qa/lane.test.ts');
        expect(selectTests(['src/app/plain.ts'], TESTS)).not.toContain('tests/qa/lane.test.ts');
    });

    it('runs the whole suite when shared config or setup changes', () => {
        expect(selectTests(['src/app/plain.ts', 'package-lock.json'], TESTS)).toBe('all');
        expect(selectTests(['src/test/setup.ts'], TESTS)).toBe('all');
    });

    it('selects nothing when nothing changed', () => {
        expect(selectTests([], TESTS)).toEqual([]);
    });
});
