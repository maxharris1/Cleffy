import type { ManagedStudentRow } from '@/types/database';

/** Active students first, then archived, each by name. */
export const compareRosterStudents = (a: ManagedStudentRow, b: ManagedStudentRow): number => {
    const archived = Number(a.archived_at !== null) - Number(b.archived_at !== null);
    return archived !== 0 ? archived : a.display_name.localeCompare(b.display_name);
};
