import { useState } from 'react';

import type { LessonPageEdit } from '@/features/notes/lessonPagesService';
import { todayIsoDate, type NoteRecipient } from '@/features/notes/notesService';
import { audienceName, settingsLine } from '@/features/viewer/lessonPage/lessonPageLabels';
import type { LessonPageRow } from '@/types/database';
import { Button } from '@/ui/Button';
import { ConfirmDialog } from '@/ui/ConfirmDialog';
import { Dialog } from '@/ui/Dialog';
import { Segmented } from '@/ui/Segmented';
import { toast } from '@/ui/toast';

interface LessonPageSettingsProps {
    page: LessonPageRow;
    recipients: NoteRecipient[];
    onSave: (patch: LessonPageEdit) => Promise<LessonPageRow>;
    onDelete: () => Promise<void>;
    onClose: () => void;
}

export const LessonPageSettings = ({ page, recipients, onSave, onDelete, onClose }: LessonPageSettingsProps) => {
    const [pending, setPending] = useState<LessonPageEdit | null>(null);
    const [removal, setRemoval] = useState<'idle' | 'confirm' | 'deleting'>('idle');
    const busy = pending !== null || removal === 'deleting';
    const name = audienceName(page, recipients);
    const shared = pending?.shared ?? page.shared;
    const studentDraws = pending?.student_can_draw ?? page.student_can_draw;

    const save = async (patch: LessonPageEdit) => {
        setPending(patch);
        try {
            await onSave(patch);
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Could not update that page.');
        } finally {
            setPending(null);
        }
    };

    const remove = async () => {
        setRemoval('deleting');
        try {
            await onDelete();
        } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Could not delete that page.');
            setRemoval('idle');
        }
    };

    return (
        <Dialog label="Page settings" sheet maxWidth={448} onClose={() => !busy && onClose()}>
            <p className="-mt-2 text-sm text-ink-muted">{settingsLine(page, recipients, todayIsoDate())}</p>
            {name !== null ? (
                <>
                    <fieldset className="mt-5">
                        <legend className="mb-2 text-[13px] font-semibold text-ink-muted">Who can draw</legend>
                        <Segmented
                            label="Who can draw"
                            size="lg"
                            value={studentDraws ? 'both' : 'you'}
                            options={[
                                { value: 'you', label: 'Only you' },
                                { value: 'both', label: `You and ${name}` },
                            ]}
                            disabled={busy || !shared}
                            onChange={(draw) => void save({ student_can_draw: draw === 'both' })}
                        />
                        <p className="mt-2 text-[13px] text-ink-muted">
                            Let {name} draw when you want them to try notation or mark up an exercise. You can switch
                            back at any time; their marks stay.
                        </p>
                    </fieldset>
                    <fieldset className="mt-5">
                        <legend className="mb-2 text-[13px] font-semibold text-ink-muted">Who can see it</legend>
                        <Segmented
                            label="Who can see it"
                            size="lg"
                            value={shared ? 'both' : 'you'}
                            options={[
                                { value: 'both', label: `You and ${name}` },
                                { value: 'you', label: 'Only you' },
                            ]}
                            disabled={busy}
                            onChange={(see) =>
                                void save(
                                    see === 'both' ? { shared: true } : { shared: false, student_can_draw: false },
                                )
                            }
                        />
                        <p className="mt-2 text-[13px] text-ink-muted">
                            Only you hides the page from {name} right away, live lesson included. Choosing it also sets
                            Who can draw to Only you.
                        </p>
                    </fieldset>
                </>
            ) : null}
            <fieldset className="mt-5">
                <legend className="mb-2 text-[13px] font-semibold text-ink-muted">Paper</legend>
                <Segmented
                    label="Paper"
                    size="lg"
                    value={pending?.paper ?? page.paper}
                    options={[
                        { value: 'blank', label: 'Blank' },
                        { value: 'staff', label: 'Staff paper' },
                    ]}
                    disabled={busy}
                    onChange={(paper) => void save({ paper })}
                />
                <p className="mt-2 text-[13px] text-ink-muted">Changing the paper keeps everything written on it.</p>
            </fieldset>
            <div className="mt-5 flex flex-wrap items-center justify-between gap-2.5 border-t border-hairline pt-4">
                <Button variant="dangerGhost" disabled={busy} onClick={() => setRemoval('confirm')}>
                    Delete page
                </Button>
                <Button disabled={busy} onClick={onClose}>
                    Done
                </Button>
            </div>
            {removal !== 'idle' ? (
                <ConfirmDialog
                    title="Delete this page?"
                    body="This removes the page and everything written on it."
                    confirmLabel="Delete page"
                    danger
                    busy={busy}
                    onCancel={() => !busy && setRemoval('idle')}
                    onConfirm={() => void remove()}
                />
            ) : null}
        </Dialog>
    );
};
