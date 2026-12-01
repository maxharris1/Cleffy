import type { ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'ink';

const TONE_CLASSES: Record<BadgeTone, string> = {
    neutral: 'bg-ink/6 text-ink-soft',
    accent: 'bg-accent-soft text-accent',
    ok: 'bg-tick/10 text-done',
    warn: 'bg-amber-100 text-due',
    ink: 'bg-paper/10 text-paper ring-1 ring-paper/24',
};

export interface BadgeProps {
    tone?: BadgeTone;
    className?: string;
    children: ReactNode;
}

/** Small status pill ("view only", "edit", "this device only"). */
export const Badge = ({ tone = 'neutral', className = '', children }: BadgeProps) => (
    <span
        className={`inline-flex min-h-[22px] items-center rounded-full px-[9px] py-0.5 text-[11px] font-semibold tracking-[0.02em] ${TONE_CLASSES[tone]}${className ? ` ${className}` : ''}`}
    >
        {children}
    </span>
);
