import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Decision 53(4) / 67 (20261022130300): no student is provisioned into, or
 * outlives, a district whose purge has begun. The database proofs are
 * tests/sql/district_retention_late_student.sql (the verification proof, 6 of
 * 6), district_provision_barrier.sql (the barrier),
 * district_retention_relist_idempotent.sql (the re-list) and
 * district_retention_late_student_race.sql (the lock, between real sessions).
 * What is checked here is the edge function: the barrier's refusal reaches the
 * caller as student-provision's 409.
 */
const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('student-provision answers the barrier with a 409', () => {
    const provision = read('supabase/functions/student-provision/index.ts');

    it('maps the trigger’s refusal of either create path’s roster insert', () => {
        expect(provision.match(/isDistrictDeletionPending\(insertError\)/g)).toHaveLength(2);
        expect(provision.match(/jsonResponse\(DISTRICT_DELETION_PENDING, 409\)/g)).toHaveLength(2);
    });
});
