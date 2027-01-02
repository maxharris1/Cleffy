import { useState } from 'react';

import { UPLOAD_ACCEPT } from '@/features/import/prepareUpload';
import { type PreparedStudentScore, addMyScore, prepareStudentScore } from '@/features/student/addScore';
import { type UploadProgress, formatStorageBytes } from '@/lib/storageUpload';
import { Button } from '@/ui/Button';
import { buttonClassName } from '@/ui/classNames';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { TextField } from '@/ui/TextField';

export interface AddScoreSheetProps {
    onClose: () => void;
    /** Called once, with the new copy's id, after addMyScore resolves. */
    onAdded: (copyId: string) => void;
}

type Phase = 'idle' | 'preparing' | 'adding';

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const addingLabel = (progress: UploadProgress | null): string =>
    progress && progress.total > 0 ? `Adding… ${Math.round((progress.loaded / progress.total) * 100)}%` : 'Adding…';

export const AddScoreSheet = ({ onClose, onAdded }: AddScoreSheetProps) => {
    const [picked, setPicked] = useState<PreparedStudentScore | null>(null);
    const [title, setTitle] = useState('');
    const [phase, setPhase] = useState<Phase>('idle');
    const [progress, setProgress] = useState<UploadProgress | null>(null);
    const [error, setError] = useState<string | null>(null);

    const adding = phase === 'adding';

    const pick = async (file: File) => {
        setPhase('preparing');
        setError(null);
        try {
            const prepared = await prepareStudentScore(file);
            setPicked(prepared);
            setTitle(prepared.title);
        } catch (err) {
            setError(errorMessage(err));
        } finally {
            setPhase('idle');
        }
    };

    const add = async () => {
        if (!picked) {
            return;
        }
        setPhase('adding');
        setProgress(null);
        setError(null);
        try {
            const { copyId } = await addMyScore(
                { file: picked.file, title: title.trim(), pages: picked.pages },
                setProgress,
            );
            onAdded(copyId);
        } catch (err) {
            setError(errorMessage(err));
            setPhase('idle');
        }
    };

    const close = () => {
        if (!adding) {
            onClose();
        }
    };

    const picker = (
        <input
            type="file"
            accept={UPLOAD_ACCEPT}
            className="sr-only"
            disabled={phase !== 'idle'}
            onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                    void pick(file);
                }
                e.target.value = '';
            }}
        />
    );

    return (
        <Dialog label="Add a score" onClose={close} sheet maxWidth={460}>
            <div className="flex flex-col gap-4">
                {picked ? (
                    <div className="flex items-center gap-3 rounded-xl border border-field-line bg-paper-deep p-3">
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-[15px] font-semibold text-ink">{picked.file.name}</span>
                            <span className="text-[13px] text-ink-muted">
                                {picked.pages} {picked.pages === 1 ? 'page' : 'pages'} ·{' '}
                                {formatStorageBytes(picked.bytes)}
                            </span>
                        </span>
                        <label className={buttonClassName('accentGhost', 'sm', 'focus-within:ring-2')}>
                            Change
                            {picker}
                        </label>
                    </div>
                ) : (
                    <label className={buttonClassName('secondary', 'md', 'w-full focus-within:ring-2')}>
                        Choose a PDF or photo
                        {picker}
                    </label>
                )}

                <div>
                    <TextField
                        id="add-score-title"
                        label="Title"
                        value={title}
                        disabled={adding}
                        onChange={(event) => setTitle(event.target.value)}
                    />
                </div>

                <p className="rounded-xl bg-accent-tint px-3.5 py-3 text-sm leading-normal text-accent">
                    Your teacher sees this score and every mark either of you makes on it, live.
                </p>

                {error ? <ErrorText>{error}</ErrorText> : null}

                <div className="flex flex-col gap-2">
                    <Button
                        size="lg"
                        onClick={() => void add()}
                        disabled={phase !== 'idle' || !picked || title.trim() === ''}
                    >
                        {adding ? addingLabel(progress) : 'Add to my pieces'}
                    </Button>
                    <Button variant="ghost" onClick={close} disabled={adding}>
                        Cancel
                    </Button>
                </div>

                <p className="text-center text-xs leading-snug text-ink-muted">
                    A PDF, or a photo of one page (PNG, JPEG, WebP, HEIC). You can add up to 20 scores.
                </p>
            </div>
        </Dialog>
    );
};
