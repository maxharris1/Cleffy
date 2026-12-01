import { copyLabel, firstNameOf, type ScoreCopy } from '@/features/roster/copyIndex';

/** Whose copy a score is: the first member's initial in a round avatar, then copyLabel's text. */
export const CopyPill = ({ copy, className = '' }: { copy: ScoreCopy; className?: string }) => {
    const initial = firstNameOf(copy.members[0]?.name ?? '')
        .charAt(0)
        .toUpperCase();
    return (
        <span
            className={`inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-white/96 pr-2.5 pl-1 text-[12px] font-semibold text-ink shadow-[0_0_0_1px_rgba(28,25,23,0.1)]${
                className ? ` ${className}` : ''
            }`}
        >
            <span
                aria-hidden="true"
                className="inline-flex size-5 flex-none items-center justify-center rounded-full bg-blue-600 text-[10px] font-semibold text-white shadow-[0_0_0_2px_#fff]"
            >
                {initial}
            </span>
            <span className="truncate">{copyLabel(copy)}</span>
        </span>
    );
};
