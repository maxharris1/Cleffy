import type { NoteRecipient } from '@/features/notes/notesService';
import type { PresencePeer } from '@/sync/wire';
import type { LessonPageRow } from '@/types/database';

export interface PageChip {
    text: string;
    tone: 'neutral' | 'accent' | 'ok';
}

const dayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

const localDate = (iso: string): Date => {
    const [year, month, day] = iso.split('-').map(Number);
    return new Date(year!, month! - 1, day);
};

/** `Tue Dec 15`: formatToParts, since toLocaleDateString puts a comma after the weekday. */
export const shortDay = (iso: string): string => {
    const parts = Object.fromEntries(dayFormat.formatToParts(localDate(iso)).map((part) => [part.type, part.value]));
    return `${parts.weekday} ${parts.month} ${parts.day}`;
};

export const dayLabel = (notedOn: string, today: string): string => {
    const day = shortDay(notedOn);
    if (notedOn === today) {
        return `Today, ${day}`;
    }
    const year = notedOn.slice(0, 4);
    return year === today.slice(0, 4) ? day : `${day}, ${year}`;
};

const commaDay = (notedOn: string, today?: string): string => {
    const date = dayFormat.format(localDate(notedOn));
    const year = notedOn.slice(0, 4);
    return today && year !== today.slice(0, 4) ? `${date}, ${year}` : date;
};

export const studentPageLine = (page: LessonPageRow, today: string, writing: boolean): string =>
    `${page.noted_on === today ? 'Today · ' : ''}${commaDay(page.noted_on, today)}${writing ? ' · your teacher is writing' : ''}`;

export const settingsLine = (page: LessonPageRow, recipients: NoteRecipient[], today?: string): string => {
    const parts = [page.title ?? 'Lesson page', commaDay(page.noted_on, today)];
    const student = recipients.find((recipient) => recipient.studentUserId === page.student_user_id);
    if (student) {
        parts.push(`${student.displayName}'s copy`);
    }
    return parts.join(' · ');
};

export const teacherWriting = (peers: PresencePeer[], page: LessonPageRow, selfId: string | null): boolean =>
    peers.some((peer) => peer.userId !== selfId && peer.lessonPageId === page.id);

export const pageHeader = (page: LessonPageRow, dayPages: LessonPageRow[], today: string): string => {
    const ordered = [...dayPages].sort((a, b) => a.position - b.position);
    const index = ordered.findIndex((row) => row.id === page.id) + 1;
    return `${page.title ?? 'Lesson page'} · ${dayLabel(page.noted_on, today)} · page ${index} of ${ordered.length}`;
};

/** Who the page is for, or null on a solo copy (nobody to share with). */
export const audienceName = (page: LessonPageRow, recipients: NoteRecipient[]): string | null => {
    const student = recipients.find((recipient) => recipient.studentUserId === page.student_user_id);
    if (student) {
        return student.displayName;
    }
    if (recipients.length === 0) {
        return null;
    }
    if (page.student_user_id !== null) {
        return 'the student';
    }
    return recipients.length === 1 ? recipients[0]!.displayName : 'your students';
};

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

export const pageChips = (page: LessonPageRow, recipients: NoteRecipient[]): PageChip[] => {
    const name = audienceName(page, recipients);
    if (name === null) {
        return [];
    }
    if (!page.shared) {
        return [{ text: 'Only you', tone: 'neutral' }];
    }
    return [
        page.student_can_draw
            ? { text: `${capitalize(name)} can draw`, tone: 'accent' }
            : { text: 'Only you draw', tone: 'neutral' },
        { text: `Visible to ${name}`, tone: 'ok' },
    ];
};

export const watchingLine = (recipients: NoteRecipient[], peers: PresencePeer[]): string | null => {
    const here = new Set(peers.map((peer) => peer.userId));
    const watching = recipients.filter((recipient) => here.has(recipient.studentUserId));
    if (watching.length === 0) {
        return null;
    }
    return watching.length === 1 ? `${watching[0]!.displayName} is watching` : 'Your students are watching';
};
