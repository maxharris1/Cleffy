import { lazy, Suspense, useState } from 'react';

import { useLessonCallContext } from '@/features/call/lessonCallContext';
import { isCallRunning } from '@/features/call/useLessonCall';
import { firstNameOf, type ScoreCopy } from '@/features/roster/copyIndex';
import { ViewerNotice } from '@/features/viewer/ViewerNotice';
import { Button } from '@/ui/Button';

const AssignDialog = lazy(() => import('@/features/roster/AssignDialog').then((m) => ({ default: m.AssignDialog })));

export const FollowNotice = ({ className }: { className?: string }) => {
    const { prompt, open, dismissPrompt } = useLessonCallContext().follow;
    if (!prompt) {
        return null;
    }
    return (
        <ViewerNotice className={className}>
            <p className="min-w-0 basis-full sm:flex-1 sm:basis-auto">
                {prompt.teacherName} opened <span className="font-semibold">{prompt.title}</span>
            </p>
            <div className="flex gap-2">
                <Button size="sm" onClick={open}>
                    Open it
                </Button>
                <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={dismissPrompt}>
                    ×
                </Button>
            </div>
        </ViewerNotice>
    );
};

/** Teacher, on an original the call's student holds no copy of. */
export const ShareScoreNotice = ({
    documentId,
    documentTitle,
    copies,
}: {
    documentId: string;
    documentTitle: string;
    copies: readonly ScoreCopy[];
}) => {
    const { call, role, rosterId, remoteName, announceViewing } = useLessonCallContext();
    const [closedFor, setClosedFor] = useState<string | null>(null);
    const [assigning, setAssigning] = useState(false);
    const holdsCopy = copies.some(({ members }) => members.some((member) => member.rosterId === rosterId));
    if (role !== 'teacher' || !rosterId || !isCallRunning(call.state.status) || holdsCopy) {
        return null;
    }
    const firstName = remoteName ? firstNameOf(remoteName) : 'Your student';
    const closeKey = `${rosterId}:${documentId}`;
    return (
        <>
            {closedFor === closeKey ? null : (
                <ViewerNotice>
                    <div className="min-w-0 basis-full sm:flex-1 sm:basis-auto">
                        <p className="font-semibold">
                            {firstName} doesn’t have {documentTitle}
                        </p>
                        <p className="text-ink-muted">
                            They can’t follow you here until it’s shared. Sharing gives them their own copy, the same as
                            assigning it from their page.
                        </p>
                    </div>
                    <div className="flex gap-2">
                        <Button size="sm" variant="ghost" onClick={() => setClosedFor(closeKey)}>
                            Not now
                        </Button>
                        <Button size="sm" onClick={() => setAssigning(true)}>
                            Share with {firstName}
                        </Button>
                    </div>
                </ViewerNotice>
            )}
            {assigning ? (
                <Suspense fallback={null}>
                    <AssignDialog
                        documentId={documentId}
                        documentTitle={documentTitle}
                        preselectStudentId={rosterId}
                        onClose={() => setAssigning(false)}
                        onAssigned={() => {
                            setClosedFor(closeKey);
                            announceViewing();
                        }}
                    />
                </Suspense>
            ) : null}
        </>
    );
};
