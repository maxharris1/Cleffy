import { useCallback, useState } from 'react';

import { COUNTRY_CODES } from '@/lib/isoCountryCodes';
import { normalizeCountry } from '../../../supabase/functions/_shared/billingTerms';

/**
 * Which country the buyer is in, as far as the storefront is concerned: it
 * picks the currency every price is shown (and charged) in, and it is the
 * country recorded on the consent. Stripe Tax then works out the tax from the
 * billing address the buyer enters on Checkout, and the webhook records that
 * country beside this one.
 *
 * A guess from the browser's language (`en-GB` -> GB) to start with, always
 * shown and always changeable, and remembered on this device once changed.
 */

/** ISO 3166-1 alpha-2, every officially assigned code. Names come from Intl.DisplayNames. */
export { COUNTRY_CODES };

const STORAGE_KEY = 'cleffy.billingCountry';

/** The country's English name, or the code where the runtime has no names. */
export const countryName = (code: string): string => {
    try {
        return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;
    } catch {
        return code;
    }
};

/** The countries sorted by name, for the picker. */
export const countryOptions = (): Array<{ code: string; name: string }> =>
    COUNTRY_CODES.map((code) => ({ code, name: countryName(code) })).sort((a, b) => a.name.localeCompare(b.name));

/** The region subtag of the first browser language that has one. */
export const guessCountry = (languages: readonly string[] | undefined): string => {
    for (const language of languages ?? []) {
        const region = language.split(/[-_]/)[1];
        const code = normalizeCountry(region);
        if (code && COUNTRY_CODES.includes(code)) {
            return code;
        }
    }
    return 'US';
};

const readStored = (): string | null => {
    try {
        const stored = normalizeCountry(window.localStorage.getItem(STORAGE_KEY));
        return stored && COUNTRY_CODES.includes(stored) ? stored : null;
    } catch {
        return null;
    }
};

export const initialBillingCountry = (): string =>
    readStored() ?? guessCountry(typeof navigator === 'undefined' ? undefined : navigator.languages);

/** The buyer's country, and a setter that remembers it on this device. */
export const useBillingCountry = (): [string, (country: string) => void] => {
    const [country, setCountry] = useState(initialBillingCountry);
    const choose = useCallback((next: string) => {
        const code = normalizeCountry(next);
        if (!code) {
            return;
        }
        setCountry(code);
        try {
            window.localStorage.setItem(STORAGE_KEY, code);
        } catch {
            // A private window: the choice lasts for this dialog only.
        }
    }, []);
    return [country, choose];
};
