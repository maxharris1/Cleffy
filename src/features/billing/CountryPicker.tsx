import { useId, useMemo } from 'react';

import { countryOptions } from '@/features/billing/billingRegion';
import { fieldClassName } from '@/ui/classNames';

interface CountryPickerProps {
    value: string;
    onChange: (country: string) => void;
    className?: string;
    disabled?: boolean;
}

/** "Prices for: [country]" -- the country sets the currency every price is shown and charged in. */
export const CountryPicker = ({ value, onChange, className = '', disabled = false }: CountryPickerProps) => {
    const id = useId();
    const options = useMemo(() => countryOptions(), []);
    return (
        <p className={`flex flex-wrap items-center gap-2 text-sm text-ink-muted ${className}`}>
            <label htmlFor={id}>Prices for</label>
            <select
                id={id}
                value={value}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
                className={fieldClassName('sm', 'max-w-full py-1.5', { width: 'auto' })}
            >
                {options.map((option) => (
                    <option key={option.code} value={option.code}>
                        {option.name}
                    </option>
                ))}
            </select>
        </p>
    );
};
