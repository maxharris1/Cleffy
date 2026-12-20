import { useState } from 'react';

import type { NoteRecipient } from '@/features/notes/notesService';
import { useNewLessonPage, type PageAudience } from '@/features/notes/useNewLessonPage';
import { dayLabel, shortDay } from '@/features/viewer/lessonPage/lessonPageLabels';
import type { LessonPagePaper, LessonPageRow } from '@/types/database';
import { Button } from '@/ui/Button';
import { fieldClassName, fieldLabelClassName } from '@/ui/classNames';
import { Dialog } from '@/ui/Dialog';
import { ErrorText } from '@/ui/ErrorText';
import { TextField } from '@/ui/TextField';

const PAPERS = [
    { paper: 'blank', title: 'Blank' },
    { paper: 'staff', title: 'Staff paper' },
] as const satisfies readonly { paper: LessonPagePaper; title: string }[];

const StaffLines = () => (
    <span className="flex h-full flex-col justify-evenly">
        {[0, 1].map((staff) => (
            <span key={staff} className="flex flex-col gap-1">
                {[0, 1, 2, 3, 4].map((line) => (
                    <span key={line} className="h-px bg-stone-400" />
                ))}
            </span>
        ))}
    </span>
);

interface PaperCardsProps {
    paper: LessonPagePaper;
    disabled: boolean;
    onChange: (paper: LessonPagePaper) => void;
}

const PaperCards = ({ paper, disabled, onChange }: PaperCardsProps) => (
    <fieldset>
        <legend className={`${fieldLabelClassName} mb-2`}>Paper</legend>
        <div className="grid grid-cols-2 gap-3">
            {PAPERS.map((option) => (
                <label
                    key={option.paper}
                    className={`flex cursor-pointer flex-col gap-2.5 rounded-2xl border-[1.5px] p-3 transition-colors ${
                        paper === option.paper
                            ? 'border-accent bg-[#f6f5fe] forced-colors:border-[Highlight]'
                            : 'border-field-line bg-white hover:border-button-line'
                    }`}
                >
                    <span aria-hidden="true" className="h-[110px] rounded-md bg-white ring-1 ring-field-line">
                        {option.paper === 'staff' ? <StaffLines /> : null}
                    </span>
                    <span className="flex items-center gap-2">
                        <input
                            type="radio"
                            name="lesson-page-paper"
                            value={option.paper}
                            checked={paper === option.paper}
                            disabled={disabled}
                            onChange={() => onChange(option.paper)}
                            className="size-5 shrink-0 appearance-none forced-colors:appearance-auto rounded-full border-[1.5px] border-field-line bg-white checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3.5px_#fff]"
                        />
                        <span className="text-[15px] font-bold text-ink">{option.title}</span>
                    </span>
                </label>
            ))}
        </div>
    </fieldset>
);

interface AudienceSelectProps {
    id: string;
    label: string;
    value: PageAudience;
    options: readonly { value: PageAudience; label: string; disabled?: boolean }[];
    disabled: boolean;
    onChange: (value: PageAudience) => void;
}

const AudienceSelect = ({ id, label, value, options, disabled, onChange }: AudienceSelectProps) => (
    <div>
        <label htmlFor={id} className={fieldLabelClassName}>
            {label}
        </label>
        <select
            id={id}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value as PageAudience)}
            className={`mt-1.5 ${fieldClassName('md', 'read-only:bg-white read-only:text-ink')}`}
        >
            {options.map((option) => (
                <option key={option.value} value={option.value} disabled={option.disabled}>
                    {option.label}
                </option>
            ))}
        </select>
    </div>
);

export interface NewLessonPageDialogProps {
    documentId: string;
    scoreTitle: string;
    recipients: NoteRecipient[];
    onClose: () => void;
    onCreated: (page: LessonPageRow) => void;
}

export const NewLessonPageDialog = ({
    documentId,
    scoreTitle,
    recipients,
    onClose,
    onCreated,
}: NewLessonPageDialogProps) => {
    const teacher = recipients.length > 0;
    // A page is readable only by the one student it names (lesson_pages_select), so a group copy picks one.
    const [studentUserId, setStudentUserId] = useState(recipients[0]?.studentUserId ?? null);
    const student = recipients.find((recipient) => recipient.studentUserId === studentUserId) ?? null;
    const studentName = student?.displayName ?? 'your student';
    const form = useNewLessonPage({
        documentId,
        studentUserId,
        teacher,
        onCreated: (page) => {
            onClose();
            onCreated(page);
        },
    });
    const youAnd = `You and ${studentName}`;

    return (
        <Dialog label={teacher ? 'New lesson page' : 'New page'} onClose={onClose} sheet maxWidth={540}>
            <p className="-mt-2 text-[15px] text-ink-muted">
                {teacher ? `For ${studentName}'s copy of ${scoreTitle}` : `Saved with your copy of ${scoreTitle}`}
            </p>

            <div className="mt-5 flex flex-col gap-5">
                <PaperCards paper={form.paper} disabled={form.saving} onChange={form.setPaper} />

                {teacher ? (
                    <>
                        {recipients.length > 1 ? (
                            <div className="max-w-[320px]">
                                <label htmlFor="lesson-page-student" className={fieldLabelClassName}>
                                    Student
                                </label>
                                <select
                                    id="lesson-page-student"
                                    value={studentUserId ?? ''}
                                    disabled={form.saving}
                                    onChange={(event) => setStudentUserId(event.target.value)}
                                    className={`mt-1.5 ${fieldClassName('md')}`}
                                >
                                    {recipients.map((recipient) => (
                                        <option key={recipient.studentUserId} value={recipient.studentUserId}>
                                            {recipient.displayName}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        ) : null}
                        <div className="grid grid-cols-2 gap-4">
                            <AudienceSelect
                                id="lesson-page-draw"
                                label="Who can draw"
                                value={form.draw}
                                options={[
                                    { value: 'you', label: 'Only you' },
                                    { value: 'both', label: youAnd, disabled: form.see === 'you' },
                                ]}
                                disabled={form.saving}
                                onChange={form.setDraw}
                            />
                            <AudienceSelect
                                id="lesson-page-see"
                                label="Who can see it"
                                value={form.see}
                                options={[
                                    { value: 'both', label: youAnd },
                                    { value: 'you', label: 'Only you' },
                                ]}
                                disabled={form.saving}
                                onChange={form.chooseSee}
                            />
                        </div>
                        <div className="max-w-[240px]">
                            <TextField
                                id="lesson-page-day"
                                label="Lesson day"
                                value={dayLabel(form.notedOn, form.notedOn)}
                                readOnly
                            />
                        </div>
                        <p className="text-[13px] leading-normal text-ink-muted">
                            You can change all of this later from the page's settings. Pages are saved with this score
                            and show up in Practice notes under their lesson day.
                        </p>
                    </>
                ) : (
                    <>
                        <div className="max-w-[320px]">
                            <TextField
                                id="lesson-page-name"
                                label="Name (optional)"
                                value={form.name}
                                maxLength={120}
                                placeholder={`Practice page, ${shortDay(form.notedOn)}`}
                                disabled={form.saving}
                                onChange={(event) => form.setName(event.target.value)}
                            />
                        </div>
                        <p className="text-[13px] leading-normal text-ink-muted">
                            Only you can see your pages. Come back any day and keep writing on this one, or start a
                            fresh page. Each page shows the day you started it and the last day you wrote on it.
                        </p>
                    </>
                )}

                <div className="flex flex-wrap justify-end gap-2.5">
                    <Button variant="secondary" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button disabled={form.saving} onClick={() => void form.create()}>
                        Create page
                    </Button>
                </div>
            </div>
            {form.error ? <ErrorText className="mt-3 text-right">{form.error}</ErrorText> : null}
        </Dialog>
    );
};
