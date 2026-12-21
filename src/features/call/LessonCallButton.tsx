import { useState } from 'react';

import { StartCallSheet } from '@/features/call/StartCallSheet';
import type { LessonCallEntry } from '@/features/call/useLessonCallEntry';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { Dialog } from '@/ui/Dialog';
import { VideoIcon } from '@/ui/icons';
import { INK_TEXT_ACTION } from '@/ui/onInk';

export const JoinCallButton = ({ teacherName, header = false }: { teacherName: string | null; header?: boolean }) => {
    const [open, setOpen] = useState(false);
    return (
        <>
            <Button variant={header ? 'inkPrimary' : 'primary'} size="sm" onClick={() => setOpen(true)}>
                {header && <VideoIcon size={16} />}
                Join call
            </Button>
            {open && <StartCallSheet teacherName={teacherName} onClose={() => setOpen(false)} />}
        </>
    );
};

interface LessonCallButtonProps {
    entry: LessonCallEntry;
    studentName: string | null;
    teacherName?: string | null;
}

export const LessonCallButton = ({ entry, studentName, teacherName }: LessonCallButtonProps) => {
    const [sheet, setSheet] = useState<'preview' | 'options' | null>(null);
    const { seat, running, call, rosterId } = entry;
    const close = () => setSheet(null);

    if (seat === 'student') {
        return <JoinCallButton teacherName={teacherName ?? entry.remoteName ?? null} header />;
    }
    if (seat !== 'teacher') {
        return null;
    }
    return (
        <>
            <button
                type="button"
                title={running ? 'Your lesson call' : 'Start a video call with a student'}
                onClick={() => setSheet(!running && rosterId && studentName ? 'preview' : 'options')}
                className={buttonClassName(running ? 'inkOutline' : 'inkGhost', 'sm', INK_TEXT_ACTION)}
            >
                {running ? <span aria-hidden="true" className="h-2 w-2 rounded-full bg-green-600" /> : null}
                <VideoIcon size={16} />
                {running ? `In call · ${call.state.status === 'connected' ? 2 : 1}` : 'Lesson call'}
            </button>
            {sheet === 'preview' && rosterId && (
                <StartCallSheet rosterId={rosterId} studentName={studentName} onClose={close} />
            )}
            {sheet === 'options' && (
                <Dialog label="Lesson call" onClose={close} sheet maxWidth={460}>
                    {running ? (
                        <Button
                            variant="danger"
                            className="mt-2 w-full"
                            onClick={() => {
                                call.end();
                                close();
                            }}
                        >
                            End call
                        </Button>
                    ) : (
                        <p className="text-[15px] leading-normal text-ink-muted">
                            Open a student’s copy of this score to call them.
                        </p>
                    )}
                </Dialog>
            )}
        </>
    );
};
