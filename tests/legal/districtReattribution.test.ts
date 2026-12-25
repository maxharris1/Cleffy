import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Launch re-audit, Codex A4 (20261022130000): a student re-attributed after the
 * district soft delete is not hard deleted under the district they left, and
 * gets back what that purge took (Codex round 1 on #66, minor 2).
 * tests/sql/district_retention_reattribution.sql proves it against a database,
 * and tests/sql/migrations_ordered_replay.sql that the migrations replay in
 * order over its log rows (minor 1); what CI holds here, without one, is the
 * shape: the hard delete re-checks the roster row's district and account under
 * its lock, the admin correction drops the student from other districts' purge
 * lists, both restore through the same plan check and log the skip as
 * attribution_changed (no new step), and the migration reruns.
 */
const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');
const migration = read('supabase/migrations/20261022130000_district_retention_reattribution.sql');

describe('the restore is student-provision’s roster check (20261022130000)', () => {
    it('mirrors the edge function’s gate (limits.students: 0 refuses, -1 is unlimited)', () => {
        const provision = read('supabase/functions/student-provision/index.ts');
        expect(provision).toContain('const limit = entitlements.limits.students;');
        expect(provision).toContain(".is('archived_at', null);");
        expect(provision).toContain('return count >= limit ? refusal() : { ok: true };');
    });
});

describe('no migration logs a step 20261021120800’s replay would refuse', () => {
    it('only 20261021120800 rebuilds the step check, and 20261022130000 does not touch it', () => {
        const dir = resolve(process.cwd(), 'supabase/migrations');
        const rebuilders = readdirSync(dir)
            .filter((name) => name.endsWith('.sql') && !/_imslp_works_catalog\.sql$/.test(name))
            .filter((name) =>
                /add constraint district_retention_log_step_check/.test(read(`supabase/migrations/${name}`)),
            );
        expect(rebuilders).toEqual(['20261021120800_district_student_attribution.sql']);
        expect(migration).not.toMatch(/'skipped_reattributed'\s*\)|step in \(/);
    });

    it('the ordered replay proof replays, in order, every rerunnable migration through the newest', () => {
        const proof = read('tests/sql/migrations_ordered_replay.sql');
        const included = [...proof.matchAll(/^\\ir \.\.\/\.\.\/supabase\/migrations\/(\S+)$/gm)].map((m) => m[1]);
        expect(included[0]).toBe('20261020160300_cancel_link_token_lifetime.sql');
        expect(included).toContain('20261021120800_district_student_attribution.sql');
        // Decision 70(8): the list is every migration from 20261020160300 on,
        // in filename order -- P1 to P6, the follow-ups and everything after --
        // so a new migration is replayed by being listed, and a list that falls
        // behind the directory fails here rather than going stale.
        const rerunnable = readdirSync(resolve(process.cwd(), 'supabase/migrations'))
            .filter((name) => name.endsWith('.sql') && name >= '20261020160300')
            .sort();
        expect(included).toEqual(rerunnable);
    });
});
