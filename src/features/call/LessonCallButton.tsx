import { useState } from 'react';

import type { LessonCallEntry } from '@/features/call/useLessonCallEntry';
import { ViewerNotice } from '@/features/viewer/ViewerNotice';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { Dialog } from '@/ui/Dialog';
import { VideoIcon } from '@/ui/icons';
import { INK_TEXT_ACTION } from '@/ui/onInk';

export const LessonCallButton = ({ entry, studentName }: { entry: LessonCallEntry; studentName: string | null }) => {
    const [sheetOpen, setSheetOpen] = useState(false);
    const { seat, running, call } = entry;

    if (seat === 'student') {
        return (
            <Button variant="inkPrimary" size="sm" onClick={() => void call.join()}>
                <VideoIcon size={16} />
                Join call
            </Button>
        );
    }
    if (seat !== 'teacher') {
        return null;
    }
    return (
        <>
            <button
                type="button"
                title={running ? 'Your lesson call' : 'Start a video call with a student'}
                onClick={() => setSheetOpen(true)}
                className={buttonClassName(running ? 'inkOutline' : 'inkGhost', 'sm', INK_TEXT_ACTION)}
            >
                {running ? <span aria-hidden="true" className="h-2 w-2 rounded-full bg-green-600" /> : null}
                <VideoIcon size={16} />
                {running ? `In call · ${call.state.status === 'connected' ? 2 : 1}` : 'Lesson call'}
            </button>
            {sheetOpen ? (
                <Dialog label="Lesson call" onClose={() => setSheetOpen(false)} sheet maxWidth={460}>
                    {running ? (
                        <Button
                            variant="danger"
                            className="mt-2 w-full"
                            onClick={() => {
                                call.end();
                                setSheetOpen(false);
                            }}
                        >
                            End call
                        </Button>
                    ) : studentName ? (
                        <Button
                            className="mt-2 w-full"
                            onClick={() => {
                                void call.start();
                                setSheetOpen(false);
                            }}
                        >
                            Call {studentName}
                        </Button>
                    ) : (
                        <p className="text-[15px] leading-normal text-ink-muted">
                            Open a student’s copy of this score to call them.
                        </p>
                    )}
                </Dialog>
            ) : null}
        </>
    );
};

export const LessonCallNotice = ({ entry, teacherName }: { entry: LessonCallEntry; teacherName: string | null }) => {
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
