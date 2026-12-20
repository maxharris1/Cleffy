import type { LessonCallEntry } from '@/features/call/useLessonCallEntry';
import { ViewerNotice } from '@/features/viewer/ViewerNotice';
import { Button } from '@/ui/Button';

export const CallStartedNotice = ({ entry, teacherName }: { entry: LessonCallEntry; teacherName: string | null }) => {
    if (entry.seat !== 'student') {
        return null;
    }
    const firstName = teacherName?.trim().split(/\s+/)[0];
    return (
        <ViewerNotice>
            <p className="min-w-0 flex-1">{firstName || 'Your teacher'} started a lesson call</p>
            <Button size="sm" onClick={() => void entry.call.join()}>
                Join call
            </Button>
        </ViewerNotice>
    );
};
