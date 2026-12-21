import { isRegisteredSession, userTypeOf, useSession } from '@/features/auth/session';
import { JoinCallButton } from '@/features/call/LessonCallButton';
import { useLessonCallContext } from '@/features/call/lessonCallContext';
import { isCallRunning } from '@/features/call/useLessonCall';
import { ViewerNotice } from '@/features/viewer/ViewerNotice';
import { Button } from '@/ui/Button';

export const CallStartedNotice = ({ className }: { className?: string }) => {
    const { session } = useSession();
    const { call, remoteName, noticeDismissed, dismissNotice } = useLessonCallContext();
    const isStudent = isRegisteredSession(session) && userTypeOf(session) === 'student';
    if (!isStudent || !call.teacherInCall || isCallRunning(call.state.status) || noticeDismissed) {
        return null;
    }
    const firstName = remoteName?.trim().split(/\s+/)[0];
    return (
        <ViewerNotice className={className}>
            <p className="min-w-0 basis-full sm:flex-1 sm:basis-auto">
                {firstName || 'Your teacher'} started a lesson call
            </p>
            <div className="flex gap-2">
                <JoinCallButton teacherName={remoteName} />
                <Button size="sm" variant="ghost" onClick={dismissNotice}>
                    Later
                </Button>
            </div>
        </ViewerNotice>
    );
};
