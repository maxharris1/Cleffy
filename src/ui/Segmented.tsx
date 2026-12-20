import type { ReactNode } from 'react';

export interface SegmentedOption<V extends string> {
    value: V;
    /** Accessible name, and the tooltip when the segment shows an icon. */
    label: string;
    /** Shown instead of the label's text. */
    icon?: ReactNode;
    dot?: boolean;
}

export interface SegmentedProps<V extends string> {
    /** Names the group. */
    label: string;
    value: V;
    options: readonly SegmentedOption<V>[];
    onChange: (value: V) => void;
    size?: SegmentedSize;
    className?: string;
    disabled?: boolean;
}

export type SegmentedSize = 'sm' | 'md' | 'lg';

/** The trough is the key height plus its 3px padding, top and bottom. */
const SIZE_CLASSES: Record<SegmentedSize, { trough: string; textKey: string; iconKey: string }> = {
    sm: { trough: 'h-[38px] rounded-[11px]', textKey: 'px-[11px] text-[13px]', iconKey: 'min-w-8' },
    md: { trough: 'h-[46px] rounded-[11px]', textKey: 'px-[15px] text-sm', iconKey: 'min-w-10' },
    lg: {
        trough: 'h-[52px] rounded-[14px]',
        textKey: 'px-3 text-[15px] font-semibold aria-pressed:font-bold',
        iconKey: 'min-w-[46px]',
    },
};

/**
 * A small set of equal segments, one chosen: toggle buttons (aria-pressed) in
 * a trough, over one white key that slides to the chosen segment.
 */
export const Segmented = <V extends string>({
    label,
    value,
    options,
    onChange,
    size = 'sm',
    className = '',
    disabled = false,
}: SegmentedProps<V>) => {
    const index = Math.max(
        0,
        options.findIndex((option) => option.value === value),
    );
    return (
        <div
            role="group"
            aria-label={label}
            className={`relative grid ${SIZE_CLASSES[size].trough} shrink-0 auto-cols-fr grid-flow-col items-center gap-(--segmented-gap) bg-trough [--segmented-gap:0px] touch-ui:[--segmented-gap:2px] p-[3px]${
                className ? ` ${className}` : ''
            }`}
        >
            <span
                aria-hidden="true"
                data-segmented-indicator=""
                className="absolute inset-y-[3px] left-[3px] rounded-lg bg-white shadow-[0_1px_2px_rgba(28,25,23,0.22),0_0_0_1px_rgba(28,25,23,0.05)] transition-transform duration-(--duration-ui) ease-out motion-reduce:transition-none"
                style={{
                    width: `calc((100% - 6px - ${options.length - 1} * var(--segmented-gap)) / ${options.length})`,
                    transform: `translateX(calc(${index} * (100% + var(--segmented-gap))))`,
                }}
            />
            {options.map((option) => {
                const selected = option.value === value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        aria-pressed={selected}
                        disabled={disabled}
                        aria-label={option.icon ? option.label : undefined}
                        title={option.icon ? option.label : undefined}
                        onClick={selected ? undefined : () => onChange(option.value)}
                        className={`relative flex h-full items-center justify-center gap-2 rounded-lg transition-colors touch-ui:min-w-[44px] touch-ui:before:absolute touch-ui:before:inset-x-0 touch-ui:before:-inset-y-[10px] ${
                            option.icon ? SIZE_CLASSES[size].iconKey : SIZE_CLASSES[size].textKey
                        } ${selected ? 'font-semibold text-ink' : 'font-medium text-ink-muted hover:text-ink'}`}
                    >
                        {option.dot && !option.icon ? (
                            <span
                                aria-hidden="true"
                                data-segmented-dot=""
                                className="size-2 shrink-0 rounded-full bg-green-600"
                            />
                        ) : null}
                        {option.icon ?? option.label}
                    </button>
                );
            })}
        </div>
    );
};
