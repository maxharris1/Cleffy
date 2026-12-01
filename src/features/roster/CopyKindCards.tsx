import type { CopyKind } from '@/types/database';
import { fieldLabelClassName } from '@/ui/classNames';

const COPY_KINDS = [
    { kind: 'student', title: 'A copy each', body: 'Each student marks their own. Your original stays clean.' },
    { kind: 'group', title: 'One shared copy', body: 'A group lesson: everyone marks the same page.' },
] as const satisfies readonly { kind: CopyKind; title: string; body: string }[];

interface CopyKindCardsProps {
    kind: CopyKind;
    disabled: boolean;
    onChange: (kind: CopyKind) => void;
}

export const CopyKindCards = ({ kind, disabled, onChange }: CopyKindCardsProps) => (
    <fieldset className="mt-[18px]">
        <legend className={`${fieldLabelClassName} mb-2`}>What do they get?</legend>
        <div className="flex flex-wrap gap-2.5">
            {COPY_KINDS.map((option) => (
                <label
                    key={option.kind}
                    className={`flex min-h-11 flex-[1_1_180px] cursor-pointer items-start gap-3 rounded-[14px] border-[1.5px] p-3.5 transition-colors ${
                        kind === option.kind
                            ? 'border-accent bg-[#f6f5fe] forced-colors:border-[Highlight]'
                            : 'border-field-line bg-white hover:border-button-line'
                    }`}
                >
                    <input
                        type="radio"
                        name="assign-kind"
                        value={option.kind}
                        checked={kind === option.kind}
                        disabled={disabled}
                        onChange={() => onChange(option.kind)}
                        className="mt-0.5 size-5 shrink-0 appearance-none forced-colors:appearance-auto rounded-full border-[1.5px] border-field-line bg-white checked:border-accent checked:bg-accent checked:shadow-[inset_0_0_0_3.5px_#fff]"
                    />
                    <span>
                        <span className="block text-[15px] font-semibold text-ink">{option.title}</span>
                        <span className="mt-0.5 block text-[13px] leading-[1.4] text-ink-muted">{option.body}</span>
                    </span>
                </label>
            ))}
        </div>
    </fieldset>
);
