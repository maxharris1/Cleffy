import type { ManagedStudentRow } from '@/types/database';

/** A code, held only long enough to show and print it. */
export interface CodeCard {
    displayName: string;
    loginCode: string;
    /** Only on a reset for a student who already claimed one. */
    username: string | null;
}

export interface ConfirmPrompt {
    title: string;
    body: string;
    confirmLabel: string;
}

/**
 * What "fix their access" is called for this student.
 *
 * One action underneath, three names: replacing a card that never got used, and
 * taking a password away from someone who has been signing in with it, are the
 * same call and very different things to do to a child. The label has to say
 * which one the teacher is about to do.
 */
export const resetLabelFor = (student: ManagedStudentRow): string => {
    if (student.auth_method === 'email') {
        return 'Email a new sign-in link…';
    }
    return student.claimed_at === null ? 'New setup code…' : 'Reset access…';
};

export const resetPromptFor = (student: ManagedStudentRow): ConfirmPrompt => {
    if (student.auth_method === 'email') {
        return {
            title: 'Email a new sign-in link?',
            body: `${student.display_name}’s current password stops working straight away and any device they are signed in on is signed out. The link lets them choose a new one. Their scores, annotations and notes are untouched.`,
            confirmLabel: 'Send link',
        };
    }
    if (student.claimed_at === null) {
        return {
            title: 'Issue a new setup code?',
            body: `${student.display_name} has not set up their account yet. The code on their old card stops working straight away, so the new card has to reach them before their next lesson.`,
            confirmLabel: 'New code',
        };
    }
    return {
        title: 'Reset this student’s access?',
        body: `${student.display_name}’s password stops working straight away and any device they are signed in on is signed out. The new setup code is how they choose another one. Their scores, annotations and notes are untouched.`,
        confirmLabel: 'Reset access',
    };
};

/**
 * The name goes in the body, as in the reset prompts: the title sits in a sticky
 * header, and a long name wrapping there would leave the body and actions a
 * sliver of scroll room on a short screen.
 */
export const archivePromptFor = (student: ManagedStudentRow): ConfirmPrompt => ({
    title: 'Archive this student?',
    body: `${student.display_name}’s seat frees up for another student and they are signed out everywhere, straight away. Nothing is deleted yet — assignments, annotations and practice notes all stay, and restoring them brings it back exactly as it was. An archived student is deleted for good after 12 months.`,
    confirmLabel: 'Archive',
});

export const deletePromptFor = (student: ManagedStudentRow): ConfirmPrompt => ({
    title: 'Delete this student?',
    body: `${student.display_name}’s account is deleted for good, along with every mark they made on your scores (lesson history included), their assignments and your practice notes about them. This can’t be undone — to keep their work, archive them instead.`,
    confirmLabel: 'Delete student',
});
