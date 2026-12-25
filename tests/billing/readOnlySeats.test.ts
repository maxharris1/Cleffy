import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Read-only seats are read-only everywhere, at once (migration
 * 20261020180600_read_only_seats_enforced.sql; Codex round-2 review of PR #61,
 * major 1). tests/sql/district_read_only_seats.sql proves it against a real
 * database: a seat the clock alone made read-only, before any reconcile has
 * archived anything, can write nothing on its own score or a shared one (marks,
 * both batch RPCs, a tombstone, lesson history, live ink, a rename, a share
 * link, an assignment) while view, export, presence, an active seat and a
 * roster student's Edit are untouched. What is checked here is that the proof
 * keeps covering each of those paths.
 *
 * Resolved from the project root: the jsdom test environment gives import.meta a
 * non-file URL, so fileURLToPath cannot be used here.
 */

const read = (...segments: string[]): string => readFileSync(resolve(process.cwd(), ...segments), 'utf8');
const PROOF = read('tests/sql', 'district_read_only_seats.sql');

describe('the SQL proof', () => {
    it('makes the seat read-only by the clock alone, before anything has reconciled', () => {
        expect(PROOF).toMatch(/set local session_replication_role = replica;/);
        expect(PROOF).toMatch(/nothing has reconciled: b6''s own score is not archived/);
    });

    it.each([
        'no new mark on their own (unarchived) score',
        'no new mark on the shared score',
        'no change to an existing mark on the shared score',
        'nor through insert_annotations_batch',
        'nor through patch_annotations_batch',
        'no live ink on doc:{id}',
        'and keeps Edit on the score assigned to them',
        'b6 marks the shared score again',
    ])('checks: %s', (name) => {
        expect(PROOF).toContain(`'${name}'`);
    });
});

/**
 * The score files (migration 20261020180700_read_only_seats_storage.sql; Codex
 * round-3 review of #61): the PDF in the 'scores' bucket cannot be replaced,
 * added to or removed by a read-only seat through the Storage API, while
 * downloads and the thumbnails bucket are untouched and a deleted score's
 * files can still be cleaned up. tests/sql/district_read_only_seats.sql proves
 * it against a database and tests/live/readOnlySeatStorage.live.test.ts against
 * the Storage API.
 */
describe('the read-only seat check on Storage', () => {
    it.each([
        'no replacing their own PDF through Storage (upload with upsert)',
        "no new file in their own score''s folder (an import backup)",
        "no deleting their own live score''s PDF: it matches nothing",
        'but still reads (downloads) it',
        'and then its PDF, under the storage-cleanup tombstone',
        'and replaces its PDF through Storage again',
    ])('the SQL proof checks: %s', (name) => {
        expect(PROOF).toContain(`'${name}'`);
    });
});
