import type { ReactNode } from 'react';
import { CheckIcon } from '@/ui/icons';

export function CheckboxRow({
    checked,
    disabled,
    onChange,
    className,
    children,
}: {
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
    className: string;
    children: ReactNode;
}) {
    return (
        <label
            className={`relative flex min-h-11 items-center gap-3 rounded-[10px] px-2.5 text-[15px] transition-colors ${className}`}
        >
            <input
                type="checkbox"
                className="peer sr-only"
                checked={checked}
                disabled={disabled}
                onChange={(event) => onChange(event.target.checked)}
            />
            <span
                aria-hidden="true"
                className="flex size-5 flex-none items-center justify-center rounded-md border-[1.5px] border-field-line bg-white text-white peer-checked:border-accent peer-checked:bg-accent peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent peer-disabled:opacity-60"
            >
                {checked ? <CheckIcon size={14} strokeWidth={2.6} /> : null}
            </span>
            {children}
        </label>
    );
}
