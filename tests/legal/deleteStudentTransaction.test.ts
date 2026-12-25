import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Delete student revokes and scrubs in ONE transaction, under the roster row's
 * lock. The races themselves are proven against the local stack by
 * tests/sql/launch_consent_concurrency.mjs (two psql sessions) and the SQL by
 * tests/sql/launch_consent.sql; this pins the shape both rely on, so a later
 * edit cannot quietly split the transaction again.
 */
const read = (path: string): string => readFileSync(resolve(process.cwd(), path), 'utf8');
const provision = read('supabase/functions/student-provision/index.ts');

describe('Delete student', () => {
    it('student-provision deletes through revoke_and_scrub_student, and never scrubs on its own', () => {
        const body = provision.match(/const deleteStudent = [\s\S]*?\n};\n/)?.[0] ?? '';
        expect(body).toContain(`rpc('revoke_and_scrub_student'`);
        expect(body).not.toContain('scrub_student_markings');
        expect(body).not.toContain('endStudentSessions');
        expect(body.indexOf('revoke_and_scrub_student')).toBeLessThan(body.indexOf('deleteUser'));
    });
});
