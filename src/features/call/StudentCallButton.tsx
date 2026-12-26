import { useId, useState } from 'react';

import { LessonCallOptionsSheet } from '@/features/call/LessonCallButton';
import { CALL_JOIN_PATH } from '@/features/call/joinLink';
import { useLessonCallContext } from '@/features/call/lessonCallContext';
import { StartCallSheet } from '@/features/call/StartCallSheet';
import { isCallRunning } from '@/features/call/useLessonCall';
import { CALL_TIERS } from '@/features/call/useLessonCallEntry';
import { firstNameOf } from '@/features/roster/copyIndex';
import { features } from '@/lib/features';
import type { Entitlements, ManagedStudentRow } from '@/types/database';
import { Button } from '@/ui/Button';
import { LinkIcon, VideoIcon } from '@/ui/icons';
import { toast } from '@/ui/toast';

const ActiveCallActions = ({ firstName, end }: { firstName: string; end: () => void }) => {
    const [open, setOpen] = useState(false);

    const copyLink = async () => {
        try {
            await navigator.clipboard.writeText(`${location.origin}${CALL_JOIN_PATH}`);
            toast.success(`Join link copied. Text it to ${firstName}.`);
        } catch {
            toast.error('Could not copy the join link.');
        }
    };

    return (
        <>
            <Button variant="secondary" className="max-w-full" onClick={() => setOpen(true)}>
                <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-green-600" />
                <span className="truncate">In call with {firstName}</span>
            </Button>
            <Button variant="ghost" onClick={() => void copyLink()}>
                <LinkIcon size={17} />
                Copy join link
            </Button>
            {open && <LessonCallOptionsSheet onEnd={end} onClose={() => setOpen(false)} />}
        </>
    );
};

interface StudentCallButtonProps {
    student: ManagedStudentRow;
    entitlements: Entitlements | null;
}

export const StudentCallButton = ({ student, entitlements }: StudentCallButtonProps) => {
    const { state, rosterId, remoteName, end } = useLessonCallContext();
    const [preview, setPreview] = useState(false);
    const hintId = useId();

    if (
        !features.lessonCall ||
        !student.claimed_at ||
        student.archived_at ||
        entitlements?.user_id !== student.teacher_id ||
        !CALL_TIERS.has(entitlements.tier)
    ) {
        return null;
    }

    const running = isCallRunning(state.status);
    const withStudent = running && rosterId === student.id;
    const busyElsewhere = running && !withStudent;

    return (
        <>
            {withStudent ? (
                <ActiveCallActions firstName={firstNameOf(student.display_name)} end={end} />
            ) : (
                <Button
                    variant="secondary"
                    disabled={busyElsewhere}
                    aria-describedby={busyElsewhere ? hintId : undefined}
                    onClick={() => setPreview(true)}
                >
                    <VideoIcon size={17} />
                    Start call
                </Button>
            )}
            {busyElsewhere && (
                <p id={hintId} className="order-last w-full text-sm text-ink-muted [overflow-wrap:anywhere]">
                    End your call with {remoteName ?? 'your other student'} first
                </p>
            )}
            {preview && (
                <StartCallSheet
                    rosterId={student.id}
                    studentName={student.display_name}
                    onClose={() => setPreview(false)}
                />
            )}
        </>
    );
};
