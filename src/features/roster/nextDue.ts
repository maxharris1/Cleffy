import type { RosterAssignment } from '@/features/roster/rosterService';

export const formatDue = (iso: string): string => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
        return '';
    }
    return date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
};

/** The earliest due date from today on; a due date already behind them is not "next". */
export const nextDueOf = (assignments: Pick<RosterAssignment, 'assignment'>[]): string | null => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const upcoming = assignments
        .map(({ assignment }) => assignment.due_at)
        .filter((due): due is string => due !== null && new Date(due).getTime() >= startOfToday.getTime())
        .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
    return upcoming[0] ?? null;
};
